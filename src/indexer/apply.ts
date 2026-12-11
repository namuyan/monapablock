import type { CoreBlock, CoreEvent } from "../core-client/client.ts";
import { assetsToAssetPair } from "../shared/assets.ts";
import {
  BTC,
  DEFAULT_QUOTE_ASSETS,
  ORDER_BTC_DUST_LIMIT_CUTOFF,
  XCP,
} from "../shared/constants.ts";
import { txStatsCategory, V9_EVENT_SET } from "../shared/events.ts";
import { type Json, stringifyJson } from "../shared/json.ts";
import { parseMonacardObject } from "../shared/monacard.ts";
import { CB_PREC, cbNormalize, D } from "../shared/pydecimal.ts";
import { isFungible } from "../shared/tracked.ts";
import type { Db } from "./db.ts";

/** v9 "issuances" messages (counterblock parse_issuance). */
export const ISSUANCE_EVENTS = new Set(["ASSET_ISSUANCE", "ASSET_TRANSFER", "RESET_ISSUANCE"]);

/** Events that go to asset_history (counterblock tracks issuances, transfers and destructions). */
const ASSET_HISTORY_EVENTS = new Set([
  "ASSET_ISSUANCE",
  "ASSET_TRANSFER",
  "RESET_ISSUANCE",
  "ASSET_DESTRUCTION",
]);

export function toBigInt(v: Json | undefined, field: string): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  throw new TypeError(`${field} is not an integer: ${String(v)}`);
}

function optBigInt(v: Json | undefined): bigint | null {
  try {
    return toBigInt(v, "");
  } catch {
    return null;
  }
}

function str(v: Json | undefined): string | null {
  return v === null || v === undefined ? null : String(v);
}

function truthy(v: Json | undefined): boolean {
  return v === true || v === 1 || v === 1n || v === "1" || v === "true";
}

/** Rows kept in recent_messages (get_last_n_messages reads at most 1,000). */
export const RECENT_MESSAGES_KEEP = 2000;

/** Rows written by applyBlock (for logs and tests). */
export interface ApplyStats {
  events: number;
  balanceChanges: number;
  assetHistory: number;
  txStats: number;
  trades: number;
}

/**
 * Prepared statements are cached per connection; applyBlock is the only writer
 * of the indexed tables and runs inside one transaction per block.
 */
type Statements = ReturnType<typeof prepareStatements>;
const stmtCache = new WeakMap<Db, Statements>();

function statements(db: Db): Statements {
  let s = stmtCache.get(db);
  if (s === undefined) {
    s = prepareStatements(db);
    stmtCache.set(db, s);
  }
  return s;
}

