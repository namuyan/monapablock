import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CORE_API_PORT,
  DEFAULT_MARKET_LIST_QUOTE_ASSETS,
  DEFAULT_QUOTE_ASSETS,
  DEFAULT_START_BLOCK,
  NETWORKS,
  type Network,
} from "./constants.ts";
import { DEFAULT_V1_FILE } from "./monacard-v1.ts";

/**
 * All settings come from environment variables (prefix MB_), so the same image
 * runs everywhere. `monapablock config` prints the effective values.
 */
export interface Config {
  network: Network;
  dataDir: string;
  dbPath: string;
  logLevel: string;

  /** counterparty-core (v11) API, e.g. http://127.0.0.1:4000 (no trailing slash). */
  coreUrl: string;
  /** Optional ZMQ publisher of counterparty-core, used only as a wake-up signal. */
  coreZmqUrl: string | null;
  /** Poll interval (ms) when no ZMQ signal is available. */
  pollIntervalMs: number;
  /** Height of the first block to index when the database is empty. */
  startBlock: number;
  /** Deepest automatic rollback on a reorganization; deeper ones need `reindex`. */
  maxReorgDepth: number;

  host: string;
  port: number;
  workers: number;
  /** Header that carries the client's IP: none, X-Forwarded-For (Caddy) or CF-Connecting-IP (cloudflared). */
  trustProxy: TrustProxy;
  /** Paths that accept counterblock JSON-RPC requests. */
  rpcPaths: string[];
  /** Access-Control-Allow-Origin of the JSON-RPC, the status and /v2/* (null: none). */
  corsAllowOrigin: string | null;

  quoteAssets: string[];
  marketListQuoteAssets: string[];

  /**
   * Legacy API v1 JSON-RPC of counterparty-core (`--enable-api-v1`, `--rpc-port`), used only by
   * `proxy_to_counterpartyd`. null (the default) disables that method. Credentials may be given
   * in the URL (http://user:pass@127.0.0.1:5130).
   */
  coreRpcUrl: string | null;
  /**
   * Most concurrent requests to counterparty-core from all API workers together (core's waitress
   * has 10 threads). Each worker gets ceil(coreConcurrency / workers).
   */
  coreConcurrency: number;
  /** Requests per IP per window on /v2/* and /esplora/* (0 disables). Split across workers. */
  rateLimit: number;
  /** Requests per IP per window on the counterblock JSON-RPC and status (0 disables). */
  cbRateLimit: number;
  /** Always RATE_WINDOW_MS (30 seconds). */
  rateWindowMs: number;
  /** IPs never rate limited (core calling the Esplora adapter from the same host). */
  rateLimitExempt: string[];
  /** Bytes of proxied /v2 GET responses cached per worker (0 disables). */
  v2CacheBytes: number;
  /** Timeout for requests to core and Monacoin Core. */
  upstreamTimeoutMs: number;
  /** Interval of the progress / status logs of `index`, `addrindex` and the thumbnail worker. */
  logIntervalMs: number;
  /** How long serve keeps using core's last state while core does not answer (0: never). */
  coreStaleMs: number;
  /** get_raw_transactions: most events (and orders) of an address read from core. */
  rawTxMaxEvents: number;
  /** Entries in the per-worker response cache (cleared on every new block). */
  cacheEntries: number;
  /** Forward /v2/* to core. */
  v2Proxy: boolean;
  /** POST paths allowed through the /v2 proxy (everything else is GET only). */
  v2PostPaths: string[];
  /** Largest accepted request body in bytes. */
  bodyLimit: number;

