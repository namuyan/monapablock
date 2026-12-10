import { BTC, XCP } from "../../shared/constants.ts";
import { extInfoDoc } from "../../shared/extinfo.ts";
import { type Json, parseJson } from "../../shared/json.ts";
import {
  btc,
  DAY,
  fetchXcpSupply,
  inverse,
  MarketCalc,
  n,
  type PriceInfo,
  priceChange,
  xcp,
} from "../../shared/market.ts";
import { cbNormalize, D, PyDec } from "../../shared/pydecimal.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import {
  backfillPending,
  big,
  blockTimes,
  calculatePrice,
  db,
  getMarketOrders,
  getMarketTrades,
  intOut,
  matchBlock,
  num,
} from "./dex.ts";
import { asInt, asString } from "./params.ts";

/**
 * counterblock's market summaries (modules/dex/__init__.py, assets_trading.py, dex.py and
 * assets.get_asset_pair_market_info). counterblock refreshed these every 10 or 30 minutes
 * against the wall clock; monapablock computes them per block with the tip's block time as
 * "now" and caches them until the next block.
 */

type Row = Record<string, Json>;

/** config.XBTC */
const XBTC = "XMONA";
const XCP_TO_BTC = `${XCP}/${BTC}`;

interface Tip {
  block_index: number;
  block_time: number;
}

function tip(ctx: ApiContext): Tip {
  const r = db(ctx)
    .prepare("SELECT block_index, block_time FROM blocks ORDER BY block_index DESC LIMIT 1")
    .get() as Tip | undefined;
  if (!r) throw new RpcError("monapablock database is empty (run `index` first)");
  return r;
}

/**
 * get_supply(XMP), once per block: API v2 (fetchXcpSupply), else API v1's get_supply when
 * MB_CORE_RPC_URL is set, else null (unknown).
 */
export async function xcpSupply(ctx: ApiContext): Promise<bigint | null> {
  return ctx.cache.get("xcp-supply", async () => {
    const v2 = await fetchXcpSupply(ctx.core);
    if (v2 !== null || !ctx.coreRpc) return v2;
    const r = await ctx.coreRpc.request("get_supply", { asset: XCP });
    return r.result === undefined || r.result === null ? null : big(r.result);
  });
}

async function calc(ctx: ApiContext): Promise<{ m: MarketCalc; t: Tip }> {
  const t = tip(ctx);
  return {
    m: new MarketCalc(db(ctx), ctx.config.quoteAssets, await xcpSupply(ctx), t.block_index),
    t,
  };
}

function fail(e: unknown): never {
  if (e instanceof RpcError) throw e;
  throw new RpcError((e as Error).message);
}

// ---------------------------------------------------------------- asset market info

const OHLC_SQL = `SELECT unit_price, base_quantity_normalized FROM trades
  WHERE base_asset = ? AND quote_asset = ? AND block_time >= ?
  ORDER BY block_time DESC, message_index ASC`; // counterblock's (base, quote, block_time DESC) index

function ohlc(ctx: ApiContext, base: string, quote: string, start: number) {
  const rows = db(ctx).prepare(OHLC_SQL).all(base, quote, start) as {
    unit_price: number;
    base_quantity_normalized: number;
  }[];
  if (rows.length === 0) return {} as Record<string, number>;
  const first = rows[0] as { unit_price: number };
  const out = {
    open: first.unit_price,
    high: first.unit_price,
    low: first.unit_price,
    close: first.unit_price,
    vol: 0,
    count: 0,
  };
  for (const r of rows) {
    out.high = Math.max(out.high, r.unit_price);
    out.low = Math.min(out.low, r.unit_price);
    out.close = r.unit_price;
    out.vol += n(r.base_quantity_normalized);
    out.count++;
  }
  return out;
}

