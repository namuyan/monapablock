import { BTC, XCP } from "../../shared/constants.ts";
import type { Json } from "../../shared/json.ts";
import { btcSupply } from "../../shared/market.ts";
import { cbNormalize } from "../../shared/pydecimal.ts";
import {
  nativeTracked,
  type TrackedVersion,
  trackedVersions,
  versionJson,
} from "../../shared/tracked.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { db, timeRange } from "./dex.ts";
import { xcpSupply } from "./markets.ts";
import { asString, asStringList, truthy } from "./params.ts";

/**
 * counterblock modules/assets.py (tracked assets, balance history) and
 * modules/transaction_stats.py, served from monapablock.db.
 */

function intOut(v: bigint): number | bigint {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(v)
    : v;
}

function tipHeight(ctx: ApiContext): number {
  const r = db(ctx).prepare("SELECT MAX(block_index) AS h FROM blocks").get() as {
    h: number | null;
  };
  if (r.h === null) throw new RpcError("monapablock database is empty (run `index` first)");
  return r.h;
}

/** Is `asset` a counterblock tracked asset (MONA, XMP or a validly issued one)? */
function assetRow(ctx: ApiContext, asset: string): { divisible: number } | undefined {
  return db(ctx).prepare("SELECT divisible FROM assets WHERE asset = ?").get(asset) as
    | { divisible: number }
    | undefined;
}

// ---------------------------------------------------------------- balance history

function getBalanceHistory(ctx: ApiContext, p: Record<string, Json>) {
  if (!Array.isArray(p.addresses)) {
    throw new RpcError(
      "addresses must be a list of addresses, even if it just contains one address",
    );
  }
  const addresses = asStringList(p.addresses, "addresses must be a list of addresses");
  const asset = asString(p.asset, "asset");
  const info = assetRow(ctx, asset);
  if (info === undefined) throw new RpcError("Asset does not exist.");
  const normalize = p.normalize === undefined ? true : truthy(p.normalize);
  const divisible = info.divisible === 1;
  const { start, end } = timeRange(p, 30);
  const stmt = db(ctx)
    .prepare(
      `SELECT block_time, new_balance, new_balance_normalized FROM balance_changes
       WHERE address = ? AND asset = ? AND block_time >= ? AND block_time <= ?
       ORDER BY block_time, block_index`,
    )
    .safeIntegers(true);
  return addresses.map((address) => {
    const rows = stmt.all(address, asset, start, end ?? Number.MAX_SAFE_INTEGER) as {
      block_time: bigint;
      new_balance: bigint;
      new_balance_normalized: number | null;
    }[];
    return {
      name: address,
      data: rows.map((r) => [
        Number(r.block_time) * 1000,
        !normalize
          ? intOut(r.new_balance)
          : divisible
            ? (r.new_balance_normalized ?? Number(cbNormalize(r.new_balance, true)))
            : intOut(r.new_balance),
      ]),
    };
  });
}

// ---------------------------------------------------------------- transaction stats

function getTransactionStats(ctx: ApiContext, p: Record<string, Json>) {
  const { start, end } = timeRange(p, 360);
  const rows = db(ctx)
    .prepare(
      `SELECT (block_time / 86400) * 86400 AS day, category, SUM(count) AS count FROM tx_stats
       WHERE block_time >= ? AND block_time <= ?
       GROUP BY day, category ORDER BY day, category`,
    )
    .all(start, end ?? Number.MAX_SAFE_INTEGER) as {
    day: number;
    category: string;
    count: number;
  }[];
  const times: number[] = [];
  const categories = new Map<string, Map<number, number>>();
  for (const r of rows) {
    const t = r.day * 1000;
    if (times.at(-1) !== t) times.push(t);
    let c = categories.get(r.category);
    if (c === undefined) {
      c = new Map();
      categories.set(r.category, c);
    }
    c.set(t, r.count);
  }
  // counterblock's category order follows Mongo's $group output (unspecified); sort by name
  return [...categories.keys()].sort().map((name) => {
    const c = categories.get(name) as Map<number, number>;
    return { name, data: times.map((t) => [t, c.get(t) ?? 0]) };
  });
}

// ---------------------------------------------------------------- tracked assets

/** find_one({'$or': [{'asset': name}, {'asset_longname': name}]}) in insertion order. */
function findTracked(ctx: ApiContext, name: string): TrackedVersion | null {
  const rows = db(ctx)
    .prepare(
      "SELECT asset FROM assets WHERE (asset = ? OR asset_longname = ?) AND block_index > 0 ORDER BY rowid",
    )
    .all(name, name) as { asset: string }[];
  for (const r of rows) {
    const v = trackedVersions(db(ctx), r.asset).at(-1);
    if (v !== undefined && (v.asset === name || v.asset_longname === name)) return v;
  }
  return null;
}

async function getAssetsInfo(ctx: ApiContext, p: Record<string, Json>) {
  if (!Array.isArray(p.assetsList)) {
    throw new RpcError("assets must be a list of asset names, even if it just contains one entry");
  }
  const out: Record<string, Json>[] = [];
  for (const asset of p.assetsList) {
    if (asset === BTC || asset === XCP) {
      const supply = asset === BTC ? btcSupply(tipHeight(ctx)) : await xcpSupply(ctx);
      out.push({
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
        supply: supply === null ? null : intOut(supply),
        description: "",
        issuer: null,
      });
      continue;
    }
    if (typeof asset !== "string") continue;
    const t = findTracked(ctx, asset);
    if (t === null) continue; // asset not found, most likely
    out.push({
      asset: t.asset,
      asset_longname: t.asset_longname,
      assetgroup: t.assetgroup,
      owner: t.owner,
      divisible: t.divisible,
      listed: t.listed,
      reassignable: t.reassignable,
      vendable: t.vendable,
      fungible: t.fungible,
      locked: t.locked,
      supply: intOut(t.total_issued),
      description: t.description,
      issuer: t.owner,
    });
  }
  return out;
}

