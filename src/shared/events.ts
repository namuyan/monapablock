/**
 * v2 event name -> v9 message (category, command).
 *
 * counterparty-core v11 writes each record with insert_record(table, ..., EVENT)
 * or insert_update(table, ..., EVENT); the table name is the v9 message
 * category. Events that did not exist in v9 (blocks, transactions, utxo, pools,
 * fairminters) map to categories counterblock never saw.
 */
export interface MessageKind {
  category: string;
  command: "insert" | "update" | "parse";
}

export const EVENT_TO_MESSAGE: Readonly<Record<string, MessageKind>> = {
  // inserts that existed in v9
  ASSET_DESTRUCTION: { category: "destructions", command: "insert" },
  ASSET_DIVIDEND: { category: "dividends", command: "insert" },
  ASSET_ISSUANCE: { category: "issuances", command: "insert" },
  ASSET_TRANSFER: { category: "issuances", command: "insert" },
  RESET_ISSUANCE: { category: "issuances", command: "insert" },
  BET_EXPIRATION: { category: "bet_expirations", command: "insert" },
  BET_MATCH: { category: "bet_matches", command: "insert" },
  BET_MATCH_EXPIRATION: { category: "bet_match_expirations", command: "insert" },
  BET_MATCH_RESOLUTION: { category: "bet_match_resolutions", command: "insert" },
  BROADCAST: { category: "broadcasts", command: "insert" },
  BTC_PAY: { category: "btcpays", command: "insert" },
  BURN: { category: "burns", command: "insert" },
  CANCEL_ORDER: { category: "cancels", command: "insert" },
  CANCEL_BET: { category: "cancels", command: "insert" },
  CREDIT: { category: "credits", command: "insert" },
  DEBIT: { category: "debits", command: "insert" },
  DISPENSE: { category: "dispenses", command: "insert" },
  ENHANCED_SEND: { category: "sends", command: "insert" },
  MPMA_SEND: { category: "sends", command: "insert" },
  SEND: { category: "sends", command: "insert" },
  OPEN_BET: { category: "bets", command: "insert" },
  OPEN_DISPENSER: { category: "dispensers", command: "insert" },
  OPEN_ORDER: { category: "orders", command: "insert" },
  ORDER_EXPIRATION: { category: "order_expirations", command: "insert" },
  ORDER_MATCH: { category: "order_matches", command: "insert" },
  ORDER_MATCH_EXPIRATION: { category: "order_match_expirations", command: "insert" },
  SWEEP: { category: "sweeps", command: "insert" },
  INVALID_SWEEP: { category: "sweeps", command: "insert" },
  REFILL_DISPENSER: { category: "dispenser_refills", command: "insert" },
  // updates
  ORDER_UPDATE: { category: "orders", command: "update" },
  ORDER_FILLED: { category: "orders", command: "update" },
  ORDER_MATCH_UPDATE: { category: "order_matches", command: "update" },
  BET_UPDATE: { category: "bets", command: "update" },
  BET_MATCH_UPDATE: { category: "bet_matches", command: "update" },
  DISPENSER_UPDATE: { category: "dispensers", command: "update" },
  // new in v10/v11 (never seen by counterblock)
  ASSET_CREATION: { category: "assets", command: "insert" },
  NEW_BLOCK: { category: "blocks", command: "insert" },
  NEW_TRANSACTION: { category: "transactions", command: "insert" },
  NEW_TRANSACTION_OUTPUT: { category: "transaction_outputs", command: "insert" },
  NEW_ADDRESS_OPTIONS: { category: "addresses", command: "insert" },
};

/**
 * counterblock transaction_stats.parse_insert: inserts are counted per category
 * except these. Categories that v9 never emitted are excluded as well.
 * Confirmed against the public counterblock (2026-12-07). Monaparty's "assetgroups"
 * inserts have no v11 event and are counted in applyBlock.
 */
const TX_STATS_EXCLUDED = new Set([
  "debits",
  "credits",
  "order_matches",
  "bet_matches",
  "order_expirations",
  "bet_expirations",
  "order_match_expirations",
  "bet_match_expirations",
  "bet_match_resolutions",
  // not v9 messages
  "assets",
  "blocks",
  "transactions",
  "transaction_outputs",
  "addresses",
  "dispenser_refills",
]);

export function txStatsCategory(event: string): string | null {
  const kind = EVENT_TO_MESSAGE[event];
  if (kind === undefined || kind.command !== "insert") return null;
  return TX_STATS_EXCLUDED.has(kind.category) ? null : kind.category;
}

/** Categories v9 had (the rest of EVENT_TO_MESSAGE is new in v10/v11). */
export const V9_CATEGORIES = new Set([
  "bet_expirations",
  "bet_match_expirations",
  "bet_match_resolutions",
  "bet_matches",
  "bets",
  "broadcasts",
  "btcpays",
  "burns",
  "cancels",
  "credits",
  "debits",
  "destructions",
  "dispensers",
  "dispenses",
  "dividends",
  "issuances",
  "order_expirations",
  "order_match_expirations",
  "order_matches",
  "orders",
  "sends",
  "sweeps",
]);

/** v2 event names that become v9 messages. */
export const V9_EVENTS = Object.entries(EVENT_TO_MESSAGE)
  .filter(([, k]) => V9_CATEGORIES.has(k.category))
  .map(([e]) => e)
  .sort();

export const V9_EVENT_SET: ReadonlySet<string> = new Set(V9_EVENTS);
