import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { CoreClient } from "../src/core-client/client.ts";
import { type Db, lastBlock, openDb } from "../src/indexer/db.ts";
import { Indexer, IndexerError } from "../src/indexer/indexer.ts";
import { createLogger } from "../src/shared/log.ts";
import { closedPort, FakeCore } from "./helpers/fake-core.ts";

let core: FakeCore;
let db: Db;

const cfg = { network: "regtest" as const, pollIntervalMs: 10, startBlock: 101, maxReorgDepth: 10 };
const log = createLogger("silent", "test");

beforeEach(async () => {
  core = new FakeCore();
  db = openDb(":memory:");
});
afterEach(async () => {
  db.close();
  await core.stop();
});

async function indexer(): Promise<Indexer> {
  const ix = new Indexer(db, new CoreClient(core.url || (await core.start())), log, cfg);
  await ix.init();
  return ix;
}

async function drain(ix: Indexer): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < 100; i++) {
    const r = await ix.step();
    out.push(r);
    if (r === "caught_up") break;
  }
  return out;
}

const credit = (address: string, quantity: number) => ({
  event: "CREDIT",
  params: { address, asset: "XMP", quantity },
  tx_hash: null,
});

test("indexes from the start block to the tip", async () => {
  core.build(101, 105, "a", { 103: [credit("A", 5)] });
  const ix = await indexer();
  const steps = await drain(ix);
  assert.deepEqual(steps, ["indexed", "indexed", "indexed", "indexed", "indexed", "caught_up"]);
  assert.equal(lastBlock(db)?.block_index, 105);
  core.build(106, 106);
  assert.deepEqual(await drain(ix), ["indexed", "caught_up"]);
});

test("a reorganization rolls back to the common block and re-indexes the new branch", async () => {
  core.build(101, 105, "a", { 104: [credit("A", 5)], 105: [credit("A", 7)] });
  const ix = await indexer();
  await drain(ix);
  core.truncate(103);
  core.build(104, 106, "b", { 105: [credit("A", 1)] });
  const steps = await drain(ix);
  assert.equal(steps[0], "rolled_back");
  assert.equal(lastBlock(db)?.block_hash, core.blocks.get(106)?.block_hash);
  const bal = db
    .prepare("SELECT block_index, new_balance FROM balance_changes WHERE address = 'A'")
    .all();
  assert.deepEqual(bal, [{ block_index: 105, new_balance: 1 }]);
});

test("a shorter core chain (core rollback) is followed back", async () => {
  core.build(101, 105);
  const ix = await indexer();
  await drain(ix);
  core.truncate(103);
  core.build(104, 104, "c");
  await drain(ix);
  assert.equal(lastBlock(db)?.block_hash, core.blocks.get(104)?.block_hash);
});

test("network mismatch stops the indexer", async () => {
  core.network = "mainnet";
  await core.start();
  const ix = new Indexer(db, new CoreClient(core.url), log, cfg);
  await assert.rejects(ix.init(), IndexerError);
});

test("renumbered event_index on the stored tip asks for a reindex", async () => {
  core.build(101, 102, "a", { 102: [credit("A", 1)] });
  const ix = await indexer();
  await drain(ix);
  for (const e of core.events.get(102) ?? []) e.event_index += 1000;
  const again = new Indexer(db, new CoreClient(core.url), log, cfg);
  await assert.rejects(again.init(), /reindex/);
});

test("a missing start block is an error", async () => {
  core.build(101, 102);
  await core.start();
  const ix = new Indexer(db, new CoreClient(core.url), log, { ...cfg, startBlock: 50 });
  await ix.init();
  await assert.rejects(ix.step(), /MB_START_BLOCK/);
});

test("run() waits for an unreachable core instead of crashing", async () => {
  const ix = new Indexer(
    db,
    new CoreClient(`http://127.0.0.1:${await closedPort()}`, { timeoutMs: 500 }),
    log,
    cfg,
  );
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  await ix.run(ac.signal);
  assert.equal(lastBlock(db), null);
});
