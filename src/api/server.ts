import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  LogController,
} from "fastify";
import { esploraTxs, esploraUtxos } from "../esplora/esplora.ts";
import { addressToScript } from "../shared/address.ts";
import { stringifyJson, toJsonText } from "../shared/json.ts";
import { clientIp } from "./client-ip.ts";
import { type ApiContext, isCaughtUp, isCoreCaughtUp } from "./context.ts";
import { isHealthy, isIsolated, NO_PEERS_MESSAGE } from "./health.ts";
import { ipfsHandler } from "./ipfs-proxy.ts";
import { handleRpc, indexUnavailable, type MethodDef, RpcError } from "./jsonrpc.ts";
import { buildMethods } from "./methods/index.ts";
import { isCacheableV2 } from "./protect.ts";
import { redactText } from "./redact.ts";
import { registerRoot } from "./root.ts";
import { thumbHandler } from "./thumbs.ts";
import { registerUi } from "./ui.ts";
import { registerUpload } from "./upload.ts";
import { UpstreamError } from "./upstreams.ts";
import { guardExemptMethod, isGuardExempt, publicGuardState } from "./v9-guard.ts";

/** counterblock's CORS headers (lib/processor/api.py _set_cors_headers). */
const CORS_METHODS = "GET, POST, OPTIONS";
const CORS_HEADERS =
  "DNT,X-Mx-ReqToken,Keep-Alive,User-Agent,X-Requested-With,If-Modified-Since,Cache-Control,Content-Type";

/** Response headers of core that must not be copied through the proxy. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
]);

const ADDRESS_RE = /^[A-Za-z0-9]{20,100}$/;
/** core's route that sends a signed transaction (sendrawtransaction). */
const BROADCAST_PATH = "/v2/bitcoin/transactions";
const TXID_RE = /^[0-9a-fA-F]{64}$/;

function cors(ctx: ApiContext, reply: FastifyReply): void {
  if (ctx.config.corsAllowOrigin === null) return;
  reply.header("Access-Control-Allow-Origin", ctx.config.corsAllowOrigin);
  reply.header("Access-Control-Allow-Methods", CORS_METHODS);
  reply.header("Access-Control-Allow-Headers", CORS_HEADERS);
}

function json(reply: FastifyReply, status: number, body: unknown) {
  return reply.code(status).type("application/json").send(toJsonText(body));
}

/** counterblock GET / (handle_get): health of core and of this service. */
async function statusJson(ctx: ApiContext) {
  const t0 = performance.now();
  const s = await ctx.state.snapshot();
  // core answered the last check (a kept older answer does not count here)
  const coreOk = s.core !== null && s.coreError === null;
  let lastBlock: unknown = "?";
  let lastEvent: unknown = "?";
  if (coreOk) {
    try {
      const r = await ctx.cache.get("status:core", async () => ({
        block: await ctx.core.get("/v2/blocks/last"),
        events: await ctx.core.get<{ event_index: number }[]>("/v2/events", { limit: 1 }),
      }));
      lastBlock = r.block;
      lastEvent = r.events?.[0]?.event_index ?? "?";
    } catch {
      // keep "?"
    }
  }
  const tip = s.tip;
  const result: Record<string, unknown> = {
    "counterparty-server": coreOk ? "OK" : "NOT OK",
    "counterparty-server_ver": coreOk ? s.core?.version : "?",
    "counterparty-server_last_block": lastBlock,
    "counterparty-server_last_message_index": lastEvent,
    "counterparty-server_caught_up": isCoreCaughtUp(s),
    "counterparty-server_check_elapsed": s.coreCheckMs / 1000,
    counterblock: "OK",
    counterblock_ver: `monapablock ${ctx.version}`,
    counterblock_check_elapsed: (performance.now() - t0) / 1000,
    counterblock_error: null,
    counterblock_last_message_index: tip?.last_event_index ?? null,
    counterblock_caught_up: isCaughtUp(s),
    counterblock_cur_block: {
      block_hash: tip?.block_hash ?? "??",
      block_index: tip?.block_index ?? "??",
    },
    counterblock_last_processed_block: {
      block_hash: tip?.block_hash ?? "??",
      block_index: tip?.block_index ?? "??",
    },
  };
  const guard = ctx.v9Guard?.get() ?? null;
  if (ctx.v9Guard) result.v9_guard = guard === null ? null : publicGuardState(guard);
  let status = 200;
  if (guard?.blocking) {
    status = 503;
    result.ERROR = `v9_reference_${guard.status}`;
  } else if (!coreOk) {
    status = 500;
    result.ERROR = "counterparty-server_api_contact_error";
  } else if (!result["counterparty-server_caught_up"]) {
    status = 510;
    result.ERROR = "counterparty-server_not_caught_up";
  } else if (!result.counterblock_caught_up) {
    status = 511;
    result.ERROR = "counterblock_not_caught_up";
  } else {
    result.ERROR = null;
  }
  return { status, body: result };
}

