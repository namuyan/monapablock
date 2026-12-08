import { existsSync } from "node:fs";
import { type Db, openDb, SCHEMA_VERSION, userVersion } from "../indexer/db.ts";

/**
 * monapablock.db for `serve`, opened read-only once `index` has created it with the current
 * schema (like AddrHandle for addrindex.db). Until then get() returns null and lastError says
 * why, and `serve` still offers what does not need it (Esplora, the /v2 proxy, /thumb/, the
 * pages); JSON-RPC answers 503. Opening is retried every `retryMs`; an open database whose
 * schema changed (`index` migrated it) is closed and opened again.
 */
export class IndexDbHandle {
  private db: Db | null = null;
  private triedAt = Number.NEGATIVE_INFINITY;
  private checkedAt = 0;
  private readonly file: string;
  private readonly retryMs: number;
  private readonly fixed: boolean;
  lastError: string | null = "not opened yet";

  /** `db`: use this database as is (tests); null runs without one. */
  constructor(file: string, retryMs = 10_000, db?: Db | null) {
    this.file = file;
    this.retryMs = retryMs;
    this.fixed = db !== undefined;
    if (db !== undefined) {
      this.db = db;
      this.lastError = db === null ? "no database" : null;
    }
  }

  get(): Db | null {
    if (this.fixed) return this.db;
    const now = Date.now();
    if (this.db !== null) {
      if (now - this.checkedAt < this.retryMs) return this.db;
      this.checkedAt = now;
      try {
        const v = userVersion(this.db);
        if (v === SCHEMA_VERSION) return this.db;
        this.lastError = `database schema ${v} does not match ${SCHEMA_VERSION}`;
      } catch (e) {
        this.lastError = (e as Error).message;
      }
      this.close();
    }
    if (now - this.triedAt < this.retryMs) return null;
    this.triedAt = now;
    if (!existsSync(this.file)) {
      this.lastError = `${this.file} does not exist (run \`monapablock index\`)`;
      return null;
    }
    try {
      this.db = openDb(this.file, { readonly: true });
      this.checkedAt = now;
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message;
    }
    return this.db;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // already closed
    }
    this.db = null;
  }
}
