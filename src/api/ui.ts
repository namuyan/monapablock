import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiContext } from "./context.ts";

/**
 * The web UI: static files under ui/ served on /ui/ (no build step), plus /ui/config.json
 * with the settings the pages need. Files are read once and kept in memory.
 */

export const UI_DIR = fileURLToPath(new URL("../../ui/", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/** Images may come from the configured IPFS gateway on another origin (thumbnails are /thumb/). */
export function uiCsp(...bases: (string | null)[]): string {
  const origins = new Set<string>();
  for (const b of bases) if (b !== null && /^https?:\/\//.test(b)) origins.add(new URL(b).origin);
  const img = ["'self' data:", ...origins].join(" ");
  return [
    "default-src 'self'",
    `img-src ${img}`,
    "style-src 'self' 'unsafe-inline'",
    // Vue compiles the components' templates at run time (no build step)
    "script-src 'self' 'unsafe-eval'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

interface Cached {
  type: string;
  body: Buffer;
  etag: string;
}

const files = new Map<string, Promise<Cached | null>>();

async function load(rel: string): Promise<Cached | null> {
  const full = path.resolve(UI_DIR, rel);
  if (!full.startsWith(UI_DIR)) return null;
  try {
    if (!(await stat(full)).isFile()) return null;
  } catch {
    return null;
  }
  const body = await readFile(full);
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`;
  return { type: TYPES[path.extname(full)] ?? "application/octet-stream", body, etag };
}

/** The settings a page needs (read by ui/lib/config.js). */
export interface Feature {
  /** key of the description in ui/messages.js (features.<id>) */
  id: string;
  path: string;
  enabled: boolean;
  /** Access-Control-Allow-Origin sent, or null (other sites' scripts cannot read it) */
  cors: string | null;
  /** requests per IP per window, or null (not limited) */
  rate_limit: number | null;
}

/** What this server offers, for the UI's top page (and anyone reading config.json). */
export function features(ctx: ApiContext): { window_s: number; list: Feature[] } {
  const c = ctx.config;
  const limit = (n: number) => (n > 0 ? n : null);
  const rpc = c.rpcPaths[0] ?? "/api/";
  return {
    window_s: c.rateWindowMs / 1000,
    list: [
      {
        id: "rpc",
        path: `${rpc} (POST)`,
        enabled: true,
        cors: c.corsAllowOrigin,
        rate_limit: null,
      },
      {
        id: "status",
        path: `${rpc} (GET)`,
        enabled: true,
        cors: c.corsAllowOrigin,
        rate_limit: null,
      },
      {
        id: "v1",
        path: `${rpc} proxy_to_counterpartyd`,
        enabled: c.coreRpcUrl !== null,
        cors: c.corsAllowOrigin,
        rate_limit: null,
      },
      {
        id: "v2",
        path: "/v2/",
        enabled: c.v2Proxy,
        cors: c.corsAllowOrigin,
        rate_limit: limit(c.rateLimit),
      },
      {
        id: "esplora",
        path: "/esplora/address/<address>/…",
        enabled: ctx.addr.get() !== null,
        cors: null,
        rate_limit: limit(c.rateLimit),
      },
      {
        id: "ipfs",
        path: "/ipfs/<cid>",
        enabled: c.ipfsProxy,
        cors: c.ipfsProxyCrossSite ? "*" : null,
        rate_limit: limit(c.ipfsRateLimit),
      },
      {
        id: "thumb",
        path: "/thumb/<cid>.webp",
        enabled: c.thumbs,
        cors: c.thumbCrossSite ? "*" : null,
        rate_limit: limit(c.thumbRateLimit),
      },
      { id: "healthz", path: "/healthz", enabled: true, cors: null, rate_limit: null },
      { id: "ui", path: "/ui/", enabled: c.ui, cors: null, rate_limit: null },
    ],
  };
}

export function uiConfig(ctx: ApiContext) {
  return {
    features: features(ctx),
    network: ctx.config.network,
    version: ctx.version,
    rpc_path: ctx.config.rpcPaths[0] ?? "/api/",
    v2: ctx.config.v2Proxy,
    ipfs_gateway: ctx.config.uiIpfsGateway,
    thumb_base: ctx.config.thumbs ? "/thumb/" : null,
    quote_assets: ctx.config.quoteAssets,
    cards_browse: ctx.config.uiCardsBrowse,
  };
}

async function serve(req: FastifyRequest, reply: FastifyReply, rel: string, csp: string) {
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  if (rel.split("/").some((s) => s === ".." || s.startsWith("."))) {
    return reply.code(404).type("text/plain").send("Not found");
  }
  let p = files.get(rel);
  if (p === undefined) {
    p = load(rel);
    files.set(rel, p);
  }
  const f = await p;
  if (f === null) {
    files.delete(rel);
    return reply.code(404).type("text/plain").send("Not found");
  }
  reply.header("ETag", f.etag);
  reply.header("Cache-Control", "no-cache");
  reply.header("X-Content-Type-Options", "nosniff");
  if (f.type.startsWith("text/html")) {
    reply.header("Content-Security-Policy", csp);
    reply.header("Referrer-Policy", "same-origin");
  }
  if (req.headers["if-none-match"] === f.etag) return reply.code(304).send();
  return reply.code(200).type(f.type).send(f.body);
}

export function registerUi(app: FastifyInstance, ctx: ApiContext): void {
  const csp = uiCsp(ctx.config.uiIpfsGateway);
  app.get("/", (_req, reply) => reply.redirect("/ui/"));
  app.get("/ui", (_req, reply) => reply.redirect("/ui/"));
  app.get("/ui/config.json", (_req, reply) => {
    reply.header("Cache-Control", "no-cache");
    return reply.type("application/json").send(JSON.stringify(uiConfig(ctx)));
  });
  app.get<{ Params: { "*": string } }>("/ui/*", (req, reply) => {
    let rel: string;
    try {
      rel = decodeURIComponent(req.params["*"] ?? "");
    } catch {
      return reply.code(400).type("text/plain").send("Bad path");
    }
    return serve(req, reply, rel, csp);
  });
}
