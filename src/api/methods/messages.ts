import { BTC } from "../../shared/constants.ts";
import { EVENT_TO_MESSAGE, V9_CATEGORIES, V9_EVENTS } from "../../shared/events.ts";
import { type Json, parseJson } from "../../shared/json.ts";
import { cbNormalize } from "../../shared/pydecimal.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { backfillPending, db, num } from "./dex.ts";
import { asInt, asString, pathSafe } from "./params.ts";

/**
 * counterblock's message feed (get_last_n_messages, get_messagefeed_messages_by_index) and
 * get_raw_transactions, built from counterparty-core v11 events.
 *
 * v9 messages carried the row as `bindings`; v11 events carry the record with more fields
 * (and a few renames). Each v9 (category, command) keeps only the keys v9 used, collected
 * from the public v9 node (2026-12-08). message_index is v11's event_index.
 */

export { V9_EVENTS };

type Row = Record<string, Json>;

interface CoreEventRow {
  event_index: number;
  event: string;
  params: Row;
  block_index: number;
  tx_hash?: Json;
}

const ORDER_KEYS = [
  "block_index",
  "expiration",
  "expire_index",
  "fee_provided",
  "fee_provided_remaining",
  "fee_required",
  "fee_required_remaining",
  "get_asset",
  "get_quantity",
  "get_remaining",
  "give_asset",
  "give_quantity",
  "give_remaining",
  "source",
  "status",
  "tx_hash",
  "tx_index",
];
const ORDER_MATCH_KEYS = [
  "backward_asset",
  "backward_quantity",
  "block_index",
  "fee_paid",
  "forward_asset",
  "forward_quantity",
  "id",
  "match_expire_index",
  "status",
  "tx0_address",
  "tx0_block_index",
  "tx0_expiration",
  "tx0_hash",
  "tx0_index",
  "tx1_address",
  "tx1_block_index",
  "tx1_expiration",
  "tx1_hash",
  "tx1_index",
];
const ISSUANCE_KEYS = [
  "asset",
  "asset_longname",
  "block_index",
  "call_date",
  "call_price",
  "callable",
  "description",
  "divisible",
  "fee_paid",
  "fungible",
  "issuer",
  "listed",
  "locked",
  "quantity",
  "reassignable",
  "source",
  "status",
  "transfer",
  "tx_hash",
  "tx_index",
  "vendable",
];
const DISPENSER_KEYS = [
  "asset",
  "block_index",
  "escrow_quantity",
  "give_quantity",
  "give_remaining",
  "satoshirate",
  "source",
  "status",
  "tx_hash",
  "tx_index",
];
const SEND_KEYS = [
  "asset",
  "block_index",
  "destination",
  "memo",
  "msg_index",
  "quantity",
  "source",
  "status",
  "tx_hash",
  "tx_index",
];
const BALANCE_KEYS = ["action", "address", "asset", "block_index", "event", "quantity"];
const DISPENSE_KEYS = [
  "actually_given",
  "asset",
  "block_index",
  "destination",
  "dispenser_tx_hash",
  "must_give",
  "remaining",
  "satoshirate",
  "source",
  "tx_hash",
  "tx_index",
];

