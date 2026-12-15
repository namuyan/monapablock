import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkImage, imageInfo, MAX_IMAGE_BYTES, UploadError } from "../src/api/upload.ts";
import { coreRoot, testApi } from "./helpers/api.ts";

const CID = "bafybmicy24vyptxjvaajgrwvynzz4sth4u4ahdtnj4eukzcg2xsxvkhqwu";

function png(w: number, h: number, extra = 0): Buffer {
  const b = Buffer.alloc(33 + extra);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b, 0);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
function gif(w: number, h: number): Buffer {
  const b = Buffer.alloc(16);
  b.write("GIF89a", 0, "latin1");
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b;
}
function jpeg(w: number, h: number): Buffer {
  // SOI, APP0 (JFIF, 16 bytes), SOF0 with the size
  const app0 = Buffer.from("ffe000104a46494600010100000100010000", "hex");
  const sof = Buffer.alloc(19);
  Buffer.from("ffc0001108", "hex").copy(sof, 0);
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from("ffd8", "hex"), app0, sof, Buffer.from("ffd9", "hex")]);
}

async function multipart(image: Buffer | null, field = "image") {
  const form = new FormData();
  if (image !== null) form.append(field, new Blob([new Uint8Array(image)]), "card.png");
  else form.append("other", "x");
  const r = new Request("http://x/", { method: "POST", body: form });
  return {
    payload: Buffer.from(await r.arrayBuffer()),
    headers: { "content-type": r.headers.get("content-type") as string },
  };
}

describe("upload_image: image checks", () => {
  it("reads the size of PNG, GIF and JPEG", () => {
    assert.deepEqual(imageInfo(png(560, 800)), { type: "png", width: 560, height: 800 });
    assert.deepEqual(imageInfo(gif(840, 1200)), { type: "gif", width: 840, height: 1200 });
    assert.deepEqual(imageInfo(jpeg(1260, 1800)), { type: "jpeg", width: 1260, height: 1800 });
    assert.equal(imageInfo(Buffer.from("RIFF0000WEBPVP8 ")), null);
    assert.equal(imageInfo(Buffer.from("not an image")), null);
  });

  it("accepts the Monacard 2.0 sizes only, under 10MB", () => {
    for (const [w, h] of [
      [560, 800],
      [840, 1200],
      [1260, 1800],
    ] as const) {
      assert.equal(checkImage(png(w, h)).width, w);
    }
    const err = (f: () => unknown, status: number, re: RegExp) =>
      assert.throws(
        f,
        (e) => e instanceof UploadError && e.status === status && re.test(e.message),
      );
    err(() => checkImage(png(800, 800)), 422, /800x800.*560x800.*800×800/);
    err(() => checkImage(Buffer.from("hello")), 415, /PNG, JPEG or GIF/);
    err(() => checkImage(Buffer.alloc(0)), 400, /empty/);
    err(() => checkImage(png(560, 800, MAX_IMAGE_BYTES)), 413, /under 10MB/);
  });
});

