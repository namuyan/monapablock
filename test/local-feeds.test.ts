import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { CoreClient } from "../src/core-client/client.ts";
import { RECENT_MESSAGES_KEEP } from "../src/indexer/apply.ts";
import { type Db, getMeta, openDb, rollbackTo, setMeta } from "../src/indexer/db.ts";
import { Indexer } from "../src/indexer/indexer.ts";
import { createLogger } from "../src/shared/log.ts";
import { coreRoot, on, rpc, TIP, testApi } from "./helpers/api.ts";
import { FakeCore } from "./helpers/fake-core.ts";

/**
 * Schema 11 (load test 26-1, 26-2): recent v9 messages and every order match are indexed,
 * so get_last_n_messages and the market list no longer ask core on every block.
 */

const cfg = { network: "regtest" as const, pollIntervalMs: 10, startBlock: 101, maxReorgDepth: 10 };
const log = createLogger("silent", "test");

let core: FakeCore;
let db: Db;
beforeEach(() => {
  core = new FakeCore();
  db = openDb(":memory:");
});
afterEach(async () => {
  db.close();
  await core.stop();
});

async function drain(ix: Indexer): Promise<void> {
  for (let i = 0; i < 200; i++) if ((await ix.step()) === "caught_up") return;
}

const credit = (address: string, quantity: number) => ({
  event: "CREDIT",
  params: { address, asset: "XMP", quantity, calling_function: "send" },
  tx_hash: null,
});
const newBlock = () => ({ event: "NEW_BLOCK", params: {}, tx_hash: null });
const orderMatch = (n: number, block: number, status: string, mona = false) => ({
  event: "ORDER_MATCH",
  params: {
    id: `t0${n}_t1${n}`,
    tx0_hash: `t0${n}`,
    tx1_hash: `t1${n}`,
    tx0_index: n,
    tx1_index: n + 1,
    tx1_block_index: block,
    forward_asset: "FOO",
    forward_quantity: 10,
    backward_asset: mona ? "MONA" : "XMP",
    backward_quantity: 100000000,
    status,
  },
  tx_hash: `t1${n}`,
});
const matchUpdate = (n: number, status: string) => ({
  event: "ORDER_MATCH_UPDATE",
  params: { id: `t0${n}_t1${n}`, order_match_id: `t0${n}_t1${n}`, status },
  tx_hash: null,
});

function tables(d: Db) {
  return {
    recent: d.prepare("SELECT * FROM recent_messages ORDER BY event_index").all(),
    matches: d.prepare("SELECT * FROM order_matches ORDER BY id").all(),
    completions: d.prepare("SELECT * FROM order_match_completions ORDER BY id").all(),
  };
}