/** v9 message bindings by "category:command" (keys seen on the v9 node, union of variants). */
const MESSAGE_KEYS: Record<string, string[]> = {
  "broadcasts:insert": [
    "block_index",
    "fee_fraction_int",
    "locked",
    "source",
    "status",
    "text",
    "timestamp",
    "tx_hash",
    "tx_index",
    "value",
  ],
  "btcpays:insert": [
    "block_index",
    "btc_amount",
    "destination",
    "order_match_id",
    "source",
    "status",
    "tx_hash",
    "tx_index",
  ],
  "burns:insert": ["block_index", "burned", "earned", "source", "status", "tx_hash", "tx_index"],
  "cancels:insert": ["block_index", "offer_hash", "source", "status", "tx_hash", "tx_index"],
  "credits:insert": BALANCE_KEYS,
  "debits:insert": BALANCE_KEYS,
  "destructions:insert": [
    "asset",
    "block_index",
    "quantity",
    "source",
    "status",
    "tag",
    "tx_hash",
    "tx_index",
  ],
  "dispensers:insert": DISPENSER_KEYS,
  "dispensers:update": [...DISPENSER_KEYS, "prev_status"].sort(),
  "dispenses:insert": DISPENSE_KEYS,
  "dividends:insert": [
    "asset",
    "block_index",
    "dividend_asset",
    "fee_paid",
    "quantity_per_unit",
    "source",
    "status",
    "tx_hash",
    "tx_index",
  ],
  "issuances:insert": ISSUANCE_KEYS,
  "order_expirations:insert": ["block_index", "order_hash", "order_index", "source"],
  "order_match_expirations:insert": ["block_index", "order_match_id", "tx0_address", "tx1_address"],
  "order_matches:insert": ORDER_MATCH_KEYS,
  "order_matches:update": ["order_match_id", "status"],
  "orders:insert": ORDER_KEYS,
  "orders:update": [
    "fee_provided_remaining",
    "fee_required_remaining",
    "get_remaining",
    "give_remaining",
    "status",
    "tx_hash",
  ],
  "sends:insert": SEND_KEYS,
  "sweeps:insert": [
    "block_index",
    "destination",
    "fee_paid",
    "flags",
    "memo",
    "source",
    "status",
    "tx_hash",
    "tx_index",
  ],
};

/** v9 table columns (get_raw_transactions returns v1 rows) where they differ from the messages. */
const ROW_KEYS: Record<string, string[]> = {
  issuances: [...ISSUANCE_KEYS, "msg_index"].sort(),
  sends: [...SEND_KEYS, "memo_hex"].sort(),
};

/** v9 key -> v11 key. */
const RENAMES: Record<string, Record<string, string>> = {
  credits: { action: "calling_function" },
  debits: { action: "calling_function" },
};

/** ORDER_BTC_DUST_LIMIT_CUTOFF (counterblock config: MULTISIG_DUST_SIZE). */
const BTC_DUST_LIMIT = 5430 * 2;

interface V9Message {
  category: string;
  command: string;
  body: Row;
  event_index: number;
  block_index: number;
}

/** Lookups an event alone does not carry (v9 kept them in the row). */
class Enricher {
  readonly orderIndex = new Map<string, number | null>();
  readonly dispensers = new Map<string, Row | null>();
  private readonly ctx: ApiContext;
  constructor(ctx: ApiContext) {
    this.ctx = ctx;
  }

  async load(msgs: V9Message[]): Promise<void> {
    const orders = new Set<string>();
    const dispensers = new Set<string>();
    for (const m of msgs) {
      if (m.category === "order_expirations" && m.body.order_index === null) {
        const h = String(m.body.order_hash);
        if (!this.orderIndex.has(h)) orders.add(h);
      }
      if (m.category === "dispenses") {
        const h = String(m.body.dispenser_tx_hash);
        if (!this.dispensers.has(h)) dispensers.add(h);
      }
    }
    await Promise.all([
      ...[...orders].map(async (h) => {
        const path = `/v2/orders/${pathSafe(h, "order hash")}`;
        const o = await this.ctx.cache.get(path, () => this.ctx.core.get<Row>(path));
        this.orderIndex.set(h, o?.tx_index === undefined ? null : num(o.tx_index));
      }),
      ...[...dispensers].map(async (h) => {
        const path = `/v2/dispensers/${pathSafe(h, "dispenser hash")}`;
        const d = await this.ctx.cache.get(path, () => this.ctx.core.get<Row>(path));
        this.dispensers.set(h, d ?? null);
      }),
    ]);
    for (const m of msgs) {
      if (m.category === "order_expirations" && m.body.order_index === null) {
        m.body.order_index = this.orderIndex.get(String(m.body.order_hash)) ?? null;
      }
      if (m.category === "dispenses") {
        const d = this.dispensers.get(String(m.body.dispenser_tx_hash)) ?? null;
        const give = d === null ? 0n : BigInt(String(d.give_quantity ?? 0));
        const given = BigInt(String(m.body.actually_given ?? 0));
        m.body.satoshirate = d?.satoshirate ?? null;
        m.body.must_give = give > 0n ? intOut(given / give) : null;
      }
    }
  }
}

