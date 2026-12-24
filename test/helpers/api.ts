import { readFileSync } from "node:fs";
import {
  type AddrDb,
  AddrHandle,
  AddrReader,
  openAddrDb,
  scriptKey,
} from "../../src/addrindex/db.ts";
import { type ApiContext, createContext } from "../../src/api/context.ts";
import { buildServer } from "../../src/api/server.ts";
import { openDb } from "../../src/indexer/db.ts";
import { addressToScript } from "../../src/shared/address.ts";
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
  /** In-memory address index (tip at `tip`); fill it with the helpers below. */
  addrDb: AddrDb;
}

function keyOf(address: string): Buffer {
  const script = addressToScript(address, "mainnet");
  if (!script) throw new Error(`bad test address ${address}`);
  return scriptKey(script);
}

export function addUtxo(
  db: AddrDb,
  address: string,
  u: { txid: string; vout: number; value: number; height: number },
): void {
  db.prepare("INSERT INTO utxo (txid, vout, script_key, value, height) VALUES (?, ?, ?, ?, ?)").run(
    Buffer.from(u.txid, "hex"),
    u.vout,
    keyOf(address),
    u.value,
    u.height,
  );
}

export function addHistory(db: AddrDb, address: string, txid: string, height: number): void {
  db.prepare("INSERT INTO history (script_key, height, txid) VALUES (?, ?, ?)").run(
    keyOf(address),
    height,
    Buffer.from(txid, "hex"),
  );
}

/**
 * What addrindex mirrors for a mempool transaction `txid`: its outputs to addresses and the
 * outputs (txid:vout of `address`) it spends.
 */
export function addMempoolTx(
  db: AddrDb,
  txid: string,
  m: {
    seen?: number;
    outs?: { vout: number; address: string; value: number }[];
    spends?: { txid: string; vout: number; address: string | null }[];
  },
): void {
  const id = Buffer.from(txid, "hex");
  db.prepare("INSERT INTO mempool_tx (txid, seen) VALUES (?, ?)").run(id, m.seen ?? 1);
  for (const o of m.outs ?? []) {
    db.prepare("INSERT INTO mempool_out (txid, vout, script_key, value) VALUES (?, ?, ?, ?)").run(
      id,
      o.vout,
      keyOf(o.address),
      o.value,
    );
  }
  for (const p of m.spends ?? []) {
    db.prepare(
      "INSERT INTO mempool_spent (txid, vout, script_key, spender) VALUES (?, ?, ?, ?)",
    ).run(Buffer.from(p.txid, "hex"), p.vout, p.address === null ? null : keyOf(p.address), id);
  }
}

/** What addrindex records of Monacoin Core's connections (`at`: ms since the epoch). */
export function setPeers(db: AddrDb, connections: number, at = Date.now()): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('peers', ?)").run(
    JSON.stringify({ connections, at }),
  );
}

export function addPubkey(db: AddrDb, address: string, pubkey: string): void {
  db.prepare("INSERT INTO pubkeys (script_key, pubkey) VALUES (?, ?)").run(
    keyOf(address),
    Buffer.from(pubkey, "hex"),
  );
}

export function testApi(
  routes: Route[],
  env: Record<string, string> = {},
  tip = TIP,
  options: { indexDbFromDisk?: boolean } = {},
): TestApi {
  const config = loadConfig({
    MB_NETWORK: "mainnet",
    MB_CORE_URL: "http://core",
    MB_DATA_DIR: "/nonexistent",
    MB_TIP_MAX_AGE_MIN: "0", // the test tip has a fixed time
    ...env,
  });
  const db = openDb(":memory:");
  db.prepare(
    "INSERT INTO blocks (block_index, block_hash, previous_block_hash, block_time, event_count, first_event_index, last_event_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(tip, "65d4".padEnd(64, "0"), null, 1796566303, 1, 12553947, 12553947);
  const addrDb = openAddrDb(":memory:");
  addrDb
    .prepare("INSERT INTO blocks (height, hash, time, has_undo) VALUES (?, ?, ?, 1)")
    .run(tip, Buffer.from("a0".padEnd(64, "0"), "hex"), 1796566300);
  const seen: string[] = [];
  const ctx = createContext(config, createLogger("silent", "test"), "0.0.0-test", {
    ...(options.indexDbFromDisk ? { indexDbRetryMs: 0 } : { db }),
    fetch: stubFetch(routes, seen),
    addr: new AddrHandle(":memory:", 10_000, new AddrReader(addrDb)),
  });
  return { ctx, app: buildServer(ctx), seen, addrDb };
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
