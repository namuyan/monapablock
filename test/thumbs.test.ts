import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import sharp from "sharp";
import { uiCsp } from "../src/api/ui.ts";
import { openDb } from "../src/indexer/db.ts";
import { encodeThumb, makeThumbs, thumbPath } from "../src/indexer/thumbs.ts";
import { collectTags, thumbUrl } from "../ui/lib/monacard.js";
import { coreRoot, testApi } from "./helpers/api.ts";

const CID1 = `Qm${"a".repeat(44)}`;
const CID2 = `Qm${"b".repeat(44)}`;
const CID3 = `Qm${"c".repeat(44)}`;
const SIZE = { width: 420, quality: 80, maxBytes: 100 * 1024 };

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(path.join(tmpdir(), "mb-thumbs-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
/** Read through a buffer: libvips keeps files it opened, which Windows cannot then delete. */
const meta = (file: string) => sharp(readFileSync(file)).metadata();

/** A noisy card-sized PNG (noise keeps the WebP from being trivially small). */
async function cardPng(width = 840, height = 1200): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  let x = 12345;
  for (let i = 0; i < raw.length; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (x >> 16) & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

describe("thumbs: encoding", () => {
  it("fits a card image in the 7:10 box as WebP under the size cap", async () => {
    const e = await encodeThumb(await cardPng(), SIZE);
    assert.equal(e.width, 420);
    assert.equal(e.height, 600);
    assert.ok(e.body.length <= SIZE.maxBytes, `${e.body.length} bytes`);
    assert.equal(e.body.subarray(8, 12).toString("latin1"), "WEBP");
    // noise needs a lower quality to fit
    assert.ok(e.quality < 80);
  });

  it("does not enlarge small images and keeps the aspect", async () => {
    const small = await sharp({
      create: { width: 200, height: 100, channels: 3, background: "#f80" },
    })
      .jpeg()
      .toBuffer();
    const e = await encodeThumb(small, SIZE);
    assert.deepEqual([e.width, e.height], [200, 100]);
    assert.equal(e.quality, 80);
  });

  it("rejects what is not an image", async () => {
    await assert.rejects(encodeThumb(Buffer.from("not an image"), SIZE), {
      name: "Error",
    });
  });
});

describe("thumbs: making", () => {
  function setup() {
    const db = openDb(":memory:");
    const ins = db.prepare(
      "INSERT INTO monacards (event_index, asset, card, cid, block_index) VALUES (?, ?, '{}', ?, 1)",
    );
    ins.run(1, "A1", CID1);
    ins.run(2, "A2", CID2);
    ins.run(3, "A3", CID3);
    ins.run(4, "A4", "not-a-cid");
    return db;
  }

  function kubo(contents: Map<string, Buffer>) {
    const calls: string[] = [];
    const f = (async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/api/v0/cat");
      assert.equal(url.searchParams.get("offline"), "true");
      const arg = url.searchParams.get("arg") ?? "";
      calls.push(arg);
      const body = contents.get(arg);
      if (body === undefined) {
        return Response.json({ Message: "block was not found locally (offline)" }, { status: 500 });
      }
      return new Response(new Uint8Array(body));
    }) as typeof fetch;
    return { f, calls };
  }

  it("makes thumbnails, retries missing content, gives up on non-images", async () => {
    const db = setup();
    const dir = tempDir();
    let now = 1_000_000_000_000;
    const png = await cardPng(560, 800);
    const node = kubo(
      new Map([
        [CID1, png],
        [CID2, Buffer.from("hello")],
      ]),
    );
    const opts = { apiUrl: "http://kubo:5001", dir, fetch: node.f, now: () => now, ...SIZE };
    let r = await makeThumbs(db, opts);
    assert.deepEqual(r, { ok: 1, made: 1, invalid: 1, failed: 1, left: 1 });
    const file = thumbPath(dir, CID1);
    assert.equal((await meta(file)).format, "webp");
    const row = (cid: string) =>
      db.prepare("SELECT status, tries, next_try_at FROM ipfs_thumbs WHERE cid = ?").get(cid) as {
        status: string;
        tries: number;
      };
    assert.equal(row(CID1).status, "ok");
    assert.equal(row(CID2).status, "invalid");
    assert.equal(row(CID3).status, "pending");
    assert.equal(row(CID3).tries, 1);

    // nothing due: the node is not asked
    node.calls.length = 0;
    r = await makeThumbs(db, opts);
    assert.deepEqual(r, { ok: 1, made: 0, invalid: 0, failed: 0, left: 1 });
    assert.deepEqual(node.calls, []);

    // the node got CID3; a deleted file is made again
    now += 6 * 60 * 1000;
    rmSync(file);
    const later = kubo(
      new Map([
        [CID1, png],
        [CID3, png],
      ]),
    );
    r = await makeThumbs(db, { ...opts, fetch: later.f });
    assert.deepEqual(r, { ok: 2, made: 2, invalid: 0, failed: 0, left: 0 });
    assert.deepEqual(later.calls.sort(), [CID1, CID3]);

    // new size settings: everything is made again
    r = await makeThumbs(db, { ...opts, fetch: later.f, width: 210 });
    assert.equal(r.made, 2);
    assert.equal((await meta(file)).width, 210);
  });
});

describe("thumbs: serving", () => {
  function api(env: Record<string, string> = {}) {
    const dir = tempDir();
    const t = testApi([coreRoot()], { MB_DATA_DIR: dir, ...env });
    return { ...t, dir };
  }

  it("returns a made thumbnail with CORS, 404 until then", async () => {
    const t = api();
    const body = Buffer.from("RIFF\0\0\0\0WEBPVP8 ");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(t.dir, "thumbs"), { recursive: true });
    writeFileSync(path.join(t.dir, "thumbs", `${CID1}.webp`), body);
    const res = await t.app.inject({
      method: "GET",
      url: `/thumb/${CID1}.webp`,
      headers: { "sec-fetch-site": "cross-site" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "image/webp");
    assert.equal(res.headers["access-control-allow-origin"], "*");
    assert.match(String(res.headers["cache-control"]), /max-age=2592000/);
    assert.deepEqual(res.rawPayload, body);
    const again = await t.app.inject({
      method: "GET",
      url: `/thumb/${CID1}.webp`,
      headers: { "if-none-match": String(res.headers.etag) },
    });
    assert.equal(again.statusCode, 304);
    const missing = await t.app.inject({ method: "GET", url: `/thumb/${CID2}.webp` });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.headers["cache-control"], "no-store");
    for (const url of ["/thumb/x.webp", `/thumb/${CID1}`, "/thumb/..%2f..%2fetc.webp"]) {
      const bad = await t.app.inject({ method: "GET", url });
      assert.equal(bad.statusCode, 404, url);
    }
  });

  it("can be kept to this site, or turned off", async () => {
    const t = api({ MB_THUMB_CROSS_SITE: "false" });
    const res = await t.app.inject({
      method: "GET",
      url: `/thumb/${CID1}.webp`,
      headers: { "sec-fetch-site": "cross-site" },
    });
    assert.equal(res.statusCode, 403);
    const off = api({ MB_THUMBS: "false" });
    const r2 = await off.app.inject({ method: "GET", url: `/thumb/${CID1}.webp` });
    assert.equal(r2.statusCode, 404);
    const cfg = await off.app.inject({ method: "GET", url: "/ui/config.json" });
    assert.equal(JSON.parse(cfg.body).thumb_base, null);
  });

  it("tells the UI where thumbnails are", async () => {
    const t = api();
    const cfg = await t.app.inject({ method: "GET", url: "/ui/config.json" });
    assert.equal(JSON.parse(cfg.body).thumb_base, "/thumb/");
    assert.equal(thumbUrl(CID1, "/thumb/"), `/thumb/${CID1}.webp`);
    assert.equal(thumbUrl("../x", "/thumb/"), null);
    assert.equal(thumbUrl(CID1, null), null);
    assert.match(
      uiCsp("https://img.example.org/thumb/", "/ipfs/"),
      /img-src 'self' data: https:\/\/img\.example\.org;/,
    );
  });
});

describe("cards: tag suggestions", () => {
  it("collects tags containing the typed text, most used first", () => {
    const cards = [
      { tag: "DeAskMona" },
      { tag: "Monacard" },
      { tag: "monacard" },
      { tag: "Monacard" },
      { tag: null },
      { tag: "Art" },
    ];
    assert.deepEqual(collectTags(cards, "mona"), ["Monacard", "DeAskMona", "monacard"]);
    assert.deepEqual(collectTags(cards, "xyz"), []);
  });
});
