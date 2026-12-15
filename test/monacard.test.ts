import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { v1FromDetails } from "../scripts/monacard-v1.ts";
import { sniffType } from "../src/api/ipfs-proxy.ts";
import type { CoreBlock, CoreEvent } from "../src/core-client/client.ts";
import { applyBlock, seedNativeAssets } from "../src/indexer/apply.ts";
import { type Db, openDb, rollbackTo } from "../src/indexer/db.ts";
import { pinIpfs } from "../src/indexer/ipfs-pin.ts";
import type { Json } from "../src/shared/json.ts";
import {
  currentCard,
  isCid,
  isKnownCid,
  knownCids,
  parseMonacardObject,
  splitIpfsUrl,
  splitTags,
} from "../src/shared/monacard.ts";
import {
  DEFAULT_V1_FILE,
  setV1Cards,
  useV1Cards,
  type V1Card,
  V1Cards,
  v1Cards,
  v2Description,
} from "../src/shared/monacard-v1.ts";
import { v2Description as uiV2Description } from "../ui/lib/monacard.js";
import { coreRoot, rpc, testApi } from "./helpers/api.ts";

// DAMP on mainnet (a real card)
const DAMP_CID = "bafybmiccme6tqzgjqgvdxbxzyuco4wkktg6uv75o4ynhhjkocjderuziiu";
const DAMP_DESC = JSON.stringify({
  monacard: {
    name: "アスモナちゃん",
    owner: "namuyan",
    desc: "マスコット",
    tag: "DeAskMona, モナ キャラ",
    cid: DAMP_CID,
    ver: "2",
  },
});
const CID2 = `Qm${"a".repeat(44)}`;

let idx = 0;
function ev(event: string, params: Record<string, Json>): CoreEvent {
  return { event_index: ++idx, event, params, tx_hash: `t${idx}` };
}
function block(h: number): CoreBlock {
  return {
    block_index: h,
    block_hash: `h${h}`,
    block_time: 1_700_000_000 + h,
    previous_block_hash: `h${h - 1}`,
  };
}
function apply(db: Db, h: number, events: CoreEvent[]) {
  db.transaction(() => applyBlock(db, block(h), events))();
}
function iss(asset: string, o: Record<string, Json>): Record<string, Json> {
  return {
    asset,
    quantity: 0,
    divisible: false,
    issuer: "A",
    source: "A",
    transfer: false,
    locked: false,
    fungible: true,
    description: "",
    status: "valid",
    ...o,
  };
}

describe("monacard: tags", () => {
  it("splits on half-width commas and spaces only", () => {
    assert.deepEqual(splitTags("a,b c,,  a\td\n"), ["a", "b", "c", "d"]);
    assert.deepEqual(splitTags("モナコイン　ちゃん、秋"), ["モナコイン　ちゃん、秋"]);
    assert.deepEqual(splitTags(", "), []);
    assert.deepEqual(splitTags(null), []);
  });
});

function chain(db: Db) {
  apply(db, 10, [
    ev("ASSET_ISSUANCE", iss("DAMP", { quantity: 50, description: DAMP_DESC })),
    ev("ASSET_ISSUANCE", iss("PLAIN", { quantity: 1, description: "hello" })),
    ev("ASSET_ISSUANCE", iss("BROKEN", { quantity: 1, description: '{"monacard":{"name":"x"}}' })),
  ]);
  apply(db, 11, [
    ev(
      "ASSET_ISSUANCE",
      iss("XCARD", { quantity: 1, description: DAMP_DESC.replace(DAMP_CID, CID2) }),
    ),
    ev("ASSET_ISSUANCE", iss("PLAIN", { quantity: 1, description: "still plain" })),
    ev("ASSET_ISSUANCE", iss("XINFO", { quantity: 1, description: `ipfs://${CID2}/info.json` })),
  ]);
  // XCARD stops being a card (a description change: quantity 0); an invalid issuance does not
  // count; issuing more and locking with an empty description keep the card (REALCOIN.2026)
  apply(db, 12, [
    ev("ASSET_ISSUANCE", iss("XCARD", { quantity: 0, description: "plain now" })),
    ev("ASSET_ISSUANCE", iss("DAMP", { quantity: 1, description: "x", status: "invalid: bad" })),
    ev("ASSET_ISSUANCE", iss("DAMP", { quantity: 9, description: "" })),
    ev("ASSET_ISSUANCE", iss("DAMP", { quantity: 0, description: "", locked: true })),
  ]);
}

