import { parseJson, stringifyJson } from "./json.js";

/**
 * A small client for monapablock: counterblock-compatible JSON-RPC (/api/) and
 * counterparty-core's API v2 through the /v2 proxy. No framework, no dependency:
 * copy this file (and json.js) into another project as is.
 *
 *   const api = new MonapaClient({ base: "https://example.org" });
 *   const balances = await api.rpc("get_normalized_balances", { addresses: ["M..."] });
 *   const asset = await api.v2("/v2/assets/XMP", { verbose: true });
 *
 * Every failure is an ApiError whose `kind` says what went wrong:
 *   "network"  the server could not be reached (offline, CORS, DNS)
 *   "http"     the server answered with an HTTP error (status: 429, 502, 525 …)
 *   "rpc"      the JSON-RPC call failed (code: -32601 no such method, -32000 server error …)
 *   "parse"    the answer was not JSON
 */

/**
 * @typedef {object} RequestRecord
 * @property {number} id
 * @property {"rpc"|"v2"|"get"} kind
 * @property {string} method  HTTP method
 * @property {string} url
 * @property {string|null} body
 * @property {string} label   JSON-RPC method or path, for display
 * @property {number} startedAt
 * @property {number|null} ms
 * @property {number|null} status
 * @property {string|null} error
 */

export class ApiError extends Error {
  /**
   * @param {"network"|"http"|"rpc"|"parse"} kind
   * @param {string} message
   * @param {{status?: number, code?: number, data?: unknown, retryAfter?: number|null, request?: RequestRecord}} [info]
   */
  constructor(kind, message, info = {}) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = info.status ?? null;
    this.code = info.code ?? null;
    this.data = info.data ?? null;
    this.retryAfter = info.retryAfter ?? null;
    this.request = info.request ?? null;
  }
}

let nextId = 1;

export class MonapaClient {
  /**
   * @param {object} [options]
   * @param {string} [options.base]     origin of monapablock ("" = this site)
   * @param {string} [options.rpcPath]  JSON-RPC path (default "/api/")
   * @param {typeof fetch} [options.fetch]
   * @param {(r: RequestRecord) => void} [options.onRequest]  called when a request starts and ends
   * @param {number} [options.timeoutMs]
   */
  constructor(options = {}) {
    this.base = (options.base ?? "").replace(/\/+$/, "");
    this.rpcPath = options.rpcPath ?? "/api/";
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.onRequest = options.onRequest ?? (() => {});
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  /**
   * Call a counterblock-compatible method. Returns `result`.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   */
  async rpc(method, params = {}) {
    const body = stringifyJson({ jsonrpc: "2.0", id: nextId, method, params });
    const res = await this.#send("rpc", "POST", this.base + this.rpcPath, body, method);
    const json = res.json;
    if (json !== null && typeof json === "object" && "error" in json && json.error) {
      const e = json.error;
      // counterblock puts the real message of a -32000 "Server error" in data.message
      const message = e.data?.message ?? e.message ?? "JSON-RPC error";
      throw new ApiError("rpc", String(message), {
        status: res.status,
        code: e.code,
        data: e.data ?? null,
        request: res.record,
      });
    }
    return json?.result;
  }

  /**
   * GET from API v2 (through monapablock's /v2 proxy). Returns `result`.
   * @param {string} path   e.g. "/v2/assets/XMP"
   * @param {Record<string, string|number|boolean|null|undefined>} [query]
   */
  async v2(path, query = {}) {
    return (await this.v2Raw(path, query)).result;
  }

  /** Like v2() but returns the whole body ({ result, next_cursor, result_count }). */
  async v2Raw(path, query = {}) {
    const res = await this.#send("v2", "GET", this.base + path + toQuery(query), null, path);
    return res.json ?? {};
  }

  /** GET the status JSON (counterblock GET /api/). Errors (500, 510, 511) still return the body. */
  async status() {
    const res = await this.#send("get", "GET", this.base + this.rpcPath, null, "status", true);
    return { status: res.status, body: res.json };
  }

  /**
   * The request as a curl command line (for copying into a terminal).
   * @param {RequestRecord} r
   */
  static curl(r) {
    const url = new URL(r.url, globalThis.location?.href ?? "http://localhost/").href;
    if (r.method === "GET") return `curl '${url}'`;
    return `curl -X POST -H 'Content-Type: application/json' -d '${(r.body ?? "").replaceAll("'", "'\\''")}' '${url}'`;
  }

  async #send(kind, method, url, body, label, acceptErrorStatus = false) {
    /** @type {RequestRecord} */
    const record = {
      id: nextId++,
      kind,
      method,
      url,
      body,
      label,
      startedAt: Date.now(),
      ms: null,
      status: null,
      error: null,
    };
    this.onRequest(record);
    const done = (status, error) => {
      record.ms = Date.now() - record.startedAt;
      record.status = status;
      record.error = error;
      this.onRequest(record);
    };
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers: body === null ? {} : { "Content-Type": "application/json" },
        body: body ?? undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const timeout = e instanceof DOMException && e.name === "TimeoutError";
      const message = timeout ? "timeout" : String(e?.message ?? e);
      done(null, message);
      throw new ApiError("network", message, { request: record });
    }
    const text = await res.text();
    let json = null;
    let parsed = true;
    try {
      json = text === "" ? null : parseJson(text);
    } catch {
      parsed = false;
    }
    if (!res.ok && !(acceptErrorStatus && parsed)) {
      const message =
        (parsed && (json?.error?.message ?? json?.error ?? json?.message)) ||
        text.slice(0, 300) ||
        res.statusText;
      done(res.status, String(message));
      const retry = Number(res.headers.get("retry-after"));
      throw new ApiError("http", String(message), {
        status: res.status,
        data: json,
        retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
        request: record,
      });
    }
    if (!parsed) {
      done(res.status, "not JSON");
      throw new ApiError("parse", "The response is not JSON", {
        status: res.status,
        data: text.slice(0, 300),
        request: record,
      });
    }
    done(res.status, null);
    return { status: res.status, json, record };
  }
}

/** @param {Record<string, unknown>} query */
function toQuery(query) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s === "" ? "" : `?${s}`;
}