function forwardHeaders(req: FastifyRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ["accept", "content-type", "accept-language"]) {
    const v = req.headers[name];
    if (typeof v === "string") headers[name] = v;
  }
  return headers;
}

function copyHeaders(res: Response): [string, string][] {
  const out: [string, string][] = [];
  res.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name)) out.push([name, value]);
  });
  return out;
}

async function proxyV2(ctx: ApiContext, req: FastifyRequest, reply: FastifyReply) {
  const method = req.method;
  const path = req.url.split("?")[0] ?? "";
  if (method === "POST" && !ctx.config.v2PostPaths.includes(path.replace(/\/+$/, ""))) {
    return json(reply, 405, { error: "Method not allowed through monapablock" });
  }
  if (method === "POST" && path.replace(/\/+$/, "") === BROADCAST_PATH && isIsolated(ctx)) {
    reply.header("retry-after", 60);
    return json(reply, 503, { error: NO_PEERS_MESSAGE });
  }
  const url = ctx.config.coreUrl + req.url;
  const init = (): RequestInit => ({
    method,
    headers: forwardHeaders(req),
    body: method === "POST" ? (req.body as string | undefined) : undefined,
    signal: AbortSignal.timeout(ctx.config.upstreamTimeoutMs),
  });
  try {
    if (method === "GET" && ctx.v2Cache.enabled && isCacheableV2(req.url)) {
      const accept = String(req.headers.accept ?? "");
      const { response, cached } = await ctx.v2Cache.load(`${accept} ${req.url}`, async () => {
        const res = await ctx.coreFetch(url, init());
        return {
          status: res.status,
          headers: copyHeaders(res),
          body: res.ok
            ? Buffer.from(await res.arrayBuffer())
            : Buffer.from(redactText(await res.text())),
        };
      });
      if (!response) return json(reply, 502, { error: "counterparty-core is unreachable" });
      reply.code(response.status);
      for (const [k, v] of response.headers) reply.header(k, v);
      reply.header("x-monapablock-cache", cached ? "HIT" : "MISS");
      return reply.send(response.body);
    }
    const res = await ctx.coreFetch(url, init());
    reply.code(res.status);
    for (const [k, v] of copyHeaders(res)) reply.header(k, v);
    // core's errors can name the address of Monacoin Core
    if (!res.ok) return reply.send(redactText(await res.text()));
    return reply.send(
      res.body ? Readable.fromWeb(res.body as import("node:stream/web").ReadableStream) : "",
    );
  } catch (e) {
    ctx.log.warn({ err: (e as Error).message }, "v2 proxy: core unreachable");
    return json(reply, 502, { error: "counterparty-core is unreachable" });
  }
}

/**
 * Per-IP limits (per 30 seconds): /v2/* and /esplora/* (MB_RATE_LIMIT), and the counterblock
 * JSON-RPC and status on MB_RPC_PATHS (MB_CB_RATE_LIMIT). /ipfs/ and /thumb/ count in their
 * handlers.
 */
function rateLimitHook(ctx: ApiContext) {
  const rpcPaths = new Set(ctx.config.rpcPaths);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method === "OPTIONS") return;
    const path = req.url;
    const pathname = path.split("?")[0] ?? path;
    let limiter: typeof ctx.rateLimiter;
    let limit: number;
    let rpc = false;
    if (
      path === "/v2" ||
      path.startsWith("/v2/") ||
      path.startsWith("/v2?") ||
      path.startsWith("/esplora/")
    ) {
      limiter = ctx.rateLimiter;
      limit = ctx.config.rateLimit;
    } else if (rpcPaths.has(pathname)) {
      limiter = ctx.cbRateLimiter;
      limit = ctx.config.cbRateLimit;
      rpc = true;
    } else {
      return;
    }
    const d = limiter.check(clientIp(ctx.config.trustProxy, req));
    if (!d) return;
    reply.header("x-ratelimit-limit", limit);
    reply.header("x-ratelimit-reset", d.resetSeconds);
    if (!d.allowed) {
      reply.header("retry-after", d.resetSeconds);
      cors(ctx, reply);
      const message = `Too many requests: ${limit} per ${ctx.config.rateWindowMs / 1000} seconds`;
      if (rpc && req.method === "POST") {
        return json(reply, 429, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
      }
      return json(reply, 429, { error: message });
    }
  };
}

