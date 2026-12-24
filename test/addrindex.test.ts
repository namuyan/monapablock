import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseBlock, reversed, sha256d } from "../src/addrindex/block.ts";
import { ADDR_APPLICATION_ID, AddrReader, openAddrDb } from "../src/addrindex/db.ts";
import {
  type AddrIndexConfig,
  AddrIndexError,
  AddrIndexer,
  PEERS_INTERVAL_MS,
} from "../src/addrindex/indexer.ts";
import type { JsonRpcClient } from "../src/api/upstreams.ts";
import { addressToScript, hash160, p2pkhScript, segwitDecode } from "../src/shared/address.ts";
import { createLogger } from "../src/shared/log.ts";

const PK = "030246ef906bbd2a74fdc496e1db2b7de290c0cb7f0ce407bb49efc976b5f2d026";
const ADDR = "MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi"; // P2PKH of PK
const SCRIPT_A = p2pkhScript(hash160(Buffer.from(PK, "hex")));
const SCRIPT_B = Buffer.from(`a914${"11".repeat(20)}87`, "hex"); // P2SH
const OP_RETURN = Buffer.from("6a03010203", "hex");

function varint(n: number): Buffer {
  if (n < 0xfd) return Buffer.from([n]);
  const b = Buffer.alloc(3);
  b[0] = 0xfd;
  b.writeUInt16LE(n, 1);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

function u64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}

interface In {
  txid: string;
  vout: number;
  scriptSig?: Buffer;
  witness?: Buffer[];
}

function push(b: Buffer): Buffer {
  return Buffer.concat([Buffer.from([b.length]), b]);
}

/** Serialize a transaction; returns the raw bytes and the txid (display hex). */
function tx(ins: In[], outs: [bigint, Buffer][]): { raw: Buffer; txid: string } {
  const body = Buffer.concat([
    varint(ins.length),
    ...ins.flatMap((i) => [
      reversed(Buffer.from(i.txid, "hex")),
      u32(i.vout),
      varint(i.scriptSig?.length ?? 0),
      i.scriptSig ?? Buffer.alloc(0),
      u32(0xffffffff),
    ]),
    varint(outs.length),
    ...outs.flatMap(([v, s]) => [u64(v), varint(s.length), s]),
  ]);
  const stripped = Buffer.concat([u32(1), body, u32(0)]);
  const txid = reversed(sha256d(stripped)).toString("hex");
  const segwit = ins.some((i) => i.witness);
  if (!segwit) return { raw: stripped, txid };
  const wit = ins.flatMap((i) => [
    varint(i.witness?.length ?? 0),
    ...(i.witness ?? []).flatMap((w) => [varint(w.length), w]),
  ]);
  return { raw: Buffer.concat([u32(1), Buffer.from([0, 1]), body, ...wit, u32(0)]), txid };
}

function coinbase(height: number, outs: [bigint, Buffer][]) {
  return tx([{ txid: "00".repeat(32), vout: 0xffffffff, scriptSig: u32(height) }], outs);
}

function block(prev: string, time: number, txs: Buffer[]): Buffer {
  return Buffer.concat([
    u32(1),
    reversed(Buffer.from(prev, "hex")),
    Buffer.alloc(32),
    u32(time),
    u32(0),
    u32(0),
    varint(txs.length),
    ...txs,
  ]);
}

/** Monacoin Core stand-in: a main chain plus every block ever seen (stale ones too). */
class FakeChain {
  main: { hash: string; raw: Buffer }[] = [];
  all = new Map<string, Buffer>();
  /** txid -> raw transaction; `lost` are listed by getrawmempool but cannot be fetched. */
  mempool = new Map<string, Buffer>();
  lost = new Set<string>();
  /** getnetworkinfo's connections; null: the call fails. */
  connections: number | null = 8;

  add(txs: Buffer[], tag = "") {
    const height = this.main.length;
    const prev = this.main.at(-1)?.hash ?? "00".repeat(32);
    const hash = sha256d(Buffer.from(`${height}:${tag}`)).toString("hex");
    const raw = block(prev, 1_700_000_000 + height, txs);
    this.main.push({ hash, raw });
    this.all.set(hash, raw);
    return hash;
  }