function intOut(v: bigint): number | bigint {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(v)
    : v;
}

function hexToUtf8(hex: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(hex, "hex"));
  } catch {
    return null;
  }
}

/**
 * The v9 message (or, with `row`, the v9 table row) for a v11 event; null for events v9
 * never had. Values that need a lookup (order_index, must_give, satoshirate) are null until
 * Enricher.load.
 */
export function toV9(e: CoreEventRow, row = false): V9Message | null {
  const kind = EVENT_TO_MESSAGE[e.event];
  if (kind === undefined || !V9_CATEGORIES.has(kind.category)) return null;
  const { category, command } = kind;
  const p = e.params ?? {};
  let body: Row = {};
  if (category === "dispenses") {
    // v11 swaps source/destination (v9: source is the buyer) and records the quantity given
    body = {
      actually_given: p.dispense_quantity ?? null,
      asset: p.asset ?? null,
      block_index: p.block_index ?? e.block_index,
      destination: p.source ?? null,
      dispenser_tx_hash: p.dispenser_tx_hash ?? null,
      must_give: null,
      // v9 stored the dispenser's remaining lots before the dispense; v11 does not
      remaining: null,
      satoshirate: null,
      source: p.destination ?? null,
      tx_hash: p.tx_hash ?? null,
      tx_index: p.tx_index ?? null,
    };
  } else {
    const keys =
      (row ? ROW_KEYS[category] : undefined) ?? MESSAGE_KEYS[`${category}:${command}`] ?? null;
    if (keys === null) {
      body = { ...p };
    } else {
      const renames = RENAMES[category] ?? {};
      for (const k of keys) {
        const src = renames[k] ?? k;
        if (src in p) body[k] = p[src] as Json;
        else if (row || k === "order_index") body[k] = null;
      }
    }
    // a v9 send1 had no msg_index in its message (enhanced sends and MPMA had)
    if (!row && e.event === "SEND") delete body.msg_index;
    if (row && category === "sends") {
      const memo = typeof p.memo === "string" && p.memo !== "" ? p.memo : null;
      body.memo_hex = memo;
      body.memo = memo === null ? null : hexToUtf8(memo);
    }
    if (row) {
      // v1 rows come from SQLite: booleans are 0/1
      for (const [k, v] of Object.entries(body)) if (typeof v === "boolean") body[k] = v ? 1 : 0;
    }
  }
  return { category, command, body, event_index: e.event_index, block_index: e.block_index };
}

// ---------------------------------------------------------------- decoration

interface BalanceRow {
  quantity: bigint;
  new_balance: bigint;
  quantity_normalized: number | null;
  new_balance_normalized: number | null;
}

class Decorator {
  private readonly blockTimes = new Map<number, number | null>();
  private readonly assets = new Map<
    string,
    { asset_longname: string | null; divisible: number } | null
  >();
  private readonly balances = new Map<string, BalanceRow | null>();
  private readonly ctx: ApiContext;
  constructor(ctx: ApiContext) {
    this.ctx = ctx;
  }

  blockTime(height: number): number | null {
    let t = this.blockTimes.get(height);
    if (t === undefined) {
      const r = db(this.ctx)
        .prepare("SELECT block_time FROM blocks WHERE block_index = ?")
        .get(height) as { block_time: number } | undefined;
      t = r === undefined ? null : r.block_time * 1000;
      this.blockTimes.set(height, t);
    }
    return t;
  }