function prepareStatements(db: Db) {
  return {
    insertBlock: db.prepare(
      `INSERT INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count, first_event_index, last_event_index)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertAsset: db.prepare(
      "INSERT OR IGNORE INTO assets (asset, asset_longname, divisible, block_index) VALUES (?, ?, ?, ?)",
    ),
    insertHistory: db.prepare(
      `INSERT INTO asset_history (event_index, block_index, block_time, event, asset, tx_hash, params)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
    lastBalance: db
      .prepare(
        `SELECT block_index, quantity, new_balance, quantity_normalized, new_balance_normalized
         FROM balance_changes WHERE address = ? AND asset = ? ORDER BY block_index DESC LIMIT 1`,
      )
      .safeIntegers(true),
    hasIssuance: db.prepare(
      `SELECT 1 FROM asset_history WHERE asset = ? AND event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE') LIMIT 1`,
    ),
    insertDescription: db.prepare(
      "INSERT INTO asset_descriptions (event_index, asset, description, block_index) VALUES (?, ?, ?, ?)",
    ),
    hasCard: db.prepare("SELECT 1 FROM monacards WHERE asset = ? LIMIT 1"),
    insertCard: db.prepare(
      "INSERT INTO monacards (event_index, asset, card, cid, block_index) VALUES (?, ?, ?, ?, ?)",
    ),
    insertOwner: db.prepare(
      "INSERT INTO asset_owners (event_index, asset, owner, block_index) VALUES (?, ?, ?, ?)",
    ),
    getAsset: db.prepare("SELECT divisible FROM assets WHERE asset = ?"),
    getMatch: db
      .prepare(
        `SELECT id, tx0_index, tx1_index, tx0_address, tx1_address,
           forward_asset, forward_quantity, backward_asset, backward_quantity
         FROM order_matches WHERE id = ?`,
      )
      .safeIntegers(true),
    insertTrade: db.prepare(
      `INSERT INTO trades (message_index, block_index, block_time, order_match_id,
         order_match_tx0_index, order_match_tx1_index, order_match_tx0_address, order_match_tx1_address,
         base_asset, quote_asset, base_quantity, quote_quantity,
         base_quantity_normalized, quote_quantity_normalized, unit_price, unit_price_inverse)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertBalance: db.prepare(
      `INSERT INTO balance_changes (address, asset, block_index, block_time, quantity, new_balance,
         quantity_normalized, new_balance_normalized)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    updateBalance: db.prepare(
      `UPDATE balance_changes SET quantity = ?, new_balance = ?, quantity_normalized = ?,
         new_balance_normalized = ?
       WHERE address = ? AND asset = ? AND block_index = ?`,
    ),
    insertRecent: db.prepare(
      "INSERT OR REPLACE INTO recent_messages (event_index, block_index, event, tx_hash, params) VALUES (?, ?, ?, ?, ?)",
    ),
    trimRecent: db.prepare(
      `DELETE FROM recent_messages WHERE event_index < (
         SELECT event_index FROM recent_messages ORDER BY event_index DESC LIMIT 1 OFFSET ?)`,
    ),
    insertMatch: db.prepare(
      `INSERT OR REPLACE INTO order_matches (id, event_index, block_index, match_block,
         tx0_index, tx1_index, tx0_address, tx1_address,
         forward_asset, forward_quantity, backward_asset, backward_quantity, completed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertCompletion: db.prepare(
      "INSERT OR IGNORE INTO order_match_completions (id, block_index) VALUES (?, ?)",
    ),
    upsertTxStats: db.prepare(
      `INSERT INTO tx_stats (block_index, block_time, category, count) VALUES (?, ?, ?, 1)
       ON CONFLICT(block_index, category) DO UPDATE SET count = count + 1`,
    ),
  };
}

/** Seed MONA and XMP so their quantities can always be normalized. */
export function seedNativeAssets(db: Db): void {
  const s = statements(db);
  s.insertAsset.run(BTC, null, 1, 0);
  s.insertAsset.run(XCP, null, 1, 0);
}

/** Write one block and its events. Must be called inside a transaction. */
export function applyBlock(db: Db, block: CoreBlock, events: CoreEvent[]): ApplyStats {
  const s = statements(db);
  const stats: ApplyStats = {
    events: events.length,
    balanceChanges: 0,
    assetHistory: 0,
    txStats: 0,
    trades: 0,
  };
  const { block_index: height, block_time: time } = block;

  s.insertBlock.run(
    height,
    block.block_hash,
    block.previous_block_hash,
    time,
    events.length,
    events[0]?.event_index ?? null,
    events.at(-1)?.event_index ?? null,
  );

  for (const e of events) {
    const p = e.params;

    if (e.event === "CREDIT" || e.event === "DEBIT") {
      const address = str(p.address);
      const asset = str(p.asset);
      // utxo balances (attach) are frozen in Monaparty; credits to a utxo have no address
      if (address !== null && asset !== null) {
        const q = toBigInt(p.quantity, "quantity");
        applyBalanceChange(s, address, asset, height, time, e.event === "CREDIT" ? q : -q);
        stats.balanceChanges++;
      }
    }

    if (e.event === "ASSET_ISSUANCE" && str(p.status) === "valid") {
      const asset = str(p.asset);
      if (asset !== null)
        // counterblock tracked_assets: a non-fungible asset's longname is its asset group
        s.insertAsset.run(
          asset,
          isFungible(p) ? str(p.asset_longname) : null,
          truthy(p.divisible) ? 1 : 0,
          height,
        );
    }

    if (
      ASSET_HISTORY_EVENTS.has(e.event) &&
      (p.status === undefined || str(p.status) === "valid")
    ) {
      const asset = str(p.asset);
      if (asset !== null) {
        if (ISSUANCE_EVENTS.has(e.event)) {
          if (bookDescription(s, e, asset, height)) bookMonacard(s, e, asset, height);
          bookOwner(s, e, asset, height);
        }
        s.insertHistory.run(
          e.event_index,
          height,
          time,
          e.event,
          asset,
          e.tx_hash,
          stringifyJson(p),
        );
        stats.assetHistory++;
      }
    }

    if (e.event === "ORDER_MATCH" || e.event === "ORDER_MATCH_UPDATE") {
      bookOrderMatch(s, e, height);
      if (bookTrade(s, e, height, time)) stats.trades++;
    }
    if (V9_EVENT_SET.has(e.event)) bookRecentMessage(s, e, height);

    const category = txStatsCategory(e.event);
    if (category !== null) {
      s.upsertTxStats.run(height, time, category);
      stats.txStats++;
    }
    // v9 logged every INSERT as a message; Monaparty's assetgroups row (one per non-fungible
    // issuance, invalid ones too) is a raw insert without an event in v11
    if (e.event === "ASSET_ISSUANCE" && !isFungible(p)) {
      s.upsertTxStats.run(height, time, "assetgroups");
      stats.txStats++;
    }
  }
  if (events.some((e) => V9_EVENT_SET.has(e.event))) s.trimRecent.run(RECENT_MESSAGES_KEEP - 1);
  return stats;
}

/** Keep a v9-message event for get_last_n_messages (trimmed after the block). */
function bookRecentMessage(s: Statements, e: CoreEvent, height: number): void {
  s.insertRecent.run(e.event_index, height, e.event, e.tx_hash, stringifyJson(e.params));
}

/**
 * Every order match for the market list (get_markets_list, get_market_details), which v9
 * read from counterpartyd's order_matches: the match, and its completion when it is
 * completed later (a MONA match paid by MONAPAY).
 */
export function bookOrderMatch(s: Statements, e: CoreEvent, height: number): void {
  const p = e.params;
  if (e.event === "ORDER_MATCH") {
    const m = matchOf(p);
    // core always sends these; a malformed event is skipped rather than stopping the indexer
    if (m === null) return;
    s.insertMatch.run(
      m.id,
      e.event_index,
      height,
      Number(p.tx1_block_index ?? height),
      m.tx0_index,
      m.tx1_index,
      m.tx0_address,
      m.tx1_address,
      m.forward_asset,
      m.forward_quantity,
      m.backward_asset,
      m.backward_quantity,
      str(p.status) === "completed" ? 1 : 0,
    );
  } else if (str(p.status) === "completed") {
    const id = str(p.order_match_id) ?? str(p.id);
    if (id !== null) s.insertCompletion.run(id, height);
  }
}

/** What a trade needs of an order match (an ORDER_MATCH event or an order_matches row). */
interface Match {
  id: string;
  tx0_index: bigint;
  tx1_index: bigint;
  tx0_address: string | null;
  tx1_address: string | null;
  forward_asset: string;
  forward_quantity: bigint;
  backward_asset: string;
  backward_quantity: bigint;
}

function matchOf(p: Record<string, Json>): Match | null {
  const tx0 = optBigInt(p.tx0_index);
  const tx1 = optBigInt(p.tx1_index);
  const fq = optBigInt(p.forward_quantity);
  const bq = optBigInt(p.backward_quantity);
  if (tx0 === null || tx1 === null || fq === null || bq === null) return null;
  return {
    id: matchId(p),
    tx0_index: tx0,
    tx1_index: tx1,
    tx0_address: str(p.tx0_address),
    tx1_address: str(p.tx1_address),
    forward_asset: String(p.forward_asset),
    forward_quantity: fq,
    backward_asset: String(p.backward_asset),
    backward_quantity: bq,
  };
}

/** The prepared statements of `db` (tests book order matches with them). */
export function indexStatements(db: Db): Statements {
  return statements(db);
}

/**
 * counterblock parse_issuance: the owner is set by the creating issuance and by a transfer
 * (unless the same issuance locks a fungible asset, which takes the "locked" branch).
 */
function bookOwner(s: Statements, e: CoreEvent, asset: string, height: number): void {
  const p = e.params;
  const issuer = str(p.issuer);
  if (issuer === null) return;
  const created = s.hasIssuance.get(asset) === undefined;
  const transferred = truthy(p.transfer) && !(truthy(p.locked) && isFungible(p));
  if (created || transferred) s.insertOwner.run(e.event_index, asset, issuer, height);
}

/**
 * counterblock parse_issuance calls modify_extended_asset_info for the creating issuance and
 * for a description change (quantity 0, neither a fungible lock nor a transfer). Returns
 * whether this issuance set the description in counterblock's sense.
 */
function bookDescription(s: Statements, e: CoreEvent, asset: string, height: number): boolean {
  const p = e.params;
  const created = s.hasIssuance.get(asset) === undefined;
  const lock = truthy(p.locked) && isFungible(p);
  const zero = String(p.quantity ?? 0) === "0";
  if (created || (!lock && !truthy(p.transfer) && zero)) {
    const d = p.description;
    s.insertDescription.run(
      e.event_index,
      asset,
      d === undefined || d === null ? null : String(d),
      height,
    );
    return true;
  }
  return false;
}

/**
 * Monacard (migrations 0007, 0010): every description change in counterblock's sense
 * (bookDescription) of an asset whose description is, or has been, a card adds a row (the
 * card, or NULL when the description is no longer one). Issuing more, locking and transferring
 * do not change it, even when their description is "" (core then reports "" as the asset's
 * description; counterblock and the Monacard sites keep the card).
 */
function bookMonacard(s: Statements, e: CoreEvent, asset: string, height: number): void {
  const card = parseMonacardObject(e.params.description);
  if (card === null && s.hasCard.get(asset) === undefined) return;
  s.insertCard.run(
    e.event_index,
    asset,
    card === null ? null : JSON.stringify(card),
    card === null ? null : String(card.cid),
    height,
  );
}

interface LastBalance {
  block_index: bigint;
  quantity: bigint;
  new_balance: bigint;
  quantity_normalized: number | null;
  new_balance_normalized: number | null;
}

/**
 * counterblock parse_balance_change: one row per (address, asset, block). For divisible
 * assets the normalized columns are floats summed message by message, each message
 * normalized with 8 significant digits (so they drift from new_balance like v9's do).
 */
function applyBalanceChange(
  s: Statements,
  address: string,
  asset: string,
  height: number,
  time: number,
  delta: bigint,
): void {
  const last = s.lastBalance.get(address, asset) as LastBalance | undefined;
  const div = divisible(s, asset);
  const qn = div === true ? Number(cbNormalize(delta, true)) : null;
  // a divisible asset's rows always carry the normalized columns
  const lastNorm = (l: LastBalance): number => l.new_balance_normalized ?? 0;
  if (last !== undefined && Number(last.block_index) === height) {
    s.updateBalance.run(
      last.quantity + delta,
      last.new_balance + delta,
      qn === null ? null : (last.quantity_normalized ?? 0) + qn,
      qn === null ? null : lastNorm(last) + qn,
      address,
      asset,
      height,
    );
  } else {
    const prev = last?.new_balance ?? 0n;
    s.insertBalance.run(
      address,
      asset,
      height,
      time,
      delta,
      prev + delta,
      qn,
      qn === null ? null : (last === undefined ? 0 : lastNorm(last)) + qn,
    );
  }
}

function matchId(p: Record<string, Json>): string {
  return `${str(p.tx0_hash)}_${str(p.tx1_hash)}`;
}

/**
 * counterblock modules/dex parse_trade_book: a trade is an order match without MONA
 * (completed when inserted) or a MONA match updated to completed (its MONAPAY), read back
 * from order_matches. Returns true if a trade was written.
 */
function bookTrade(s: Statements, e: CoreEvent, height: number, time: number): boolean {
  const p = e.params;
  let match: Match | null;
  if (e.event === "ORDER_MATCH") {
    if (p.forward_asset === BTC || p.backward_asset === BTC) return false; // at its MONAPAY
    if (str(p.status) !== "completed") return false;
    match = matchOf(p);
  } else {
    if (str(p.status) !== "completed") return false;
    const id = str(p.order_match_id) ?? str(p.id);
    // undefined: matched before the start block
    match = id === null ? null : ((s.getMatch.get(id) as Match | undefined) ?? null);
  }
  if (match === null) return false;

  const forwardAsset = match.forward_asset;
  const backwardAsset = match.backward_asset;
  const forwardQuantity = match.forward_quantity;
  const backwardQuantity = match.backward_quantity;
  if (
    (forwardAsset === BTC && forwardQuantity <= ORDER_BTC_DUST_LIMIT_CUTOFF) ||
    (backwardAsset === BTC && backwardQuantity <= ORDER_BTC_DUST_LIMIT_CUTOFF)
  ) {
    return false;
  }
  const forwardDivisible = divisible(s, forwardAsset);
  const backwardDivisible = divisible(s, backwardAsset);
  if (forwardDivisible === null || backwardDivisible === null) return false;

  const { base, quote } = assetsToAssetPair(forwardAsset, backwardAsset, DEFAULT_QUOTE_ASSETS);
  const forwardIsBase = forwardAsset === base;
  const forwardNorm = cbNormalize(forwardQuantity, forwardDivisible);
  const backwardNorm = cbNormalize(backwardQuantity, backwardDivisible);
  const baseNorm = forwardIsBase ? forwardNorm : backwardNorm;
  const quoteNorm = forwardIsBase ? backwardNorm : forwardNorm;
  if (D(baseNorm).isZero() || D(quoteNorm).isZero()) return false;

  s.insertTrade.run(
    e.event_index,
    height,
    time,
    match.id,
    match.tx0_index,
    match.tx1_index,
    match.tx0_address,
    match.tx1_address,
    base,
    quote,
    forwardIsBase ? forwardQuantity : backwardQuantity,
    forwardIsBase ? backwardQuantity : forwardQuantity,
    baseNorm,
    quoteNorm,
    unitPrice(quoteNorm, baseNorm),
    unitPrice(baseNorm, quoteNorm),
  );
  return true;
}

function divisible(s: Statements, asset: string): boolean | null {
  const row = s.getAsset.get(asset) as { divisible: number } | undefined;
  return row === undefined ? null : row.divisible === 1;
}

/** float((D(a) / D(b)).quantize(8 places, ROUND_HALF_EVEN)) as counterblock prices trades. */
export function unitPrice(a: number | bigint, b: number | bigint): number {
  return D(a).div(D(b), CB_PREC).quantize(-8, "HALF_EVEN").toNumber();
}
