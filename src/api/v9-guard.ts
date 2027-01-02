import { CoreClient } from "../core-client/client.ts";
import type { Config } from "../shared/config.ts";
import type { Logger } from "../shared/log.ts";
import { redactText } from "./redact.ts";
import { UPLOAD_PATH } from "./upload.ts";

/**
 * v9 reference check (MB_V9_URL).
 *
 * While v11 is new, Monaparty v9 is the reference: v11 is a rebase of v9 and every block so far
 * gives the same ledger_hash and txlist_hash, but a transaction nobody has sent yet could still
 * be read differently. A metaprotocol has no rule that picks the right ledger when two
 * implementations disagree, so a user who acts on a diverged ledger is the one who loses. The
 * guard compares the newest blocks with a v9 counterblock and makes the ledger APIs answer 503
 * when the ledgers differ, or when v9 cannot be checked for too long.
 *
 * - v9: counterblock's JSON-RPC, proxy_to_counterpartyd("get_running_info") for its tip and
 *   proxy_to_counterpartyd("get_blocks") for the rows of the blocks table (ledger_hash,
 *   txlist_hash, block_hash). Two requests per check.
 * - v11: counterparty-core's /v2/blocks/last and /v2/blocks (not rate limited).
 * - Only blocks with the same block_hash on both sides are compared; a different block_hash is a
 *   reorganization in progress (or a node on another chain). Every check takes the newest
 *   `depth` blocks again, so blocks replaced by a reorganization are compared again.
 * - The consensus hashes are chained (each includes the previous one), so once the ledgers
 *   differ every later block differs too, until the wrong side is fixed and reparsed. A mismatch
 *   counts once it is seen in MB_V9_MISMATCH_CHECKS (3) checks in a row over at least
 *   MB_V9_MISMATCH_MIN (5) minutes (a public v9 node sometimes answers wrongly for a minute or
 *   two), and the guard lifts by itself once the blocks match again.
 * - v11 has to keep up as well: when its Monacoin Core loses the network, v11 stops at an old block
 *   whose hashes still match, and everything on this server agrees with that height. Only v9's
 *   height shows it, so v11 more than LAG_TOLERANCE_BLOCKS behind for MB_V9_BEHIND_GRACE_MIN (15)
 *   minutes stops the APIs too, and so does core not answering the check for that long.
 * - The check runs once (in the cluster primary, or in the only process) and its state is sent
 *   to the API workers.
 */

export type GuardStatus =
  | "checking"
  | "ok"
  | "lagging"
  | "behind"
  | "core_unreachable"
  | "unreachable"
  | "mismatch";

export interface GuardMismatch {
  block_index: number;
  block_hash: string;
  v9: { ledger_hash: string; txlist_hash: string };
  v11: { ledger_hash: string; txlist_hash: string };
}

export interface GuardState {
  status: GuardStatus;
  /** The ledger APIs answer 503 while this is true. */
  blocking: boolean;
  /** Why the status is not ok (English, returned by the API). */
  reason: string | null;
  v9Height: number | null;
  v11Height: number | null;
  /** Highest block whose hashes were seen equal. */
  matchedHeight: number | null;
  /** When a check last saw equal hashes (ms since the epoch). */
  lastMatchAt: number | null;
  /** When the current not-ok condition began (ms since the epoch). */
  since: number | null;
  checkedAt: number | null;
  mismatch: GuardMismatch | null;
}

/** IPC message from the cluster primary to the API workers. */
export const GUARD_MESSAGE = "monapablock:v9-guard";

export interface GuardMessage {
  type: typeof GUARD_MESSAGE;
  state: GuardState;
}

export function isGuardMessage(m: unknown): m is GuardMessage {
  return (
    typeof m === "object" &&
    m !== null &&
    (m as { type?: unknown }).type === GUARD_MESSAGE &&
    typeof (m as { state?: unknown }).state === "object"
  );
}

/** One side a few blocks behind the other is normal (each side parses a new block when it sees it). */
export const LAG_TOLERANCE_BLOCKS = 3;

