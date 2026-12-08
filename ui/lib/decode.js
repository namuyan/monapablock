/**
 * Read a Monaparty transaction (what TxParser does), with counterparty-core doing the
 * decoding: API v2 /transactions/info (a raw transaction), /transactions/<hash>/info (a
 * transaction id) and /transactions/unpack (the data part alone). The result is the same as
 * core sees it, for every message type core knows.
 *
 * @param {import("./client.js").MonapaClient} client
 * @param {string} input  transaction id (64 hex), raw transaction hex, or message data hex
 * @param {"auto"|"tx"|"raw"|"data"} [as]
 * @returns {Promise<{kind: "tx"|"raw"|"data", info: any, events: any[]|null}>}
 */
export async function decodeTransaction(client, input, as = "auto") {
  const s = input.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(s) || s.length === 0 || s.length % 2 !== 0) {
    throw new Error("hex string expected");
  }
  const kind = as !== "auto" ? as : s.length === 64 ? "tx" : "raw";
  if (kind === "tx") {
    const info = await client.v2(`/v2/transactions/${s.toLowerCase()}/info`, { verbose: true });
    // what the ledger made of it (valid or invalid, credits, debits …); absent when it is
    // not a Monaparty transaction or not in a block yet
    let events = null;
    try {
      events = await client.v2(`/v2/transactions/${s.toLowerCase()}/events`, {
        verbose: true,
        limit: 100,
      });
    } catch {
      events = null;
    }
    return { kind, info, events };
  }
  if (kind === "raw") {
    const info = await client.v2("/v2/transactions/info", { rawtransaction: s, verbose: true });
    return { kind, info, events: null };
  }
  const info = await client.v2("/v2/transactions/unpack", { datahex: s, verbose: true });
  return { kind: "data", info, events: null };
}
