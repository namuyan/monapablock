import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PEERS_MAX_AGE_MS } from "../src/api/health.ts";
import type { GuardState } from "../src/api/v9-guard.ts";
import { loadConfig } from "../src/shared/config.ts";
import { coreRoot, on, rpc, setPeers, testApi } from "./helpers/api.ts";

const SEND = "/v2/bitcoin/transactions";
const api = (env: Record<string, string> = {}) =>
  testApi([coreRoot(), on("core", SEND, { result: "ab" })], env);
type Api = ReturnType<typeof api>;

const post = (t: Api, url: string) =>
  t.app.inject({
    method: "POST",
    url,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: "signedhex=00",
  });
const get = (t: Api, url: string) => t.app.inject({ method: "GET", url });
const sent = (t: Api) => t.seen.filter((s) => s.startsWith(`POST core${SEND}`)).length;

describe("Monacoin Core without peers", () => {
  it("refuses to broadcast (nothing reaches core)", async () => {
    const t = api();
    setPeers(t.addrDb, 0);
    const r = await rpc(t, "broadcast_tx", { signed_tx_hex: "00" });
    assert.match(JSON.stringify(r.body.error), /no connection to the network/);
    for (const url of [SEND, `${SEND}/`, `${SEND}?verbose=true`]) {
      const res = await post(t, url);
      assert.equal(res.statusCode, 503, url);
      assert.match(JSON.parse(res.body).error, /was not sent/);
    }
    assert.equal(sent(t), 0);
  });

  it("broadcasts with peers, and when the number is unknown or stale", async () => {
    for (const prepare of [
      (t: Api) => setPeers(t.addrDb, 1),
      () => {},
      (t: Api) => setPeers(t.addrDb, 0, Date.now() - PEERS_MAX_AGE_MS - 1000),
    ]) {
      const t = api();
      prepare(t);
      assert.equal((await rpc(t, "broadcast_tx", { signed_tx_hex: "00" })).body.result, "ab");
      assert.equal((await post(t, SEND)).statusCode, 200);
      assert.equal(sent(t), 2);
    }
  });

  it("MB_MIN_PEERS=0 turns it off (the default on regtest)", async () => {
    const t = api({ MB_MIN_PEERS: "0" });
    setPeers(t.addrDb, 0);
    assert.equal((await post(t, SEND)).statusCode, 200);
    assert.equal((await get(t, "/healthz")).statusCode, 200);
    assert.equal(loadConfig({ MB_NETWORK: "regtest" }).minPeers, 0);
    assert.equal(loadConfig({}).minPeers, 1);
  });

  it("shows on /healthz, the status JSON and the front page", async () => {
    const t = api();
    setPeers(t.addrDb, 0);
    const h = await get(t, "/healthz");
    assert.equal(h.statusCode, 503);
    assert.equal(h.body, "Unhealthy");
    assert.equal(h.headers["x-monapablock-unhealthy"], "no_peers");
    assert.equal(JSON.parse((await get(t, "/api/")).body).monacoin_peers, 0);
    assert.match((await get(t, "/")).body, /接続数: .*切り離されています/);
    setPeers(t.addrDb, 4);
    assert.equal((await get(t, "/healthz")).body, "Healthy");
    assert.match((await get(t, "/")).body, /接続数: <span class="on">4</);
  });
});

describe("/healthz", () => {
  it("is unhealthy when the last block is old (mainnet: 60 min)", async () => {
    const t = api({ MB_TIP_MAX_AGE_MIN: "60" });
    const res = await get(t, "/healthz");
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["x-monapablock-unhealthy"], "stale_tip");
    assert.equal(loadConfig({}).tipMaxAgeMs, 3_600_000);
    assert.equal(loadConfig({ MB_NETWORK: "testnet4" }).tipMaxAgeMs, 0);
  });

  it("is unhealthy once v11 has been behind v9 for the grace", async () => {
    const t = api({ MB_V9_URL: "https://v9.example/_api" });
    const s: GuardState = {
      status: "behind",
      blocking: false,
      reason: "v11 is 700 blocks behind v9",
      v9Height: 1700,
      v11Height: 1000,
      matchedHeight: 1000,
      lastMatchAt: 1,
      since: 1,
      checkedAt: 1,
      mismatch: null,
    };
    t.ctx.v9Guard?.set(s);
    assert.equal((await get(t, "/healthz")).statusCode, 200);
    t.ctx.v9Guard?.set({ ...s, blocking: true });
    const res = await get(t, "/healthz");
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["x-monapablock-unhealthy"], "behind_v9");
    const root = (await get(t, "/")).body;
    assert.match(root, /v9 より遅れている。台帳を使う API を止めています/);
    assert.match(root, /v9 1700、このサーバー 1000/);
  });
});
