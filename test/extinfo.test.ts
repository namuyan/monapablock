import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import type { CoreBlock, CoreEvent } from "../src/core-client/client.ts";
import { applyBlock, seedNativeAssets } from "../src/indexer/apply.ts";
import { type Db, loadMigrations, migrate, openDb } from "../src/indexer/db.ts";
import {
  fetchExtInfo,
  guardedGet,
  isBlockedAddress,
  type WebResult,
} from "../src/indexer/extinfo-fetch.ts";
import { extInfoDoc, isJsonUrl, sanitizeEliteness } from "../src/shared/extinfo.ts";
import type { Json } from "../src/shared/json.ts";
import { coreRoot, rpc, testApi } from "./helpers/api.ts";

let idx = 0;
function ev(event: string, params: Record<string, Json>): CoreEvent {
  return { event_index: ++idx, event, params, tx_hash: `t${idx}` };
}
function block(h: number): CoreBlock {
  return {
    block_index: h,
    block_hash: `h${h}`,
    block_time: 1_700_000_000 + h,
    previous_block_hash: `h${h - 1}`,
  };
}
function apply(db: Db, h: number, events: CoreEvent[]) {
  db.transaction(() => applyBlock(db, block(h), events))();
}
function iss(asset: string, o: Record<string, Json>): Record<string, Json> {
  return {
    asset,
    quantity: 0,
    divisible: false,
    issuer: "A",
    source: "A",
    transfer: false,
    locked: false,
    fungible: true,
    description: "",
    status: "valid",
    ...o,
  };
}
const URL1 = "https://example.com/info/x.json";

function chain(db: Db) {
  apply(db, 10, [ev("ASSET_ISSUANCE", iss("XINFO", { quantity: 1, description: URL1 }))]);
  apply(db, 11, [
    ev("ASSET_ISSUANCE", iss("XINFO", { quantity: 5, description: "not a url" })), // issued more
    ev("ASSET_ISSUANCE", iss("XINFO", { transfer: true, issuer: "B", description: "x" })),
    ev("ASSET_ISSUANCE", iss("PLAIN", { quantity: 1, description: "hello" })),
  ]);
}

describe("extended asset info: URLs", () => {
  it("follows util.is_valid_url(suffix='.json', allow_no_protocol=True)", () => {
    for (const u of [
      URL1,
      "myheart.blue/res/thanx.json",
      "http://1.2.3.4:8080/a.JSON",
      "ipfs://Qm/a",
    ]) {
      assert.equal(isJsonUrl(u), true, u);
    }
    for (const u of [
      "http://localhost/a.json",
      "http://127.0.0.1/a.json",
      "https://example.com/a.txt",
      '{"monacard":{"name":"x"}}',
      "",
      null,
    ]) {
      assert.equal(isJsonUrl(u), false, String(u));
    }
  });

  it("strips HTML and escapes like sanitize_eliteness", () => {
    assert.equal(sanitizeEliteness("<b>a</b> &amp; <i>b</i> 1 < 2"), "a &amp; b 1 &lt; 2");
  });

  it("refuses special addresses", () => {
    for (const a of [
      "127.0.0.1",
      "10.1.2.3",
      "192.168.0.5",
      "169.254.169.254",
      "::1",
      "::ffff:10.0.0.1",
      "fe80::1",
    ]) {
      assert.equal(isBlockedAddress(a), true, a);
    }
    assert.equal(isBlockedAddress("8.8.8.8"), false);
    assert.equal(isBlockedAddress("2001:4860:4860::8888"), false);
  });

  it("does not connect to localhost, even by name", async () => {
    const server = http.createServer((_q, r) => r.end('{"asset":"X"}'));
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    try {
      await assert.rejects(guardedGet(`http://127.0.0.1:${port}/a.json`), /refusing/);
      await assert.rejects(guardedGet(`http://localhost:${port}/a.json`), /refusing|ENOTFOUND/);
      await assert.rejects(guardedGet("file:///etc/passwd"), /unsupported/);
    } finally {
      server.close();
    }
  });
});

