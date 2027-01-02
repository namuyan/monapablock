import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CORE_NOTICE_MS,
  type GuardState,
  isGuardExempt,
  LAG_TOLERANCE_BLOCKS,
  V9_NOTICE_MS,
  V9Checker,
} from "../src/api/v9-guard.ts";
import type { CoreClient } from "../src/core-client/client.ts";
import { loadConfig } from "../src/shared/config.ts";
import { createLogger } from "../src/shared/log.ts";
import { coreRoot, on, rpc, testApi } from "./helpers/api.ts";

const H = 4192524;
const MIN = 60_000;

interface Block {
  block_index: number;
  block_hash: string;
  ledger_hash: string;
  txlist_hash: string;
}

const hex = (tag: string, i: number) => `${tag}${i}`.padEnd(64, "0");
const chain = (top: number, n = 20, tag = "") =>
  Array.from({ length: n }, (_, k) => top - n + 1 + k).map((i) => ({
    block_index: i,
    block_hash: hex(`b${tag}`, i),
    ledger_hash: hex("l", i),
    txlist_hash: hex("t", i),
  }));

/** v11 (core) and v9 (counterblock) whose blocks and answers the test changes between checks. */
function fixture() {
  const w = {
    v11: chain(H, 100),
    v9: chain(H),
    v9Down: false,
    v9Status: 200,
    v11Down: false,
    now: 1_000_000,
    v9Calls: [] as string[],
  };
  const core = {
    get: async (path: string, q: Record<string, unknown> = {}) => {
      if (w.v11Down) throw new Error("core down");
      const top = w.v11[w.v11.length - 1] as Block;
      if (path === "/v2/blocks/last") return top;
      const cursor = Number(q.cursor);
      return w.v11
        .filter((b) => b.block_index <= cursor)
        .reverse()
        .slice(0, Number(q.limit));
    },
  } as unknown as Pick<CoreClient, "get">;
  const v9Fetch = (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    w.v9Calls.push(req.params.method);
    if (w.v9Down) throw new Error("connect ECONNREFUSED");
    if (w.v9Status !== 200) return new Response("", { status: w.v9Status });
    let result: unknown;
    if (req.params.method === "get_running_info") {
      result = { last_block: w.v9[w.v9.length - 1] ?? null };
    } else {
      const want = new Set<number>(req.params.params.block_indexes);
      result = w.v9.filter((b) => want.has(b.block_index)).map((b) => ({ ...b, _messages: [] }));
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result }), { status: 200 });
  }) as typeof fetch;
  const checker = new V9Checker({
    v9Url: "https://v9.example/_api",
    core,
    depth: 10,
    errorGraceMs: 60 * MIN,
    lagGraceMs: 240 * MIN,
    behindGraceMs: 15 * MIN,
    mismatchChecks: 3,
    mismatchMinMs: 5 * MIN,
    timeoutMs: 1000,
    log: createLogger("silent", "test"),
    fetch: v9Fetch,
    now: () => w.now,
  });
  return { w, checker };
}

