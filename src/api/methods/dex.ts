import { getMeta } from "../../indexer/db.ts";
import { assetsToAssetPair } from "../../shared/assets.ts";
import { BTC, ORDER_BTC_DUST_LIMIT_CUTOFF, UNIT, XCP } from "../../shared/constants.ts";
import type { Json } from "../../shared/json.ts";
import { CB_PREC, cbNormalize, D, PyDec, type Rounding } from "../../shared/pydecimal.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { asInt, asOptString, asString, pathSafe, truthy } from "./params.ts";

/**
 * counterblock modules/dex (trade history, price history, order books, market orders and
 * trades). Trades come from monapablock.db; open orders and order matches from API v2.
 * Decimal arithmetic follows counterblock's 8-significant-digit context (pydecimal.ts).
 */

type Row = Record<string, Json>;

export function db(ctx: ApiContext) {
  if (!ctx.db) throw new RpcError("monapablock database is not ready (run `index` first)");
  return ctx.db;
}

export function num(v: Json | undefined): number {
  return typeof v === "bigint" ? Number(v) : Number(v ?? 0);
}

export function big(v: Json | undefined): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(v);
  return BigInt(String(v ?? 0));
}

/**
 * The block of an order match as counterparty v9 stored it (the block of tx1). v11 keeps a
 * row per status change, so its block_index is the block of the latest change.
 */
export function matchBlock(m: Row): number {
  return num(m.tx1_block_index ?? m.block_index);
}

export function intOut(v: bigint): number | bigint {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(v)
    : v;
}

function assertion(ok: boolean): asserts ok {
  if (!ok) throw new RpcError("", "AssertionError");
}

/** Divisibility from the local assets table (counterblock tracked_assets); null if unknown. */
export function divisibility(ctx: ApiContext, asset: string): boolean | null {
  const row = db(ctx).prepare("SELECT divisible FROM assets WHERE asset = ?").get(asset) as
    | { divisible: number }
    | undefined;
  return row === undefined ? null : row.divisible === 1;
}

/** `index` has not yet filled the schema 11 tables of an existing database (once, at start). */
export function backfillPending(ctx: ApiContext): boolean {
  return getMeta(db(ctx), "backfill_0011") !== null;
}

export function blockTimes(ctx: ApiContext, heights: Iterable<number>): Map<number, number> {
  const stmt = db(ctx).prepare("SELECT block_time FROM blocks WHERE block_index = ?");
  const out = new Map<number, number>();
  for (const h of heights) {
    if (out.has(h)) continue;
    const row = stmt.get(h) as { block_time: number } | undefined;
    if (row) out.set(h, row.block_time);
  }
  return out;
}

function pair(ctx: ApiContext, asset1: string, asset2: string) {
  return assetsToAssetPair(asset1, asset2, ctx.config.quoteAssets);
}

/** counterblock dex.calculate_price: an 8-place price string. */
export function calculatePrice(
  baseQuantity: bigint,
  quoteQuantity: bigint,
  baseDivisible: boolean,
  quoteDivisible: boolean,
  orderType?: "BUY" | "SELL",
): string {
  const b = baseDivisible ? baseQuantity : baseQuantity * UNIT;
  const q = quoteDivisible ? quoteQuantity : quoteQuantity * UNIT;
  const rounding: Rounding =
    orderType === "BUY" ? "DOWN" : orderType === "SELL" ? "UP" : "HALF_EVEN";
  return D(q).div(D(b), CB_PREC, rounding).toFixed(8, rounding);
}

function nowTs(): number {
  return Math.floor(Date.now() / 1000);
}

/** start_ts/end_ts handling shared by the history methods (Python truthiness). */
export function timeRange(p: Record<string, Json>, defaultDays: number) {
  const now = nowTs();
  const endArg = p.end_ts === undefined || p.end_ts === null ? 0 : num(p.end_ts);
  const end = endArg ? endArg : now;
  const startArg = p.start_ts === undefined || p.start_ts === null ? 0 : num(p.start_ts);
  const start = startArg ? startArg : end - defaultDays * 24 * 60 * 60;
  return { start, end: end === now ? null : end };
}

const TRADE_COLUMNS = `block_index, block_time, message_index, order_match_id,
  order_match_tx0_index, order_match_tx1_index, order_match_tx0_address, order_match_tx1_address,
  base_asset, quote_asset, base_quantity, quote_quantity,
  base_quantity_normalized, quote_quantity_normalized, unit_price, unit_price_inverse`;

