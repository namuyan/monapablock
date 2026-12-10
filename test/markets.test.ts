import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bookOrderMatch, indexStatements, seedNativeAssets } from "../src/indexer/apply.ts";
import type { Db } from "../src/indexer/db.ts";
import { compileMarketCaps } from "../src/indexer/marketcap.ts";
import { DEFAULT_QUOTE_ASSETS } from "../src/shared/constants.ts";
import { btcSupply, MarketCalc } from "../src/shared/market.ts";
import { coreRoot, on, type Route, rpc, testApi } from "./helpers/api.ts";

const T0 = 1796566303 - 3600; // an hour before the test tip block

function setup(routes: Route[] = []) {
  const api = testApi([
    coreRoot(),
    on("core", "/v2/assets/XMP", { result: { asset: "XMP", supply: 200000000000000 } }),
    ...routes,
  ]);
  const db = api.ctx.db as Db;
  seedNativeAssets(db);
  db.prepare("INSERT INTO assets VALUES ('FOO', NULL, 0, 1)").run();
  db.prepare(
    `INSERT INTO asset_history (event_index, block_index, block_time, event, asset, tx_hash, params)
     VALUES (1, 1, ?, 'ASSET_ISSUANCE', 'FOO', 't', '{"asset":"FOO","quantity":1000,"divisible":false,"transfer":false,"status":"valid"}')`,
  ).run(T0 - 100);
  return { api, db };
}