describe("V9Checker", () => {
  it("is ok when the newest blocks match (two requests to v9)", async () => {
    const { w, checker } = fixture();
    assert.equal(checker.state().status, "checking");
    const s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(s.blocking, false);
    assert.equal(s.matchedHeight, H);
    assert.deepEqual(w.v9Calls, ["get_running_info", "get_blocks"]);
  });

  it("stops after a mismatch seen in 3 checks over 5 min, and lifts once the blocks match again", async () => {
    const { w, checker } = fixture();
    await checker.check();
    const good = w.v9;
    // chained hashes: from block H-2 on, every block differs
    w.v9 = good.map((b) =>
      b.block_index >= H - 2 ? { ...b, ledger_hash: hex("x", b.block_index) } : b,
    );
    const step = async () => {
      const s = await checker.check();
      w.now += 1.5 * MIN; // MB_V9_INTERVAL_MS
      return s;
    };
    assert.equal((await step()).blocking, false, "0 min, 1 check");
    assert.equal((await step()).blocking, false, "1.5 min, 2 checks");
    // a failed check does not break the run
    w.v9Down = true;
    assert.equal((await step()).blocking, false);
    w.v9Down = false;
    assert.equal((await step()).blocking, false, "4.5 min, 3 checks: not 5 min yet");
    let s = await step();
    assert.equal(s.status, "mismatch", "6 min, 4 checks");
    assert.equal(s.blocking, true);
    assert.equal(s.mismatch?.block_index, H - 2);
    assert.equal(s.mismatch?.v9.ledger_hash, hex("x", H - 2));
    // v9 going away does not lift it
    w.v9Down = true;
    s = await checker.check();
    assert.equal(s.status, "mismatch");
    assert.equal(s.blocking, true);
    // fixed and reparsed
    w.v9Down = false;
    w.v9 = good;
    s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(s.blocking, false);
    assert.equal(s.mismatch, null);
  });

  it("does not stop for wrong answers that last a minute or two", async () => {
    const { w, checker } = fixture();
    await checker.check();
    const good = w.v9;
    const bad = good.map((b) => ({ ...b, txlist_hash: hex("y", b.block_index) }));
    for (let round = 0; round < 3; round++) {
      w.v9 = bad;
      assert.equal((await checker.check()).blocking, false);
      w.now += 1.5 * MIN;
      assert.equal((await checker.check()).blocking, false);
      w.now += 1.5 * MIN;
      w.v9 = good;
      assert.equal((await checker.check()).status, "ok");
      w.now += 1.5 * MIN;
    }
  });

  it("stops when v9 does not answer for the error grace (60 min)", async () => {
    const { w, checker } = fixture();
    await checker.check();
    w.v9Down = true;
    let s = await checker.check();
    assert.equal(s.status, "ok", "a moment is not shown");
    w.now += V9_NOTICE_MS;
    s = await checker.check();
    assert.equal(s.status, "unreachable");
    assert.equal(s.blocking, false);
    assert.match(String(s.reason), /ECONNREFUSED/);
    w.now += 59 * MIN - V9_NOTICE_MS;
    assert.equal((await checker.check()).blocking, false);
    w.now += 1 * MIN;
    s = await checker.check();
    assert.equal(s.blocking, true);
    w.v9Down = false;
    s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(s.blocking, false);
  });

  it("stops when v9 stays behind for the lag grace (240 min), not for a few blocks", async () => {
    const { w, checker } = fixture();
    w.v9 = chain(H - LAG_TOLERANCE_BLOCKS);
    assert.equal((await checker.check()).status, "ok");
    w.v9 = chain(H - 50);
    let s = await checker.check();
    assert.equal(s.status, "ok", "a moment is not shown");
    assert.equal(s.lastMatchAt, w.now, "the blocks v9 has are still compared");
    w.now += V9_NOTICE_MS;
    s = await checker.check();
    assert.equal(s.status, "lagging");
    assert.equal(s.blocking, false);
    assert.equal(s.lastMatchAt, w.now, "the blocks v9 has are still compared");
    assert.equal(s.matchedHeight, H - LAG_TOLERANCE_BLOCKS, "the highest match is kept");
    w.now += 240 * MIN - V9_NOTICE_MS;
    s = await checker.check();
    assert.equal(s.blocking, true);
    assert.match(String(s.reason), /50 blocks behind/);
  });

  it("waits while the block hashes differ (reorganization), and compares the blocks again", async () => {
    const { w, checker } = fixture();
    w.v9 = chain(H, 20, "other");
    await checker.check();
    w.now += V9_NOTICE_MS;
    let s = await checker.check();
    assert.equal(s.status, "lagging");
    assert.equal(s.blocking, false);
    assert.match(String(s.reason), /different block hashes/);
    // v9 followed the reorganization
    w.v9 = chain(H);
    s = await checker.check();
    assert.equal(s.status, "ok");
  });

  it("stops when v11 stays behind v9 (Monacoin Core cut off), although the old blocks match", async () => {
    const { w, checker } = fixture();
    await checker.check();
    let k = 0;
    // v11 stands still at H; v9 gets a block per check
    const step = async () => {
      w.now += 1.5 * MIN;
      w.v9 = chain(H + ++k);
      return checker.check();
    };
    for (let i = 0; i < LAG_TOLERANCE_BLOCKS; i++) assert.equal((await step()).status, "ok");
    let s = await step();
    assert.equal(s.status, "behind");
    assert.equal(s.blocking, false);
    assert.equal(s.matchedHeight, H, "the blocks are still compared");
    for (let i = 0; i < 9; i++) assert.equal((await step()).blocking, false, "13.5 min");
    s = await step();
    assert.equal(s.blocking, true, "15 min");
    assert.match(String(s.reason), /v11 is 14 blocks behind v9/);
    // neither v9 nor core going away lifts it
    w.v9Down = true;
    s = await checker.check();
    assert.equal(s.status, "behind");
    assert.equal(s.blocking, true);
    w.v11Down = true;
    s = await checker.check();
    assert.equal(s.blocking, true);
    w.now += CORE_NOTICE_MS;
    s = await checker.check();
    assert.equal(s.status, "core_unreachable");
    assert.equal(s.blocking, true);
    w.v9Down = false;
    w.v11Down = false;
    assert.equal((await checker.check()).blocking, true);
    // connected again and caught up
    w.v11 = chain(H + k, 100);
    s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(s.blocking, false);
  });

  it("is behind, not lagging, when v11 is left on another chain", async () => {
    const { w, checker } = fixture();
    w.v11 = chain(H, 100, "fork");
    w.v9 = chain(H + 10);
    const s = await checker.check();
    assert.equal(s.status, "behind");
    assert.equal(s.matchedHeight, null);
  });

  it("does not stay ok while core does not answer, and stops after the same grace", async () => {
    const { w, checker } = fixture();
    const before = await checker.check();
    w.v11Down = true;
    // a moment ("Counterparty not ready" while blocks come in) is not shown, only tried again soon
    let s = await checker.check();
    assert.equal(s, before);
    assert.equal(checker.coreFailing(), true);
    w.v11Down = false;
    assert.equal((await checker.check()).status, "ok");
    assert.equal(checker.coreFailing(), false);
    w.v11Down = true;
    await checker.check();
    w.now += CORE_NOTICE_MS;
    s = await checker.check();
    assert.equal(s.status, "core_unreachable");
    assert.equal(s.blocking, false);
    w.now += 15 * MIN - CORE_NOTICE_MS;
    s = await checker.check();
    assert.equal(s.blocking, true);
    w.v11Down = false;
    s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(s.blocking, false);
  });

  it("keeps a confirmed mismatch while core does not answer", async () => {
    const { w, checker } = fixture();
    w.v9 = w.v9.map((b) => ({ ...b, ledger_hash: hex("x", b.block_index) }));
    for (let i = 0; i < 5; i++) {
      await checker.check();
      w.now += 1.5 * MIN;
    }
    assert.equal(checker.state().status, "mismatch");
    w.v11Down = true;
    const s = await checker.check();
    assert.equal(s.status, "mismatch");
    assert.equal(s.blocking, true);
  });

  it("does not show a moment of v9 answering 525 (busy, blocks in a row), and adds no checks", async () => {
    const { w, checker } = fixture();
    await checker.check();
    w.v9Status = 525;
    w.now += 1.5 * MIN;
    let s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(checker.coreFailing(), false, "checked again after the usual interval");
    w.v9Status = 200;
    w.now += 1.5 * MIN;
    s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(s.blocking, false);
    // a 525 that lasts is shown, and the error grace counts from its first sight
    w.v9Status = 525;
    await checker.check();
    w.now += V9_NOTICE_MS;
    s = await checker.check();
    assert.equal(s.status, "unreachable");
    assert.match(String(s.reason), /525/);
  });

  it("compares up to v11's tip when v9 is ahead", async () => {
    const { w, checker } = fixture();
    w.v9 = chain(H + 2);
    const s = await checker.check();
    assert.equal(s.status, "ok");
    assert.equal(s.matchedHeight, H);
  });
});