  /**
   * Monacoin Core RPC, e.g. http://user:pass@127.0.0.1:9402. Required by `addrindex` (blocks)
   * and by the Esplora /txs endpoints (getrawtransaction; Monacoin Core needs txindex=1).
   */
  backendRpcUrl: string | null;
  /** Address index (UTXOs, recent transactions, public keys) built by `addrindex`. */
  addrDbPath: string;
  /** Blocks of spent outputs kept for rollbacks; deeper reorganizations need a rebuild. */
  addrUndoBlocks: number;
  /** Newest transactions kept per address (Esplora /txs pages are 25). */
  addrHistory: number;
  /** Blocks fetched per JSON-RPC batch by `addrindex`. */
  addrBatch: number;
  /** SQLite page cache of the `addrindex` writer, in MB. */
  addrCacheMb: number;
  /**
   * `addrindex` mirrors Monacoin Core's mempool at the tip; Esplora /utxo (core's compose
   * with allow_unconfirmed_inputs), /txs and get_chain_address_info include it.
   * false: confirmed only.
   */
  addrMempool: boolean;
  /** How often `addrindex` compares the mempool (and checks for a block) at the tip. */
  addrMempoolMs: number;
  /** IPFS (kubo) HTTP API (MB_IPFS_API_URL, default http://127.0.0.1:5001); null when MB_IPFS is off. */
  ipfsApiUrl: string | null;
  /** `index` fetches extended asset info (.json descriptions) once an hour. */
  extInfoFetch: boolean;
  /** `index` pins the CIDs seen on chain (Monacard images, ipfs:// asset info) every 5 minutes. */
  ipfsPin: boolean;
  /** Serve /ipfs/<cid>[/path] from the IPFS node, for CIDs seen on chain only. */
  ipfsProxy: boolean;
  /** Let other sites use /ipfs/ (CORS, and requests marked Sec-Fetch-Site: cross-site). */
  ipfsProxyCrossSite: boolean;
  /** Largest content served by /ipfs/, in bytes. */
  ipfsProxyMaxBytes: number;
  /** Requests per IP per window on /ipfs/ (0 disables). Split across workers. */
  ipfsRateLimit: number;
  /** Bytes of /ipfs/ content cached per worker (0 disables). */
  ipfsCacheBytes: number;
  /** `index` makes WebP thumbnails of Monacard images; `serve` returns them at /thumb/<cid>.webp. */
  thumbs: boolean;
  /** The thumbnail database (MB_DATA_DIR/thumbs.db). */
  thumbDbPath: string;
  /** Thumbnail box width in pixels (height is width × 10 / 7, the Monacard ratio). */
  thumbWidth: number;
  /** Size a thumbnail should stay under, in bytes (the WebP quality is lowered until it does). */
  thumbMaxBytes: number;
  /** Send Access-Control-Allow-Origin: * on /esplora/ (other sites' scripts may read it). */
  esploraCrossSite: boolean;
  /** Let other sites use /thumb/ (CORS, and requests marked Sec-Fetch-Site: cross-site). */
  thumbCrossSite: boolean;
  /** Requests per IP per window on /thumb/ (0 disables). Split across workers. */
  thumbRateLimit: number;
  /** Bytes of thumbnails cached per worker (0 disables). */
  thumbCacheBytes: number;
  /**
   * Monacard 1.0 list (share/monacard-v1.json or MB_MONACARD_V1_FILE): the API returns these
   * cards (ver "1") for assets the chain never made a card, and `index` pins and thumbnails
   * their images. null when MB_MONACARD_V1 is off.
   */
  monacardV1File: string | null;
  /**
   * POST /api/upload_image (card.mona.jp compatible): add a card image to the IPFS node
   * without pinning it; `index` pins it once a card on chain names its CID. Needs MB_IPFS.
   */
  monacardUpload: boolean;
  /** Uploads per IP per hour (0 disables the limit). Split across workers. */
  uploadRateLimit: number;
  /** Uploads per hour from all IPs together (0 disables the limit). Split across workers. */
  uploadTotalPerHour: number;
  /** Serve the web UI on /ui/. */
  ui: boolean;
  /**
   * Base URL the web UI puts in front of a CID to show an image: "/ipfs/" (this service's
   * proxy) or a gateway such as https://ipfs.example.org/ipfs/. null: the UI shows no images.
   */
  uiIpfsGateway: string | null;
  /**
   * The UI may page through every card, market and dispenser (otherwise: the newest page, and
   * more only for search results).
   */
  uiBrowse: boolean;
  /** Quote assets offered by the UI's market list ("all" is the union of them). */
  uiMarketQuotes: string[];