/** compile_24h_market_info */
function info24h(ctx: ApiContext, asset: string, now: number) {
  const start = now - DAY;
  const asBase = db(ctx)
    .prepare(
      "SELECT TOTAL(base_quantity_normalized) AS vol, COUNT(*) AS count FROM trades WHERE base_asset = ? AND block_time >= ?",
    )
    .get(asset, start) as { vol: number; count: number };
  const asQuote = db(ctx)
    .prepare("SELECT COUNT(*) AS count FROM trades WHERE quote_asset = ? AND block_time >= ?")
    .get(asset, start) as { count: number };
  // counterblock sums the string "quote_quantity_normalized" (a typo), i.e. 0, for the quote side
  const inXcp = asset !== XCP ? ohlc(ctx, XCP, asset, start) : {};
  const inBtc = asset !== BTC ? ohlc(ctx, BTC, asset, start) : {};
  const change = (o: Record<string, number>) =>
    "open" in o ? priceChange(o.open as number, o.close as number) : null;
  return {
    "24h_summary": { vol: asBase.count > 0 ? asBase.vol : 0, count: asBase.count + asQuote.count },
    [`24h_ohlc_in_${xcp}`]: inXcp,
    [`24h_ohlc_in_${btc}`]: inBtc,
    [`24h_vol_price_change_in_${xcp}`]: change(inXcp),
    [`24h_vol_price_change_in_${btc}`]: change(inBtc),
  };
}

function hourly(ctx: ApiContext, base: string, quote: string, start: number) {
  const rows = db(ctx)
    .prepare(
      `SELECT block_time, unit_price FROM trades WHERE base_asset = ? AND quote_asset = ? AND block_time >= ?
       ORDER BY block_time DESC, message_index ASC`,
    )
    .all(base, quote, start) as { block_time: number; unit_price: number }[];
  const hours = new Map<number, { sum: number; count: number }>();
  for (const r of rows) {
    const h = Math.floor(r.block_time / 3600) * 3600;
    const e = hours.get(h) ?? { sum: 0, count: 0 };
    e.sum += r.unit_price;
    e.count++;
    hours.set(h, e);
  }
  return [...hours.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([h, e]) => [h * 1000, e.sum / e.count] as [number, number]);
}

/** compile_7d_market_info */
function info7d(ctx: ApiContext, asset: string, now: number) {
  const start = now - 7 * DAY;
  if (asset !== BTC && asset !== XCP) {
    return {
      [`7d_history_in_${xcp}`]: hourly(ctx, XCP, asset, start),
      [`7d_history_in_${btc}`]: hourly(ctx, BTC, asset, start),
    };
  }
  const inXcp = hourly(ctx, XCP, BTC, start);
  return {
    [`7d_history_in_${xcp}`]: inXcp,
    [`7d_history_in_${btc}`]: inXcp.map(([t, p]) => [t, inverse(p)]),
  };
}

/**
 * Assets that have an asset_market_info document: those traded as base, or as quote against
 * XMP or MONA (compile_asset_market_info), with the block time of that last trade.
 * counterblock recompiles an asset's price summary after its trades (and once when it first
 * catches up, against the wall clock); monapablock uses the time of the last trade, so prices
 * do not vanish when an asset has not traded for 10 days. 24h/7d use the tip's time.
 */
function marketAssets(ctx: ApiContext): { asset: string; last: number; first: number }[] {
  return db(ctx)
    .prepare(
      `SELECT asset, MAX(block_time) AS last, MIN(message_index) AS first FROM (
         SELECT base_asset AS asset, block_time, message_index FROM trades
         UNION ALL
         SELECT quote_asset, block_time, message_index FROM trades WHERE base_asset IN (?, ?)
       ) GROUP BY asset ORDER BY first`,
    )
    .all(XCP, BTC) as { asset: string; last: number; first: number }[];
}

/** One asset_market_info document (compile_summary_market_info + 24h + 7d). */
function assetMarketInfo(ctx: ApiContext, m: MarketCalc, asset: string, last: number, now: number) {
  // the price summary as of the asset's last trade (counterblock recompiles it only then)
  const prim = m.primitives(last);
  const info: PriceInfo = m.priceInfo(asset, prim, 30, last);
  // supply then (counterblock: the current supply at compile time), else now
  const supply = m.supplyNormalized(asset, last) ?? m.supplyNormalized(asset, null);
  const cap =
    supply === null
      ? { xcp: null, btc: null }
      : m.marketCap(supply, info.priceInXcp, info.priceInBtc);
  return {
    asset,
    [`price_in_${xcp}`]: info.priceInXcp,
    [`price_in_${btc}`]: info.priceInBtc,
    [`price_as_${xcp}`]: info.priceInXcp ? inverse(info.priceInXcp) : null,
    [`price_as_${btc}`]: info.priceInBtc ? inverse(info.priceInBtc) : null,
    [`aggregated_price_in_${xcp}`]: info.aggInXcp,
    [`aggregated_price_in_${btc}`]: info.aggInBtc,
    [`aggregated_price_as_${xcp}`]: info.aggInXcp ? inverse(info.aggInXcp) : null,
    [`aggregated_price_as_${btc}`]: info.aggInBtc ? inverse(info.aggInBtc) : null,
    total_supply: supply,
    [`market_cap_in_${xcp}`]: cap.xcp,
    [`market_cap_in_${btc}`]: cap.btc,
    ...info24h(ctx, asset, now),
    ...info7d(ctx, asset, now),
  };
}

