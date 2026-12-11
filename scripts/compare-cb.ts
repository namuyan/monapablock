/**
 * Compare counterblock (v9) JSON-RPC answers with monapablock's.
 *
 *   node scripts/compare-cb.ts [options]
 *
 * Options (environment variables in brackets):
 *   --ext URL        counterblock to compare with       [CB_EXT]   (public counterblock)
 *   --local URL      monapablock JSON-RPC endpoint       [CB_LOCAL] (http://127.0.0.1:4130/api/)
 *   --addr ADDRESS   address for the address methods    [ADDR]     (cases skipped without it)
 *   --pairs A/B,...  pairs for the DEX methods          [PAIRS]    (XMP/MONA)
 *   --assets A,...   assets for get_market_info         [ASSETS]   (XMP,MONA)
 *   --tracked A,...  assets for get_asset_history etc.  [TRACKED]  (REALCOIN)
 *   --only m1,m2     run only these methods (or case names)
 *   --cases FILE     JSON array of cases instead of the built-in ones (same shape as CASES)
 *   --out DIR        where answers and diffs are written (compare-out)
 *   --interval MS    pause between requests to the external API (3100: 20 per minute)
 *   --reuse          use saved external answers in --out instead of asking again
 *                    (saved HTTP error pages are asked again)
 *   --offline        compare the answers saved in --out only (no requests)
 *   --tol X          relative tolerance for numbers (0 = exact)
 *   --strict         also compare the fields listed as known differences
 *   --max-diffs N    differences printed per case (20)
 *
 * The public counterblock allows 20 requests per minute, so the external API is asked at
 * most once per --interval; a 429 waits a minute and retries once. With --reuse a second
 * run (e.g. after a fix) only asks monapablock. Exit code: 0 all equal, 1 differences or
 * errors, 2 bad arguments.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type Json, parseJson, stringifyJson } from "../src/shared/json.ts";

interface Case {
  /** unique name (file names); defaults to the method */
  name?: string;
  method: string;
  params: Record<string, Json>;
  /** paths not compared unless --strict ("*" matches one key or index, "**" any depth) */
  ignore?: string[];
  /**
   * arrays whose order counterblock does not define: compared after sorting. "path" sorts by
   * the whole element, "path@k1,k2" by those fields of the elements (path "" is the result)
   */
  unordered?: string[];
  /** why the ignored fields differ (printed with the result) */
  note?: string;
}

const { values: opt } = parseArgs({
  options: {
    ext: { type: "string", default: process.env.CB_EXT ?? "https://monapa.electrum-mona.org/_api" },
    local: { type: "string", default: process.env.CB_LOCAL ?? "http://127.0.0.1:4130/api/" },
    addr: { type: "string", default: process.env.ADDR ?? "" },
    pairs: { type: "string", default: process.env.PAIRS ?? "XMP/MONA" },
    assets: { type: "string", default: process.env.ASSETS ?? "XMP,MONA" },
    tracked: { type: "string", default: process.env.TRACKED ?? "REALCOIN" },
    only: { type: "string", default: "" },
    cases: { type: "string", default: "" },
    out: { type: "string", default: "compare-out" },
    interval: { type: "string", default: "3100" },
    reuse: { type: "boolean", default: false },
    offline: { type: "boolean", default: false },
    tol: { type: "string", default: "0" },
    strict: { type: "boolean", default: false },
    "max-diffs": { type: "string", default: "20" },
  },
});

const DAY = 86400;
// on the hour, so params (and --reuse) stay the same within an hour
const now = Math.floor(Date.now() / 3_600_000) * 3600;

// Fields that differ by design (MB_TMP / MIGRATION.md); compared only with --strict.
const EXTENDED = [
  "**.extended_image",
  "**.extended_description",
  "**.extended_website",
  "**.extended_pgpsig",
];
const WINDOWED = ["**.24h_*", "**.7d_*"];