  /**
   * counterblock JSON-RPC of a Monaparty v9 node (e.g. https://monapa.electrum-mona.org/_api).
   * When set, `serve` compares the newest blocks' ledger_hash and txlist_hash with it and the
   * ledger APIs answer 503 while they differ or while v9 cannot be checked (src/api/v9-guard.ts).
   * null (the default): no check.
   */
  v9Url: string | null;
  /** How often the v9 check runs. */
  v9IntervalMs: number;
  /** Newest blocks compared on each check (one get_blocks request, at most 249). */
  v9Depth: number;
  /** v9 failing to answer (errors, down) for this long stops the ledger APIs. */
  v9ErrorGraceMs: number;
  /** v9 behind v11 (or no block to compare) for this long stops the ledger APIs. */
  v9LagGraceMs: number;
  /** v11 behind v9 (or core not answering the check) for this long stops the ledger APIs. */
  v9BehindGraceMs: number;
  /** A mismatch stops the ledger APIs once seen in this many checks in a row… */
  v9MismatchChecks: number;
  /** …spanning at least this long. */
  v9MismatchMinMs: number;

  /** Refuse to broadcast while Monacoin Core has fewer connections than this (0: never). */
  minPeers: number;
  /** /healthz answers 503 when the last block is older than this (0: not checked). */
  tipMaxAgeMs: number;
}

// mainnet 4130 and testnet4 14130 avoid counterblock (v9: 4100, 14100); regtest avoids 24100,
// the default RPC (API v1) port of counterparty-core on regtest
const DEFAULT_PORTS: Record<Network, number> = { mainnet: 4130, testnet4: 14130, regtest: 24200 };

/** Expand a leading "~" (shells do not expand it inside quotes or .env files). */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, fallback: string): string {
  const v = env[key];
  return v === undefined || v === "" ? fallback : v;
}

function optStr(env: Env, key: string): string | null {
  const v = env[key];
  return v === undefined || v === "" ? null : v.replace(/\/+$/, "");
}

