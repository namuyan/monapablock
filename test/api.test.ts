import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseJson } from "../src/shared/json.ts";
import {
  ADDR,
  addHistory,
  addMempoolTx,
  addPubkey,
  addUtxo,
  coreRoot,
  fixture,
  on,
  rpc,
  TIP,
  testApi,
} from "./helpers/api.ts";

describe("JSON-RPC framework (counterblock compatible)", () => {
  it("answers 525 while not caught up", async () => {
    const api = testApi([coreRoot(TIP + 5)]);
    const r = await rpc(api, "is_ready");
    assert.equal(r.status, 525);
    assert.deepEqual(r.body, {
      message: "Server error",
      data: "Server is not caught up. Please try again later.",
      code: -32000,
    });
  });

  it("returns counterblock's unwrapped Invalid Request for a missing id", async () => {
    const api = testApi([coreRoot()]);
    const res = await api.app.inject({
      method: "POST",
      url: "/api/",
      payload: '{"jsonrpc":"2.0","method":"is_ready","params":{}}',
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), JSON.parse(JSON.stringify(fixture("cb_err_no_id"))));
  });

  it("accepts params [] like counterblock but rejects non-empty arrays", async () => {
    const api = testApi([coreRoot()]);
    const ok = await rpc(api, "is_ready", []);
    assert.equal((ok.body.result as Record<string, unknown>).caught_up, true);
    const bad = await rpc(api, "is_ready", ["x"]);
    assert.equal(bad.body.code, -32600);
    assert.match(String(bad.body.data), /Arguments must be passed as a JSON object/);
  });

  it("reports unknown methods and bad params with JSON-RPC codes", async () => {
    const api = testApi([coreRoot()]);
    assert.deepEqual((await rpc(api, "no_such_method", {})).body, fixture("cb_no_such_method"));
    const r = await rpc(api, "get_chain_block_height", { foo: 1 });
    assert.equal((r.body.error as Record<string, unknown>).code, -32602);
  });

  it("returns Server error for removed methods", async () => {
    const api = testApi([coreRoot()]);
    const removed = await rpc(api, "get_preferences", { wallet_id: "x" });
    const err = removed.body.error as Record<string, Record<string, unknown>>;
    assert.equal(err.code, -32000);
    assert.match(String(err.data?.message), /removed/);
  });

  it("is_ready has counterblock's keys", async () => {
    const api = testApi([coreRoot()]);
    const r = await rpc(api, "is_ready", {});
    const cb = (fixture("cb_is_ready") as Record<string, Record<string, unknown>>).result ?? {};
    assert.deepEqual(Object.keys(r.body.result as object).sort(), Object.keys(cb).sort());
  });

  it("sets counterblock's CORS headers and answers OPTIONS with 204", async () => {
    const api = testApi([coreRoot()]);
    const res = await api.app.inject({ method: "OPTIONS", url: "/api" });
    assert.equal(res.statusCode, 204);
    assert.equal(res.headers["access-control-allow-origin"], "*");
    assert.equal(res.headers["access-control-allow-methods"], "GET, POST, OPTIONS");
  });
});

describe("status and health", () => {
  it("GET / returns counterblock's status keys", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/blocks/last", fixture("v2_blocks_last")),
      on("core", "/v2/events", fixture("v2_events")),
    ]);
    const res = await api.app.inject({ method: "GET", url: "/api" });
    assert.equal(res.statusCode, 200);
    const body = parseJson(res.body) as Record<string, unknown>;
    const cb = fixture("cb_status_get") as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), Object.keys(cb).sort());
    assert.equal(body.ERROR, null);
    assert.equal(body["counterparty-server_last_message_index"], 12553947);
  });

  it("GET / is 500 when core is down and /healthz follows the caught-up state", async () => {
    const down = testApi([]);
    assert.equal((await down.app.inject({ method: "GET", url: "/api" })).statusCode, 500);
    assert.equal((await down.app.inject({ method: "GET", url: "/healthz" })).body, "Unhealthy");
    const up = testApi([coreRoot()]);
    assert.equal((await up.app.inject({ method: "GET", url: "/healthz" })).body, "Healthy");
  });
});

