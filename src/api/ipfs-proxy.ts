import type { FastifyReply, FastifyRequest } from "fastify";
import { isKnownCid } from "../shared/monacard.ts";
import { clientIp } from "./client-ip.ts";
import type { ApiContext } from "./context.ts";
import { redactText } from "./redact.ts";

/**
 * GET /ipfs/<cid>[/path]: content from the IPFS node (kubo's /api/v0/cat), for CIDs seen on
 * chain only (Monacard images, ipfs:// asset info), so this is not an open gateway. kubo is
 * asked with offline=true: only what the node already holds (pinned by `index`) is served,
 * and a request never makes the node search the network. Content under a CID never changes,
 * so responses are cached here (bytes-bounded LRU) and marked immutable for browsers.
 */

const PATH_RE = /^\/ipfs\/([A-Za-z0-9]+)((?:\/[^?#]*)?)(?:\?.*)?$/;
const CAT_TIMEOUT_MS = 15_000;
const ONE_YEAR_S = 365 * 24 * 60 * 60;

export interface IpfsContent {
  type: string;
  body: Buffer;
}

/** LRU of contents bounded by total bytes (content addressed: never invalidated). */
export class BytesLru {
  private readonly map = new Map<string, IpfsContent>();
  private readonly inflight = new Map<string, Promise<IpfsContent>>();
  private bytes = 0;
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  async load(key: string, compute: () => Promise<IpfsContent>): Promise<IpfsContent> {
    const hit = this.map.get(key);
    if (hit !== undefined) {
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    const running = this.inflight.get(key);
    if (running !== undefined) return running;
    const p = compute()
      .then((v) => {
        this.put(key, v);
        return v;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private put(key: string, v: IpfsContent): void {
    if (v.body.length > this.maxBytes / 4) return;
    this.map.set(key, v);
    this.bytes += v.body.length;
    while (this.bytes > this.maxBytes) {
      const oldest = this.map.entries().next();
      if (oldest.done) break;
      this.map.delete(oldest.value[0]);
      this.bytes -= oldest.value[1].body.length;
    }
  }
}

export class IpfsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Content type from the first bytes (kubo's cat does not say). */
export function sniffType(b: Buffer, path: string): string {
  const hex = b.subarray(0, 12).toString("hex");
  if (hex.startsWith("89504e470d0a1a0a")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (hex.startsWith("474946383")) return "image/gif";
  if (hex.startsWith("52494646") && b.subarray(8, 12).toString("latin1") === "WEBP")
    return "image/webp";
  if (b.subarray(4, 12).toString("latin1").startsWith("ftypavif")) return "image/avif";
  const head = b.subarray(0, 512).toString("utf8").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>/]/i.test(head)) return "image/svg+xml";
  if (/\.json$/i.test(path) || head.startsWith("{") || head.startsWith("["))
    return "application/json";
  return "application/octet-stream";
}

async function cat(ctx: ApiContext, arg: string): Promise<IpfsContent> {
  const api = ctx.config.ipfsApiUrl;
  if (api === null) throw new IpfsError(503, "MB_IPFS is off");
  const max = ctx.config.ipfsProxyMaxBytes;
  const q = new URLSearchParams({ arg, offline: "true", length: String(max + 1) });
  let res: Response;
  try {
    res = await ctx.ipfsFetch(`${api}/api/v0/cat?${q}`, {
      method: "POST",
      signal: AbortSignal.timeout(CAT_TIMEOUT_MS),
    });
  } catch (e) {
    throw new IpfsError(502, `IPFS node is unreachable: ${(e as Error).message}`);
  }
  if (!res.ok) {
    const text = await res.text();
    let message = text;
    try {
      message = String((JSON.parse(text) as { Message?: unknown }).Message ?? text);
    } catch {
      // not JSON
    }
    if (/not found|offline|no link named/i.test(message))
      throw new IpfsError(404, "Not available on this node");
    if (/is a directory/i.test(message)) throw new IpfsError(404, "Not a file");
    throw new IpfsError(502, `IPFS node returned ${res.status}`);
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > max) throw new IpfsError(413, `Content is larger than ${max} bytes`);
  return { type: sniffType(body, arg), body };
}

function plain(reply: FastifyReply, status: number, text: string) {
  return reply.code(status).type("text/plain; charset=utf-8").send(text);
}

export async function ipfsHandler(ctx: ApiContext, req: FastifyRequest, reply: FastifyReply) {
  const m = PATH_RE.exec(req.url);
  if (m === null) return plain(reply, 400, "Invalid IPFS path");
  const cid = m[1] as string;
  let path: string;
  try {
    path = decodeURIComponent((m[2] ?? "").replace(/^\/+|\/+$/g, ""));
  } catch {
    return plain(reply, 400, "Invalid IPFS path");
  }
  if (path.split("/").some((s) => s === ".." || s === ".")) {
    return plain(reply, 400, "Invalid IPFS path");
  }
  const cfg = ctx.config;
  if (cfg.ipfsProxyCrossSite) {
    reply.header("Access-Control-Allow-Origin", "*");
  } else if (req.headers["sec-fetch-site"] === "cross-site") {
    // browsers mark requests from other sites (an <img> on another page included)
    return plain(reply, 403, "This content is served to this site only");
  }
  const d = ctx.ipfsRateLimiter.check(clientIp(ctx.config.trustProxy, req));
  if (d !== null && !d.allowed) {
    reply.header("retry-after", d.resetSeconds);
    return plain(
      reply,
      429,
      `Too many requests: ${cfg.ipfsRateLimit} per ${cfg.rateWindowMs / 1000} seconds`,
    );
  }
  const db = ctx.db;
  if (db === null) {
    // the CIDs on the chain are known from monapablock.db only
    return plain(reply, 503, `index is not available: ${ctx.indexDb.lastError ?? "unknown"}`);
  }
  if (!isKnownCid(db, cid)) return plain(reply, 404, "Unknown CID");
  const arg = path === "" ? cid : `${cid}/${path}`;
  const etag = `"${arg}"`;
  reply.header("ETag", etag);
  reply.header("Cache-Control", `public, max-age=${ONE_YEAR_S}, immutable`);
  if (req.headers["if-none-match"] === etag) return reply.code(304).send();
  let c: IpfsContent;
  try {
    c = await ctx.ipfsCache.load(arg, () => cat(ctx, arg));
  } catch (e) {
    reply.removeHeader("Cache-Control");
    reply.removeHeader("ETag");
    if (e instanceof IpfsError) {
      if (e.status >= 500) ctx.log.warn({ err: e.message, arg }, "ipfs proxy");
      return plain(reply, e.status, redactText(e.message));
    }
    throw e;
  }
  // a stored SVG or HTML must not run scripts on this origin
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  return reply.code(200).type(c.type).send(c.body);
}
