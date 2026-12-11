/** Monaparty / Monacoin constants (counterblock: lib/config.py). */

export const BTC = "MONA";
export const XCP = "XMP";
export const XBTC = "XMONA";

export const BTC_NAME = "Monacoin";
export const XCP_NAME = "Monaparty";

/** counterblock ORDER_BTC_DUST_LIMIT_CUTOFF (= MULTISIG_DUST_SIZE, 5430 * 2). */
export const ORDER_BTC_DUST_LIMIT_CUTOFF = 10_860n;

/** Satoshis per unit of a divisible asset. */
export const UNIT = 100_000_000n;

/** counterblock: QUOTE_ASSETS (priority order for the quote side of a pair). */
export const DEFAULT_QUOTE_ASSETS: readonly string[] = [
  BTC,
  XBTC,
  XCP,
  "SPACEMONA",
  "CHAOSMONA",
  "MPYEN",
  "MONANA",
];

/** counterblock: MARKET_LIST_QUOTE_ASSETS (order of the market list). */
export const DEFAULT_MARKET_LIST_QUOTE_ASSETS: readonly string[] = [XCP, XBTC, BTC];

export const NETWORKS = ["mainnet", "testnet4", "regtest"] as const;
export type Network = (typeof NETWORKS)[number];

/** First block parsed by counterparty-core (Monaparty: config.BLOCK_FIRST_*). */
export const DEFAULT_START_BLOCK: Readonly<Record<Network, number>> = {
  mainnet: 1_158_585,
  testnet4: 79_400,
  regtest: 101,
};

/** counterparty-core (Monaparty fork) default API v2 port per network (lib/config.py). */
export const DEFAULT_CORE_API_PORT: Readonly<Record<Network, number>> = {
  mainnet: 5030,
  testnet4: 15030,
  regtest: 24000,
};