function setup() {
  const db = openDb(":memory:");
  seedNativeAssets(db);
  chain(db);
  return db;
}

describe("monacard: parsing", () => {
  it("needs a monacard object with a cid", () => {
    assert.equal(parseMonacardObject(DAMP_DESC)?.cid, DAMP_CID);
    for (const d of ["", "hello", "{}", '{"monacard":"x"}', '{"monacard":{"name":"x"}}', null]) {
      assert.equal(parseMonacardObject(d), null, String(d));
    }
  });
  it("checks the shape of CIDs and ipfs:// URLs", () => {
    assert.equal(isCid(DAMP_CID), true);
    assert.equal(isCid(CID2), true);
    assert.equal(isCid("Qm"), false);
    assert.equal(isCid("../etc"), false);
    assert.deepEqual(splitIpfsUrl(`ipfs://${CID2}/a/b.json`), [CID2, "a/b.json"]);
    assert.deepEqual(splitIpfsUrl(`ipfs://${CID2}`), [CID2, ""]);
    assert.equal(splitIpfsUrl("ipfs://Qm/a"), null);
  });
});

describe("monacard: index", () => {
  it("keeps the current card of each asset", () => {
    const db = setup();
    assert.equal(JSON.parse(currentCard(db, "DAMP")?.card ?? "{}").cid, DAMP_CID);
    assert.equal(currentCard(db, "XCARD"), null);
    assert.equal(currentCard(db, "PLAIN"), null);
    assert.equal(currentCard(db, "BROKEN"), null);
    // rows only for assets that are or were cards
    const assets = db.prepare("SELECT DISTINCT asset FROM monacards ORDER BY asset").all();
    assert.deepEqual(assets, [{ asset: "DAMP" }, { asset: "XCARD" }]);
    rollbackTo(db, 11);
    assert.equal(JSON.parse(currentCard(db, "XCARD")?.card ?? "{}").cid, CID2);
  });

  it("lists every CID seen on chain", () => {
    const db = setup();
    assert.deepEqual(
      [...knownCids(db)].sort(),
      [
        [CID2, "monacard"],
        [DAMP_CID, "monacard"],
      ].sort(),
    );
    assert.equal(isKnownCid(db, DAMP_CID), true);
    assert.equal(isKnownCid(db, `Qm${"b".repeat(44)}`), false);
  });
});

