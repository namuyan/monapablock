import {
  addressHistory,
  addressMempoolBalance,
  addressMempoolTxids,
  addressPubkey,
  addressUtxos,
  getTransaction,
} from "../../esplora/data.ts";
import { multisigMembers } from "../../shared/address.ts";
import type { Json } from "../../shared/json.ts";
import { pyFloatStr } from "../../shared/pyfmt.ts";
import type { ApiContext } from "../context.ts";
import { isIsolated, NO_PEERS_MESSAGE } from "../health.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { asInt, asString, asStringList, pathSafe, truthy } from "./params.ts";

/** counterblock lib/processor/api.py: chain (Monacoin) helpers. */

/**
 * A UTXO total kept as integer satoshis. counterblock summed float MONA amounts
 * (sum() over floats, so an empty list stayed the int 0 and printed as "0") and
 * the float sum could pick up noise such as "95877995117.00003"; here the sum is
 * exact and only the text keeps the v9 shape ("0" when empty, else "<n>.0").
 */
class SatSum {
  sat = 0n;
  any = false;
  add(value: bigint) {
    this.sat += value;
    this.any = true;
  }
  /** MONA as a number (0 when empty, as counterblock's int 0). */
  mona(): number {
    return this.any ? Number(this.sat) / 1e8 : 0;
  }
  monaStr(): string {
    return this.any ? pyFloatStr(this.mona()) : "0";
  }
  satStr(): string {
    return this.any ? `${this.sat}.0` : "0";
  }
}

async function backendHeight(ctx: ApiContext): Promise<number | null> {
  return ctx.state.backendHeight();
}

/**
 * insight's getaddressinfo over the address index: `balance` is the confirmed UTXOs (also
 * those a mempool transaction spends), `unconfirmedBalance` what mempool transactions paid
 * to the address minus what they spent from it (negative when spending), `uxtos` as
 * Esplora /utxo (mempool-spent outputs left out, mempool outputs with confirmations 0) and
 * `last_txns` the mempool transactions first.
 */
async function chainAddressInfo(
  ctx: ApiContext,
  address: string,
  withUtxos: boolean,
  withTxns: boolean,
) {
  const confirmed = new SatSum();
  for (const u of addressUtxos(ctx, address)) confirmed.add(BigInt(u.value));
  const mp = addressMempoolBalance(ctx, address);
  const unconfirmed = new SatSum();
  unconfirmed.sat = mp.received - mp.spent;
  // v9's text: "0" only when the address had no outputs at all
  unconfirmed.any = confirmed.any || mp.any;
  const result: Record<string, unknown> = {
    addr: address,
    info: {
      addrStr: address,
      balance: confirmed.mona(),
      balanceSat: confirmed.satStr(),
      unconfirmedBalance: unconfirmed.monaStr(),
      unconfirmedBalanceSat: unconfirmed.satStr(),
    },
    block_height: await backendHeight(ctx),
  };
  if (withUtxos) {
    result.uxtos = addressUtxos(ctx, address, ctx.config.addrMempool).map((u) => ({
      address,
      txid: u.txid,
      vout: u.vout,
      ts: 0,
      amount: pyFloatStr(Number(u.value) / 1e8),
      confirmations: u.confirmations,
      confirmationsFromCache: false,
    }));
  }
  if (withTxns) {
    const pending = addressMempoolTxids(ctx, address);
    const seen = new Set(pending);
    result.last_txns = [
      ...pending,
      ...addressHistory(ctx, address)
        .map((t) => t.txid)
        .filter((t) => !seen.has(t)),
    ];
  }
  return result;
}

async function feePerKb(ctx: ApiContext, confTarget: number): Promise<Json> {
  return ctx.core.get("/v2/bitcoin/estimatesmartfee", { conf_target: confTarget });
}

export const chainMethods: Record<string, MethodDef> = {
  get_chain_block_height: {
    params: [],
    fn: (_p, ctx) => backendHeight(ctx),
  },

  get_insight_block_info: {
    params: ["block_hash"],
    required: ["block_hash"],
    fn: () => {
      throw new RpcError(
        "get_insight_block_info is not supported (it is also broken in counterblock v9); use /v2/blocks/<block_index>",
      );
    },
  },

  get_chain_address_info: {
    params: ["addresses", "with_uxtos", "with_last_txn_hashes"],
    required: ["addresses"],
    fn: async (p, ctx) => {
      const addresses = asStringList(
        p.addresses,
        "addresses must be a list of addresses, even if it just contains one address",
      );
      const withUtxos = p.with_uxtos === undefined ? true : truthy(p.with_uxtos);
      const withTxns = p.with_last_txn_hashes === undefined ? true : truthy(p.with_last_txn_hashes);
      const out = [];
      for (const a of addresses) out.push(await chainAddressInfo(ctx, a, withUtxos, withTxns));
      return out;
    },
  },

  get_optimal_fee_per_kb: {
    params: [],
    fn: (_p, ctx) =>
      ctx.cache.get("fee_per_kb", async () => ({
        optimal: await feePerKb(ctx, 3),
        low_priority: await feePerKb(ctx, 8),
      })),
  },

  get_chain_txns_status: {
    params: ["txn_hashes"],
    required: ["txn_hashes"],
    fn: async (p, ctx) => {
      const hashes = asStringList(
        p.txn_hashes,
        "txn_hashes must be a list of txn hashes, even if it just contains one hash",
      );
      const out = [];
      for (const h of hashes) {
        const tx = await getTransaction(ctx, pathSafe(h, "tx hash"));
        if (!tx) continue;
        out.push({
          tx_hash: String(tx.txid),
          blockhash: tx.blockhash ?? 0,
          confirmations: tx.confirmations ?? 0,
          blocktime: tx.time ?? 0,
        });
      }
      return out;
    },
  },

  get_pubkey_for_address: {
    params: ["address"],
    required: ["address"],
    fn: async (p, ctx) => {
      const address = asString(p.address, "address");
      const members = multisigMembers(address) ?? [address];
      const pubkeys = [];
      for (const a of members) {
        const k = addressPubkey(ctx, a);
        if (k) pubkeys.push(k);
      }
      return pubkeys.length > 0 ? pubkeys : false;
    },
  },

  get_script_pub_key: {
    params: ["tx_hash", "vout_index"],
    required: ["tx_hash", "vout_index"],
    fn: async (p, ctx) => {
      const tx = await getTransaction(ctx, pathSafe(asString(p.tx_hash, "tx_hash"), "tx_hash"));
      const index = asInt(p.vout_index, "vout_index", 0);
      const vout = tx?.vout as Json[] | undefined;
      if (vout && index >= 0 && vout.length > index) return vout[index];
      return null;
    },
  },

  broadcast_tx: {
    params: ["signed_tx_hex"],
    required: ["signed_tx_hex"],
    fn: async (p, ctx) => {
      const hex = asString(p.signed_tx_hex, "signed_tx_hex");
      if (!/^[0-9a-fA-F]+$/.test(hex)) throw new RpcError("signed_tx_hex must be hex");
      if (isIsolated(ctx)) throw new RpcError(NO_PEERS_MESSAGE);
      try {
        return await ctx.core.post("/v2/bitcoin/transactions", { signedhex: hex });
      } catch (e) {
        const err = e as Error & { apiError?: string | null };
        throw new RpcError(err.apiError ?? err.message);
      }
    },
  },
};