async function allAssetMarketInfo(ctx: ApiContext) {
  return ctx.cache.get("asset-market-info", async () => {
    const { m, t } = await calc(ctx);
    return marketAssets(ctx).map((a) => assetMarketInfo(ctx, m, a.asset, a.last, t.block_time));
  });
}

async function getMarketInfo(ctx: ApiContext, p: Record<string, Json>) {
  const assets = p.assets;
  if (!Array.isArray(assets)) throw new RpcError("assets must be a list");
  const wanted = new Set(assets.map(String));
  // counterblock fills these only for a document marked `processed`, which nothing ever set
  return (await allAssetMarketInfo(ctx))
    .filter((a) => wanted.has(a.asset))
    .map((a) => ({
      ...a,
      extended_image: "",
      extended_description: "",
      extended_website: "",
      extended_pgpsig: "",
    }));
}

async function getMarketInfoLeaderboard(ctx: ApiContext, p: Record<string, Json>) {
  const limit = asInt(p.limit, "limit", 100);
  const all = await allAssetMarketInfo(ctx);
  const top = (key: string, price: string) =>
    [...all]
      .sort(
        (a, b) =>
          n(b[key] as number | null) - n(a[key] as number | null) || nullLast(a[key], b[key]),
      )
      .slice(0, Math.max(0, limit))
      .filter((a) => a[price])
      // counterblock leaves out the fields for an asset with an extended info document
      // (it waits for fields that are never set) and sets them to '' for the others
      .map((a) =>
        extInfoDoc(db(ctx), a.asset) !== null
          ? { ...a }
          : { ...a, extended_image: "", extended_description: "", extended_website: "" },
      );
  return {
    [xcp]: top(`market_cap_in_${xcp}`, `price_in_${xcp}`),
    [btc]: top(`market_cap_in_${btc}`, `price_in_${btc}`),
  };
}

function nullLast(a: unknown, b: unknown): number {
  return (a === null ? 1 : 0) - (b === null ? 1 : 0);
}

async function getMarketPriceSummary(ctx: ApiContext, p: Record<string, Json>) {
  const asset1 = asString(p.asset1, "asset1");
  const asset2 = asString(p.asset2, "asset2");
  const withLast = p.with_last_trades === undefined ? 0 : (p.with_last_trades as number);
  const key = `mps:${asset1}:${asset2}:${String(withLast)}`;
  return ctx.cache.get(key, async () => {
    const { m, t } = await calc(ctx);
    try {
      return (
        m.priceSummary(
          asset1,
          asset2,
          typeof withLast === "number" ? withLast : -1,
          t.block_time,
        ) ?? false
      );
    } catch (e) {
      fail(e);
    }
  });
}

// ---------------------------------------------------------------- market cap history

function getMarketCapHistory(ctx: ApiContext, p: Record<string, Json>) {
  const now = Math.floor(Date.now() / 1000);
  const end = p.end_ts ? num(p.end_ts) : now;
  const start = p.start_ts ? num(p.start_ts) : end - 30 * DAY;
  const results: Record<string, { name: string; data: [number, number][] }[]> = {};
  for (const as of [XCP, BTC]) {
    const rows = db(ctx)
      .prepare(
        `SELECT asset, (block_time / 3600) * 3600 AS hour, AVG(market_cap) AS cap, MIN(block_index) AS first
         FROM marketcap_history WHERE market_cap_as = ? AND block_time >= ?${end === now ? "" : " AND block_time <= ?"}
         GROUP BY asset, hour ORDER BY first`,
      )
      .all(as, start, ...(end === now ? [] : [end])) as {
      asset: string;
      hour: number;
      cap: number;
    }[];
    const byAsset = new Map<string, [number, number][]>();
    for (const r of rows) {
      const list = byAsset.get(r.asset) ?? [];
      list.push([r.hour * 1000, r.cap]);
      byAsset.set(r.asset, list);
    }
    results[as] = [...byAsset.entries()].map(([name, data]) => ({
      name,
      data: data.sort((a, b) => a[0] - b[0]),
    }));
  }
  return results;
}