function builtinCases(): Case[] {
  const addr = opt.addr;
  const pairs = opt.pairs
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.split("/") as [string, string]);
  const assets = opt.assets
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const tracked = opt.tracked
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  // whole UTC days, so --reuse can keep the counterblock answer
  const today = Math.floor(Date.now() / 86_400_000) * 86_400;
  const cases: Case[] = [
    {
      method: "is_ready",
      params: {},
      ignore: ["ip", "country", "quick_buy_enable", "cw_last_message_seq", "last_message_index"],
      note: "message index is v11's event_index; ip/country/quick buy are not provided",
    },
    {
      method: "get_chain_block_height",
      params: {},
      note: "may differ by a block while one arrives",
    },
    {
      method: "get_markets_list",
      params: {},
      ignore: ["*.with_image", "*.pos"],
      unordered: ["@base_asset,quote_asset"],
      note: "with_image: extended info is M5; pairs with equal volume have no defined order",
    },
    {
      method: "get_market_info_leaderboard",
      params: { limit: 20 },
      ignore: [...EXTENDED, ...WINDOWED],
      note: "24h/7d windows: counterblock's are up to 30 min old (wall clock)",
    },
    {
      name: "get_asset_pair_market_info",
      method: "get_asset_pair_market_info",
      params: { limit: 100000 },
      ignore: ["*.last_updated", "*.24h_*"],
      unordered: ["@base_asset,quote_asset"],
      note: "recompiled every 10 min by counterblock; all pairs, compared by pair",
    },
    {
      method: "get_market_info",
      params: { assets },
      ignore: [...EXTENDED, ...WINDOWED],
      unordered: ["@asset"],
    },
    {
      method: "get_market_cap_history",
      params: { start_ts: now - 30 * DAY, end_ts: now - 3600 },
      unordered: ["XMP@name", "MONA@name"],
      note: "end is an hour ago so the newest hour does not move",
    },
  ];
  for (const [a, b] of pairs) {
    const tag = `${a}_${b}`;
    const pair = { asset1: a, asset2: b };
    cases.push(
      { name: `get_base_quote_asset.${tag}`, method: "get_base_quote_asset", params: pair },
      {
        name: `get_trade_history.${tag}`,
        method: "get_trade_history",
        params: { ...pair, start_ts: 1, end_ts: now - 3600, limit: 50 },
        ignore: ["*.message_index"],
        note: "message_index is v11's event_index",
      },
      {
        name: `get_market_price_history.${tag}`,
        method: "get_market_price_history",
        params: { ...pair, start_ts: 1, end_ts: now - 3600 },
      },
      {
        name: `get_market_price_summary.${tag}`,
        method: "get_market_price_summary",
        params: { ...pair, with_last_trades: 10 },
      },
      {
        name: `get_market_trades.${tag}`,
        method: "get_market_trades",
        params: { ...pair, limit: 50 },
      },
      { name: `get_market_orders.${tag}`, method: "get_market_orders", params: pair },
      { name: `get_order_book_simple.${tag}`, method: "get_order_book_simple", params: pair },
      {
        name: `get_order_book_buysell.${tag}`,
        method: "get_order_book_buysell",
        params: { buy_asset: a, sell_asset: b },
      },
      {
        name: `get_market_details.${tag}`,
        method: "get_market_details",
        params: pair,
        ignore: ["base_asset_infos"],
        note: "base_asset_infos: extended info is M5",
      },
    );
  }
  cases.push(
    {
      method: "get_transaction_stats",
      params: { start_ts: today - 60 * 86_400, end_ts: today - 1 },
      unordered: ["@name"],
    },
    { method: "get_assets_info", params: { assetsList: [...tracked, "XMP", "MONA"] } },
    {
      method: "get_assets_names_and_longnames",
      params: {},
      unordered: ["@asset"],
    },
    // the assets whose description is a .json URL (v9 fetched them long ago: errors may differ)
    ...["RITOHLOCUS", "MPCHAIN", "BURNMONA", "BURNBTC", "A8852150285792335779", "MONADOUJIN"].map(
      (a) => ({
        name: `get_asset_extended_info.${a}`,
        method: "get_asset_extended_info",
        params: { asset: a },
        ignore: ["errors"],
      }),
    ),
    ...tracked.map((a) => ({
      name: `get_asset_history.${a}`,
      method: "get_asset_history",
      params: { asset: a },
    })),
  );
  if (addr) {
    cases.push(
      { method: "get_owned_assets", params: { addresses: [addr] } },
      {
        method: "get_raw_transactions",
        // a short window: counterblock answers 504 for 60 days of a busy address
        params: { address: addr, start_ts: today - 7 * 86_400, end_ts: today - 1 },
      },
      ...["XMP", ...tracked].map((a) => ({
        name: `get_balance_history.${a}`,
        method: "get_balance_history",
        params: { asset: a, addresses: [addr], start_ts: today - 365 * 86_400, end_ts: today - 1 },
      })),
      { method: "get_normalized_balances", params: { addresses: [addr] }, unordered: ["@asset"] },
      { method: "get_escrowed_balances", params: { addresses: [addr] } },
      { method: "get_burns", params: { address: addr } },
      {
        method: "get_dispenses",
        params: { address: addr },
        ignore: ["data.*.remaining"],
        note: "remaining is null",
      },
      { method: "get_pubkey_for_address", params: { address: addr } },
      {
        method: "get_chain_address_info",
        params: { addresses: [addr], with_uxtos: true, with_last_txn_hashes: 50 },
        unordered: ["*.uxtos"],
        note: "monapablock keeps the last 50 txs and no unconfirmed ones",
      },
      {
        name: `get_market_orders.addr`,
        method: "get_market_orders",
        params: {
          asset1: pairs[0]?.[0] ?? "XMP",
          asset2: pairs[0]?.[1] ?? "MONA",
          addresses: [addr],
        },
      },
      {
        name: `get_market_trades.addr`,
        method: "get_market_trades",
        params: {
          asset1: pairs[0]?.[0] ?? "XMP",
          asset2: pairs[0]?.[1] ?? "MONA",
          addresses: [addr],
        },
      },
    );
  }
  return cases;
}

