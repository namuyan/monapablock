import { reindexRequired } from "../indexer/db.ts";
import { type Json, parseJson, RawJson, stringifyJson } from "../shared/json.ts";
import { type ApiContext, isCaughtUp } from "./context.ts";

/**
 * counterblock-compatible JSON-RPC 2.0 (counterblock lib/processor/api.py handle_post
 * and the python json-rpc package it used). Response shapes, including the
 * unwrapped "Invalid Request" object and HTTP 525, follow counterblock.
 */

export type Params = Record<string, Json>;

export interface RequestInfo {
  ip: string;
}

export interface MethodDef {
  /** Accepted parameter names ("any" accepts everything); any other name is "Invalid params". */
  params: readonly string[] | "any";
  /** Names that must be present. */
  required?: readonly string[];
  fn: (params: Params, ctx: ApiContext, req: RequestInfo) => Promise<unknown> | unknown;
  /**
   * "block": the result depends only on the params and the indexed block, so its JSON text
   * is cached until the next block (ctx.cache) and shared by every caller. Large answers
   * (get_markets_list ~160 KB) are then serialized once per block, not per request.
   */
  cache?: "block";
}

/** A failure reported to the caller as counterblock's "Server error" (python Exception). */
export class RpcError extends Error {
  readonly type: string;
  constructor(message: string, type = "Exception") {
    super(message);
    this.name = "RpcError";
    this.type = type;
  }
}

export interface RpcResponse {
  status: number;
  body: unknown;
}

const INVALID_REQUEST = "Invalid JSON-RPC 2.0 request format";

function invalidRequest(data: string): RpcResponse {
  return { status: 200, body: { message: "Invalid Request", data, code: -32600 } };
}

function errorResponse(id: Json, error: Record<string, unknown>): RpcResponse {
  return { status: 200, body: { jsonrpc: "2.0", error, id } };
}

export function serverError(message: string, type = "Exception"): Record<string, unknown> {
  return { message: "Server error", data: { message, args: [message], type }, code: -32000 };
}

export const NOT_CAUGHT_UP: RpcResponse = {
  status: 525,
  body: {
    message: "Server error",
    data: "Server is not caught up. Please try again later.",
    code: -32000,
  },
};

/** monapablock.db is missing or has another schema (`index` has not run yet): HTTP 503. */
export function indexUnavailable(ctx: ApiContext): RpcResponse | null {
  if (ctx.db !== null) {
    // after a schema upgrade that asks for a reindex, the data would be incomplete
    const reason = reindexRequired(ctx.db);
    if (reason === null) return null;
    return {
      status: 503,
      body: {
        message: "Server error",
        data: `index is not available: ${reason}; run \`monapablock reindex\``,
        code: -32000,
      },
    };
  }
  return {
    status: 503,
    body: {
      message: "Server error",
      data: `index is not available: ${ctx.indexDb.lastError ?? "unknown"}`,
      code: -32000,
    },
  };
}

export async function handleRpc(
  rawBody: string,
  methods: ReadonlyMap<string, MethodDef>,
  ctx: ApiContext,
  req: RequestInfo,
): Promise<RpcResponse> {
  const unavailable = indexUnavailable(ctx);
  if (unavailable) return unavailable;
  if (!isCaughtUp(await ctx.state.snapshot())) return NOT_CAUGHT_UP;

  let request: Json;
  try {
    request = parseJson(rawBody);
  } catch {
    return invalidRequest(INVALID_REQUEST);
  }
  if (
    request === null ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    !("id" in request) ||
    request.jsonrpc !== "2.0" ||
    typeof request.method !== "string" ||
    request.method === ""
  ) {
    return invalidRequest(INVALID_REQUEST);
  }
  const id = request.id ?? null;
  const rawParams = request.params;
  // counterblock rejects only *truthy* non-objects, so `[]` (and 0, "", null) pass as no params.
  const empty =
    rawParams === undefined ||
    rawParams === null ||
    rawParams === false ||
    rawParams === 0 ||
    rawParams === "" ||
    (Array.isArray(rawParams) && rawParams.length === 0);
  if (!empty && (typeof rawParams !== "object" || Array.isArray(rawParams))) {
    return invalidRequest(
      "Arguments must be passed as a JSON object (list of unnamed arguments not supported)",
    );
  }
  const params = (empty ? {} : rawParams) as Params;

  const def = methods.get(request.method);
  if (!def) return errorResponse(id, { message: "Method not found", code: -32601 });

  const accepted = def.params;
  const unknown =
    accepted === "any" ? [] : Object.keys(params).filter((k) => !accepted.includes(k));
  const missing = (def.required ?? []).filter((k) => !(k in params));
  if (unknown.length > 0 || missing.length > 0) {
    const message =
      unknown.length > 0
        ? `${request.method}() got an unexpected keyword argument '${unknown[0]}'`
        : `${request.method}() missing required argument: '${missing[0]}'`;
    return errorResponse(id, {
      message: "Invalid params",
      data: { message, args: [message], type: "TypeError" },
      code: -32602,
    });
  }

  try {
    if (def.cache === "block") {
      const method = request.method;
      const text = await ctx.cache.get(`rpc:${method}:${stringifyJson(params)}`, async () =>
        stringifyJson((await def.fn(params, ctx, req)) ?? null),
      );
      return {
        status: 200,
        body: new RawJson(`{"jsonrpc":"2.0","result":${text},"id":${stringifyJson(id)}}`),
      };
    }
    const result = await def.fn(params, ctx, req);
    return { status: 200, body: { jsonrpc: "2.0", result: result ?? null, id } };
  } catch (e) {
    if (e instanceof RpcError) return errorResponse(id, serverError(e.message, e.type));
    const err = e as Error;
    ctx.log.warn({ method: request.method, err: err.message }, "method failed");
    return errorResponse(id, serverError(err.message, err.name || "Exception"));
  }
}
