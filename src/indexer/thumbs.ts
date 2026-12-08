import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "../shared/log.ts";
import { isCid } from "../shared/monacard.ts";
import { type Db, getMeta, setMeta } from "./db.ts";

/**
 * Thumbnails of Monacard images. A card image is a PNG, JPEG or GIF of up to 10 MB
 * (560×800 to 1260×1800); a page of 24 cards would be hundreds of MB. `index` reads each card
 * image from the IPFS node once (kubo's cat, offline: only what the node holds) and writes a
 * small WebP to <thumbDir>/<cid>.webp; `serve` returns it at /thumb/<cid>.webp
 * (src/api/thumbs.ts). State is in ipfs_thumbs (not rolled back: a CID's content never changes).
 *
 * A CID the node does not hold yet is retried later (5 minutes doubling, up to a day); content
 * that is not a readable image is marked invalid and never retried. A deleted file is made
 * again on the next run, and every thumbnail is made again when the size settings change.
 */

export const THUMB_INTERVAL_MS = 5 * 60 * 1000;
const RETRY_BASE_S = 5 * 60;
const RETRY_MAX_S = 24 * 60 * 60;
const CAT_TIMEOUT_MS = 60_000;
/** Card images are under 10 MB; read a little more than that at most. */
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
/** Thumbnails made per run (the rest wait for the next run). */
const THUMB_BATCH = 500;
/** Encoding is CPU work in libvips' threads: keep it from crowding out the indexer. */
const THUMB_CONCURRENCY = 2;
/** Qualities tried after the configured one while the thumbnail is too large. */
const FALLBACK_QUALITIES = [65, 50, 35];

export interface ThumbSize {
  /** Box width; the height is width × 10 / 7 (the Monacard ratio). */
  width: number;
  quality: number;
  maxBytes: number;
}

