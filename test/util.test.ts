import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BlockCache } from "../src/api/context.ts";
import { splitCredentials } from "../src/api/upstreams.ts";
import { Lru, Semaphore } from "../src/shared/lru.ts";
import { fixed8, pyFloatStr } from "../src/shared/pyfmt.ts";

describe("pyFloatStr (Python str(float))", () => {
  it("matches Python's repr", () => {
    const cases: [number, string][] = [
      [0, "0.0"],
      [1, "1.0"],
      [0.05819199, "0.05819199"],
      [23632157852, "23632157852.0"],
      [1e-5, "1e-05"],
      [0.0001, "0.0001"],
      [1.5e-7, "1.5e-07"],
      [1e16, "1e+16"],
      [1234567890123456, "1234567890123456.0"],
      [-2.5, "-2.5"],
      [0.1 + 0.2, "0.30000000000000004"],
    ];
    for (const [x, s] of cases) assert.equal(pyFloatStr(x), s, String(x));
  });

  it("fixed8 is exact", () => {
    assert.equal(fixed8(119899000n), "1.19899000");
    assert.equal(fixed8(9223372036854775807n), "92233720368.54775807");
    assert.equal(fixed8(5n, false), "5.00000000");
  });
});

describe("Lru / Semaphore / BlockCache", () => {
  it("evicts the least recently used entry", () => {
    const l = new Lru<string, number>(2);
    l.set("a", 1);
    l.set("b", 2);
    l.get("a");
    l.set("c", 3);
    assert.equal(l.has("b"), false);
    assert.equal(l.get("a"), 1);
  });

  it("limits concurrency", async () => {
    const s = new Semaphore(2);
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        s.run(async () => {
          running++;
          peak = Math.max(peak, running);
          await new Promise((r) => setTimeout(r, 5));
          running--;
        }),
      ),
    );
    assert.equal(peak, 2);
  });

  it("BlockCache shares work and clears on a new block", async () => {
    let height = 1;
    let calls = 0;
    const c = new BlockCache(10, () => height);
    const f = async () => ++calls;
    assert.deepEqual(await Promise.all([c.get("k", f), c.get("k", f)]), [1, 1]);
    assert.equal(await c.get("k", f), 1);
    height = 2;
    assert.equal(await c.get("k", f), 2);
  });
});

describe("splitCredentials", () => {
  it("moves user:pass into a Basic header", () => {
    const r = splitCredentials("http://rpc:p%40ss@127.0.0.1:5130/");
    assert.equal(r.url, "http://127.0.0.1:5130");
    assert.equal(r.authorization, `Basic ${Buffer.from("rpc:p@ss").toString("base64")}`);
    assert.equal(splitCredentials("http://x:1").authorization, null);
  });
});
