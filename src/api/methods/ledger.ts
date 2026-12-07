import { BTC, XCP } from "../../shared/constants.ts";
import type { Json } from "../../shared/json.ts";
import { cbFixed8, cbNormalize } from "../../shared/pydecimal.ts";
import { trackedLongname } from "../../shared/tracked.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { asInt, asOptString, asStringList, pathSafe } from "./params.ts";

/** counterblock modules/assets.py, burns.py, dispenses.py, rebuilt on API v2. */

type Row = Record<string, Json>;

function big(v: Json | undefined): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(v);
  return BigInt(String(v ?? 0));
}

/** JSON number output: keep small integers as number, large ones as bigint. */
function intOut(v: bigint): number | bigint {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(v)
    : v;
}

async function all(
  ctx: ApiContext,
  path: string,
  query: Record<string, string | number | boolean> = {},
) {
  return (await ctx.core.getAll<Row>(path, query)) ?? [];
}

function limitArg(p: Record<string, Json>): number {
  let limit = asInt(p.limit, "limit", 500);
  if (limit > 500) limit = 500;
  else if (limit < 0) throw new RpcError("limit must be positive");
  return limit;
}

async function getNormalizedBalances(ctx: ApiContext, addresses: string[]) {
  const wanted = new Set(addresses);
  const rows = await all(ctx, "/v2/addresses/balances", {
    addresses: addresses.map((a) => pathSafe(a, "address")).join(","),
    verbose: true,
  });
  const data: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const info = (row.asset_info ?? {}) as Row;
    const divisible = info.divisible === undefined ? true : info.divisible === true;
    for (const h of (row.addresses ?? []) as Row[]) {
      const address = String(h.address ?? "");
      if (!wanted.has(address) || h.utxo) continue;
      const quantity = big(h.quantity);
      const owner = info.owner === address;
      if (quantity === 0n && !owner) continue;
      seen.add(address + String(row.asset));
      data.push({
        address,
        asset: row.asset,
        quantity: intOut(quantity),
        normalized_quantity: cbNormalize(quantity, divisible),
        owner,
        asset_longname: longnameOf(ctx, String(row.asset), row.asset_longname),
      });
    }
  }
  // owned assets without any balance (counterblock: "include any owned assets ... even if zero")
  for (const address of addresses) {
    const owned = await all(ctx, `/v2/addresses/${pathSafe(address, "address")}/assets/owned`);
    for (const a of owned) {
      const asset = String(a.asset);
      if (seen.has(address + asset)) continue;
      data.push({ address, asset, quantity: 0, normalized_quantity: 0, owner: true });
    }
  }
  return data;
}

async function getEscrowedBalances(ctx: ApiContext, addresses: string[]) {
  const wanted = new Set(addresses);
  const out: Record<string, Record<string, bigint>> = {};
  const add = (address: string, asset: string, q: Json | undefined) => {
    out[address] ??= {};
    const byAsset = out[address];
    byAsset[asset] = (byAsset[asset] ?? 0n) + big(q);
  };
  for (const address of addresses) {
    const orders = await all(ctx, `/v2/addresses/${pathSafe(address, "address")}/orders`, {
      status: "open",
    });
    for (const o of orders) {
      if (o.give_asset !== BTC) add(address, String(o.give_asset), o.give_remaining);
    }
  }
  const matches = await all(ctx, "/v2/order_matches", { status: "pending" });
  for (const m of matches) {
    if (wanted.has(String(m.tx0_address)) && m.forward_asset !== BTC) {
      add(String(m.tx0_address), String(m.forward_asset), m.forward_quantity);
    }
  }
  for (const m of matches) {
    if (wanted.has(String(m.tx1_address)) && m.backward_asset !== BTC) {
      add(String(m.tx1_address), String(m.backward_asset), m.backward_quantity);
    }
  }
  const bets = await all(ctx, "/v2/bets", { status: "open" });
  for (const b of bets) {
    if (wanted.has(String(b.source))) add(String(b.source), XCP, b.wager_remaining);
  }
  // Pending bet matches are not listed by API v2 (bets cannot be created on mainnet).
  const result: Record<string, Record<string, number | bigint>> = {};
  for (const [a, assets] of Object.entries(out)) {
    result[a] = Object.fromEntries(Object.entries(assets).map(([k, v]) => [k, intOut(v)]));
  }
  return result;
}

/** counterblock's tracked longname when monapablock.db has the asset, else API v2's. */
function longnameOf(ctx: ApiContext, asset: string, v2: Json | undefined): Json {
  const local = ctx.db === null ? undefined : trackedLongname(ctx.db, asset);
  return local === undefined ? (v2 ?? null) : local;
}

function burnRow(b: Row) {
  return {
    tx_index: b.tx_index,
    tx_hash: b.tx_hash,
    block_index: b.block_index,
    source: b.source,
    burned: cbFixed8(big(b.burned)),
    earned: cbFixed8(big(b.earned)),
    status: b.status,
    timestamp: b.block_time ?? null,
  };
}