describe("monacard: pinning", () => {
  function kubo(pinned: string[], fail: Set<string> = new Set()) {
    const calls: string[] = [];
    const f = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      assert.equal(init?.method, "POST");
      calls.push(`${url.pathname} ${url.searchParams.get("arg") ?? ""}`);
      if (url.pathname === "/api/v0/pin/ls") {
        return Response.json({
          Keys: Object.fromEntries(pinned.map((c) => [c, { Type: "recursive" }])),
        });
      }
      const arg = url.searchParams.get("arg") ?? "";
      if (fail.has(arg))
        return Response.json({ Message: "context deadline exceeded" }, { status: 500 });
      pinned.push(arg);
      return Response.json({ Pins: [arg] });
    }) as typeof fetch;
    return { f, calls };
  }

  it("pins what the node lacks, retries failures later, repins removed pins", async () => {
    const db = setup();
    let now = 1_000_000_000_000;
    const node = kubo([DAMP_CID], new Set([CID2]));
    const opts = { apiUrl: "http://kubo:5001", fetch: node.f, now: () => now };
    let r = await pinIpfs(db, opts);
    assert.deepEqual(r, { known: 2, added: 2, pinned: 0, failed: 1 });
    assert.deepEqual(
      node.calls.filter((c) => c.startsWith("/api/v0/pin/add")),
      [`/api/v0/pin/add ${CID2}`],
    );
    const row = () =>
      db.prepare("SELECT status, tries, next_try_at FROM ipfs_pins WHERE cid = ?").get(CID2) as {
        status: string;
        tries: number;
        next_try_at: number;
      };
    assert.equal(row().status, "pending");
    assert.equal(row().tries, 1);
    // not due yet
    r = await pinIpfs(db, opts);
    assert.equal(r.failed, 0);
    now += 6 * 60 * 1000;
    const ok = kubo([DAMP_CID]);
    r = await pinIpfs(db, { ...opts, fetch: ok.f });
    assert.equal(r.pinned, 1);
    assert.equal(row().status, "pinned");
    // removed on the node by hand: pinned again
    const empty = kubo([]);
    r = await pinIpfs(db, { ...opts, fetch: empty.f });
    assert.equal(r.pinned, 2);
  });
});