describe("/v2 proxy", () => {
  it("forwards GET with status and headers", async () => {
    const api = testApi([
      coreRoot(),
      (url) =>
        url.pathname === "/v2/assets/XMP"
          ? {
              status: 200,
              body: { result: { asset: "XMP" } },
              headers: { "x-counterparty-height": "1" },
            }
          : null,
    ]);
    const res = await api.app.inject({ method: "GET", url: "/v2/assets/XMP?verbose=true" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-counterparty-height"], "1");
    assert.deepEqual(JSON.parse(res.body), { result: { asset: "XMP" } });
    assert.ok(api.seen.includes("GET core/v2/assets/XMP?verbose=true"));
  });

  it("allows POST only on the configured paths", async () => {
    const api = testApi([coreRoot(), on("core", "/v2/bitcoin/transactions", { result: "ab" })]);
    const ok = await api.app.inject({
      method: "POST",
      url: "/v2/bitcoin/transactions",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "signedhex=00",
    });
    assert.equal(ok.statusCode, 200);
    const denied = await api.app.inject({ method: "POST", url: "/v2/assets", payload: "x" });
    assert.equal(denied.statusCode, 405);
  });

  it("passes core's 404 through", async () => {
    const api = testApi([coreRoot()]);
    const res = await api.app.inject({ method: "GET", url: "/v2/no_such_route" });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(JSON.parse(res.body), fixture("v2_bad_route"));
  });
});

describe("proxy_to_counterpartyd", () => {
  it("is disabled unless MB_CORE_RPC_URL is set", async () => {
    const api = testApi([coreRoot()]);
    const r = await rpc(api, "proxy_to_counterpartyd", { method: "get_running_info", params: {} });
    assert.match(
      String((r.body.error as Record<string, Record<string, unknown>>).data?.message),
      /disabled/,
    );
  });

  it("forwards to the v1 RPC with Basic auth and refuses sql", async () => {
    let auth = "";
    const api = testApi(
      [
        coreRoot(),
        (url, init) => {
          if (url.host !== "core-rpc:5130") return null;
          auth = String((init?.headers as Record<string, string> | undefined)?.authorization);
          return { body: fixture("v1_running_info") };
        },
      ],
      { MB_CORE_RPC_URL: "http://rpc:rpc@core-rpc:5130" },
    );
    const r = await rpc(api, "proxy_to_counterpartyd", { method: "get_running_info", params: {} });
    assert.equal((r.body.result as Record<string, unknown>).version_major, 11);
    assert.equal(auth, `Basic ${Buffer.from("rpc:rpc").toString("base64")}`);
    const sql = await rpc(api, "proxy_to_counterpartyd", { method: "sql", params: {} });
    assert.equal(
      (sql.body.error as Record<string, Record<string, unknown>>).data?.message,
      "Invalid method",
    );
  });
});

describe("chain methods", () => {
  const txHash = "56a9cf4d73003457ddcc777eb7e33c6ad6a45675391e151c6be19d98d55e21f0";
  const btcTx = (fixture("v2_btc_tx") as Record<string, Record<string, unknown>>).result;

  it("get_optimal_fee_per_kb", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/bitcoin/estimatesmartfee", fixture("v2_btc_fee")),
    ]);
    const r = await rpc(api, "get_optimal_fee_per_kb", {});
    assert.deepEqual(r.body, fixture("cb_get_optimal_fee_per_kb"));
  });

  it("get_script_pub_key matches counterblock", async () => {
    const api = testApi([
      coreRoot(),
      on("core", `/v2/bitcoin/transactions/${txHash}`, fixture("v2_btc_tx")),
    ]);
    const r = await rpc(api, "get_script_pub_key", { tx_hash: txHash, vout_index: 0 });
    assert.deepEqual(r.body, fixture("cb_get_script_pub_key"));
  });

  it("get_chain_txns_status returns the real confirmation data", async () => {
    const api = testApi([
      coreRoot(),
      on("core", `/v2/bitcoin/transactions/${txHash}`, fixture("v2_btc_tx")),
    ]);
    const r = await rpc(api, "get_chain_txns_status", { txn_hashes: [txHash] });
    const [s] = r.body.result as Record<string, unknown>[];
    assert.equal(s?.tx_hash, txHash);
    assert.equal(s?.blockhash, btcTx?.blockhash);
    assert.equal(s?.confirmations, btcTx?.confirmations);
  });

  it("get_pubkey_for_address answers from the address index like counterblock", async () => {
    const api = testApi([coreRoot()]);
    addPubkey(
      api.addrDb,
      ADDR,
      "030246ef906bbd2a74fdc496e1db2b7de290c0cb7f0ce407bb49efc976b5f2d026",
    );
    const r = await rpc(api, "get_pubkey_for_address", { address: ADDR });
    assert.deepEqual(r.body, fixture("cb_get_pubkey_for_address"));
  });

  it("get_chain_address_info formats like counterblock", async () => {
    const utxos = fixture("ix_utxos") as Record<string, number | string>[];
    const api = testApi([coreRoot()]);
    for (const u of utxos) {
      addUtxo(api.addrDb, ADDR, {
        txid: String(u.txId),
        vout: Number(u.vout),
        value: Number(u.value),
        height: Number(u.height),
      });
    }
    addHistory(api.addrDb, ADDR, "aa".repeat(32), TIP - 5);
    addHistory(api.addrDb, ADDR, "bb".repeat(32), TIP - 1);
    const r = await rpc(api, "get_chain_address_info", { addresses: [ADDR] });
    const [info] = r.body.result as Record<string, Record<string, unknown>>[];
    const cb = (fixture("cb_get_chain_address_info") as Record<string, Record<string, unknown>[]>)
      .result?.[0];
    assert.deepEqual(Object.keys(info ?? {}).sort(), Object.keys(cb ?? {}).sort());
    assert.deepEqual(
      (info?.uxtos as unknown as unknown[] | undefined)?.[0],
      (cb?.uxtos as unknown as unknown[] | undefined)?.[0],
    );
    assert.equal(info?.info?.unconfirmedBalance, "0.0");
    assert.match(String(info?.info?.balanceSat), /^\d+\.0$/);
    assert.equal(info?.block_height, TIP);
    assert.deepEqual(info?.last_txns, ["bb".repeat(32), "aa".repeat(32)]);
  });

  it("get_chain_address_info sums satoshis exactly", async () => {
    const api = testApi([coreRoot()]);
    // 0.1 + 0.2 MONA: a float sum gives 0.30000000000000004 and "30000000.000000004"
    addUtxo(api.addrDb, ADDR, { txid: "c1".repeat(32), vout: 0, value: 10_000_000, height: TIP });
    addUtxo(api.addrDb, ADDR, { txid: "c2".repeat(32), vout: 0, value: 20_000_000, height: TIP });
    const r = await rpc(api, "get_chain_address_info", { addresses: [ADDR] });
    const [info] = r.body.result as Record<string, Record<string, unknown>>[];
    assert.equal(info?.info?.balance, 0.3);
    assert.equal(info?.info?.balanceSat, "30000000.0");
    assert.equal(info?.info?.unconfirmedBalance, "0.0");
    assert.equal(info?.info?.unconfirmedBalanceSat, "0.0");

    const empty = await rpc(testApi([coreRoot()]), "get_chain_address_info", {
      addresses: [ADDR],
    });
    const [none] = empty.body.result as Record<string, Record<string, unknown>>[];
    assert.equal(none?.info?.balance, 0);
    assert.equal(none?.info?.balanceSat, "0");
    assert.equal(none?.info?.unconfirmedBalanceSat, "0");
  });

  it("get_chain_address_info follows the mempool mirror", async () => {
    const T = (c: string) => c.repeat(64);
    const OTHER = "MRW5o6cGHHjFKJpq1ALfVuQwYzWWxD1HiE";
    const run = async (env: Record<string, string>) => {
      const api = testApi([coreRoot()], env);
      const db = api.addrDb;
      addUtxo(db, ADDR, { txid: T("1"), vout: 0, value: 100_000_000, height: TIP - 2 });
      addUtxo(db, ADDR, { txid: T("2"), vout: 0, value: 20_000_000, height: TIP - 1 });
      addHistory(db, ADDR, T("2"), TIP - 1);
      addHistory(db, ADDR, T("1"), TIP - 2);
      // tx3 spends T(1):0, pays 0.3 to OTHER and 0.69 back; tx4 spends that change and pays
      // 0.68 back; tx5 (seen last) pays 0.05 from OTHER
      addMempoolTx(db, T("3"), {
        seen: 10,
        outs: [
          { vout: 0, address: OTHER, value: 30_000_000 },
          { vout: 1, address: ADDR, value: 69_000_000 },
        ],
        spends: [{ txid: T("1"), vout: 0, address: ADDR }],
      });
      addMempoolTx(db, T("4"), {
        seen: 11,
        outs: [{ vout: 0, address: ADDR, value: 68_000_000 }],
        spends: [{ txid: T("3"), vout: 1, address: ADDR }],
      });
      addMempoolTx(db, T("5"), { seen: 12, outs: [{ vout: 0, address: ADDR, value: 5_000_000 }] });
      const r = await rpc(api, "get_chain_address_info", { addresses: [ADDR] });
      return (r.body.result as Record<string, Record<string, unknown>>[])[0] ?? {};
    };
    const info = await run({});
    // confirmed: 1.2 as before; unconfirmed: received 0.69 + 0.68 + 0.05, spent 1 + 0.69 (1.2 - 0.27 = 0.2 + 0.68 + 0.05)
    assert.equal(info.info?.balance, 1.2);
    assert.equal(info.info?.balanceSat, "120000000.0");
    assert.equal(info.info?.unconfirmedBalance, "-0.27");
    assert.equal(info.info?.unconfirmedBalanceSat, "-27000000.0");
    assert.deepEqual(
      (info.uxtos as unknown as { txid: string; confirmations: number }[]).map(
        (u) => `${u.txid.slice(0, 1)}:${u.confirmations}`,
      ),
      ["2:2", "4:0", "5:0"],
    );
    assert.deepEqual(info.last_txns, [T("5"), T("4"), T("3"), T("2"), T("1")]);

    const off = await run({ MB_ADDR_MEMPOOL: "false" });
    assert.equal(off.info?.unconfirmedBalanceSat, "0.0");
    assert.equal((off.uxtos as unknown as unknown[]).length, 2);
    assert.deepEqual(off.last_txns, [T("2"), T("1")]);
  });

  it("get_insight_block_info is unsupported", async () => {
    const api = testApi([coreRoot()]);
    const r = await rpc(api, "get_insight_block_info", { block_hash: "00" });
    assert.equal((r.body.error as Record<string, unknown>).code, -32000);
  });
});

