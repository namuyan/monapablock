import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { AddrHandle } from "../src/addrindex/db.ts";
import { scriptToAsm } from "../src/esplora/script.ts";
import { openDb } from "../src/indexer/db.ts";
import { pubkeyToAddress } from "../src/shared/address.ts";
import {
  ADDR,
  addHistory,
  addMempoolTx,
  addUtxo,
  coreRoot,
  fixture,
  on,
  rpc,
  TIP,
  testApi,
} from "./helpers/api.ts";

describe("script disassembly (Esplora style)", () => {
  it("formats P2PKH, OP_RETURN and pushes like rust-bitcoin", () => {
    assert.equal(
      scriptToAsm("76a9141f7df9f17539c145cd6321292b87be686be95db088ac"),
      "OP_DUP OP_HASH160 OP_PUSHBYTES_20 1f7df9f17539c145cd6321292b87be686be95db0 OP_EQUALVERIFY OP_CHECKSIG",
    );
    assert.equal(scriptToAsm("6a03010203"), "OP_RETURN OP_PUSHBYTES_3 010203");
    assert.equal(scriptToAsm("0051"), "OP_0 OP_PUSHNUM_1");
    assert.equal(scriptToAsm("4c02abcd"), "OP_PUSHDATA1 abcd");
    assert.equal(scriptToAsm("05ab"), "<push past end>");
  });
});

describe("pubkeyToAddress", () => {
  it("derives the Monacoin P2PKH address", () => {
    assert.equal(
      pubkeyToAddress(
        "030246ef906bbd2a74fdc496e1db2b7de290c0cb7f0ce407bb49efc976b5f2d026",
        "mainnet",
      ),
      ADDR,
    );
    assert.equal(pubkeyToAddress("zz", "mainnet"), null);
  });
});

