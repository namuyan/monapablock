import { mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import type { Logger } from "../shared/log.ts";
import { memoryMb } from "../shared/memory.ts";
import { isCid } from "../shared/monacard.ts";
import { v1Cards } from "../shared/monacard-v1.ts";
import type { Db } from "./db.ts";

/**
 * Thumbnails of Monacard images. A card image is a PNG, JPEG or GIF of up to 10 MB
 * (560×800 to 1260×1800); a page of 24 cards would be hundreds of MB. Each card image is read
 * once from the IPFS node (kubo's cat, offline: only what the node holds) and kept as a small
 * WebP in MB_DATA_DIR/thumbs.db; `serve` returns it at /thumb/<cid>.webp (src/api/thumbs.ts).
 *
 * thumbs.db is separate from monapablock.db: it is not rolled back (a CID's content never
 * changes), survives a reindex, and can be deleted to make everything again. Pages are 8 KB
 * (the thumbnails are 15–100 KB; SQLite reads BLOBs under ~100 KB faster than files).
 *
 * Who makes them (src/indexer/indexer.ts): while `index` is syncing, a child process
 * (`thumbs-worker`) works through the backlog one image at a time; once `index` has caught up,
 * the worker finishes the backlog and exits, and new cards are made in the indexer's idle time,
 * one per poll. A CID the node does not hold yet is retried later (5 minutes doubling, up to a
 * day), or as soon as the pin pass (ipfs-pin.ts) has got it. A node that does not answer is not a
 * failure of the CID: nothing is recorded and it stays due. Content that is not a readable image
 * is marked invalid and never retried. When the size settings change, every thumbnail is made
 * again.
 */

const RETRY_BASE_S = 5 * 60;
const RETRY_MAX_S = 24 * 60 * 60;
const CAT_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 10_000;
/** Card images are under 10 MB; read a little more than that at most. */
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
/** WebP qualities tried in order until the thumbnail is under the size cap. */
const QUALITIES = [80, 70, 60, 50, 40, 30];
const SCHEMA = 1;

export interface ThumbSize {
  /** Box width; the height is width × 10 / 7 (the Monacard ratio). */
  width: number;
  maxBytes: number;
}

export interface ThumbOptions extends ThumbSize {
  apiUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** "unreachable": the IPFS node does not answer; the thumbnail stays due. */
export type MakeResult = "made" | "invalid" | "failed" | "unreachable" | "none";

export interface ThumbCounts {
  ok: number;
  /** pending and due now, or made with other size settings */
  due: number;
  /** pending, waiting to be retried */
  waiting: number;
  invalid: number;
}

export interface Encoded {
  body: Buffer;
  width: number;
  height: number;
  quality: number;
}

/** Content that is not an image (or not one libvips reads): not retried. */
export class InvalidImageError extends Error {}

/** The IPFS node does not answer (stopped, restarting). */
class UnreachableError extends Error {}

type SharpFn = typeof import("sharp").default;
let sharpPromise: Promise<SharpFn> | null = null;
/** sharp is loaded only where thumbnails are made. */
function loadSharp(): Promise<SharpFn> {
  if (sharpPromise === null) {
    const p = import("sharp").then((m) => m.default);
    p.catch(() => {
      if (sharpPromise === p) sharpPromise = null;
    });
    sharpPromise = p;
  }
  return sharpPromise;
}

export function thumbBox(width: number): { width: number; height: number } {
  return { width, height: Math.round((width * 10) / 7) };
}

/** A WebP that fits in the box (aspect kept, never enlarged), the first frame of a GIF. */
export async function encodeThumb(input: Buffer, size: ThumbSize): Promise<Encoded> {
  const sharp = await loadSharp();
  const box = thumbBox(size.width);
  let base: ReturnType<SharpFn>;
  try {
    base = sharp(input, { animated: false, limitInputPixels: 100_000_000, failOn: "error" })
      .rotate()
      .resize({ ...box, fit: "inside", withoutEnlargement: true });
    // decode errors surface here, before the quality loop
    await base.clone().metadata();
  } catch (e) {
    throw new InvalidImageError((e as Error).message);
  }
  let out: { data: Buffer; info: { width: number; height: number } } | null = null;
  let used = 0;
  for (const q of QUALITIES) {
    try {
      out = await base
        .clone()
        .webp({ quality: q, effort: 4 })
        .toBuffer({ resolveWithObject: true });
    } catch (e) {
      throw new InvalidImageError((e as Error).message);
    }
    used = q;
    if (out.data.length <= size.maxBytes) break;
  }
  if (out === null) throw new InvalidImageError("no output");
  return { body: out.data, width: out.info.width, height: out.info.height, quality: used };
}

export type ThumbDb = Database.Database;

/** Open (and create) thumbs.db. Readonly needs the file to exist. */
export function openThumbDb(file: string, options: { readonly?: boolean } = {}): ThumbDb {
  const readonly = options.readonly ?? false;
  if (file !== ":memory:" && !readonly) mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { readonly, fileMustExist: readonly });
  db.pragma("busy_timeout = 5000");
  if (readonly) return db;
  // the page size only applies before the first table
  db.pragma("page_size = 8192");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS thumbs (
      cid TEXT PRIMARY KEY,
      status TEXT NOT NULL,            -- pending, ok, invalid
      tries INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      settings TEXT,                   -- "<width>/<max bytes>" of the stored thumbnail
      width INTEGER,
      height INTEGER,
      bytes INTEGER,
      next_try_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS thumbs_status ON thumbs (status, next_try_at);
    CREATE TABLE IF NOT EXISTS thumb_bodies (
      cid TEXT PRIMARY KEY,
      body BLOB NOT NULL
    ) WITHOUT ROWID;
  `);
  db.pragma(`user_version = ${SCHEMA}`);
  return db;
}

/** Makes thumbnails of the cards in monapablock.db into thumbs.db. */
export class ThumbMaker {
  private readonly main: Db;
  private readonly tdb: ThumbDb;
  private readonly opts: ThumbOptions;
  private readonly settings: string;
  private readonly now: () => number;

  constructor(main: Db, tdb: ThumbDb, opts: ThumbOptions) {
    this.main = main;
    this.tdb = tdb;
    this.opts = opts;
    this.settings = `${opts.width}/${opts.maxBytes}`;
    this.now = () => Math.floor((opts.now ?? Date.now)() / 1000);
  }

  /** Fails early when sharp is missing (e.g. `npm ci` not run after an update). */
  async check(): Promise<void> {
    try {
      await loadSharp();
    } catch (e) {
      throw new Error(`cannot load sharp (run \`npm ci\`): ${(e as Error).message}`);
    }
  }

  /** Add card CIDs (on chain and 1.0) not seen yet; returns how many were added. */
  queue(): number {
    const cids = (
      this.main.prepare("SELECT DISTINCT cid FROM monacards WHERE cid IS NOT NULL").all() as {
        cid: string;
      }[]
    )
      .map((r) => r.cid)
      .concat([...v1Cards().cids])
      .filter(isCid);
    const insert = this.tdb.prepare(
      "INSERT OR IGNORE INTO thumbs (cid, status, updated_at) VALUES (?, 'pending', ?)",
    );
    let added = 0;
    this.tdb.transaction(() => {
      const t = this.now();
      for (const cid of cids) added += insert.run(cid, t).changes;
    })();
    this.releasePinned();
    return added;
  }

  /** Waiting CIDs the node has pinned since the last try are due now, whatever their delay. */
  private releasePinned(): void {
    const waiting = this.tdb
      .prepare("SELECT cid, updated_at FROM thumbs WHERE status = 'pending' AND next_try_at > ?")
      .all(this.now()) as { cid: string; updated_at: number }[];
    if (waiting.length === 0) return;
    const pinned = this.main.prepare(
      "SELECT 1 FROM ipfs_pins WHERE cid = ? AND status = 'pinned' AND updated_at >= ?",
    );
    const release = this.tdb.prepare("UPDATE thumbs SET tries = 0, next_try_at = 0 WHERE cid = ?");
    this.tdb.transaction(() => {
      for (const r of waiting) {
        if (pinned.get(r.cid, r.updated_at) !== undefined) release.run(r.cid);
      }
    })();
  }

  counts(): ThumbCounts {
    const t = this.now();
    const r = this.tdb
      .prepare(
        `SELECT
           SUM(status = 'ok') AS ok,
           SUM((status = 'pending' AND next_try_at <= ?) OR (status = 'ok' AND settings IS NOT ?)) AS due,
           SUM(status = 'pending' AND next_try_at > ?) AS waiting,
           SUM(status = 'invalid') AS invalid
         FROM thumbs`,
      )
      .get(t, this.settings, t) as Record<keyof ThumbCounts, number | null>;
    return { ok: r.ok ?? 0, due: r.due ?? 0, waiting: r.waiting ?? 0, invalid: r.invalid ?? 0 };
  }

  /** Make the next due thumbnail (new ones first, then ones with old settings). */
  async makeNext(): Promise<MakeResult> {
    const row = this.tdb
      .prepare(
        `SELECT cid, tries FROM thumbs
         WHERE (status = 'pending' AND next_try_at <= ?) OR (status = 'ok' AND settings IS NOT ?)
         ORDER BY status = 'ok', tries, next_try_at, cid LIMIT 1`,
      )
      .get(this.now(), this.settings) as { cid: string; tries: number } | undefined;
    if (row === undefined) return "none";
    try {
      const e = await encodeThumb(await this.cat(row.cid), this.opts);
      this.tdb.transaction(() => {
        this.tdb
          .prepare("INSERT OR REPLACE INTO thumb_bodies (cid, body) VALUES (?, ?)")
          .run(row.cid, e.body);
        this.tdb
          .prepare(
            `UPDATE thumbs SET status = 'ok', tries = 0, last_error = NULL, settings = ?, width = ?,
               height = ?, bytes = ?, next_try_at = 0, updated_at = ? WHERE cid = ?`,
          )
          .run(this.settings, e.width, e.height, e.body.length, this.now(), row.cid);
      })();
      return "made";
    } catch (err) {
      if (err instanceof UnreachableError) return "unreachable";
      const message = (err as Error).message.slice(0, 300);
      if (err instanceof InvalidImageError) {
        this.tdb.transaction(() => {
          this.tdb.prepare("DELETE FROM thumb_bodies WHERE cid = ?").run(row.cid);
          this.tdb
            .prepare(
              `UPDATE thumbs SET status = 'invalid', tries = tries + 1, last_error = ?,
                 updated_at = ? WHERE cid = ?`,
            )
            .run(message, this.now(), row.cid);
        })();
        return "invalid";
      }
      // tried again later; an old thumbnail (other settings) stays served meanwhile
      const tries = row.tries + 1;
      const delay = Math.min(RETRY_BASE_S * 2 ** (tries - 1), RETRY_MAX_S);
      this.tdb
        .prepare(
          `UPDATE thumbs SET status = 'pending', tries = ?, last_error = ?, next_try_at = ?,
             updated_at = ? WHERE cid = ?`,
        )
        .run(tries, message, this.now() + delay, this.now(), row.cid);
      return "failed";
    }
  }

  /** Whether the IPFS node answers at all (any HTTP response counts). */
  private async nodeAnswers(): Promise<boolean> {
    const f = this.opts.fetch ?? fetch;
    try {
      const res = await f(`${this.opts.apiUrl.replace(/\/+$/, "")}/api/v0/version`, {
        method: "POST",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      await res.arrayBuffer();
      return true;
    } catch {
      return false;
    }
  }

  /** Read a CID; no answer or a broken one is the node's fault only if the node is down. */
  private async cat(cid: string): Promise<Buffer> {
    let res: Response;
    let body: Buffer;
    try {
      res = await this.request(cid);
      body = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (!(await this.nodeAnswers())) throw new UnreachableError((e as Error).message);
      throw e;
    }
    if (!res.ok) {
      const text = body.toString("utf8").slice(0, 300);
      let message = text;
      try {
        message = String((JSON.parse(text) as { Message?: unknown }).Message ?? text);
      } catch {
        // not JSON
      }
      if (/is a directory/i.test(message)) throw new InvalidImageError("a directory, not a file");
      throw new Error(`cat returned ${res.status}: ${message}`);
    }
    if (body.length > MAX_INPUT_BYTES) {
      throw new InvalidImageError(`larger than ${MAX_INPUT_BYTES} bytes`);
    }
    return body;
  }

  private request(cid: string): Promise<Response> {
    const q = new URLSearchParams({
      arg: cid,
      offline: "true",
      length: String(MAX_INPUT_BYTES + 1),
    });
    const f = this.opts.fetch ?? fetch;
    return f(`${this.opts.apiUrl.replace(/\/+$/, "")}/api/v0/cat?${q}`, {
      method: "POST",
      signal: AbortSignal.timeout(CAT_TIMEOUT_MS),
    });
  }
}

const IDLE_SLEEP_MS = 30_000;
const PROGRESS_MS = 60_000;

/**
 * The `thumbs-worker` loop: one thumbnail at a time. When nothing is due it waits for new cards
 * while the parent is syncing, and exits once the parent has caught up (`parentCaughtUp()`).
 */
export async function runThumbWorker(
  maker: ThumbMaker,
  log: Logger,
  signal: AbortSignal,
  parentCaughtUp: () => boolean,
  idleSleepMs = IDLE_SLEEP_MS,
  progressMs = PROGRESS_MS,
): Promise<void> {
  await maker.check();
  maker.queue();
  log.info(maker.counts(), "thumbnail worker started");
  const done = { made: 0, invalid: 0, failed: 0 };
  let reported = Date.now();
  let queued = Date.now();
  let unreachable = false;
  const progress = (msg: string) => {
    const minutes = Math.max(1 / 60, (Date.now() - reported) / 60_000);
    log.info(
      { ...maker.counts(), ...done, perMin: Math.round(done.made / minutes), ...memoryMb() },
      msg,
    );
    done.made = done.invalid = done.failed = 0;
    reported = Date.now();
  };
  while (!signal.aborted) {
    if (Date.now() - queued >= idleSleepMs) {
      maker.queue();
      queued = Date.now();
    }
    const r = await maker.makeNext();
    if (r === "none") {
      if (parentCaughtUp()) break;
      // wait for new cards, waking early when the parent reports it has caught up
      for (let t = 0; t < idleSleepMs && !parentCaughtUp() && !signal.aborted; t += 1000) {
        await sleep(Math.min(1000, idleSleepMs - t), undefined, { signal }).catch(() => {});
      }
      continue;
    }
    if (r === "unreachable") {
      if (!unreachable) log.warn("the IPFS node does not answer; thumbnails wait for it");
      unreachable = true;
      await sleep(idleSleepMs, undefined, { signal }).catch(() => {});
      continue;
    }
    unreachable = false;
    done[r]++;
    if (Date.now() - reported >= progressMs) progress("thumbnails");
  }
  progress(signal.aborted ? "thumbnail worker stopped" : "thumbnail worker done");
}
