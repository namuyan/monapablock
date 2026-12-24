import { type ApiContext, isCaughtUp } from "./context.ts";

/**
 * Is Monacoin Core cut off from the network?
 *
 * counterparty-core, index and addrindex all follow one Monacoin Core. When that node has no
 * peers, its height stops and everything here still agrees with it ("caught up"), and
 * sendrawtransaction puts a transaction in the node's own mempool and answers with its txid
 * although nobody else hears of it (v0.20 never announces it again by itself). So `addrindex`
 * records the number of connections (getnetworkinfo), and serve
 *   - refuses to broadcast while there are fewer than MB_MIN_PEERS, and
 *   - answers 503 on /healthz then, or when the last block is older than MB_TIP_MAX_AGE_MIN.
 *
 * The number itself, and that it is the reason, are not shown to clients: watching it while
 * disturbing nodes one by one would tell which node is this server's. They are in the log and in
 * `node src/cli.ts status`.
 */

/** A record older than this says nothing (addrindex stopped, or Monacoin Core does not answer). */
export const PEERS_MAX_AGE_MS = 60_000;

export const NO_PEERS_MESSAGE =
  "This server cannot send transactions now; the transaction was not sent. Try again later.";

/** Monacoin Core's number of connections, or null when it is not known. */
export function peerCount(ctx: ApiContext, now = Date.now()): number | null {
  try {
    const p = ctx.addr.get()?.peers() ?? null;
    return p !== null && now - p.at <= PEERS_MAX_AGE_MS ? p.connections : null;
  } catch {
    return null;
  }
}

/** True when Monacoin Core is known to have too few peers (unknown: false). */
export function isIsolated(ctx: ApiContext): boolean {
  if (ctx.config.minPeers <= 0) return false;
  const n = peerCount(ctx);
  return n !== null && n < ctx.config.minPeers;
}

let loggedReasons = "";

/** /healthz: the reasons only go to the log (when they change). */
export async function isHealthy(ctx: ApiContext): Promise<boolean> {
  const reasons = (await unhealthyReasons(ctx)).join(", ");
  if (reasons !== loggedReasons) {
    if (reasons === "") ctx.log.info("healthy again");
    else ctx.log.warn({ reasons }, "unhealthy");
    loggedReasons = reasons;
  }
  return reasons === "";
}

/** Why /healthz is not healthy (empty: healthy). */
export async function unhealthyReasons(ctx: ApiContext): Promise<string[]> {
  const s = await ctx.state.snapshot();
  const out: string[] = [];
  if (!isCaughtUp(s)) out.push("not_caught_up");
  if (isIsolated(ctx)) out.push("no_peers");
  const maxAge = ctx.config.tipMaxAgeMs;
  if (maxAge > 0 && s.tip && Date.now() - Number(s.tip.block_time) * 1000 > maxAge) {
    out.push("stale_tip");
  }
  const guard = ctx.v9Guard?.blocking();
  if (guard?.status === "behind") out.push("behind_v9");
  return out;
}