/**
 * core answers 503 "Counterparty not ready" on most routes for a moment whenever blocks come in
 * quick succession, so a failed check of v11 is repeated soon and shown only once it has lasted.
 */
export const CORE_RETRY_MS = 15_000;
export const CORE_NOTICE_MS = 3 * 60_000;

/**
 * The public v9 node is slow at busy times: it reaches a new block about 10 s after us and
 * answers 525 (not caught up) for a moment when blocks come in a row. An error from v9, or v9
 * more than LAG_TOLERANCE_BLOCKS behind, is shown only once it lasts this long; until then the
 * last state stays (the graces that stop the APIs still count from the first sight). No extra
 * checks are made, so as not to add to v9's load.
 */
export const V9_NOTICE_MS = 5 * 60_000;

/** API v2: composing a send of MONA only builds a Monacoin transaction (no ledger is read). */
const MONA_SEND_COMPOSE = /^\/v2\/addresses\/[^/]+\/compose\/send$/;

/**
 * Paths the guard leaves alone: they do not read the Monaparty ledger (static pages, IPFS
 * contents and thumbnails, the image upload, health, Esplora and core's /v2/bitcoin/* which are
 * Monacoin chain data only, core's /v2/ info, and composing a send of MONA). So a wallet can still
 * send and receive MONA while the ledger APIs are stopped. The path is normalized first
 * ("/v2/bitcoin/../assets" is /v2/assets).
 */
export function isGuardExempt(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url, "http://localhost");
  } catch {
    return false;
  }
  const p = u.pathname.replace(/\/+$/, "") || "/";
  if (MONA_SEND_COMPOSE.test(p)) {
    const asset = u.searchParams.getAll("asset");
    return asset.length === 1 && asset[0] === "MONA";
  }
  return (
    p === "/" ||
    p === "/v2" ||
    p === "/robots.txt" ||
    p === "/healthz" ||
    p === UPLOAD_PATH ||
    p === "/ui" ||
    p.startsWith("/ui/") ||
    p.startsWith("/ipfs/") ||
    p.startsWith("/thumb/") ||
    p.startsWith("/esplora/") ||
    p === "/v2/bitcoin" ||
    p.startsWith("/v2/bitcoin/")
  );
}

/**
 * counterblock JSON-RPC methods that read only Monacoin (Monacoin Core, addrindex, core's
 * /v2/bitcoin/*): they keep working while the guard blocks.
 */
export const GUARD_EXEMPT_METHODS: ReadonlySet<string> = new Set([
  "is_ready",
  "get_chain_block_height",
  "get_chain_address_info",
  "get_chain_txns_status",
  "get_optimal_fee_per_kb",
  "get_pubkey_for_address",
  "get_script_pub_key",
  "get_insight_block_info",
  "broadcast_tx",
]);

/** The method of a JSON-RPC body when the guard lets it through, else null. */
export function guardExemptMethod(rawBody: string): string | null {
  try {
    const m = (JSON.parse(rawBody) as { method?: unknown } | null)?.method;
    return typeof m === "string" && GUARD_EXEMPT_METHODS.has(m) ? m : null;
  } catch {
    return null;
  }
}

/** The state as the API shows it (snake_case, seconds). */
export function publicGuardState(s: GuardState) {
  const sec = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));
  return {
    status: s.status,
    blocking: s.blocking,
    reason: s.reason === null ? null : redactText(s.reason),
    v9_height: s.v9Height,
    v11_height: s.v11Height,
    matched_height: s.matchedHeight,
    last_match_at: sec(s.lastMatchAt),
    since: sec(s.since),
    checked_at: sec(s.checkedAt),
    mismatch: s.mismatch,
  };
}

/** The API workers' copy of the state (set from the checker or from the primary's messages). */
export class GuardView {
  private state: GuardState | null = null;

  set(s: GuardState): void {
    this.state = s;
  }

  get(): GuardState | null {
    return this.state;
  }

  /** The state when the APIs must answer 503, else null. */
  blocking(): GuardState | null {
    return this.state?.blocking ? this.state : null;
  }
}