function getAssetsNamesAndLongnames(ctx: ApiContext) {
  const rows = db(ctx)
    .prepare(
      `SELECT a.asset, a.asset_longname,
         (SELECT json_extract(h.params, '$.fungible') FROM asset_history h
          WHERE h.asset = a.asset AND h.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
          ORDER BY h.event_index LIMIT 1) AS fungible
       FROM assets a
       ORDER BY CASE a.asset WHEN '${XCP}' THEN 0 WHEN '${BTC}' THEN 1 ELSE 2 END, a.rowid`,
    )
    .all() as { asset: string; asset_longname: string | null; fungible: number | null }[];
  return rows.map((r) => ({
    asset: r.asset,
    asset_longname: r.fungible === 0 ? null : r.asset_longname,
  }));
}

function getOwnedAssets(ctx: ApiContext, p: Record<string, Json>) {
  const addresses = asStringList(p.addresses, "addresses must be a list of addresses");
  if (addresses.length === 0) return [];
  const marks = addresses.map(() => "?").join(",");
  const assets = db(ctx)
    .prepare(
      `SELECT o.asset FROM asset_owners o
       WHERE o.owner IN (${marks})
         AND o.event_index = (SELECT MAX(event_index) FROM asset_owners WHERE asset = o.asset)`,
    )
    .all(...addresses) as { asset: string }[];
  const names = [...new Set(assets.map((a) => a.asset))].sort();
  const out: Record<string, Json>[] = [];
  for (const asset of names) {
    const versions = trackedVersions(db(ctx), asset);
    const cur = versions.at(-1);
    if (cur === undefined) continue;
    out.push({ ...versionJson(cur), _history: versions.slice(0, -1).map(versionJson) });
  }
  return out;
}

function getAssetHistory(ctx: ApiContext, p: Record<string, Json>) {
  const asset = typeof p.asset === "string" ? p.asset : "";
  if (nativeTracked(asset) !== null) throw new RpcError("'_change_type'", "KeyError");
  const raw = trackedVersions(db(ctx), asset);
  if (raw.length === 0) throw new RpcError("Unrecognized asset");
  const history: Record<string, Json>[] = [];
  let prev: TrackedVersion | null = null;
  for (const r of raw) {
    const at = { at_block: r._at_block, at_block_time: r._at_block_time };
    if (prev === null) {
      history.push({
        type: "created",
        owner: r.owner,
        description: r.description,
        divisible: r.divisible,
        listed: r.listed,
        reassignable: r.reassignable,
        vendable: r.vendable,
        fungible: r.fungible,
        locked: r.locked,
        total_issued: intOut(r.total_issued),
        total_issued_normalized: norm(r.total_issued_normalized),
        ...at,
      });
    } else if (r._change_type === "locked") {
      history.push({ type: "locked", ...at });
    } else if (r._change_type === "transferred") {
      history.push({ type: "transferred", ...at, prev_owner: prev.owner, new_owner: r.owner });
    } else if (r._change_type === "changed_description") {
      history.push({
        type: "changed_description",
        ...at,
        prev_description: prev.description,
        new_description: r.description,
      });
    } else {
      if (r.total_issued - prev.total_issued <= 0n) throw new RpcError("", "AssertionError");
      history.push({
        type: "issued_more",
        ...at,
        additional: intOut(r.total_issued - prev.total_issued),
        additional_normalized: norm(sub(r.total_issued_normalized, prev.total_issued_normalized)),
        total_issued: intOut(r.total_issued),
        total_issued_normalized: norm(r.total_issued_normalized),
      });
    }
    prev = r;
  }
  if (truthy(p.reverse)) history.reverse();
  return history;
}

function sub(a: number | bigint, b: number | bigint): number | bigint {
  if (typeof a === "bigint" && typeof b === "bigint") return a - b;
  return Number(a) - Number(b);
}

function norm(v: number | bigint): number | bigint {
  return typeof v === "bigint" ? intOut(v) : v;
}

export const assetMethods: Record<string, MethodDef> = {
  get_balance_history: {
    params: ["asset", "addresses", "normalize", "start_ts", "end_ts"],
    required: ["asset", "addresses"],
    fn: (p, ctx) => getBalanceHistory(ctx, p),
  },
  get_transaction_stats: {
    params: ["start_ts", "end_ts"],
    fn: (p, ctx) => getTransactionStats(ctx, p),
  },
  get_assets_info: {
    params: ["assetsList"],
    required: ["assetsList"],
    fn: (p, ctx) => getAssetsInfo(ctx, p),
  },
  get_assets_names_and_longnames: {
    params: [],
    fn: (_p, ctx) => ctx.cache.get("assets-names", async () => getAssetsNamesAndLongnames(ctx)),
  },
  get_asset_history: {
    params: ["asset", "reverse"],
    required: ["asset"],
    fn: (p, ctx) => getAssetHistory(ctx, p),
  },
  get_owned_assets: {
    params: ["addresses"],
    required: ["addresses"],
    fn: (p, ctx) => getOwnedAssets(ctx, p),
  },
};