function tradeOut(r: Record<string, number | bigint | string>) {
  const small = (v: number | bigint | string) =>
    typeof v === "bigint" ? intOut(v) : (v as number | string);
  return {
    block_index: small(r.block_index ?? 0),
    block_time: Number(r.block_time) * 1000, // counterblock gives datetimes as epoch ms
    message_index: small(r.message_index ?? 0),
    order_match_id: r.order_match_id,
    order_match_tx0_index: small(r.order_match_tx0_index ?? 0),
    order_match_tx1_index: small(r.order_match_tx1_index ?? 0),
    order_match_tx0_address: r.order_match_tx0_address,
    order_match_tx1_address: r.order_match_tx1_address,
    base_asset: r.base_asset,
    quote_asset: r.quote_asset,
    base_quantity: small(r.base_quantity ?? 0),
    quote_quantity: small(r.quote_quantity ?? 0),
    base_quantity_normalized: small(r.base_quantity_normalized ?? 0),
    quote_quantity_normalized: small(r.quote_quantity_normalized ?? 0),
    unit_price: small(r.unit_price ?? 0),
    unit_price_inverse: small(r.unit_price_inverse ?? 0),
  };
}

function getTradeHistory(ctx: ApiContext, p: Record<string, Json>) {
  const asset1 = asOptString(p.asset1, "asset1");
  const asset2 = asOptString(p.asset2, "asset2");
  assertion((asset1 !== null && asset2 !== null) || (asset1 === null && asset2 === null));
  const limit = asInt(p.limit, "limit", 50);
  if (limit > 500) throw new RpcError("Requesting history of too many trades");
  const { start, end } = timeRange(p, 30);
  const where = ["block_time >= ?"];
  const args: (string | number)[] = [start];
  if (end !== null) {
    where.push("block_time <= ?");
    args.push(end);
  }
  if (asset1 !== null && asset2 !== null) {
    const { base, quote } = pair(ctx, asset1, asset2);
    where.push("base_asset = ? AND quote_asset = ?");
    args.push(base, quote);
  }
  const rows = db(ctx)
    .prepare(
      `SELECT ${TRADE_COLUMNS} FROM trades WHERE ${where.join(" AND ")}
       ORDER BY block_time DESC, message_index ASC LIMIT ?`,
    )
    .safeIntegers(true)
    .all(...args, Math.max(0, limit)) as Record<string, number | bigint | string>[];
  if (rows.length === 0) return false;
  return rows.map(tradeOut);
}

/** Hourly (UTC) OHLC buckets of a pair (counterblock get_market_price_history). */
function getMarketPriceHistory(ctx: ApiContext, p: Record<string, Json>) {
  const asset1 = asString(p.asset1, "asset1");
  const asset2 = asString(p.asset2, "asset2");
  const asDict = truthy(p.as_dict);
  const { start, end } = timeRange(p, 180);
  const { base, quote } = pair(ctx, asset1, asset2);
  const rows = db(ctx)
    .prepare(
      `SELECT block_time, unit_price, base_quantity_normalized FROM trades
       WHERE base_asset = ? AND quote_asset = ? AND block_time >= ?${end !== null ? " AND block_time <= ?" : ""}
       ORDER BY block_time DESC, message_index ASC`,
    )
    .all(base, quote, start, ...(end !== null ? [end] : [])) as {
    block_time: number;
    unit_price: number;
    base_quantity_normalized: number;
  }[];
  if (rows.length === 0) return false;
  type Bucket = {
    hour: number;
    open: number;
    high: number;
    low: number;
    close: number;
    vol: number;
    count: number;
  };
  const buckets = new Map<number, Bucket>();
  for (const r of rows) {
    const hour = Math.floor(r.block_time / 3600) * 3600;
    const b = buckets.get(hour);
    if (b === undefined) {
      buckets.set(hour, {
        hour,
        open: r.unit_price,
        high: r.unit_price,
        low: r.unit_price,
        close: r.unit_price,
        vol: r.base_quantity_normalized,
        count: 1,
      });
    } else {
      b.high = Math.max(b.high, r.unit_price);
      b.low = Math.min(b.low, r.unit_price);
      b.close = r.unit_price;
      b.vol += r.base_quantity_normalized;
      b.count++;
    }
  }
  const sorted = [...buckets.values()].sort((a, b) => a.hour - b.hour);
  return sorted.map((b) => {
    const midline = (b.high + b.low) / 2.0;
    const intervalTime = b.hour * 1000;
    if (asDict) {
      return {
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        vol: b.vol,
        count: b.count,
        interval_time: intervalTime,
        midline,
      };
    }
    return [intervalTime, b.open, b.high, b.low, b.close, b.vol, b.count, midline];
  });
}

