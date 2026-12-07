import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import type { CoreBlock, CoreEvent } from "../src/core-client/client.ts";
import { applyBlock, seedNativeAssets } from "../src/indexer/apply.ts";
import { type Db, loadMigrations, migrate, openDb, rollbackTo } from "../src/indexer/db.ts";
import type { Json } from "../src/shared/json.ts";
import { replayTracked } from "../src/shared/tracked.ts";
import { ADDR, coreRoot, fixture, rpc, testApi } from "./helpers/api.ts";

const DAY = 86400;
const T0 = 1_700_000_000; // block time of height 100 (2023-11-14 22:13:20 UTC)

function block(h: number): CoreBlock {
  return {
    block_index: h,
    block_hash: `h${h}`,
    block_time: T0 + (h - 100) * DAY,
    previous_block_hash: `h${h - 1}`,
  };
}

let idx = 0;
function ev(event: string, params: Record<string, Json>): CoreEvent {
  return { event_index: ++idx, event, params, tx_hash: `t${idx}` };
}

function apply(db: Db, h: number, events: CoreEvent[]) {
  db.transaction(() => applyBlock(db, block(h), events))();
}

/** An ASSET_ISSUANCE as Monaparty's core v11 writes it (only the fields counterblock reads). */
function issuance(asset: string, o: Record<string, Json> = {}): Record<string, Json> {
  return {
    asset,
    asset_longname: null,
    quantity: 0,
    divisible: false,
    issuer: ADDR,
    source: ADDR,
    transfer: false,
    description: "",
    locked: false,
    listed: true,
    reassignable: true,
    vendable: true,
    fungible: true,
    status: "valid",
    ...o,
  };
}

/** REALCOIN-like history: created, more issued, description, transferred away and back, locked. */
function history(db: Db) {
  apply(db, 100, [
    ev("ASSET_ISSUANCE", issuance("REALCOIN", { quantity: 1, listed: false })),
    ev("CREDIT", { address: ADDR, asset: "REALCOIN", quantity: 1 }),
  ]);
  apply(db, 101, [
    ev("ASSET_ISSUANCE", issuance("REALCOIN", { quantity: 4, listed: false })),
    ev("ASSET_ISSUANCE", issuance("REALCOIN", { description: "new", listed: false })),
  ]);
  apply(db, 102, [
    ev("ASSET_ISSUANCE", issuance("REALCOIN", { transfer: true, issuer: "MOTHER", listed: false })),
    // a transfer that also locks takes counterblock's "locked" branch: the owner stays MOTHER
    ev(
      "ASSET_ISSUANCE",
      issuance("REALCOIN", { transfer: true, locked: true, issuer: "THIRD", listed: false }),
    ),
  ]);
  apply(db, 103, [
    ev("ASSET_ISSUANCE", issuance("REALCOIN", { status: "invalid: x", quantity: 9 })),
    // non-fungible: locked at birth, longname is its asset group
    ev(
      "ASSET_ISSUANCE",
      issuance("A100", { fungible: false, locked: true, asset_longname: "GROUP", quantity: 1 }),
    ),
    ev(
      "ASSET_ISSUANCE",
      issuance("A200", { asset_longname: "REALCOIN.SUB", divisible: true, quantity: 12345678901 }),
    ),
  ]);
}