describe("indexing recent messages and order matches", () => {
  it("keeps v9-message events only, and order matches with their completion", async () => {
    core.build(101, 104, "a", {
      102: [newBlock(), credit("A", 5), orderMatch(1, 102, "completed")],
      103: [orderMatch(3, 103, "pending", true)],
      104: [matchUpdate(3, "completed"), credit("B", 1)],
    });
    const ix = new Indexer(db, new CoreClient(await core.start()), log, cfg);
    await ix.init();
    await drain(ix);
    const t = tables(db) as { recent: { event: string }[]; matches: { id: string }[] } & {
      completions: { id: string; block_index: number }[];
    };
    // NEW_BLOCK is not a v9 message; ORDER_MATCH_UPDATE is (order_matches update)
    assert.deepEqual(
      t.recent.map((r) => r.event),
      ["CREDIT", "ORDER_MATCH", "ORDER_MATCH", "ORDER_MATCH_UPDATE", "CREDIT"],
    );
    assert.deepEqual(
      t.matches.map((m) => m.id),
      ["t01_t11", "t03_t13"],
    );
    assert.deepEqual(t.completions, [{ id: "t03_t13", block_index: 104 }]);
    rollbackTo(db, 103);
    assert.equal(tables(db).completions.length, 0);
    assert.equal(tables(db).recent.length, 3);
  });

  it(`trims recent_messages to ${RECENT_MESSAGES_KEEP} rows`, async () => {
    const many = Array.from({ length: RECENT_MESSAGES_KEEP + 5 }, (_, i) => credit("A", i + 1));
    core.build(101, 102, "a", { 101: many, 102: [credit("B", 1)] });
    const ix = new Indexer(db, new CoreClient(await core.start()), log, cfg);
    await ix.init();
    await drain(ix);
    const r = db.prepare("SELECT COUNT(*) n, MAX(block_index) b FROM recent_messages").get() as {
      n: number;
      b: number;
    };
    assert.deepEqual(r, { n: RECENT_MESSAGES_KEEP, b: 102 });
  });

  it("fills an existing database once from core's events up to its tip (no reindex)", async () => {
    core.build(101, 104, "a", {
      102: [credit("A", 5), orderMatch(1, 102, "completed")],
      103: [orderMatch(3, 103, "pending", true)],
      104: [matchUpdate(3, "completed"), credit("B", 1)],
    });
    const url = await core.start();
    const ix = new Indexer(db, new CoreClient(url), log, cfg);
    await ix.init();
    await drain(ix);
    const indexed = tables(db);
    // a database from before schema 11: the tables are empty and the migration asks for a fill
    db.exec(
      "DELETE FROM recent_messages; DELETE FROM order_matches; DELETE FROM order_match_completions;",
    );
    setMeta(db, "backfill_0011", "pending");
    // core is already ahead: those events are indexed by step(), not by the fill
    core.build(105, 105, "a", { 105: [orderMatch(5, 105, "completed")] });
    const again = new Indexer(db, new CoreClient(url, { pageSize: 2 }), log, cfg);
    await again.init();
    assert.equal(getMeta(db, "backfill_0011"), null);
    assert.deepEqual(tables(db), indexed);
    await drain(again);
    assert.equal(tables(db).matches.length, 3);
  });
});

describe("serve reads them locally", () => {
  const row = (i: number) => [
    i,
    TIP,
    "CREDIT",
    null,
    JSON.stringify({ address: "A", asset: "XMP", quantity: i, calling_function: "send" }),
  ];

  it("get_last_n_messages does not ask core when the table has enough rows", async () => {
    const api = testApi([coreRoot(), on("core", "/v2/events", { result: [] })]);
    const d = api.ctx.db as Db;
    const ins = d.prepare("INSERT INTO recent_messages VALUES (?, ?, ?, ?, ?)");
    for (let i = 1; i <= 3; i++) ins.run(...row(i));
    const r = await rpc(api, "get_last_n_messages", { count: 2 });
    const msgs = r.body.result as { _message_index: number }[];
    assert.deepEqual(
      msgs.map((m) => m._message_index),
      [2, 3],
    );
    assert.ok(!api.seen.some((s) => s.includes("/v2/events")));
    // more than the table holds: asks core as before
    await rpc(api, "get_last_n_messages", { count: 10 });
    assert.ok(api.seen.some((s) => s.includes("/v2/events")));
  });

  it("get_markets_list does not fetch /v2/order_matches", async () => {
    const api = testApi([coreRoot()]);
    await rpc(api, "get_markets_list", {});
    assert.ok(!api.seen.some((s) => s.includes("/v2/order_matches")));
  });
});

describe("per-block JSON cache of large answers (26-2)", () => {
  it("serializes once per block, answers each id, does not keep errors", async () => {
    const api = testApi([coreRoot()]);
    const d = api.ctx.db as Db;
    const ins = d.prepare("INSERT INTO recent_messages VALUES (?, ?, ?, ?, ?)");
    for (let i = 1; i <= 3; i++)
      ins.run(i, TIP, "CREDIT", null, JSON.stringify({ address: "A", asset: "XMP", quantity: i }));
    const call = (id: number | string, count: unknown) =>
      api.app.inject({
        method: "POST",
        url: "/api/",
        payload: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "get_last_n_messages",
          params: { count },
        }),
      });
    const a = JSON.parse((await call(1, 2)).body);
    // the table changes, but the block does not: the cached text is answered
    d.prepare("DELETE FROM recent_messages").run();
    const b = JSON.parse((await call("x", 2)).body);
    assert.equal(a.id, 1);
    assert.equal(b.id, "x");
    assert.deepEqual(b.result, a.result);
    assert.equal(a.result.length, 2);
    const bad = JSON.parse((await call(2, 5000)).body);
    assert.match(String(bad.error.data.message), /too damn high/);
    assert.equal(JSON.parse((await call(3, 5000)).body).error.code, -32000);
  });
});