describe("isGuardExempt", () => {
  it("leaves the paths that do not read the ledger alone", () => {
    for (const p of [
      "/",
      "/robots.txt",
      "/healthz",
      "/api/upload_image",
      "/ui",
      "/ui/",
      "/ui/index.html",
      "/ipfs/bafyabc",
      "/thumb/bafyabc.webp",
      "/esplora/address/MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi/utxo",
      "/v2/bitcoin/transactions",
      "/v2/bitcoin/estimatesmartfee?conf_target=2",
      "/v2",
      "/v2/",
      "/v2/addresses/MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi/compose/send?destination=M1&asset=MONA&quantity=1",
    ]) {
      assert.equal(isGuardExempt(p), true, p);
    }
  });

  it("guards the ledger APIs, also behind dot segments", () => {
    for (const p of [
      "/api",
      "/api/",
      "/_api",
      "/v2/blocks",
      "/v2/assets/XMP/balances",
      "/v2/bitcoin/../assets/XMP",
      "/v2/bitcoin/%2e%2e/assets/XMP",
      "/ipfs/../v2/assets",
      "/v2/bitcoinx",
      "/v2/addresses/M1/compose/send?asset=XMP&quantity=1",
      "/v2/addresses/M1/compose/send?asset=MONA&asset=XMP",
      "/v2/addresses/M1/compose/send?asset=mona",
      "/v2/addresses/M1/compose/send",
      "/v2/addresses/M1/compose/issuance?asset=MONA",
      "/v2/addresses/M1/compose/send/../order?asset=MONA",
    ]) {
      assert.equal(isGuardExempt(p), false, p);
    }
  });
});