describe("M4 indexing", () => {
  it("records counterblock's owner changes and rolls them back", () => {
    const db = openDb(":memory:");
    seedNativeAssets(db);
    history(db);
    const owners = () =>
      (
        db
          .prepare("SELECT asset, owner, block_index FROM asset_owners ORDER BY event_index")
          .all() as {
          asset: string;
          owner: string;
          block_index: number;
        }[]
      ).map((r) => `${r.asset}:${r.owner}@${r.block_index}`);
    assert.deepEqual(owners(), [
      `REALCOIN:${ADDR}@100`,
      "REALCOIN:MOTHER@102",
      `A100:${ADDR}@103`,
      `A200:${ADDR}@103`,
    ]);
    rollbackTo(db, 101);
    assert.deepEqual(owners(), [`REALCOIN:${ADDR}@100`]);
  });

  it("backfills asset_owners from asset_history when migrating to schema 4", () => {
    const db = openDb(":memory:");
    seedNativeAssets(db);
    history(db);
    const expected = db.prepare("SELECT * FROM asset_owners ORDER BY event_index").all();
    // rebuild the same data on schema 3, then migrate
    const old = openDbAt(3);
    seedNativeAssets3(old);
    for (const table of ["blocks", "assets", "asset_history"]) {
      for (const row of db.prepare(`SELECT * FROM ${table} WHERE block_index > 0`).all() as Record<
        string,
        unknown
      >[]) {
        const cols = Object.keys(row);
        old
          .prepare(
            `INSERT OR IGNORE INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
          )
          .run(...Object.values(row));
      }
    }
    migrate(old);
    assert.deepEqual(
      old.prepare("SELECT * FROM asset_owners ORDER BY event_index").all(),
      expected,
    );
  });

  it("keeps no longname for non-fungible assets (schema 5 clears old rows)", () => {
    const db = openDb(":memory:");
    seedNativeAssets(db);
    history(db);
    const longnames = (d: Db) =>
      d
        .prepare("SELECT asset, asset_longname FROM assets WHERE block_index > 0 ORDER BY asset")
        .all();
    const expected = [
      { asset: "A100", asset_longname: null },
      { asset: "A200", asset_longname: "REALCOIN.SUB" },
      { asset: "REALCOIN", asset_longname: null },
    ];
    assert.deepEqual(longnames(db), expected);
    const old = openDbAt(4);
    seedNativeAssets3(old);
    for (const table of ["blocks", "asset_history"]) {
      for (const row of db.prepare(`SELECT * FROM ${table} WHERE block_index > 0`).all() as Record<
        string,
        unknown
      >[]) {
        const cols = Object.keys(row);
        old
          .prepare(
            `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
          )
          .run(...Object.values(row));
      }
    }
    // schema 4 stored the v11 longname of the first issuance, non-fungible or not
    old
      .prepare(
        "INSERT INTO assets VALUES ('REALCOIN', NULL, 0, 100), ('A100', 'GROUP', 0, 103), ('A200', 'REALCOIN.SUB', 1, 103)",
      )
      .run();
    migrate(old);
    assert.deepEqual(longnames(old), expected);
  });

  it("sums normalized balances message by message like counterblock", () => {
    const db = openDb(":memory:");
    seedNativeAssets(db);
    apply(db, 100, [
      ev("CREDIT", { address: "A", asset: "XMP", quantity: 12345678901 }), // 123.45679
      ev("CREDIT", { address: "A", asset: "XMP", quantity: 12345678901 }),
    ]);
    apply(db, 101, [ev("DEBIT", { address: "A", asset: "XMP", quantity: 10000000 })]); // 0.1
    const rows = db
      .prepare(
        "SELECT new_balance, quantity_normalized, new_balance_normalized FROM balance_changes ORDER BY block_index",
      )
      .all() as {
      new_balance: number;
      quantity_normalized: number;
      new_balance_normalized: number;
    }[];
    assert.deepEqual(rows[0], {
      new_balance: 24691357802,
      quantity_normalized: 123.45679 + 123.45679,
      new_balance_normalized: 123.45679 + 123.45679,
    });
    assert.equal(rows[1]?.new_balance_normalized, 123.45679 + 123.45679 - 0.1);
  });
});

/** A fresh in-memory database at an older schema. */
function openDbAt(version: number): Db {
  const db = new Database(":memory:");
  migrate(
    db,
    loadMigrations().filter((m) => m.version <= version),
  );
  return db;
}

function seedNativeAssets3(db: Db) {
  db.prepare(
    "INSERT INTO assets (asset, asset_longname, divisible, block_index) VALUES ('MONA', NULL, 1, 0), ('XMP', NULL, 1, 0)",
  ).run();
}

describe("M4 tracked assets (replay)", () => {
  it("follows parse_issuance's branches", () => {
    const changes: Record<string, Json>[] = [
      { quantity: 1 },
      { quantity: 4 },
      { description: "new" },
      { transfer: true, issuer: "MOTHER" },
      { transfer: true, locked: true, issuer: "THIRD" },
    ];
    const rows = changes.map((o, i) => ({
      event_index: i,
      block_index: 100 + i,
      block_time: T0 + i,
      params: issuance("X", o),
    }));
    const v = replayTracked("X", rows);
    assert.deepEqual(
      v.map((x) => [x._change_type, x.owner, x.total_issued, x.locked, x.description]),
      [
        ["created", ADDR, 1n, false, ""],
        ["issued_more", ADDR, 5n, false, ""],
        ["changed_description", ADDR, 5n, false, "new"],
        ["transferred", "MOTHER", 5n, false, "new"],
        ["locked", "MOTHER", 5n, true, "new"],
      ],
    );
  });
});

