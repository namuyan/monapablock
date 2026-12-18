import { AddrHandle } from "../addrindex/db.ts";
import { CoreClient, type CoreInfo } from "../core-client/client.ts";
import { type Db, lastBlock, type StoredBlock } from "../indexer/db.ts";
import type { Config } from "../shared/config.ts";
import type { Logger } from "../shared/log.ts";
import { Lru, Semaphore } from "../shared/lru.ts";
import { IndexDbHandle } from "./index-db.ts";
import { BytesLru } from "./ipfs-proxy.ts";
import { RateLimiter, ResponseCache } from "./protect.ts";
import { JsonRpcClient, limitedFetch } from "./upstreams.ts";
import { GuardView } from "./v9-guard.ts";

export interface StateSnapshot {
  /** Last block indexed by monapablock. */
  tip: StoredBlock | null;
  /**
   * counterparty-core's /v2/ info: the last successful answer, kept for `staleMs` while core
   * fails to answer (it is busy, not gone), or null when there is none.
   */
  core: CoreInfo | null;
  /** Error of the last check (null: the last check succeeded). */
  coreError: string | null;
  coreCheckMs: number;
  /** Age of `core` in milliseconds (null without `core`). */
  coreAgeMs: number | null;
}

export interface StateTrackerOptions {
  /** How often to ask core (default 2 s). */
  coreTtlMs?: number;
  /** How often to read the local tip (default 0.5 s). */
  tipTtlMs?: number;
  /** How long to keep using core's last answer while checks fail (default 60 s; 0: never). */
  staleMs?: number;
  log?: Logger;
}

/**
 * Per-worker view of the indexer's progress and core's state. core is polled at
 * most every `coreTtlMs`; the local tip at most every `tipTtlMs`.
 *
 * A busy core must not make monapablock refuse what it can answer from its own database
 * (the load test: 525 "not caught up" at 160 req/s while the indexer was at the tip). So
 * the check uses its own client (not queued behind the requests to core, short timeout),
 * a failed check keeps the last answer for `staleMs`, and a request that has a usable
 * answer does not wait for the next check.
 */
export class StateTracker {
  private readonly db: () => Db | null;
  private readonly core: CoreClient;
  private readonly coreTtlMs: number;
  private readonly tipTtlMs: number;
  private readonly staleMs: number;
  private readonly log: Logger | undefined;
  private coreAt = 0;
  private coreInfo: CoreInfo | null = null;
  private coreOkAt = 0;
  private coreError: string | null = "not checked yet";
  private coreCheckMs = 0;
  private coreInflight: Promise<void> | null = null;
  private failing = false;
  private tipAt = 0;
  private tip: StoredBlock | null = null;

  constructor(db: () => Db | null, core: CoreClient, options: StateTrackerOptions = {}) {
    this.db = db;
    this.core = core;
    this.coreTtlMs = options.coreTtlMs ?? 2000;
    this.tipTtlMs = options.tipTtlMs ?? 500;
    this.staleMs = options.staleMs ?? 60_000;
    this.log = options.log;
  }

  localTip(): StoredBlock | null {
    const now = Date.now();
    if (now - this.tipAt >= this.tipTtlMs) {
      const db = this.db();
      this.tip = db === null ? null : lastBlock(db);
      this.tipAt = now;
    }
    return this.tip;
  }

  private async refreshCore(): Promise<void> {
    const t0 = performance.now();
    try {
      this.coreInfo = await this.core.getInfo();
      this.coreOkAt = Date.now();
      this.coreError = null;
      if (this.failing) this.log?.info("core answers again");
      this.failing = false;
    } catch (e) {
      this.coreError = (e as Error).message;
      this.expire();
      if (!this.failing) {
        this.log?.warn(
          { err: this.coreError, keptMs: this.coreInfo === null ? null : this.staleMs },
          this.coreInfo === null
            ? "core check failed"
            : "core check failed; using its last answer for a while",
        );
      }
      this.failing = true;
    }
    this.coreCheckMs = performance.now() - t0;
    this.coreAt = Date.now();
  }