// ---------------------------------------------------------------- comparison

interface Diff {
  path: string;
  ext: unknown;
  local: unknown;
}

const tol = Number(opt.tol);

function isNum(v: unknown): v is number | bigint {
  return typeof v === "number" || typeof v === "bigint";
}

function numEqual(a: number | bigint, b: number | bigint): boolean {
  if (typeof a === "bigint" || typeof b === "bigint") {
    try {
      return BigInt(a) === BigInt(b);
    } catch {
      // one side is not an integer
    }
  }
  const x = Number(a);
  const y = Number(b);
  if (x === y) return true;
  return tol > 0 && Math.abs(x - y) <= tol * Math.max(Math.abs(x), Math.abs(y));
}

function globToRegExp(glob: string): RegExp {
  const parts = glob.split(".");
  let re = "";
  parts.forEach((p, i) => {
    const last = i === parts.length - 1;
    if (p === "**") {
      re += last ? ".*" : "(?:[^.]+\\.)*";
      return;
    }
    re += p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]*");
    if (!last) re += "\\.";
  });
  return new RegExp(`^${re}$`);
}

function matches(path: string, globs: RegExp[]): boolean {
  return globs.some((g) => g.test(path));
}

function canonical(v: unknown): string {
  return stringifyJson(sortKeys(v));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, sortKeys(o[k])]),
    );
  }
  return v;
}

interface Unordered {
  path: RegExp;
  keys: string[];
}

function sortKey(v: unknown, keys: string[]): string {
  if (keys.length === 0 || v === null || typeof v !== "object") return canonical(v);
  const o = v as Record<string, unknown>;
  return keys.map((k) => canonical(o[k])).join("\u0000");
}

