import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createContext, isCaughtUp, StateTracker } from "../src/api/context.ts";
import type { CoreClient, CoreInfo } from "../src/core-client/client.ts";
import { openDb } from "../src/indexer/db.ts";
import { loadConfig } from "../src/shared/config.ts";
import { createLogger } from "../src/shared/log.ts";
import { TIP } from "./helpers/api.ts";

const INFO: CoreInfo = {
  server_ready: true,
  network: "mainnet",
  version: "11.5.0",
  backend_height: TIP,
  counterparty_height: TIP,
};

function tipDb() {
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count, first_event_index, last_event_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(TIP, "65d4".padEnd(64, "0"), null, 1796566303, 1, 1, 1);
  return db;
}

/** A core whose /v2/ answer is decided by `next` (a value, an error, or a pending promise). */
function fakeCore() {
  const c = { next: (): Promise<CoreInfo> => Promise.resolve(INFO), calls: 0 };
  const core = {
    getInfo: () => {
      c.calls++;
      return c.next();
    },
  } as unknown as CoreClient;
  return { c, core };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("StateTracker when core is busy (load test 26-4)", () => {
  it("keeps core's last answer while checks fail, so it stays caught up", async () => {
    const db = tipDb();
    const { c, core } = fakeCore();
    const st = new StateTracker(() => db, core, { coreTtlMs: 0, staleMs: 60_000 });
    assert.equal(isCaughtUp(await st.snapshot()), true);
    c.next = () => Promise.reject(new Error("request to http://core failed: timed out"));
    await st.snapshot(); // starts the failing check
    await sleep(0);
    const s = await st.snapshot();
    assert.deepEqual(s.core, INFO);
    assert.match(String(s.coreError), /timed out/);
    assert.equal(typeof s.coreAgeMs, "number");
    assert.equal(isCaughtUp(s), true);
  });

  it("drops the last answer after staleMs (then not caught up)", async () => {
    const db = tipDb();
    const { c, core } = fakeCore();
    const st = new StateTracker(() => db, core, { coreTtlMs: 0, staleMs: 30 });
    await st.snapshot();
    c.next = () => Promise.reject(new Error("down"));
    await sleep(40);
    const s = await st.snapshot();
    assert.equal(s.core, null);
    assert.equal(s.coreAgeMs, null);
    assert.equal(isCaughtUp(s), false);
  });

  it("staleMs 0 keeps the old behaviour (a failed check means no core)", async () => {
    const db = tipDb();
    const { c, core } = fakeCore();
    const st = new StateTracker(() => db, core, { coreTtlMs: 0, staleMs: 0 });
    await st.snapshot();
    await sleep(2);
    c.next = () => Promise.reject(new Error("down"));
    await st.snapshot();
    await sleep(0);
    assert.equal((await st.snapshot()).core, null);
  });

  it("does not make requests wait for a slow check when it has an answer", async () => {
    const db = tipDb();
    const { c, core } = fakeCore();
    const st = new StateTracker(() => db, core, { coreTtlMs: 0 });
    await st.snapshot();
    let release: (v: CoreInfo) => void = () => {};
    c.next = () =>
      new Promise<CoreInfo>((r) => {
        release = r;
      });
    const t0 = performance.now();
    const s = await st.snapshot();
    assert.ok(performance.now() - t0 < 50);
    assert.deepEqual(s.core, INFO);
    // one check at a time
    await st.snapshot();
    assert.equal(c.calls, 2);
    release({ ...INFO, backend_height: TIP + 1 });
    await sleep(0);
    assert.equal((await st.snapshot()).core?.backend_height, TIP + 1);
  });

  it("waits for the first check (nothing to answer with yet)", async () => {
    const { c, core } = fakeCore();
    c.next = () => sleep(20).then(() => INFO);
    const st = new StateTracker(() => null, core, { coreTtlMs: 0 });
    assert.deepEqual((await st.snapshot()).core, INFO);
  });

  it("checks core outside the request queue (MB_CORE_CONCURRENCY)", async () => {
    const releases: (() => void)[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      if (url.pathname === "/v2/") {
        return new Response(JSON.stringify({ result: INFO }), {
          headers: { "content-type": "application/json" },
        });
      }
      // every other request to core hangs until released
      await new Promise<void>((r) => releases.push(r));
      return new Response('{"result": []}', { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const config = loadConfig({
      MB_NETWORK: "mainnet",
      MB_CORE_URL: "http://core",
      MB_DATA_DIR: "/nonexistent",
      MB_CORE_CONCURRENCY: "1",
      MB_WORKERS: "1",
    });
    const ctx = createContext(config, createLogger("silent", "test"), "0.0.0-test", {
      db: tipDb(),
      fetch: fetchImpl,
    });
    const busy = [ctx.core.get("/v2/blocks"), ctx.core.get("/v2/events")];
    await sleep(0);
    const s = await ctx.state.snapshot();
    assert.deepEqual(s.core, INFO);
    assert.equal(isCaughtUp(s), true);
    for (const r of releases) r();
    await sleep(0);
    for (const r of releases) r();
    await Promise.all(busy);
  });
});
