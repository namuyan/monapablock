import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoreBlock, CoreEvent } from "../src/core-client/client.ts";
import { applyBlock, seedNativeAssets } from "../src/indexer/apply.ts";
import { type Db, openDb, rollbackTo } from "../src/indexer/db.ts";

function block(h: number): CoreBlock {
  return {
    block_index: h,
    block_hash: `h${h}`,
    block_time: 1000 + h,
    previous_block_hash: `h${h - 1}`,
  };
}

let idx = 0;
function ev(event: string, params: CoreEvent["params"], tx_hash: string | null = null): CoreEvent {
  return { event_index: ++idx, event, params, tx_hash };
}

function fresh(): Db {
  const db = openDb(":memory:");
  seedNativeAssets(db);
  return db;
}

function apply(db: Db, h: number, events: CoreEvent[]) {
  return db.transaction(() => applyBlock(db, block(h), events))();
}

test("balance changes: one row per address, asset and block, running balance", () => {
  const db = fresh();
  apply(db, 10, [
    ev("CREDIT", { address: "A", asset: "XMP", quantity: 500 }),
    ev("DEBIT", { address: "A", asset: "XMP", quantity: 200 }),
    ev("CREDIT", { address: "B", asset: "XMP", quantity: 200 }),
  ]);
  apply(db, 11, [ev("CREDIT", { address: "A", asset: "XMP", quantity: 9223372036854775000n })]);
  const rows = db
    .prepare(
      "SELECT address, block_index, quantity, new_balance FROM balance_changes ORDER BY address, block_index",
    )
    .safeIntegers(true)
    .all() as { address: string; block_index: bigint; quantity: bigint; new_balance: bigint }[];
  assert.deepEqual(
    rows.map((r) => [r.address, Number(r.block_index), r.quantity, r.new_balance]),
    [
      ["A", 10, 300n, 300n],
      ["A", 11, 9223372036854775000n, 9223372036854775300n - 0n],
      ["B", 10, 200n, 200n],
    ],
  );
});

test("credits to a utxo (no address) are skipped", () => {
  const db = fresh();
  const s = apply(db, 10, [
    ev("CREDIT", { address: null, utxo: "tx:0", asset: "XMP", quantity: 1 }),
  ]);
  assert.equal(s.balanceChanges, 0);
});

test("assets: first valid issuance defines divisibility; history keeps valid issuances", () => {
  const db = fresh();
  apply(db, 10, [
    ev(
      "ASSET_ISSUANCE",
      { asset: "FOO", divisible: false, status: "invalid: bad", quantity: 1 },
      "t1",
    ),
    ev("ASSET_ISSUANCE", { asset: "FOO", divisible: true, status: "valid", quantity: 100 }, "t2"),
    ev("ASSET_ISSUANCE", { asset: "FOO", divisible: false, status: "valid", quantity: 5 }, "t3"),
    ev(
      "ASSET_ISSUANCE",
      { asset: "A123", asset_longname: "FOO.bar", divisible: 0, status: "valid", quantity: 1 },
      "t4",
    ),
  ]);
  const assets = db
    .prepare("SELECT asset, asset_longname, divisible FROM assets ORDER BY asset")
    .all();
  assert.deepEqual(assets, [
    { asset: "A123", asset_longname: "FOO.bar", divisible: 0 },
    { asset: "FOO", asset_longname: null, divisible: 1 },
    { asset: "MONA", asset_longname: null, divisible: 1 },
    { asset: "XMP", asset_longname: null, divisible: 1 },
  ]);
  const hist = db
    .prepare("SELECT tx_hash FROM asset_history WHERE asset = 'FOO' ORDER BY event_index")
    .all();
  assert.deepEqual(hist, [{ tx_hash: "t2" }, { tx_hash: "t3" }]);
});

test("tx_stats counts v9 insert categories only", () => {
  const db = fresh();
  apply(db, 10, [
    ev("NEW_TRANSACTION", {}),
    ev("SEND", { asset: "XMP" }),
    ev("ENHANCED_SEND", { asset: "XMP" }),
    ev("OPEN_ORDER", {}),
    ev("ORDER_MATCH", {}),
    ev("ORDER_UPDATE", {}),
    ev("CREDIT", { address: "A", asset: "XMP", quantity: 1 }),
  ]);
  const rows = db.prepare("SELECT category, count FROM tx_stats ORDER BY category").all();
  assert.deepEqual(rows, [
    { category: "orders", count: 1 },
    { category: "sends", count: 2 },
  ]);
});

test("rollback deletes rows above the height and keeps the seeded assets", () => {
  const db = fresh();
  apply(db, 10, [ev("CREDIT", { address: "A", asset: "XMP", quantity: 1 })]);
  apply(db, 11, [
    ev("ASSET_ISSUANCE", { asset: "BAR", divisible: true, status: "valid" }),
    ev("CREDIT", { address: "A", asset: "XMP", quantity: 1 }),
  ]);
  rollbackTo(db, 10);
  assert.deepEqual(db.prepare("SELECT block_index FROM blocks").all(), [{ block_index: 10 }]);
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM balance_changes").get() as { n: number }).n,
    1,
  );
  assert.equal(db.prepare("SELECT 1 FROM assets WHERE asset = 'BAR'").get(), undefined);
  assert.notEqual(db.prepare("SELECT 1 FROM assets WHERE asset = 'XMP'").get(), undefined);
});