export interface ThumbOptions extends ThumbSize {
  apiUrl: string;
  dir: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface ThumbResult {
  /** Thumbnails that exist. */
  ok: number;
  made: number;
  invalid: number;
  failed: number;
  left: number;
}

export interface Encoded {
  body: Buffer;
  width: number;
  height: number;
  quality: number;
}

/** Content that is not an image (or not one libvips reads): not retried. */
export class InvalidImageError extends Error {}

type SharpFn = typeof import("sharp").default;
let sharpPromise: Promise<SharpFn> | null = null;
/** sharp is loaded only by `index` (and only when thumbnails are on). */
function loadSharp(): Promise<SharpFn> {
  sharpPromise ??= import("sharp").then((m) => m.default);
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
  const qualities = [size.quality, ...FALLBACK_QUALITIES.filter((q) => q < size.quality)];
  let out: { data: Buffer; info: { width: number; height: number } } | null = null;
  let used = size.quality;
  for (const q of qualities) {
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

/** Path of a CID's thumbnail (the CID is checked: it becomes a file name). */
export function thumbPath(dir: string, cid: string): string {
  if (!isCid(cid)) throw new Error(`not a CID: ${cid}`);
  return path.join(dir, `${cid}.webp`);
}

async function cat(opts: ThumbOptions, cid: string): Promise<Buffer> {
  const q = new URLSearchParams({ arg: cid, offline: "true", length: String(MAX_INPUT_BYTES + 1) });
  const f = opts.fetch ?? fetch;
  const res = await f(`${opts.apiUrl.replace(/\/+$/, "")}/api/v0/cat?${q}`, {
    method: "POST",
    signal: AbortSignal.timeout(CAT_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    let message = text;
    try {
      message = String((JSON.parse(text) as { Message?: unknown }).Message ?? text);
    } catch {
      // not JSON
    }
    if (/is a directory/i.test(message)) throw new InvalidImageError("a directory, not a file");
    throw new Error(`cat returned ${res.status}: ${message}`);
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MAX_INPUT_BYTES) {
    throw new InvalidImageError(`larger than ${MAX_INPUT_BYTES} bytes`);
  }
  return body;
}

async function exists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

/** One pass: queue new card CIDs, re-queue deleted files, make what is due. */
export async function makeThumbs(db: Db, opts: ThumbOptions, log?: Logger): Promise<ThumbResult> {
  const now = () => Math.floor((opts.now ?? Date.now)() / 1000);
  // a missing sharp (e.g. `npm ci` not run after an update) must not count as a failure of every
  // image: stop the pass with an error the indexer logs
  try {
    await loadSharp();
  } catch (e) {
    sharpPromise = null;
    throw new Error(`cannot load sharp (run \`npm ci\`): ${(e as Error).message}`);
  }
  await mkdir(opts.dir, { recursive: true });

  const cids = (
    db.prepare("SELECT DISTINCT cid FROM monacards WHERE cid IS NOT NULL").all() as {
      cid: string;
    }[]
  )
    .map((r) => r.cid)
    .filter(isCid);
  const insert = db.prepare(
    "INSERT OR IGNORE INTO ipfs_thumbs (cid, status, updated_at) VALUES (?, 'pending', ?)",
  );
  db.transaction(() => {
    const t = now();
    for (const cid of cids) insert.run(cid, t);
  })();

  const settings = `${opts.width}/${opts.quality}/${opts.maxBytes}`;
  if (getMeta(db, "thumb_settings") !== settings) {
    db.transaction(() => {
      db.prepare(
        "UPDATE ipfs_thumbs SET status = 'pending', tries = 0, next_try_at = 0 WHERE status = 'ok'",
      ).run();
      setMeta(db, "thumb_settings", settings);
    })();
  }

  const ok = db.prepare("SELECT cid FROM ipfs_thumbs WHERE status = 'ok'").all() as {
    cid: string;
  }[];
  const gone: string[] = [];
  for (const r of ok) if (!(await exists(thumbPath(opts.dir, r.cid)))) gone.push(r.cid);
  if (gone.length > 0) {
    const reset = db.prepare(
      "UPDATE ipfs_thumbs SET status = 'pending', tries = 0, next_try_at = 0, updated_at = ? WHERE cid = ?",
    );
    db.transaction(() => {
      for (const cid of gone) reset.run(now(), cid);
    })();
  }

  const due = db
    .prepare(
      `SELECT cid, tries FROM ipfs_thumbs WHERE status = 'pending' AND next_try_at <= ?
       ORDER BY tries, next_try_at, cid LIMIT ?`,
    )
    .all(now(), THUMB_BATCH) as { cid: string; tries: number }[];
  if (due.length > 0) log?.info({ cards: cids.length, due: due.length }, "making thumbnails");

  const setOk = db.prepare(
    `UPDATE ipfs_thumbs SET status = 'ok', tries = 0, last_error = NULL, bytes = ?, width = ?,
       height = ?, next_try_at = 0, updated_at = ? WHERE cid = ?`,
  );
  const setInvalid = db.prepare(
    "UPDATE ipfs_thumbs SET status = 'invalid', tries = tries + 1, last_error = ?, updated_at = ? WHERE cid = ?",
  );
  const setRetry = db.prepare(
    "UPDATE ipfs_thumbs SET tries = ?, last_error = ?, next_try_at = ?, updated_at = ? WHERE cid = ?",
  );
  let made = 0;
  let invalid = 0;
  let failed = 0;
  let next = 0;
  const worker = async () => {
    for (;;) {
      const row = due[next++];
      if (row === undefined) return;
      const file = thumbPath(opts.dir, row.cid);
      try {
        const e = await encodeThumb(await cat(opts, row.cid), opts);
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, e.body);
        await rename(tmp, file);
        setOk.run(e.body.length, e.width, e.height, now(), row.cid);
        made++;
      } catch (err) {
        const message = (err as Error).message.slice(0, 300);
        if (err instanceof InvalidImageError) {
          setInvalid.run(message, now(), row.cid);
          invalid++;
        } else {
          const tries = row.tries + 1;
          const delay = Math.min(RETRY_BASE_S * 2 ** (tries - 1), RETRY_MAX_S);
          setRetry.run(tries, message, now() + delay, now(), row.cid);
          failed++;
        }
        await rm(`${file}.${process.pid}.tmp`, { force: true });
        log?.debug({ cid: row.cid, err: message }, "thumbnail not made");
      }
    }
  };
  await Promise.all(Array.from({ length: THUMB_CONCURRENCY }, worker));
  const count = (status: string) =>
    (
      db.prepare("SELECT COUNT(*) AS n FROM ipfs_thumbs WHERE status = ?").get(status) as {
        n: number;
      }
    ).n;
  return { ok: count("ok"), made, invalid, failed, left: count("pending") };
}
