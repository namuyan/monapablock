import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { expandHome, loadConfig, redactConfig } from "../src/shared/config.ts";

test("defaults depend on the network", () => {
  const home = os.homedir();
  const main = loadConfig({});
  assert.equal(main.network, "mainnet");
  assert.equal(main.port, 4130);
  assert.equal(main.coreUrl, "http://127.0.0.1:5030");
  assert.equal(main.dataDir, path.join(home, ".monapablock", "mainnet"));
  assert.equal(main.dbPath, path.join(home, ".monapablock", "mainnet", "monapablock.db"));
  const test4 = loadConfig({ MB_NETWORK: "testnet4" });
  assert.equal(test4.port, 14130);
  assert.equal(test4.coreUrl, "http://127.0.0.1:15030");
  assert.equal(test4.dataDir, path.join(home, ".monapablock", "testnet4"));
  const reg = loadConfig({ MB_NETWORK: "regtest" });
  assert.equal(reg.coreUrl, "http://127.0.0.1:24000");
  assert.equal(reg.port, 24200);
});

test("a leading ~ in MB_DATA_DIR is the home directory", () => {
  assert.equal(expandHome("~/x/y", "/h"), path.join("/h", "x/y"));
  assert.equal(expandHome("~", "/h"), "/h");
  assert.equal(expandHome("/abs/~x", "/h"), "/abs/~x");
  const c = loadConfig({ MB_DATA_DIR: "~/data" });
  assert.equal(c.dataDir, path.join(os.homedir(), "data"));
});

test("invalid values are rejected", () => {
  assert.throws(() => loadConfig({ MB_NETWORK: "testnet3" }));
  assert.throws(() => loadConfig({ MB_PORT: "abc" }));
  assert.throws(() => loadConfig({ MB_TRUST_PROXY: "maybe" }));
  assert.throws(() => loadConfig({ MB_TRUST_PROXY: "true" }), /none, xff, cf/);
});

test("MB_TRUST_PROXY", () => {
  assert.equal(loadConfig({}).trustProxy, "none");
  assert.equal(loadConfig({ MB_TRUST_PROXY: "xff" }).trustProxy, "xff");
  assert.equal(loadConfig({ MB_TRUST_PROXY: "CF" }).trustProxy, "cf");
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