  /** Drop core's last answer once it is older than `staleMs`. */
  private expire(): void {
    if (this.coreInfo !== null && Date.now() - this.coreOkAt > this.staleMs) {
      this.coreInfo = null;
    }
  }

  async snapshot(): Promise<StateSnapshot> {
    if (Date.now() - this.coreAt >= this.coreTtlMs) {
      this.coreInflight ??= this.refreshCore().finally(() => {
        this.coreInflight = null;
      });
    }
    this.expire();
    // wait only when there is nothing usable yet (startup, or core gone for staleMs)
    if (this.coreInfo === null && this.coreInflight !== null) await this.coreInflight;
    return {
      tip: this.localTip(),
      core: this.coreInfo,
      coreError: this.coreError,
      coreCheckMs: this.coreCheckMs,
      coreAgeMs: this.coreInfo === null ? null : Date.now() - this.coreOkAt,
    };
  }

  /** Monacoin Core's height as seen by core (counterblock: cp_backend_block_index). */
  async backendHeight(): Promise<number | null> {
    const s = await this.snapshot();
    return s.core?.backend_height ?? null;
  }
}

/** counterblock blockfeed.fuzzy_is_caught_up: our last block is at most 1 behind the backend. */
export function isCaughtUp(s: StateSnapshot): boolean {
  if (!s.tip || !s.core?.backend_height) return false;
  return s.tip.block_index >= s.core.backend_height - 1;
}

/** counterparty-core itself is at most 1 block behind its backend. */
export function isCoreCaughtUp(s: StateSnapshot): boolean {
  if (!s.core?.backend_height || s.core.counterparty_height === null) return false;
  return s.core.counterparty_height >= s.core.backend_height - 1;
}

/** Response cache that is emptied whenever a new block is indexed. */
export class BlockCache {
  private readonly lru: Lru<string, unknown>;
  private readonly inflight = new Map<string, Promise<unknown>>();
  private height: number | null = null;
  private readonly tip: () => number | null;

  constructor(entries: number, tip: () => number | null) {
    this.lru = new Lru(entries);
    this.tip = tip;
  }

  private sync(): void {
    const h = this.tip();
    if (h !== this.height) {
      this.lru.clear();
      this.height = h;
    }
  }

