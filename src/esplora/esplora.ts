import type { ApiContext } from "../api/context.ts";
import type { Json } from "../shared/json.ts";
import {
  addressHistory,
  addressMempoolTxids,
  addressUtxos,
  blockRef,
  getTransaction,
  type RawTx,
  toSatoshis,
} from "./data.ts";
import { esploraScriptType, scriptToAsm } from "./script.ts";

/**
 * Esplora-compatible address endpoints backed by the address index (`addrindex`) and
 * Monacoin Core, for counterparty-core's --electrs-url (lib/backend/electrs.py) and
 * API clients. Only what core and common wallets use is provided. /utxo and /txs follow
 * the mempool (MB_ADDR_MEMPOOL); confirmed transactions are at most the newest
 * MB_ADDR_HISTORY of an address.
 */

export const TXS_PAGE = 25;
/** Esplora's /txs: up to 50 mempool transactions before the first confirmed page. */
export const TXS_MEMPOOL = 50;

export interface EsploraStatus {
  confirmed: boolean;
  block_height?: number;
  block_hash?: string;
  block_time?: number;
}

function statusOf(
  confirmed: boolean,
  height?: number | null,
  hash?: string | null,
  time?: number | null,
) {
  const s: EsploraStatus = { confirmed };
  if (confirmed) {
    if (height !== null && height !== undefined) s.block_height = height;
    if (hash) s.block_hash = hash;
    if (time !== null && time !== undefined) s.block_time = time;
  }
  return s;
}

/**
 * GET /address/:a/utxo: confirmed outputs not spent in the mempool, then outputs of mempool
 * transactions (status.confirmed false, used by core's compose with allow_unconfirmed_inputs).
 */
export async function esploraUtxos(ctx: ApiContext, address: string) {
  const out = [];
  for (const u of addressUtxos(ctx, address, ctx.config.addrMempool)) {
    if (u.height === null) {
      out.push({ txid: u.txid, vout: u.vout, status: statusOf(false), value: u.value });
      continue;
    }
    const ref = await blockRef(ctx, u.height);
    out.push({
      txid: u.txid,
      vout: u.vout,
      status: statusOf(true, u.height, ref.block_hash, ref.block_time),
      value: u.value,
    });
  }
  return out;
}

function scriptPubKeyFields(spk: Record<string, Json> | undefined) {
  const hex = String(spk?.hex ?? "");
  const addresses = spk?.addresses as string[] | undefined;
  const address = (spk?.address as string | undefined) ?? addresses?.[0];
  const fields: Record<string, Json> = {
    scriptpubkey: hex,
    scriptpubkey_asm: scriptToAsm(hex),
    scriptpubkey_type: esploraScriptType(spk?.type as string | undefined),
  };
  if (address) fields.scriptpubkey_address = address;
  return fields;
}

/**
 * Convert a decoded transaction to Esplora's shape, fetching each input's prevout.
 * `height` comes from the address index (getrawtransaction has no height).
 */
export async function toEsploraTx(ctx: ApiContext, tx: RawTx, height: number | null = null) {
  const vin = [];
  let inSum = 0;
  let coinbase = false;
  for (const raw of (tx.vin ?? []) as Record<string, Json>[]) {
    if (raw.coinbase !== undefined) {
      coinbase = true;
      vin.push({
        txid: "0".repeat(64),
        vout: 4294967295,
        prevout: null,
        scriptsig: String(raw.coinbase),
        scriptsig_asm: scriptToAsm(String(raw.coinbase)),
        is_coinbase: true,
        sequence: raw.sequence,
      });
      continue;
    }
    const prevTx = await getTransaction(ctx, String(raw.txid));
    const prevVout = (prevTx?.vout as Record<string, Json>[] | undefined)?.find(
      (o) => Number(o.n) === Number(raw.vout),
    );
    const value = prevVout ? toSatoshis(prevVout.value) : 0;
    inSum += value;
    const sig = (raw.scriptSig as Record<string, Json> | undefined)?.hex;
    const entry: Record<string, Json> = {
      txid: String(raw.txid),
      vout: Number(raw.vout),
      prevout: prevVout
        ? { ...scriptPubKeyFields(prevVout.scriptPubKey as Record<string, Json>), value }
        : null,
      scriptsig: String(sig ?? ""),
      scriptsig_asm: scriptToAsm(String(sig ?? "")),
      is_coinbase: false,
      sequence: raw.sequence as Json,
    };
    if (Array.isArray(raw.txinwitness)) entry.witness = raw.txinwitness;
    vin.push(entry);
  }
  let outSum = 0;
  const vout = ((tx.vout ?? []) as Record<string, Json>[]).map((o) => {
    const value = toSatoshis(o.value);
    outSum += value;
    return { ...scriptPubKeyFields(o.scriptPubKey as Record<string, Json>), value };
  });
  const confirmations = Number(tx.confirmations ?? 0);
  const confirmed = confirmations > 0;
  return {
    txid: String(tx.txid),
    version: tx.version,
    locktime: tx.locktime,
    vin,
    vout,
    size: tx.size,
    weight: tx.weight,
    fee: coinbase ? 0 : inSum - outSum,
    status: statusOf(
      confirmed,
      height,
      tx.blockhash as string | undefined,
      tx.blocktime === undefined ? null : Number(tx.blocktime),
    ),
  };
}

/**
 * GET /address/:a/txs: up to 50 mempool transactions (newest seen first, status.confirmed
 * false), then the newest 25 confirmed ones.
 * GET /address/:a/txs/chain[/:last_seen_txid]: confirmed only, the next 25 after `lastSeen`,
 * within the MB_ADDR_HISTORY newest kept by the index.
 */
export async function esploraTxs(
  ctx: ApiContext,
  address: string,
  mode: "all" | "chain",
  lastSeen?: string,
) {
  const chain = addressHistory(ctx, address);
  let page = chain.slice(0, TXS_PAGE);
  if (mode === "chain" && lastSeen) {
    const i = chain.findIndex((t) => t.txid === lastSeen);
    page = i < 0 ? [] : chain.slice(i + 1, i + 1 + TXS_PAGE);
  }
  const out = [];
  if (mode === "all") {
    for (const txid of addressMempoolTxids(ctx, address).slice(0, TXS_MEMPOOL)) {
      const tx = await getTransaction(ctx, txid);
      // mined or evicted since the mirror was read: the confirmed page or nothing covers it
      if (tx && Number(tx.confirmations ?? 0) === 0) out.push(await toEsploraTx(ctx, tx));
    }
  }
  for (const t of page) {
    const tx = await getTransaction(ctx, t.txid);
    if (tx) out.push(await toEsploraTx(ctx, tx, t.height));
  }
  return out;
}
