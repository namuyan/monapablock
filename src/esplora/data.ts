import type {
  AddrHistoryEntry,
  AddrMempoolBalance,
  AddrReader,
  AddrUtxo,
} from "../addrindex/db.ts";
import type { ApiContext } from "../api/context.ts";
import { RpcError } from "../api/jsonrpc.ts";
import { getStoredBlock } from "../indexer/db.ts";
import { addressToScript } from "../shared/address.ts";
import type { Json } from "../shared/json.ts";

/** Address data from the address index and decoded transactions from Monacoin Core (or core). */

export type RawTx = Record<string, Json>;

export class InvalidAddressError extends RpcError {
  constructor(address: string) {
    super(`Invalid address: ${address}`);
  }
}

function requireAddr(ctx: ApiContext): AddrReader {
  const reader = ctx.addr.get();
  if (!reader) throw new RpcError(`address index is not available: ${ctx.addr.lastError}`);
  return reader;
}

function scriptOf(ctx: ApiContext, address: string): Buffer {
  const script = addressToScript(address, ctx.config.network);
  if (!script) throw new InvalidAddressError(address);
  return script;
}

export interface AddressUtxo extends AddrUtxo {
  confirmations: number;
}

/**
 * UTXOs of `address`, oldest first: confirmed ones, or with `mempool` (Esplora) also those
 * of mempool transactions (confirmations 0) and without those a mempool transaction spends.
 */
export function addressUtxos(ctx: ApiContext, address: string, mempool = false): AddressUtxo[] {
  const reader = requireAddr(ctx);
  const script = scriptOf(ctx, address);
  const tip = reader.tip()?.height ?? 0;
  return reader
    .utxos(script, mempool)
    .map((u) => ({ ...u, confirmations: u.height === null ? 0 : tip - u.height + 1 }));
}

/** Newest confirmed transactions of `address` (at most MB_ADDR_HISTORY), newest first. */
export function addressHistory(ctx: ApiContext, address: string): AddrHistoryEntry[] {
  return requireAddr(ctx).history(scriptOf(ctx, address), ctx.config.addrHistory);
}

/**
 * txids of the mirrored mempool transactions paying to or spending from `address`, newest
 * first (none with MB_ADDR_MEMPOOL=false).
 */
export function addressMempoolTxids(ctx: ApiContext, address: string): string[] {
  if (!ctx.config.addrMempool) return [];
  return requireAddr(ctx).mempoolTxids(scriptOf(ctx, address));
}

/** What mempool transactions paid to and spent from `address` (zero with MB_ADDR_MEMPOOL=false). */
export function addressMempoolBalance(ctx: ApiContext, address: string): AddrMempoolBalance {
  if (!ctx.config.addrMempool) return { received: 0n, spent: 0n, any: false };
  return requireAddr(ctx).mempoolBalance(scriptOf(ctx, address));
}

/** A public key seen for `address` (P2PKH or P2WPKH), or null. */
export function addressPubkey(ctx: ApiContext, address: string): string | null {
  const reader = requireAddr(ctx);
  const script = addressToScript(address, ctx.config.network);
  return script ? reader.pubkey(script) : null;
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

/** Hash and time of a block: the address index, the local index, Monacoin Core, else unknown. */
export async function blockRef(ctx: ApiContext, height: number): Promise<BlockRef> {
  const fromAddr = ctx.addr.get()?.block(height);
  if (fromAddr) return fromAddr;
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