  /** Return the cached value for `key` or compute it once (concurrent callers share the work). */
  async get<T>(key: string, compute: () => Promise<T>): Promise<T> {
    this.sync();
    if (this.lru.has(key)) return this.lru.get(key) as T;
    const running = this.inflight.get(key);
    if (running) return running as Promise<T>;
    const height = this.height;
    const p = compute()
      .then((v) => {
        if (this.height === height) this.lru.set(key, v);
        return v;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

/** Timeout of the core state check (GET /v2/). */
const STATE_CHECK_TIMEOUT_MS = 5000;

export interface ApiContext {
  config: Config;
  log: Logger;
  /** monapablock.db (read-only), or null until `index` has created it (see indexDb.lastError). */
  readonly db: Db | null;
  indexDb: IndexDbHandle;
  core: CoreClient;
  /** fetch limited to `coreConcurrency` concurrent requests to core (shared by the /v2 proxy). */
  coreFetch: typeof fetch;
  /** counterparty-core API v1 (only when MB_CORE_RPC_URL is set). */
  coreRpc: JsonRpcClient | null;
  /** Monacoin Core RPC (only when MB_BACKEND_RPC_URL is set). */
  backend: JsonRpcClient | null;
  /** Address index (addrindex.db, read-only), opened once `addrindex` has created it. */
  addr: AddrHandle;
  state: StateTracker;
  cache: BlockCache;
  /** Per-IP limit for /v2/* and /esplora/* (this worker's share). */
  rateLimiter: RateLimiter;
  /** Per-IP limit for the counterblock JSON-RPC and status (this worker's share). */
  cbRateLimiter: RateLimiter;
  /** Cache of proxied /v2 GET responses. */
  v2Cache: ResponseCache;
  /** Immutable data (confirmed transactions), kept across blocks. */
  txCache: Lru<string, unknown>;
  /** Per-IP limit for /ipfs/ (this worker's share). */
  ipfsRateLimiter: RateLimiter;
  /** IPFS contents served by /ipfs/ (content addressed, never invalidated). */
  ipfsCache: BytesLru;
  /** Per-IP limit for /thumb/ (this worker's share). */
  thumbRateLimiter: RateLimiter;
  /** Thumbnails served by /thumb/. */
  thumbCache: BytesLru;
  /** fetch for the IPFS node's API. */
  ipfsFetch: typeof fetch;
  /** State of the v9 reference check (MB_V9_URL), or null when it is off. */
  v9Guard: GuardView | null;
  version: string;
}

export interface ContextOptions {
  /** Use this database (tests; null: none); by default MB_DATA_DIR/monapablock.db once it exists. */
  db?: Db | null;
  /** How often to retry opening monapablock.db (default 10 s). */
  indexDbRetryMs?: number;
  fetch?: typeof fetch;
  /** Use this address index instead of opening MB_DATA_DIR/addrindex.db (tests). */
  addr?: AddrHandle;
}

export function createContext(
  config: Config,
  log: Logger,
  version: string,
  options: ContextOptions = {},
): ApiContext {
  const base = options.fetch ?? fetch;
  const perWorker = Math.max(1, Math.ceil(config.coreConcurrency / config.workers));
  const coreFetch = limitedFetch(new Semaphore(perWorker), base);
  const core = new CoreClient(config.coreUrl, {
    timeoutMs: config.upstreamTimeoutMs,
    fetch: coreFetch,
  });
  const indexDb = new IndexDbHandle(config.dbPath, options.indexDbRetryMs ?? 10_000, options.db);
  // the state check bypasses the semaphore: queued behind a busy core it would time out
  const stateCore = new CoreClient(config.coreUrl, {
    timeoutMs: Math.min(config.upstreamTimeoutMs, STATE_CHECK_TIMEOUT_MS),
    fetch: base,
  });
  const state = new StateTracker(() => indexDb.get(), stateCore, {
    staleMs: config.coreStaleMs,
    log,
  });
  // caches follow the indexed tip; without monapablock.db they expire every 10 seconds instead
  const generation = () => state.localTip()?.block_index ?? -Math.floor(Date.now() / 10_000);
  return {
    config,
    log,
    get db() {
      return indexDb.get();
    },
    indexDb,
    core,
    coreFetch,
    coreRpc: config.coreRpcUrl
      ? new JsonRpcClient(config.coreRpcUrl, config.upstreamTimeoutMs, coreFetch)
      : null,
    backend: config.backendRpcUrl
      ? new JsonRpcClient(config.backendRpcUrl, config.upstreamTimeoutMs, base)
      : null,
    addr: options.addr ?? new AddrHandle(config.addrDbPath),
    state,
    cache: new BlockCache(config.cacheEntries, generation),
    rateLimiter: new RateLimiter(
      config.rateLimit > 0 ? Math.max(1, Math.ceil(config.rateLimit / config.workers)) : 0,
      config.rateWindowMs,
      config.rateLimitExempt,
    ),
    cbRateLimiter: new RateLimiter(
      config.cbRateLimit > 0 ? Math.max(1, Math.ceil(config.cbRateLimit / config.workers)) : 0,
      config.rateWindowMs,
      config.rateLimitExempt,
    ),
    v2Cache: new ResponseCache(config.v2CacheBytes, 512 * 1024, generation),
    txCache: new Lru(20_000),
    ipfsRateLimiter: new RateLimiter(
      config.ipfsRateLimit > 0 ? Math.max(1, Math.ceil(config.ipfsRateLimit / config.workers)) : 0,
      config.rateWindowMs,
      config.rateLimitExempt,
    ),
    ipfsCache: new BytesLru(config.ipfsCacheBytes),
    thumbRateLimiter: new RateLimiter(
      config.thumbRateLimit > 0
        ? Math.max(1, Math.ceil(config.thumbRateLimit / config.workers))
        : 0,
      config.rateWindowMs,
      config.rateLimitExempt,
    ),
    thumbCache: new BytesLru(config.thumbCacheBytes),
    ipfsFetch: base,
    v9Guard: config.v9Url ? new GuardView() : null,
    version,
  };
}
