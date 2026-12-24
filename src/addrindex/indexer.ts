import { statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonRpcClient } from "../api/upstreams.ts";
import { hash160, p2pkhScript, p2wpkhScript } from "../shared/address.ts";
import type { Config } from "../shared/config.ts";
import type { Logger } from "../shared/log.ts";
import { memoryMb } from "../shared/memory.ts";
import {
  type Block,
  isPubkey,
  p2pkPubkey,
  parseBlock,
  parseTx,
  scriptPushes,
  type Tx,
} from "./block.ts";
import { type AddrDb, scriptKey } from "./db.ts";

export type AddrIndexConfig = Pick<
  Config,
  "network" | "pollIntervalMs" | "addrUndoBlocks" | "addrHistory" | "addrBatch"
> &
  Partial<Pick<Config, "addrMempool" | "addrMempoolMs" | "logIntervalMs">>;

/** Mempool transactions fetched per pass (a flood is taken in over several passes). */
const MEMPOOL_FETCH = 1000;

function isBlockNotFound(e: unknown): boolean {
  return e instanceof Error && /block not found/i.test(e.message);
}

function chainReplaced(height: number, hash: string): AddrIndexError {
  return new AddrIndexError(
    `block ${height} ${hash} is not known to Monacoin Core: the chain was replaced (e.g. a regtest reset); delete addrindex.db and run addrindex again`,
  );
}

/** A condition that needs the operator (wrong network, reorganization deeper than the undo window). */
export class AddrIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AddrIndexError";
  }
}

const CHAIN_NAMES: Record<string, string> = {
  mainnet: "main",
  testnet4: "test",
  regtest: "regtest",
};

interface UtxoRow {
  script_key: Buffer;
  value: bigint;
  height: number;
}

/** How often Monacoin Core is asked for its number of connections. */
export const PEERS_INTERVAL_MS = 10_000;

/**
 * Builds addrindex.db from Monacoin Core (getblockhash / getblock verbosity 0 in
 * JSON-RPC batches), from the genesis block:
 *   - outputs go into utxo (OP_RETURN skipped) and are deleted when spent,
 *   - every transaction is listed under the scripts it pays or spends from,
 *   - spent outputs are kept in undo for the last MB_ADDR_UNDO_BLOCKS blocks so
 *     that a reorganization can be rolled back one block at a time.
 */
export class AddrIndexer {
  private readonly db: AddrDb;
  private readonly rpc: JsonRpcClient;
  private readonly log: Logger;
  private readonly cfg: AddrIndexConfig;
  private readonly stmt;
  /** Monacoin Core's height at the last step (for the progress log). */
  private chainHeight: number | null = null;
  /** Monacoin Core's connections at the last check, and when that was. */
  private peers: number | null = null;
  private peersAt = Number.NEGATIVE_INFINITY;
  /** txids in the mempool mirror (kept in memory; blocks skip its cleanup while empty). */
  private readonly mempoolKnown = new Set<string>();