/**
 * v9 reference check (MB_V9_URL): while it blocks, every path except the ones that do not read
 * the ledger (isGuardExempt) answers 503. The status JSON (GET on MB_RPC_PATHS) answers itself,
 * with the reason; on the JSON-RPC (POST on MB_RPC_PATHS) the Monacoin-only methods
 * (GUARD_EXEMPT_METHODS) still work.
 */
function v9GuardHook(ctx: ApiContext) {
  const rpcPaths = new Set(ctx.config.rpcPaths);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const s = ctx.v9Guard?.blocking();
    if (!s || req.method === "OPTIONS" || isGuardExempt(req.url)) return;
    const pathname = req.url.split("?")[0] ?? req.url;
    const rpc = rpcPaths.has(pathname);
    if (rpc && req.method === "GET") return;
    if (
      rpc &&
      req.method === "POST" &&
      typeof req.body === "string" &&
      guardExemptMethod(req.body)
    ) {
      return;
    }
    cors(ctx, reply);
    reply.header("retry-after", 60);
    reply.header("x-monapablock-v9-guard", s.status);
    const message = `Stopped by the v9 reference check: ${redactText(s.reason ?? s.status)}`;
    const detail = publicGuardState(s);
    if (rpc) {
      return json(reply, 503, {
        jsonrpc: "2.0",
        error: { code: -32000, message, data: { v9_guard: detail } },
        id: null,
      });
    }
    return json(reply, 503, { error: message, v9_guard: detail });
  };
}

async function esploraHandler(
  ctx: ApiContext,
  reply: FastifyReply,
  url: string,
  address: string,
  work: () => Promise<unknown>,
) {
  const script = ADDRESS_RE.test(address) ? addressToScript(address, ctx.config.network) : null;
  if (!script) {
    return reply.code(400).type("text/plain").send("Invalid address");
  }
  try {
    // the serialized body is cached until the next block (re-serializing dominated cache hits)
    // and until the mempool transactions of this address change (/utxo and /txs include
    // them); other addresses keep their entries when the mempool moves
    const reader = ctx.addr.get();
    const addrTip = reader?.tip()?.height ?? null;
    const txids = ctx.config.addrMempool && reader ? reader.mempoolTxids(script) : [];
    const mp =
      txids.length === 0 ? "-" : createHash("sha1").update(txids.join(",")).digest("base64url");
    const body = await ctx.cache.get(`esplora:${addrTip}:${mp}:${url}`, async () =>
      stringifyJson(await work()),
    );
    return reply.code(200).type("application/json").send(body);
  } catch (e) {
    const status = e instanceof RpcError ? 503 : e instanceof UpstreamError ? 502 : 500;
    ctx.log.warn({ err: (e as Error).message, address }, "esplora request failed");
    return reply
      .code(status)
      .type("text/plain")
      .send(redactText((e as Error).message, ctx.config));
  }
}

export interface ServerOptions {
  methods?: Map<string, MethodDef>;
}