function getBaseQuoteAsset(ctx: ApiContext, p: Record<string, Json>) {
  const { base, quote } = pair(ctx, asString(p.asset1, "asset1"), asString(p.asset2, "asset2"));
  if (divisibility(ctx, base) === null || divisibility(ctx, quote) === null) {
    throw new RpcError("Invalid asset(s)");
  }
  return { base_asset: base, quote_asset: quote, pair_name: `${base}/${quote}` };
}

function addressList(p: Record<string, Json>): string[] {
  const a = p.addresses;
  if (a === undefined || a === null) return [];
  if (!Array.isArray(a) || a.some((v) => typeof v !== "string")) {
    throw new RpcError("addresses must be a list of addresses");
  }
  return a as string[];
}

/** supplies[asset][1] in counterblock: divisibility, or a KeyError for unknown assets. */
function divisibleOf(ctx: ApiContext, asset: string): boolean {
  const d = divisibility(ctx, asset);
  if (d === null) throw new RpcError(`'${asset}'`, "KeyError");
  return d;
}

async function pairMatches(ctx: ApiContext, a1: string, a2: string, status: string, limit: number) {
  const path = `/v2/orders/${pathSafe(a1, "asset1")}/${pathSafe(a2, "asset2")}/matches`;
  if (limit > 0) {
    return (await ctx.core.get<Row[]>(path, { status, limit, sort: "block_index:desc" })) ?? [];
  }
  return (await ctx.core.getAll<Row>(path, { status })) ?? [];
}

export async function getMarketTrades(ctx: ApiContext, p: Record<string, Json>) {
  const asset1 = asString(p.asset1, "asset1");
  const asset2 = asString(p.asset2, "asset2");
  const addresses = addressList(p);
  const limit = Math.min(asInt(p.limit, "limit", 50), 100);
  const { base } = pair(ctx, asset1, asset2);
  const wanted = new Set(addresses);
  // counterblock: status != 'expired' ORDER BY block_index DESC LIMIT ? (address filter first)
  const perStatus = addresses.length > 0 ? 0 : Math.max(0, limit);
  let matches = [
    ...(await pairMatches(ctx, asset1, asset2, "pending", perStatus)),
    ...(await pairMatches(ctx, asset1, asset2, "completed", perStatus)),
  ];
  if (addresses.length > 0) {
    matches = matches.filter(
      (m) => wanted.has(String(m.tx0_address)) || wanted.has(String(m.tx1_address)),
    );
  }
  // v9: ORDER BY block_index DESC (the match block); equal blocks in insertion order
  matches.sort(
    (a, b) =>
      matchBlock(b) - matchBlock(a) ||
      num(a.tx1_index) - num(b.tx1_index) ||
      num(a.tx0_index) - num(b.tx0_index),
  );
  matches = matches.slice(0, Math.max(0, limit));
  const times = blockTimes(
    ctx,
    matches.map((m) => matchBlock(m)),
  );
  const out: Record<string, unknown>[] = [];
  for (const m of matches) {
    const fa = String(m.forward_asset);
    const ba = String(m.backward_asset);
    const fq = big(m.forward_quantity);
    const bq = big(m.backward_quantity);
    const id = `${String(m.tx0_hash)}_${String(m.tx1_hash)}`;
    const common = (source: Json | undefined, countersource: Json | undefined) => ({
      match_id: id,
      source,
      countersource,
      block_index: matchBlock(m),
      block_time: times.get(matchBlock(m)) ?? null,
      status: m.status,
    });
    if (wanted.has(String(m.tx0_address))) {
      const t: Record<string, unknown> = common(m.tx0_address, m.tx1_address);
      if (fa === base) {
        t.type = "SELL";
        t.price = calculatePrice(fq, bq, divisibleOf(ctx, fa), divisibleOf(ctx, ba), "SELL");
        t.amount = intOut(fq);
        t.total = intOut(bq);
      } else {
        t.type = "BUY";
        t.price = calculatePrice(bq, fq, divisibleOf(ctx, ba), divisibleOf(ctx, fa), "BUY");
        t.amount = intOut(bq);
        t.total = intOut(fq);
      }
      out.push(t);
    }
    if (addresses.length === 0 || wanted.has(String(m.tx1_address))) {
      const t: Record<string, unknown> = common(m.tx1_address, m.tx0_address);
      if (ba === base) {
        t.type = "SELL";
        t.price = calculatePrice(bq, fq, divisibleOf(ctx, ba), divisibleOf(ctx, fa), "SELL");
        t.amount = intOut(bq);
        t.total = intOut(fq);
      } else {
        t.type = "BUY";
        t.price = calculatePrice(fq, bq, divisibleOf(ctx, fa), divisibleOf(ctx, ba), "BUY");
        t.amount = intOut(fq);
        t.total = intOut(bq);
      }
      out.push(t);
    }
  }
  return out;
}