function int(env: Env, key: string, fallback: number): number {
  const v = env[key];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${key} must be a non-negative integer: ${v}`);
  return n;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const v = env[key];
  if (v === undefined || v === "") return fallback;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  throw new Error(`${key} must be a boolean: ${v}`);
}

export const TRUST_PROXY = ["none", "xff", "cf"] as const;
export type TrustProxy = (typeof TRUST_PROXY)[number];

function trustProxy(env: Env): TrustProxy {
  const v = env.MB_TRUST_PROXY;
  if (v === undefined || v === "") return "none";
  const m = TRUST_PROXY.find((x) => x === v.toLowerCase());
  if (m === undefined) {
    throw new Error(
      `MB_TRUST_PROXY must be one of ${TRUST_PROXY.join(", ")} (xff behind Caddy, cf behind cloudflared): ${v}`,
    );
  }
  return m;
}

function list(env: Env, key: string, fallback: readonly string[]): string[] {
  const v = env[key];
  if (v === undefined || v === "") return [...fallback];
  return v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** A UI base URL setting: ends in "/"; "none" turns it off; unset gives `fallback`. */
function uiBase(env: Env, key: string, fallback: string | null): string | null {
  const v = env[key];
  if (v === undefined || v === "") return fallback;
  if (v === "none") return null;
  if (!/^(https?:\/\/[^\s"'<>]+|\/[^\s"'<>]*)$/.test(v)) {
    throw new Error(`${key} must be an http(s) URL or a path: ${v}`);
  }
  return v.endsWith("/") ? v : `${v}/`;
}

/** MB_V9_URL: an http(s) URL kept as given (counterblock may need its trailing slash). */
function v9Url(env: Env): string | null {
  const v = env.MB_V9_URL?.trim();
  if (v === undefined || v === "") return null;
  if (!/^https?:\/\/[^\s]+$/.test(v)) throw new Error(`MB_V9_URL must be an http(s) URL: ${v}`);
  return v;
}

/** MB_CORS_ALLOW_ORIGIN: unset gives "*", "none" sends no CORS headers. */
function corsOrigin(v: string | null): string | null {
  if (v === null) return "*";
  return v === "none" ? null : v;
}

/** The window of every rate limit (MB_RATE_LIMIT, MB_IPFS_RATE_LIMIT, MB_THUMB_RATE_LIMIT). */
export const RATE_WINDOW_MS = 30_000;

export function loadConfig(env: Env = process.env): Config {
  const network = str(env, "MB_NETWORK", "mainnet");
  if (!(NETWORKS as readonly string[]).includes(network)) {
    throw new Error(`MB_NETWORK must be one of ${NETWORKS.join(", ")}: ${network}`);
  }
  const net = network as Network;
  const dataDir = path.resolve(expandHome(str(env, "MB_DATA_DIR", `~/.monapablock/${net}`)));
  const coreUrl = optStr(env, "MB_CORE_URL") ?? `http://127.0.0.1:${DEFAULT_CORE_API_PORT[net]}`;
  // MB_IPFS switches everything that needs the IPFS node: pinning, ipfs:// extended info,
  // /ipfs/ and thumbnails
  const ipfs = bool(env, "MB_IPFS", false);
  const ipfsProxy = ipfs && bool(env, "MB_IPFS_PROXY", true);
  const thumbs = ipfs && bool(env, "MB_THUMBS", true);

  return {
    network: net,
    dataDir,
    dbPath: path.join(dataDir, "monapablock.db"),
    logLevel: str(env, "MB_LOG_LEVEL", "info"),
    coreUrl,
    coreZmqUrl: optStr(env, "MB_CORE_ZMQ_URL"),
    pollIntervalMs: int(env, "MB_POLL_INTERVAL_MS", 3000),
    startBlock: int(env, "MB_START_BLOCK", DEFAULT_START_BLOCK[net]),
    maxReorgDepth: int(env, "MB_MAX_REORG_DEPTH", 100),
    host: str(env, "MB_HOST", "127.0.0.1"),
    port: int(env, "MB_PORT", DEFAULT_PORTS[net]),
    workers: Math.max(1, int(env, "MB_WORKERS", 2)),
    trustProxy: trustProxy(env),
    rpcPaths: list(env, "MB_RPC_PATHS", ["/api", "/api/"]),
    corsAllowOrigin: corsOrigin(optStr(env, "MB_CORS_ALLOW_ORIGIN")),
    quoteAssets: list(env, "MB_QUOTE_ASSETS", DEFAULT_QUOTE_ASSETS),
    marketListQuoteAssets: list(
      env,
      "MB_MARKET_LIST_QUOTE_ASSETS",
      DEFAULT_MARKET_LIST_QUOTE_ASSETS,
    ),
    coreRpcUrl: optStr(env, "MB_CORE_RPC_URL"),
    coreConcurrency: Math.max(1, int(env, "MB_CORE_CONCURRENCY", 8)),
    upstreamTimeoutMs: Math.max(1, int(env, "MB_UPSTREAM_TIMEOUT_MS", 30_000)),
    coreStaleMs: Math.max(0, int(env, "MB_CORE_STALE_MS", 60_000)),
    logIntervalMs: Math.max(1000, int(env, "MB_LOG_INTERVAL_MS", 60_000)),
    rawTxMaxEvents: Math.max(1000, int(env, "MB_RAW_TX_MAX_EVENTS", 20_000)),
    cacheEntries: int(env, "MB_CACHE_ENTRIES", 5000),
    rateLimit: Math.max(0, int(env, "MB_RATE_LIMIT", 30)),
    cbRateLimit: Math.max(0, int(env, "MB_CB_RATE_LIMIT", 60)),
    rateWindowMs: RATE_WINDOW_MS,
    rateLimitExempt: list(env, "MB_RATE_LIMIT_EXEMPT", ["127.0.0.1", "::1", "::ffff:127.0.0.1"]),
    v2CacheBytes: Math.max(0, int(env, "MB_V2_CACHE_MB", 64)) * 1024 * 1024,
    v2Proxy: bool(env, "MB_V2_PROXY", true),
    v2PostPaths: list(env, "MB_V2_POST_PATHS", [
      "/v2/bitcoin/transactions",
      "/v2/bitcoin/transactions/decode",
    ]),
    bodyLimit: Math.max(1024, int(env, "MB_BODY_LIMIT", 1_048_576)),
    addrDbPath: path.join(dataDir, "addrindex.db"),
    addrUndoBlocks: Math.max(10, int(env, "MB_ADDR_UNDO_BLOCKS", 1000)),
    addrHistory: Math.max(1, int(env, "MB_ADDR_HISTORY", 50)),
    addrBatch: Math.max(1, int(env, "MB_ADDR_BATCH", 50)),
    addrCacheMb: Math.max(2, int(env, "MB_ADDR_CACHE_MB", 128)),
    addrMempool: bool(env, "MB_ADDR_MEMPOOL", true),
    addrMempoolMs: Math.max(200, int(env, "MB_ADDR_MEMPOOL_MS", 1000)),
    backendRpcUrl: optStr(env, "MB_BACKEND_RPC_URL"),
    ipfsApiUrl: ipfs ? (optStr(env, "MB_IPFS_API_URL") ?? "http://127.0.0.1:5001") : null,
    extInfoFetch: bool(env, "MB_EXTINFO_FETCH", true),
    ipfsPin: bool(env, "MB_IPFS_PIN", true),
    ipfsProxy,
    ipfsProxyCrossSite: bool(env, "MB_IPFS_PROXY_CROSS_SITE", false),
    ipfsProxyMaxBytes: Math.max(1, int(env, "MB_IPFS_PROXY_MAX_MB", 10)) * 1024 * 1024,
    ipfsRateLimit: Math.max(0, int(env, "MB_IPFS_RATE_LIMIT", 30)),
    ipfsCacheBytes: Math.max(0, int(env, "MB_IPFS_CACHE_MB", 64)) * 1024 * 1024,
    thumbs,
    thumbDbPath: path.join(dataDir, "thumbs.db"),
    thumbWidth: Math.min(2000, Math.max(70, int(env, "MB_THUMB_WIDTH", 420))),
    thumbMaxBytes: Math.max(10, int(env, "MB_THUMB_MAX_KB", 100)) * 1024,
    thumbCrossSite: bool(env, "MB_THUMB_CROSS_SITE", true),
    esploraCrossSite: bool(env, "MB_ESPLORA_CROSS_SITE", true),
    thumbRateLimit: Math.max(0, int(env, "MB_THUMB_RATE_LIMIT", 200)),
    thumbCacheBytes: Math.max(0, int(env, "MB_THUMB_CACHE_MB", 32)) * 1024 * 1024,
    monacardV1File: bool(env, "MB_MONACARD_V1", true)
      ? path.resolve(expandHome(str(env, "MB_MONACARD_V1_FILE", DEFAULT_V1_FILE)))
      : null,
    monacardUpload: ipfs && bool(env, "MB_MONACARD_UPLOAD", false),
    uploadRateLimit: Math.max(0, int(env, "MB_UPLOAD_RATE_LIMIT", 10)),
    uploadTotalPerHour: Math.max(0, int(env, "MB_UPLOAD_TOTAL_PER_HOUR", 200)),
    ui: bool(env, "MB_UI", true),
    uiIpfsGateway: uiBase(env, "MB_UI_IPFS_GATEWAY", ipfsProxy ? "/ipfs/" : null),
    uiBrowse: bool(env, "MB_UI_BROWSE", false),
    uiMarketQuotes: list(env, "MB_UI_MARKET_QUOTES", ["XMP", "MPYEN", "MONANA"]),
    v9Url: v9Url(env),
    v9IntervalMs: Math.max(10_000, int(env, "MB_V9_INTERVAL_MS", 90_000)),
    v9Depth: Math.min(249, Math.max(1, int(env, "MB_V9_DEPTH", 10))),
    v9ErrorGraceMs: Math.max(1, int(env, "MB_V9_ERROR_GRACE_MIN", 60)) * 60_000,
    v9LagGraceMs: Math.max(1, int(env, "MB_V9_LAG_GRACE_MIN", 240)) * 60_000,
    v9BehindGraceMs: Math.max(1, int(env, "MB_V9_BEHIND_GRACE_MIN", 15)) * 60_000,
    v9MismatchChecks: Math.max(1, int(env, "MB_V9_MISMATCH_CHECKS", 3)),
    v9MismatchMinMs: Math.max(0, int(env, "MB_V9_MISMATCH_MIN", 5)) * 60_000,
    // a regtest node has no peers and makes blocks only on demand
    minPeers: Math.max(0, int(env, "MB_MIN_PEERS", net === "regtest" ? 0 : 1)),
    tipMaxAgeMs: Math.max(0, int(env, "MB_TIP_MAX_AGE_MIN", net === "mainnet" ? 60 : 0)) * 60_000,
  };
}

/** Config with secrets masked, for logs and `monapablock config`. */
export function redactConfig(config: Config): Config {
  const mask = (u: string | null) => (u === null ? null : u.replace(/\/\/[^@/]*@/, "//***@"));
  return {
    ...config,
    backendRpcUrl: mask(config.backendRpcUrl),
    coreUrl: mask(config.coreUrl) ?? "",
    coreRpcUrl: mask(config.coreRpcUrl),
    ipfsApiUrl: mask(config.ipfsApiUrl),
    v9Url: mask(config.v9Url),
  };
}
