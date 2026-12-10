import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

/**
 * The address index (addrindex.db, separate from monapablock.db): the UTXO set by
 * script, the newest transactions per script and one public key per P2PKH/P2WPKH
 * script, built from Monacoin Core's blocks. Replaces indexd.
 */

export type AddrDb = Database.Database;

export const ADDR_SCHEMA_VERSION = 3;

const MEMPOOL_SCHEMA = `
-- Monacoin Core's mempool, mirrored while addrindex is at the tip (cleared at its start):
-- outputs of mempool transactions and confirmed or mempool outputs they spend. Esplora
-- /utxo adds the former (confirmed: false) and drops the latter.
CREATE TABLE IF NOT EXISTS mempool_tx (txid BLOB PRIMARY KEY, seen INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mempool_out (
  txid BLOB NOT NULL,
  vout INTEGER NOT NULL,
  script_key BLOB NOT NULL,
  value INTEGER NOT NULL,
  PRIMARY KEY (txid, vout)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mempool_out_script ON mempool_out (script_key);
CREATE TABLE IF NOT EXISTS mempool_spent (
  txid BLOB NOT NULL,
  vout INTEGER NOT NULL,
  script_key BLOB,
  spender BLOB NOT NULL,
  PRIMARY KEY (txid, vout, spender)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mempool_spent_script ON mempool_spent (script_key);
CREATE INDEX IF NOT EXISTS mempool_spent_spender ON mempool_spent (spender);
`;