function compare(
  ext: unknown,
  local: unknown,
  path: string,
  ignore: RegExp[],
  unordered: Unordered[],
  out: Diff[],
): void {
  if (path !== "" && matches(path, ignore)) return;
  const at = (k: string | number) => (path === "" ? String(k) : `${path}.${k}`);
  if (isNum(ext) && isNum(local)) {
    if (!numEqual(ext, local)) out.push({ path, ext, local });
    return;
  }
  if (Array.isArray(ext) && Array.isArray(local)) {
    let a = ext;
    let b = local;
    const u = unordered.find((x) => x.path.test(path));
    if (u) {
      const by = (x: unknown, y: unknown) => {
        const p = sortKey(x, u.keys);
        const q = sortKey(y, u.keys);
        return p < q ? -1 : p > q ? 1 : 0;
      };
      a = [...ext].sort(by);
      b = [...local].sort(by);
    }
    if (a.length !== b.length) out.push({ path: `${path}.length`, ext: a.length, local: b.length });
    for (let i = 0; i < Math.min(a.length, b.length); i++)
      compare(a[i], b[i], at(i), ignore, unordered, out);
    return;
  }
  if (
    ext !== null &&
    local !== null &&
    typeof ext === "object" &&
    typeof local === "object" &&
    !Array.isArray(ext) &&
    !Array.isArray(local)
  ) {
    const e = ext as Record<string, unknown>;
    const l = local as Record<string, unknown>;
    for (const k of new Set([...Object.keys(e), ...Object.keys(l)])) {
      const p = at(k);
      if (!(k in l)) {
        if (!matches(p, ignore)) out.push({ path: p, ext: e[k], local: "(missing)" });
      } else if (!(k in e)) {
        if (!matches(p, ignore)) out.push({ path: p, ext: "(missing)", local: l[k] });
      } else compare(e[k], l[k], p, ignore, unordered, out);
    }
    return;
  }
  if (ext !== local) out.push({ path, ext, local });
}

// ---------------------------------------------------------------- requests

let lastExternal = 0;
const interval = Number(opt.interval);

