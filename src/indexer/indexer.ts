import { setTimeout as sleep } from "node:timers/promises";
import { type CoreBlock, type CoreClient, CoreError } from "../core-client/client.ts";
import type { Config } from "../shared/config.ts";
import { DEFAULT_QUOTE_ASSETS, XCP } from "../shared/constants.ts";
import type { Logger } from "../shared/log.ts";
import { fetchXcpSupply } from "../shared/market.ts";
import { applyBlock, seedNativeAssets } from "./apply.ts";
import { type Db, getMeta, getStoredBlock, lastBlock, rollbackTo, setMeta } from "./db.ts";
import { fetchExtInfo } from "./extinfo-fetch.ts";
import { PIN_INTERVAL_MS, pinIpfs } from "./ipfs-pin.ts";
import { compileMarketCaps } from "./marketcap.ts";
import { makeThumbs, THUMB_INTERVAL_MS } from "./thumbs.ts";

export type IndexerConfig = Pick<
  Config,
  "network" | "pollIntervalMs" | "startBlock" | "maxReorgDepth"
> &
  Partial<
    Pick<
      Config,
      | "quoteAssets"
      | "extInfoFetch"
      | "ipfsApiUrl"
      | "ipfsPin"
      | "thumbs"
      | "thumbDir"
      | "thumbWidth"
      | "thumbQuality"
      | "thumbMaxBytes"
    >
  >;

/** counterblock fetched extended asset info every hour. */
const EXTINFO_INTERVAL_MS = 60 * 60 * 1000;

export class IndexerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndexerError";
  }
}

export type StepResult = "indexed" | "rolled_back" | "caught_up";

/**
 * Follows counterparty-core block by block:
 *   - each block and its events are written in one transaction (idempotent),
 *   - a block whose previous_block_hash does not match the stored tip triggers a
 *     rollback to the last common block (reorg, or core's own rollback),
 *   - when caught up it polls core every pollIntervalMs.
 */
export class Indexer {
  private readonly db: Db;
  private readonly core: CoreClient;
  private readonly log: Logger;
  private readonly cfg: IndexerConfig;
  private coreHeight: number | null = null;
  private extInfoAt = 0;
  private extInfoRun: Promise<void> | null = null;
  private pinAt = 0;
  private pinRun: Promise<void> | null = null;
  private thumbAt = 0;
  private thumbPasses = 0;
  private thumbRun: Promise<void> | null = null;

  constructor(db: Db, core: CoreClient, log: Logger, cfg: IndexerConfig) {
    this.db = db;
    this.core = core;
    this.log = log;
    this.cfg = cfg;
  }

  /** Check the network, seed the native assets, verify the stored tip against core. */
  async init(): Promise<void> {
    const info = await this.core.getInfo();
    if (info.network !== this.cfg.network) {
      throw new IndexerError(
        `counterparty-core runs on ${info.network || "?"} but MB_NETWORK is ${this.cfg.network}`,
      );
    }
    const stored = getMeta(this.db, "network");
    if (stored === null) {
      this.db.transaction(() => {
        setMeta(this.db, "network", this.cfg.network);
        seedNativeAssets(this.db);
      })();
    } else if (stored !== this.cfg.network) {
      throw new IndexerError(`database is for ${stored}, not ${this.cfg.network}`);
    }
    this.coreHeight = info.counterparty_height;
    await this.verifyTipEvents();
    const tradesFrom = Number(getMeta(this.db, "trades_from") ?? 0);
    if (tradesFrom > this.cfg.startBlock) {
      this.log.warn(
        { tradesFrom },
        `DEX trades are indexed only from block ${tradesFrom} (added by a schema upgrade); run \`reindex\` and \`index\` to rebuild them`,
      );
    }
  }

  /**
   * core renumbers event_index when it reparses or rolls back without a hash
   * change. message_index (= event_index) would then be stale: detect it on the
   * stored tip and ask for a reindex.
   */
  private async verifyTipEvents(): Promise<void> {
    const tip = lastBlock(this.db);
    if (tip === null) return;
    const core = await this.core.getBlock(tip.block_index);
    if (core === null || core.block_hash !== tip.block_hash) return; // handled as a reorg by step()
    const events = await this.core.getBlockEvents(tip.block_index);
    const first = events[0]?.event_index ?? null;
    const last = events.at(-1)?.event_index ?? null;
    if (
      events.length !== tip.event_count ||
      first !== tip.first_event_index ||
      last !== tip.last_event_index
    ) {
      throw new IndexerError(
        `event_index of block ${tip.block_index} changed in counterparty-core (reparsed?). ` +
          "Run `monapablock reindex <height>` from before the reparse.",
      );
    }
  }