export function buildServer(ctx: ApiContext, options: ServerOptions = {}): FastifyInstance {
  const methods = options.methods ?? buildMethods();
  const app = Fastify({
    loggerInstance: ctx.log as unknown as FastifyBaseLogger,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: ctx.config.bodyLimit,
  });

  // Bodies are kept as text: JSON-RPC is parsed with exact integers, /v2 POSTs are forwarded as is.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body));

  // CORS of the Esplora adapter (MB_ESPLORA_CROSS_SITE), set before the limit so a 429 has it too
  if (ctx.config.esploraCrossSite) {
    app.addHook("onRequest", async (req, reply) => {
      if (req.url.startsWith("/esplora/")) reply.header("Access-Control-Allow-Origin", "*");
    });
  }
  app.addHook("onRequest", rateLimitHook(ctx));
  // preHandler: the JSON-RPC body is parsed by then (Monacoin-only methods pass)
  if (ctx.v9Guard) app.addHook("preHandler", v9GuardHook(ctx));
  // an API and its demo pages: nothing here is for search engines (mainnet included)
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("X-Robots-Tag", "noindex, nofollow");
    return payload;
  });
  app.get("/robots.txt", async (_req, reply) =>
    reply
      .type("text/plain; charset=utf-8")
      .header("Cache-Control", "public, max-age=86400")
      .send("User-agent: *\nDisallow: /\n"),
  );

  for (const path of ctx.config.rpcPaths) {
    app.options(path, async (_req, reply) => {
      cors(ctx, reply);
      return reply.code(204).send();
    });
    app.get(path, async (_req, reply) => {
      cors(ctx, reply);
      const { status, body } = indexUnavailable(ctx) ?? (await statusJson(ctx));
      return json(reply, status, body);
    });
    app.post(path, async (req, reply) => {
      cors(ctx, reply);
      const raw = typeof req.body === "string" ? req.body : "";
      const { status, body } = await handleRpc(raw, methods, ctx, {
        ip: clientIp(ctx.config.trustProxy, req),
      });
      return json(reply, status, body);
    });
  }

  app.get("/healthz", async (_req, reply) => {
    const ok = await isHealthy(ctx);
    return reply
      .code(ok ? 200 : 503)
      .type("text/plain")
      .send(ok ? "Healthy" : "Unhealthy");
  });

  if (ctx.config.v2Proxy) {
    const handler = (req: FastifyRequest, reply: FastifyReply) => proxyV2(ctx, req, reply);
    for (const url of ["/v2", "/v2/*"]) {
      app.route({ method: ["GET", "HEAD", "POST"], url, handler });
      app.options(url, async (_req, reply) => {
        cors(ctx, reply);
        return reply.code(204).send();
      });
    }
  }

  app.get<{ Params: { address: string } }>("/esplora/address/:address/utxo", (req, reply) =>
    esploraHandler(ctx, reply, req.url, req.params.address, () =>
      esploraUtxos(ctx, req.params.address),
    ),
  );
  app.get<{ Params: { address: string } }>("/esplora/address/:address/txs", (req, reply) =>
    esploraHandler(ctx, reply, req.url, req.params.address, () =>
      esploraTxs(ctx, req.params.address, "all"),
    ),
  );
  app.get<{ Params: { address: string; last?: string } }>(
    "/esplora/address/:address/txs/chain",
    (req, reply) =>
      esploraHandler(ctx, reply, req.url, req.params.address, () =>
        esploraTxs(ctx, req.params.address, "chain"),
      ),
  );
  app.get<{ Params: { address: string; last: string } }>(
    "/esplora/address/:address/txs/chain/:last",
    (req, reply) => {
      if (!TXID_RE.test(req.params.last)) {
        return reply.code(400).type("text/plain").send("Invalid txid");
      }
      return esploraHandler(ctx, reply, req.url, req.params.address, () =>
        esploraTxs(ctx, req.params.address, "chain", req.params.last.toLowerCase()),
      );
    },
  );

  if (ctx.config.ipfsProxy) {
    const handler = (req: FastifyRequest, reply: FastifyReply) => ipfsHandler(ctx, req, reply);
    app.route({ method: ["GET", "HEAD"], url: "/ipfs/*", handler });
  }
  if (ctx.config.thumbs) {
    const handler = (req: FastifyRequest, reply: FastifyReply) => thumbHandler(ctx, req, reply);
    app.route({ method: ["GET", "HEAD"], url: "/thumb/*", handler });
  }
  registerUpload(app, ctx);
  registerRoot(app, ctx);
  if (ctx.config.ui) registerUi(app, ctx);

  app.setNotFoundHandler((_req, reply) => json(reply, 404, { error: "Not found" }));
  app.setErrorHandler((err, _req, reply) => {
    const e = err as Error & { statusCode?: number };
    const status = e.statusCode ?? 500;
    if (status >= 500) ctx.log.error({ err: e.message }, "request failed");
    return json(reply, status, { error: status >= 500 ? "Internal server error" : e.message });
  });
  return app;
}
