import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toV9 } from "../src/api/methods/messages.ts";
import type { Db } from "../src/indexer/db.ts";
import type { Json } from "../src/shared/json.ts";
import { coreRoot, fixture, on, rpc, TIP, testApi } from "./helpers/api.ts";

type Row = Record<string, Json>;
const A = "MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi";
const B = "MKALhG58F9D57bowTBKknhgpysXLgBNN45";
const H = (c: string) => c.repeat(64);

function ev(event_index: number, event: string, params: Row, block_index = TIP) {
  return { event_index, event, params: { block_index, ...params }, block_index, tx_hash: null };
}

const credit = ev(10, "CREDIT", {
  address: B,
  asset: "MONANA",
  quantity: 1000000000,
  calling_function: "order expired",
  event: H("2"),
  tx_index: null,
  utxo: null,
  utxo_address: null,
});
const order = ev(11, "OPEN_ORDER", {
  tx_index: 766719,
  tx_hash: H("3"),
  source: B,
  give_asset: "MONANA",
  give_quantity: 1000000000,
  give_remaining: 1000000000,
  get_asset: "MPYEN",
  get_quantity: 77,
  get_remaining: 77,
  expiration: 15,
  expire_index: TIP + 15,
  fee_required: 0,
  fee_required_remaining: 0,
  fee_provided: 643,
  fee_provided_remaining: 643,
  status: "open",
  give_price: 0.0000077,
});
const expiration = ev(12, "ORDER_EXPIRATION", { order_hash: H("2"), source: B });
const filled = ev(13, "ORDER_FILLED", { status: "filled", rowid: 99, tx_hash: H("3") });
const newBlock = ev(14, "NEW_BLOCK", { block_hash: H("4") });

function seed(db: Db) {
  db.prepare(
    "INSERT INTO assets (asset, asset_longname, divisible, block_index) VALUES ('MONANA', NULL, 1, 1), ('MPYEN', NULL, 0, 1), ('DAMP', NULL, 0, 1)",
  ).run();
  db.prepare(
    `INSERT INTO balance_changes (address, asset, block_index, block_time, quantity, new_balance,
       quantity_normalized, new_balance_normalized) VALUES (?, 'MONANA', ?, 1796566303, 1000000000, 10692957421, 10, 106.92957455999998)`,
  ).run(B, TIP);
}

const keys = (o: unknown) => Object.keys(o as object).sort();

describe("v11 event -> v9 message", () => {
  it("keeps v9's keys and renames", () => {
    assert.deepEqual(toV9(credit)?.body, {
      action: "order expired",
      address: B,
      asset: "MONANA",
      block_index: TIP,
      event: H("2"),
      quantity: 1000000000,
    });
    assert.equal(toV9(order)?.body.give_price, undefined);
    assert.deepEqual(toV9(filled)?.body, { status: "filled", tx_hash: H("3") });
    assert.equal(toV9(newBlock), null);
    const send = ev(20, "SEND", {
      asset: "X",
      source: A,
      destination: B,
      quantity: 1,
      msg_index: 0,
      memo: "6869",
      status: "valid",
      tx_hash: H("5"),
      tx_index: 1,
    });
    assert.equal("msg_index" in (toV9(send)?.body ?? {}), false);
    const row = toV9(send, true)?.body ?? {};
    assert.equal(row.msg_index, 0);
    assert.equal(row.memo_hex, "6869");
    assert.equal(row.memo, "hi");
  });

  it("turns a v11 dispense back into v9's (buyer is the source)", () => {
    const m = toV9(
      ev(21, "DISPENSE", {
        tx_index: 5,
        tx_hash: H("6"),
        dispense_index: 0,
        source: A,
        destination: B,
        asset: "X",
        dispense_quantity: 3,
        dispenser_tx_hash: H("7"),
        btc_amount: 450000000,
      }),
    );
    assert.equal(m?.body.source, B);
    assert.equal(m?.body.destination, A);
    assert.equal(m?.body.actually_given, 3);
    assert.deepEqual(keys(m?.body), [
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
    ]);
  });

  it("writes SQL-like rows for get_raw_transactions (booleans are 0/1)", () => {
    const m = toV9(
      ev(22, "ASSET_ISSUANCE", {
        asset: "DAMP",
        quantity: 49,
        divisible: false,
        fungible: true,
        transfer: false,
        locked: false,
        msg_index: 0,
        status: "valid",
      }),
      true,
    );
    assert.equal(m?.body.divisible, 0);
    assert.equal(m?.body.fungible, 1);
    assert.equal(m?.body.msg_index, 0);
    assert.equal(m?.body.call_date, null);
  });
});

