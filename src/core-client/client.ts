import { type Json, parseJson } from "../shared/json.ts";

/** counterparty-core API v2 client. All responses are parsed with exact integers. */

export class CoreError extends Error {
  readonly status: number | null;
  readonly url: string;
  /** The `error` text of a v2 error body ({"error": "..."}), when there is one. */
  readonly apiError: string | null;
  constructor(message: string, url: string, status: number | null, apiError: string | null = null) {
    super(message);
    this.name = "CoreError";
    this.url = url;
    this.status = status;
    this.apiError = apiError;
  }
}

export interface CoreInfo {
  server_ready: boolean;
  network: string;
  version: string;
  backend_height: number | null;
  counterparty_height: number | null;
}

export interface CoreBlock {
  block_index: number;
  block_hash: string;
  block_time: number;
  previous_block_hash: string | null;
  ledger_hash?: string | null;
  txlist_hash?: string | null;
}

export interface CoreEvent {
  event_index: number;
  event: string;
  params: Record<string, Json>;
  tx_hash: string | null;
  block_index?: number;
}

export interface CoreClientOptions {
  timeoutMs?: number;
  /** Page size for cursor-paginated routes (core caps it at 1000). */
  pageSize?: number;
  fetch?: typeof fetch;
}

type Query = Record<string, string | number | boolean | undefined>;

