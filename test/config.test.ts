import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig, redactConfig } from "../src/shared/config.ts";

test("defaults depend on the network", () => {
  const main = loadConfig({});
  assert.equal(main.network, "mainnet");
  assert.equal(main.port, 4100);
  assert.match(main.dbPath, /monapablock\.db$/);
  const test4 = loadConfig({ MB_NETWORK: "testnet4" });
  assert.equal(test4.port, 14100);
  assert.match(test4.dbPath, /monapablock\.testnet4\.db$/);
});

test("invalid values are rejected", () => {
  assert.throws(() => loadConfig({ MB_NETWORK: "testnet3" }));
  assert.throws(() => loadConfig({ MB_PORT: "abc" }));
  assert.throws(() => loadConfig({ MB_TRUST_PROXY: "maybe" }));
});

test("lists and trailing slashes", () => {
  const c = loadConfig({ MB_QUOTE_ASSETS: "MONA, XMP", MB_CORE_URL: "http://127.0.0.1:5000/" });
  assert.deepEqual(c.quoteAssets, ["MONA", "XMP"]);
  assert.equal(c.coreUrl, "http://127.0.0.1:5000");
});

test("secrets are masked", () => {
  const c = redactConfig(loadConfig({ MB_BACKEND_RPC_URL: "http://user:secret@127.0.0.1:9402" }));
  assert.equal(c.backendRpcUrl, "http://***@127.0.0.1:9402");
});