describe("M4 methods", () => {
  function api() {
    const a = testApi([coreRoot()]);
    const db = a.ctx.db as Db;
    seedNativeAssets(db);
    history(db);
    return a;
  }
  async function call(a: ReturnType<typeof testApi>, method: string, params: unknown) {
    const r = await rpc(a, method, params);
    if (r.body.error !== undefined) throw new Error(JSON.stringify(r.body.error));
    return r.body.result as Json;
  }

  it("get_asset_history has the v9 shape", async () => {
    const a = api();
    const h = (await call(a, "get_asset_history", { asset: "REALCOIN" })) as Record<string, Json>[];
    const v9 = (fixture("cb_get_asset_history") as { result: Record<string, Json>[] }).result[0];
    assert.deepEqual(Object.keys(h[0] ?? {}).sort(), Object.keys(v9 ?? {}).sort());
    assert.deepEqual(
      h.map((x) => x.type),
      ["created", "issued_more", "changed_description", "transferred", "locked"],
    );
    assert.deepEqual(h[1], {
      type: "issued_more",
      at_block: 101,
      at_block_time: (T0 + DAY) * 1000,
      additional: 4,
      additional_normalized: 4,
      total_issued: 5,
      total_issued_normalized: 5,
    });
    assert.equal(h[3]?.prev_owner, ADDR);
    const rev = (await call(a, "get_asset_history", {
      asset: "REALCOIN",
      reverse: true,
    })) as Record<string, Json>[];
    assert.equal(rev[0]?.type, "locked");
    const bad = await rpc(a, "get_asset_history", { asset: "NOPE" });
    assert.match(JSON.stringify(bad.body.error), /Unrecognized asset/);
  });

  it("get_assets_info finds assets by name or longname", async () => {
    const a = api();
    const r = (await call(a, "get_assets_info", {
      assetsList: ["REALCOIN", "REALCOIN.SUB", "GROUP", "NOPE", "MONA"],
    })) as Record<string, Json>[];
    const v9 = (fixture("cb_get_assets_info") as { result: Record<string, Json>[] }).result[0];
    assert.deepEqual(Object.keys(r[0] ?? {}).sort(), Object.keys(v9 ?? {}).sort());
    assert.deepEqual(
      r.map((x) => [x.asset, x.owner, x.supply, x.locked]),
      [
        ["REALCOIN", "MOTHER", 5, true],
        ["A200", ADDR, 12345678901, false],
        ["MONA", null, (r[2] as Record<string, Json>).supply, false],
      ],
    );
  });

  it("get_owned_assets returns tracked documents with _history", async () => {
    const a = api();
    const mine = (await call(a, "get_owned_assets", { addresses: [ADDR] })) as Record<
      string,
      Json
    >[];
    assert.deepEqual(
      mine.map((x) => x.asset),
      ["A100", "A200"],
    );
    const nft = mine[0] as Record<string, Json>;
    assert.equal(nft.asset_longname, null);
    assert.equal(nft.assetgroup, "GROUP");
    assert.equal(nft.locked, true);
    assert.equal(mine[1]?.total_issued_normalized, 123.45679);
    const mother = (await call(a, "get_owned_assets", { addresses: ["MOTHER"] })) as Record<
      string,
      Json
    >[];
    assert.equal(mother.length, 1);
    assert.equal(mother[0]?._change_type, "locked");
    assert.equal(((mother[0]?._history ?? []) as Json[]).length, 4);
    const v9 = (fixture("cb_get_owned_assets") as { result: Record<string, Json>[] }).result[0];
    assert.deepEqual(Object.keys(mother[0] ?? {}).sort(), Object.keys(v9 ?? {}).sort());
  });

  it("get_assets_names_and_longnames lists XMP and MONA first", async () => {
    const a = api();
    const r = await call(a, "get_assets_names_and_longnames", {});
    assert.deepEqual(r, [
      { asset: "XMP", asset_longname: null },
      { asset: "MONA", asset_longname: null },
      { asset: "REALCOIN", asset_longname: null },
      { asset: "A100", asset_longname: null },
      { asset: "A200", asset_longname: "REALCOIN.SUB" },
    ]);
  });

  it("get_balance_history returns [ms, balance] in the window", async () => {
    const a = api();
    const r = await call(a, "get_balance_history", {
      asset: "REALCOIN",
      addresses: [ADDR, "NONE"],
      start_ts: T0 - 1,
      end_ts: T0 + 1,
    });
    assert.deepEqual(r, [
      { name: ADDR, data: [[T0 * 1000, 1]] },
      { name: "NONE", data: [] },
    ]);
    const bad = await rpc(a, "get_balance_history", { asset: "NOPE", addresses: [ADDR] });
    assert.match(JSON.stringify(bad.body.error), /Asset does not exist/);
    const notList = await rpc(a, "get_balance_history", { asset: "XMP", addresses: ADDR });
    assert.match(JSON.stringify(notList.body.error), /must be a list/);
  });

  it("get_transaction_stats counts inserts per UTC day and category", async () => {
    const a = api();
    const r = (await call(a, "get_transaction_stats", {
      start_ts: T0 - DAY,
      end_ts: T0 + 10 * DAY,
    })) as { name: string; data: [number, number][] }[];
    const day = (h: number) => Math.floor((T0 + (h - 100) * DAY) / DAY) * DAY * 1000;
    assert.deepEqual(r, [
      {
        // Monaparty's assetgroups insert (one per non-fungible issuance) was a v9 message
        name: "assetgroups",
        data: [
          [day(100), 0],
          [day(101), 0],
          [day(102), 0],
          [day(103), 1],
        ],
      },
      {
        name: "issuances",
        data: [
          [day(100), 1],
          [day(101), 2],
          [day(102), 2],
          [day(103), 3],
        ],
      },
    ]);
  });
});