describe("upload_image: API", () => {
  function api(env: Record<string, string> = {}, kubo: "ok" | "down" | "bad" = "ok") {
    return testApi(
      [
        coreRoot(),
        (url) => {
          if (url.host !== "kubo:5001" || url.pathname !== "/api/v0/add") return null;
          if (kubo === "down") throw new Error("connect ECONNREFUSED");
          if (kubo === "bad") return { status: 500, body: { Message: "disk full" } };
          return { body: `{"Name":"image","Hash":"${CID}","Size":"812600"}\n` };
        },
      ],
      {
        MB_IPFS: "true",
        MB_IPFS_API_URL: "http://kubo:5001",
        MB_MONACARD_UPLOAD: "true",
        ...env,
      },
    );
  }

  it("is off by default", async () => {
    const t = testApi([coreRoot()], { MB_IPFS: "true" });
    const res = await t.app.inject({
      method: "POST",
      url: "/api/upload_image",
      ...(await multipart(png(560, 800))),
    });
    assert.equal(res.statusCode, 404);
  });

  it("adds the image to IPFS without pinning and returns the CID", async () => {
    const t = api();
    const res = await t.app.inject({
      method: "POST",
      url: "/api/upload_image",
      ...(await multipart(png(560, 800, 300_000))),
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { success: { cid: CID } });
    assert.equal(res.headers["access-control-allow-origin"], "*");
    const add = t.seen.find((s) => s.includes("/api/v0/add"));
    assert.ok(add);
    const q = new URL(`http://${add.split(" ")[1]}`).searchParams;
    assert.equal(q.get("pin"), "false");
    assert.equal(q.get("cid-version"), "1");
    assert.equal(q.get("hash"), "sha3-256");
    assert.equal(q.get("raw-leaves"), "true");
  });

  it("says why an upload fails", async () => {
    const t = api();
    const post = async (o: { payload: Buffer; headers: Record<string, string> }) => {
      const res = await t.app.inject({ method: "POST", url: "/api/upload_image", ...o });
      return { status: res.statusCode, message: JSON.parse(res.body).error?.message as string };
    };
    let r = await post(await multipart(png(100, 100)));
    assert.equal(r.status, 422);
    assert.match(r.message, /100x100/);
    assert.match(r.message, /画像の大きさ/);
    r = await post(await multipart(null));
    assert.equal(r.status, 400);
    assert.match(r.message, /File not found/);
    r = await post({ payload: Buffer.from("{}"), headers: { "content-type": "application/json" } });
    assert.equal(r.status, 400);
    assert.match(r.message, /multipart\/form-data/);
    r = await post(await multipart(Buffer.from("<svg/>")));
    assert.equal(r.status, 415);
    const big = await multipart(png(560, 800, MAX_IMAGE_BYTES + 100_000));
    r = await post(big);
    assert.equal(r.status, 413);
    assert.match(r.message, /10MB/);
    const get = await t.app.inject({ method: "GET", url: "/api/upload_image" });
    assert.equal(get.statusCode, 405);
  });

  it("reports an IPFS node that is down or fails", async () => {
    for (const [mode, re] of [
      ["down", /does not answer/],
      ["bad", /could not store/],
    ] as const) {
      const t = api({}, mode);
      const res = await t.app.inject({
        method: "POST",
        url: "/api/upload_image",
        ...(await multipart(png(560, 800))),
      });
      assert.equal(res.statusCode, 502);
      assert.match(JSON.parse(res.body).error.message, re);
    }
  });

  it("limits uploads per IP and in total", async () => {
    let t = api({ MB_UPLOAD_RATE_LIMIT: "2", MB_WORKERS: "1" });
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await t.app.inject({
        method: "POST",
        url: "/api/upload_image",
        ...(await multipart(png(560, 800))),
      });
      codes.push(res.statusCode);
    }
    assert.deepEqual(codes, [200, 200, 429]);
    t = api({ MB_UPLOAD_RATE_LIMIT: "0", MB_UPLOAD_TOTAL_PER_HOUR: "1", MB_WORKERS: "1" });
    const a = await t.app.inject({
      method: "POST",
      url: "/api/upload_image",
      ...(await multipart(png(560, 800))),
    });
    const b = await t.app.inject({
      method: "POST",
      url: "/api/upload_image",
      ...(await multipart(png(560, 800))),
    });
    assert.deepEqual([a.statusCode, b.statusCode], [200, 503]);
  });

  it("leaves the JSON-RPC on /api/ as it was", async () => {
    const t = api();
    const res = await t.app.inject({
      method: "POST",
      url: "/api/",
      headers: { "content-type": "application/json" },
      payload: '{"jsonrpc":"2.0","id":1,"method":"get_monacards","params":{"limit":1}}',
    });
    assert.equal(res.statusCode, 200);
    assert.ok("result" in JSON.parse(res.body));
  });
});
