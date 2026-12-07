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

export const ADDR_SCHEMA_VERSION = 2;

/** Upgrades from older schemas, keyed by the version they produce. */
const UPGRADES: Record<number, string> = {
  // utxo lookups return oldest first: (script_key, height) plus the primary key (txid, vout)
  // that SQLite appends to every index covers ORDER BY height, txid, vout without a sort.
  2: "DROP INDEX IF EXISTS utxo_script_key; CREATE INDEX utxo_script_height ON utxo (script_key, height);",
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
`;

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
    // version 1 differs only in an index, so readers accept it while `addrindex` upgrades
    if (version !== ADDR_SCHEMA_VERSION && version !== 1) {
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
  height: number;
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
  }

  tip(): AddrTip | null {
    const r = this.tipStmt.get() as { height: number; hash: Buffer; time: number } | undefined;
    return r ? { height: r.height, hash: r.hash.toString("hex"), time: r.time } : null;
  }

  utxos(script: Uint8Array): AddrUtxo[] {
    const rows = this.utxoStmt.all(scriptKey(script)) as {
      txid: Buffer;
      vout: bigint;
      value: bigint;
      height: bigint;
    }[];
    return rows.map((r) => ({
      txid: r.txid.toString("hex"),
      vout: Number(r.vout),
      value: num(r.value),
      height: Number(r.height),
    }));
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