interface V9Block {
  block_index: number;
  block_hash: string;
  ledger_hash: string | null;
  txlist_hash: string | null;
}

class V9Error extends Error {}

export interface CheckerOptions {
  /** counterblock JSON-RPC URL (e.g. https://monapa.electrum-mona.org/_api). */
  v9Url: string;
  core: Pick<CoreClient, "get">;
  depth: number;
  errorGraceMs: number;
  lagGraceMs: number;
  behindGraceMs: number;
  /** A mismatch stops the APIs once seen in this many checks in a row (failed checks do not break the run)… */
  mismatchChecks: number;
  /** …that span at least this long. */
  mismatchMinMs: number;
  timeoutMs: number;
  log: Logger;
  fetch?: typeof fetch;
  now?: () => number;
}

export class V9Checker {
  private readonly o: CheckerOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly startedAt: number;
  private s: GuardState;
  private errorSince: number | null = null;
  private lagSince: number | null = null;
  private behindSince: number | null = null;
  private coreErrorSince: number | null = null;
  /** Checks in a row that saw a mismatch, and when the first of them ran. */
  private mismatchRun = 0;
  private mismatchSince: number | null = null;

  constructor(options: CheckerOptions) {
    this.o = options;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    this.s = {
      status: "checking",
      blocking: false,
      reason: "not checked yet",
      v9Height: null,
      v11Height: null,
      matchedHeight: null,
      lastMatchAt: null,
      since: this.startedAt,
      checkedAt: null,
      mismatch: null,
    };
  }

  state(): GuardState {
    return this.s;
  }

  /** Is core failing to answer the check? Then the next one should not wait a whole interval. */
  coreFailing(): boolean {
    return this.coreErrorSince !== null;
  }

