import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Logger } from "pino";
import {
  type ExtInfoDoc,
  extInfoAssets,
  extInfoDoc,
  incRetry,
  normalizeContentUrl,
  processAssetInfo,
  saveExtInfo,
} from "../shared/extinfo.ts";
import { type Json, parseJson } from "../shared/json.ts";
import type { Db } from "./db.ts";

/**
 * counterblock task_compile_extended_asset_info (hourly): fetch the info URL of every
 * asset document in needfetch (each URL once, 20 at a time, 10 s timeout, the first 4 KB).
 *
 * The URLs come from anyone's asset description, so the requests are guarded: only
 * http(s), and no private, loopback, link-local or other special addresses (checked on the
 * resolved address of every hop, redirects included). ipfs:// URLs go to MB_IPFS_API_URL.
 */

const MAX_BYTES = 4 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 10;
const GROUP = 20;

const BLOCKED = new net.BlockList();
for (const [net4, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED.addSubnet(net4, prefix, "ipv4");
}
for (const [net6, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(net6, prefix, "ipv6");
}

/** Is a connection to this address refused? (IPv4-mapped IPv6 is checked as IPv4.) */
export function isBlockedAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1] !== undefined) return BLOCKED.check(mapped[1], "ipv4");
  const family = net.isIP(address);
  if (family === 0) return true;
  return BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

function safeLookup(hostname: string, options: dns.LookupOptions, cb: LookupCallback): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err, "");
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (bad !== undefined || list.length === 0) {
      const e = new Error(
        `refusing to connect to ${bad?.address ?? hostname}`,
      ) as NodeJS.ErrnoException;
      e.code = "EBLOCKED";
      return cb(e, "");
    }
    if (options.all) return cb(null, list);
    const first = list[0] as dns.LookupAddress;
    return cb(null, first.address, first.family);
  });
}

export interface WebResult {
  status: number;
  body: Buffer;
}

/** GET with the guards above; reads at most `maxBytes`. */
export function guardedGet(
  url: string,
  maxBytes = MAX_BYTES,
  timeoutMs = TIMEOUT_MS,
  redirects = MAX_REDIRECTS,
): Promise<WebResult> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return reject(new Error(`invalid URL: ${url}`));
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return reject(new Error(`unsupported protocol: ${u.protocol}`));
    }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) !== 0 && isBlockedAddress(host)) {
      return reject(new Error(`refusing to connect to ${host}`));
    }
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(
      u,
      {
        lookup: safeLookup as unknown as net.LookupFunction,
        timeout: timeoutMs,
        headers: { connection: "close", "user-agent": "monapablock" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location !== undefined) {
          res.resume();
          if (redirects <= 0) return reject(new Error("too many redirects"));
          let next: string;
          try {
            next = new URL(location, u).toString();
          } catch {
            return reject(new Error(`invalid redirect: ${location}`));
          }
          return resolve(guardedGet(next, maxBytes, timeoutMs, redirects - 1));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        const done = () => resolve({ status, body: Buffer.concat(chunks).subarray(0, maxBytes) });
        res.on("data", (c: Buffer) => {
          chunks.push(c);
          size += c.length;
          if (size >= maxBytes) {
            res.destroy();
            done();
          }
        });
        res.on("end", done);
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
  });
}

/** (ok, JSON data) or (false, error message) — util.stream_fetch's tuples. */
export type FetchResult = [true, Json] | [false, string];

export type WebGetter = (url: string) => Promise<WebResult>;

async function fetchWeb(url: string, get: WebGetter): Promise<FetchResult> {
  let r: WebResult;
  try {
    r = await get(url);
  } catch (e) {
    return [false, `Got exception: ${(e as Error).message}`];
  }
  if (r.status !== 200) return [false, `Got non-successful response code of: ${r.status}`];
  try {
    return [true, parseJson(new TextDecoder("utf-8", { fatal: true }).decode(r.body))];
  } catch (e) {
    return [false, `Invalid JSON data: ${(e as Error).message}`];
  }
}

async function fetchIpfs(url: string, apiUrl: string | null): Promise<FetchResult> {
  if (apiUrl === null) return [false, "Request error: MB_IPFS_API_URL is not set"];
  const path = url.replace("ipfs://", "");
  let text: string;
  try {
    const res = await fetch(
      `${apiUrl.replace(/\/$/, "")}/api/v0/cat?arg=${encodeURIComponent(path)}`,
      {
        method: "POST",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!res.ok) return [false, `Request error: IPFS API returned ${res.status}`];
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 1024 * 1024) return [false, "Request error: content is larger than 1 MB"];
    text = buf.toString("utf8");
  } catch (e) {
    return [false, `Request error: ${(e as Error).message}`];
  }
  try {
    return [true, parseJson(text)];
  } catch (e) {
    return [false, `Invalidate hash by error: ${(e as Error).message}`];
  }
}

export interface ExtInfoFetchOptions {
  ipfsApiUrl: string | null;
  get?: WebGetter;
}

/** One pass over the documents in needfetch. Returns how many documents changed. */
export async function fetchExtInfo(
  db: Db,
  opts: ExtInfoFetchOptions,
  log?: Logger,
): Promise<number> {
  const get = opts.get ?? ((u: string) => guardedGet(u));
  const pending: { eventIndex: number; doc: ExtInfoDoc; url: string }[] = [];
  for (const row of extInfoAssets(db)) {
    const doc = extInfoDoc(db, row.asset);
    if (doc === null || doc.info_status !== "needfetch") continue;
    pending.push({ eventIndex: row.event_index, doc, url: normalizeContentUrl(doc.info_url) });
  }
  if (pending.length === 0) return 0;
  const urls = [...new Set(pending.map((p) => p.url))];
  log?.info({ assets: pending.length, urls: urls.length }, "fetching extended asset info");
  const results = new Map<string, FetchResult>();
  for (let i = 0; i < urls.length; i += GROUP) {
    const group = urls.slice(i, i + GROUP);
    const got = await Promise.all(
      group.map((u) =>
        u.startsWith("ipfs://") ? fetchIpfs(u, opts.ipfsApiUrl) : fetchWeb(u, get),
      ),
    );
    for (const [j, u] of group.entries()) results.set(u, got[j] as FetchResult);
  }
  let changed = 0;
  db.transaction(() => {
    for (const p of pending) {
      // the description may have changed while fetching
      const now = extInfoDoc(db, p.doc.asset);
      if (now === null || now.info_url !== p.doc.info_url || now.info_status !== "needfetch")
        continue;
      const r = results.get(p.url) as FetchResult;
      const next = r[0] ? processAssetInfo(p.doc, r[1]) : incRetry(p.doc, "error", [r[1]]);
      saveExtInfo(db, p.eventIndex, next);
      changed++;
    }
  })();
  log?.info({ changed }, "extended asset info");
  return changed;
}
