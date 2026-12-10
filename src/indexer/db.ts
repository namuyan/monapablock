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

/** PRAGMA application_id set by 0001 ('MPKB'); 0 with a user_version is a development database. */
export const APPLICATION_ID = 0x4d504b42;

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
  try {
    if (!options.readonly) migrate(db);
    else {
      checkLine(db);
      const v = userVersion(db);
      if (v !== SCHEMA_VERSION) {
        throw new Error(
          `database schema ${v} does not match ${SCHEMA_VERSION}; run the indexer first`,
        );
      }
    }
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

/**
 * Refuse a database from the development versions before the schema was consolidated (its
 * application_id is 0): it is rebuilt from the start block, not upgraded.
 */
function checkLine(db: Db): void {
  const v = userVersion(db);
  if (v > 0 && Number(db.pragma("application_id", { simple: true })) !== APPLICATION_ID) {
    throw new Error(
      `monapablock.db is from a development version of monapablock (schema ${v}); delete it and run \`monapablock index\` to index again from the start block`,
    );
  }
}

export function userVersion(db: Db): number {
  return Number(db.pragma("user_version", { simple: true }));
}

export function migrate(db: Db, migrations: Migration[] = loadMigrations()): number {
  checkLine(db);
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
    // the market caps of blocks above `height` are compiled again
    const compiled = getMeta(db, "marketcap_last_block");
    if (compiled !== null && Number(compiled) > height)
      setMeta(db, "marketcap_last_block", String(height));
  })();
  return deleted;
}