  private async rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const body = {
      jsonrpc: "2.0",
      id: 0,
      method: "proxy_to_counterpartyd",
      params: { method, params },
    };
    let res: Response;
    try {
      res = await this.fetchImpl(this.o.v9Url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.o.timeoutMs),
      });
    } catch (e) {
      throw new V9Error(`v9 ${method}: ${(e as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) throw new V9Error(`v9 ${method}: HTTP ${res.status} ${text.slice(0, 200)}`);
    let parsed: { result?: unknown; error?: unknown };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new V9Error(`v9 ${method}: invalid JSON ${text.slice(0, 200)}`);
    }
    if (parsed.error !== undefined && parsed.error !== null) {
      throw new V9Error(`v9 ${method}: ${JSON.stringify(parsed.error).slice(0, 200)}`);
    }
    return parsed.result as T;
  }

  private update(next: Partial<GuardState>): GuardState {
    const prev = this.s;
    this.s = { ...prev, ...next, checkedAt: this.now() };
    if (prev.status !== this.s.status || prev.blocking !== this.s.blocking) {
      const fields = { ...publicGuardState(this.s), reason: this.s.reason };
      if (this.s.blocking) this.o.log.error(fields, "v9 guard: ledger APIs stopped");
      else if (this.s.status === "ok") this.o.log.info(fields, "v9 guard: v9 and v11 match");
      else this.o.log.warn(fields, `v9 guard: ${this.s.status}`);
    }
    return this.s;
  }

  /** One check. Never throws. */
  async check(): Promise<GuardState> {
    const now = this.now();
    let h11: number;
    try {
      const last = await this.o.core.get<{ block_index: number }>("/v2/blocks/last");
      if (!last) throw new Error("no block");
      h11 = Number(last.block_index);
    } catch (e) {
      return this.coreUnreachable(now, (e as Error).message);
    }

    let h9: number;
    let top: number;
    let v9: Map<number, V9Block>;
    try {
      const info = await this.rpc<{ last_block?: V9Block | null }>("get_running_info", {});
      if (!info?.last_block) throw new V9Error("v9 get_running_info: no last_block");
      h9 = Number(info.last_block.block_index);
      top = Math.min(h9, h11);
      const indexes: number[] = [];
      for (let i = Math.max(0, top - this.o.depth + 1); i <= top; i++) indexes.push(i);
      const rows = await this.rpc<V9Block[]>("get_blocks", { block_indexes: indexes });
      if (!Array.isArray(rows)) throw new V9Error("v9 get_blocks: not a list");
      v9 = new Map(rows.map((b) => [Number(b.block_index), b]));
    } catch (e) {
      return this.unreachable(now, (e as Error).message, h11);
    }

    let v11: Map<number, V9Block>;
    try {
      const rows = await this.o.core.get<V9Block[]>("/v2/blocks", {
        cursor: top,
        limit: this.o.depth,
      });
      v11 = new Map((rows ?? []).map((b) => [Number(b.block_index), b]));
    } catch (e) {
      return this.coreUnreachable(now, (e as Error).message);
    }

    this.errorSince = null;
    this.coreErrorSince = null;
    let compared = 0;
    let matched: number | null = null;
    let mismatch: GuardMismatch | null = null;
    for (const [i, a] of [...v11].sort((x, y) => x[0] - y[0])) {
      const b = v9.get(i);
      if (!b || b.block_hash !== a.block_hash) continue;
      if (!a.ledger_hash || !a.txlist_hash || !b.ledger_hash || !b.txlist_hash) continue;
      compared++;
      if (a.ledger_hash === b.ledger_hash && a.txlist_hash === b.txlist_hash) {
        matched = i;
      } else {
        mismatch ??= {
          block_index: i,
          block_hash: a.block_hash,
          v9: { ledger_hash: b.ledger_hash, txlist_hash: b.txlist_hash },
          v11: { ledger_hash: a.ledger_hash, txlist_hash: a.txlist_hash },
        };
      }
    }
    const heights = { v9Height: h9, v11Height: h11 };

    if (mismatch) {
      this.mismatchRun++;
      this.mismatchSince ??= now;
      const confirmed =
        this.s.status === "mismatch" ||
        (this.mismatchRun >= this.o.mismatchChecks &&
          now - this.mismatchSince >= this.o.mismatchMinMs);
      if (!confirmed) {
        this.o.log.warn(
          { mismatch, checks: this.mismatchRun },
          "v9 guard: hashes differ; checking again before stopping",
        );
        return this.update({ ...heights });
      }
      return this.update({
        ...heights,
        status: "mismatch",
        blocking: true,
        reason: `the ledger of v11 differs from v9 at block ${mismatch.block_index}`,
        since: this.s.status === "mismatch" ? this.s.since : this.mismatchSince,
        mismatch,
      });
    }
    this.mismatchRun = 0;
    this.mismatchSince = null;
    const progress =
      matched === null
        ? {}
        : { matchedHeight: Math.max(matched, this.s.matchedHeight ?? 0), lastMatchAt: now };

    if (h11 < h9 - LAG_TOLERANCE_BLOCKS) {
      this.lagSince = null;
      return this.update({ ...heights, ...progress, ...this.behind(now, h9, h11) });
    }
    this.behindSince = null;

    if (compared === 0 || h9 < h11 - LAG_TOLERANCE_BLOCKS) {
      this.lagSince ??= now;
      // a moment (v9 busy, blocks in a row, a reorganization) is not shown
      if (!this.s.blocking && now - this.lagSince < V9_NOTICE_MS) {
        return this.update({ ...heights, ...progress });
      }
      const reason =
        compared === 0
          ? `no block to compare: v9 and v11 have different block hashes (v9 ${h9}, v11 ${h11})`
          : `v9 is ${h11 - h9} blocks behind v11 (v9 ${h9}, v11 ${h11})`;
      return this.update({
        ...heights,
        ...progress,
        status: "lagging",
        blocking: now - this.lagSince >= this.o.lagGraceMs,
        reason,
        since: this.lagSince,
        mismatch: null,
      });
    }
    this.lagSince = null;
    return this.update({
      ...heights,
      ...progress,
      status: "ok",
      blocking: false,
      reason: null,
      since: null,
      mismatch: null,
    });
  }

  private behind(now: number, h9: number, h11: number): Partial<GuardState> {
    this.behindSince ??= now;
    return {
      status: "behind",
      blocking: now - this.behindSince >= this.o.behindGraceMs,
      reason: `v11 is ${h9 - h11} blocks behind v9 (v9 ${h9}, v11 ${h11})`,
      since: this.behindSince,
      mismatch: null,
    };
  }

  private coreUnreachable(now: number, err: string): GuardState {
    this.coreErrorSince ??= now;
    this.o.log.debug({ err }, "v9 guard: v11 check failed");
    if (this.s.status === "mismatch") return this.update({});
    // not worth a word yet: keep the last state (its checkedAt tells how old it is)
    if (now - this.coreErrorSince < CORE_NOTICE_MS) return this.s;
    return this.update({
      status: "core_unreachable",
      // what already stopped the APIs is not over because core went away
      blocking: this.s.blocking || now - this.coreErrorSince >= this.o.behindGraceMs,
      reason: `v11 cannot be checked: ${err}`,
      since: this.coreErrorSince,
      mismatch: null,
    });
  }

  private unreachable(now: number, err: string, h11: number): GuardState {
    this.errorSince ??= now;
    this.coreErrorSince = null;
    this.o.log.debug({ err }, "v9 guard: v9 check failed");
    // a confirmed mismatch stays until a check shows the blocks match again
    if (this.s.status === "mismatch") return this.update({ v11Height: h11, reason: this.s.reason });
    // neither is v11 being behind, until it reaches the height v9 last had
    const h9 = this.s.v9Height;
    if (this.behindSince !== null && h9 !== null && h11 < h9 - LAG_TOLERANCE_BLOCKS) {
      return this.update({ v11Height: h11, ...this.behind(now, h9, h11) });
    }
    this.behindSince = null;
    // a moment (v9 busy: 525, 5xx, a timeout) is not shown; keep the last state
    if (now - this.errorSince < V9_NOTICE_MS) return this.update({ v11Height: h11 });
    return this.update({
      v11Height: h11,
      status: "unreachable",
      blocking: now - this.errorSince >= this.o.errorGraceMs,
      reason: `v9 cannot be checked: ${err}`,
      since: this.errorSince,
      mismatch: null,
    });
  }
}

export interface RunningGuard {
  state(): GuardState;
  stop(): void;
}

/** Check now and every MB_V9_INTERVAL_MS; `onState` gets the state after every check. */
export function startV9Guard(
  config: Config,
  log: Logger,
  onState: (s: GuardState) => void,
  options: { fetch?: typeof fetch } = {},
): RunningGuard {
  if (!config.v9Url) throw new Error("MB_V9_URL is not set");
  const checker = new V9Checker({
    v9Url: config.v9Url,
    core: new CoreClient(config.coreUrl, {
      timeoutMs: config.upstreamTimeoutMs,
      fetch: options.fetch,
    }),
    depth: config.v9Depth,
    errorGraceMs: config.v9ErrorGraceMs,
    lagGraceMs: config.v9LagGraceMs,
    behindGraceMs: config.v9BehindGraceMs,
    mismatchChecks: config.v9MismatchChecks,
    mismatchMinMs: config.v9MismatchMinMs,
    timeoutMs: config.upstreamTimeoutMs,
    log,
    fetch: options.fetch,
  });
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const run = async () => {
    onState(await checker.check());
    if (!stopped) {
      const wait = checker.coreFailing()
        ? Math.min(CORE_RETRY_MS, config.v9IntervalMs)
        : config.v9IntervalMs;
      timer = setTimeout(run, wait);
    }
  };
  log.info(
    {
      depth: config.v9Depth,
      intervalMs: config.v9IntervalMs,
      errorGraceMin: config.v9ErrorGraceMs / 60_000,
      lagGraceMin: config.v9LagGraceMs / 60_000,
      behindGraceMin: config.v9BehindGraceMs / 60_000,
    },
    "v9 guard: comparing ledger_hash and txlist_hash with v9",
  );
  onState(checker.state());
  void run();
  return {
    state: () => checker.state(),
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
