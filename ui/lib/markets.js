/** Ordering of the market list by recent activity (framework-free, used by pages/markets.js). */

/** The two assets of a pair, in any order. */
export function pairKey(a, b) {
  return [String(a), String(b)].sort().join("/");
}

/**
 * When each pair was last updated, from get_last_n_messages (oldest first): a new order
 * (orders insert: give_asset / get_asset) or a match (order_matches insert). Only the
 * newest RECENT messages are seen, so older pairs are not in the map.
 * @returns {Map<string, { index: number, time: unknown }>}
 */
export function pairUpdates(messages) {
  const out = new Map();
  for (const m of messages ?? []) {
    if (m._command !== "insert") continue;
    let a;
    let b;
    if (m._category === "orders") {
      a = m.give_asset;
      b = m.get_asset;
    } else if (m._category === "order_matches") {
      a = m.forward_asset;
      b = m.backward_asset;
    } else continue;
    if (!a || !b) continue;
    out.set(pairKey(a, b), { index: Number(m._message_index), time: m._block_time });
  }
  return out;
}

/** Recently updated pairs first (newest first), then the rest in the API's order. */
export function byUpdate(markets, updates) {
  const at = (m) => updates.get(pairKey(m.base_asset, m.quote_asset));
  const recent = markets.filter((m) => at(m)).sort((x, y) => at(y).index - at(x).index);
  return [...recent, ...markets.filter((m) => !at(m))];
}