let mi = 0;
function trade(
  db: Db,
  block: number,
  time: number,
  base: string,
  quote: string,
  bq: number,
  qq: number,
) {
  db.prepare(
    "INSERT OR IGNORE INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count) VALUES (?, ?, NULL, ?, 0)",
  ).run(block, `h${block}`, time);
  const price = qq / bq;
  db.prepare(
    `INSERT INTO trades VALUES (?, ?, ?, ?, 1, 2, 'MA', 'MB', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(++mi, block, time, `m${mi}`, base, quote, bq, qq, bq, qq, price, 1 / price);
}

describe("market summaries", () => {
  it("btc supply follows the halving schedule", () => {
    assert.equal(btcSupply(10), 50000000000n);
    assert.equal(btcSupply(1051200 + 2), 5256000000000000n + 5000000000n);
  });

  it("market price is the VWAP of the last 8 trades (oldest 8 of the window with 30)", () => {
    const { db } = setup();
    for (let i = 0; i < 10; i++) trade(db, 10 + i, T0 + i, "FOO", "XMP", 1, i + 1);
    const m = new MarketCalc(db, DEFAULT_QUOTE_ASSETS, 0n, 19);
    const s = m.priceSummary("FOO", "XMP", 0, T0 + 100);
    // trades 3..10: prices 3..10, weights (1 + price)
    let num = 0;
    let den = 0;
    for (let p = 3; p <= 10; p++) {
      num += p * (1 + p);
      den += 1 + p;
    }
    assert.equal(s?.market_price, num / den);
    const s30 = m.priceSummary("FOO", "XMP", 30, T0 + 100);
    let num30 = 0;
    let den30 = 0;
    for (let p = 1; p <= 8; p++) {
      num30 += p * (1 + p);
      den30 += 1 + p;
    }
    assert.equal(s30?.market_price, num30 / den30);
    assert.equal(s30?.last_trades.length, 10);
    assert.equal(m.priceSummary("FOO", "MONA", 0, T0 + 100), null);
  });

  it("market cap history records a point per asset when it changes", async () => {
    const { db } = setup();
    trade(db, 10, T0, "XMP", "MONA", 100, 1);
    trade(db, 11, T0 + 60, "FOO", "XMP", 10, 20);
    trade(db, 12, T0 + 120, "FOO", "XMP", 10, 20);
    const written = compileMarketCaps(db, DEFAULT_QUOTE_ASSETS, 200000000000000n);
    const rows = db
      .prepare(
        "SELECT block_index, asset, market_cap_as, market_cap FROM marketcap_history ORDER BY rowid",
      )
      .all() as { block_index: number; asset: string; market_cap_as: string; market_cap: number }[];
    assert.equal(written, rows.length);
    const foo = rows.filter((r) => r.asset === "FOO" && r.market_cap_as === "XMP");
    // same price and supply in block 12: no second point
    assert.deepEqual(
      foo.map((r) => [r.block_index, r.market_cap]),
      [[11, 500]],
    );
    assert.equal(compileMarketCaps(db, DEFAULT_QUOTE_ASSETS, 0n), 0);
  });

  it("get_market_info and the leaderboard list traded assets", async () => {
    const { api, db } = setup();
    trade(db, 10, T0, "XMP", "MONA", 100, 1);
    trade(db, 11, T0 + 60, "FOO", "XMP", 10, 20);
    const r = await rpc(api, "get_market_info", { assets: ["FOO"] });
    const info = (r.body.result as Record<string, unknown>[])[0] as Record<string, unknown>;
    assert.equal(info.asset, "FOO");
    assert.equal(info.price_in_xmp, 2);
    assert.equal(info.total_supply, 1000);
    assert.equal(info.market_cap_in_xmp, 500);
    assert.deepEqual(info["24h_summary"], { vol: 10, count: 1 });
    assert.equal(info.extended_pgpsig, "");
    const lb = await rpc(api, "get_market_info_leaderboard", {});
    const xmp = (lb.body.result as Record<string, Record<string, unknown>[]>).xmp ?? [];
    assert.ok(xmp.some((a) => a.asset === "FOO"));
    const caps = xmp.map((a) => a.market_cap_in_xmp as number);
    assert.deepEqual(
      caps,
      [...caps].sort((a, b) => b - a),
    );
  });

  it("get_markets_list ranks pairs by quote volume with price movement", async () => {
    const { api, db } = setup();
    // order matches as the indexer books them (the market list does not ask core)
    const s = indexStatements(db);
    let ei = 100;
    const match = (tx: number, block: number, f: string, fq: number, b: string, bq: number) =>
      bookOrderMatch(
        s,
        {
          event_index: ei++,
          event: "ORDER_MATCH",
          tx_hash: null,
          params: {
            tx0_hash: `a${tx}`,
            tx1_hash: `b${tx}`,
            tx0_index: tx,
            tx1_index: tx + 1,
            tx1_block_index: block,
            forward_asset: f,
            forward_quantity: fq,
            backward_asset: b,
            backward_quantity: bq,
            status: "completed",
          },
        },
        block,
      );
    match(1, 10, "FOO", 2, "XMP", 400000000);
    match(3, 11, "XMP", 300000000, "FOO", 1);
    trade(db, 10, T0, "FOO", "XMP", 2, 4);
    trade(db, 11, T0 + 60, "FOO", "XMP", 1, 3);
    const r = await rpc(api, "get_markets_list", {});
    const list = r.body.result as Record<string, unknown>[];
    assert.equal(list.length, 1);
    const m = list[0] as Record<string, unknown>;
    assert.deepEqual(
      [
        m.base_asset,
        m.quote_asset,
        m.volume,
        m.price,
        m.trend,
        m.price_24h,
        m.supply,
        m.base_divisibility,
        m.pos,
      ],
      // trend 1: counterblock prices the newest match twice, the second time as if its
      // direction were the one of the match before it (get_pair_price)
      ["FOO", "XMP", 700000000, "3.00000000", 1, "0.00000000", 1000, 0, 1],
    );
    assert.equal(m.market_cap, "3000.0000");
    assert.equal(m.progression, "0.00");
  });
});

describe("asset market info", () => {
  it("keeps the price of an asset that last traded more than 10 days ago", async () => {
    const { api, db } = setup();
    trade(db, 10, T0 - 40 * 86400, "FOO", "XMP", 10, 30);
    const r = await rpc(api, "get_market_info", { assets: ["FOO"] });
    const info = (r.body.result as Record<string, unknown>[])[0] as Record<string, unknown>;
    assert.equal(info.price_in_xmp, 3);
    assert.equal(info.market_cap_in_xmp, 333.33333); // 8 significant digits
    assert.deepEqual(info["24h_summary"], { vol: 0, count: 0 });
  });
});

describe("XMP supply", () => {
  it("ignores /v2/assets/XMP when core answers with another asset (longname Xmp)", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/assets/XMP", {
        result: { asset: "A10198475370513864456", asset_longname: "Xmp", supply: 1 },
      }),
    ]);
    const db = api.ctx.db as Db;
    seedNativeAssets(db);
    trade(db, 10, T0, "XMP", "MONA", 100, 1);
    const r = await rpc(api, "get_market_info", { assets: ["XMP"] });
    const info = (r.body.result as Record<string, unknown>[])[0] as Record<string, unknown>;
    assert.equal(info.total_supply, null);
    assert.equal(info.market_cap_in_xmp, null);
  });
});