describe("Esplora adapter", () => {
  const btcTx = (fixture("v2_btc_tx") as Record<string, Record<string, unknown>>).result ?? {};
  const prevTxid = "9b04a688980f44c749dcab80d2e5c5d89682a789121c5e64cd858a1e2b10f781";
  const prevTx = {
    txid: prevTxid,
    confirmations: 10,
    vout: Array.from({ length: 7 }, (_, n) => ({
      n,
      value: n === 6 ? 300 : 0.1,
      scriptPubKey: {
        hex: "76a914287d7f3b6b5e0f0ab7a6d2a2a1d4b5f0e0b1c2d388ac",
        type: "pubkeyhash",
        addresses: [ADDR],
      },
    })),
  };

  it("serves /utxo with Esplora's status", async () => {
    const api = testApi([coreRoot()], {}, 2618003);
    addUtxo(api.addrDb, ADDR, {
      txid: "66f2a41ee7c14144ebdd72cc7850d364d6432d614596212565d003785cf82430",
      vout: 1,
      value: 5819199,
      height: 2618003,
    });
    const res = await api.app.inject({ method: "GET", url: `/esplora/address/${ADDR}/utxo` });
    assert.equal(res.statusCode, 200);
    const [u] = JSON.parse(res.body);
    assert.equal(u.txid, "66f2a41ee7c14144ebdd72cc7850d364d6432d614596212565d003785cf82430");
    assert.equal(u.value, 5819199);
    assert.equal(u.status.confirmed, true);
    assert.equal(u.status.block_height, 2618003);
    assert.equal(u.status.block_hash, "a0".padEnd(64, "0")); // from the address index
  });

  it("/utxo follows the mempool mirror (allow_unconfirmed_inputs)", async () => {
    const T = (c: string) => c.repeat(64);
    const run = async (env: Record<string, string>) => {
      const api = testApi([coreRoot()], env, 2618003);
      const db = api.addrDb;
      addUtxo(db, ADDR, { txid: T("1"), vout: 0, value: 1000, height: 2618000 });
      addUtxo(db, ADDR, { txid: T("2"), vout: 0, value: 2000, height: 2618001 });
      const get = async () =>
        (
          JSON.parse(
            (await api.app.inject({ method: "GET", url: `/esplora/address/${ADDR}/utxo` })).body,
          ) as { txid: string; status: { confirmed: boolean } }[]
        ).map((u) => `${u.txid.slice(0, 1)}:${u.status.confirmed}`);
      assert.deepEqual(await get(), ["1:true", "2:true"]);
      // what addrindex writes when a mempool transaction spends T(1):0 and pays ADDR
      const key = db
        .prepare("SELECT script_key FROM utxo WHERE txid = ?")
        .get(Buffer.from(T("1"), "hex")) as { script_key: Buffer };
      db.prepare("INSERT INTO mempool_out VALUES (?, 0, ?, 900)").run(
        Buffer.from(T("3"), "hex"),
        key.script_key,
      );
      db.prepare("INSERT INTO mempool_spent VALUES (?, 0, ?, ?)").run(
        Buffer.from(T("1"), "hex"),
        key.script_key,
        Buffer.from(T("3"), "hex"),
      );
      db.prepare("INSERT INTO meta VALUES ('mempool_seq', '7')").run();
      return get();
    };
    // the cached answer of the same block is not reused once the mirror changed
    assert.deepEqual(await run({}), ["2:true", "3:false"]);
    assert.deepEqual(await run({ MB_ADDR_MEMPOOL: "false" }), ["1:true", "2:true"]);
  });

  it("/txs puts the mempool transactions first; the cache follows each address", async () => {
    const T = (c: string) => c.repeat(64);
    const OTHER = "MRW5o6cGHHjFKJpq1ALfVuQwYzWWxD1HiE";
    const memTx = (txid: string, confirmations = 0) => ({
      txid,
      confirmations,
      vin: [{ txid: prevTxid, vout: 0, scriptSig: { hex: "" }, sequence: 4294967295 }],
      vout: [
        {
          n: 0,
          value: 0.05,
          scriptPubKey: { hex: "76a914", type: "pubkeyhash", addresses: [ADDR] },
        },
      ],
    });
    const api = testApi([
      coreRoot(),
      on("core", `/v2/bitcoin/transactions/${String(btcTx.txid)}`, { result: btcTx }),
      on("core", `/v2/bitcoin/transactions/${prevTxid}`, { result: prevTx }),
      on("core", `/v2/bitcoin/transactions/${T("a")}`, { result: memTx(T("a")) }),
      on("core", `/v2/bitcoin/transactions/${T("b")}`, { result: memTx(T("b")) }),
      // mined since the mirror was read: left to the confirmed page
      on("core", `/v2/bitcoin/transactions/${T("c")}`, { result: memTx(T("c"), 1) }),
    ]);
    const db = api.addrDb;
    addHistory(db, ADDR, String(btcTx.txid), TIP - 99);
    addMempoolTx(db, T("a"), { seen: 5, outs: [{ vout: 0, address: ADDR, value: 5_000_000 }] });
    addMempoolTx(db, T("c"), { seen: 6, outs: [{ vout: 0, address: ADDR, value: 5_000_000 }] });
    const get = async (url: string) => {
      const res = await api.app.inject({ method: "GET", url });
      return (JSON.parse(res.body) as { txid: string; status: { confirmed: boolean } }[]).map(
        (t) => `${t.txid.slice(0, 1)}:${t.status.confirmed}`,
      );
    };
    const confirmed = `${String(btcTx.txid).slice(0, 1)}:true`;
    assert.deepEqual(await get(`/esplora/address/${ADDR}/txs`), ["a:false", confirmed]);
    // /txs/chain stays confirmed only
    assert.deepEqual(await get(`/esplora/address/${ADDR}/txs/chain`), [confirmed]);

    const seen = () => api.seen.filter((s) => s.includes("/v2/bitcoin/transactions/")).length;
    const fetched = seen();
    await get(`/esplora/address/${ADDR}/txs`);
    assert.equal(seen(), fetched, "cached");
    // another address's mempool transaction keeps this address's entry
    addMempoolTx(db, T("d"), { seen: 7, outs: [{ vout: 0, address: OTHER, value: 1 }] });
    await get(`/esplora/address/${ADDR}/txs`);
    assert.equal(seen(), fetched, "still cached");
    // a new one of this address does not
    addMempoolTx(db, T("b"), { seen: 8, outs: [{ vout: 0, address: ADDR, value: 1 }] });
    assert.deepEqual(await get(`/esplora/address/${ADDR}/txs`), ["b:false", "a:false", confirmed]);
  });

  it("serves /txs with prevouts and asm that core's pubkey_from_tx can read", async () => {
    const api = testApi([
      coreRoot(),
      on("core", `/v2/bitcoin/transactions/${String(btcTx.txid)}`, { result: btcTx }),
      on("core", `/v2/bitcoin/transactions/${prevTxid}`, { result: prevTx }),
    ]);
    addHistory(api.addrDb, ADDR, String(btcTx.txid), TIP - 99);
    const res = await api.app.inject({ method: "GET", url: `/esplora/address/${ADDR}/txs` });
    assert.equal(res.statusCode, 200);
    const [t] = JSON.parse(res.body);
    assert.equal(t.txid, btcTx.txid);
    assert.equal(t.status.confirmed, true);
    assert.equal(t.status.block_height, TIP - 99);
    const vin = t.vin[0];
    assert.equal(vin.prevout.value, 30000000000);
    assert.equal(vin.prevout.scriptpubkey_type, "p2pkh");
    // electrs.py pubkey_from_tx: 4 items for P2PKH, the pubkey last
    const asm = vin.scriptsig_asm.split(" ");
    assert.equal(asm.length, 4);
    assert.equal(asm[3], "030246ef906bbd2a74fdc496e1db2b7de290c0cb7f0ce407bb49efc976b5f2d026");
    assert.equal(t.vout[0].scriptpubkey_type, "op_return");
    assert.ok(t.fee > 0);
  });

  it("rejects bad addresses and reports a missing address index", async () => {
    const api = testApi([coreRoot()]);
    for (const bad of ["a$b", "MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGj"]) {
      const r = await api.app.inject({ method: "GET", url: `/esplora/address/${bad}/utxo` });
      assert.equal(r.statusCode, 400);
    }
    api.ctx.addr = new AddrHandle("/nonexistent/addrindex.db");
    const res = await api.app.inject({ method: "GET", url: `/esplora/address/${ADDR}/utxo` });
    assert.equal(res.statusCode, 503);
  });
});