describe("ledger methods", () => {
  it("get_burns requires address or block and formats quantities", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/addresses/MRW5o6cGHHjFKJpq1ALfVuQwYzWWxD1HiE/burns", fixture("v2_burns")),
    ]);
    const none = await rpc(api, "get_burns", { limit: 3 });
    assert.deepEqual(
      (none.body.error as Record<string, Record<string, unknown>>).data?.message,
      (fixture("cb_get_burns") as Record<string, Record<string, Record<string, unknown>>>).error
        ?.data?.message,
    );
    const r = await rpc(api, "get_burns", { address: "MRW5o6cGHHjFKJpq1ALfVuQwYzWWxD1HiE" });
    const res = r.body.result as { data: Record<string, unknown>[]; total: number };
    assert.equal(res.data[0]?.burned, "1.19899000");
    // normalize_quantity runs in counterblock's 8-significant-digit decimal context
    assert.equal(res.data[0]?.earned, "1199.52530000");
    assert.equal(res.data[0]?.timestamp, 1512354692);
  });

  it("get_dispenses swaps source/destination back to v9's meaning", async () => {
    const api = testApi([
      coreRoot(),
      on(
        "core",
        "/v2/addresses/MMzEeA1emN7iHV7enffVRa7ExLWsyNbKz2/dispenses/receives",
        fixture("v2_dispenses"),
      ),
    ]);
    const r = await rpc(api, "get_dispenses", { address: "MMzEeA1emN7iHV7enffVRa7ExLWsyNbKz2" });
    const d = (r.body.result as { data: Record<string, unknown>[] }).data[0];
    assert.equal(d?.source, "MMzEeA1emN7iHV7enffVRa7ExLWsyNbKz2");
    assert.equal(d?.destination, "MWynXxPCMgQNewxf2KD5XXdsRpMMRgVVWg");
    assert.equal(d?.must_give, 1);
    assert.equal(d?.btc_quantity, "5.00000000");
    assert.equal(d?.quantity, "1.00000000");
    assert.equal(d?.asset_longname, "KBYS.2026samui");
  });

  it("get_normalized_balances matches counterblock's rows", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/addresses/balances", fixture("v2_addrs_balances")),
      on("core", `/v2/addresses/${ADDR}/assets/owned`, { result: [], next_cursor: null }),
    ]);
    const r = await rpc(api, "get_normalized_balances", { addresses: [ADDR] });
    const rows = r.body.result as Record<string, unknown>[];
    const cb =
      (fixture("cb_get_normalized_balances") as Record<string, Record<string, unknown>[]>).result ??
      [];
    assert.deepEqual(rows[0], cb[0]);
    assert.deepEqual(rows[1], cb[1]);
  });
});