async function openPairOrders(ctx: ApiContext, asset1: string, asset2: string) {
  const path = `/v2/orders/${pathSafe(asset1, "asset1")}/${pathSafe(asset2, "asset2")}`;
  return (await ctx.core.getAll<Row>(path, { status: "open" })) ?? [];
}

function fmt2(d: PyDec): string {
  return d.toFixed(2, "HALF_EVEN");
}

type MarketOrder = Record<string, unknown> & { price: string; amount: bigint; total: bigint };

function mergeSamePriceOrders(orders: MarketOrder[]): MarketOrder[] {
  if (orders.length <= 1) return orders;
  const sortedExact = [...orders].sort((a, b) => cmpPrice(a.price, b.price));
  const merged: MarketOrder[] = [sortedExact[0] as MarketOrder];
  for (const o of sortedExact.slice(1)) {
    const last = merged.at(-1) as MarketOrder;
    if (cmpPrice(o.price, last.price) === 0) {
      last.amount += o.amount;
      last.total += o.total;
    } else merged.push(o);
  }
  return merged;
}

function cmpPrice(a: string, b: string): number {
  const x = BigInt(a.replace(".", ""));
  const y = BigInt(b.replace(".", ""));
  return x < y ? -1 : x > y ? 1 : 0;
}

/** counterblock dex.get_market_orders. */
export async function getMarketOrders(ctx: ApiContext, p: Record<string, Json>) {
  const asset1 = asString(p.asset1, "asset1");
  const asset2 = asString(p.asset2, "asset2");
  const addresses = addressList(p);
  const minFeeProvided = p.min_fee_provided == null ? 0.95 : num(p.min_fee_provided);
  const maxFeeRequired = p.max_fee_required == null ? 0.95 : num(p.max_fee_required);
  const { base } = pair(ctx, asset1, asset2);
  const wanted = new Set(addresses);
  let orders = (await openPairOrders(ctx, asset1, asset2)).filter(
    (o) => big(o.give_remaining) > 0n && (addresses.length === 0 || wanted.has(String(o.source))),
  );
  orders = orders.sort((a, b) => num(b.tx_index) - num(a.tx_index));
  const times = blockTimes(
    ctx,
    orders.map((o) => num(o.block_index)),
  );

  const marketOrders: MarketOrder[] = [];
  const buy: MarketOrder[] = [];
  const sell: MarketOrder[] = [];
  for (const o of orders) {
    const mo: Record<string, unknown> = {};
    const giveAsset = String(o.give_asset);
    const getAsset = String(o.get_asset);
    const giveQuantity = big(o.give_quantity);
    const getQuantity = big(o.get_quantity);
    const giveRemaining = big(o.give_remaining);
    let exclude = false;
    if (giveAsset === BTC) {
      let feeProvided: number;
      if (giveQuantity === 0n) feeProvided = minFeeProvided - 1;
      else {
        feeProvided = num(o.fee_provided) / (Number(giveQuantity) / 100);
        mo.fee_provided = fmt2(D(big(o.fee_provided)).div(D(giveQuantity).div(D(100n))));
      }
      exclude = feeProvided < minFeeProvided;
    } else if (getAsset === BTC) {
      let feeRequired: number;
      if (getQuantity === 0n) feeRequired = maxFeeRequired + 1;
      else {
        feeRequired = num(o.fee_required) / (Number(getQuantity) / 100);
        mo.fee_required = fmt2(D(big(o.fee_required)).div(D(getQuantity).div(D(100n))));
      }
      exclude = feeRequired > maxFeeRequired;
    }
    if (exclude) continue;

    const giveDiv = divisibility(ctx, giveAsset);
    const getDiv = divisibility(ctx, getAsset);
    if (giveDiv === null || getDiv === null) continue; // KeyError inside counterblock's try
    let price: string;
    if (giveAsset === base) {
      if (giveQuantity === 0n) continue;
      price = calculatePrice(giveQuantity, getQuantity, giveDiv, getDiv, "SELL");
      mo.type = "SELL";
      mo.amount = giveRemaining;
      const priced = D(giveRemaining).mul(priceDec(price));
      if (!giveDiv && getDiv) mo.total = priced.mul(D(UNIT)).toBigInt();
      else if (giveDiv && !getDiv) mo.total = priced.div(D(UNIT)).toBigInt();
      else mo.total = priced.toBigInt();
    } else {
      if (getQuantity === 0n) continue;
      price = calculatePrice(getQuantity, giveQuantity, getDiv, giveDiv, "BUY");
      if (priceDec(price).isZero()) continue;
      mo.type = "BUY";
      mo.total = giveRemaining;
      const amount = D(giveRemaining).div(priceDec(price));
      if (giveDiv && !getDiv) mo.amount = amount.div(D(UNIT)).toBigInt();
      else if (!giveDiv && getDiv) mo.amount = amount.mul(D(UNIT)).toBigInt();
      else mo.amount = amount.toBigInt();
    }
    mo.price = price;
    if (addresses.length > 0) {
      const done = D(giveQuantity).sub(D(giveRemaining)).div(D(giveQuantity)).mul(D(100n));
      mo.completion = `${fmt2(done)}%`;
      mo.tx_index = o.tx_index;
      mo.tx_hash = o.tx_hash;
      mo.source = o.source;
      mo.block_index = o.block_index;
      mo.block_time = times.get(num(o.block_index)) ?? null;
      marketOrders.push(mo as MarketOrder);
    } else if (mo.type === "SELL") sell.push(mo as MarketOrder);
    else buy.push(mo as MarketOrder);
  }
  const result =
    addresses.length === 0
      ? [...mergeSamePriceOrders(sell), ...mergeSamePriceOrders(buy)]
      : marketOrders;
  return result.map((o) => ({ ...o, amount: intOut(o.amount), total: intOut(o.total) }));
}

