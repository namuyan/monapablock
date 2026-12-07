import { describeFetchError } from "../core-client/client.ts";
import { type Json, parseJson, stringifyJson } from "../shared/json.ts";
import type { Semaphore } from "../shared/lru.ts";

/** An upstream (Monacoin Core, core v1) failed or answered with an error. */
export class UpstreamError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
  }
}

/** fetch() refuses URLs with user:pass; move them into an Authorization header. */
export function splitCredentials(raw: string): { url: string; authorization: string | null } {
  const u = new URL(raw);
  if (u.username === "" && u.password === "")
    return { url: raw.replace(/\/+$/, ""), authorization: null };
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password);
  u.username = "";
  u.password = "";
  return {
    url: u.href.replace(/\/+$/, ""),
    authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`,
  };
}

/** fetch that waits for a slot of `sem` until the response headers arrive. */
export function limitedFetch(sem: Semaphore, base: typeof fetch = fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    sem.run(() => base(input, init))) as typeof fetch;
}

async function getText(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ status: number; text: string }> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new UpstreamError(`request to ${new URL(url).origin} failed: ${describeFetchError(e)}`);
  }
  return { status: res.status, text: await res.text() };
}

/** JSON-RPC 1.0/2.0 over HTTP (Monacoin Core, counterparty-core API v1). Returns the raw body. */
export class JsonRpcClient {
  private readonly url: string;
  private readonly authorization: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private id = 0;

  constructor(rawUrl: string, timeoutMs: number, fetchImpl: typeof fetch = fetch) {
    const { url, authorization } = splitCredentials(rawUrl);
    this.url = `${url}/`;
    this.authorization = authorization;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async request(method: string, params: Json): Promise<Record<string, Json>> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.authorization) headers.authorization = this.authorization;
    const { status, text } = await getText(
      this.url,
      {
        method: "POST",
        headers,
        body: stringifyJson({ jsonrpc: "2.0", id: ++this.id, method, params }),
      },
      this.timeoutMs,
      this.fetchImpl,
    );
    if (status === 401 || status === 403)
      throw new UpstreamError(`HTTP ${status} (check credentials)`, status);
    let body: Json;
    try {
      body = parseJson(text);
    } catch {
      throw new UpstreamError(`HTTP ${status}: ${text.slice(0, 200)}`, status);
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new UpstreamError(`unexpected JSON-RPC response (HTTP ${status})`, status);
    }
    return body;
  }

  /** JSON-RPC batch: results in the order of `calls`; any error becomes UpstreamError. */
  async batch<T = Json>(calls: [string, Json][]): Promise<T[]> {
    if (calls.length === 0) return [];
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.authorization) headers.authorization = this.authorization;
    const first = this.id + 1;
    const body = calls.map(([method, params]) => ({
      jsonrpc: "2.0",
      id: ++this.id,
      method,
      params,
    }));
    const { status, text } = await getText(
      this.url,
      { method: "POST", headers, body: stringifyJson(body) },
      this.timeoutMs,
      this.fetchImpl,
    );
    if (status === 401 || status === 403)
      throw new UpstreamError(`HTTP ${status} (check credentials)`, status);
    let parsed: Json;
    try {
      parsed = parseJson(text);
    } catch {
      throw new UpstreamError(`HTTP ${status}: ${text.slice(0, 200)}`, status);
    }
    if (!Array.isArray(parsed)) {
      throw new UpstreamError(`unexpected JSON-RPC batch response (HTTP ${status})`, status);
    }
    const out = new Array<T>(calls.length);
    for (const item of parsed as Record<string, Json>[]) {
      const i = Number(item?.id) - first;
      if (!(i >= 0 && i < calls.length)) continue;
      if (item.error !== null && item.error !== undefined) {
        const e = item.error as Record<string, Json>;
        throw new UpstreamError(String(e?.message ?? stringifyJson(item.error)));
      }
      out[i] = item.result as T;
    }
    for (let i = 0; i < calls.length; i++) {
      if (out[i] === undefined) throw new UpstreamError("JSON-RPC batch response is incomplete");
    }
    return out;
  }

  /** Call and return `result`; an `error` member becomes UpstreamError. */
  async call<T = Json>(method: string, params: Json): Promise<T> {
    const body = await this.request(method, params);
    if (body.error !== null && body.error !== undefined) {
      const e = body.error as Record<string, Json>;
      throw new UpstreamError(String(e?.message ?? stringifyJson(body.error)));
    }
    return body.result as T;
  }
}
