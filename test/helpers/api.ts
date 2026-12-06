import { readFileSync } from "node:fs";
import { type ApiContext, createContext } from "../../src/api/context.ts";
import { buildServer } from "../../src/api/server.ts";
import { openDb } from "../../src/indexer/db.ts";
import { loadConfig } from "../../src/shared/config.ts";
import { type Json, parseJson, stringifyJson } from "../../src/shared/json.ts";
import { createLogger } from "../../src/shared/log.ts";

/** Real responses collected on mainnet (test/fixtures/m2). */
export function fixture(name: string): Json {
  return parseJson(readFileSync(new URL(`../fixtures/m2/${name}.json`, import.meta.url), "utf8"));
}

export const TIP = 4181685;
export const ADDR = "MAmg6NDFNjQonXnQSzxD2VzfQWr6Z9VDGi";

export interface StubResponse {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type Route = (url: URL, init: RequestInit | undefined) => StubResponse | null;

/** A fetch that answers from `routes` (first non-null wins) and records requests. */
export function stubFetch(routes: Route[], seen: string[] = []): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}${url.search}`);
    for (const r of routes) {
      const res = r(url, init);
      if (res) {
        const text = typeof res.body === "string" ? res.body : stringifyJson(res.body);
        return new Response(text, {
          status: res.status ?? 200,
          headers: { "content-type": "application/json", ...res.headers },
        });
      }
    }
    return new Response('{"error": "Not found"}', { status: 404 });
  }) as typeof fetch;
}

/** Route helper: exact host + path. */
export function on(host: string, path: string, body: unknown, status = 200): Route {
  return (url) => (url.host === host && url.pathname === path ? { status, body } : null);
}

export function coreRoot(backendHeight = TIP, counterpartyHeight = TIP): Route {
  return on("core", "/v2/", {
    result: {
      server_ready: true,
      network: "mainnet",
      version: "11.5.0",
      backend_height: backendHeight,
      counterparty_height: counterpartyHeight,
    },
  });
}

export interface TestApi {
  ctx: ApiContext;
  app: ReturnType<typeof buildServer>;
  seen: string[];
}

export function testApi(routes: Route[], env: Record<string, string> = {}, tip = TIP): TestApi {
  const config = loadConfig({
    MB_NETWORK: "mainnet",
    MB_CORE_URL: "http://core",
    MB_INDEXD_URL: "http://indexd",
    MB_DATA_DIR: "/nonexistent",
    ...env,
  });
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count, first_event_index, last_event_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(tip, "65d4".padEnd(64, "0"), null, 1796566303, 1, 12553947, 12553947);
  const seen: string[] = [];
  const ctx = createContext(config, createLogger("silent", "test"), "0.0.0-test", {
    db,
    fetch: stubFetch(routes, seen),
  });
  return { ctx, app: buildServer(ctx), seen };
}

export async function rpc(api: TestApi, method: string, params?: unknown, path = "/api/") {
  const res = await api.app.inject({
    method: "POST",
    url: path,
    headers: { "content-type": "application/json" },
    payload: stringifyJson({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params === undefined ? {} : { params }),
    }),
  });
  return { status: res.statusCode, body: parseJson(res.body) as Record<string, Json>, res };
}