  /** Index at most one block. */
  async step(): Promise<StepResult> {
    const tip = lastBlock(this.db);
    const next = tip === null ? this.cfg.startBlock : tip.block_index + 1;

    if (this.coreHeight === null || next > this.coreHeight) {
      this.coreHeight = (await this.core.getInfo()).counterparty_height;
      if (this.coreHeight === null || next > this.coreHeight) {
        // nothing new; still detect a reorg that shortened core's chain below our tip
        if (tip !== null && this.coreHeight !== null && tip.block_index > this.coreHeight) {
          return (await this.handleReorg(tip.block_index)) ? "rolled_back" : "caught_up";
        }
        return "caught_up";
      }
    }

    const block = await this.core.getBlock(next);
    if (block === null) {
      if (tip === null) {
        throw new IndexerError(`block ${next} (MB_START_BLOCK) is not in counterparty-core`);
      }
      this.coreHeight = null;
      return "caught_up";
    }

    if (
      tip !== null &&
      block.previous_block_hash !== null &&
      block.previous_block_hash !== tip.block_hash
    ) {
      if (!(await this.handleReorg(tip.block_index))) {
        throw new IndexerError(
          `block ${next} does not extend block ${tip.block_index}, but core still has that block`,
        );
      }
      return "rolled_back";
    }

    const events = await this.core.getBlockEvents(next);
    this.write(block, events);
    return "indexed";
  }

  private write(block: CoreBlock, events: Awaited<ReturnType<CoreClient["getBlockEvents"]>>): void {
    for (const e of events) {
      if (e.block_index !== undefined && e.block_index !== block.block_index) {
        throw new IndexerError(
          `event ${e.event_index} belongs to block ${e.block_index}, not ${block.block_index}`,
        );
      }
    }
    const stats = this.db.transaction(() => {
      const s = applyBlock(this.db, block, events);
      setMeta(this.db, "last_block", String(block.block_index));
      return s;
    })();
    this.log.debug({ block: block.block_index, ...stats }, "indexed block");
  }

  /** Walk back from `from` to the highest block whose hash matches core, and roll back to it. */
  private async handleReorg(from: number): Promise<boolean> {
    const floor = Math.max(this.cfg.startBlock - 1, from - this.cfg.maxReorgDepth);
    for (let h = from; h > floor; h--) {
      const stored = getStoredBlock(this.db, h);
      if (stored === null) continue;
      const core = await this.core.getBlock(h);
      if (core !== null && core.block_hash === stored.block_hash) {
        if (h === from) return false;
        const deleted = rollbackTo(this.db, h);
        this.log.warn({ from, to: h, deleted }, "chain reorganization: rolled back");
        this.coreHeight = null;
        return true;
      }
    }
    if (floor <= this.cfg.startBlock - 1) {
      rollbackTo(this.db, this.cfg.startBlock - 1);
      this.log.warn({ from }, "chain reorganization below the first block: index emptied");
      this.coreHeight = null;
      return true;
    }
    throw new IndexerError(
      `reorganization deeper than MB_MAX_REORG_DEPTH (${this.cfg.maxReorgDepth}) at ${from}; run \`monapablock reindex <height>\``,
    );
  }

  /** Run until the signal aborts. Transient core errors are retried with backoff. */
  /** Market cap history for the trades indexed since the last run (only when caught up). */
  private async compileMarketCaps(): Promise<void> {
    const last = Number(getMeta(this.db, "marketcap_last_block") ?? 0);
    const tip = lastBlock(this.db)?.block_index ?? 0;
    if (tip <= last) return;
    const supply = await fetchXcpSupply(this.core);
    if (supply === null) {
      this.log.warn(`core's /v2/assets/${XCP} is not ${XCP}: its market caps are skipped`);
    }
    const started = Date.now();
    const written = compileMarketCaps(
      this.db,
      this.cfg.quoteAssets ?? DEFAULT_QUOTE_ASSETS,
      supply,
    );
    this.log.info({ from: last + 1, to: tip, written, ms: Date.now() - started }, "market caps");
  }