describe("message feed methods", () => {
  function api(extra: Parameters<typeof testApi>[0] = []) {
    const a = testApi([
      coreRoot(),
      on("core", "/v2/events", { result: [newBlock, filled, expiration, order, credit] }),
      on("core", `/v2/orders/${H("2")}`, { result: { tx_hash: H("2"), tx_index: 766713 } }),
      on("core", "/v2/events/12", { result: expiration }),
      on("core", "/v2/events/10", { result: credit }),
      ...extra,
    ]);
    seed(a.ctx.db as Db);
    return a;
  }

  it("get_last_n_messages decorates like counterblock (v9 keys)", async () => {
    const a = api();
    const r = (await rpc(a, "get_last_n_messages", { count: 5 })).body.result as Row[];
    assert.deepEqual(
      r.map((m) => [m._message_index, m._category, m._command]),
      [
        [10, "credits", "insert"],
        [11, "orders", "insert"],
        [12, "order_expirations", "insert"],
        [13, "orders", "update"],
      ],
    );
    const v9 = (fixture("cb_get_last_n_messages") as { result: Row[] }).result;
    const byKind = (c: string, cmd: string) =>
      v9.find((m) => m._category === c && m._command === cmd);
    assert.deepEqual(keys(r[0]), keys(byKind("credits", "insert")));
    assert.deepEqual(keys(r[1]), keys(byKind("orders", "insert")));
    assert.deepEqual(keys(r[2]), keys(byKind("order_expirations", "insert")));
    assert.equal(r[0]?._balance_normalized, 106.92957455999998);
    assert.equal(r[0]?._quantity_normalized, 10);
    assert.equal(r[0]?._block_time, 1796566303000);
    assert.equal(r[1]?._status, "open");
    assert.equal(r[1]?._get_asset_divisible, false);
    assert.equal(r[2]?.order_index, 766713);
    const big = await rpc(a, "get_last_n_messages", { count: 1001 });
    assert.match(JSON.stringify(big.body.error), /too damn high/);
  });

  it("get_messagefeed_messages_by_index skips unknown indexes", async () => {
    const a = api();
    const r = (
      await rpc(a, "get_messagefeed_messages_by_index", { message_indexes: [12, 10, 999] })
    ).body.result as Row[];
    assert.deepEqual(
      r.map((m) => m._message_index),
      [10, 12],
    );
    const v9 = (fixture("cb_get_messagefeed_messages_by_index") as { result: Row[] }).result[0];
    assert.deepEqual(keys(r[1]), keys(v9));
  });

  it("get_raw_transactions merges categories newest first", async () => {
    const a = api([
      on("core", "/v2/addresses/events", {
        result: [
          ev(32, "SEND", {
            asset: "DAMP",
            source: B,
            destination: A,
            quantity: 1,
            msg_index: 0,
            memo: null,
            status: "valid",
            tx_hash: H("8"),
            tx_index: 766226,
          }),
          ev(31, "DEBIT", {
            address: A,
            asset: "DAMP",
            quantity: 0,
            calling_function: "send",
            event: H("9"),
            tx_index: 765263,
          }),
          ev(30, "ASSET_ISSUANCE", {
            asset: "DAMP",
            asset_longname: null,
            quantity: 49,
            divisible: false,
            fungible: true,
            transfer: false,
            locked: false,
            listed: true,
            reassignable: true,
            vendable: true,
            callable: false,
            call_date: 0,
            call_price: 0,
            description: "",
            fee_paid: 0,
            issuer: A,
            source: A,
            msg_index: 0,
            status: "valid",
            tx_hash: H("a"),
            tx_index: 765263,
          }),
        ],
        next_cursor: null,
      }),
      on("core", `/v2/addresses/${A}/orders`, { result: [], next_cursor: null }),
    ]);
    const r = (await rpc(a, "get_raw_transactions", { address: A })).body.result as Row[];
    assert.deepEqual(
      r.map((m) => [m._category, m._tx_index]),
      [
        ["sends", 766226],
        ["issuances", 765263],
      ],
    );
    const v9 = (fixture("cb_get_raw_transactions") as { result: Row[] }).result;
    const byKind = (c: string) => v9.find((m) => m._category === c);
    assert.deepEqual(keys(r[0]), keys(byKind("sends")));
    assert.deepEqual(keys(r[1]), keys(byKind("issuances")));
    assert.equal(r[1]?._quantity_normalized, 49);
  });
});