describe("monacard: API", () => {
  function api(env: Record<string, string> = {}, kuboBody?: Buffer) {
    const t = testApi(
      [
        coreRoot(),
        (url) =>
          url.host === "kubo:5001" && url.pathname === "/api/v0/cat"
            ? url.searchParams.get("offline") === "true" && kuboBody !== undefined
              ? { body: kuboBody.toString("utf8") }
              : { status: 500, body: { Message: "block was not found locally (offline)" } }
            : null,
      ],
      { MB_IPFS_API_URL: "http://kubo:5001", ...env },
    );
    const db = t.ctx.db as Db;
    seedNativeAssets(db);
    chain(db);
    return t;
  }

  it("get_monacard_info and get_monacards", async () => {
    const t = api();
    const r = await rpc(t, "get_monacard_info", { assets: ["DAMP", "PLAIN", "XCARD", "NOPE"] });
    assert.deepEqual(r.body.result, [
      {
        asset: "DAMP",
        asset_longname: null,
        name: "アスモナちゃん",
        owner: "namuyan",
        desc: "マスコット",
        tag: "DeAskMona, モナ キャラ",
        cid: DAMP_CID,
        ver: "2",
        block_index: 10,
        source: "chain",
        pin_status: null,
      },
    ]);
    // tags are separated by half-width commas and spaces; a card needs every tag asked for
    for (const [tag, n] of [
      ["DeAskMona", 1],
      ["キャラ", 1],
      ["モナ,DeAskMona", 1],
      ["DeAskMona, モナ キャラ", 1],
      ["DeAsk", 0],
      ["モナ キャラ,nope", 0],
    ] as const) {
      const list = await rpc(t, "get_monacards", { tag });
      assert.equal((list.body.result as { total: number }).total, n, tag);
    }
    for (const keyword of ["アスモナ", "deaskmona", "damp", "マスコット"]) {
      const k = await rpc(t, "get_monacards", { keyword });
      assert.equal((k.body.result as { total: number }).total, 1, keyword);
    }
    const nokw = await rpc(t, "get_monacards", { keyword: "nothing" });
    assert.equal((nokw.body.result as { total: number }).total, 0);
    const none = await rpc(t, "get_monacards", { owner: "someone" });
    assert.deepEqual(none.body.result, { total: 0, cards: [] });
    const bad = await rpc(t, "get_monacards", { limit: 0 });
    assert.equal((bad.body.error as { code: number }).code, -32000);
  });

  it("/ipfs/ is off by default", async () => {
    const t = api();
    const res = await t.app.inject({ method: "GET", url: `/ipfs/${DAMP_CID}` });
    assert.equal(res.statusCode, 404);
    assert.equal(t.seen.filter((s) => s.includes("/api/v0/cat")).length, 0);
  });

  it("/ipfs/ serves known CIDs from the node only", async () => {
    // the stub fetch sends text: an ASCII-only image
    const png = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)]);
    const t = api({ MB_IPFS: "true" }, png);
    const res = await t.app.inject({ method: "GET", url: `/ipfs/${DAMP_CID}` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "image/gif");
    assert.match(String(res.headers["cache-control"]), /immutable/);
    assert.equal(res.headers["access-control-allow-origin"], undefined);
    assert.equal(res.rawPayload.length, png.length);
    // cached: the node is asked once
    await t.app.inject({ method: "GET", url: `/ipfs/${DAMP_CID}` });
    assert.equal(t.seen.filter((s) => s.includes("/api/v0/cat")).length, 1);
    const etag = String(res.headers.etag);
    const again = await t.app.inject({
      method: "GET",
      url: `/ipfs/${DAMP_CID}`,
      headers: { "if-none-match": etag },
    });
    assert.equal(again.statusCode, 304);
    const unknown = await t.app.inject({ method: "GET", url: `/ipfs/Qm${"b".repeat(44)}` });
    assert.equal(unknown.statusCode, 404);
    const cross = await t.app.inject({
      method: "GET",
      url: `/ipfs/${DAMP_CID}`,
      headers: { "sec-fetch-site": "cross-site" },
    });
    assert.equal(cross.statusCode, 403);
    const dots = await t.app.inject({ method: "GET", url: `/ipfs/${CID2}/%2e%2e/x` });
    // the URL is normalized before routing, or the handler refuses it
    assert.ok([400, 404].includes(dots.statusCode));
  });

  it("/ipfs/ reports content the node does not hold", async () => {
    const t = api({ MB_IPFS: "true", MB_IPFS_PROXY_CROSS_SITE: "true" });
    const res = await t.app.inject({ method: "GET", url: `/ipfs/${DAMP_CID}` });
    assert.equal(res.statusCode, 404);
    assert.equal(res.headers["cache-control"], undefined);
    assert.equal(res.headers["access-control-allow-origin"], "*");
  });

  it("sniffs content types", () => {
    assert.equal(sniffType(Buffer.from("ffd8ffe0", "hex"), ""), "image/jpeg");
    assert.equal(sniffType(Buffer.from("GIF89a"), ""), "image/gif");
    assert.equal(sniffType(Buffer.from('<?xml version="1.0"?><svg/>'), ""), "image/svg+xml");
    assert.equal(sniffType(Buffer.from('{"a":1}'), "x"), "application/json");
    assert.equal(sniffType(Buffer.from("zzz"), ""), "application/octet-stream");
  });
});

const V1_CID = `bafkrmih3ogjz6kxzdg7kawc3imjjkc7olk7gekxz77vtksdh7h5wzyx5au`;
function v1(asset: string, o: Partial<V1Card> = {}): V1Card {
  return {
    asset,
    asset_longname: null,
    name: `${asset} card`,
    owner: "someone",
    desc: "old card",
    tag: "old",
    cid: V1_CID,
    imgur_url: "https://i.imgur.com/x.png",
    regist_time: 1_515_506_338,
    update_time: 1_515_506_338,
    ...o,
  };
}

