import type { Logger } from "../shared/log.ts";
import { knownCids, type PinKind } from "../shared/monacard.ts";
import type { Db } from "./db.ts";

/**
 * Pin the CIDs seen on chain on the IPFS node (kubo's HTTP API), like counterblock's
 * ipfs.try_pin (every 5 minutes) but for Monacard images too. A pin that fails is retried
 * later with a growing delay (5 minutes doubling, up to a day); a pin removed on the node by
 * hand is added again. State is in ipfs_pins (not rolled back).
 */

export const PIN_INTERVAL_MS = 5 * 60 * 1000;
const RETRY_BASE_S = 5 * 60;
const RETRY_MAX_S = 24 * 60 * 60;
/** pin/add fetches missing blocks from the network: give it time. */
const PIN_TIMEOUT_MS = 120_000;
const PIN_CONCURRENCY = 4;
/** Pins attempted per run (the rest wait for the next run). */
const PIN_BATCH = 500;

export interface PinOptions {
  apiUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface PinResult {
  known: number;
  added: number;
  pinned: number;
  failed: number;
}

function api(opts: PinOptions, path: string, args: Record<string, string>, timeoutMs: number) {
  const q = new URLSearchParams(args).toString();
  const f = opts.fetch ?? fetch;
  return f(`${opts.apiUrl.replace(/\/+$/, "")}/api/v0/${path}?${q}`, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Recursive pins on the node (kubo pin/ls). */
async function pinnedOnNode(opts: PinOptions): Promise<Set<string>> {
  const res = await api(opts, "pin/ls", { type: "recursive" }, 60_000);
  if (!res.ok) throw new Error(`pin/ls returned ${res.status}`);
  const body = (await res.json()) as { Keys?: Record<string, unknown> };
  return new Set(Object.keys(body.Keys ?? {}));
}

async function pinAdd(opts: PinOptions, cid: string): Promise<string | null> {
  try {
    const res = await api(opts, "pin/add", { arg: cid, recursive: "true" }, PIN_TIMEOUT_MS);
    if (res.ok) {
      await res.arrayBuffer();
      return null;
    }
    const text = (await res.text()).slice(0, 300);
    let message = text;
    try {
      message = String((JSON.parse(text) as { Message?: unknown }).Message ?? text);
    } catch {
      // not JSON
    }
    return `pin/add returned ${res.status}: ${message}`;
  } catch (e) {
    return (e as Error).message;
  }
}

/** One pass: record new CIDs, reconcile with the node's pins, pin what is due. */
export async function pinIpfs(db: Db, opts: PinOptions, log?: Logger): Promise<PinResult> {
  const now = () => Math.floor((opts.now ?? Date.now)() / 1000);
  const known = knownCids(db);
  const insert = db.prepare(
    "INSERT OR IGNORE INTO ipfs_pins (cid, kind, status, updated_at) VALUES (?, ?, 'pending', ?)",
  );
  let added = 0;
  db.transaction(() => {
    const t = now();
    for (const [cid, kind] of known) added += insert.run(cid, kind, t).changes;
  })();

  const onNode = await pinnedOnNode(opts);
  const rows = db.prepare("SELECT cid, status FROM ipfs_pins").all() as {
    cid: string;
    status: string;
  }[];
  db.transaction(() => {
    const t = now();
    const set = db.prepare(
      "UPDATE ipfs_pins SET status = ?, tries = 0, last_error = NULL, next_try_at = 0, updated_at = ? WHERE cid = ?",
    );
    for (const r of rows) {
      const pinned = onNode.has(r.cid);
      if (pinned && r.status !== "pinned") set.run("pinned", t, r.cid);
      else if (!pinned && r.status === "pinned") set.run("pending", t, r.cid);
    }
  })();

  const due = db
    .prepare(
      `SELECT cid, kind, tries FROM ipfs_pins WHERE status = 'pending' AND next_try_at <= ?
       ORDER BY tries, next_try_at LIMIT ?`,
    )
    .all(now(), PIN_BATCH) as { cid: string; kind: PinKind; tries: number }[];
  if (due.length > 0) log?.info({ due: due.length }, "pinning IPFS content");
  let pinned = 0;
  let failed = 0;
  const ok = db.prepare(
    "UPDATE ipfs_pins SET status = 'pinned', tries = 0, last_error = NULL, next_try_at = 0, updated_at = ? WHERE cid = ?",
  );
  const ng = db.prepare(
    "UPDATE ipfs_pins SET tries = ?, last_error = ?, next_try_at = ?, updated_at = ? WHERE cid = ?",
  );
  let next = 0;
  const worker = async () => {
    for (;;) {
      const row = due[next++];
      if (row === undefined) return;
      const err = await pinAdd(opts, row.cid);
      const t = now();
      if (err === null) {
        ok.run(t, row.cid);
        pinned++;
      } else {
        const tries = row.tries + 1;
        const delay = Math.min(RETRY_BASE_S * 2 ** (tries - 1), RETRY_MAX_S);
        ng.run(tries, err, t + delay, t, row.cid);
        failed++;
        log?.debug({ cid: row.cid, kind: row.kind, tries, err }, "IPFS pin failed");
      }
    }
  };
  await Promise.all(Array.from({ length: PIN_CONCURRENCY }, worker));
  const result = { known: known.size, added, pinned, failed };
  if (added > 0 || pinned > 0 || failed > 0) log?.info(result, "IPFS pins");
  return result;
}

/** Pin state of a CID (for the API), or null when it was never queued. */
export function pinStatus(db: Db, cid: string): string | null {
  const r = db.prepare("SELECT status FROM ipfs_pins WHERE cid = ?").get(cid) as
    | { status: string }
    | undefined;
  return r?.status ?? null;
}
