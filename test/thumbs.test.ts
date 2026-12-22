import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import sharp from "sharp";
import { uiCsp } from "../src/api/ui.ts";
import { openDb } from "../src/indexer/db.ts";
import { ThumbScheduler } from "../src/indexer/thumb-scheduler.ts";
import { encodeThumb, openThumbDb, runThumbWorker, ThumbMaker } from "../src/indexer/thumbs.ts";
import { createLogger } from "../src/shared/log.ts";
import { collectTags, thumbUrl } from "../ui/lib/monacard.js";
import { coreRoot, testApi } from "./helpers/api.ts";

const CID1 = `Qm${"a".repeat(44)}`;
const CID2 = `Qm${"b".repeat(44)}`;
const CID3 = `Qm${"c".repeat(44)}`;
const SIZE = { width: 420, maxBytes: 100 * 1024 };
const log = createLogger("silent", "test");

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(path.join(tmpdir(), "mb-thumbs-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows: a test server still holds thumbs.db open; the OS cleans its temp folder
    }
  }
});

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

  const body = (tdb: ReturnType<typeof openThumbDb>, cid: string) =>
    (tdb.prepare("SELECT body FROM thumb_bodies WHERE cid = ?").get(cid) as { body: Buffer }).body;

  it("makes thumbnails into thumbs.db, retries missing content, gives up on non-images", async () => {
    const db = setup();
    const tdb = openThumbDb(":memory:");
    let now = 1_000_000_000_000;
    const png = await cardPng(560, 800);
    const node = kubo(
      new Map([
        [CID1, png],
        [CID2, Buffer.from("hello")],
      ]),
    );
    const opts = { apiUrl: "http://kubo:5001", fetch: node.f, now: () => now, ...SIZE };
    const maker = new ThumbMaker(db, tdb, opts);
    assert.equal(maker.queue(), 3);
    assert.equal(maker.queue(), 0);
    assert.deepEqual(maker.counts(), { ok: 0, due: 3, waiting: 0, invalid: 0 });
    assert.equal(await maker.makeNext(), "made");
    assert.equal(await maker.makeNext(), "invalid");
    assert.equal(await maker.makeNext(), "failed");
    assert.equal(await maker.makeNext(), "none");
    assert.deepEqual(maker.counts(), { ok: 1, due: 0, waiting: 1, invalid: 1 });
    assert.equal((await sharp(body(tdb, CID1)).metadata()).format, "webp");
    assert.deepEqual(node.calls, [CID1, CID2, CID3]);

    // the node got CID3 after the retry delay
    now += 6 * 60 * 1000;
    const later = kubo(
      new Map([
        [CID1, png],
        [CID3, png],
      ]),
    );
    const maker2 = new ThumbMaker(db, tdb, { ...opts, fetch: later.f });
    assert.equal(await maker2.makeNext(), "made");
    assert.equal(await maker2.makeNext(), "none");
    assert.deepEqual(later.calls, [CID3]);

    // other size settings: everything is made again (the old one is served meanwhile)
    const small = new ThumbMaker(db, tdb, { ...opts, fetch: later.f, width: 210 });
    assert.equal(small.counts().due, 2);
    assert.equal(await small.makeNext(), "made");
    assert.equal(await small.makeNext(), "made");
    assert.equal(await small.makeNext(), "none");
    assert.equal((await sharp(body(tdb, CID1)).metadata()).width, 210);
  });

  it("keeps thumbnails due while the IPFS node is down, however long", async () => {
    const tdb = openThumbDb(":memory:");
    let now = 1_000_000_000_000;
    const png = await cardPng(560, 800);
    const node = kubo(new Map([CID1, CID2, CID3].map((c) => [c, png])));
    let up = false;
    const f = ((input: Parameters<typeof fetch>[0]) =>
      up ? node.f(input) : Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    const opts = { apiUrl: "http://kubo:5001", fetch: f, now: () => now, ...SIZE };
    const maker = new ThumbMaker(setup(), tdb, opts);
    maker.queue();
    for (let i = 0; i < 20; i++) {
      assert.equal(await maker.makeNext(), "unreachable");
      now += 60 * 60 * 1000;
    }
    assert.deepEqual(maker.counts(), { ok: 0, due: 3, waiting: 0, invalid: 0 });
    up = true;
    for (let i = 0; i < 3; i++) assert.equal(await maker.makeNext(), "made");
  });

  it("a request that fails while the node answers is a failure of that CID only", async () => {
    const tdb = openThumbDb(":memory:");
    const png = await cardPng(560, 800);
    const f = (async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v0/version") return Response.json({ Version: "0" });
      if (url.searchParams.get("arg") === CID1) throw new TypeError("terminated");
      return new Response(new Uint8Array(png));
    }) as typeof fetch;
    const maker = new ThumbMaker(setup(), tdb, { apiUrl: "http://k:5001", fetch: f, ...SIZE });
    maker.queue();
    assert.equal(await maker.makeNext(), "failed");
    assert.equal(await maker.makeNext(), "made");
    assert.equal(await maker.makeNext(), "made");
    assert.deepEqual(maker.counts(), { ok: 2, due: 0, waiting: 1, invalid: 0 });
  });

  it("tries a waiting CID at once when the node has pinned it since", async () => {
    const db = setup();
    const tdb = openThumbDb(":memory:");
    let now = 1_000_000_000_000;
    const contents = new Map<string, Buffer>();
    const node = kubo(contents);
    const opts = { apiUrl: "http://kubo:5001", fetch: node.f, now: () => now, ...SIZE };
    const maker = new ThumbMaker(db, tdb, opts);
    maker.queue();
    for (let i = 0; i < 3; i++) assert.equal(await maker.makeNext(), "failed");
    // a long delay, as after many failures
    tdb.prepare("UPDATE thumbs SET tries = 9, next_try_at = ?").run(now / 1000 + 86400);
    const pin = db.prepare(
      "INSERT INTO ipfs_pins (cid, kind, status, updated_at) VALUES (?, 'monacard', 'pinned', ?)",
    );
    pin.run(CID1, now / 1000 + 60);
    pin.run(CID2, now / 1000 - 60); // pinned before the failure: no news
    contents.set(CID1, await cardPng(560, 800));
    now += 120_000;
    maker.queue();
    assert.deepEqual(maker.counts(), { ok: 0, due: 1, waiting: 2, invalid: 0 });
    assert.equal(await maker.makeNext(), "made");
    assert.equal(await maker.makeNext(), "none");
  });

  it("the worker exits when nothing is due once the parent has caught up", async () => {
    const db = setup();
    const tdb = openThumbDb(":memory:");
    const png = await cardPng(560, 800);
    const node = kubo(
      new Map([
        [CID1, png],
        [CID2, png],
        [CID3, png],
      ]),
    );
    const maker = new ThumbMaker(db, tdb, { apiUrl: "http://kubo:5001", fetch: node.f, ...SIZE });
    let caughtUp = false;
    const run = runThumbWorker(maker, log, new AbortController().signal, () => caughtUp, 20);
    try {
      for (let i = 0; i < 200 && maker.counts().ok < 3; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(maker.counts().ok, 3);
    } finally {
      caughtUp = true;
      await run;
    }
  });
});

