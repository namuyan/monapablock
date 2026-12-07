import type { Db } from "../indexer/db.ts";
import { BTC, XCP } from "./constants.ts";
import { type Json, parseJson } from "./json.ts";
import { cbNormalize } from "./pydecimal.ts";

/**
 * counterblock tracked_assets, rebuilt from asset_history.
 *
 * counterblock (modules/assets.py parse_issuance) keeps one document per asset and pushes
 * the previous version to `_history` on every valid issuance. replayTracked runs the same
 * branches over the stored ASSET_ISSUANCE / ASSET_TRANSFER / RESET_ISSUANCE params, oldest
 * first, and returns every version (the last one is the current document).
 */

export type ChangeType =
  | "created"
  | "locked"
  | "transferred"
  | "changed_description"
  | "issued_more";

export interface TrackedVersion {
  _change_type: ChangeType;
  _at_block: number;
  /** epoch milliseconds (counterblock's datetime as its JSON-RPC encodes it) */
  _at_block_time: number;
  asset: string;
  asset_longname: string | null;
  assetgroup: string | null;
  owner: string | null;
  description: Json;
  divisible: boolean;
  listed: Json;
  reassignable: Json;
  vendable: Json;
  fungible: Json;
  locked: boolean;
  total_issued: bigint;
  /** float for divisible assets (summed in double precision), integer otherwise */
  total_issued_normalized: number | bigint;
}

export interface IssuanceRow {
  event_index: number;
  block_index: number;
  block_time: number;
  params: Record<string, Json>;
}

const ISSUANCE_SQL = `SELECT event_index, block_index, block_time, params FROM asset_history
  WHERE asset = ? AND event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
  ORDER BY event_index`;

function truthy(v: Json | undefined): boolean {
  return v !== undefined && v !== null && v !== false && v !== 0 && v !== 0n && v !== "";
}

/** Monaparty's flag; an issuance without it (upstream Counterparty) is fungible. */
export function isFungible(p: Record<string, Json>): boolean {
  return p.fungible === undefined || truthy(p.fungible);
}

function str(v: Json | undefined): string | null {
  return v === undefined || v === null ? null : String(v);
}

function big(v: Json | undefined): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  return BigInt(String(v ?? 0));
}

function add(a: number | bigint, b: number | bigint): number | bigint {
  if (typeof a === "bigint" && typeof b === "bigint") return a + b;
  return Number(a) + Number(b);
}

export function replayTracked(asset: string, rows: IssuanceRow[]): TrackedVersion[] {
  const versions: TrackedVersion[] = [];
  for (const row of rows) {
    const m = row.params;
    const cur = versions.at(-1);
    const at = { _at_block: row.block_index, _at_block_time: row.block_time * 1000 };
    const quantity = big(m.quantity);
    if (cur !== undefined && truthy(m.locked) && isFungible(m)) {
      versions.push({ ...cur, ...at, _change_type: "locked", locked: true });
    } else if (cur !== undefined && truthy(m.transfer)) {
      versions.push({ ...cur, ...at, _change_type: "transferred", owner: str(m.issuer) });
    } else if (cur !== undefined && quantity === 0n) {
      versions.push({
        ...cur,
        ...at,
        _change_type: "changed_description",
        description: m.description ?? null,
      });
    } else if (cur === undefined) {
      // (counterblock asserts on a first issuance that locks or transfers; treat it as created)
      const fungible = isFungible(m);
      const divisible = truthy(m.divisible);
      versions.push({
        _change_type: "created",
        ...at,
        asset,
        asset_longname: fungible ? str(m.asset_longname) : null,
        assetgroup: fungible ? null : str(m.asset_longname),
        owner: str(m.issuer),
        description: m.description ?? null,
        divisible,
        listed: m.listed ?? null,
        reassignable: m.reassignable ?? null,
        vendable: m.vendable ?? null,
        fungible: m.fungible ?? null,
        locked: !fungible,
        total_issued: quantity,
        total_issued_normalized: cbNormalize(quantity, divisible),
      });
    } else {
      versions.push({
        ...cur,
        ...at,
        _change_type: "issued_more",
        total_issued: cur.total_issued + quantity,
        total_issued_normalized: add(
          cur.total_issued_normalized,
          cbNormalize(quantity, truthy(m.divisible)),
        ),
      });
    }
  }
  return versions;
}

export function loadIssuances(db: Db, asset: string): IssuanceRow[] {
  const rows = db.prepare(ISSUANCE_SQL).all(asset) as {
    event_index: number;
    block_index: number;
    block_time: number;
    params: string;
  }[];
  return rows.map((r) => ({ ...r, params: parseJson(r.params) as Record<string, Json> }));
}

/** All versions of `asset` (empty if counterblock would not track it). */
export function trackedVersions(db: Db, asset: string): TrackedVersion[] {
  return replayTracked(asset, loadIssuances(db, asset));
}

/** counterblock's seeded MONA / XMP documents (process_rollback on a full reparse). */
export function nativeTracked(asset: string): Record<string, Json> | null {
  if (asset !== BTC && asset !== XCP) return null;
  return {
    asset,
    asset_longname: null,
    assetgroup: null,
    owner: null,
    divisible: true,
    listed: asset === XCP,
    reassignable: true,
    vendable: asset === XCP,
    fungible: true,
    locked: false,
    total_issued: null,
    _at_block: 0,
    _history: [],
  };
}

/** A version as counterblock's JSON-RPC returns it (bigint kept only when unsafe). */
export function versionJson(v: TrackedVersion): Record<string, Json> {
  return {
    ...v,
    total_issued: safeInt(v.total_issued),
    total_issued_normalized: safeNum(v.total_issued_normalized),
  };
}

function safeInt(v: bigint): number | bigint {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(v)
    : v;
}

function safeNum(v: number | bigint): number | bigint {
  return typeof v === "bigint" ? safeInt(v) : v;
}

/**
 * counterblock's tracked asset_longname (null for MONA, XMP and non-fungible assets);
 * undefined when the asset is not tracked.
 */
export function trackedLongname(db: Db, asset: string): string | null | undefined {
  const r = db.prepare("SELECT asset_longname FROM assets WHERE asset = ?").get(asset) as
    | { asset_longname: string | null }
    | undefined;
  return r === undefined ? undefined : r.asset_longname;
}