describe("extended asset info: indexing", () => {
  it("records the descriptions counterblock looks at", () => {
    const db = openDb(":memory:");
    seedNativeAssets(db);
    chain(db);
    const rows = db
      .prepare("SELECT asset, description FROM asset_descriptions ORDER BY event_index")
      .all();
    assert.deepEqual(rows, [
      { asset: "XINFO", description: URL1 },
      { asset: "PLAIN", description: "hello" },
    ]);
    assert.equal(extInfoDoc(db, "PLAIN"), null);
    assert.deepEqual(extInfoDoc(db, "XINFO"), {
      asset: "XINFO",
      info_url: URL1,
      info_status: "needfetch",
      fetch_info_retry: 0,
      info_data: {},
      errors: [],
    });
  });

  it("schema 6 builds the same rows from asset_history", () => {
    const db = openDb(":memory:");
    seedNativeAssets(db);
    chain(db);
    const old = new Database(":memory:");
    migrate(
      old,
      loadMigrations().filter((m) => m.version <= 5),
    );
    for (const row of db.prepare("SELECT * FROM asset_history").all() as Record<
      string,
      unknown
    >[]) {
      const cols = Object.keys(row);
      old
        .prepare(
          `INSERT INTO asset_history (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
        )
        .run(...Object.values(row));
    }
    migrate(old);
    const q = "SELECT * FROM asset_descriptions ORDER BY event_index";
    assert.deepEqual(old.prepare(q).all(), db.prepare(q).all());
  });
});

describe("extended asset info: fetching", () => {
  function setup() {
    const db = openDb(":memory:");
    seedNativeAssets(db);
    chain(db);
    return db;
  }
  const reply =
    (status: number, body: string) =>
    async (_u: string): Promise<WebResult> => ({ status, body: Buffer.from(body) });

  it("retries 3 times, then error", async () => {
    const db = setup();
    for (let i = 1; i <= 3; i++) {
      assert.equal(await fetchExtInfo(db, { ipfsApiUrl: null, get: reply(404, "") }), 1);
      const d = extInfoDoc(db, "XINFO");
      assert.equal(d?.fetch_info_retry, i);
      assert.equal(d?.info_status, i < 3 ? "needfetch" : "error");
      assert.deepEqual(d?.errors, ["Got non-successful response code of: 404"]);
    }
    assert.equal(await fetchExtInfo(db, { ipfsApiUrl: null, get: reply(404, "") }), 0);
  });

  it("validates and sanitizes the data", async () => {
    const db = setup();
    await fetchExtInfo(db, {
      ipfsApiUrl: null,
      get: reply(200, '{"asset":"XINFO","description":"<b>hi</b>","image":"https://e.com/i.png"}'),
    });
    const d = extInfoDoc(db, "XINFO");
    assert.equal(d?.info_status, "valid");
    assert.deepEqual(d?.info_data, {
      asset: "XINFO",
      description: "hi",
      image: "https://e.com/i.png",
      valid_image: null,
    });
  });

  it("marks wrong data invalid after 3 tries", async () => {
    const db = setup();
    const bad = reply(200, '{"asset":"OTHER","description":5}');
    for (let i = 0; i < 3; i++) await fetchExtInfo(db, { ipfsApiUrl: null, get: bad });
    const d = extInfoDoc(db, "XINFO");
    assert.equal(d?.info_status, "invalid");
    assert.deepEqual(d?.errors, [
      "5 is not of type 'string'",
      "asset field does not match asset name",
    ]);
  });

  it("starts over when the description is set again", async () => {
    const db = setup();
    await fetchExtInfo(db, { ipfsApiUrl: null, get: reply(500, "") });
    apply(db, 12, [ev("ASSET_ISSUANCE", iss("XINFO", { description: URL1, issuer: "B" }))]);
    assert.equal(extInfoDoc(db, "XINFO")?.fetch_info_retry, 0);
    apply(db, 13, [ev("ASSET_ISSUANCE", iss("XINFO", { description: "plain", issuer: "B" }))]);
    assert.equal(extInfoDoc(db, "XINFO"), null);
  });
});

describe("get_asset_extended_info", () => {
  it("returns the document or false", async () => {
    const a = testApi([coreRoot()]);
    const db = a.ctx.db as Db;
    seedNativeAssets(db);
    chain(db);
    assert.equal((await rpc(a, "get_asset_extended_info", { asset: "PLAIN" })).body.result, false);
    const r = (await rpc(a, "get_asset_extended_info", { asset: "XINFO" })).body.result as Record<
      string,
      Json
    >;
    assert.deepEqual(Object.keys(r).sort(), [
      "asset",
      "errors",
      "fetch_info_retry",
      "info_data",
      "info_status",
      "info_url",
    ]);
  });
});
