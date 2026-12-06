import { addressTxs, addressUtxos, getTransaction } from "../../esplora/data.ts";
import { multisigMembers, pubkeyToAddress } from "../../shared/address.ts";
import type { Json } from "../../shared/json.ts";
import { pyFloatStr } from "../../shared/pyfmt.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { asInt, asString, asStringList, pathSafe, truthy } from "./params.ts";

/** counterblock lib/processor/api.py: chain (Monacoin) helpers. */

/**
 * A Python number that is int 0 until a float is added (counterblock used sum()
 * over float amounts, so an empty list stays the int 0 and prints as "0").
 */
class PySum {
  value = 0;
  isFloat = false;
  add(x: number) {
    this.value += x;
    this.isFloat = true;
  }
  sub(o: PySum): PySum {
    const r = new PySum();
    r.value = this.value - o.value;
    r.isFloat = this.isFloat || o.isFloat;
    return r;
  }
  str(): string {
    return this.isFloat ? pyFloatStr(this.value) : String(this.value);
  }
  times(n: number): PySum {
    const r = new PySum();
    r.value = this.value * n;
    r.isFloat = this.isFloat;
    return r;
  }
}

async function backendHeight(ctx: ApiContext): Promise<number | null> {
  return ctx.state.backendHeight();
}

async function chainAddressInfo(
  ctx: ApiContext,
  address: string,
  withUtxos: boolean,
  withTxns: boolean,
) {
  const utxos = await addressUtxos(ctx, address);
  const all = new PySum();
  const confirmed = new PySum();
  for (const u of utxos) {
    const amount = Number(u.value) / 1e8;
    all.add(amount);
    if (u.confirmations > 0) confirmed.add(amount);
  }
  const unconfirmed = all.sub(confirmed);
  const result: Record<string, unknown> = {
    addr: address,
    info: {
      addrStr: address,
      balance: confirmed.value,
      balanceSat: confirmed.times(1e8).str(),
      unconfirmedBalance: unconfirmed.str(),
      unconfirmedBalanceSat: unconfirmed.times(1e8).str(),
    },
    block_height: await backendHeight(ctx),
  };
  if (withUtxos) {
    result.uxtos = utxos.map((u) => ({
      address,
      txid: u.txId,
      vout: u.vout,
      ts: 0,
      amount: pyFloatStr(Number(u.value) / 1e8),
      confirmations: u.confirmations,
      confirmationsFromCache: false,
    }));
  }
  if (withTxns) {
    const txs = await addressTxs(ctx, address);
    result.last_txns = [...txs]
      .reverse()
      .filter((t) => Number(t.confirmations ?? 0) > 0)
      .map((t) => t.txid);
  }
  return result;
}

async function pubkeyForAddress(ctx: ApiContext, address: string): Promise<string | null> {
  const txs = await addressTxs(ctx, address);
  for (const tx of txs) {
    for (const vin of (tx.vin ?? []) as Record<string, Json>[]) {
      const asm = String((vin.scriptSig as Record<string, Json> | undefined)?.asm ?? "").split(" ");
      const pubkey = asm[1];
      if (pubkey && pubkeyToAddress(pubkey, ctx.config.network) === address) return pubkey;
    }
  }
  return null;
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
        const k = await pubkeyForAddress(ctx, a);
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
      try {
        return await ctx.core.post("/v2/bitcoin/transactions", { signedhex: hex });
      } catch (e) {
        const err = e as Error & { apiError?: string | null };
        throw new RpcError(err.apiError ?? err.message);
      }
    },
  },
};