// ---------------------------------------------------------------- pair market info

async function openOrders(ctx: ApiContext): Promise<Row[]> {
  return ctx.cache.get("open-orders", async () =>
    ((await ctx.core.getAll<Row>("/v2/orders", { status: "open" })) ?? []).filter(
      (o) =>
        big(o.give_remaining) > 0n &&
        big(o.get_remaining) > 0n &&
        big(o.fee_required_remaining) >= 0n &&
        big(o.fee_provided_remaining) >= 0n,
    ),
  );
}

function divisibleAsset(ctx: ApiContext, asset: string): boolean | null {
  if (asset === XCP || asset === BTC) return true;
  const r = db(ctx).prepare("SELECT divisible FROM assets WHERE asset = ?").get(asset) as
    | { divisible: number }
    | undefined;
  return r ? r.divisible === 1 : null;
}

function cbNorm(q: bigint, divisible: boolean): number {
  return Number(cbNormalize(q, divisible));
}

/** compile_asset_pair_market_info */
async function pairMarketInfo(ctx: ApiContext) {
  return ctx.cache.get("pair-market-info", async () => {
    const { m, t } = await calc(ctx);
    const end = t.block_time;
    const start = end - DAY;
    type Pair = Record<string, unknown>;
    const data = new Map<string, Pair>();
    const init = (base: string, quote: string): Pair => {
      const key = `${base}/${quote}`;
      let e = data.get(key);
      if (!e) {
        e = {
          base_asset: base,
          quote_asset: quote,
          open_orders_count: 0,
          lowest_ask: null,
          highest_bid: null,
          completed_trades_count: 0,
          vol_base: 0,
          vol_quote: 0,
        };
        data.set(key, e);
      }
      return e;
    };
    for (const o of await openOrders(ctx)) {
      const give = String(o.give_asset);
      const get = String(o.get_asset);
      const { base, quote } = m.pair(give, get);
      const bd = divisibleAsset(ctx, base);
      const qd = divisibleAsset(ctx, quote);
      if (bd === null || qd === null) continue;
      const e = init(base, quote);
      e.open_orders_count = (e.open_orders_count as number) + 1;
      const bq = cbNorm(big(base === give ? o.give_quantity : o.get_quantity), bd);
      const qq = cbNorm(big(quote === give ? o.give_quantity : o.get_quantity), qd);
      const price = qq / bq;
      if (base === give) {
        if (e.lowest_ask === null || price < (e.lowest_ask as number)) e.lowest_ask = price;
      } else if (base === get) {
        if (e.highest_bid === null || price > (e.highest_bid as number)) e.highest_bid = price;
      }
    }
    const vols = db(ctx)
      .prepare(
        `SELECT base_asset, quote_asset, TOTAL(base_quantity_normalized) AS vol_base,
                TOTAL(quote_quantity_normalized) AS vol_quote, COUNT(*) AS count
         FROM trades WHERE block_time >= ? AND block_time <= ? GROUP BY base_asset, quote_asset`,
      )
      .all(start, end) as {
      base_asset: string;
      quote_asset: string;
      vol_base: number;
      vol_quote: number;
      count: number;
    }[];
    for (const v of vols) {
      const e = init(v.base_asset, v.quote_asset);
      e.completed_trades_count = v.count;
      e.vol_base = v.vol_base;
      e.vol_quote = v.vol_quote;
    }
    const prim = m.primitives(end);
    const priceOf = (b: number | bigint, q: number | bigint) => n(q) / n(b);
    for (const e of data.values()) {
      const base = e.base_asset as string;
      const quote = e.quote_asset as string;
      if (base !== XCP && base !== BTC) {
        let inXcp: number | null = null;
        let inBtc: number | null = null;
        let info = m.priceInfo(base, prim, 0, end, start);
        if (info.priceInXcp) inXcp = (e.vol_base as number) * info.priceInXcp;
        if (info.priceInBtc) inBtc = (e.vol_base as number) * info.priceInBtc;
        if (inXcp === null || inBtc === null) {
          info = m.priceInfo(quote, prim, 0, end, start);
          if (inXcp === null && info.priceInXcp) inXcp = (e.vol_quote as number) * info.priceInXcp;
          if (inBtc === null && info.priceInBtc) inBtc = (e.vol_quote as number) * info.priceInBtc;
        }
        e[`24h_vol_in_${xcp}`] = inXcp;
        e[`24h_vol_in_${btc}`] = inBtc;
      }
      const tradeSql = `SELECT base_quantity_normalized AS b, quote_quantity_normalized AS q FROM trades
        WHERE base_asset = ? AND quote_asset = ?`;
      const prev = db(ctx)
        .prepare(
          `${tradeSql} AND block_time < ? ORDER BY block_time DESC, message_index ASC LIMIT 1`,
        )
        .get(base, quote, start) as { b: number; q: number } | undefined;
      if (!prev) e["24h_pct_change"] = null;
      else {
        const latest = db(ctx)
          .prepare(`${tradeSql} ORDER BY block_time DESC, message_index ASC LIMIT 1`)
          .get(base, quote) as { b: number; q: number };
        const p0 = priceOf(prev.b, prev.q);
        const p1 = priceOf(latest.b, latest.q);
        e["24h_pct_change"] = ((p1 - p0) / p0) * 100;
      }
      e.last_updated = end * 1000;
    }
    return [...data.values()];
  });
}