describe("monacard: 1.0 list", () => {
  it("is used only for assets the chain never made a card", async () => {
    const db = setup();
    setV1Cards(
      new V1Cards([
        v1("PLAIN"),
        v1("XCARD"), // was a card on chain (now plain): the chain decides
        v1("DAMP"), // a card on chain: the chain decides
        v1("BAD", { cid: "not-a-cid" }), // dropped
      ]),
    );
    try {
      assert.equal(v1Cards().byAsset.size, 3);
      assert.equal(knownCids(db).get(V1_CID), "monacard");
      assert.equal(isKnownCid(db, V1_CID), true);
      const t = testApi([coreRoot()]);
      const tdb = t.ctx.db as Db;
      seedNativeAssets(tdb);
      chain(tdb);
      const r = await rpc(t, "get_monacard_info", { assets: ["PLAIN", "XCARD", "DAMP"] });
      const out = r.body.result as Record<string, Json>[];
      assert.deepEqual(
        out.map((c) => [c.asset, c.ver, c.source, c.block_index]),
        [
          ["PLAIN", "1", "v1", null],
          ["DAMP", "2", "chain", 10],
        ],
      );
      assert.deepEqual(out[0], {
        asset: "PLAIN",
        asset_longname: null,
        name: "PLAIN card",
        owner: "someone",
        desc: "old card",
        tag: "old",
        cid: V1_CID,
        ver: "1",
        block_index: null,
        source: "v1",
        pin_status: null,
      });
      // listed after the chain's cards, and found by keyword, tag and owner
      const all = (await rpc(t, "get_monacards", {})).body.result as {
        total: number;
        cards: { asset: string }[];
      };
      assert.deepEqual(
        all.cards.map((c) => c.asset),
        ["DAMP", "PLAIN"],
      );
      for (const p of [{ keyword: "old card" }, { tag: "old" }, { owner: "someone" }]) {
        const k = (await rpc(t, "get_monacards", p)).body.result as { total: number };
        assert.equal(k.total, 1, JSON.stringify(p));
      }
    } finally {
      setV1Cards(V1Cards.EMPTY);
    }
  });

  it("builds the 2.0 description of a 1.0 card (server and UI alike)", () => {
    const c = v1("PLAIN", { name: 'A "quoted" <card>', tag: null });
    const d = v2Description(c);
    assert.equal(
      d,
      `{"monacard":{"name":"A \\"quoted\\" <card>","owner":"someone","desc":"old card","cid":"${V1_CID}","ver":"2"}}`,
    );
    assert.equal(uiV2Description(c), d);
    // what the chain would make of it
    assert.equal(parseMonacardObject(d)?.cid, V1_CID);
  });

  it("is made from card_detail: 1.0, shown, unescaped", () => {
    const cards = v1FromDetails([
      {
        asset: "B",
        asset_longname: "",
        card_name: "Tom &amp; Jerry &quot;1&quot; &#039;x&#039; &lt;y&gt;",
        owner_name: "o",
        add_description: "d",
        tag: "",
        cid: V1_CID,
        imgur_url: "https://i.imgur.com/a.png",
        ver: "1",
        is_good_status: "true",
        regist_time: "1515506338",
        update_time: 1515506339,
      },
      { asset: "A", ver: "2", is_good_status: "true", cid: V1_CID },
      { asset: "C", ver: "1", is_good_status: "false", cid: V1_CID },
      { asset: "D", ver: "1", is_good_status: "true", cid: "" },
    ]);
    assert.deepEqual(cards, [
      {
        asset: "B",
        asset_longname: null,
        name: `Tom & Jerry "1" 'x' <y>`,
        owner: "o",
        desc: "d",
        tag: null,
        cid: V1_CID,
        imgur_url: "https://i.imgur.com/a.png",
        regist_time: 1515506338,
        update_time: 1515506339,
      },
    ]);
  });

  it("fails clearly when the list cannot be read, and can be turned off", () => {
    assert.throws(
      () => useV1Cards({ monacardV1File: "/nonexistent/monacard-v1.json" }),
      /MB_MONACARD_V1=false/,
    );
    assert.equal(useV1Cards({ monacardV1File: null }).byAsset.size, 0);
  });

  it("the shipped list loads", () => {
    const cards = V1Cards.load(DEFAULT_V1_FILE);
    for (const c of cards.list) assert.ok(isCid(c.cid), c.asset);
  });
});
