import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildMethods, DEPRECATED_METHODS } from "../src/api/methods/index.ts";
import { MonapaClient } from "../ui/lib/client.js";
import { classifyInput, groupDigits, normalizeQuantity } from "../ui/lib/format.js";
import { parseJson, stringifyJson } from "../ui/lib/json.js";
import { byUpdate, pairKey, pairUpdates } from "../ui/lib/markets.js";
import { ipfsUrl, parseMonacard } from "../ui/lib/monacard.js";
import { RPC_METHODS } from "../ui/lib/rpc-methods.js";
import { coreRoot, testApi } from "./helpers/api.ts";

describe("ui/lib", () => {
  it("keeps large integers exact", () => {
    const v = parseJson('{"q": 9223372036854775807, "s": 1, "f": 1.5}') as Record<string, unknown>;
    assert.equal(v.q, 9223372036854775807n);
    assert.equal(v.s, 1);
    assert.equal(stringifyJson(v), '{"q":9223372036854775807,"s":1,"f":1.5}');
  });

  it("normalizes quantities exactly", () => {
    assert.equal(normalizeQuantity(123456789n, true), "1.23456789");
    assert.equal(normalizeQuantity("100000000", true), "1");
    assert.equal(normalizeQuantity(9223372036854775807n, true), "92233720368.54775807");
    assert.equal(normalizeQuantity(-5n, true), "-0.00000005");
    assert.equal(normalizeQuantity(50, false), "50");
    assert.equal(groupDigits("1234567.125"), "1,234,567.125");
    assert.equal(groupDigits(0.1), "0.1");
  });

  it("classifies search input", () => {
    assert.equal(classifyInput("MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi").type, "address");
    assert.equal(classifyInput("ab".repeat(32)).type, "tx");
    assert.deepEqual(classifyInput("xmp / mona"), { type: "pair", value: "XMP", value2: "MONA" });
    assert.deepEqual(classifyInput("damp"), { type: "asset", value: "DAMP" });
    assert.deepEqual(classifyInput("monacute.Abc"), { type: "asset", value: "MONACUTE.Abc" });
  });

  it("reads Monacards", () => {
    const c = parseMonacard('{"monacard":{"name":"n","cid":"Qmx","ver":2}}');
    assert.deepEqual(c, { name: "n", owner: null, desc: null, tag: null, cid: "Qmx", ver: "2" });
    assert.equal(parseMonacard("hello"), null);
    assert.equal(ipfsUrl(`Qm${"a".repeat(44)}`, "/ipfs/"), `/ipfs/Qm${"a".repeat(44)}`);
    assert.equal(ipfsUrl("../x", "/ipfs/"), null);
    assert.equal(ipfsUrl(`Qm${"a".repeat(44)}`, null), null);
  });

  it("MonapaClient reports each kind of failure", async () => {
    const t = testApi([coreRoot()]);
    const f = (async (input: string, init?: RequestInit) => {
      const url = new URL(input, "http://x");
      const res = await t.app.inject({
        method: (init?.method ?? "GET") as "GET",
        url: url.pathname + url.search,
        headers: { "content-type": "application/json" },
        payload: init?.body as string | undefined,
      });
      return new Response(res.body, {
        status: res.statusCode,
        headers: res.headers as Record<string, string>,
      });
    }) as typeof fetch;
    const seen: unknown[] = [];
    const api = new MonapaClient({
      base: "http://x",
      fetch: f,
      onRequest: (r: unknown) => seen.push(r),
    });
    assert.equal((await api.rpc("is_ready")).caught_up, true);
    await assert.rejects(api.rpc("no_such_method"), { kind: "rpc", code: -32601 });
    await assert.rejects(
      api.rpc("get_assets_info", { assetsList: "x" }),
      (e: Error & { kind: string; code: number }) => {
        return e.kind === "rpc" && e.code === -32000 && e.message.length > 0;
      },
    );
    await assert.rejects(api.v2("/nope"), { kind: "http", status: 404 });
    const bad = new MonapaClient({
      fetch: (async () => {
        throw new TypeError("offline");
      }) as typeof fetch,
    });
    await assert.rejects(bad.rpc("is_ready"), { kind: "network" });
    assert.ok(seen.length >= 8);
    assert.match(
      MonapaClient.curl({ method: "GET", url: "http://x/v2/" } as never),
      /^curl 'http:\/\/x\/v2\/'$/,
    );
  });
});

describe("ui/lib/rpc-methods (API console)", () => {
  it("lists every method the server answers, with its parameters in order", () => {
    const served = [...buildMethods()].filter(
      ([n]) => !(DEPRECATED_METHODS as readonly string[]).includes(n),
    );
    assert.deepEqual(Object.keys(RPC_METHODS).sort(), served.map(([n]) => n).sort());
    for (const [name, def] of served) {
      const doc = RPC_METHODS[name as keyof typeof RPC_METHODS];
      assert.deepEqual(
        doc.args.map((a) => a.name),
        def.params,
        name,
      );
      assert.deepEqual(
        doc.args.filter((a) => a.required).map((a) => a.name),
        [...(def.required ?? [])],
        name,
      );
      assert.ok(doc.description, name);
    }
  });
});

