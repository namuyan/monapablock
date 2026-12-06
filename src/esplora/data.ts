import type { ApiContext } from "../api/context.ts";
import { RpcError } from "../api/jsonrpc.ts";
import type { IndexdUtxo } from "../api/upstreams.ts";
import { getStoredBlock } from "../indexer/db.ts";
import type { Json } from "../shared/json.ts";

/** Address data from indexd and decoded transactions from Monacoin Core (directly or via core). */

export type RawTx = Record<string, Json>;

function requireIndexd(ctx: ApiContext) {
  if (!ctx.indexd) throw new RpcError("UTXO lookups are disabled (MB_INDEXD_URL is not set)");
  return ctx.indexd;
}

/** indexd /a/<a>/utxos, cached until the next block. */
export function addressUtxos(ctx: ApiContext, address: string): Promise<IndexdUtxo[]> {
  const indexd = requireIndexd(ctx);
  return ctx.cache.get(`indexd:utxos:${address}`, () => indexd.utxos(address));
}

/** indexd /a/<a>/txs?verbose=1 (oldest first, includes unconfirmed), cached until the next block. */
export function addressTxs(ctx: ApiContext, address: string): Promise<RawTx[]> {
  const indexd = requireIndexd(ctx);
  return ctx.cache.get(`indexd:txs:${address}`, () => indexd.txsVerbose(address));
}

/** Decoded transaction (getrawtransaction verbose). Confirmed ones are kept in txCache. */
export async function getTransaction(ctx: ApiContext, txid: string): Promise<RawTx | null> {
  const key = `tx:${txid}`;
  const hit = ctx.txCache.get(key) as RawTx | undefined;
  if (hit) return hit;
  let tx: RawTx | null;
  if (ctx.backend) {
    try {
      tx = await ctx.backend.call<RawTx>("getrawtransaction", [txid, true]);
    } catch (e) {
      if (
        /No such mempool or blockchain transaction|Invalid or non-wallet/i.test(
          (e as Error).message,
        )
      ) {
        return null;
      }
      throw e;
    }
  } else {
    tx = await ctx.core
      .get<RawTx>(`/v2/bitcoin/transactions/${encodeURIComponent(txid)}`)
      .catch((e: Error & { status?: number | null }) => {
        if (e.status === 400 || e.status === 404) return null;
        throw e;
      });
  }
  if (tx && Number(tx.confirmations ?? 0) > 0) ctx.txCache.set(key, tx);
  return tx;
}

export interface BlockRef {
  block_hash: string | null;
  block_time: number | null;
}

/** Hash and time of a block: the local index first, then Monacoin Core, else unknown. */
export async function blockRef(ctx: ApiContext, height: number): Promise<BlockRef> {
  if (ctx.db) {
    const b = getStoredBlock(ctx.db, height);
    if (b) return { block_hash: b.block_hash, block_time: b.block_time };
  }
  const key = `block:${height}`;
  const hit = ctx.txCache.get(key) as BlockRef | undefined;
  if (hit) return hit;
  if (!ctx.backend) return { block_hash: null, block_time: null };
  const hash = await ctx.backend.call<string>("getblockhash", [height]);
  const header = await ctx.backend.call<Record<string, Json>>("getblockheader", [hash, true]);
  const ref = { block_hash: hash, block_time: Number(header.time) };
  ctx.txCache.set(key, ref);
  return ref;
}

/** BTC amount (JSON number) to satoshis. */
export function toSatoshis(value: Json | undefined): number {
  return Math.round(Number(value ?? 0) * 1e8);
}