/** Decimal of a calculate_price string (exact; at most 8 places). */
function priceDec(price: string): PyDec {
  return PyDec.parse(price);
}

interface BookOptions {
  bidMinFeeProvided: number | null;
  bidMinFeeRequired: number | null;
  bidMaxFeeRequired: number | null;
  askMinFeeProvided: number | null;
  askMinFeeRequired: number | null;
  askMaxFeeRequired: number | null;
}

const V9_ORDER_KEYS = [
  "tx_index",
  "tx_hash",
  "block_index",
  "source",
  "give_asset",
  "give_quantity",
  "give_remaining",
  "get_asset",
  "get_quantity",
  "get_remaining",
  "expiration",
  "expire_index",
  "fee_required",
  "fee_required_remaining",
  "fee_provided",
  "fee_provided_remaining",
  "status",
] as const;

/** counterblock modules/dex/__init__.py _get_order_book. */
async function getOrderBook(ctx: ApiContext, base: string, quote: string, opt: BookOptions) {
  const baseDiv = divisibility(ctx, base);
  const quoteDiv = divisibility(ctx, quote);
  if (baseDiv === null || quoteDiv === null) throw new RpcError("Invalid asset(s)");
  const btcPair = base === BTC || quote === BTC;
  const all = (await openPairOrders(ctx, base, quote))
    .filter(
      (o) =>
        !btcPair ||
        (big(o.give_remaining) > 0n &&
          big(o.get_remaining) > 0n &&
          big(o.fee_required_remaining) >= 0n &&
          big(o.fee_provided_remaining) >= 0n),
    )
    .sort((a, b) => num(a.block_index) - num(b.block_index) || num(a.tx_index) - num(b.tx_index));
  const bids = all.filter((o) => o.get_asset === base && o.give_asset === quote);
  const asks = all.filter((o) => o.get_asset === quote && o.give_asset === base);

  const pct = (o: Row) => ({
    provided:
      o.give_asset === BTC && big(o.give_quantity) !== 0n
        ? D(big(o.fee_provided_remaining))
            .div(D(big(o.give_quantity)))
            .toNumber()
        : null,
    required:
      o.get_asset === BTC && big(o.get_quantity) !== 0n
        ? D(big(o.fee_required_remaining))
            .div(D(big(o.get_quantity)))
            .toNumber()
        : null,
  });
  const keep = (
    o: Row,
    minProvided: number | null,
    minRequired: number | null,
    maxRequired: number | null,
  ) => {
    const { provided, required } = pct(o);
    if (minProvided !== null && provided !== null && provided < minProvided) return false;
    if (minRequired !== null && required !== null && required < minRequired) return false;
    if (maxRequired !== null && required !== null && required > maxRequired) return false;
    return true;
  };
  const fBids = btcPair
    ? bids.filter((o) =>
        keep(o, opt.bidMinFeeProvided, opt.bidMinFeeRequired, opt.bidMaxFeeRequired),
      )
    : bids;
  const fAsks = btcPair
    ? asks.filter((o) =>
        keep(o, opt.askMinFeeProvided, opt.askMinFeeRequired, opt.askMaxFeeRequired),
      )
    : asks;

  type Level = { unit_price: number; quantity: number; count: number; depth?: number };
  const makeBook = (orders: Row[], isBid: boolean): Level[] => {
    const book = new Map<number, Level>();
    for (const o of orders) {
      let unitPrice: number;
      let remaining: number;
      if (o.give_asset === base) {
        if (base === BTC && big(o.give_quantity) <= ORDER_BTC_DUST_LIMIT_CUTOFF) continue;
        const give = cbNormalize(big(o.give_quantity), baseDiv);
        const get = cbNormalize(big(o.get_quantity), quoteDiv);
        unitPrice = D(get).div(D(give)).toNumber();
        remaining = Number(cbNormalize(big(o.give_remaining), baseDiv));
      } else {
        if (quote === BTC && big(o.give_quantity) <= ORDER_BTC_DUST_LIMIT_CUTOFF) continue;
        const give = cbNormalize(big(o.give_quantity), quoteDiv);
        const get = cbNormalize(big(o.get_quantity), baseDiv);
        unitPrice = D(give).div(D(get)).toNumber();
        remaining = Number(cbNormalize(big(o.get_remaining), baseDiv));
      }
      const level = book.get(unitPrice);
      if (level === undefined)
        book.set(unitPrice, { unit_price: unitPrice, quantity: remaining, count: 1 });
      else {
        level.quantity += remaining;
        level.count++;
      }
    }
    // Python sorted() is stable: equal prices keep insertion order (keys are unique here)
    return [...book.values()].sort((a, b) =>
      isBid ? b.unit_price - a.unit_price : a.unit_price - b.unit_price,
    );
  };
  const bidBook = makeBook(fBids, true);
  const askBook = makeBook(fAsks, false);

  let spread = 0;
  let median = 0;
  const bid0 = bidBook[0];
  const ask0 = askBook[0];
  if (bid0 !== undefined && ask0 !== undefined) {
    spread = D(ask0.unit_price).sub(D(bid0.unit_price)).toNumber();
    median = D(Math.max(ask0.unit_price, bid0.unit_price))
      .sub(D(Math.abs(spread)).div(D(2n)))
      .toNumber();
  }
  const depthOf = (book: Level[]) => {
    let depth = D(0n);
    for (const level of book) {
      depth = depth.add(D(level.quantity));
      level.depth = depth.toNumber();
    }
    return depth.toNumber();
  };
  const bidDepth = depthOf(bidBook);
  const askDepth = depthOf(askBook);

  const raw = [...fBids, ...fAsks];
  const times = blockTimes(
    ctx,
    raw.map((o) => num(o.block_index)),
  );
  const rawOrders = raw.map((o) => {
    const r: Record<string, Json | number | null> = {};
    for (const k of V9_ORDER_KEYS) r[k] = o[k] ?? null;
    const t = times.get(num(o.block_index));
    r.block_time = t === undefined ? null : t * 1000;
    return r;
  });
  return {
    base_bid_book: bidBook,
    base_ask_book: askBook,
    bid_depth: bidDepth,
    ask_depth: askDepth,
    bid_ask_spread: spread,
    bid_ask_median: median,
    raw_orders: rawOrders,
    base_asset: base,
    quote_asset: quote,
  };
}