describe("get_raw_transactions limits (26-3)", () => {
  const A = "MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi";
  const credit = (i: number) => ({
    event_index: i,
    event: "CREDIT",
    params: { address: A, asset: "XMP", quantity: 1, calling_function: "send", block_index: TIP },
    block_index: TIP,
    tx_hash: null,
  });

  it("stops with a clear error after MB_RAW_TX_MAX_EVENTS events", async () => {
    // core keeps answering full pages at the tip: the walk never reaches start_ts
    const page = Array.from({ length: 1000 }, (_, i) => credit(5000 - i));
    const api = testApi(
      [
        coreRoot(),
        on("core", "/v2/addresses/events", { result: page, next_cursor: 1 }),
        on("core", `/v2/addresses/${A}/orders`, { result: [], next_cursor: null }),
      ],
      { MB_RAW_TX_MAX_EVENTS: "1000" },
    );
    const r = await rpc(api, "get_raw_transactions", { address: A });
    const err = r.body.error as { data: { message: string } };
    assert.match(err.data.message, /more than 1000 events in this range; narrow it/);
    assert.equal(api.seen.filter((s) => s.includes("/v2/addresses/events")).length, 1);
  });

  it("too many orders is an error too", async () => {
    const orders = Array.from({ length: 1001 }, (_, i) => ({ tx_hash: `h${i}`, tx_index: i }));
    const api = testApi(
      [
        coreRoot(),
        on("core", "/v2/addresses/events", { result: [], next_cursor: null }),
        on("core", `/v2/addresses/${A}/orders`, { result: orders, next_cursor: null }),
      ],
      { MB_RAW_TX_MAX_EVENTS: "1000" },
    );
    const r = await rpc(api, "get_raw_transactions", { address: A });
    assert.match(
      (r.body.error as { data: { message: string } }).data.message,
      /more than 1000 orders/,
    );
  });

  it("an end_ts before the tip starts the walk at that block's last event", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/addresses/events", { result: [], next_cursor: null }),
      on("core", `/v2/addresses/${A}/orders`, { result: [], next_cursor: null }),
    ]);
    const d = api.ctx.db as Db;
    // testApi's tip is TIP (time 1796566303); add an older block with events up to 900
    d.prepare(
      "INSERT INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count, first_event_index, last_event_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(TIP - 10, "aa".padEnd(64, "0"), null, 1796560000, 3, 898, 900);
    await rpc(api, "get_raw_transactions", { address: A, start_ts: 1, end_ts: 1796560000 });
    assert.ok(
      api.seen.some((s) => s.includes("/v2/addresses/events") && s.includes("cursor=900")),
      api.seen.join("\n"),
    );
  });
});

describe("while index fills an existing database (backfill_0011)", () => {
  it("serve keeps asking core", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/events", { result: [] }),
      on("core", "/v2/order_matches", { result: [], next_cursor: null }),
    ]);
    const d = api.ctx.db as Db;
    setMeta(d, "backfill_0011", "pending");
    for (let i = 1; i <= 3; i++)
      d.prepare("INSERT INTO recent_messages VALUES (?, ?, ?, ?, ?)").run(
        i,
        TIP,
        "CREDIT",
        null,
        JSON.stringify({ address: "A", asset: "XMP", quantity: i }),
      );
    await rpc(api, "get_last_n_messages", { count: 2 });
    await rpc(api, "get_markets_list", {});
    assert.ok(api.seen.some((s) => s.includes("/v2/events")));
    assert.ok(api.seen.some((s) => s.includes("/v2/order_matches")));
  });
});
