/**
 * Load test: the old stack (counterblock + counterparty-server v9 API v1) against the new one
 * (monapablock + core v11 API v2 + monapablock's Esplora adapter), with the same request lists.
 *
 *   node scripts/loadtest.ts <command> [options]
 *
 * Commands:
 *   init      write a template config to <dir>/config.json (edit the URLs)
 *   prepare   build <dir>/data.json (addresses, assets, pairs, raw txs, compose inputs) from the
 *             new API, so that both stacks are asked with the same lists
 *   check     one request per case and target: status, time, size, error (a dry run)
 *   run       measure one target with one stage (see below); results in <dir>/<time>_<target>_<stage>/
 *
 * Options:
 *   --dir DIR          working directory (loadtest-out; in .gitignore)
 *   --target old|new   target of run/check (check: both when omitted)
 *   --stage S          latency | step | soak | spike
 *   --cases A,B        case ids (R1..R12, V1..V8; default depends on the stage)
 *   --skip A,B         leave these cases out (e.g. --skip R11)
 *   --mode M           cold | warm | both (latency: both, others: cold)
 *   --n N              latency: requests per case and mode (50)
 *   --interval MS      latency: pause between requests (1000)
 *   --conns A,B        step: concurrent connections per level (1,5,10,20,50,100);
 *                      soak/spike: connections (closed loop) or the in-flight cap with --rps
 *   --rps R            soak/spike: requests per second (open loop) instead of a closed loop
 *   --base-rps R       spike: rate of the recovery phase (rps / 2)
 *   --duration S       step: seconds per level (60), soak: seconds (2700), spike: seconds (30)
 *   --recover S        spike: seconds of the recovery phase (300)
 *   --pause S          step: pause between levels (5)
 *   --max-error-rate X step: skip the remaining levels of a case above this (0.5)
 *   --timeout MS       per request (60000)
 *   --label TEXT       added to the result directory name
 *   --no-watch         do not poll the block height (is_ready every 15 s)
 *   --min-sat N        prepare: MONA (in 1e-8) a compose address must hold (200000)
 *   --addresses N      prepare: distinct addresses and (address, asset) holdings (200). Above
 *                      the server's caches (e.g. 20000) the address cases miss them
 *   --each             check: every entry of the case's list (e.g. --cases V7 --each)
 *
 * The old side's API v1 is asked through counterblock's proxy_to_counterpartyd (the path a
 * wallet uses). Every request is written to requests.csv; report.txt / report.json summarise
 * them per phase, case, mode and connection count (p50/p95/p99/max of the successful ones,
 * requests/s, errors by kind). cpu.csv has the CPU of this machine (the load generator): when it
 * goes above 80% the numbers show the limit of this machine, not of the server.
 *
 * Only Node 22.18+ is needed (no npm install). The URLs and lists stay in --dir (not committed).
 */
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  type WriteStream,
  writeFileSync,
} from "node:fs";
import { cpus, hostname, loadavg } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

// ---------------------------------------------------------------------------------------------
// options, config, data

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: "string", default: "loadtest-out" },
    target: { type: "string" },
    stage: { type: "string" },
    cases: { type: "string" },
    skip: { type: "string" },
    mode: { type: "string" },
    n: { type: "string", default: "50" },
    interval: { type: "string", default: "1000" },
    conns: { type: "string" },
    rps: { type: "string" },
    "base-rps": { type: "string" },
    duration: { type: "string" },
    recover: { type: "string", default: "300" },
    pause: { type: "string", default: "5" },
    "max-error-rate": { type: "string", default: "0.5" },
    timeout: { type: "string", default: "60000" },
    label: { type: "string", default: "" },
    "no-watch": { type: "boolean", default: false },
    each: { type: "boolean", default: false },
    "min-sat": { type: "string", default: "200000" },
    addresses: { type: "string" },
  },
});

type Target = "old" | "new";
type Mode = "cold" | "warm";

interface Config {
  old: { rpc: string };
  new: { base: string; rpc?: string };
  /** extra params of v1 create_send / create_order */
  v1ComposeExtra?: Record<string, unknown>;
  /** extra query of v2 compose */
  v2ComposeQuery?: Record<string, string>;
  /** extra request headers (both targets) */
  headers?: Record<string, string>;
  /** addresses left out of the lists (e.g. one whose history makes a server fall over) */
  excludeAddresses?: string[];
  /** compose sources left out of V7/V8 only (the other lists stay as they are) */
  excludeCompose?: string[];
}

interface Holding {
  address: string;
  asset: string;
}

interface ComposeInput {
  address: string;
  destination: string;
  asset: string;
  quantity: number;
  /** asset asked for in the order (V8) */
  getAsset: string;
}

interface Data {
  created: string;
  source: string;
  height: number | null;
  addresses: string[];
  holdings: Holding[];
  assets: string[];
  pairs: [string, string][];
  /** recent Monaparty transactions: the raw tx and its Monaparty data (hex, without the prefix) */
  rawTxs: { txid: string; hex: string; data?: string; type?: string }[];
  compose: ComposeInput[];
}

const dir = opt.dir;
const configPath = join(dir, "config.json");
const dataPath = join(dir, "data.json");
const timeoutMs = num(opt.timeout, "timeout");

function num(v: string | undefined, name: string): number {
  const n = Number(v);
  if (v === undefined || !Number.isFinite(n) || n < 0) die(`--${name}: not a number: ${v}`);
  return n;
}

function die(msg: string): never {
  console.error(msg);
  process.exit(2);
}