describe("protection of core (rate limit and /v2 cache)", () => {
  it("limits /v2 per IP, exempts loopback and leaves JSON-RPC alone", async () => {
    const api = testApi([coreRoot(), on("core", "/v2/assets", { result: [] })], {
      MB_RATE_LIMIT: "3",
      MB_CB_RATE_LIMIT: "0",
      MB_WORKERS: "1",
    });
    const get = (ip: string) =>
      api.app.inject({ method: "GET", url: "/v2/assets", remoteAddress: ip });
    for (let i = 0; i < 3; i++) assert.equal((await get("203.0.113.5")).statusCode, 200);
    const limited = await get("203.0.113.5");
    assert.equal(limited.statusCode, 429);
    assert.ok(Number(limited.headers["retry-after"]) > 0);
    assert.equal((await get("203.0.113.6")).statusCode, 200);
    for (let i = 0; i < 5; i++) assert.equal((await get("127.0.0.1")).statusCode, 200);
    for (let i = 0; i < 5; i++) {
      const r = await api.app.inject({
        method: "POST",
        url: "/api/",
        remoteAddress: "203.0.113.5",
        payload: '{"jsonrpc":"2.0","id":1,"method":"is_ready","params":{}}',
      });
      assert.equal(r.statusCode, 200);
    }
  });

  it("counts by the header that MB_TRUST_PROXY names", async () => {
    const env = { MB_RATE_LIMIT: "1", MB_CB_RATE_LIMIT: "0", MB_WORKERS: "1" };
    const routes = () => [coreRoot(), on("core", "/v2/assets", { result: [] })];
    const get = (api: ReturnType<typeof testApi>, headers: Record<string, string>) =>
      api.app.inject({ method: "GET", url: "/v2/assets", remoteAddress: "127.0.0.1", headers });
    const isReady = async (api: ReturnType<typeof testApi>, headers: Record<string, string>) => {
      const r = await api.app.inject({
        method: "POST",
        url: "/api/",
        remoteAddress: "127.0.0.1",
        headers,
        payload: '{"jsonrpc":"2.0","id":1,"method":"is_ready","params":{}}',
      });
      return JSON.parse(r.body).result.ip;
    };
    const xff = { "x-forwarded-for": "198.51.100.9, 203.0.113.1" };
    const cf = { "cf-connecting-ip": "2001:db8::1" };

    // none (default): the connection, so everyone behind a proxy is the exempt 127.0.0.1
    const none = testApi(routes(), env);
    for (let i = 0; i < 3; i++) assert.equal((await get(none, { ...xff, ...cf })).statusCode, 200);
    assert.equal(await isReady(none, xff), "127.0.0.1");

    // xff: the last entry (the one Caddy added); the client's own entries do not matter
    const x = testApi(routes(), { ...env, MB_TRUST_PROXY: "xff" });
    assert.equal(await isReady(x, xff), "203.0.113.1");
    assert.equal((await get(x, xff)).statusCode, 200);
    assert.equal((await get(x, { "x-forwarded-for": "1.2.3.4, 203.0.113.1" })).statusCode, 429);
    assert.equal((await get(x, cf)).statusCode, 200); // no X-Forwarded-For: 127.0.0.1
    assert.equal(await isReady(x, { "x-forwarded-for": "not-an-ip" }), "127.0.0.1");

    // cf: CF-Connecting-IP; X-Forwarded-For is ignored
    const c = testApi(routes(), { ...env, MB_TRUST_PROXY: "cf" });
    assert.equal(await isReady(c, { ...cf, ...xff }), "2001:db8::1");
    assert.equal((await get(c, cf)).statusCode, 200);
    assert.equal((await get(c, { ...cf, "x-forwarded-for": "198.51.100.10" })).statusCode, 429);
    assert.equal((await get(c, xff)).statusCode, 200); // no CF-Connecting-IP: 127.0.0.1
    assert.equal(await isReady(c, { "cf-connecting-ip": "1.2.3.4, 5.6.7.8" }), "127.0.0.1");
  });

  it("limits the counterblock JSON-RPC separately (MB_CB_RATE_LIMIT)", async () => {
    const api = testApi([coreRoot()], { MB_CB_RATE_LIMIT: "2", MB_WORKERS: "1" });
    const post = () =>
      api.app.inject({
        method: "POST",
        url: "/api/",
        remoteAddress: "203.0.113.7",
        payload: '{"jsonrpc":"2.0","id":1,"method":"is_ready","params":{}}',
      });
    assert.equal((await post()).statusCode, 200);
    assert.equal((await post()).statusCode, 200);
    const limited = await post();
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers["access-control-allow-origin"], "*");
    assert.deepEqual(JSON.parse(limited.body).error.code, -32000);
    // /v2 has its own count
    const v2 = await api.app.inject({ method: "GET", url: "/v2/", remoteAddress: "203.0.113.7" });
    assert.equal(v2.statusCode, 200);
  });

  it("MB_CORS_ALLOW_ORIGIN=none sends no CORS headers", async () => {
    const api = testApi([coreRoot()], { MB_CORS_ALLOW_ORIGIN: "none" });
    const r = await api.app.inject({ method: "GET", url: "/api/" });
    assert.equal(r.headers["access-control-allow-origin"], undefined);
  });

  it("splits the limit across workers", async () => {
    const api = testApi([coreRoot()], { MB_RATE_LIMIT: "30", MB_WORKERS: "3" });
    assert.equal(api.ctx.rateLimiter.limit, 10);
  });

  it("caches /v2 GETs until the next block but not mempool routes", async () => {
    const api = testApi([
      coreRoot(),
      on("core", "/v2/assets/XMP", { result: { asset: "XMP" } }),
      on("core", "/v2/mempool/events", { result: [] }),
    ]);
    const a = await api.app.inject({ method: "GET", url: "/v2/assets/XMP" });
    const b = await api.app.inject({ method: "GET", url: "/v2/assets/XMP" });
    assert.equal(a.headers["x-monapablock-cache"], "MISS");
    assert.equal(b.headers["x-monapablock-cache"], "HIT");
    assert.equal(b.body, a.body);
    assert.equal(api.seen.filter((s) => s.includes("/v2/assets/XMP")).length, 1);
    await api.app.inject({ method: "GET", url: "/v2/mempool/events" });
    await api.app.inject({ method: "GET", url: "/v2/mempool/events" });
    assert.equal(api.seen.filter((s) => s.includes("/v2/mempool/events")).length, 2);
  });

  it("serves JSON-RPC on /api and /api/ only", async () => {
    const api = testApi([coreRoot()]);
    assert.equal((await rpc(api, "is_ready", {}, "/api")).status, 200);
    assert.equal((await rpc(api, "is_ready", {}, "/api/")).status, 200);
    assert.equal((await rpc(api, "is_ready", {}, "/")).status, 404);
    assert.equal((await rpc(api, "is_ready", {}, "/_api")).status, 404);
  });
});
