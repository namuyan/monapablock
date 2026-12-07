import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seedNativeAssets } from "../src/indexer/apply.ts";
import type { Db } from "../src/indexer/db.ts";
import { coreRoot, fixture, type Route, rpc, testApi } from "./helpers/api.ts";

function addBlock(db: Db, height: number, time: number) {
  db.prepare(
    "INSERT OR IGNORE INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count) VALUES (?, ?, NULL, ?, 0)",
  ).run(height, `h${height}`, time);
}

function addTrade(db: Db, i: number, time: number, price: number, vol: number) {
  db.prepare(
    `INSERT INTO trades VALUES (?, ?, ?, ?, 1, 2, 'MA', 'MB', 'XMP', 'MONA', ?, ?, ?, ?, ?, ?)`,
  ).run(
    i,
    100 + i,
    time,
    `m${i}`,
    vol * 1e8,
    vol * price * 1e8,
    vol,
    vol * price,
    price,
    1 / price,
  );
}

/** v2 pair matches by status (query `status`), like /v2/orders/<a>/<b>/matches. */
function matches(rows: Record<string, unknown>[]): Route {
  return (url) =>
    url.host === "core" && url.pathname === "/v2/orders/XMP/MONA/matches"
      ? {
          body: {
            result: rows.filter((r) => r.status === url.searchParams.get("status")),
            next_cursor: null,
          },
        }
      : null;
}

describe("DEX methods", () => {
  it("get_market_trades matches counterblock's rows", async () => {
    const cb = (fixture("cb_get_market_trades") as { result: Record<string, unknown>[] }).result;
    // rebuild the v2 order matches behind counterblock's answer (tx1 side, no address filter)
    const rows = cb.map((t) => ({
      tx0_hash: String(t.match_id).slice(0, 64),
      tx1_hash: String(t.match_id).slice(65),
      tx0_index: 1,
      tx1_index: 2,
      tx0_address: t.countersource,
      tx1_address: t.source,
      forward_asset: t.type === "BUY" ? "XMP" : "MONA",
      forward_quantity: t.amount,
      backward_asset: t.type === "BUY" ? "MONA" : "XMP",
      backward_quantity: t.total,
      block_index: t.block_index,
      status: t.status,
    }));
    const api = testApi([coreRoot(), matches(rows)]);
    const db = api.ctx.db as Db;
    seedNativeAssets(db);
    for (const t of cb) addBlock(db, Number(t.block_index), Number(t.block_time));
    const r = await rpc(api, "get_market_trades", { asset1: "XMP", asset2: "MONA", limit: 5 });
    assert.deepEqual(r.body.result, cb);
  });

  it("get_trade_history returns stored trades newest first, false when none", async () => {
    const api = testApi([coreRoot()]);
    const db = api.ctx.db as Db;
    seedNativeAssets(db);
    assert.equal((await rpc(api, "get_trade_history", {})).body.result, false);
    addTrade(db, 1, 3600, 0.01, 2);
    addTrade(db, 2, 3700, 0.02, 1);
    const r = await rpc(api, "get_trade_history", {
      asset1: "MONA",
      asset2: "XMP",
      start_ts: 1,
      end_ts: 4000,
    });
    const rows = r.body.result as Record<string, unknown>[];
    assert.deepEqual(
      rows.map((t) => [t.message_index, t.block_time, t.base_asset, t.unit_price]),
      [
        [2, 3700000, "XMP", 0.02],
        [1, 3600000, "XMP", 0.01],
      ],
    );
    const err = await rpc(api, "get_trade_history", { asset1: "XMP" });
    assert.equal((err.body.error as { data: { type: string } }).data.type, "AssertionError");
  });

  it("get_market_price_history buckets trades by UTC hour", async () => {
    const api = testApi([coreRoot()]);
    const db = api.ctx.db as Db;
    seedNativeAssets(db);
    addTrade(db, 1, 3600, 0.01, 2);
    addTrade(db, 2, 3700, 0.03, 1);
    addTrade(db, 3, 7300, 0.02, 4);
    const r = await rpc(api, "get_market_price_history", {
      asset1: "XMP",
      asset2: "MONA",
      start_ts: 1,
      end_ts: 8000,
    });
    assert.deepEqual(r.body.result, [
      // counterblock reads the hour newest first: open is the newest trade, close the oldest
      [3600000, 0.03, 0.03, 0.01, 0.01, 3, 2, 0.02],
      [7200000, 0.02, 0.02, 0.02, 0.02, 4, 1, 0.02],
    ]);
  });

  it("get_market_orders merges same-price open orders", async () => {
    const order = (i: number, give: string, gq: number, get: string, q: number) => ({
      tx_index: i,
      tx_hash: `t${i}`,
      block_index: 100,
      source: "MA",
      give_asset: give,
      give_quantity: gq,
      give_remaining: gq,
      get_asset: get,
      get_quantity: q,
      get_remaining: q,
      fee_required: 0,
      fee_provided: 0,
      fee_required_remaining: 0,
      fee_provided_remaining: 0,
      status: "open",
    });
    const api = testApi([
      coreRoot(),
      (url) =>
        url.host === "core" && url.pathname === "/v2/orders/XMP/FOO"
          ? {
              body: {
                result: [
                  order(3, "XMP", 100000000, "FOO", 2),
                  order(2, "XMP", 50000000, "FOO", 1),
                  order(1, "FOO", 1, "XMP", 30000000),
                ],
                next_cursor: null,
              },
            }
          : null,
    ]);
    const db = api.ctx.db as Db;
    seedNativeAssets(db);
    db.prepare("INSERT INTO assets VALUES ('FOO', NULL, 0, 1)").run();
    const r = await rpc(api, "get_market_orders", { asset1: "XMP", asset2: "FOO" });
    // base FOO (no quote asset in the pair: ordered by name), quote XMP
    assert.deepEqual(r.body.result, [
      { type: "SELL", amount: 1, total: 30000000, price: "0.30000000" },
      { type: "BUY", total: 150000000, amount: 3, price: "0.50000000" },
    ]);
  });
});