describe("serve without monapablock.db", () => {
  it("serves Esplora, answers JSON-RPC 503 until index creates the database", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mb-noindex-"));
    try {
      const api = testApi([coreRoot()], { MB_DATA_DIR: dir }, 2618003, {
        indexDbFromDisk: true,
      });
      addUtxo(api.addrDb, ADDR, { txid: "66".repeat(32), vout: 0, value: 1000, height: 2618003 });
      const utxo = await api.app.inject({ method: "GET", url: `/esplora/address/${ADDR}/utxo` });
      assert.equal(utxo.statusCode, 200);
      assert.equal(utxo.headers["access-control-allow-origin"], "*");
      const r = await rpc(api, "get_chain_block_height");
      assert.equal(r.status, 503);
      assert.match(
        String((r.body as { data: string }).data),
        /index is not available: .*does not exist/,
      );
      const status = await api.app.inject({ method: "GET", url: "/api/" });
      assert.equal(status.statusCode, 503);
      const root = await api.app.inject({ method: "GET", url: "/" });
      assert.match(root.body, /無効（index の DB 待ち）/);

      // index creates it: served from the next request (retry interval 0 in tests)
      const db = openDb(path.join(dir, "monapablock.db"));
      db.prepare(
        "INSERT INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count, first_event_index, last_event_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(TIP, "65d4".padEnd(64, "0"), null, 1796566303, 1, 1, 1);
      db.close();
      await new Promise((r) => setTimeout(r, 600)); // the tip is re-read every 0.5 s
      const s2 = await api.app.inject({ method: "GET", url: "/api/" });
      assert.equal(s2.statusCode, 200);
      api.ctx.indexDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("a database from a development version stays 503", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mb-noindex-"));
    try {
      const file = path.join(dir, "monapablock.db");
      const old = new Database(file);
      old.pragma("user_version = 11"); // application_id 0
      old.close();
      const api = testApi([coreRoot()], { MB_DATA_DIR: dir }, TIP, { indexDbFromDisk: true });
      const r = await rpc(api, "get_chain_block_height");
      assert.equal(r.status, 503);
      assert.match(
        String((r.body as { data: string }).data),
        /development version of monapablock \(schema 11\); delete it/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