export class CoreClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly pageSize: number;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, options: CoreClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.pageSize = options.pageSize ?? 1000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** GET a v2 route and return the whole body. Returns null on 404. */
  async getRaw(path: string, query: Query = {}): Promise<Record<string, Json> | null> {
    return this.request("GET", path, query);
  }

  /** POST form fields to a v2 route (e.g. /v2/bitcoin/transactions) and return `result`. */
  async post<T = Json>(path: string, form: Record<string, string>): Promise<T | null> {
    const body = await this.request("POST", path, {}, new URLSearchParams(form));
    if (body === null) return null;
    return (body.result ?? null) as T | null;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    query: Query,
    form?: URLSearchParams,
  ): Promise<Record<string, Json> | null> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: { accept: "application/json" },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new CoreError(
        `request to ${url.origin} failed: ${describeFetchError(e)}`,
        url.href,
        null,
      );
    }
    const text = await res.text();
    if (res.status === 404) return null;
    if (!res.ok) {
      let apiError: string | null = null;
      try {
        const b = parseJson(text) as Record<string, Json>;
        if (b && typeof b === "object" && typeof b.error === "string") apiError = b.error;
      } catch {
        // not JSON
      }
      throw new CoreError(
        `HTTP ${res.status}: ${text.slice(0, 300)}`,
        url.href,
        res.status,
        apiError,
      );
    }
    let body: Json;
    try {
      body = parseJson(text);
    } catch {
      throw new CoreError(`invalid JSON: ${text.slice(0, 300)}`, url.href, res.status);
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new CoreError("unexpected response shape", url.href, res.status);
    }
    return body;
  }

  /** GET a v2 route and return `result`. Returns null on 404. */
  async get<T = Json>(path: string, query: Query = {}): Promise<T | null> {
    const body = await this.getRaw(path, query);
    if (body === null) return null;
    if ("error" in body && body.error !== null && body.error !== undefined) {
      throw new CoreError(`API error: ${String(body.error)}`, this.baseUrl + path, 200);
    }
    return (body.result ?? null) as T | null;
  }

  /** Follow `next_cursor` and return every `result` row (at most `max`). Returns null on 404. */
  async getAll<T = Record<string, Json>>(
    path: string,
    query: Query = {},
    max = 100_000,
  ): Promise<T[] | null> {
    const rows: T[] = [];
    let cursor: string | number | undefined;
    for (;;) {
      const body = await this.getRaw(path, { ...query, limit: this.pageSize, cursor });
      if (body === null) return rows.length === 0 ? null : rows;
      if ("error" in body && body.error !== null && body.error !== undefined) {
        throw new CoreError(`API error: ${String(body.error)}`, this.baseUrl + path, 200);
      }
      const page = (body.result ?? []) as T[];
      rows.push(...page);
      const next = body.next_cursor;
      if (next === null || next === undefined || page.length === 0 || rows.length >= max) break;
      const nextCursor = typeof next === "bigint" ? next.toString() : (next as string | number);
      if (nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return rows.slice(0, max);
  }

  /**
   * Walk /v2/events (newest first) page by page; `onPage` returns false to stop.
   * Pages are not collected, so a long walk (every order match) stays small in memory.
   */
  async eachEventPage(
    query: Query,
    onPage: (events: CoreEvent[]) => boolean | undefined,
  ): Promise<void> {
    let cursor: string | number | undefined;
    for (;;) {
      const body = await this.getRaw("/v2/events", { ...query, limit: this.pageSize, cursor });
      if (body === null) return;
      if ("error" in body && body.error !== null && body.error !== undefined) {
        throw new CoreError(`API error: ${String(body.error)}`, `${this.baseUrl}/v2/events`, 200);
      }
      const page = ((body.result ?? []) as Json[]).map(toEvent);
      if (page.length === 0 || onPage(page) === false) return;
      const next = body.next_cursor;
      if (next === null || next === undefined) return;
      const nextCursor = typeof next === "bigint" ? next.toString() : (next as string | number);
      if (nextCursor === cursor) return;
      cursor = nextCursor;
    }
  }

  async getInfo(): Promise<CoreInfo> {
    const body = await this.getRaw("/v2/");
    if (body === null) throw new CoreError("API v2 root not found", `${this.baseUrl}/v2/`, 404);
    const info = (body.result ?? body) as Record<string, Json>;
    return {
      server_ready: info.server_ready === true,
      network: String(info.network ?? ""),
      version: String(info.version ?? ""),
      backend_height: toNumberOrNull(info.backend_height),
      counterparty_height: toNumberOrNull(info.counterparty_height),
    };
  }

  async getBlock(blockIndex: number): Promise<CoreBlock | null> {
    const r = await this.get<Record<string, Json>>(`/v2/blocks/${blockIndex}`);
    if (r === null) return null;
    return {
      block_index: Number(r.block_index),
      block_hash: String(r.block_hash),
      block_time: Number(r.block_time),
      previous_block_hash:
        r.previous_block_hash === null || r.previous_block_hash === undefined
          ? null
          : String(r.previous_block_hash),
      ledger_hash: r.ledger_hash === undefined ? undefined : (r.ledger_hash as string | null),
      txlist_hash: r.txlist_hash === undefined ? undefined : (r.txlist_hash as string | null),
    };
  }

  /**
   * All events of a block in ascending event_index order. core returns them
   * newest first, page by page (cursor = last event_index to return).
   */
  async getBlockEvents(blockIndex: number): Promise<CoreEvent[]> {
    const events: CoreEvent[] = [];
    let cursor: number | undefined;
    for (;;) {
      const body = await this.getRaw(`/v2/blocks/${blockIndex}/events`, {
        limit: this.pageSize,
        cursor,
      });
      if (body === null) return [];
      const page = (body.result ?? []) as Json[];
      for (const e of page) events.push(toEvent(e));
      const next = toNumberOrNull(body.next_cursor);
      if (next === null || page.length === 0) break;
      if (cursor !== undefined && next === cursor) {
        throw new CoreError(
          "pagination did not advance",
          `${this.baseUrl}/v2/blocks/${blockIndex}/events`,
          200,
        );
      }
      cursor = next;
    }
    events.sort((a, b) => a.event_index - b.event_index);
    for (let i = 1; i < events.length; i++) {
      if (events[i]?.event_index === events[i - 1]?.event_index) {
        throw new CoreError(`duplicate event_index in block ${blockIndex}`, this.baseUrl, 200);
      }
    }
    return events;
  }
}

function toNumberOrNull(v: Json | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toEvent(raw: Json): CoreEvent {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CoreError("unexpected event shape", "", 200);
  }
  let params = raw.params;
  if (typeof params === "string") params = parseJson(params);
  return {
    event_index: Number(raw.event_index),
    event: String(raw.event),
    params: (params ?? {}) as Record<string, Json>,
    tx_hash: raw.tx_hash === null || raw.tx_hash === undefined ? null : String(raw.tx_hash),
    block_index: raw.block_index === undefined ? undefined : Number(raw.block_index),
  };
}

/** fetch() only says "fetch failed"; the reason (ECONNREFUSED, timeout, ...) is in `cause`. */
export function describeFetchError(e: unknown): string {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  if (err.name === "TimeoutError") return "timed out";
  const cause = err.cause;
  if (cause?.code) return `${cause.code}${cause.message ? ` (${cause.message})` : ""}`;
  return cause?.message ?? err.message;
}
