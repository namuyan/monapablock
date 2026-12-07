import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AddrHandle } from "../src/addrindex/db.ts";
import { scriptToAsm } from "../src/esplora/script.ts";
import { pubkeyToAddress } from "../src/shared/address.ts";
import { ADDR, addHistory, addUtxo, coreRoot, fixture, on, TIP, testApi } from "./helpers/api.ts";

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