  truncate(height: number) {
    this.main = this.main.slice(0, height);
  }

  private answer(method: string, params: unknown[]): unknown {
    switch (method) {
      case "getblockchaininfo":
        return { chain: "main" };
      case "getnetworkinfo":
        if (this.connections === null) throw new Error("Monacoin Core is down");
        return { connections: this.connections };
      case "getblockcount":
        return this.main.length - 1;
      case "getblockhash":
        return this.main[params[0] as number]?.hash;
      case "getrawmempool":
        return [...this.mempool.keys(), ...this.lost];
      case "getrawtransaction": {
        const raw = this.mempool.get(params[0] as string);
        if (raw === undefined) throw new Error("No such mempool or blockchain transaction");
        return raw.toString("hex");
      }
      case "getblock":
      case "getblockheader": {
        const raw = this.all.get(params[0] as string);
        if (raw === undefined) throw new Error("Block not found"); // RPC -5
        return method === "getblock" ? raw.toString("hex") : { hash: params[0] };
      }
      default:
        throw new Error(method);
    }
  }

  rpc(): JsonRpcClient {
    return {
      call: async (m: string, p: unknown[]) => this.answer(m, p),
      batch: async (calls: [string, unknown[]][]) => calls.map(([m, p]) => this.answer(m, p)),
    } as unknown as JsonRpcClient;
  }
}

const CFG: AddrIndexConfig = {
  network: "mainnet",
  pollIntervalMs: 10,
  addrUndoBlocks: 10,
  addrHistory: 50,
  addrBatch: 2,
};

async function sync(ix: AddrIndexer) {
  for (let i = 0; i < 100 && (await ix.step()) > 0; i++);
}

function setup(cfg: Partial<AddrIndexConfig> = {}) {
  const chain = new FakeChain();
  const db = openAddrDb(":memory:");
  const ix = new AddrIndexer(db, chain.rpc(), createLogger("silent", "t"), { ...CFG, ...cfg });
  return { chain, db, ix, reader: new AddrReader(db) };
}

/** genesis pays A; block 1 spends it (P2PKH, revealing PK) to A, B and OP_RETURN; block 2 spends B. */
function buildChain(chain: FakeChain) {
  const cb0 = coinbase(0, [[5_000_000_000n, SCRIPT_A]]);
  chain.add([cb0.raw]);
  const sig = Buffer.concat([Buffer.from([0x30]), Buffer.alloc(70, 1)]);
  const spend = tx(
    [
      {
        txid: cb0.txid,
        vout: 0,
        scriptSig: Buffer.concat([push(sig), push(Buffer.from(PK, "hex"))]),
      },
    ],
    [
      [100_000_000n, SCRIPT_A],
      [4_000_000_000n, SCRIPT_B],
      [0n, OP_RETURN],
    ],
  );
  const cb1 = coinbase(1, [[1n, SCRIPT_B]]);
  chain.add([cb1.raw, spend.raw]);
  const spendB = tx(
    [{ txid: spend.txid, vout: 1, scriptSig: Buffer.from([0x51]) }],
    [[3_999_990_000n, SCRIPT_A]],
  );
  chain.add([coinbase(2, []).raw, spendB.raw]);
  return { cb0, cb1, spend, spendB };
}

