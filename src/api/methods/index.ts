import type { Json } from "../../shared/json.ts";
import type { ApiContext } from "../context.ts";
import { type MethodDef, RpcError } from "../jsonrpc.ts";
import { UpstreamError } from "../upstreams.ts";
import { chainMethods } from "./chain.ts";
import { ledgerMethods } from "./ledger.ts";

/** counterblock methods that monapablock drops (see docs/MIGRATION.md). */
export const DEPRECATED_METHODS = [
  "convert_armory_signedtx_to_raw_hex",
  "create_armory_utx",
  "create_support_case",
  "get_preferences",
  "store_preferences",
  "get_latest_wallet_messages",
  "get_wallet_stats",
  "get_users_pairs",
  "get_reflected_host_info",
  "get_vennd_machine",
  "get_bets",
  "get_user_bets",
  "get_feed",
  "get_feeds_by_source",
  "parse_base64_feed",
] as const;

/** counterblock methods that are planned but not implemented yet (milestone in brackets). */
export const PENDING_METHODS: Record<string, string> = {
  get_markets_list: "M3",
  get_market_info: "M3",
  get_market_info_leaderboard: "M3",
  get_market_details: "M3",
  get_market_price_summary: "M3",
  get_market_price_history: "M3",
  get_market_cap_history: "M3",
  get_asset_pair_market_info: "M3",
  get_base_quote_asset: "M3",
  get_trade_history: "M3",
  get_market_trades: "M3",
  get_market_orders: "M3",
  get_order_book_simple: "M3",
  get_order_book_buysell: "M3",
  get_balance_history: "M4",
  get_transaction_stats: "M4",
  get_assets_info: "M4",
  get_assets_names_and_longnames: "M4",
  get_asset_history: "M4",
  get_owned_assets: "M4",
  get_raw_transactions: "M4",
  get_last_n_messages: "M4",
  get_messagefeed_messages_by_index: "M4",
  get_asset_extended_info: "M5",
};

function deprecated(name: string): MethodDef {
  return {
    params: "any",
    fn: () => {
      throw new RpcError(`${name} is not available in monapablock (removed); see MIGRATION.md`);
    },
  };
}

function pending(name: string, milestone: string): MethodDef {
  return {
    params: "any",
    fn: () => {
      throw new RpcError(`${name} is not implemented yet in monapablock (${milestone})`);
    },
  };
}

const baseMethods: Record<string, MethodDef> = {
  is_ready: {
    params: [],
    fn: async (_p, ctx: ApiContext, req) => {
      const s = await ctx.state.snapshot();
      const network = ctx.config.network;
      return {
        caught_up: true, // a request that reaches a method has passed the caught-up check
        last_message_index: s.tip?.last_event_index ?? null,
        cw_last_message_seq: 0,
        block_height: s.core?.backend_height ?? null,
        testnet: network === "testnet4",
        regtest: network === "regtest",
        ip: req.ip,
        country: "unknown",
        quote_assets: ctx.config.quoteAssets,
        quick_buy_enable: false,
      };
    },
  },

  proxy_to_counterpartyd: {
    params: ["method", "params"],
    fn: async (p, ctx) => {
      const method = typeof p.method === "string" ? p.method : "";
      if (method === "sql") throw new RpcError("Invalid method");
      if (!ctx.coreRpc) {
        throw new RpcError(
          "proxy_to_counterpartyd is disabled: the legacy API v1 is off (MB_CORE_RPC_URL is not set); use API v2 (/v2/)",
        );
      }
      let body: Record<string, Json>;
      try {
        body = await ctx.coreRpc.request(method, (p.params ?? []) as Json);
      } catch (e) {
        throw new RpcError(e instanceof UpstreamError ? e.message : String(e));
      }
      if (body.error !== undefined && body.error !== null) {
        const err = body.error as Record<string, Json>;
        const data = err.data as Record<string, Json> | undefined;
        const message = data?.message ?? err.message ?? JSON.stringify(err);
        throw new RpcError(String(message ?? "UNKNOWN"));
      }
      return body.result;
    },
  },
};

export function buildMethods(): Map<string, MethodDef> {
  const m = new Map<string, MethodDef>();
  for (const [name, milestone] of Object.entries(PENDING_METHODS))
    m.set(name, pending(name, milestone));
  for (const name of DEPRECATED_METHODS) m.set(name, deprecated(name));
  for (const group of [baseMethods, chainMethods, ledgerMethods]) {
    for (const [name, def] of Object.entries(group)) m.set(name, def);
  }
  return m;
}