function optFloat(v: Json | undefined): number | null {
  return v === undefined || v === null ? null : num(v);
}

async function getOrderBookSimple(ctx: ApiContext, p: Record<string, Json>) {
  const { base, quote } = pair(ctx, asString(p.asset1, "asset1"), asString(p.asset2, "asset2"));
  const minProvided = optFloat(p.min_pct_fee_provided);
  const maxRequired = optFloat(p.max_pct_fee_required);
  return getOrderBook(ctx, base, quote, {
    bidMinFeeProvided: minProvided,
    bidMinFeeRequired: null,
    bidMaxFeeRequired: maxRequired,
    askMinFeeProvided: minProvided,
    askMinFeeRequired: null,
    askMaxFeeRequired: maxRequired,
  });
}

async function getOrderBookBuysell(ctx: ApiContext, p: Record<string, Json>) {
  const buyAsset = asString(p.buy_asset, "buy_asset");
  const sellAsset = asString(p.sell_asset, "sell_asset");
  const provided = optFloat(p.pct_fee_provided);
  const required = optFloat(p.pct_fee_required);
  const { base, quote } = pair(ctx, buyAsset, sellAsset);
  const opt: BookOptions = {
    bidMinFeeProvided: null,
    bidMinFeeRequired: null,
    bidMaxFeeRequired: null,
    askMinFeeProvided: null,
    askMinFeeRequired: null,
    askMaxFeeRequired: null,
  };
  if (base === BTC) {
    if (buyAsset === BTC) {
      opt.bidMinFeeRequired = required;
      opt.askMinFeeProvided = required;
    } else if (sellAsset === BTC) {
      opt.bidMaxFeeRequired = provided;
      opt.askMinFeeProvided = provided;
    }
  } else if (quote === BTC) {
    assertion(base === XCP);
    if (buyAsset === BTC) {
      opt.bidMinFeeProvided = required;
      opt.askMinFeeRequired = required;
    } else if (sellAsset === BTC) {
      opt.bidMinFeeProvided = provided;
      opt.askMaxFeeRequired = provided;
    }
  }
  const result = await getOrderBook(ctx, base, quote, opt);
  result.raw_orders = result.raw_orders.filter((o) => o.give_asset === buyAsset);
  return result;
}

