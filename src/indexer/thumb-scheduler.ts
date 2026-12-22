import type { ChildProcess } from "node:child_process";
import type { Config } from "../shared/config.ts";
import type { Logger } from "../shared/log.ts";
import type { Db } from "./db.ts";
import { openThumbDb, type ThumbDb, ThumbMaker } from "./thumbs.ts";

/**
 * Decides who makes thumbnails (src/indexer/thumbs.ts), called by the indexer after each step:
 *   - a large backlog (more than WORKER_BACKLOG due: the first sync, a reindex, new size
 *     settings) goes to a child process (`thumbs-worker`) that makes them one at a time, so
 *     encoding does not slow the indexer. Once the indexer has caught up, the worker is told so,
 *     finishes the backlog and exits;
 *   - otherwise (a normal restart, new cards as blocks arrive) the indexer makes them itself in
 *     its idle time once caught up, one per poll. No worker is started for those.
 */

export type ThumbConfig = Pick<
  Config,
  "thumbs" | "ipfsApiUrl" | "thumbDbPath" | "thumbWidth" | "thumbMaxBytes"
>;

/** Queue new cards and recount at least this often when caught up (also on every new block). */
const QUEUE_MS = 5 * 60 * 1000;
/** More due than this: leave it to the worker (fewer are made by the indexer when idle). */
const WORKER_BACKLOG = 100;
const RESPAWN_MIN_MS = 60_000;
const RESPAWN_MAX_MS = 60 * 60 * 1000;
const STOP_TIMEOUT_MS = 15_000;

export class ThumbScheduler {
  private readonly main: Db;
  private readonly cfg: ThumbConfig & { ipfsApiUrl: string };
  private readonly log: Logger;
  private readonly spawn: (() => ChildProcess) | undefined;
  private worker: ChildProcess | null = null;
  private toldCaughtUp = false;
  private spawnAt = 0;
  private respawnMs = RESPAWN_MIN_MS;
  private tdb: ThumbDb | null = null;
  private maker: ThumbMaker | null = null;
  private idle: Promise<void> | null = null;
  private queuedTip: number | null | undefined = undefined;
  private queuedAt = 0;
  private backlog = 0;
  private stopped = false;
  private broken = false;
  private unreachable = false;

  constructor(
    main: Db,
    cfg: ThumbConfig & { ipfsApiUrl: string },
    log: Logger,
    spawn?: () => ChildProcess,
  ) {
    this.main = main;
    this.cfg = cfg;
    this.log = log;
    this.spawn = spawn;
  }

  /** null when thumbnails are off (MB_THUMBS=false or no MB_IPFS_API_URL). */
  static create(main: Db, cfg: Partial<ThumbConfig>, log: Logger, spawn?: () => ChildProcess) {
    if (cfg.thumbs !== true) return null;
    if (!cfg.ipfsApiUrl || !cfg.thumbDbPath) {
      log.info("thumbnails are not made: MB_IPFS is off");
      return null;
    }
    const full = {
      thumbs: true,
      ipfsApiUrl: cfg.ipfsApiUrl,
      thumbDbPath: cfg.thumbDbPath,
      thumbWidth: cfg.thumbWidth ?? 420,
      thumbMaxBytes: cfg.thumbMaxBytes ?? 100 * 1024,
    };
    return new ThumbScheduler(main, full, log, spawn);
  }

  get workerRunning(): boolean {
    return this.worker !== null;
  }

  tick(caughtUp: boolean, tip: number | null): void {
    if (this.stopped || this.broken) return;
    if (this.worker !== null) {
      if (caughtUp && !this.toldCaughtUp) {
        this.worker.send({ caughtUp: true });
        this.toldCaughtUp = true;
      }
      return;
    }
    if (this.idle !== null) return;
    const maker = this.getMaker();
    if (maker === null) return;
    // queue and recount: on start, every 5 minutes, and on each new block once caught up
    // (while syncing the tip moves every step, and a count per step would be wasted)
    const now = Date.now();
    if (
      this.queuedTip === undefined ||
      now - this.queuedAt >= QUEUE_MS ||
      (caughtUp && tip !== this.queuedTip)
    ) {
      const first = this.queuedTip === undefined;
      const added = maker.queue();
      this.queuedTip = tip;
      this.queuedAt = now;
      const counts = maker.counts();
      this.backlog = counts.due;
      if (first || added > 0) this.log.info({ ...counts, added }, "thumbnails");
    }
    // only a large backlog (a first sync, a reindex, new size settings) gets the worker
    if (this.backlog > WORKER_BACKLOG && this.spawn !== undefined) {
      this.startWorker(caughtUp);
      return;
    }
    // otherwise the indexer makes them itself, in its idle time once caught up
    if (!caughtUp || this.backlog <= 0) return;
    this.idle = maker
      .makeNext()
      .then((r) => {
        if (r === "unreachable") {
          // still due: tried again on the next recount (a new block, or 5 minutes)
          this.backlog = 0;
          if (!this.unreachable) {
            this.log.warn("the IPFS node does not answer; thumbnails wait for it");
          }
          this.unreachable = true;
          return;
        }
        if (r === "none") this.backlog = 0;
        else {
          this.unreachable = false;
          this.backlog--;
          this.log.debug({ result: r, left: this.backlog }, "thumbnail");
        }
      })
      .catch((e: unknown) => {
        this.log.warn({ err: (e as Error).message }, "thumbnail failed");
        this.backlog = 0;
      })
      .finally(() => {
        this.idle = null;
      });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const w = this.worker;
    if (w !== null) {
      const exited = new Promise<void>((resolve) => w.once("exit", () => resolve()));
      w.kill("SIGTERM");
      const timer = setTimeout(() => w.kill("SIGKILL"), STOP_TIMEOUT_MS);
      await exited;
      clearTimeout(timer);
    }
    await this.idle;
    this.tdb?.close();
    this.tdb = null;
  }

  private getMaker(): ThumbMaker | null {
    if (this.maker !== null) return this.maker;
    try {
      this.tdb = openThumbDb(this.cfg.thumbDbPath);
      this.maker = new ThumbMaker(this.main, this.tdb, {
        apiUrl: this.cfg.ipfsApiUrl,
        width: this.cfg.thumbWidth,
        maxBytes: this.cfg.thumbMaxBytes,
      });
      this.maker.check().catch((e: unknown) => {
        this.log.warn({ err: (e as Error).message }, "thumbnails are not made");
        this.broken = true;
      });
      return this.maker;
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, "cannot open the thumbnail database");
      this.broken = true;
      return null;
    }
  }

  private startWorker(caughtUp: boolean): void {
    if (this.spawn === undefined) return;
    if (Date.now() - this.spawnAt < this.respawnMs) return;
    this.spawnAt = Date.now();
    let w: ChildProcess;
    try {
      w = this.spawn();
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, "cannot start the thumbnail worker");
      this.respawnMs = Math.min(this.respawnMs * 2, RESPAWN_MAX_MS);
      return;
    }
    this.worker = w;
    this.toldCaughtUp = caughtUp;
    if (caughtUp) w.send({ caughtUp: true });
    w.on("error", (e) => this.log.warn({ err: e.message }, "thumbnail worker error"));
    w.once("exit", (code, signal) => {
      this.worker = null;
      this.queuedAt = 0; // recount on the next idle tick
      if (code === 0) this.respawnMs = RESPAWN_MIN_MS;
      else if (!this.stopped) {
        this.log.warn({ code, signal }, "thumbnail worker exited");
        this.respawnMs = Math.min(this.respawnMs * 2, RESPAWN_MAX_MS);
      }
    });
  }
}
