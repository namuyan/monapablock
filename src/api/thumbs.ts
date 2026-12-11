import { existsSync } from "node:fs";
import type { FastifyReply, FastifyRequest } from "fastify";
import { openThumbDb, type ThumbDb } from "../indexer/thumbs.ts";
import { isCid } from "../shared/monacard.ts";
import { clientIp } from "./client-ip.ts";
import type { ApiContext } from "./context.ts";
import type { IpfsContent } from "./ipfs-proxy.ts";

/**
 * GET /thumb/<cid>.webp: the WebP thumbnail of a Monacard image, made by `index`
 * (src/indexer/thumbs.ts) into MB_DATA_DIR/thumbs.db. Only that database is read (no IPFS node
 * here), so this is cheap; by default other sites may use it too (CORS *). 404 until it is made.
 */

const PATH_RE = /^\/thumb\/([A-Za-z0-9]+)\.webp(?:\?.*)?$/;
/** Not immutable: a thumbnail is made again when the size settings change. */
const MAX_AGE_S = 30 * 24 * 60 * 60;

class NotMade extends Error {}

function plain(reply: FastifyReply, status: number, text: string) {
  return reply.code(status).type("text/plain; charset=utf-8").send(text);
}

const readers = new WeakMap<ApiContext, ThumbDb>();

/** This worker's read-only connection to thumbs.db (opened once it exists). */
function reader(ctx: ApiContext): ThumbDb | null {
  let db = readers.get(ctx);
  if (db === undefined) {
    if (!existsSync(ctx.config.thumbDbPath)) return null;
    db = openThumbDb(ctx.config.thumbDbPath, { readonly: true });
    readers.set(ctx, db);
  }
  return db;
}

async function load(ctx: ApiContext, cid: string): Promise<IpfsContent> {
  const db = reader(ctx);
  const row = db?.prepare("SELECT body FROM thumb_bodies WHERE cid = ?").get(cid) as
    | { body: Buffer }
    | undefined;
  if (row === undefined) throw new NotMade();
  return { type: "image/webp", body: row.body };
}

export async function thumbHandler(ctx: ApiContext, req: FastifyRequest, reply: FastifyReply) {
  const m = PATH_RE.exec(req.url);
  const cid = m?.[1];
  if (cid === undefined || !isCid(cid)) return plain(reply, 404, "Not found");
  const cfg = ctx.config;
  if (cfg.thumbCrossSite) {
    reply.header("Access-Control-Allow-Origin", "*");
  } else if (req.headers["sec-fetch-site"] === "cross-site") {
    return plain(reply, 403, "This content is served to this site only");
  }
  const d = ctx.thumbRateLimiter.check(clientIp(ctx.config.trustProxy, req));
  if (d !== null && !d.allowed) {
    reply.header("retry-after", d.resetSeconds);
    return plain(
      reply,
      429,
      `Too many requests: ${cfg.thumbRateLimit} per ${cfg.rateWindowMs / 1000} seconds`,
    );
  }
  let c: IpfsContent;
  try {
    c = await ctx.thumbCache.load(cid, () => load(ctx, cid));
  } catch (e) {
    if (e instanceof NotMade) {
      // made within minutes once the IPFS node has the image
      reply.header("Cache-Control", "no-store");
      return plain(reply, 404, "Thumbnail is not made yet");
    }
    throw e;
  }
  const etag = `"thumb-${cid}-${c.body.length}"`;
  reply.header("ETag", etag);
  reply.header("Cache-Control", `public, max-age=${MAX_AGE_S}`);
  reply.header("X-Content-Type-Options", "nosniff");
  if (req.headers["if-none-match"] === etag) return reply.code(304).send();
  return reply.code(200).type(c.type).send(c.body);
}