export const dexMethods: Record<string, MethodDef> = {
  get_base_quote_asset: {
    params: ["asset1", "asset2"],
    required: ["asset1", "asset2"],
    fn: (p, ctx) => getBaseQuoteAsset(ctx, p),
  },
  get_trade_history: {
    params: ["asset1", "asset2", "start_ts", "end_ts", "limit"],
    fn: (p, ctx) => getTradeHistory(ctx, p),
  },
  get_market_price_history: {
    params: ["asset1", "asset2", "start_ts", "end_ts", "as_dict"],
    required: ["asset1", "asset2"],
    fn: (p, ctx) => getMarketPriceHistory(ctx, p),
  },
  get_market_trades: {
    params: ["asset1", "asset2", "addresses", "limit"],
    required: ["asset1", "asset2"],
    cache: "block",
    fn: (p, ctx) => getMarketTrades(ctx, p),
  },
  get_market_orders: {
    params: ["asset1", "asset2", "addresses", "min_fee_provided", "max_fee_required"],
    required: ["asset1", "asset2"],
    cache: "block",
    fn: (p, ctx) => getMarketOrders(ctx, p),
  },
  get_order_book_simple: {
    params: ["asset1", "asset2", "min_pct_fee_provided", "max_pct_fee_required"],
    required: ["asset1", "asset2"],
    cache: "block",
    fn: (p, ctx) => getOrderBookSimple(ctx, p),
  },
  get_order_book_buysell: {
    params: ["buy_asset", "sell_asset", "pct_fee_provided", "pct_fee_required"],
    required: ["buy_asset", "sell_asset"],
    cache: "block",
    fn: (p, ctx) => getOrderBookBuysell(ctx, p),
  },
};
