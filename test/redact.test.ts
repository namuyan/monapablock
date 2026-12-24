import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactText } from "../src/api/redact.ts";
import { CORE_NOTICE_MS, publicGuardState, V9Checker } from "../src/api/v9-guard.ts";
import { CoreClient } from "../src/core-client/client.ts";
import { createLogger } from "../src/shared/log.ts";
import { ADDR, coreRoot, rpc, testApi } from "./helpers/api.ts";

const TXID = "ab".repeat(32);
const LEAK = /10\.1\.2\.3|9402|abcdefghij|secret|http:/;

describe("redactText", () => {
  it("removes addresses in the shapes the upstream errors use", () => {
    for (const s of [
      "request to http://10.1.2.3:9402 failed: ECONNREFUSED",
      "Cannot communicate with Bitcoin Core at `http://XXXXXXXX@10.1.2.3:9402`. (server is set)",
      "HTTPConnectionPool(host='10.1.2.3', port=9402): Max retries exceeded with url: /",
      "connect ECONNREFUSED 10.1.2.3:9402",
      "connect to abcdefghijabcdefghijabcdefghijabcdefghijabcdefghijabcdef.onion:9402",
    ]) {
      const r = redactText(s);
      assert.doesNotMatch(r, LEAK, r);
      assert.match(r, /<upstream>/);
    }
    assert.equal(redactText("connect ::1:9402 x"), "connect <upstream> x");
    assert.equal(redactText("connect [fe80::1]:9402"), "connect <upstream>");
    assert.equal(redactText("/srv/x/a.db is gone", { dataDir: "/srv/x" }), "<data>/a.db is gone");
  });

  it("leaves ordinary messages alone", () => {
    for (const s of [
      `Invalid address: ${ADDR}`,
      "insufficient funds: 1.5 MONA (need 2.00054600)",
      "bad-txns-inputs-missingorspent; use /v2/blocks/<block_index>",
      `No such transaction ${TXID}`,
      "time 12:34:56, version 11.6.0",
    ]) {
      assert.equal(redactText(s), s);
    }
  });
});

describe("the public answers do not name the upstreams", () => {
  const down =
    "Cannot communicate with Bitcoin Core at `http://XXXXXXXX@10.1.2.3:9402`. (server is set)";

  it("/v2 errors, passed through or cached", async () => {
    const t = testApi([
      coreRoot(),
      (url) => (url.pathname === "/v2/" ? null : { status: 503, body: { error: down } }),
    ]);
    for (const url of [`/v2/bitcoin/transactions/${TXID}`, "/v2/blocks/last"]) {
      const res = await t.app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 503);
      assert.doesNotMatch(res.body, LEAK);
      assert.match(JSON.parse(res.body).error, /Cannot communicate/);
    }
    const r = await rpc(t, "broadcast_tx", { signed_tx_hex: "00" });
    assert.match(JSON.stringify(r.body.error), /Cannot communicate/);
    assert.doesNotMatch(JSON.stringify(r.body.error), LEAK);
  });

  it("the v9 guard's reason", async () => {
    let now = 0;
    const checker = new V9Checker({
      now: () => now,
      v9Url: "https://v9.example/_api",
      core: new CoreClient("http://10.1.2.3:9402", {
        fetch: (async () => {
          throw new Error("connect ECONNREFUSED 10.1.2.3:9402");
        }) as typeof fetch,
      }),
      depth: 1,
      errorGraceMs: 1,
      lagGraceMs: 1,
      behindGraceMs: 1,
      mismatchChecks: 1,
      mismatchMinMs: 0,
      timeoutMs: 1000,
      log: createLogger("silent", "t"),
    });
    await checker.check();
    now += CORE_NOTICE_MS;
    const s = await checker.check();
    assert.match(String(s.reason), LEAK, "the log keeps the full text");
    assert.doesNotMatch(String(publicGuardState(s).reason), LEAK);
  });
});