async function call(
  url: string,
  c: Case,
  external: boolean,
): Promise<{ status: number; body: Json; ms: number }> {
  for (let attempt = 0; ; attempt++) {
    if (external) {
      const wait = lastExternal + interval - Date.now();
      if (wait > 0) await sleep(wait);
      lastExternal = Date.now();
    }
    const started = Date.now();
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stringifyJson({ jsonrpc: "2.0", id: 1, method: c.method, params: c.params }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    const ms = Date.now() - started;
    if (res.status === 429 && attempt === 0) {
      console.error(`  429 from ${url}; waiting 60 s`);
      await sleep(60_000);
      continue;
    }
    let body: Json;
    try {
      body = parseJson(text);
    } catch {
      body = { "(not json)": text.slice(0, 500) };
    }
    return { status: res.status, body, ms };
  }
}

function short(v: unknown): string {
  if (v === undefined) return "(undefined)";
  let s: string;
  try {
    s = typeof v === "string" ? JSON.stringify(v) : stringifyJson(v);
  } catch {
    s = String(v);
  }
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

/** A saved counterblock answer worth reusing (not an HTML error page such as a 504/525). */
function reusable(file: string): boolean {
  if (!existsSync(file)) return false;
  const body = parseJson(readFileSync(file, "utf8"));
  return !(typeof body === "object" && body !== null && "(not json)" in body);
}

function fileName(c: Case): string {
  return (c.name ?? c.method).replace(/[^A-Za-z0-9._-]/g, "_");
}

async function main(): Promise<number> {
  let cases: Case[];
  try {
    cases = opt.cases
      ? (parseJson(readFileSync(opt.cases, "utf8")) as unknown as Case[])
      : builtinCases();
  } catch (e) {
    console.error(`cannot read cases: ${(e as Error).message}`);
    return 2;
  }
  const only = new Set(
    opt.only
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (only.size > 0) cases = cases.filter((c) => only.has(c.method) || only.has(c.name ?? ""));
  if (!Number.isFinite(interval) || !Number.isFinite(tol)) return 2;
  mkdirSync(opt.out, { recursive: true });
  const maxDiffs = Number(opt["max-diffs"]);
  if (!opt.addr) console.error("ADDR is not set: address cases are skipped");
  if (opt.offline)
    cases = cases.filter((c) => existsSync(join(opt.out, `${fileName(c)}.local.json`)));
  const external = opt.offline
    ? []
    : cases.filter((c) => !(opt.reuse && reusable(join(opt.out, `${fileName(c)}.ext.json`))));
  console.error(
    `${cases.length} cases; ${external.length} external requests (about ${Math.ceil((external.length * interval) / 60000)} min)`,
  );

  const summary: [string, string, string][] = [];
  const report: string[] = [];
  let bad = 0;
  for (const c of cases) {
    const name = fileName(c);
    const extFile = join(opt.out, `${name}.ext.json`);
    process.stderr.write(`${name} ... `);
    let ext: { status: number; body: Json; ms: number };
    let local: { status: number; body: Json; ms: number };
    try {
      const paramsFile = join(opt.out, `${name}.ext.params.json`);
      const params = stringifyJson(c.params);
      // reuse only answers to the same params (files from older runs have no params file)
      const sameParams = !existsSync(paramsFile) || readFileSync(paramsFile, "utf8") === params;
      if (opt.offline ? existsSync(extFile) : opt.reuse && sameParams && reusable(extFile)) {
        ext = { status: 0, body: parseJson(readFileSync(extFile, "utf8")), ms: 0 };
      } else {
        ext = await call(opt.ext, c, true);
        writeFileSync(extFile, `${stringifyJson(ext.body)}\n`);
        writeFileSync(paramsFile, params);
      }
      const localFile = join(opt.out, `${name}.local.json`);
      if (opt.offline) {
        local = { status: 0, body: parseJson(readFileSync(localFile, "utf8")), ms: 0 };
      } else {
        local = await call(opt.local, c, false);
        writeFileSync(localFile, `${stringifyJson(local.body)}\n`);
      }
    } catch (e) {
      bad++;
      summary.push([name, "ERROR", (e as Error).message]);
      console.error("error");
      continue;
    }
    const e = ext.body as Record<string, Json>;
    const l = local.body as Record<string, Json>;
    const broken = (r: { status: number; body: Json }) =>
      (r.status !== 0 && r.status !== 200) ||
      r.body === null ||
      typeof r.body !== "object" ||
      "(not json)" in (r.body as object);
    if (broken(ext) || broken(local)) {
      const which = broken(ext)
        ? `EXT ${ext.status || "saved"}`
        : `LOCAL ${local.status || "saved"}`;
      bad++;
      summary.push([name, "HTTP ERROR", which]);
      console.error(`http error (${which})`);
      report.push(`## ${name}  HTTP ERROR (${which})`);
      report.push(`  ${short(broken(ext) ? ext.body : local.body)}`, "");
      continue;
    }
    const timing = `${ext.ms ? `${ext.ms} ms` : "saved"} / ${local.ms ? `${local.ms} ms` : "saved"}`;
    const diffs: Diff[] = [];
    const ignore = opt.strict ? [] : (c.ignore ?? []).map(globToRegExp);
    const unordered: Unordered[] = (c.unordered ?? []).map((u) => {
      const [p = "", k = ""] = u.split("@");
      return { path: p === "" ? /^$/ : globToRegExp(p), keys: k ? k.split(",") : [] };
    });
    if ("error" in e || "error" in l) {
      // both errors: compare the error type and message only
      compare(errorOf(e), errorOf(l), "error", [], [], diffs);
    } else {
      compare(e.result, l.result, "", ignore, unordered, diffs);
    }
    const state = diffs.length === 0 ? "OK" : `DIFF ${diffs.length}`;
    if (diffs.length > 0) bad++;
    summary.push([name, state, timing]);
    console.error(state);
    if (diffs.length > 0) {
      report.push(`## ${name}  ${state}${c.note ? `  (${c.note})` : ""}`);
      report.push(`params: ${stringifyJson(c.params)}`);
      for (const d of diffs.slice(0, maxDiffs)) {
        report.push(
          `  ${d.path || "(root)"}\n    ext:   ${short(d.ext)}\n    local: ${short(d.local)}`,
        );
      }
      if (diffs.length > maxDiffs) report.push(`  ... ${diffs.length - maxDiffs} more`);
      report.push("");
    }
  }
  const width = Math.max(...summary.map((s) => s[0].length), 10);
  const table = summary.map(([n, s, t]) => `${n.padEnd(width)}  ${s.padEnd(10)}  ${t}`).join("\n");
  const text = `${table}\n\n${report.join("\n")}`;
  writeFileSync(join(opt.out, "report.txt"), text);
  console.log(text);
  console.error(`answers and report.txt are in ${opt.out}/`);
  return bad === 0 ? 0 : 1;
}

function errorOf(body: Record<string, Json>): Json {
  const err = body.error as Record<string, Json> | undefined;
  if (!err) return { result: "(no error)" };
  const data = err.data as Record<string, Json> | undefined;
  return {
    code: err.code ?? null,
    type: data?.type ?? null,
    message: data?.message ?? err.message ?? null,
  };
}

process.exitCode = await main();
