import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CoreClient, CoreError } from "../src/core-client/client.ts";
import { closedPort, FakeCore } from "./helpers/fake-core.ts";

const core = new FakeCore();
let client: CoreClient;

before(async () => {
  core.build(101, 103, "a", {
    102: [1, 2, 3, 4, 5].map((i) => ({
      event: "CREDIT",
      params: { address: "M1", asset: "XMP", quantity: 9223372036854775807n - BigInt(i) },
      tx_hash: `t${i}`,
    })),
  });
  client = new CoreClient(await core.start(), { pageSize: 2 });
});
after(() => core.stop());

test("info and blocks", async () => {
  const info = await client.getInfo();
  assert.equal(info.network, "regtest");
  assert.equal(info.counterparty_height, 103);
  const b = await client.getBlock(102);
  assert.equal(b?.previous_block_hash, (await client.getBlock(101))?.block_hash);
  assert.equal(await client.getBlock(999), null);
});

test("events are paginated and returned in ascending order with exact integers", async () => {
  const events = await client.getBlockEvents(102);
  assert.equal(events.length, 5);
  assert.deepEqual(
    events.map((e) => e.event_index),
    [...events.map((e) => e.event_index)].sort((a, b) => a - b),
  );
  assert.equal(events[0]?.params.quantity, 9223372036854775806n);
  assert.equal(events[4]?.params.quantity, 9223372036854775802n);
  assert.equal(core.requests.filter((r) => r.startsWith("/v2/blocks/102/events")).length, 3);
  assert.deepEqual(await client.getBlockEvents(101), []);
});

test("HTTP errors become CoreError", async () => {
  core.failNext = 1;
  await assert.rejects(client.getInfo(), (e) => e instanceof CoreError && e.status === 503);
  const dead = new CoreClient(`http://127.0.0.1:${await closedPort()}`, { timeoutMs: 2000 });
  await assert.rejects(
    dead.getInfo(),
    (e) => e instanceof CoreError && e.status === null && /ECONNREFUSED|timed out/.test(e.message),
  );
});