async function getAssetPairMarketInfo(ctx: ApiContext, p: Record<string, Json>) {
  const a1 = p.asset1 ?? null;
  const a2 = p.asset2 ?? null;
  if (!((a1 && a2) || (a1 === null && a2 === null))) throw new RpcError("", "AssertionError");
  const all = await pairMarketInfo(ctx);
  if (a1 && a2) {
    const { base, quote } = new MarketCalc(db(ctx), ctx.config.quoteAssets, 0n, 0).pair(
      String(a1),
      String(a2),
    );
    return all.filter((e) => e.base_asset === base && e.quote_asset === quote);
  }
  const limit = asInt(p.limit, "limit", 50);
  return [...all]
    .sort((a, b) => (b.completed_trades_count as number) - (a.completed_trades_count as number))
    .slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------- markets list / details

interface Match {
  forward_asset: string;
  backward_asset: string;
  forward_quantity: bigint;
  backward_quantity: bigint;
  tx_index: number;
  block_index: number;
  block_time: number | null;
  status: string;
}

/**
 * Every order match, once per block, from the local order_matches (schema 11). Before
 * schema 11 this fetched /v2/order_matches?status=all from core on every block and in every
 * worker, which queued behind other requests under load (docs/SPAMTEST.md).
 */
async function allMatches(ctx: ApiContext): Promise<Match[]> {
  return ctx.cache.get("all-order-matches", async () => {
    if (backfillPending(ctx)) return matchesFromCore(ctx);
    const rows = db(ctx)
      .prepare(
        `SELECT m.forward_asset, m.backward_asset, m.forward_quantity, m.backward_quantity,
           m.tx_index, m.match_block,
           (m.completed = 1 OR c.id IS NOT NULL) AS completed
         FROM order_matches m LEFT JOIN order_match_completions c ON c.id = m.id
         ORDER BY m.event_index DESC`, // newest first like core (ties of the pair ranking)
      )
      .safeIntegers(true)
      .all() as {
      forward_asset: string;
      backward_asset: string;
      forward_quantity: bigint;
      backward_quantity: bigint;
      tx_index: bigint;
      match_block: bigint;
      completed: bigint;
    }[];
    const times = blockTimes(
      ctx,
      rows.map((r) => Number(r.match_block)),
    );
    return rows.map((r) => ({
      forward_asset: r.forward_asset,
      backward_asset: r.backward_asset,
      forward_quantity: r.forward_quantity,
      backward_quantity: r.backward_quantity,
      tx_index: Number(r.tx_index),
      block_index: Number(r.match_block),
      block_time: times.get(Number(r.match_block)) ?? null,
      // only "completed" is looked at (get_pairs); the other states are not kept
      status: r.completed === 1n ? "completed" : "pending",
    }));
  });
}

/** The order matches from core (before schema 11's fill is done). */
async function matchesFromCore(ctx: ApiContext): Promise<Match[]> {
  const rows =
    (await ctx.core.getAll<Row>("/v2/order_matches", { status: "all" }, 10_000_000)) ?? [];
  const times = blockTimes(
    ctx,
    rows.map((r) => matchBlock(r)),
  );
  return rows.map((r) => ({
    forward_asset: String(r.forward_asset),
    backward_asset: String(r.backward_asset),
    forward_quantity: big(r.forward_quantity),
    backward_quantity: big(r.backward_quantity),
    tx_index: Math.max(num(r.tx0_index), num(r.tx1_index)),
    block_index: matchBlock(r),
    block_time: times.get(matchBlock(r)) ?? null,
    status: String(r.status),
  }));
}

type Supplies = Map<string, [bigint, boolean | number]>;

/** dex.get_assets_supply: XMP from get_supply, MONA 0, others SUM(valid issuances). */
async function supplies(ctx: ApiContext, assets: Iterable<string>): Promise<Supplies> {
  const out: Supplies = new Map();
  const stmt = db(ctx).prepare(
    `SELECT params FROM asset_history WHERE asset = ?
     AND event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE') ORDER BY event_index`,
  );
  for (const a of assets) {
    if (out.has(a)) continue;
    if (a === XCP)
      out.set(a, [(await xcpSupply(ctx)) ?? 0n, true]); // 0 when unknown
    else if (a === BTC) out.set(a, [0n, true]);
    else {
      const rows = stmt.all(a) as { params: string }[];
      if (rows.length === 0) continue;
      let sum = 0n;
      let divisible: boolean | number = 0;
      for (const r of rows) {
        const params = parseJson(r.params) as Record<string, Json>;
        sum += big(params.quantity);
        // v9 returns SQLite's 0/1 for issuances.divisible
        divisible = params.divisible === true || params.divisible === 1 ? 1 : 0;
      }
      out.set(a, [sum, divisible]);
    }
  }
  return out;
}

function supplyOf(s: Supplies, asset: string): [bigint, boolean | number] {
  const v = s.get(asset);
  if (!v) throw new RpcError(`'${asset}'`, "KeyError");
  return v;
}

/** dex.get_pairs: completed matches against `quote`, grouped by pair, by quote volume. */
function getPairs(
  matches: Match[],
  quoteAssets: readonly string[],
  quote: string,
  exclude: Set<string>,
  maxPairs: number,
  fromTime: number | null,
) {
  const priority: string[] = [];
  for (const q of quoteAssets) {
    if (q === quote) break;
    priority.push(q);
  }
  const groups = new Map<
    string,
    {
      base_asset: string;
      quote_asset: string;
      pair: string;
      base_quantity: bigint;
      quote_quantity: bigint;
    }
  >();
  for (const m of matches) {
    if (m.status !== "completed" || m.forward_asset === m.backward_asset) continue;
    const fwdQuote = m.forward_asset === quote && !priority.includes(m.backward_asset);
    const bwdQuote = m.backward_asset === quote && !priority.includes(m.forward_asset);
    if (!fwdQuote && !bwdQuote) continue;
    if (fromTime && !(m.block_time !== null && m.block_time > fromTime)) continue;
    const base = m.forward_asset === quote ? m.backward_asset : m.forward_asset;
    const pair =
      m.backward_asset === quote
        ? `${m.forward_asset}/${m.backward_asset}`
        : `${m.backward_asset}/${m.forward_asset}`;
    if (exclude.has(pair)) continue;
    const bq = m.forward_asset === quote ? m.backward_quantity : m.forward_quantity;
    const qq = m.backward_asset === quote ? m.backward_quantity : m.forward_quantity;
    const g = groups.get(pair);
    if (g) {
      g.base_quantity += bq;
      g.quote_quantity += qq;
    } else {
      groups.set(pair, {
        base_asset: base,
        quote_asset: m.backward_asset === quote ? m.backward_asset : m.forward_asset,
        pair,
        base_quantity: bq,
        quote_quantity: qq,
      });
    }
  }
  const sorted = [...groups.values()].sort((a, b) =>
    a.quote_quantity < b.quote_quantity ? 1 : a.quote_quantity > b.quote_quantity ? -1 : 0,
  );
  return maxPairs < 0 ? sorted : sorted.slice(0, maxPairs);
}

function getQuotationPairs(
  matches: Match[],
  quoteAssets: readonly string[],
  exclude: Set<string>,
  maxPairs: number,
  fromTime: number | null,
  currencies: string[],
) {
  const all: ReturnType<typeof getPairs> = [];
  let max = maxPairs;
  for (const c of currencies) {
    const pairs = getPairs(matches, quoteAssets, c, exclude, max, fromTime);
    max -= pairs.length;
    for (const p of pairs) {
      if (p.pair === XCP_TO_BTC) all.unshift(p);
      else all.push(p);
    }
  }
  return all;
}

/** dex.get_pair_price (including its trend quirk: it compares the last match with itself). */
function pairPrice(
  matches: Match[],
  base: string,
  quote: string,
  sup: Supplies,
  maxBlockTime: number | null,
): { price: PyDec; trend: number } {
  const both = new Set([base, quote]);
  const last2 = matches
    .filter(
      (m) =>
        both.has(m.forward_asset) &&
        both.has(m.backward_asset) &&
        (!maxBlockTime || (m.block_time !== null && m.block_time <= maxBlockTime)),
    )
    .sort((a, b) => b.tx_index - a.tx_index)
    .slice(0, 2);
  const priceOf = (m: Match, forwardIsBase: boolean) =>
    forwardIsBase
      ? calculatePrice(
          m.forward_quantity,
          m.backward_quantity,
          !!supplyOf(sup, m.forward_asset)[1],
          !!supplyOf(sup, m.backward_asset)[1],
        )
      : calculatePrice(
          m.backward_quantity,
          m.forward_quantity,
          !!supplyOf(sup, m.backward_asset)[1],
          !!supplyOf(sup, m.forward_asset)[1],
        );
  const m0 = last2[0];
  if (!m0) return { price: D(0n), trend: 0 };
  const last = PyDec.parse(priceOf(m0, m0.forward_asset === base));
  let trend = 0;
  const m1 = last2[1];
  if (m1) {
    const before = PyDec.parse(priceOf(m0, m1.forward_asset === base));
    const c = last.cmp(before);
    trend = c < 0 ? -1 : c > 0 ? 1 : 0;
  }
  return { price: last, trend };
}

function priceMovement(
  matches: Match[],
  base: string,
  quote: string,
  sup: Supplies,
  yesterday: number,
) {
  const { price, trend } = pairPrice(matches, base, quote, sup, null);
  const { price: price24h } = pairPrice(matches, base, quote, sup, yesterday);
  let progression: PyDec;
  try {
    progression = price.sub(price24h).div(price24h.div(D(100n)));
  } catch {
    progression = D(0n);
  }
  return { price, trend, price24h, progression };
}

function longname(ctx: ApiContext, asset: string): string | null {
  if (asset === XCP || asset === BTC) return asset; // not in tracked_assets: longnames.get(a, a)
  const r = db(ctx).prepare("SELECT asset_longname FROM assets WHERE asset = ?").get(asset) as
    | { asset_longname: string | null }
    | undefined;
  return r === undefined ? asset : r.asset_longname;
}

async function getMarketsList(ctx: ApiContext, p: Record<string, Json>) {
  const quoteArg = p.quote_asset ? String(p.quote_asset) : null;
  const orderBy = p.order_by ? String(p.order_by) : null;
  const t = tip(ctx);
  const yesterday = t.block_time - DAY;
  const currencies = quoteArg ? [quoteArg] : [XCP, XBTC];
  const matches = await allMatches(ctx);
  const qa = ctx.config.quoteAssets;
  const withVolume = getQuotationPairs(matches, qa, new Set(), 500, yesterday, currencies);
  const volumeNames = new Set(withVolume.map((x) => x.pair));
  const pairs = [
    ...withVolume,
    ...getQuotationPairs(matches, qa, volumeNames, 500 - volumeNames.size, null, currencies),
  ];
  const sup = await supplies(
    ctx,
    pairs.flatMap((x) => [x.base_asset, x.quote_asset]),
  );
  let markets: Record<string, unknown>[] = [];
  for (const pair of pairs) {
    const mv = priceMovement(matches, pair.base_asset, pair.quote_asset, sup, yesterday);
    const price = mv.price.toFixed(8);
    const supply = supplyOf(sup, pair.base_asset)[0];
    const market = {
      base_asset: pair.base_asset,
      base_asset_longname: longname(ctx, pair.base_asset),
      quote_asset: pair.quote_asset,
      quote_asset_longname: longname(ctx, pair.quote_asset),
      volume: volumeNames.has(pair.pair) ? intOut(pair.quote_quantity) : 0,
      price,
      trend: mv.trend,
      progression: mv.progression.toFixed(2),
      price_24h: mv.price24h.toFixed(8),
      supply: intOut(supply),
      base_divisibility: supplyOf(sup, pair.base_asset)[1],
      quote_divisibility: supplyOf(sup, pair.quote_asset)[1],
      market_cap: D(supply).mul(PyDec.parse(price)).toFixed(4),
      with_image: !!extInfoDoc(db(ctx), pair.base_asset)?.info_data.valid_image,
    };
    if (market.base_asset === XCP && market.quote_asset === BTC) markets.unshift(market);
    else markets.push(market);
  }
  if (orderBy && ["price", "progression", "supply", "market_cap"].includes(orderBy)) {
    markets = [...markets].sort((a, b) => -D0(a[orderBy]).cmp(D0(b[orderBy])));
  } else if (orderBy === "base_asset" || orderBy === "quote_asset") {
    throw new RpcError("'order_by'", "KeyError"); // counterblock sorts by x['order_by']
  }
  return markets.map((x, i) => ({ ...x, pos: i + 1 }));
}

function D0(v: unknown): PyDec {
  return typeof v === "string" ? PyDec.parse(v) : D(typeof v === "bigint" ? v : Number(v));
}

async function getMarketDetails(ctx: ApiContext, p: Record<string, Json>) {
  const asset1 = asString(p.asset1, "asset1");
  const asset2 = asString(p.asset2, "asset2");
  const t = tip(ctx);
  const { base, quote } = new MarketCalc(db(ctx), ctx.config.quoteAssets, 0n, 0).pair(
    asset1,
    asset2,
  );
  const sup = await supplies(ctx, [base, quote]);
  const matches = await allMatches(ctx);
  const mv = priceMovement(matches, base, quote, sup, t.block_time - DAY);
  const orders = (await getMarketOrders(ctx, {
    asset1: base,
    asset2: quote,
    min_fee_provided: p.min_fee_provided ?? null,
    max_fee_required: p.max_fee_required ?? null,
  })) as Record<string, unknown>[];
  const byPrice = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    PyDec.parse(String(a.price)).cmp(PyDec.parse(String(b.price)));
  return {
    base_asset: base,
    quote_asset: quote,
    price: mv.price.toFixed(8),
    trend: mv.trend,
    progression: mv.progression.toFixed(2),
    price_24h: mv.price24h.toFixed(8),
    supply: intOut(supplyOf(sup, base)[0]),
    base_asset_divisible: supplyOf(sup, base)[1],
    quote_asset_divisible: supplyOf(sup, quote)[1],
    buy_orders: orders.filter((o) => o.type === "BUY").sort((a, b) => -byPrice(a, b)),
    sell_orders: orders.filter((o) => o.type === "SELL").sort(byPrice),
    last_trades: await getMarketTrades(ctx, { asset1: base, asset2: quote }),
    base_asset_infos: extInfoDoc(db(ctx), base)?.info_data ?? false,
  };
}

export const marketMethods: Record<string, MethodDef> = {
  get_market_price_summary: {
    params: ["asset1", "asset2", "with_last_trades"],
    required: ["asset1", "asset2"],
    fn: (p, ctx) => getMarketPriceSummary(ctx, p),
  },
  get_market_cap_history: {
    params: ["start_ts", "end_ts"],
    fn: (p, ctx) => getMarketCapHistory(ctx, p),
  },
  get_market_info: {
    params: ["assets"],
    required: ["assets"],
    fn: (p, ctx) => getMarketInfo(ctx, p),
  },
  get_market_info_leaderboard: {
    params: ["limit"],
    fn: (p, ctx) => getMarketInfoLeaderboard(ctx, p),
  },
  get_asset_pair_market_info: {
    params: ["asset1", "asset2", "limit"],
    fn: (p, ctx) => getAssetPairMarketInfo(ctx, p),
  },
  get_markets_list: {
    params: ["quote_asset", "order_by"],
    cache: "block",
    fn: (p, ctx) => getMarketsList(ctx, p),
  },
  get_market_details: {
    params: ["asset1", "asset2", "min_fee_provided", "max_fee_required"],
    required: ["asset1", "asset2"],
    cache: "block",
    fn: (p, ctx) => getMarketDetails(ctx, p),
  },
};
