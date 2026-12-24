import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isCid } from "../shared/monacard.ts";
import { clientIp } from "./client-ip.ts";
import type { ApiContext } from "./context.ts";
import { RateLimiter } from "./protect.ts";
import { redactText } from "./redact.ts";

/**
 * POST /api/upload_image (card.mona.jp compatible, MB_MONACARD_UPLOAD): a Monacard 2.0 image
 * (multipart field "image") is checked and added to the IPFS node, and its CID returned as
 * {"success":{"cid":"…"}}. Errors are {"error":{"message":"<English> <日本語>"}} with a 4xx/5xx
 * status, so a wallet can tell the user why before it sends the issuance.
 *
 * The image is NOT pinned here: `index` pins a CID only once a card on chain names it
 * (src/indexer/ipfs-pin.ts). An upload that no card uses stays unpinned, and kubo's garbage
 * collection (if enabled) removes it.
 *
 * The CID is made like card.mona.jp's (CIDv1, sha3-256, raw leaves, 256 KiB chunks): an
 * image under 256 KiB is one raw block (bafkr…), a larger one a dag-pb root (bafyb…).
 */

export const UPLOAD_PATH = "/api/upload_image";
/** Monacard 2.0: under 10 MB. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Monacard 2.0: 560×800, 840×1200 or 1260×1800. */
export const CARD_SIZES: readonly [number, number][] = [
  [560, 800],
  [840, 1200],
  [1260, 1800],
];
const HOUR_MS = 60 * 60 * 1000;
const ADD_TIMEOUT_MS = 60_000;
/** Uploads handled at once by one worker (each holds up to 10 MB). */
const CONCURRENCY = 2;
/** The image plus the multipart framing. */
const BODY_LIMIT = MAX_IMAGE_BYTES + 64 * 1024;

export class UploadError extends Error {
  readonly status: number;
  constructor(status: number, english: string, japanese: string) {
    super(`${english} ${japanese}`);
    this.status = status;
  }
}

export type ImageType = "png" | "jpeg" | "gif";

export interface ImageInfo {
  type: ImageType;
  width: number;
  height: number;
}

/** Type and size from the header of a PNG, JPEG or GIF, or null for anything else. */
export function imageInfo(b: Buffer): ImageInfo | null {
  if (b.length >= 24 && b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
    if (b.subarray(12, 16).toString("latin1") !== "IHDR") return null;
    return { type: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 10 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) {
    return { type: "gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // markers up to the first SOFn (start of frame), which holds the size
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1] as number;
      if (m === 0xff) {
        i++; // fill byte
        continue;
      }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2; // no length
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { type: "jpeg", width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      }
      if (m === 0xd9 || m === 0xda) return null; // end, or scan data before any frame
      i += 2 + len;
    }
    return null;
  }
  return null;
}

/** Check an upload against the Monacard 2.0 rules; returns its type and size. */
export function checkImage(b: Buffer): ImageInfo {
  if (b.length === 0) {
    throw new UploadError(400, "The image is empty.", "画像が空です。");
  }
  if (b.length >= MAX_IMAGE_BYTES) {
    throw new UploadError(413, "The image must be under 10MB.", "画像は 10MB 未満にしてください。");
  }
  const info = imageInfo(b);
  if (info === null) {
    throw new UploadError(
      415,
      "The image must be PNG, JPEG or GIF.",
      "画像は PNG・JPEG・GIF のどれかにしてください。",
    );
  }
  if (!CARD_SIZES.some(([w, h]) => w === info.width && h === info.height)) {
    const sizes = CARD_SIZES.map(([w, h]) => `${w}x${h}`).join(", ");
    throw new UploadError(
      422,
      `The image is ${info.width}x${info.height}; it must be one of ${sizes}.`,
      `画像の大きさが ${info.width}×${info.height} です。${sizes.replaceAll("x", "×").replaceAll(", ", "・")} のどれかにしてください。`,
    );
  }
  return info;
}

/** The "image" file of a multipart/form-data body. */
export async function imageField(contentType: string, body: Buffer): Promise<Buffer> {
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    throw new UploadError(
      400,
      'Send the image as multipart/form-data in the field "image".',
      "画像は multipart/form-data の image という欄で送ってください。",
    );
  }
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(body), {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    throw new UploadError(400, "The form data is broken.", "フォームのデータが壊れています。");
  }
  const file = form.get("image");
  if (file === null || typeof file === "string") {
    throw new UploadError(
      400,
      'No image file in the field "image". File not found.',
      "image という欄に画像のファイルがありません。",
    );
  }
  return Buffer.from(await file.arrayBuffer());
}