  constructor(db: AddrDb, rpc: JsonRpcClient, log: Logger, cfg: AddrIndexConfig) {
    this.db = db;
    this.rpc = rpc;
    this.log = log;
    this.cfg = cfg;
    this.stmt = {
      tip: db.prepare("SELECT height, hash, has_undo FROM blocks ORDER BY height DESC LIMIT 1"),
      block: db.prepare("SELECT hash, has_undo FROM blocks WHERE height = ?"),
      insertBlock: db.prepare(
        "INSERT OR REPLACE INTO blocks (height, hash, time, has_undo) VALUES (?, ?, ?, ?)",
      ),
      getUtxo: db
        .prepare("SELECT script_key, value, height FROM utxo WHERE txid = ? AND vout = ?")
        .safeIntegers(true),
      delUtxo: db.prepare("DELETE FROM utxo WHERE txid = ? AND vout = ?"),
      addUtxo: db.prepare(
        "INSERT OR REPLACE INTO utxo (txid, vout, script_key, value, height) VALUES (?, ?, ?, ?, ?)",
      ),
      addUndo: db.prepare(
        "INSERT INTO undo (height, txid, vout, script_key, value, out_height) VALUES (?, ?, ?, ?, ?, ?)",
      ),
      addHistory: db.prepare(
        "INSERT OR IGNORE INTO history (script_key, height, txid) VALUES (?, ?, ?)",
      ),
      addPubkey: db.prepare("INSERT OR IGNORE INTO pubkeys (script_key, pubkey) VALUES (?, ?)"),
      cutHeight: db.prepare(
        "SELECT height FROM history WHERE script_key = ? ORDER BY height DESC LIMIT 1 OFFSET ?",
      ),
      trim: db.prepare("DELETE FROM history WHERE script_key = ? AND height < ?"),
      restoreUndo: db.prepare(
        "INSERT OR REPLACE INTO utxo (txid, vout, script_key, value, height) SELECT txid, vout, script_key, value, out_height FROM undo WHERE height = ? AND out_height < ?",
      ),
      delUndoAt: db.prepare("DELETE FROM undo WHERE height = ?"),
      delHistoryAt: db.prepare("DELETE FROM history WHERE height = ?"),
      delBlock: db.prepare("DELETE FROM blocks WHERE height = ?"),
      pruneUndo: db.prepare("DELETE FROM undo WHERE height <= ?"),
      pruneBlocks: db.prepare("DELETE FROM blocks WHERE height <= ?"),
      getMeta: db.prepare("SELECT value FROM meta WHERE key = ?"),
      addMempoolTx: db.prepare("INSERT OR IGNORE INTO mempool_tx (txid, seen) VALUES (?, ?)"),
      addMempoolOut: db.prepare(
        "INSERT OR REPLACE INTO mempool_out (txid, vout, script_key, value) VALUES (?, ?, ?, ?)",
      ),
      mempoolOutKey: db.prepare("SELECT script_key FROM mempool_out WHERE txid = ? AND vout = ?"),
      addMempoolSpent: db.prepare(
        "INSERT OR IGNORE INTO mempool_spent (txid, vout, script_key, spender) VALUES (?, ?, ?, ?)",
      ),
      delMempoolTx: db.prepare("DELETE FROM mempool_tx WHERE txid = ?"),
      delMempoolOuts: db.prepare("DELETE FROM mempool_out WHERE txid = ?"),
      delMempoolSpent: db.prepare("DELETE FROM mempool_spent WHERE spender = ?"),
      setMeta: db.prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ),
    };
  }

  tip(): { height: number; hash: string; hasUndo: boolean } | null {
    const r = this.stmt.tip.get() as { height: number; hash: Buffer; has_undo: number } | undefined;
    return r ? { height: r.height, hash: r.hash.toString("hex"), hasUndo: r.has_undo === 1 } : null;
  }

  /** Size of the WAL file in MB (it grows while readers keep the checkpoint from resetting it). */
  private walMb(): number | null {
    try {
      return Math.round(statSync(`${this.db.name}-wal`).size / 1048576);
    } catch {
      return null;
    }
  }

  /** Fold the WAL back into the database once caught up (best effort; readers may block it). */
  private checkpoint(): void {
    try {
      const r = this.db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
      this.log.info({ busy: r[0]?.busy ?? null, walMb: this.walMb() }, "wal checkpoint");
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, "wal checkpoint failed");
    }
  }

  /** Check that Monacoin Core runs on the configured network. */
  async init(): Promise<void> {
    const info = await this.rpc.call<Record<string, unknown>>("getblockchaininfo", []);
    const want = CHAIN_NAMES[this.cfg.network];
    if (info.chain !== want) {
      throw new AddrIndexError(
        `Monacoin Core runs on chain "${String(info.chain)}" but MB_NETWORK is ${this.cfg.network}`,
      );
    }
    const stored = (this.stmt.getMeta.get("network") as { value: string } | undefined)?.value;
    if (stored === undefined) this.stmt.setMeta.run("network", this.cfg.network);
    else if (stored !== this.cfg.network) {
      throw new AddrIndexError(`addrindex.db is for ${stored}, not ${this.cfg.network}`);
    }
    // the mirror is rebuilt once at the tip (it may be stale after a stop)
    this.db.transaction(() => {
      this.db.exec("DELETE FROM mempool_tx; DELETE FROM mempool_out; DELETE FROM mempool_spent;");
      this.bumpMempoolSeq();
    })();
    this.mempoolKnown.clear();
    // the stored tip must be known to Monacoin Core (a regtest genesis is the same every time,
    // so comparing genesis is not enough)
    const tip = this.tip();
    if (tip) {
      try {
        await this.rpc.call("getblockheader", [tip.hash]);
      } catch (e) {
        if (isBlockNotFound(e)) throw chainReplaced(tip.height, tip.hash);
        throw e;
      }
    }
  }

  /** Index (or roll back) one batch. Returns the number of blocks changed (0 when caught up). */
  async step(): Promise<number> {
    const chainHeight = await this.rpc.call<number>("getblockcount", []);
    this.chainHeight = chainHeight;
    const tip = this.tip();
    if (tip) {
      const hash =
        tip.height <= chainHeight
          ? await this.rpc.call<string>("getblockhash", [tip.height])
          : null;
      if (hash !== tip.hash) {
        await this.rollbackTip();
        return 1;
      }
    }
    const from = tip ? tip.height + 1 : 0;
    if (from > chainHeight) return 0;
    const to = Math.min(chainHeight, from + this.cfg.addrBatch - 1);
    const heights = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const hashes = await this.rpc.batch<string>(heights.map((h) => ["getblockhash", [h]]));
    const raws = await this.rpc.batch<string>(hashes.map((h) => ["getblock", [h, 0]]));
    const undoFrom = chainHeight - this.cfg.addrUndoBlocks + 1;
    const touched = new Set<string>();
    let done = 0;
    this.db.transaction(() => {
      let prev = tip?.hash ?? null;
      for (let i = 0; i < heights.length; i++) {
        const height = heights[i] as number;
        const block = parseBlock(Buffer.from(raws[i] as string, "hex"));
        if (prev !== null && block.prev !== prev) break; // reorganized meanwhile; next step rolls back
        this.applyBlock(height, hashes[i] as string, block, height >= undoFrom, touched);
        prev = hashes[i] as string;
        done++;
      }
      this.trimHistory(touched);
      const last = from + done - 1;
      this.stmt.pruneUndo.run(last - this.cfg.addrUndoBlocks);
      this.stmt.pruneBlocks.run(last - this.cfg.addrUndoBlocks - 1);
    })();
    return done;
  }

  private applyBlock(
    height: number,
    hash: string,
    block: Block,
    keepUndo: boolean,
    touched: Set<string>,
  ): void {
    const s = this.stmt;
    for (const tx of block.txs) {
      if (this.mempoolKnown.size > 0) this.dropMempoolTx(tx.txid);
      const keys = new Map<string, Buffer>();
      for (const input of tx.ins) {
        if (input.coinbase) continue;
        const prev = s.getUtxo.get(input.prevTxid, input.vout) as UtxoRow | undefined;
        if (!prev) {
          this.log.warn(
            { height, txid: tx.txid.toString("hex"), prev: input.prevTxid.toString("hex") },
            "spent output not found",
          );
          continue;
        }
        s.delUtxo.run(input.prevTxid, input.vout);
        if (keepUndo) {
          s.addUndo.run(
            height,
            input.prevTxid,
            input.vout,
            prev.script_key,
            prev.value,
            Number(prev.height),
          );
        }
        keys.set(prev.script_key.toString("hex"), prev.script_key);
        this.recordInputPubkey(input.scriptSig, input.witness, prev.script_key);
      }
      tx.outs.forEach((out, vout) => {
        if (out.script.length > 0 && out.script[0] === 0x6a) return; // OP_RETURN
        const key = scriptKey(out.script);
        s.addUtxo.run(tx.txid, vout, key, out.value, height);
        keys.set(key.toString("hex"), key);
        const pk = p2pkPubkey(out.script);
        if (pk) s.addPubkey.run(scriptKey(p2pkhScript(hash160(pk))), pk);
      });
      for (const [hex, key] of keys) {
        s.addHistory.run(key, height, tx.txid);
        touched.add(hex);
      }
    }
    s.insertBlock.run(height, Buffer.from(hash, "hex"), block.time, keepUndo ? 1 : 0);
  }

  /** Remember the key of a P2PKH (scriptSig) or P2WPKH (witness) spend. */
  private recordInputPubkey(scriptSig: Buffer, witness: Buffer[], prevKey: Buffer): void {
    let pk: Buffer | undefined;
    let script: Buffer | undefined;
    if (witness.length === 2 && isPubkey(witness[1] as Buffer)) {
      pk = witness[1];
      script = p2wpkhScript(hash160(pk as Buffer));
    } else if (scriptSig.length > 0) {
      const pushes = scriptPushes(scriptSig);
      const last = pushes?.at(-1);
      if (pushes && pushes.length === 2 && last && isPubkey(last)) {
        pk = last;
        script = p2pkhScript(hash160(last));
      }
    }
    if (pk && script && scriptKey(script).equals(prevKey)) this.stmt.addPubkey.run(prevKey, pk);
  }

  private trimHistory(touched: Set<string>): void {
    for (const hex of touched) {
      const key = Buffer.from(hex, "hex");
      const cut = this.stmt.cutHeight.get(key, this.cfg.addrHistory) as
        | { height: number }
        | undefined;
      if (cut) this.stmt.trim.run(key, cut.height);
    }
  }

  private bumpMempoolSeq(): void {
    const v = Number(
      (this.stmt.getMeta.get("mempool_seq") as { value: string } | undefined)?.value ?? 0,
    );
    this.stmt.setMeta.run("mempool_seq", String(v + 1));
  }

  private dropMempoolTx(txid: Buffer): void {
    this.mempoolKnown.delete(txid.toString("hex"));
    this.stmt.delMempoolTx.run(txid);
    this.stmt.delMempoolOuts.run(txid);
    this.stmt.delMempoolSpent.run(txid);
  }

  /**
   * Mirror Monacoin Core's mempool (only at the tip): transactions that left it are dropped,
   * new ones (at most MEMPOOL_FETCH per pass) are added with their outputs and the outputs
   * they spend. Returns the number of transactions added and dropped.
   */
  async syncMempool(): Promise<{ added: number; dropped: number }> {
    const now = (await this.rpc.call<string[]>("getrawmempool", [])) ?? [];
    const current = new Set(now);
    const known = this.mempoolKnown;
    const gone = [...known].filter((t) => !current.has(t));
    const fresh = now.filter((t) => !known.has(t)).slice(0, MEMPOOL_FETCH);
    const txs = await this.fetchMempoolTxs(fresh);
    if (gone.length === 0 && txs.length === 0) return { added: 0, dropped: 0 };
    const s = this.stmt;
    const seen = Math.floor(Date.now() / 1000);
    this.db.transaction(() => {
      for (const t of gone) this.dropMempoolTx(Buffer.from(t, "hex"));
      // outputs first: a child may come before its parent in the same pass
      for (const tx of txs) {
        s.addMempoolTx.run(tx.txid, seen);
        known.add(tx.txid.toString("hex"));
        tx.outs.forEach((out, vout) => {
          if (out.script.length > 0 && out.script[0] === 0x6a) return; // OP_RETURN
          s.addMempoolOut.run(tx.txid, vout, scriptKey(out.script), out.value);
        });
      }
      for (const tx of txs) {
        for (const input of tx.ins) {
          if (input.coinbase) continue;
          const prev = (s.getUtxo.get(input.prevTxid, input.vout) ??
            s.mempoolOutKey.get(input.prevTxid, input.vout)) as { script_key: Buffer } | undefined;
          s.addMempoolSpent.run(input.prevTxid, input.vout, prev?.script_key ?? null, tx.txid);
        }
      }
      this.bumpMempoolSeq();
    })();
    return { added: txs.length, dropped: gone.length };
  }

  /** Raw mempool transactions; one that left the mempool meanwhile is skipped. */
  private async fetchMempoolTxs(txids: string[]): Promise<Tx[]> {
    if (txids.length === 0) return [];
    let raws: (string | null)[];
    try {
      raws = await this.rpc.batch<string>(txids.map((t) => ["getrawtransaction", [t, false]]));
    } catch {
      // a batch fails as a whole when one transaction is gone: ask one by one
      raws = await Promise.all(
        txids.map((t) => this.rpc.call<string>("getrawtransaction", [t, false]).catch(() => null)),
      );
    }
    const out: Tx[] = [];
    for (const raw of raws) {
      if (typeof raw !== "string") continue;
      try {
        out.push(parseTx(Buffer.from(raw, "hex")));
      } catch (e) {
        this.log.warn({ err: (e as Error).message }, "unreadable mempool transaction");
      }
    }
    return out;
  }

  /** Undo the tip block (its outputs removed, the outputs it spent restored). */
  private async rollbackTip(): Promise<void> {
    const tip = this.tip();
    if (!tip) return;
    const below = this.stmt.block.get(tip.height - 1) as { hash: Buffer } | undefined;
    if (!tip.hasUndo || (tip.height > 0 && !below)) {
      throw new AddrIndexError(
        `block ${tip.height} was replaced but is outside the undo window (MB_ADDR_UNDO_BLOCKS=${this.cfg.addrUndoBlocks}); delete addrindex.db and run addrindex again`,
      );
    }
    // Monacoin Core keeps stale blocks, so the replaced block can still be read by hash,
    // unless its chain is gone (e.g. a regtest reset): retrying would never help.
    let raw: string;
    try {
      raw = await this.rpc.call<string>("getblock", [tip.hash, 0]);
    } catch (e) {
      if (isBlockNotFound(e)) throw chainReplaced(tip.height, tip.hash);
      throw e;
    }
    const block = parseBlock(Buffer.from(raw, "hex"));
    this.db.transaction(() => {
      for (const tx of block.txs) {
        tx.outs.forEach((_, vout) => {
          this.stmt.delUtxo.run(tx.txid, vout);
        });
      }
      this.stmt.restoreUndo.run(tip.height, tip.height);
      this.stmt.delUndoAt.run(tip.height);
      this.stmt.delHistoryAt.run(tip.height);
      this.stmt.delBlock.run(tip.height);
    })();
    this.log.warn({ height: tip.height, hash: tip.hash }, "rolled back a replaced block");
  }

  /** syncMempool, logging changes; a failure is only logged (blocks go on). */
  private async mempoolPass(): Promise<void> {
    try {
      const r = await this.syncMempool();
      if (r.added > 0 || r.dropped > 0) {
        this.log.debug({ ...r, size: this.mempoolKnown.size }, "mempool");
      }
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, "mempool sync failed");
    }
  }

  /**
   * Record Monacoin Core's number of connections (at most every PEERS_INTERVAL_MS) for serve,
   * which has no RPC of its own. A failure is only logged: the old record goes stale.
   */
  async syncPeers(now = Date.now()): Promise<void> {
    if (now - this.peersAt < PEERS_INTERVAL_MS) return;
    this.peersAt = now;
    try {
      const info = await this.rpc.call<{ connections?: unknown }>("getnetworkinfo", []);
      const connections = Number(info?.connections);
      if (!Number.isInteger(connections)) throw new Error("no connections in getnetworkinfo");
      this.stmt.setMeta.run("peers", JSON.stringify({ connections, at: now }));
      if (connections === 0 && this.peers !== 0) {
        this.log.warn("Monacoin Core has no peers: no new blocks, and nothing it sends gets out");
      } else if (connections > 0 && this.peers === 0) {
        this.log.info({ connections }, "Monacoin Core has peers again");
      }
      this.peers = connections;
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, "getnetworkinfo failed");
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    let delay = 1000;
    for (;;) {
      try {
        await this.init();
        break;
      } catch (e) {
        if (e instanceof AddrIndexError) throw e;
        this.log.warn({ err: (e as Error).message, retryMs: delay }, "Monacoin Core not ready");
        if (signal.aborted) return;
        await sleep(delay, undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 60_000);
      }
    }
    delay = 1000;
    let lastLog = Date.now();
    let since = 0;
    let wasSyncing = false;
    while (!signal.aborted) {
      try {
        await this.syncPeers();
        const n = await this.step();
        delay = 1000;
        since += n;
        const now = Date.now();
        if (now - lastLog >= (this.cfg.logIntervalMs ?? 60_000)) {
          const height = this.tip()?.height ?? null;
          const rate = (since * 1000) / (now - lastLog);
          const left =
            height !== null && this.chainHeight !== null
              ? Math.max(0, this.chainHeight - height)
              : null;
          this.log.info(
            {
              height,
              chainHeight: this.chainHeight,
              peers: this.peers,
              walMb: this.walMb(),
              ...memoryMb(),
              blocksPerSec: Math.round(rate),
              // minutes to the chain tip at the current rate (later blocks hold more transactions)
              etaMin: left !== null && rate > 0 ? Math.round(left / rate / 60) : null,
            },
            "progress",
          );
          lastLog = now;
          since = 0;
        }
        if (n === 0 && wasSyncing) this.checkpoint();
        wasSyncing = n > 0;
        const mempool = n === 0 && this.cfg.addrMempool === true;
        if (mempool) await this.mempoolPass();
        // at the tip with the mempool mirror, blocks are checked as often as the mempool
        const wait = mempool
          ? Math.min(this.cfg.pollIntervalMs, this.cfg.addrMempoolMs ?? 1000)
          : this.cfg.pollIntervalMs;
        if (n === 0) await sleep(wait, undefined, { signal }).catch(() => {});
      } catch (e) {
        if (e instanceof AddrIndexError) throw e;
        this.log.warn({ err: (e as Error).message, retryMs: delay }, "addrindex step failed");
        await sleep(delay, undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 60_000);
      }
    }
  }
}