/** Upgrades from older schemas, keyed by the version they produce. */
const UPGRADES: Record<number, string> = {
  // utxo lookups return oldest first: (script_key, height) plus the primary key (txid, vout)
  // that SQLite appends to every index covers ORDER BY height, txid, vout without a sort.
  2: "DROP INDEX IF EXISTS utxo_script_key; CREATE INDEX utxo_script_height ON utxo (script_key, height);",
  3: MEMPOOL_SCHEMA,
};

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Recent blocks only (the undo window and the tip). has_undo: spent outputs are in undo.
CREATE TABLE blocks (
  height INTEGER PRIMARY KEY,
  hash BLOB NOT NULL,
  time INTEGER NOT NULL,
  has_undo INTEGER NOT NULL
);
-- script_key: first 16 bytes of sha256(scriptPubKey). OP_RETURN outputs are not stored.
CREATE TABLE utxo (
  txid BLOB NOT NULL,
  vout INTEGER NOT NULL,
  script_key BLOB NOT NULL,
  value INTEGER NOT NULL,
  height INTEGER NOT NULL,
  PRIMARY KEY (txid, vout)
) WITHOUT ROWID;
CREATE INDEX utxo_script_height ON utxo (script_key, height);
-- Newest transactions per script (trimmed to MB_ADDR_HISTORY, ties at the cut are kept).
CREATE TABLE history (
  script_key BLOB NOT NULL,
  height INTEGER NOT NULL,
  txid BLOB NOT NULL,
  PRIMARY KEY (script_key, height, txid)
) WITHOUT ROWID;
-- First public key seen for a P2PKH / P2WPKH script (spending input or P2PK output).
CREATE TABLE pubkeys (script_key BLOB PRIMARY KEY, pubkey BLOB NOT NULL) WITHOUT ROWID;
-- Outputs spent in the undo window, restored on a rollback.
CREATE TABLE undo (
  height INTEGER NOT NULL,
  txid BLOB NOT NULL,
  vout INTEGER NOT NULL,
  script_key BLOB NOT NULL,
  value INTEGER NOT NULL,
  out_height INTEGER NOT NULL
);
CREATE INDEX undo_height ON undo (height);
${MEMPOOL_SCHEMA}`;

export function scriptKey(script: Uint8Array): Buffer {
  return createHash("sha256").update(script).digest().subarray(0, 16);
}

export interface AddrOpenOptions {
  readonly?: boolean;
  cacheMb?: number;
}

export function openAddrDb(file: string, options: AddrOpenOptions = {}): AddrDb {
  const readonly = options.readonly ?? false;
  if (file !== ":memory:" && !readonly) mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { readonly, fileMustExist: readonly });
  db.pragma("busy_timeout = 5000");
  if (options.cacheMb) db.pragma(`cache_size = -${options.cacheMb * 1024}`);
  const version = Number(db.pragma("user_version", { simple: true }));
  if (readonly) {
    // older versions differ in an index (1) and the mempool tables (2): readers accept them
    // while `addrindex` upgrades (without the mempool until then)
    if (version < 1 || version > ADDR_SCHEMA_VERSION) {
      throw new Error(`addrindex schema ${version} does not match ${ADDR_SCHEMA_VERSION}`);
    }
    return db;
  }
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  if (version === 0) {
    db.transaction(() => {
      db.exec(SCHEMA);
      db.pragma(`user_version = ${ADDR_SCHEMA_VERSION}`);
    })();
  } else if (version >= 1 && version < ADDR_SCHEMA_VERSION) {
    db.transaction(() => {
      for (let v = version + 1; v <= ADDR_SCHEMA_VERSION; v++) {
        const sql = UPGRADES[v];
        if (sql === undefined) throw new Error(`no upgrade of addrindex schema to ${v}`);
        db.exec(sql);
      }
      db.pragma(`user_version = ${ADDR_SCHEMA_VERSION}`);
    })();
  } else if (version !== ADDR_SCHEMA_VERSION) {
    throw new Error(
      `addrindex schema ${version} is not ${ADDR_SCHEMA_VERSION}; delete ${file} and rebuild`,
    );
  }
  return db;
}

export interface AddrTip {
  height: number;
  hash: string;
  time: number;
}

export interface AddrUtxo {
  txid: string;
  vout: number;
  /** Satoshis (bigint only above 2^53). */
  value: number | bigint;
  /** null: in the mempool. */
  height: number | null;
}

export interface AddrHistoryEntry {
  txid: string;
  height: number;
}

function num(v: number | bigint): number | bigint {
  return typeof v === "bigint" && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
}

/** Read side of addrindex.db, used by the API workers. */
export class AddrReader {
  private readonly tipStmt;
  private readonly utxoStmt;
  private readonly historyStmt;
  private readonly pubkeyStmt;
  private readonly blockStmt;
  private readonly mempool: {
    seq: Database.Statement;
    outs: Database.Statement;
    spent: Database.Statement;
  } | null;
  readonly db: AddrDb;

  constructor(db: AddrDb) {
    this.db = db;
    this.tipStmt = db.prepare("SELECT height, hash, time FROM blocks ORDER BY height DESC LIMIT 1");
    this.utxoStmt = db
      .prepare(
        "SELECT txid, vout, value, height FROM utxo WHERE script_key = ? ORDER BY height, txid, vout",
      )
      .safeIntegers(true);
    this.historyStmt = db.prepare(
      "SELECT txid, height FROM history WHERE script_key = ? ORDER BY height DESC, txid DESC LIMIT ?",
    );
    this.pubkeyStmt = db.prepare("SELECT pubkey FROM pubkeys WHERE script_key = ?");
    this.blockStmt = db.prepare("SELECT hash, time FROM blocks WHERE height = ?");
    this.mempool =
      Number(db.pragma("user_version", { simple: true })) >= 3
        ? {
            seq: db.prepare("SELECT value FROM meta WHERE key = 'mempool_seq'"),
            outs: db
              .prepare(
                `SELECT o.txid, o.vout, o.value FROM mempool_out o
                 WHERE o.script_key = ? AND NOT EXISTS (
                   SELECT 1 FROM mempool_spent s WHERE s.txid = o.txid AND s.vout = o.vout)
                 ORDER BY o.txid, o.vout`,
              )
              .safeIntegers(true),
            spent: db.prepare("SELECT txid, vout FROM mempool_spent WHERE script_key = ?"),
          }
        : null;
  }

  /** Changes whenever the mempool mirror changes (part of the Esplora cache key). */
  mempoolSeq(): string {
    const r = this.mempool?.seq.get() as { value: string } | undefined;
    return r?.value ?? "0";
  }

  tip(): AddrTip | null {
    const r = this.tipStmt.get() as { height: number; hash: Buffer; time: number } | undefined;
    return r ? { height: r.height, hash: r.hash.toString("hex"), time: r.time } : null;
  }

  /**
   * UTXOs of a script, oldest first. With `mempool`: outputs already spent by a mempool
   * transaction are left out and unspent mempool outputs follow (height null).
   */
  utxos(script: Uint8Array, mempool = false): AddrUtxo[] {
    const key = scriptKey(script);
    const rows = this.utxoStmt.all(key) as {
      txid: Buffer;
      vout: bigint;
      value: bigint;
      height: bigint;
    }[];
    const out: AddrUtxo[] = rows.map((r) => ({
      txid: r.txid.toString("hex"),
      vout: Number(r.vout),
      value: num(r.value),
      height: Number(r.height),
    }));
    if (!mempool || this.mempool === null) return out;
    const spentRows = this.mempool.spent.all(key) as { txid: Buffer; vout: number }[];
    let kept = out;
    if (spentRows.length > 0) {
      // txid first: no string per confirmed output unless its transaction is spent from
      const spentTx = new Set(spentRows.map((r) => r.txid.toString("hex")));
      const spent = new Set(spentRows.map((r) => `${r.txid.toString("hex")}:${r.vout}`));
      kept = out.filter((u) => !(spentTx.has(u.txid) && spent.has(`${u.txid}:${u.vout}`)));
    }
    for (const r of this.mempool.outs.all(key) as { txid: Buffer; vout: bigint; value: bigint }[]) {
      kept.push({
        txid: r.txid.toString("hex"),
        vout: Number(r.vout),
        value: num(r.value),
        height: null,
      });
    }
    return kept;
  }

  /** Newest first. */
  history(script: Uint8Array, limit: number): AddrHistoryEntry[] {
    const rows = this.historyStmt.all(scriptKey(script), limit) as {
      txid: Buffer;
      height: number;
    }[];
    return rows.map((r) => ({ txid: r.txid.toString("hex"), height: r.height }));
  }

  pubkey(script: Uint8Array): string | null {
    const r = this.pubkeyStmt.get(scriptKey(script)) as { pubkey: Buffer } | undefined;
    return r ? r.pubkey.toString("hex") : null;
  }

  block(height: number): { block_hash: string; block_time: number } | null {
    const r = this.blockStmt.get(height) as { hash: Buffer; time: number } | undefined;
    return r ? { block_hash: r.hash.toString("hex"), block_time: r.time } : null;
  }
}

/**
 * Opens addrindex.db read-only when it exists; until then retries at most every
 * `retryMs`, so `serve` can start before `addrindex` has created the file.
 */
export class AddrHandle {
  private reader: AddrReader | null = null;
  private triedAt = Number.NEGATIVE_INFINITY;
  private readonly file: string;
  private readonly retryMs: number;
  lastError: string | null = "not opened yet";

  constructor(file: string, retryMs = 10_000, reader: AddrReader | null = null) {
    this.file = file;
    this.retryMs = retryMs;
    this.reader = reader;
    if (reader) this.lastError = null;
  }

  get(): AddrReader | null {
    if (this.reader) return this.reader;
    const now = Date.now();
    if (now - this.triedAt < this.retryMs) return null;
    this.triedAt = now;
    if (!existsSync(this.file)) {
      this.lastError = `${this.file} does not exist (run \`monapablock addrindex\`)`;
      return null;
    }
    try {
      this.reader = new AddrReader(openAddrDb(this.file, { readonly: true }));
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message;
    }
    return this.reader;
  }

  close(): void {
    this.reader?.db.close();
    this.reader = null;
  }
}