const BLOCKING: GuardState = {
  status: "mismatch",
  blocking: true,
  reason: "the ledger of v11 differs from v9 at block 1",
  v9Height: H,
  v11Height: H,
  matchedHeight: H - 3,
  lastMatchAt: 1_000_000,
  since: 1_000_000,
  checkedAt: 1_000_000,
  mismatch: null,
};

function api(state: GuardState | null) {
  const t = testApi(
    [
      coreRoot(),
      on("core", "/v2/blocks", { result: [] }),
      on("core", "/v2/bitcoin/estimatesmartfee", { result: 1000 }),
      on("core", "/v2/blocks/last", { result: { block_index: 1 } }),
      on("core", "/v2/events", { result: [] }),
    ],
    { MB_V9_URL: "https://v9.example/_api" },
  );
  if (state) t.ctx.v9Guard?.set(state);
  return t;
}

describe("v9 guard in serve", () => {
  it("is off without MB_V9_URL", () => {
    const t = testApi([coreRoot()]);
    assert.equal(t.ctx.v9Guard, null);
    assert.equal(loadConfig({}).v9Url, null);
  });

  it("answers 503 on the JSON-RPC and /v2 while it blocks", async () => {
    const t = api(BLOCKING);
    const r = await rpc(t, "get_normalized_balances", { addresses: ["M1"] });
    assert.equal(r.status, 503);
    const err = r.body.error as Record<string, unknown>;
    assert.match(String(err.message), /v9 reference check/);
    assert.equal(r.res.headers["x-monapablock-v9-guard"], "mismatch");
    const v2 = await t.app.inject({ method: "GET", url: "/v2/blocks" });
    assert.equal(v2.statusCode, 503);
    assert.equal(JSON.parse(v2.body).v9_guard.status, "mismatch");
  });

  it("keeps the exempt paths working while it blocks", async () => {
    const t = api(BLOCKING);
    for (const url of ["/healthz", "/", "/robots.txt", "/v2/bitcoin/estimatesmartfee"]) {
      const res = await t.app.inject({ method: "GET", url });
      assert.notEqual(res.statusCode, 503, url);
    }
    const pre = await t.app.inject({ method: "OPTIONS", url: "/v2/blocks" });
    assert.equal(pre.statusCode, 204);
    const root = await t.app.inject({ method: "GET", url: "/" });
    assert.match(root.body, /台帳が v9 と違う。台帳を使う API を止めています/);
  });

  it("keeps the Monacoin-only JSON-RPC methods working while it blocks", async () => {
    const t = api(BLOCKING);
    const ok = await rpc(t, "is_ready");
    assert.notEqual(ok.status, 503);
    const fee = await rpc(t, "get_optimal_fee_per_kb");
    assert.notEqual(fee.status, 503);
    const ledger = await rpc(t, "get_normalized_balances", { addresses: ["M1"] });
    assert.equal(ledger.status, 503);
    const v2 = await t.app.inject({ method: "GET", url: "/v2/" });
    assert.notEqual(v2.statusCode, 503);
  });

  it("puts the reason in the status JSON (GET /api: 503)", async () => {
    const t = api(BLOCKING);
    const res = await t.app.inject({ method: "GET", url: "/api/" });
    assert.equal(res.statusCode, 503);
    const body = JSON.parse(res.body);
    assert.equal(body.ERROR, "v9_reference_mismatch");
    assert.equal(body.v9_guard.matched_height, H - 3);
  });

  it("lets everything through while it does not block", async () => {
    const t = api({ ...BLOCKING, status: "lagging", blocking: false });
    assert.equal((await rpc(t, "is_ready")).status, 200);
    const v2 = await t.app.inject({ method: "GET", url: "/v2/blocks" });
    assert.equal(v2.statusCode, 200);
    const res = await t.app.inject({ method: "GET", url: "/api/" });
    assert.equal(JSON.parse(res.body).v9_guard.status, "lagging");
  });
});