  private asset(name: string) {
    let a = this.assets.get(name);
    if (a === undefined) {
      a =
        (db(this.ctx)
          .prepare("SELECT asset_longname, divisible FROM assets WHERE asset = ?")
          .get(name) as { asset_longname: string | null; divisible: number } | undefined) ?? null;
      this.assets.set(name, a);
    }
    return a;
  }

  /** counterblock's last balance change (by block_time) for the address and asset. */
  private balance(address: string, asset: string): BalanceRow | null {
    const key = `${address}\u0000${asset}`;
    let b = this.balances.get(key);
    if (b === undefined) {
      b =
        (db(this.ctx)
          .prepare(
            `SELECT quantity, new_balance, quantity_normalized, new_balance_normalized
             FROM balance_changes WHERE address = ? AND asset = ?
             ORDER BY block_time DESC, block_index DESC LIMIT 1`,
          )
          .safeIntegers(true)
          .get(address, asset) as BalanceRow | undefined) ?? null;
      this.balances.set(key, b);
    }
    return b;
  }

  /** messages.decorate_message */
  decorate(m: Row, forTxnHistory: boolean): Row {
    const category = String(m._category);
    if (forTxnHistory) {
      m._command = "insert";
      const height = "block_index" in m ? m.block_index : m.tx1_block_index;
      m._block_time = height === null || height === undefined ? null : this.blockTime(num(height));
      m._tx_index = "tx_index" in m ? (m.tx_index ?? null) : (m.tx1_index ?? null);
      if (
        [
          "bet_expirations",
          "order_expirations",
          "bet_match_expirations",
          "order_match_expirations",
        ].includes(category)
      ) {
        m._tx_index = 0;
      }
    }
    for (const attr of [
      "asset",
      "get_asset",
      "give_asset",
      "forward_asset",
      "backward_asset",
      "dividend_asset",
    ]) {
      if (!(attr in m)) continue;
      const info = typeof m[attr] === "string" ? this.asset(m[attr] as string) : null;
      m[`_${attr}_longname`] = info === null ? null : info.asset_longname;
      m[`_${attr}_divisible`] = info === null ? null : info.divisible === 1;
    }
    if (category === "credits" || category === "debits") {
      const b =
        typeof m.address === "string" && typeof m.asset === "string"
          ? this.balance(m.address, m.asset)
          : null;
      const divisible = typeof m.asset === "string" && this.asset(m.asset)?.divisible === 1;
      if (b === null) {
        m._quantity_normalized = null;
        m._balance = null;
        m._balance_normalized = null;
      } else if (divisible) {
        const q = b.quantity_normalized ?? Number(cbNormalize(b.quantity, true));
        m._quantity_normalized = Math.abs(q);
        m._balance = intOut(b.new_balance);
        m._balance_normalized =
          b.new_balance_normalized ?? Number(cbNormalize(b.new_balance, true));
      } else {
        m._quantity_normalized = intOut(b.quantity < 0n ? -b.quantity : b.quantity);
        m._balance = intOut(b.new_balance);
        m._balance_normalized = intOut(b.new_balance);
      }
    }
    if (category === "orders" || category === "order_matches") {
      const below = (asset: Json | undefined, q: Json | undefined) =>
        asset === BTC &&
        q !== undefined &&
        q !== null &&
        BigInt(String(q)) <= BigInt(BTC_DUST_LIMIT);
      m._btc_below_dust_limit =
        ("forward_asset" in m && below(m.forward_asset, m.forward_quantity)) ||
        ("backward_asset" in m && below(m.backward_asset, m.backward_quantity));
    }
    if (category === "issuances") {
      const q = BigInt(String(m.quantity ?? 0));
      m._quantity_normalized = cbNormalize(q, m.divisible === true || m.divisible === 1);
    }
    return m;
  }