function readJson<T>(path: string, what: string): T {
  if (!existsSync(path)) die(`${path} not found (${what})`);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function loadConfig(): Config {
  const c = readJson<Config>(configPath, "run `init` and edit it");
  if (!c.old?.rpc || !c.new?.base) die(`${configPath}: old.rpc and new.base are required`);
  if (/<[A-Z_]+>/.test(`${c.old.rpc}${c.new.base}`))
    die(`${configPath}: replace the <...> placeholders`);
  return c;
}

function newRpc(c: Config): string {
  return c.new.rpc ?? `${c.new.base.replace(/\/+$/, "")}/api/`;
}

function newBase(c: Config): string {
  return c.new.base.replace(/\/+$/, "");
}

function loadData(c: Config): Data {
  const d = readJson<Data>(dataPath, "run prepare");
  // data.json made before XMP was put last
  if (d.assets[0] === "XMP") d.assets.push(d.assets.shift() as string);
  const ex = new Set(c.excludeAddresses ?? []);
  if (ex.size) {
    d.addresses = d.addresses.filter((a) => !ex.has(a));
    d.holdings = d.holdings.filter((h) => !ex.has(h.address));
    d.compose = d.compose.filter((x) => !ex.has(x.address) && !ex.has(x.destination));
  }
  const exc = new Set(c.excludeCompose ?? []);
  if (exc.size) d.compose = d.compose.filter((x) => !exc.has(x.address));
  return d;
}

// ---------------------------------------------------------------------------------------------
// HTTP

interface Req {
  method: "GET" | "POST";
  url: string;
  body?: string;
  /** how the answer is judged */
  kind: "rpc" | "v2" | "esplora";
}

interface Res {
  status: number;
  /** ok | timeout | net | http_<code> | rpc | parse */
  result: string;
  ms: number;
  bytes: number;
  /** error text (rpc errors, http bodies), short */
  error?: string;
  headers?: Headers;
}

let extraHeaders: Record<string, string> = {};

function rpcReq(url: string, method: string, params: unknown): Req {
  return {
    method: "POST",
    url,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    kind: "rpc",
  };
}

async function send(req: Req): Promise<Res> {
  const t0 = performance.now();
  let status = 0;
  try {
    const r = await fetch(req.url, {
      method: req.method,
      headers: {
        ...(req.body !== undefined ? { "content-type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: req.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = r.status;
    const text = await r.text();
    const ms = performance.now() - t0;
    const bytes = Buffer.byteLength(text);
    if (status !== 200) {
      return {
        status,
        result: `http_${status}`,
        ms,
        bytes,
        error: short(text),
        headers: r.headers,
      };
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { status, result: "parse", ms, bytes, error: short(text), headers: r.headers };
    }
    const err = judge(req.kind, body);
    if (err !== null) return { status, result: "rpc", ms, bytes, error: err, headers: r.headers };
    return { status, result: "ok", ms, bytes, headers: r.headers };
  } catch (e) {
    const ms = performance.now() - t0;
    const name = (e as Error).name;
    const result = name === "TimeoutError" || name === "AbortError" ? "timeout" : "net";
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    return {
      status,
      result,
      ms,
      bytes: 0,
      error: short(cause?.code ?? cause?.message ?? String(e)),
    };
  }
}

/** null when the answer is a success */
function judge(kind: Req["kind"], body: unknown): string | null {
  if (kind === "esplora") return Array.isArray(body) ? null : "not an array";
  if (body === null || typeof body !== "object") return "not an object";
  const o = body as Record<string, unknown>;
  if (o.error !== undefined && o.error !== null) return short(errorText(o.error));
  if (kind === "rpc" && !("result" in o)) return "no result";
  return null;
}

function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    const data = o.data as Record<string, unknown> | string | undefined;
    if (data && typeof data === "object" && typeof data.message === "string") return data.message;
    if (typeof data === "string") return data;
    if (typeof o.message === "string") return o.message;
  }
  return JSON.stringify(e);
}

function short(s: string): string {
  return s.replace(/\s+/g, " ").slice(0, 160);
}

// ---------------------------------------------------------------------------------------------
// cases

const CASE_IDS = [
  "R1",
  "R2",
  "R3",
  "R4",
  "R5",
  "R6",
  "R7",
  "R8",
  "R9",
  "R10",
  "R11",
  "R12",
  "V1",
  "V2",
  "V3",
  "V4",
  "V5",
  "V6",
  "V7",
  "V8",
] as const;
type CaseId = (typeof CASE_IDS)[number];

const STEP_CASES: CaseId[] = ["R2", "R3", "R8", "R9", "V1", "V4", "V6", "V7"];

/** mixed load (SPAMTEST 4-2, an assumption): wallet 50%, explorer 30%, market 20% */
const MIX: [CaseId[], number][] = [
  [["R2", "R3", "V1", "V4", "V7"], 0.5],
  [["R4", "R5", "R6", "R12", "V2"], 0.3],
  [["R7", "R8", "R9", "R10", "V5"], 0.2],
];

const R12_COUNTS = [5, 10, 15, 20, 25, 30];

/** message types v9's unpack decodes (v11 transaction_type) */
const UNPACK_TYPES = new Set(["send", "enhanced_send"]);

function pick<T>(list: T[], mode: Mode, i: number, what: string): T {
  if (list.length === 0) die(`data.json has no ${what} (run prepare again)`);
  return list[mode === "warm" ? 0 : i % list.length] as T;
}

function buildRequest(id: CaseId, target: Target, c: Config, d: Data, mode: Mode, i: number): Req {
  const oldRpc = c.old.rpc;
  const mbRpc = newRpc(c);
  const base = newBase(c);
  const rpcUrl = target === "old" ? oldRpc : mbRpc;
  const cb = (method: string, params: unknown) => rpcReq(rpcUrl, method, params);
  const v1 = (method: string, params: unknown) =>
    rpcReq(oldRpc, "proxy_to_counterpartyd", { method, params });
  const v2 = (path: string): Req => ({ method: "GET", url: `${base}${path}`, kind: "v2" });
  const enc = encodeURIComponent;
  const addr = () => pick(d.addresses, mode, i, "addresses");
  const asset = () => pick(d.assets, mode, i, "assets");
  const pair = () => pick(d.pairs, mode, i, "pairs");

  switch (id) {
    case "R1":
      return cb("is_ready", {});
    case "R2":
      return cb("get_normalized_balances", { addresses: [addr()] });
    case "R3":
      return cb("get_chain_address_info", {
        addresses: [addr()],
        with_uxtos: true,
        with_last_txn_hashes: 5,
      });
    case "R4":
      return cb("get_assets_info", { assetsList: [asset()] });
    case "R5":
      return cb("get_asset_history", { asset: asset() });
    case "R6": {
      const h = pick(d.holdings, mode, i, "holdings");
      return cb("get_balance_history", { asset: h.asset, addresses: [h.address] });
    }
    case "R7": {
      const [a, b] = pair();
      return cb("get_order_book_buysell", { buy_asset: a, sell_asset: b });
    }
    case "R8": {
      const [a, b] = pair();
      return cb("get_market_details", { asset1: a, asset2: b });
    }
    case "R9":
      return cb("get_markets_list", {});
    case "R10": {
      const [a, b] = pair();
      return cb("get_market_trades", { asset1: a, asset2: b, limit: 50 });
    }
    case "R11":
      return cb("get_raw_transactions", { address: addr(), limit: 10 });
    case "R12":
      return cb("get_last_n_messages", { count: pick(R12_COUNTS, mode, i, "counts") });
    case "V1": {
      const a = addr();
      return target === "old"
        ? v1("get_balances", { filters: [{ field: "address", op: "==", value: a }] })
        : v2(`/v2/addresses/${enc(a)}/balances`);
    }
    case "V2": {
      const a = asset();
      return target === "old" ? v1("get_asset_info", { assets: [a] }) : v2(`/v2/assets/${enc(a)}`);
    }
    case "V3":
      return target === "old" ? v1("get_running_info", {}) : v2("/v2/");
    case "V4": {
      const a = addr();
      return target === "old"
        ? v1("get_unspent_txouts", { address: a })
        : { method: "GET", url: `${base}/esplora/address/${enc(a)}/utxo`, kind: "esplora" };
    }
    case "V5": {
      const [a, b] = pair();
      return target === "old"
        ? v1("get_orders", {
            filters: [
              { field: "give_asset", op: "==", value: a },
              { field: "get_asset", op: "==", value: b },
              { field: "status", op: "==", value: "open" },
            ],
            filterop: "and",
          })
        : v2(`/v2/orders/${enc(a)}/${enc(b)}?status=open`);
    }
    case "V6": {
      // decode a Monaparty message. v9's get_tx_info is broken (a TypeError in api.py), so
      // both sides use unpack: v1 unpack(data_hex) and /v2/transactions/unpack?datahex=.
      // v9's unpack only knows send and enhanced send
      const withData = d.rawTxs.filter((t) => t.data && UNPACK_TYPES.has(t.type ?? ""));
      const t = pick(withData, mode, i, "sends with data (run prepare again)");
      return target === "old"
        ? v1("unpack", { data_hex: t.data })
        : v2(`/v2/transactions/unpack?datahex=${t.data}`);
    }
    case "V7": {
      const x = pick(d.compose, mode, i, "compose inputs");
      if (target === "old") {
        return v1("create_send", {
          source: x.address,
          destination: x.destination,
          asset: x.asset,
          quantity: x.quantity,
          ...(c.v1ComposeExtra ?? {}),
        });
      }
      const q = new URLSearchParams({
        destination: x.destination,
        asset: x.asset,
        quantity: String(x.quantity),
        ...(c.v2ComposeQuery ?? {}),
      });
      return v2(`/v2/addresses/${enc(x.address)}/compose/send?${q}`);
    }
    case "V8": {
      const x = pick(d.compose, mode, i, "compose inputs");
      const p = {
        give_asset: x.asset,
        give_quantity: x.quantity,
        get_asset: x.getAsset,
        get_quantity: 1,
        expiration: 100,
        fee_required: 0,
      };
      if (target === "old") {
        return v1("create_order", { source: x.address, ...p, ...(c.v1ComposeExtra ?? {}) });
      }
      const q = new URLSearchParams({
        ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])),
        ...(c.v2ComposeQuery ?? {}),
      });
      return v2(`/v2/addresses/${enc(x.address)}/compose/order?${q}`);
    }
  }
}

function caseList(s: string): CaseId[] {
  const out: CaseId[] = [];
  for (const raw of s.split(",")) {
    const id = raw.trim().toUpperCase();
    if (id === "") continue;
    if (!(CASE_IDS as readonly string[]).includes(id)) die(`unknown case: ${raw}`);
    out.push(id as CaseId);
  }
  return out;
}

/** --cases (or the fallback) without --skip */
function parseCases(s: string | undefined, fallback: CaseId[]): CaseId[] {
  const skip = new Set(opt.skip ? caseList(opt.skip) : []);
  return (s ? caseList(s) : fallback).filter((id) => !skip.has(id));
}

function parseModes(s: string | undefined, fallback: Mode[]): Mode[] {
  if (!s) return fallback;
  if (s === "both") return ["cold", "warm"];
  if (s === "cold" || s === "warm") return [s];
  die(`--mode: cold, warm or both: ${s}`);
}

// ---------------------------------------------------------------------------------------------
// recording

interface Row {
  ts: number;
  phase: string;
  id: CaseId;
  mode: Mode;
  /** connections (closed loop) or requests/s (open loop, "r" prefix in the csv) */
  level: string;
  res: Res;
}

interface CpuSample {
  ts: number;
  sysPct: number;
  procPct: number;
  rssMb: number;
  inflight: number;
}

class Recorder {
  readonly rows: Row[] = [];
  readonly cpu: CpuSample[] = [];
  readonly blocks: { ts: number; height: number }[] = [];
  readonly errorSamples = new Map<string, Set<string>>();
  inflight = 0;
  private readonly csv: WriteStream;
  private readonly cpuCsv: WriteStream;
  private readonly blockCsv: WriteStream;
  private cpuTimer: NodeJS.Timeout | undefined;
  readonly outDir: string;

  constructor(outDir: string) {
    this.outDir = outDir;
    mkdirSync(outDir, { recursive: true });
    this.csv = createWriteStream(join(outDir, "requests.csv"));
    this.csv.write("ts_ms,phase,case,mode,level,status,result,ms,bytes,error\n");
    this.cpuCsv = createWriteStream(join(outDir, "cpu.csv"));
    this.cpuCsv.write("ts_ms,sys_busy_pct,proc_cpu_pct,rss_mb,inflight,load1\n");
    this.blockCsv = createWriteStream(join(outDir, "blocks.csv"));
    this.blockCsv.write("ts_ms,height\n");
  }

  add(row: Row): void {
    this.rows.push(row);
    const r = row.res;
    const err = r.error ? `"${r.error.replace(/"/g, "'")}"` : "";
    this.csv.write(
      `${row.ts},${row.phase},${row.id},${row.mode},${row.level},${r.status},${r.result},${r.ms.toFixed(1)},${r.bytes},${err}\n`,
    );
    if (r.result !== "ok" && r.error) {
      const key = `${row.id} ${r.result}`;
      let s = this.errorSamples.get(key);
      if (!s) {
        s = new Set();
        this.errorSamples.set(key, s);
      }
      if (s.size < 3) s.add(r.error);
    }
  }

  block(height: number): void {
    const last = this.blocks.at(-1);
    if (last && last.height === height) return;
    const ts = Date.now();
    this.blocks.push({ ts, height });
    this.blockCsv.write(`${ts},${height}\n`);
  }

  startCpu(): void {
    let prev = cpuTimes();
    let prevProc = process.cpuUsage();
    let prevT = performance.now();
    let warned = false;
    this.cpuTimer = setInterval(() => {
      const now = cpuTimes();
      const proc = process.cpuUsage();
      const t = performance.now();
      const busy = now.busy - prev.busy;
      const total = now.total - prev.total;
      const sysPct = total > 0 ? (busy / total) * 100 : 0;
      const procPct =
        ((proc.user - prevProc.user + proc.system - prevProc.system) / 1000 / (t - prevT)) * 100;
      const s: CpuSample = {
        ts: Date.now(),
        sysPct,
        procPct,
        rssMb: process.memoryUsage.rss() / 1048576,
        inflight: this.inflight,
      };
      this.cpu.push(s);
      this.cpuCsv.write(
        `${s.ts},${sysPct.toFixed(1)},${procPct.toFixed(1)},${s.rssMb.toFixed(0)},${s.inflight},${(loadavg()[0] ?? 0).toFixed(2)}\n`,
      );
      if (sysPct > 80 && !warned) {
        console.warn(
          `  ! CPU of this machine ${sysPct.toFixed(0)}% (> 80%: the numbers show the limit of the load generator)`,
        );
        warned = true;
      }
      prev = now;
      prevProc = proc;
      prevT = t;
    }, 1000);
    this.cpuTimer.unref();
  }

  async close(): Promise<void> {
    if (this.cpuTimer) clearInterval(this.cpuTimer);
    await Promise.all(
      [this.csv, this.cpuCsv, this.blockCsv].map(
        (s) => new Promise<void>((resolve) => s.end(() => resolve())),
      ),
    );
  }
}

function cpuTimes(): { busy: number; total: number } {
  let busy = 0;
  let total = 0;
  for (const c of cpus()) {
    const t = c.times;
    const sum = t.user + t.nice + t.sys + t.idle + t.irq;
    total += sum;
    busy += sum - t.idle;
  }
  return { busy, total };
}

// ---------------------------------------------------------------------------------------------
// report

interface GroupStat {
  phase: string;
  case: string;
  mode: string;
  level: string;
  n: number;
  ok: number;
  errors: Record<string, number>;
  errorRate: number;
  seconds: number;
  rps: number;
  okRps: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  mean: number | null;
  kbPerReq: number;
  eCpuMax: number | null;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const k = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[k] ?? null;
}

function summarise(rec: Recorder): GroupStat[] {
  const groups = new Map<string, Row[]>();
  const add = (key: string, r: Row) => {
    let g = groups.get(key);
    if (!g) {
      g = [];
      groups.set(key, g);
    }
    g.push(r);
  };
  // per case, and "ALL" per phase and level when a phase mixes cases (soak, spike)
  const casesOf = new Map<string, Set<string>>();
  for (const r of rec.rows) {
    add(`${r.phase}\t${r.id}\t${r.mode}\t${r.level}`, r);
    const pk = `${r.phase}\t${r.level}`;
    let s = casesOf.get(pk);
    if (!s) {
      s = new Set();
      casesOf.set(pk, s);
    }
    s.add(r.id);
  }
  for (const r of rec.rows) {
    if (
      (casesOf.get(`${r.phase}\t${r.level}`)?.size ?? 0) > 1 &&
      r.phase !== "latency" &&
      r.phase !== "step"
    ) {
      add(`${r.phase}\tALL\t${r.mode}\t${r.level}`, r);
    }
  }
  const out: GroupStat[] = [];
  for (const [key, rows] of groups) {
    const [phase = "", id = "", mode = "", level = ""] = key.split("\t");
    const okMs = rows
      .filter((r) => r.res.result === "ok")
      .map((r) => r.res.ms)
      .sort((a, b) => a - b);
    const errors: Record<string, number> = {};
    for (const r of rows)
      if (r.res.result !== "ok") errors[r.res.result] = (errors[r.res.result] ?? 0) + 1;
    const start = Math.min(...rows.map((r) => r.ts));
    const end = Math.max(...rows.map((r) => r.ts + r.res.ms));
    const seconds = Math.max(0.001, (end - start) / 1000);
    const cpuIn = rec.cpu.filter((s) => s.ts >= start && s.ts <= end + 1000).map((s) => s.sysPct);
    out.push({
      phase,
      case: id,
      mode,
      level,
      n: rows.length,
      ok: okMs.length,
      errors,
      errorRate: (rows.length - okMs.length) / rows.length,
      seconds,
      rps: rows.length / seconds,
      okRps: okMs.length / seconds,
      p50: percentile(okMs, 50),
      p95: percentile(okMs, 95),
      p99: percentile(okMs, 99),
      max: okMs.at(-1) ?? null,
      mean: okMs.length ? okMs.reduce((a, b) => a + b, 0) / okMs.length : null,
      kbPerReq: rows.reduce((a, r) => a + r.res.bytes, 0) / rows.length / 1024,
      eCpuMax: cpuIn.length ? Math.max(...cpuIn) : null,
    });
  }
  return out;
}

function fmt(v: number | null, d = 0): string {
  return v === null ? "-" : v.toFixed(d);
}

function writeReport(rec: Recorder, meta: Record<string, unknown>, notes: string[]): string {
  const stats = summarise(rec);
  const head = [
    "phase",
    "case",
    "mode",
    "level",
    "n",
    "ok",
    "err%",
    "req/s",
    "ok/s",
    "p50ms",
    "p95ms",
    "p99ms",
    "maxms",
    "KB/req",
    "E-CPU%max",
    "errors",
  ];
  const lines = stats.map((s) => [
    s.phase,
    s.case,
    s.mode,
    s.level,
    String(s.n),
    String(s.ok),
    fmt(s.errorRate * 100, 1),
    fmt(s.rps, 1),
    fmt(s.okRps, 1),
    fmt(s.p50),
    fmt(s.p95),
    fmt(s.p99),
    fmt(s.max),
    fmt(s.kbPerReq, 1),
    fmt(s.eCpuMax),
    Object.entries(s.errors)
      .map(([k, v]) => `${k}:${v}`)
      .join(" "),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...lines.map((l) => (l[i] ?? "").length)));
  const row = (cols: string[]) =>
    cols
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  const text = [
    `target ${meta.target}  stage ${meta.stage}  ${meta.started} .. ${meta.finished}`,
    `E: ${meta.host} (${meta.cpus} CPUs), node ${meta.node}`,
    `blocks seen: ${rec.blocks.map((b) => `${b.height}@${new Date(b.ts).toISOString().slice(11, 19)}`).join(" ") || "-"}`,
    ...notes,
    "",
    row(head),
    ...lines.map(row),
    "",
    ...(rec.errorSamples.size ? ["error samples:"] : []),
    ...[...rec.errorSamples].map(([k, s]) => `  ${k}: ${[...s].join(" | ")}`),
    "",
    "latencies are of successful requests; E-CPU% is this machine (> 80%: limited by the load generator)",
  ].join("\n");
  writeFileSync(join(rec.outDir, "report.txt"), `${text}\n`);
  writeFileSync(
    join(rec.outDir, "report.json"),
    `${JSON.stringify({ meta, notes, stats }, null, 2)}\n`,
  );
  return text;
}

// ---------------------------------------------------------------------------------------------
// load patterns

interface Job {
  id: CaseId;
  mode: Mode;
  req: Req;
}

let stopping = false;

/** n connections, each sending its next request as soon as the last one is answered */
async function closedLoop(
  rec: Recorder,
  phase: string,
  conns: number,
  durationMs: number,
  next: () => Job,
): Promise<void> {
  const deadline = performance.now() + durationMs;
  const worker = async () => {
    while (!stopping && performance.now() < deadline) {
      const job = next();
      const ts = Date.now();
      rec.inflight++;
      const res = await send(job.req);
      rec.inflight--;
      rec.add({ ts, phase, id: job.id, mode: job.mode, level: String(conns), res });
    }
  };
  await Promise.all(Array.from({ length: conns }, worker));
}

/** a fixed rate regardless of the answers, at most `cap` in flight (over that: counted as skipped) */
async function openLoop(
  rec: Recorder,
  phase: string,
  rps: number,
  cap: number,
  durationMs: number,
  next: () => Job,
): Promise<number> {
  const start = performance.now();
  const pending = new Set<Promise<void>>();
  let k = 0;
  let skipped = 0;
  while (!stopping) {
    const due = start + (k * 1000) / rps;
    if (due - start >= durationMs) break;
    const wait = due - performance.now();
    if (wait > 1) await sleep(wait);
    k++;
    const job = next();
    if (rec.inflight >= cap) {
      skipped++;
      continue;
    }
    const ts = Date.now();
    rec.inflight++;
    const p = send(job.req).then((res) => {
      rec.inflight--;
      rec.add({ ts, phase, id: job.id, mode: job.mode, level: `r${rps}`, res });
    });
    pending.add(p);
    p.finally(() => pending.delete(p));
  }
  await Promise.all(pending);
  return skipped;
}

function cycler(ids: CaseId[], mode: Mode, target: Target, c: Config, d: Data): () => Job {
  const counters = new Map<CaseId, number>();
  let k = 0;
  return () => {
    const id = ids[k++ % ids.length] as CaseId;
    const i = counters.get(id) ?? 0;
    counters.set(id, i + 1);
    return { id, mode, req: buildRequest(id, target, c, d, mode, i) };
  };
}

function mixer(target: Target, c: Config, d: Data, cases?: CaseId[]): () => Job {
  const weighted: [CaseId, number][] = [];
  for (const [ids, w] of MIX) {
    const use = cases ? ids.filter((id) => cases.includes(id)) : ids;
    for (const id of use) weighted.push([id, w / ids.length]);
  }
  if (weighted.length === 0) die("no case left for the mix");
  const total = weighted.reduce((a, [, w]) => a + w, 0);
  const counters = new Map<CaseId, number>();
  // a fixed seed, so that both targets get the same sequence
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  return () => {
    let x = rand() * total;
    let id = weighted[0]?.[0] as CaseId;
    for (const [cid, w] of weighted) {
      id = cid;
      x -= w;
      if (x <= 0) break;
    }
    const i = counters.get(id) ?? 0;
    counters.set(id, i + 1);
    return { id, mode: "cold", req: buildRequest(id, target, c, d, "cold", i) };
  };
}

function watchBlocks(rec: Recorder, url: string): () => void {
  let timer: NodeJS.Timeout | undefined;
  const poll = async () => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "is_ready", params: {} }),
      signal: AbortSignal.timeout(10_000),
    })
      .then((x) => x.json() as Promise<{ result?: { block_height?: number } }>)
      .catch(() => null);
    const h = r?.result?.block_height;
    if (typeof h === "number") rec.block(h);
  };
  void poll();
  timer = setInterval(() => void poll(), 15_000);
  timer.unref();
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------------------------
// commands