describe("address helpers", () => {
  it("decodes Monacoin and segwit addresses to scripts", () => {
    assert.deepEqual(addressToScript(ADDR, "mainnet"), SCRIPT_A);
    assert.equal(addressToScript(`${ADDR.slice(0, -1)}j`, "mainnet"), null); // bad checksum
    assert.equal(addressToScript(ADDR, "testnet4"), null);
    const bip173 = segwitDecode("bc", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4");
    assert.equal(bip173?.version, 0);
    assert.equal(bip173?.program.toString("hex"), "751e76e8199196d454941c45d1b3a323f1433bd6");
    assert.equal(segwitDecode("mona", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"), null);
    assert.equal(
      addressToScript("mona1qw508d6qejxtdg4y5r3zarvary0c5xw7kg5lnx5", "mainnet")?.toString("hex"),
      "0014751e76e8199196d454941c45d1b3a323f1433bd6",
    );
  });

  it("parses segwit transactions and computes the stripped txid", () => {
    const plain = tx([{ txid: "ab".repeat(32), vout: 3 }], [[5n, SCRIPT_A]]);
    const wit = tx(
      [{ txid: "ab".repeat(32), vout: 3, witness: [Buffer.alloc(71), Buffer.from(PK, "hex")] }],
      [[5n, SCRIPT_A]],
    );
    assert.equal(plain.txid, wit.txid);
    const b = parseBlock(block("cd".repeat(32), 7, [plain.raw, wit.raw]));
    assert.equal(b.prev, "cd".repeat(32));
    assert.equal(b.time, 7);
    assert.equal(b.txs[1]?.txid.toString("hex"), wit.txid);
    assert.equal(b.txs[1]?.ins[0]?.witness.length, 2);
    assert.equal(b.txs[1]?.outs[0]?.value, 5n);
  });
});

describe("AddrIndexer", () => {
  it("builds UTXOs, history and public keys", async () => {
    const { chain, ix, reader } = setup();
    const { cb1, spend, spendB } = buildChain(chain);
    await ix.init();
    await sync(ix);
    assert.equal(reader.tip()?.height, 2);
    assert.deepEqual(
      reader.utxos(SCRIPT_A).map((u) => [u.txid, u.vout, u.value, u.height]),
      [
        [spend.txid, 0, 100_000_000, 1],
        [spendB.txid, 0, 3_999_990_000, 2],
      ],
    );
    assert.deepEqual(
      reader.utxos(SCRIPT_B).map((u) => u.txid),
      [cb1.txid],
    );
    assert.equal(reader.utxos(OP_RETURN).length, 0);
    assert.equal(reader.pubkey(SCRIPT_A), PK);
    const hist = reader.history(SCRIPT_B, 10);
    assert.deepEqual(hist[0], { txid: spendB.txid, height: 2 });
    assert.deepEqual(
      hist
        .slice(1)
        .map((h) => h.txid)
        .sort(),
      [cb1.txid, spend.txid].sort(),
    );
    assert.deepEqual(reader.block(2)?.block_time, 1_700_000_002);
  });

  it("rolls back a replaced block and restores what it spent", async () => {
    const { chain, ix, reader } = setup();
    const { spend } = buildChain(chain);
    await ix.init();
    await sync(ix);
    chain.truncate(2);
    chain.add([coinbase(2, [[7n, SCRIPT_A]]).raw], "fork");
    chain.add([coinbase(3, []).raw], "fork");
    await sync(ix);
    assert.equal(reader.tip()?.height, 3);
    assert.equal(reader.tip()?.hash, chain.main[3]?.hash);
    assert.ok(reader.utxos(SCRIPT_B).some((u) => u.txid === spend.txid && u.vout === 1));
    assert.deepEqual(
      reader.utxos(SCRIPT_A).map((u) => Number(u.value)),
      [100_000_000, 7],
    );
    assert.ok(reader.history(SCRIPT_B, 10).every((h) => h.height <= 1));
  });

  it("refuses a reorganization deeper than the undo window", async () => {
    const { chain, ix } = setup({ addrUndoBlocks: 10 });
    buildChain(chain);
    for (let h = 3; h < 20; h++) chain.add([coinbase(h, []).raw]);
    await ix.init();
    await sync(ix);
    chain.truncate(5);
    for (let h = 5; h < 21; h++) chain.add([coinbase(h, [[1n, SCRIPT_A]]).raw], "deep");
    await assert.rejects(sync(ix), AddrIndexError);
  });

  it("keeps only the newest transactions per script", async () => {
    const { chain, ix, reader } = setup({ addrHistory: 3 });
    for (let h = 0; h < 8; h++) chain.add([coinbase(h, [[1n, SCRIPT_A]]).raw]);
    await ix.init();
    await sync(ix);
    const hist = reader.history(SCRIPT_A, 100);
    assert.ok(hist.length >= 3 && hist.length <= 5);
    assert.equal(hist[0]?.height, 7);
    assert.equal(reader.utxos(SCRIPT_A).length, 8);
  });

  it("checks the network", async () => {
    const { ix } = setup({ network: "testnet4" });
    await assert.rejects(ix.init(), AddrIndexError);
  });

  it("mirrors the mempool for Esplora /utxo (allow_unconfirmed_inputs)", async () => {
    const { chain, db, ix, reader } = setup({ addrMempool: true });
    const { spend, spendB } = buildChain(chain);
    await ix.init();
    await sync(ix);
    const seq0 = reader.mempoolSeq();
    const confirmedA = reader.utxos(SCRIPT_A).map((u) => `${u.txid}:${u.vout}`);
    assert.deepEqual(confirmedA, [`${spend.txid}:0`, `${spendB.txid}:0`]);

    // A sends spend:0 to B with change to A; a child then spends that change
    const tx1 = tx(
      [{ txid: spend.txid, vout: 0, scriptSig: Buffer.from([0x51]) }],
      [
        [60_000_000n, SCRIPT_B],
        [39_990_000n, SCRIPT_A],
        [0n, OP_RETURN],
      ],
    );
    const tx2 = tx(
      [{ txid: tx1.txid, vout: 1, scriptSig: Buffer.from([0x51]) }],
      [[39_980_000n, SCRIPT_A]],
    );
    // the child first: a pass takes outputs before inputs
    chain.mempool.set(tx2.txid, tx2.raw);
    chain.mempool.set(tx1.txid, tx1.raw);
    chain.lost.add("ee".repeat(32)); // listed, then gone before it is fetched
    assert.deepEqual(await ix.syncMempool(), { added: 2, dropped: 0 });
    assert.notEqual(reader.mempoolSeq(), seq0);
    const withMempool = (script: Buffer) =>
      reader.utxos(script, true).map((u) => `${u.txid}:${u.vout}:${u.height}`);
    // spend:0 is spent, tx1's change is spent by tx2: only tx2's output is new
    assert.deepEqual(withMempool(SCRIPT_A), [`${spendB.txid}:0:2`, `${tx2.txid}:0:null`]);
    assert.ok(withMempool(SCRIPT_B).includes(`${tx1.txid}:0:null`));
    // insight's balances: confirmed + (received - spent in the mempool) = what /utxo shows
    const sum = (us: { value: number | bigint }[]) => us.reduce((a, u) => a + BigInt(u.value), 0n);
    for (const script of [SCRIPT_A, SCRIPT_B]) {
      const b = reader.mempoolBalance(script);
      assert.ok(b.any);
      assert.equal(
        sum(reader.utxos(script)) + b.received - b.spent,
        sum(reader.utxos(script, true)),
      );
    }
    assert.deepEqual(new Set(reader.mempoolTxids(SCRIPT_A)), new Set([tx1.txid, tx2.txid]));
    assert.deepEqual(reader.mempoolTxids(SCRIPT_B), [tx1.txid]);
    // without the mempool nothing changes (get_chain_address_info)
    assert.deepEqual(
      reader.utxos(SCRIPT_A).map((u) => `${u.txid}:${u.vout}`),
      confirmedA,
    );
    assert.deepEqual(await ix.syncMempool(), { added: 0, dropped: 0 });

    // tx1 is mined: its rows leave the mirror with the block, tx2 stays
    chain.mempool.delete(tx1.txid);
    chain.lost.clear();
    chain.add([coinbase(3, []).raw, tx1.raw]);
    await sync(ix);
    assert.deepEqual(withMempool(SCRIPT_A), [`${spendB.txid}:0:2`, `${tx2.txid}:0:null`]);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM mempool_tx").get() as { n: number }).n, 1);
    // tx2 is evicted: tx1's change (now confirmed) is unspent again
    chain.mempool.delete(tx2.txid);
    assert.deepEqual(await ix.syncMempool(), { added: 0, dropped: 1 });
    assert.deepEqual(withMempool(SCRIPT_A), [`${spendB.txid}:0:2`, `${tx1.txid}:1:3`]);
  });

  it("starts with an empty mempool mirror", async () => {
    const { chain, db, ix } = setup({ addrMempool: true });
    buildChain(chain);
    await ix.init();
    await sync(ix);
    const t = tx([{ txid: "ab".repeat(32), vout: 0 }], [[1n, SCRIPT_B]]);
    chain.mempool.set(t.txid, t.raw);
    await ix.syncMempool();
    const again = new AddrIndexer(db, chain.rpc(), createLogger("silent", "t"), CFG);
    await again.init();
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM mempool_out").get() as { n: number }).n, 0);
  });

  it("stops with a clear error when Monacoin Core's chain was replaced (25-2)", async () => {
    const { chain, db, ix } = setup();
    buildChain(chain);
    await ix.init();
    await sync(ix);
    // a regtest reset: the old blocks are gone, a new chain is taller
    chain.main = [];
    chain.all.clear();
    for (let h = 0; h < 6; h++) chain.add([coinbase(h, []).raw], "reset");
    await assert.rejects(sync(ix), /chain was replaced.*delete addrindex\.db/);
    // and at the next start, before any step
    const again = new AddrIndexer(db, chain.rpc(), createLogger("silent", "t"), CFG);
    await assert.rejects(again.init(), /chain was replaced/);
  });
});

it("utxo lookups need no sort", () => {
  const db = openAddrDb(":memory:");
  const plan = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT txid, vout, value, height FROM utxo WHERE script_key = ? ORDER BY height, txid, vout",
    )
    .all(Buffer.alloc(16)) as { detail: string }[];
  const text = plan.map((p) => p.detail).join(" | ");
  assert.match(text, /utxo_script_height/);
  assert.doesNotMatch(text, /TEMP B-TREE/);
});

it("a database from a development version is refused (readers too)", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const Database = (await import("better-sqlite3")).default;
  const dir = mkdtempSync(join(tmpdir(), "mb-addr-"));
  try {
    const file = join(dir, "addrindex.db");
    const fresh = openAddrDb(file);
    assert.equal(Number(fresh.pragma("application_id", { simple: true })), ADDR_APPLICATION_ID);
    fresh.close();
    assert.doesNotThrow(() => openAddrDb(file, { readonly: true }).close());
    const old = new Database(file);
    old.pragma("application_id = 0");
    old.pragma("user_version = 3");
    old.close();
    const dev = /development version of monapablock \(schema 3\); delete it/;
    assert.throws(() => openAddrDb(file), dev);
    assert.throws(() => openAddrDb(file, { readonly: true }), dev);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("syncPeers", () => {
  it("records Monacoin Core's connections for serve, at most every PEERS_INTERVAL_MS", async () => {
    const { chain, ix, reader } = setup();
    assert.equal(reader.peers(), null);
    let t = 1_000_000;
    await ix.syncPeers(t);
    assert.deepEqual(reader.peers(), { connections: 8, at: t });
    chain.connections = 0;
    await ix.syncPeers(t + 1);
    assert.equal(reader.peers()?.connections, 8, "not asked again yet");
    t += PEERS_INTERVAL_MS;
    await ix.syncPeers(t);
    assert.deepEqual(reader.peers(), { connections: 0, at: t });
    // a failure keeps the old record, which goes stale by its time
    chain.connections = null;
    await ix.syncPeers(t + PEERS_INTERVAL_MS);
    assert.deepEqual(reader.peers(), { connections: 0, at: t });
  });

  it("is part of the run loop", async () => {
    const { chain, ix, reader } = setup();
    buildChain(chain);
    chain.connections = 0;
    const stop = new AbortController();
    const running = ix.run(stop.signal);
    while (reader.peers() === null || reader.tip()?.height !== 2) {
      await new Promise((r) => setTimeout(r, 5));
    }
    stop.abort();
    await running;
    assert.equal(reader.peers()?.connections, 0);
  });
});