describe("ui/lib/markets (order of the market list)", () => {
  it("puts pairs with a recent order or match first, newest first", () => {
    const msgs = [
      {
        _category: "orders",
        _command: "insert",
        _message_index: 1,
        give_asset: "MPYEN",
        get_asset: "MONANA",
        _block_time: 1000,
      },
      { _category: "credits", _command: "insert", _message_index: 2, asset: "XMP" },
      {
        _category: "order_matches",
        _command: "insert",
        _message_index: 3,
        forward_asset: "XMP",
        backward_asset: "DAMP",
        _block_time: 2000,
      },
      {
        _category: "orders",
        _command: "update",
        _message_index: 4,
        give_asset: "XMP",
        get_asset: "FOO",
      },
    ];
    const updates = pairUpdates(msgs);
    assert.deepEqual([...updates.keys()], [pairKey("MONANA", "MPYEN"), pairKey("DAMP", "XMP")]);
    const list = [
      { base_asset: "AAA", quote_asset: "XMP" },
      { base_asset: "MONANA", quote_asset: "MPYEN" },
      { base_asset: "BBB", quote_asset: "XMP" },
      { base_asset: "DAMP", quote_asset: "XMP" },
    ];
    assert.deepEqual(
      byUpdate(list, updates).map((m) => m.base_asset),
      ["DAMP", "MONANA", "AAA", "BBB"],
    );
    assert.deepEqual(byUpdate(list, pairUpdates(null)), list);
  });
});

describe("ui serving", () => {
  it("serves the files, the config and refuses paths outside ui/", async () => {
    const t = testApi([coreRoot()], { MB_UI_IPFS_GATEWAY: "https://gw.example.org/ipfs" });
    const index = await t.app.inject({ method: "GET", url: "/ui/" });
    assert.equal(index.statusCode, 200);
    assert.match(String(index.headers["content-type"]), /text\/html/);
    assert.match(
      String(index.headers["content-security-policy"]),
      /img-src 'self' data: https:\/\/gw\.example\.org/,
    );
    const again = await t.app.inject({
      method: "GET",
      url: "/ui/",
      headers: { "if-none-match": String(index.headers.etag) },
    });
    assert.equal(again.statusCode, 304);
    const cfg = await t.app.inject({ method: "GET", url: "/ui/config.json" });
    assert.equal(JSON.parse(cfg.body).ipfs_gateway, "https://gw.example.org/ipfs/");
    assert.equal(JSON.parse(cfg.body).browse, false);
    for (const url of ["/ui/%2e%2e/package.json", "/ui/..%2fpackage.json", "/ui/nope.js"]) {
      const r = await t.app.inject({ method: "GET", url });
      assert.equal(r.statusCode, 404, url);
    }
    const lib = await t.app.inject({ method: "GET", url: "/ui/lib/client.js" });
    assert.match(String(lib.headers["content-type"]), /javascript/);
    const root = await t.app.inject({ method: "GET", url: "/" });
    assert.equal(root.statusCode, 200);
    assert.match(root.body, /<a href="\/ui\/">/);
  });

  it("can be turned off", async () => {
    const t = testApi([coreRoot()], { MB_UI: "false" });
    assert.equal((await t.app.inject({ method: "GET", url: "/ui/" })).statusCode, 404);
  });
});

describe("features and robots", () => {
  it("lists the APIs and features on /, with CORS and limits", async () => {
    const t = testApi([coreRoot()], { MB_IPFS: "true", MB_RATE_LIMIT: "30", MB_UI: "false" });
    const res = await t.app.inject({ method: "GET", url: "/" });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["content-type"]), /text\/html/);
    const row = (path: string) => {
      const i = res.body.indexOf(`<code>${path}`);
      assert.ok(i >= 0, path);
      return res.body.slice(i, res.body.indexOf("</tr>", i));
    };
    assert.match(row("/v2/"), /有効[\s\S]*<code>\*<\/code>[\s\S]*30 回／30 秒/);
    assert.match(row("/ipfs/&lt;cid&gt;"), /有効[\s\S]*なし[\s\S]*30 回／30 秒/);
    assert.match(row("/thumb/&lt;cid&gt;.webp"), /有効[\s\S]*<code>\*<\/code>[\s\S]*200 回／30 秒/);
    assert.match(row("/ui/"), /無効/);
    assert.doesNotMatch(res.body, /<script/);
    const off = testApi([coreRoot()]);
    const r2 = await off.app.inject({ method: "GET", url: "/" });
    assert.match(r2.body.slice(r2.body.indexOf("<code>/ipfs/")), /^[\s\S]*?無効/);
  });

  it("keeps search engines out", async () => {
    const t = testApi([coreRoot()]);
    const r = await t.app.inject({ method: "GET", url: "/robots.txt" });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body, "User-agent: *\nDisallow: /\n");
    for (const url of ["/robots.txt", "/ui/", "/api/", "/nowhere"]) {
      const res = await t.app.inject({ method: "GET", url });
      assert.equal(res.headers["x-robots-tag"], "noindex, nofollow", url);
    }
    const html = await t.app.inject({ method: "GET", url: "/ui/" });
    assert.match(html.body, /<meta name="robots" content="noindex, nofollow">/);
  });
});
