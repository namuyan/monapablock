import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

const MIGRATIONS_DIR = new URL("../../db/migrations/", import.meta.url);

/** Tables whose rows are deleted above a height on rollback (all carry block_index). */
export const ROLLBACK_TABLES = [
  "blocks",
  "assets",
  "asset_history",
  "balance_changes",
  "tx_stats",
  "trades",
  "mona_order_matches",
  "marketcap_history",
  "asset_owners",
  "asset_descriptions",
  "monacards",
  "recent_messages",
  "order_matches",
  "order_match_completions",
] as const;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export function loadMigrations(dir: URL = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((f) => ({
      version: Number(f.slice(0, 4)),
      name: f,
      sql: readFileSync(new URL(f, dir), "utf8"),
    }));
}

export const SCHEMA_VERSION = loadMigrations().at(-1)?.version ?? 0;

export interface OpenOptions {
  readonly?: boolean;
}

/** Open (and for the writer, create and migrate) the database. ":memory:" is allowed. */
export function openDb(file: string, options: OpenOptions = {}): Db {
  if (file !== ":memory:" && !options.readonly) mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, {
    readonly: options.readonly ?? false,
    fileMustExist: options.readonly ?? false,
  });
  if (!options.readonly) {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
  }
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  if (!options.readonly) migrate(db);
  else {
    const v = userVersion(db);
    if (v !== SCHEMA_VERSION) {
      db.close();
      throw new Error(
        `database schema ${v} does not match ${SCHEMA_VERSION}; run the indexer first`,
      );
    }
  }
  return db;
}

export function userVersion(db: Db): number {
  return Number(db.pragma("user_version", { simple: true }));
}

export function migrate(db: Db, migrations: Migration[] = loadMigrations()): number {
  const current = userVersion(db);
  const latest = migrations.at(-1)?.version ?? 0;
  if (current > latest) {
    throw new Error(`database schema ${current} is newer than this monapablock (${latest})`);
  }
  for (const m of migrations) {
    if (m.version <= current) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.pragma(`user_version = ${m.version}`);
    })();
  }
  return userVersion(db);
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export interface StoredBlock {
  block_index: number;
  block_hash: string;
  previous_block_hash: string | null;
  block_time: number;
  event_count: number;
  first_event_index: number | null;
  last_event_index: number | null;
}

export function lastBlock(db: Db): StoredBlock | null {
  return (
    (db.prepare("SELECT * FROM blocks ORDER BY block_index DESC LIMIT 1").get() as
      | StoredBlock
      | undefined) ?? null
  );
}

export function getStoredBlock(db: Db, blockIndex: number): StoredBlock | null {
  return (
    (db.prepare("SELECT * FROM blocks WHERE block_index = ?").get(blockIndex) as
      | StoredBlock
      | undefined) ?? null
  );
}

/** Delete everything above `height` (height -1 empties the index). Returns rows deleted. */
export function rollbackTo(db: Db, height: number): number {
  let deleted = 0;
  db.transaction(() => {
    for (const table of ROLLBACK_TABLES) {
      deleted += db.prepare(`DELETE FROM ${table} WHERE block_index > ?`).run(height).changes;
    }
    // blocks above `height` are indexed again with their trades
    const from = getMeta(db, "trades_from");
    if (from !== null && Number(from) > height + 1) setMeta(db, "trades_from", String(height + 1));
    const compiled = getMeta(db, "marketcap_last_block");
    if (compiled !== null && Number(compiled) > height)
      setMeta(db, "marketcap_last_block", String(height));
    // a full reindex (no block left) is what a schema upgrade asked for
    if (lastBlock(db) === null) db.prepare("DELETE FROM meta WHERE key = 'reindex_required'").run();
  })();
  return deleted;
}

/**
 * Why the indexed data must be rebuilt from the start block (set by a migration that adds
 * data `index` writes while indexing; cleared by a full `reindex`), or null.
 */
export function reindexRequired(db: Db): string | null {
  return getMeta(db, "reindex_required");
}