/** Add to kubo without pinning; returns the CID. */
export async function addToIpfs(
  apiUrl: string,
  image: Buffer,
  f: typeof fetch = fetch,
): Promise<string> {
  const q = new URLSearchParams({
    "cid-version": "1",
    hash: "sha3-256",
    "raw-leaves": "true",
    chunker: "size-262144",
    pin: "false",
    quieter: "true",
  });
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(image)]), "image");
  let res: Response;
  try {
    res = await f(`${apiUrl.replace(/\/+$/, "")}/api/v0/add?${q}`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(ADD_TIMEOUT_MS),
    });
  } catch (e) {
    throw new UploadError(
      502,
      `The IPFS node of this server does not answer (${(e as Error).message}). Try again later.`,
      "このサーバーの IPFS ノードが応答しません。時間をおいて試してください。",
    );
  }
  const text = await res.text();
  let hash: unknown;
  try {
    // one JSON object per line (quieter: only the root)
    const last = text.trim().split("\n").pop() ?? "";
    hash = (JSON.parse(last) as { Hash?: unknown }).Hash;
  } catch {
    hash = undefined;
  }
  if (!res.ok || typeof hash !== "string" || !isCid(hash)) {
    throw new UploadError(
      502,
      `The IPFS node of this server could not store the image (${res.status}).`,
      "このサーバーの IPFS ノードが画像を保存できませんでした。",
    );
  }
  return hash;
}

function send(reply: FastifyReply, status: number, body: unknown) {
  return reply.code(status).type("application/json; charset=utf-8").send(JSON.stringify(body));
}

/** Uploads from all IPs in the current hour, per worker. */
class HourCounter {
  private start = 0;
  private count = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  take(now = Date.now()): boolean {
    if (this.limit <= 0) return true;
    if (now - this.start >= HOUR_MS) {
      this.start = now;
      this.count = 0;
    }
    this.count++;
    return this.count <= this.limit;
  }
}

export function registerUpload(app: FastifyInstance, ctx: ApiContext): void {
  const cfg = ctx.config;
  const apiUrl = cfg.ipfsApiUrl;
  if (!cfg.monacardUpload || apiUrl === null) return;
  const perWorker = (n: number) => (n > 0 ? Math.max(1, Math.ceil(n / cfg.workers)) : 0);
  // no exemptions: behind a proxy without MB_TRUST_PROXY every client is 127.0.0.1, and then
  // they share one limit rather than having none
  const perIp = new RateLimiter(perWorker(cfg.uploadRateLimit), HOUR_MS);
  const total = new HourCounter(perWorker(cfg.uploadTotalPerHour));
  let running = 0;

  const cors = (reply: FastifyReply) => {
    if (cfg.corsAllowOrigin === null) return;
    reply.header("Access-Control-Allow-Origin", cfg.corsAllowOrigin);
    reply.header("Access-Control-Allow-Methods", "POST, OPTIONS");
    reply.header("Access-Control-Allow-Headers", "Content-Type");
  };

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    cors(reply);
    const ip = clientIp(cfg.trustProxy, req);
    try {
      const d = perIp.check(ip);
      if (d !== null && !d.allowed) {
        reply.header("retry-after", d.resetSeconds);
        throw new UploadError(
          429,
          `Too many uploads: ${cfg.uploadRateLimit} per hour. Try again later.`,
          `アップロードが多すぎます（1 時間に ${cfg.uploadRateLimit} 回まで）。時間をおいて試してください。`,
        );
      }
      if (!total.take()) {
        throw new UploadError(
          503,
          "This server takes no more uploads this hour. Try again later.",
          "このサーバーは今の 1 時間のアップロードの上限に達しました。時間をおいて試してください。",
        );
      }
      if (running >= CONCURRENCY) {
        throw new UploadError(
          503,
          "This server is busy with other uploads. Try again in a moment.",
          "ほかのアップロードを処理中です。少しおいて試してください。",
        );
      }
      running++;
      try {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const image = await imageField(String(req.headers["content-type"] ?? ""), body);
        const info = checkImage(image);
        const cid = await addToIpfs(apiUrl, image, ctx.ipfsFetch);
        ctx.log.info({ cid, bytes: image.length, ...info, ip }, "Monacard image uploaded");
        return send(reply, 200, { success: { cid } });
      } finally {
        running--;
      }
    } catch (e) {
      if (e instanceof UploadError) {
        if (e.status >= 500) ctx.log.warn({ err: e.message, ip }, "upload_image");
        return send(reply, e.status, { error: { message: redactText(e.message) } });
      }
      throw e;
    }
  };

  // its own body parser (bytes, up to 10 MB) without touching the rest of the server
  app.register(async (sub) => {
    sub.removeAllContentTypeParsers();
    sub.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: BODY_LIMIT }, (_r, b, done) =>
      done(null, b),
    );
    sub.options(UPLOAD_PATH, async (_req, reply) => {
      cors(reply);
      return reply.code(204).send();
    });
    sub.post(UPLOAD_PATH, { bodyLimit: BODY_LIMIT }, handler);
    sub.get(UPLOAD_PATH, async (_req, reply) => {
      cors(reply);
      return send(reply, 405, {
        error: {
          message:
            'Use POST with multipart/form-data (field "image"). POST の multipart/form-data（image という欄）で送ってください。',
        },
      });
    });
    // a body over the limit: Fastify answers 413 before the handler; give it our shape
    sub.setErrorHandler((error, _req, reply) => {
      const err = error as Error & { statusCode?: number };
      const status = err.statusCode ?? 500;
      cors(reply);
      if (status === 413) {
        return send(reply, 413, {
          error: { message: "The image must be under 10MB. 画像は 10MB 未満にしてください。" },
        });
      }
      if (status >= 500) ctx.log.error({ err: err.message }, "upload_image failed");
      return send(reply, status, {
        error: {
          message:
            status >= 500 ? "Internal server error. サーバーの内部エラーです。" : `${err.message}`,
        },
      });
    });
  });
}