  /** messages.decorate_message_for_feed */
  forFeed(v: V9Message): Row {
    const m: Row = { ...v.body };
    m._message_index = v.event_index;
    m._command = v.command;
    m._block_index = v.block_index;
    m._block_time = this.blockTime(v.block_index);
    m._category = v.category;
    m._status = "status" in v.body ? (v.body.status as Json) : "valid";
    return this.decorate(m, false);
  }
}

async function feed(ctx: ApiContext, events: CoreEventRow[]): Promise<Row[]> {
  const msgs = events
    .sort((a, b) => a.event_index - b.event_index)
    .map((e) => toV9(e))
    .filter((m): m is V9Message => m !== null);
  await new Enricher(ctx).load(msgs);
  const d = new Decorator(ctx);
  return msgs.map((m) => d.forFeed(m));
}

// ---------------------------------------------------------------- message feed

async function getLastNMessages(ctx: ApiContext, p: Record<string, Json>) {
  const count = asInt(p.count, "count", 100);
  if (count > 1000) throw new RpcError("The count is too damn high");
  if (count <= 0) return [];
  return feed(ctx, await recentEvents(ctx, count));
}

/**
 * The newest `count` v9-message events: from recent_messages (schema 11), or from core when
 * the table is short (a chain with fewer messages, or right after a deep rollback). Asking
 * core for many event names newest-first was the slowest request of the load test.
 */
async function recentEvents(ctx: ApiContext, count: number): Promise<CoreEventRow[]> {
  const rows = db(ctx)
    .prepare(
      "SELECT event_index, block_index, event, tx_hash, params FROM recent_messages ORDER BY event_index DESC LIMIT ?",
    )
    .all(count) as {
    event_index: number;
    block_index: number;
    event: string;
    tx_hash: string | null;
    params: string;
  }[];
  if (rows.length >= count && !backfillPending(ctx)) {
    return rows.map((r) => ({
      event_index: r.event_index,
      block_index: r.block_index,
      event: r.event,
      tx_hash: r.tx_hash,
      params: parseJson(r.params) as Row,
    }));
  }
  return (
    (await ctx.core.get<CoreEventRow[]>("/v2/events", {
      event_name: V9_EVENTS.join(","),
      limit: count,
    })) ?? []
  );
}

async function getMessagesByIndex(ctx: ApiContext, p: Record<string, Json>) {
  const list = p.message_indexes;
  if (!Array.isArray(list)) throw new RpcError("message_indexes must be a list of integers");
  const indexes = [...new Set(list.map((v) => (typeof v === "bigint" ? Number(v) : v)))];
  if (indexes.some((v) => typeof v !== "number" || !Number.isInteger(v) || v < 0)) {
    throw new RpcError("message_indexes must be a list of integers");
  }
  if (indexes.length > 1000) throw new RpcError("too many message_indexes (at most 1000)");
  const rows = await Promise.all(
    (indexes as number[]).map((i) => ctx.core.get<CoreEventRow>(`/v2/events/${i}`)),
  );
  return feed(
    ctx,
    rows.filter((r): r is CoreEventRow => r !== null && typeof r === "object"),
  );
}

// ---------------------------------------------------------------- raw transactions

/** get_address_history's categories, in its (dict) order. */
const RAW_CATEGORIES = [
  "debits",
  "credits",
  "burns",
  "sends",
  "sweeps",
  "dispensers",
  "orders",
  "order_matches",
  "btcpays",
  "issuances",
  "broadcasts",
  "bets",
  "bet_matches",
  "dividends",
  "cancels",
  "bet_expirations",
  "order_expirations",
  "bet_match_expirations",
  "order_match_expirations",
];

/**
 * Events of the address (newest first) from `endCursor` (an event_index, inclusive; null:
 * the newest) down to `startBlock`. More than `max` events is an error: an address with a
 * very long history took over 60 seconds in v9 and v11 alike (load test 26-3).
 */