  /** Start the hourly extended asset info fetch in the background (not awaited). */
  private startExtInfoFetch(): void {
    if (this.cfg.extInfoFetch !== true || this.extInfoRun !== null) return;
    if (Date.now() - this.extInfoAt < EXTINFO_INTERVAL_MS) return;
    this.extInfoAt = Date.now();
    this.extInfoRun = fetchExtInfo(this.db, { ipfsApiUrl: this.cfg.ipfsApiUrl ?? null }, this.log)
      .then(() => undefined)
      .catch((e: unknown) => {
        this.log.warn({ err: (e as Error).message }, "extended asset info fetch failed");
      })
      .finally(() => {
        this.extInfoRun = null;
      });
  }

  /** Start the 5-minute IPFS pin pass in the background (not awaited). */
  private startIpfsPin(): void {
    const apiUrl = this.cfg.ipfsApiUrl;
    if (this.cfg.ipfsPin !== true || !apiUrl || this.pinRun !== null) return;
    if (Date.now() - this.pinAt < PIN_INTERVAL_MS) return;
    this.pinAt = Date.now();
    this.pinRun = pinIpfs(this.db, { apiUrl }, this.log)
      .then(() => undefined)
      .catch((e: unknown) => {
        this.log.warn({ err: (e as Error).message }, "IPFS pin pass failed");
      })
      .finally(() => {
        this.pinRun = null;
      });
  }

  /** Start the 5-minute thumbnail pass in the background (not awaited). */
  private startThumbs(): void {
    const { ipfsApiUrl: apiUrl, thumbDir: dir } = this.cfg;
    if (this.cfg.thumbs !== true || !apiUrl || !dir || this.thumbRun !== null) return;
    if (Date.now() - this.thumbAt < THUMB_INTERVAL_MS) return;
    this.thumbAt = Date.now();
    const size = {
      width: this.cfg.thumbWidth ?? 420,
      quality: this.cfg.thumbQuality ?? 80,
      maxBytes: this.cfg.thumbMaxBytes ?? 100 * 1024,
    };
    const first = this.thumbPasses++ === 0;
    this.thumbRun = makeThumbs(this.db, { apiUrl, dir, ...size }, this.log)
      .then((r) => {
        // the first pass after start always reports, later ones when something happened
        if (first || r.made > 0 || r.invalid > 0 || r.failed > 0) this.log.info(r, "thumbnails");
      })
      .catch((e: unknown) => {
        this.log.warn({ err: (e as Error).message }, "thumbnail pass failed");
      })
      .finally(() => {
        this.thumbRun = null;
      });
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.cfg.thumbs === true && !this.cfg.ipfsApiUrl) {
      this.log.info("thumbnails are not made: MB_IPFS_API_URL is not set");
    }
    let backoff = 1000;
    // core may still be starting: retry transient errors here too
    for (;;) {
      try {
        await this.init();
        break;
      } catch (e) {
        if (!(e instanceof CoreError) || signal.aborted) throw e;
        this.log.warn(
          { err: e.message, core: this.core.baseUrl, retryInMs: backoff },
          "cannot reach counterparty-core",
        );
        await sleep(backoff, undefined, { signal }).catch(() => {});
        if (signal.aborted) return;
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
    backoff = 1000;
    let indexed = 0;
    let since = Date.now();
    while (!signal.aborted) {
      try {
        const r = await this.step();
        backoff = 1000;
        if (r === "indexed") {
          indexed++;
          if (Date.now() - since >= 10_000) {
            const tip = lastBlock(this.db);
            this.log.info(
              {
                height: tip?.block_index,
                core: this.coreHeight,
                blocksPerSec: +(indexed / ((Date.now() - since) / 1000)).toFixed(1),
              },
              "indexing",
            );
            indexed = 0;
            since = Date.now();
          }
        } else if (r === "caught_up") {
          await this.compileMarketCaps();
          this.startExtInfoFetch();
          this.startIpfsPin();
          this.startThumbs();
          await sleep(this.cfg.pollIntervalMs, undefined, { signal }).catch(() => {});
        }
      } catch (e) {
        if (e instanceof IndexerError) throw e;
        if (!(e instanceof CoreError)) throw e;
        this.log.warn({ err: e.message, retryInMs: backoff }, "counterparty-core request failed");
        await sleep(backoff, undefined, { signal }).catch(() => {});
        backoff = Math.min(backoff * 2, 60_000);
        this.coreHeight = null;
      }
    }
  }
}
