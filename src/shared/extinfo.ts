import type { Db } from "../indexer/db.ts";
import { type Json, parseJson, stringifyJson } from "./json.ts";

/**
 * counterblock's asset_extended_info (modules/assets.py): an asset whose description is a
 * .json URL gets a document { asset, info_url, info_status, fetch_info_retry, info_data,
 * errors }; info_status is needfetch, then valid, invalid or error (after 3 tries).
 */

export const MAX_RETRY = 3;

export interface ExtInfoDoc {
  asset: string;
  info_url: string;
  info_status: "needfetch" | "valid" | "invalid" | "error";
  fetch_info_retry: number;
  info_data: Record<string, Json>;
  errors: Json[];
}

/** The asset's last description row (see migration 0006). */
export interface DescriptionRow {
  asset: string;
  event_index: number;
  description: string | null;
}

// util.is_valid_url(url, suffix='.json', allow_no_protocol=True)
const URL_RE =
  /^(https?:\/\/)?(?:(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z]{2,6}\.?|localhost|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?::\d+)?(?:\/?|[/?]\S+)\.json$/i;

/** util.is_valid_url with suffix '.json' and allow_no_protocol (ipfs:// is always accepted). */
export function isJsonUrl(url: string | null): boolean {
  if (url === null) return false;
  if (url.startsWith("ipfs://")) return true;
  if (/^https?:\/\/localhost/i.test(url) || /^https?:\/\/127/i.test(url)) return false;
  return URL_RE.test(url);
}

/** util.normalize_content_url */
export function normalizeContentUrl(url: string): string {
  return url.startsWith("http://") || url.startsWith("https://") || url.startsWith("ipfs://")
    ? url
    : `http://${url}`;
}

const LAST_DESCRIPTION = `SELECT asset, event_index, description FROM asset_descriptions
  WHERE asset = ? ORDER BY event_index DESC LIMIT 1`;

interface StateRow {
  event_index: number;
  info_url: string;
  info_status: ExtInfoDoc["info_status"];
  fetch_info_retry: number;
  info_data: string;
  errors: string;
}

/** The document counterblock would hold for `asset` now, or null (get_asset_extended_info: False). */
export function extInfoDoc(db: Db, asset: string): ExtInfoDoc | null {
  const d = db.prepare(LAST_DESCRIPTION).get(asset) as DescriptionRow | undefined;
  if (d === undefined || !isJsonUrl(d.description)) return null;
  const st = db
    .prepare(
      "SELECT event_index, info_url, info_status, fetch_info_retry, info_data, errors FROM extinfo_state WHERE asset = ?",
    )
    .get(asset) as StateRow | undefined;
  if (st === undefined || st.event_index !== d.event_index) {
    return {
      asset,
      info_url: d.description as string,
      info_status: "needfetch",
      fetch_info_retry: 0,
      info_data: {},
      errors: [],
    };
  }
  return {
    asset,
    info_url: st.info_url,
    info_status: st.info_status,
    fetch_info_retry: st.fetch_info_retry,
    info_data: parseJson(st.info_data) as Record<string, Json>,
    errors: parseJson(st.errors) as Json[],
  };
}

/** Assets that have a document (their last description is a .json URL). */
export function extInfoAssets(db: Db): DescriptionRow[] {
  const rows = db
    .prepare(
      `SELECT d.asset, d.event_index, d.description FROM asset_descriptions d
       WHERE d.event_index = (SELECT MAX(event_index) FROM asset_descriptions WHERE asset = d.asset)
         AND (d.description LIKE '%.json' OR d.description LIKE 'ipfs://%')`,
    )
    .all() as DescriptionRow[];
  return rows.filter((r) => isJsonUrl(r.description));
}