async function addressEvents(
  ctx: ApiContext,
  address: string,
  startBlock: number,
  endCursor: number | null,
  max: number,
): Promise<CoreEventRow[]> {
  const out: CoreEventRow[] = [];
  let cursor: string | number | undefined = endCursor ?? undefined;
  for (;;) {
    const body = await ctx.core.getRaw("/v2/addresses/events", {
      addresses: address,
      event_name: V9_EVENTS.filter((e) => e !== "OPEN_ORDER").join(","),
      limit: 1000,
      cursor,
    });
    if (body === null) break;
    const page = (body.result ?? []) as unknown as CoreEventRow[];
    out.push(...page);
    const next = body.next_cursor;
    const oldest = page.at(-1);
    if (
      next === null ||
      next === undefined ||
      page.length === 0 ||
      oldest === undefined ||
      oldest.block_index < startBlock
    ) {
      break;
    }
    if (out.length >= max) throw tooMany(address, `${max} events`, true);
    const n = typeof next === "bigint" ? next.toString() : (next as string | number);
    if (n === cursor) break;
    cursor = n;
  }
  return out;
}

function tooMany(address: string, what: string, narrow: boolean): RpcError {
  return new RpcError(
    `address ${address} has more than ${what}` +
      (narrow ? " in this range; narrow it with start_ts and end_ts" : "") +
      " (monapablock limit MB_RAW_TX_MAX_EVENTS)",
  );
}

/** The newest event_index at or below block `end` (the walk's first cursor), or null. */
function endCursor(ctx: ApiContext, end: number): number | null {
  const d = db(ctx);
  const tip = (d.prepare("SELECT MAX(block_index) AS h FROM blocks").get() as { h: number | null })
    .h;
  if (tip === null || end >= tip) return null;
  const r = d
    .prepare("SELECT MAX(last_event_index) AS e FROM blocks WHERE block_index <= ?")
    .get(end) as { e: number | null };
  return r.e;
}

function blockRange(ctx: ApiContext, p: Record<string, Json>): { start: number; end: number } {
  const now = Math.floor(Date.now() / 1000);
  const tsArg = (v: Json | undefined) =>
    v === undefined || v === null || v === false || v === 0 || v === "" ? null : Number(v);
  const endTs = tsArg(p.end_ts) ?? now;
  const startTs = tsArg(p.start_ts) ?? 0;
  if (!Number.isFinite(endTs) || !Number.isFinite(startTs)) throw new RpcError("invalid timestamp");
  const d = db(ctx);
  const first = ctx.config.startBlock;
  const s = d
    .prepare(
      "SELECT block_index FROM blocks WHERE block_time <= ? ORDER BY block_time DESC, block_index LIMIT 1",
    )
    .get(startTs) as { block_index: number } | undefined;
  const tip = (d.prepare("SELECT MAX(block_index) AS h FROM blocks").get() as { h: number | null })
    .h;
  let end = tip ?? first;
  if (endTs !== now) {
    const e = d
      .prepare(
        "SELECT block_index FROM blocks WHERE block_time >= ? ORDER BY block_time, block_index LIMIT 1",
      )
      .get(endTs) as { block_index: number } | undefined;
    if (e !== undefined) end = e.block_index;
  }
  return { start: s === undefined ? first : s.block_index, end };
}

/** util.cmp with None first, for multikeysort(['-_block_time', '-_tx_index']). */
function cmpDesc(a: Json | undefined, b: Json | undefined): number {
  const x = a ?? null;
  const y = b ?? null;
  if (x === null && y === null) return 0;
  if (x === null) return 1;
  if (y === null) return -1;
  const nx = Number(x);
  const ny = Number(y);
  return nx > ny ? -1 : nx < ny ? 1 : 0;
}