function cmdInit(): void {
  mkdirSync(dir, { recursive: true });
  if (existsSync(configPath)) die(`${configPath} exists`);
  const template: Config = {
    old: { rpc: "https://<CB_HOST>/api/" },
    new: { base: "https://<MB_HOST>" },
    v1ComposeExtra: { disable_utxo_locks: true },
    v2ComposeQuery: { disable_utxo_locks: "true" },
    headers: {},
    excludeAddresses: [],
  };
  writeFileSync(configPath, `${JSON.stringify(template, null, 2)}\n`);
  console.log(
    `wrote ${configPath}: edit old.rpc (counterblock JSON-RPC) and new.base (monapablock)`,
  );
}

async function getJson<T>(url: string, tries = 3): Promise<T> {
  for (let t = 1; ; t++) {
    const r = await fetch(url, { headers: extraHeaders, signal: AbortSignal.timeout(timeoutMs) });
    if (r.status === 429 && t < tries) {
      const wait = Number(r.headers.get("retry-after") ?? "30");
      console.warn(
        `  429 from ${url}: waiting ${wait} s (is this machine in MB_RATE_LIMIT_EXEMPT?)`,
      );
      await sleep(wait * 1000);
      continue;
    }
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status} ${short(await r.text())}`);
    return (await r.json()) as T;
  }
}

async function postRpc<T>(url: string, method: string, params: unknown): Promise<T> {
  const x = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!x.ok) throw new Error(`${method}: HTTP ${x.status} ${short(await x.text())}`);
  const body = (await x.json()) as { result?: T; error?: unknown };
  if (body.error !== undefined && body.error !== null) {
    throw new Error(`${method}: ${errorText(body.error)}`);
  }
  return body.result as T;
}

async function mapLimit<T, U>(items: T[], limit: number, fn: (x: T) => Promise<U>): Promise<U[]> {
  const out: U[] = new Array(items.length);
  let k = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (k < items.length) {
        const i = k++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

interface Paged<T> {
  result: T[];
  next_cursor?: string | number | null;
}

async function cmdPrepare(): Promise<void> {
  const c = loadConfig();
  const base = newBase(c);
  const minSat = num(opt["min-sat"], "min-sat");
  const root = await getJson<{ result: { counterparty_height?: number } }>(`${base}/v2/`);
  const height = root.result.counterparty_height ?? null;
  console.log(`new API ${base}: height ${height}`);

  // addresses and (address, asset) from recent credits
  const addresses: string[] = [];
  const holdings: Holding[] = [];
  const seenAddr = new Set<string>();
  const seenHold = new Set<string>();
  // --addresses N: more distinct addresses (and holdings) than the server caches hold, so
  // that the requests miss them (MB_CACHE_ENTRIES 5,000 per worker, MB_V2_CACHE_MB 64)
  const want = num(opt.addresses ?? "200", "addresses");
  const maxPages = Math.max(20, Math.ceil(want / 10));
  let cursor: string | number | null | undefined;
  for (
    let page = 0;
    page < maxPages && (addresses.length < want || holdings.length < want);
    page++
  ) {
    if (page > 0 && page % 20 === 0) {
      console.log(
        `  credits page ${page}: addresses ${addresses.length}, holdings ${holdings.length}`,
      );
    }
    const q: string = `/v2/events?event_name=CREDIT&limit=1000${cursor ? `&cursor=${cursor}` : ""}`;
    const r: Paged<{ event: string; params: Record<string, unknown> }> = await getJson(
      `${base}${q}`,
    );
    for (const e of r.result) {
      if (e.event !== "CREDIT") continue;
      const a = e.params.address;
      const asset = e.params.asset;
      if (typeof a !== "string" || !/^[A-Za-z0-9]{25,90}$/.test(a) || typeof asset !== "string")
        continue;
      if (c.excludeAddresses?.includes(a)) continue;
      if (!seenAddr.has(a) && addresses.length < want) {
        seenAddr.add(a);
        addresses.push(a);
      }
      const hk = `${a} ${asset}`;
      if (!seenHold.has(hk) && holdings.length < want) {
        seenHold.add(hk);
        holdings.push({ address: a, asset });
      }
    }
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  console.log(`addresses ${addresses.length}, holdings ${holdings.length}`);

  // assets: XMP and an even spread of the asset list (plain, sub-assets, cards)
  const all: { asset: string; asset_longname: string | null }[] = [];
  cursor = undefined;
  for (let page = 0; page < 5; page++) {
    const q: string = `/v2/assets?limit=1000${cursor ? `&cursor=${cursor}` : ""}`;
    const r: Paged<{ asset: string; asset_longname: string | null }> = await getJson(`${base}${q}`);
    all.push(...r.result.filter((x) => x.asset !== "MONA" && x.asset !== "XMP"));
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  const subs = all.filter((x) => x.asset_longname);
  const plain = all.filter((x) => !x.asset_longname);
  const spread = <T>(list: T[], n: number) =>
    list.length <= n
      ? list
      : Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)] as T);
  const nSub = Math.min(subs.length, 60);
  // XMP last: warm mode and check use the first entry, and v9's get_asset_history fails on XMP
  const assets = [
    ...spread(plain, 199 - nSub).map((x) => x.asset),
    ...spread(subs, nSub).map((x) => x.asset),
    "XMP",
  ];
  console.log(`assets ${assets.length} (sub-assets ${nSub})`);

  // pairs with trades (monapablock's market list)
  const markets = await postRpc<{ base_asset: string; quote_asset: string }[]>(
    newRpc(c),
    "get_markets_list",
    {},
  );
  const pairs: [string, string][] = (Array.isArray(markets) ? markets : [])
    .filter((m) => m.base_asset && m.quote_asset)
    .slice(0, 50)
    .map((m) => [m.base_asset, m.quote_asset]);
  if (pairs.length === 0) pairs.push(["XMP", "MONA"]);
  console.log(`pairs ${pairs.length}`);

  // recent sends: v9's API v1 unpack only decodes send and enhanced send ("unsupported message
  // type" otherwise), so V6 uses those on both sides
  type TxRow = { tx_hash: string; data?: string | null; transaction_type?: string };
  const sends: TxRow[] = [];
  cursor = undefined;
  for (let page = 0; page < 10 && sends.length < 50; page++) {
    const q: string = `/v2/transactions?limit=1000${cursor ? `&cursor=${cursor}` : ""}`;
    const r: Paged<TxRow> = await getJson(`${base}${q}`);
    for (const t of r.result) {
      if (sends.length < 50 && t.data && UNPACK_TYPES.has(t.transaction_type ?? "")) sends.push(t);
    }
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  const rawTxs: Data["rawTxs"] = (
    await mapLimit(sends, 4, async (t): Promise<Data["rawTxs"][number] | null> => {
      const r = await getJson<{ result: { hex?: string } }>(
        `${base}/v2/bitcoin/transactions/${t.tx_hash}`,
      ).catch(() => null);
      if (!r?.result.hex || !t.data) return null;
      return { txid: t.tx_hash, hex: r.result.hex, data: t.data, type: t.transaction_type ?? "" };
    })
  ).filter((x): x is Data["rawTxs"][number] => x !== null);
  console.log(`sends (V6) ${rawTxs.length}`);

  // compose: addresses holding a Monaparty asset and some MONA
  const compose: ComposeInput[] = [];
  const candidates = [...new Set(holdings.map((h) => h.address))];
  for (let k = 0; k < candidates.length && compose.length < 20; k += 8) {
    const found = await mapLimit(candidates.slice(k, k + 8), 4, async (a) => {
      const utxos = await getJson<{ value: number }[]>(`${base}/esplora/address/${a}/utxo`).catch(
        () => [],
      );
      const sat = utxos.reduce((s, u) => s + (u.value ?? 0), 0);
      if (sat < minSat) return null;
      const bal = await getJson<Paged<{ asset: string; quantity: number; utxo?: string | null }>>(
        `${base}/v2/addresses/${a}/balances?limit=100`,
      ).catch(() => null);
      const held = (bal?.result ?? []).filter(
        (b) => b.quantity >= 1 && !b.utxo && b.asset !== "MONA",
      );
      if (held.length === 0) return null;
      const pref = held.find((b) => b.asset !== "XMP") ?? held[0];
      if (!pref) return null;
      return { address: a, asset: pref.asset };
    });
    for (const f of found) {
      if (!f || compose.length >= 20) continue;
      const destination = addresses.find((x) => x !== f.address) ?? f.address;
      const getAsset = f.asset === "XMP" ? (assets.find((x) => x !== "XMP") ?? "XMP") : "XMP";
      compose.push({ address: f.address, destination, asset: f.asset, quantity: 1, getAsset });
    }
  }
  console.log(`compose inputs ${compose.length} (>= ${minSat} sat and an asset)`);

  const data: Data = {
    created: new Date().toISOString(),
    source: base,
    height,
    addresses,
    holdings,
    assets,
    pairs,
    rawTxs,
    compose,
  };
  writeFileSync(dataPath, `${JSON.stringify(data, null, 1)}\n`);
  console.log(`wrote ${dataPath}`);
}

async function cmdCheck(): Promise<void> {
  const c = loadConfig();
  const d = loadData(c);
  const targets: Target[] = opt.target ? [parseTarget(opt.target)] : ["old", "new"];
  const ids = parseCases(opt.cases, [...CASE_IDS]);
  for (const target of targets) {
    console.log(`== ${target}`);
    for (const id of ids) {
      // --each: every entry of the case's list (cold index 0..n-1), with what it was asked for
      const n = opt.each ? listLength(id, d) : 1;
      for (let i = 0; i < n; i++) {
        const req = buildRequest(id, target, c, d, "cold", i);
        const r = await send(req);
        const limit = r.headers?.get("x-ratelimit-limit");
        console.log(
          `${id.padEnd(4)} ${opt.each ? `${String(i).padStart(3)} ` : ""}${r.result.padEnd(9)} ${String(r.status).padEnd(4)} ${r.ms.toFixed(0).padStart(6)} ms ${(r.bytes / 1024).toFixed(1).padStart(8)} KB` +
            `${opt.each ? `  ${entryLabel(id, d, i)}` : ""}` +
            `${limit ? `  RATE-LIMITED (x-ratelimit-limit ${limit}: add this machine to MB_RATE_LIMIT_EXEMPT)` : ""}` +
            `${r.error ? `  ${r.error}` : ""}`,
        );
      }
    }
  }
}

function listLength(id: CaseId, d: Data): number {
  if (id === "V7" || id === "V8") return d.compose.length;
  if (id === "V6") return d.rawTxs.filter((t) => t.data && UNPACK_TYPES.has(t.type ?? "")).length;
  if (id === "R6") return d.holdings.length;
  if (["R7", "R8", "R10", "V5"].includes(id)) return d.pairs.length;
  if (["R4", "R5", "V2"].includes(id)) return d.assets.length;
  if (["R2", "R3", "R11", "V1", "V4"].includes(id)) return d.addresses.length;
  return 1;
}

function entryLabel(id: CaseId, d: Data, i: number): string {
  if (id === "V7" || id === "V8") {
    const x = d.compose[i % d.compose.length];
    return x ? `${x.address} ${x.asset} -> ${id === "V7" ? x.destination : x.getAsset}` : "";
  }
  if (["R2", "R3", "R11", "V1", "V4"].includes(id))
    return d.addresses[i % d.addresses.length] ?? "";
  return "";
}

function parseTarget(s: string | undefined): Target {
  if (s === "old" || s === "new") return s;
  die(`--target: old or new: ${s}`);
}

async function cmdRun(): Promise<void> {
  const c = loadConfig();
  const d = loadData(c);
  const target = parseTarget(opt.target);
  const stage = opt.stage ?? die("--stage: latency, step, soak or spike");
  if (!["latency", "step", "soak", "spike"].includes(stage)) die(`unknown stage: ${stage}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const label = opt.label ? `_${opt.label.replace(/[^A-Za-z0-9_-]/g, "")}` : "";
  const rec = new Recorder(join(dir, `${stamp}_${target}_${stage}${label}`));
  const started = new Date().toISOString();
  const notes: string[] = [];
  const meta: Record<string, unknown> = {
    target,
    stage,
    started,
    host: hostname(),
    cpus: cpus().length,
    node: process.version,
    url: target === "old" ? c.old.rpc : newBase(c),
    data: { created: d.created, height: d.height },
    argv: process.argv.slice(2),
  };
  console.log(`run ${target} ${stage} -> ${rec.outDir}`);
  process.once("SIGINT", () => {
    console.warn("  stopping (Ctrl-C): finishing the requests in flight and writing the report");
    stopping = true;
  });
  rec.startCpu();
  const stopWatch = opt["no-watch"]
    ? () => {}
    : watchBlocks(rec, target === "old" ? c.old.rpc : newRpc(c));

  if (stage === "latency") {
    const ids = parseCases(opt.cases, [...CASE_IDS]);
    const modes = parseModes(opt.mode, ["cold", "warm"]);
    const n = num(opt.n, "n");
    const interval = num(opt.interval, "interval");
    for (const id of ids) {
      for (const mode of modes) {
        if (stopping) break;
        if (mode === "warm") await send(buildRequest(id, target, c, d, mode, 0)); // not recorded
        let okCount = 0;
        for (let i = 0; i < n && !stopping; i++) {
          const ts = Date.now();
          const res = await send(buildRequest(id, target, c, d, mode, i));
          rec.add({ ts, phase: "latency", id, mode, level: "1", res });
          if (res.result === "ok") okCount++;
          await sleep(interval);
        }
        console.log(`  ${id} ${mode}: ${okCount}/${n} ok`);
      }
    }
  } else if (stage === "step") {
    const ids = parseCases(opt.cases, STEP_CASES);
    const mode = parseModes(opt.mode, ["cold"])[0] as Mode;
    const levels = (opt.conns ?? "1,5,10,20,50,100").split(",").map((x) => num(x.trim(), "conns"));
    const durationMs = num(opt.duration ?? "60", "duration") * 1000;
    const pauseMs = num(opt.pause, "pause") * 1000;
    const maxErr = num(opt["max-error-rate"], "max-error-rate");
    for (const id of ids) {
      for (const [li, conns] of levels.entries()) {
        if (stopping) break;
        const before = rec.rows.length;
        await closedLoop(rec, "step", conns, durationMs, cycler([id], mode, target, c, d));
        const rows = rec.rows.slice(before);
        const ok = rows.filter((r) => r.res.result === "ok").length;
        const errRate = rows.length ? 1 - ok / rows.length : 1;
        console.log(
          `  ${id} ${conns} conns: ${(rows.length / (durationMs / 1000)).toFixed(1)} req/s, errors ${(errRate * 100).toFixed(1)}%`,
        );
        if (errRate > maxErr) {
          const skipped = levels.slice(li + 1);
          if (skipped.length) {
            const note = `${id}: error rate ${(errRate * 100).toFixed(0)}% at ${conns} conns, skipped ${skipped.join(",")} (over the limit)`;
            notes.push(note);
            console.log(`  ${note}`);
          }
          break;
        }
        await sleep(pauseMs);
      }
    }
  } else {
    const cases = opt.cases || opt.skip ? parseCases(opt.cases, [...CASE_IDS]) : undefined;
    const rps = opt.rps !== undefined ? num(opt.rps, "rps") : null;
    const conns = num(opt.conns ?? (rps ? "1000" : "10"), "conns");
    const durationMs = num(opt.duration ?? (stage === "soak" ? "2700" : "30"), "duration") * 1000;
    const phases: [string, number | null, number][] =
      stage === "soak"
        ? [["soak", rps, durationMs]]
        : [
            ["spike", rps, durationMs],
            [
              "recover",
              rps ? num(opt["base-rps"] ?? String(rps / 2), "base-rps") : null,
              num(opt.recover, "recover") * 1000,
            ],
          ];
    for (const [phase, r, ms] of phases) {
      if (stopping) break;
      const next = mixer(target, c, d, cases);
      if (r) {
        const skipped = await openLoop(rec, phase, r, conns, ms, next);
        if (skipped) notes.push(`${phase}: ${skipped} requests not sent (${conns} in flight)`);
        console.log(`  ${phase} ${r} req/s done${skipped ? `, ${skipped} skipped` : ""}`);
      } else {
        const n = phase === "recover" ? Math.max(1, Math.floor(conns / 2)) : conns;
        await closedLoop(rec, phase, n, ms, next);
        console.log(`  ${phase} ${n} conns done`);
      }
    }
  }

  stopWatch();
  meta.finished = new Date().toISOString();
  await rec.close();
  console.log(`\n${writeReport(rec, meta, notes)}`);
}

// ---------------------------------------------------------------------------------------------

const command = positionals[0];
try {
  if (command === "init") cmdInit();
  else {
    if (existsSync(configPath))
      extraHeaders = (loadConfig().headers ?? {}) as Record<string, string>;
    if (command === "prepare") await cmdPrepare();
    else if (command === "check") await cmdCheck();
    else if (command === "run") await cmdRun();
    else
      die(
        "usage: node scripts/loadtest.ts init|prepare|check|run [options] (see the top of this file)",
      );
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