describe("thumbs: scheduler", () => {
  class FakeChild extends EventEmitter {
    sent: unknown[] = [];
    killed: string[] = [];
    send(m: unknown) {
      this.sent.push(m);
      return true;
    }
    kill(sig: string) {
      this.killed.push(sig);
      setImmediate(() => this.emit("exit", 0, null));
      return true;
    }
  }

  /** monapablock.db with n cards. */
  function cards(n: number) {
    const db = openDb(":memory:");
    const ins = db.prepare(
      "INSERT INTO monacards (event_index, asset, card, cid, block_index) VALUES (?, ?, '{}', ?, 1)",
    );
    for (let i = 1; i <= n; i++) {
      const id = String(i).replace(/\d/g, (d) => "abcdefghij"[Number(d)] ?? "");
      ins.run(i, `A${i}`, `Qm${id.padStart(44, "z")}`);
    }
    return db;
  }

  it("gives a large backlog to a worker and tells it when caught up", async () => {
    const db = cards(150);
    const children: FakeChild[] = [];
    const spawn = () => {
      const c = new FakeChild();
      children.push(c);
      return c as unknown as ChildProcess;
    };
    const cfg = {
      thumbs: true,
      ipfsApiUrl: "http://127.0.0.1:1",
      thumbDbPath: path.join(tempDir(), "thumbs.db"),
    };
    const s = ThumbScheduler.create(db, cfg, log, spawn);
    assert.ok(s !== null);
    s.tick(false, 10);
    s.tick(false, 11);
    assert.equal(children.length, 1);
    assert.ok(s.workerRunning);
    s.tick(true, 12);
    s.tick(true, 12);
    assert.deepEqual(children[0]?.sent, [{ caughtUp: true }]);
    const tdb = openThumbDb(cfg.thumbDbPath);
    tdb.prepare("UPDATE thumbs SET status = 'ok', settings = ?").run(`420/${100 * 1024}`);
    tdb.close();
    children[0]?.emit("exit", 0, null);
    assert.ok(!s.workerRunning);
    // the worker made them all (the fake did nothing, so mark them made): no new worker
    s.tick(true, 12);
    assert.equal(children.length, 1);
    await s.stop();
    assert.equal(ThumbScheduler.create(db, { ...cfg, thumbs: false }, log, spawn), null);
    assert.equal(ThumbScheduler.create(db, { ...cfg, ipfsApiUrl: null }, log, spawn), null);
  });

  it("does not start a worker for a small backlog (a restart, new cards)", async () => {
    const children: FakeChild[] = [];
    const s = ThumbScheduler.create(
      cards(3),
      { thumbs: true, ipfsApiUrl: "http://127.0.0.1:1", thumbDbPath: path.join(tempDir(), "t.db") },
      log,
      () => {
        const c = new FakeChild();
        children.push(c);
        return c as unknown as ChildProcess;
      },
    );
    s?.tick(false, 1);
    s?.tick(false, 2);
    s?.tick(true, 3);
    assert.equal(children.length, 0);
    await s?.stop();
  });

  it("stops the worker", async () => {
    const db = cards(150);
    const child = new FakeChild();
    const s = ThumbScheduler.create(
      db,
      { thumbs: true, ipfsApiUrl: "http://127.0.0.1:1", thumbDbPath: path.join(tempDir(), "t.db") },
      log,
      () => child as unknown as ChildProcess,
    );
    s?.tick(false, 1);
    await s?.stop();
    assert.deepEqual(child.killed, ["SIGTERM"]);
  });
});

describe("thumbs: serving", () => {
  function api(env: Record<string, string> = {}) {
    const dir = tempDir();
    const t = testApi([coreRoot()], { MB_DATA_DIR: dir, MB_IPFS: "true", ...env });
    return { ...t, dir };
  }

  it("returns a made thumbnail with CORS, 404 until then", async () => {
    const t = api();
    const body = Buffer.from("RIFF\0\0\0\0WEBPVP8 ");
    // before thumbs.db exists
    const early = await t.app.inject({ method: "GET", url: `/thumb/${CID1}.webp` });
    assert.equal(early.statusCode, 404);
    const tdb = openThumbDb(path.join(t.dir, "thumbs.db"));
    tdb.prepare("INSERT INTO thumb_bodies (cid, body) VALUES (?, ?)").run(CID1, body);
    tdb.close();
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
      uiCsp("https://img.example.org/ipfs/"),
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
    // each tag of "a,b c" counts on its own
    const multi = [{ tag: "Monacard,Art" }, { tag: "art monacard Monacard" }, { tag: "Monacard" }];
    assert.deepEqual(collectTags(multi, "mona"), ["Monacard", "monacard"]);
    assert.deepEqual(new Set(collectTags(multi, "art")), new Set(["Art", "art"]));
  });
});
