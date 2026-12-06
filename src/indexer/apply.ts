import type { CoreBlock, CoreEvent } from "../core-client/client.ts";
import { BTC, XCP } from "../shared/constants.ts";
import { txStatsCategory } from "../shared/events.ts";
import { type Json, stringifyJson } from "../shared/json.ts";
import type { Db } from "./db.ts";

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

function str(v: Json | undefined): string | null {
  return v === null || v === undefined ? null : String(v);
}

function truthy(v: Json | undefined): boolean {
  return v === true || v === 1 || v === 1n || v === "1" || v === "true";
}

/** Rows written by applyBlock (for logs and tests). */
export interface ApplyStats {
  events: number;
  balanceChanges: number;
  assetHistory: number;
  txStats: number;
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
        `SELECT block_index, quantity, new_balance FROM balance_changes
         WHERE address = ? AND asset = ? ORDER BY block_index DESC LIMIT 1`,
      )
      .safeIntegers(true),
    insertBalance: db.prepare(
      `INSERT INTO balance_changes (address, asset, block_index, block_time, quantity, new_balance)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    updateBalance: db.prepare(
      `UPDATE balance_changes SET quantity = ?, new_balance = ?
       WHERE address = ? AND asset = ? AND block_index = ?`,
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
        s.insertAsset.run(asset, str(p.asset_longname), truthy(p.divisible) ? 1 : 0, height);
    }

    if (
      ASSET_HISTORY_EVENTS.has(e.event) &&
      (p.status === undefined || str(p.status) === "valid")
    ) {
      const asset = str(p.asset);
      if (asset !== null) {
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

    const category = txStatsCategory(e.event);
    if (category !== null) {
      s.upsertTxStats.run(height, time, category);
      stats.txStats++;
    }
  }
  return stats;
}

function applyBalanceChange(
  s: Statements,
  address: string,
  asset: string,
  height: number,
  time: number,
  delta: bigint,
): void {
  const last = s.lastBalance.get(address, asset) as
    | { block_index: bigint; quantity: bigint; new_balance: bigint }
    | undefined;
  if (last !== undefined && Number(last.block_index) === height) {
    s.updateBalance.run(last.quantity + delta, last.new_balance + delta, address, asset, height);
  } else {
    const prev = last?.new_balance ?? 0n;
    s.insertBalance.run(address, asset, height, time, delta, prev + delta);
  }
}