export function saveExtInfo(db: Db, eventIndex: number, doc: ExtInfoDoc, now = Date.now()): void {
  db.prepare(
    `INSERT INTO extinfo_state (asset, event_index, info_url, info_status, fetch_info_retry, info_data, errors, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (asset) DO UPDATE SET event_index = excluded.event_index, info_url = excluded.info_url,
       info_status = excluded.info_status, fetch_info_retry = excluded.fetch_info_retry,
       info_data = excluded.info_data, errors = excluded.errors, updated_at = excluded.updated_at`,
  ).run(
    doc.asset,
    eventIndex,
    doc.info_url,
    doc.info_status,
    doc.fetch_info_retry,
    stringifyJson(doc.info_data),
    stringifyJson(doc.errors),
    Math.floor(now / 1000),
  );
}

// ---------------------------------------------------------------- processing

/** Python repr() of a JSON value, as jsonschema puts it in its messages. */
export function pyRepr(v: Json | undefined): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === "string") {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    const body = v
      .replace(/\\/g, "\\\\")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t")
      .replace(new RegExp(q, "g"), `\\${q}`);
    return q + body + q;
  }
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(", ")}]`;
  return `{${Object.entries(v)
    .map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`)
    .join(", ")}}`;
}

/**
 * util.is_valid_json(data, ASSET_SCHEMA): counterblock checks the draft-03 schema with
 * Draft4Validator, so `required` is ignored; only the types and maxLength apply (the uri
 * format needs a package counterblock did not install).
 */
export function assetSchemaErrors(data: Json): string[] {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return [`${pyRepr(data)} is not of type 'object'`];
  }
  const errors: string[] = [];
  const props: [string, number | null][] = [
    ["asset", null],
    ["description", 2048],
    ["image", 100],
    ["pgpsig", 100],
    ["website", 100],
  ];
  for (const [name, maxLength] of props) {
    if (!(name in data)) continue;
    const v = (data as Record<string, Json>)[name];
    if (typeof v !== "string") {
      errors.push(`${pyRepr(v)} is not of type 'string'`);
      continue;
    }
    if (maxLength !== null && [...v].length > maxLength) errors.push(`${pyRepr(v)} is too long`);
  }
  return errors;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** util.sanitize_eliteness: the text content of the HTML, then cgi.escape (&, <, >). */
export function sanitizeEliteness(text: string): string {
  const plain = text
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, (m) => m.replace(/<[^>]*>/g, ""))
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e.startsWith("#x") || e.startsWith("#X"))
        return String.fromCodePoint(Number.parseInt(e.slice(2), 16));
      if (e.startsWith("#")) return String.fromCodePoint(Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  return plain.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * process_asset_info: validate fetched data. Returns the next document. counterblock's
 * fetch_image always failed on Python 3 (valid_image None, or False for a bad URL); the
 * image is not downloaded here.
 */
export function processAssetInfo(doc: ExtInfoDoc, data: Json): ExtInfoDoc {
  const errors: Json[] = assetSchemaErrors(data);
  const obj =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, Json>)
      : null;
  if (obj === null || !("asset" in obj)) errors.push("Invalid data format");
  else if (obj.asset !== doc.asset) errors.push("asset field does not match asset name");
  if (errors.length > 0 || obj === null) return incRetry(doc, "invalid", errors);
  const info: Record<string, Json> = { ...obj };
  if ("image" in info) {
    const url = typeof info.image === "string" ? info.image : "";
    info.valid_image = /^(https?|ipfs):\/\//.test(url) ? null : false;
  }
  for (const k of ["asset", "description", "website", "pgpsig"]) {
    if (k === "asset" || k in info) {
      const v = info[k];
      if (typeof v === "string") info[k] = sanitizeEliteness(v);
    }
  }
  return { ...doc, info_status: "valid", info_data: info };
}

/** inc_fetch_retry: the status changes only on the last try. */
export function incRetry(doc: ExtInfoDoc, status: "invalid" | "error", errors: Json[]): ExtInfoDoc {
  const retry = doc.fetch_info_retry + 1;
  return {
    ...doc,
    fetch_info_retry: retry,
    errors,
    info_status: retry === MAX_RETRY ? status : doc.info_status,
  };
}