async function getRawTransactions(ctx: ApiContext, p: Record<string, Json>) {
  const address = pathSafe(asString(p.address, "address"), "address");
  const limit = asInt(p.limit, "limit", 1000);
  const { start, end } = blockRange(ctx, p);
  const inRange = (h: Json | undefined) => num(h) >= start && num(h) <= end;

  const max = ctx.config.rawTxMaxEvents;
  const [events, orderRows] = await Promise.all([
    addressEvents(ctx, address, start, endCursor(ctx, end), max),
    ctx.core.getAll<Row>(`/v2/addresses/${address}/orders`, { status: "all" }, max + 1),
  ]);
  if ((orderRows?.length ?? 0) > max) throw tooMany(address, `${max} orders`, false);
  const byCategory = new Map<string, V9Message[]>(RAW_CATEGORIES.map((c) => [c, []]));
  const expiredMatches = new Set<string>();
  for (const e of events.sort((a, b) => a.event_index - b.event_index)) {
    const m = toV9(e, true);
    if (m === null || m.command !== "insert" || !inRange(m.body.block_index)) continue;
    if (m.category === "order_match_expirations") expiredMatches.add(String(m.body.order_match_id));
    byCategory.get(m.category)?.push(m);
  }
  const enricher = new Enricher(ctx);
  // orders: v1 returns the current rows
  for (const o of orderRows ?? []) {
    enricher.orderIndex.set(String(o.tx_hash), num(o.tx_index));
    if (!inRange(o.block_index)) continue;
    const body: Row = {};
    for (const k of ORDER_KEYS) body[k] = o[k] ?? null;
    byCategory.get("orders")?.push({
      category: "orders",
      command: "insert",
      body,
      event_index: num(o.tx_index),
      block_index: num(o.block_index),
    });
  }
  byCategory
    .get("orders")
    ?.sort((a, b) => a.block_index - b.block_index || a.event_index - b.event_index);
  // order matches: the current status (a MONA match completes with a BTCpay or expires)
  const completed = db(ctx).prepare("SELECT 1 FROM trades WHERE order_match_id = ? LIMIT 1");
  for (const m of byCategory.get("order_matches") ?? []) {
    const id = String(m.body.id);
    if (completed.get(id) !== undefined) m.body.status = "completed";
    else if (expiredMatches.has(id)) m.body.status = "expired";
  }
  byCategory
    .get("order_matches")
    ?.sort(
      (a, b) =>
        num(a.body.tx0_block_index) - num(b.body.tx0_block_index) || a.event_index - b.event_index,
    );
  // counterblock asks get_sweeps (not get_dispensers) for "dispensers", by source only
  byCategory.set(
    "dispensers",
    (byCategory.get("sweeps") ?? [])
      .filter((m) => m.body.source === address)
      .map((m) => ({ ...m, category: "dispensers", body: { ...m.body } })),
  );
  for (const c of ["credits", "debits"]) {
    byCategory.set(
      c,
      (byCategory.get(c) ?? []).filter((m) => BigInt(String(m.body.quantity ?? 0)) > 0n),
    );
  }
  const all = RAW_CATEGORIES.flatMap((c) => byCategory.get(c) ?? []);
  await enricher.load(all);
  const d = new Decorator(ctx);
  const txns = all.map((m) => d.decorate({ ...m.body, _category: m.category }, true));
  txns.sort((a, b) => cmpDesc(a._block_time, b._block_time) || cmpDesc(a._tx_index, b._tx_index));
  return txns.slice(0, Math.max(limit, 0));
}

export const messageMethods: Record<string, MethodDef> = {
  get_last_n_messages: {
    params: ["count"],
    // per block: the decorations (_balance ...) are the current state
    cache: "block",
    fn: (p, ctx) => getLastNMessages(ctx, p),
  },
  get_messagefeed_messages_by_index: {
    params: ["message_indexes"],
    required: ["message_indexes"],
    fn: (p, ctx) => getMessagesByIndex(ctx, p),
  },
  get_raw_transactions: {
    params: ["address", "start_ts", "end_ts", "limit"],
    required: ["address"],
    fn: (p, ctx) => getRawTransactions(ctx, p),
  },
};