async function getBurns(ctx: ApiContext, p: Record<string, Json>) {
  const limit = limitArg(p);
  const offset = asInt(p.offset, "offset", 0);
  const address = asOptString(p.address, "address");
  const block = p.block === undefined || p.block === null ? null : asInt(p.block, "block", 0);
  if (address !== null && block !== null)
    throw new RpcError("Canot set address and block at same time.");
  if (address === null && block === null) throw new RpcError("address or block must be set.");
  let rows: Row[];
  if (address !== null) {
    rows = await all(ctx, `/v2/addresses/${pathSafe(address, "address")}/burns`, { verbose: true });
  } else {
    const every = await ctx.cache.get("burns:all", () => all(ctx, "/v2/burns", { verbose: true }));
    rows = every.filter((b) => Number(b.block_index) === block);
  }
  rows.sort(
    (a, b) =>
      // v9: ORDER BY block_index DESC, equal blocks in insertion order
      Number(b.block_index) - Number(a.block_index) || Number(a.tx_index) - Number(b.tx_index),
  );
  const data = rows.slice(offset, offset + limit).map(burnRow);
  return { data, total: data.length };
}

function dispenseRow(ctx: ApiContext, d: Row) {
  const dispenser = (d.dispenser ?? {}) as Row;
  const info = (d.asset_info ?? {}) as Row;
  const satoshirate = big(dispenser.satoshirate);
  const giveQuantity = big(dispenser.give_quantity);
  const btcAmount = big(d.btc_amount);
  const mustGive = satoshirate > 0n ? btcAmount / satoshirate : 0n;
  return {
    tx_index: d.tx_index,
    tx_hash: d.tx_hash,
    block_index: d.block_index,
    // v9 `dispenses.source` is the buyer and `destination` the dispenser address (v11 swaps them)
    source: d.destination,
    destination: d.source,
    asset: d.asset,
    must_give: intOut(mustGive),
    // v9 stored the dispenser's remaining lots before the dispense; API v2 has only the current state
    remaining: null,
    actually_given: d.dispense_quantity,
    satoshirate: intOut(satoshirate),
    timestamp: d.block_time ?? null,
    btc_quantity: cbFixed8(mustGive * satoshirate),
    quantity: cbFixed8(giveQuantity, info.divisible === undefined ? true : info.divisible === true),
    asset_longname: longnameOf(ctx, String(d.asset), info.asset_longname),
    dispenser: d.dispenser_tx_hash,
    give_quantity: intOut(giveQuantity),
  };
}

async function getDispenses(ctx: ApiContext, p: Record<string, Json>) {
  const limit = limitArg(p);
  const offset = asInt(p.offset, "offset", 0);
  const address = asOptString(p.address, "address");
  const asset = asOptString(p.asset, "asset");
  const transaction = p.transaction;
  let path: string;
  if (address !== null) {
    path = `/v2/addresses/${pathSafe(address, "address")}/dispenses/receives`;
  } else if (asset !== null) {
    path = `/v2/assets/${pathSafe(asset, "asset")}/dispenses`;
  } else if (transaction !== undefined && transaction !== null) {
    const t = String(transaction);
    let hash = t;
    if (/^\d+$/.test(t)) {
      const tx = await ctx.core.get<Row>(`/v2/transactions/${t}`);
      if (!tx) return { data: [], total: 0 };
      hash = String(tx.tx_hash);
    }
    path = `/v2/transactions/${pathSafe(hash, "transaction")}/dispenses`;
  } else {
    throw new RpcError("address, asset or block must be set.");
  }
  const rows = await all(ctx, path, { verbose: true });
  rows.sort(
    (a, b) =>
      // v9: ORDER BY block_index DESC, equal blocks in insertion order
      Number(b.block_index) - Number(a.block_index) ||
      Number(a.tx_index) - Number(b.tx_index) ||
      Number(a.dispense_index ?? 0) - Number(b.dispense_index ?? 0),
  );
  const data = rows.slice(offset, offset + limit).map((d) => dispenseRow(ctx, d));
  return { data, total: data.length };
}

export const ledgerMethods: Record<string, MethodDef> = {
  get_normalized_balances: {
    params: ["addresses"],
    required: ["addresses"],
    fn: (p, ctx) => {
      const addresses = asStringList(
        p.addresses,
        "addresses must be a list of addresses, even if it just contains one address",
      );
      if (addresses.length === 0) throw new RpcError("Invalid address list supplied");
      return ctx.cache.get(`nb:${addresses.join(",")}`, () =>
        getNormalizedBalances(ctx, addresses),
      );
    },
  },
  get_escrowed_balances: {
    params: ["addresses"],
    required: ["addresses"],
    fn: (p, ctx) => {
      const addresses = asStringList(p.addresses, "addresses must be a list of addresses");
      return ctx.cache.get(`eb:${addresses.join(",")}`, () => getEscrowedBalances(ctx, addresses));
    },
  },
  get_burns: {
    params: ["address", "block", "offset", "limit"],
    fn: (p, ctx) => getBurns(ctx, p),
  },
  get_dispenses: {
    params: ["asset", "address", "transaction", "offset", "limit"],
    fn: (p, ctx) => getDispenses(ctx, p),
  },
};
