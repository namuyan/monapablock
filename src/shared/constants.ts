/** Monaparty / Monacoin constants (counterblock: lib/config.py). */

export const BTC = "MONA";
export const XCP = "XMP";
export const XBTC = "XMONA";

export const BTC_NAME = "Monacoin";
export const XCP_NAME = "Monaparty";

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
