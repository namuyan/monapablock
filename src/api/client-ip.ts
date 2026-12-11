import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import type { TrustProxy } from "../shared/config.ts";

/**
 * The client's IP used for the rate limits and `is_ready` (MB_TRUST_PROXY).
 *
 * - `none`: the address of the TCP connection.
 * - `xff`: the last entry of X-Forwarded-For, the one the proxy in front of us (Caddy) added.
 *   Earlier entries come from the client and are not trusted.
 * - `cf`: CF-Connecting-IP, which Cloudflare sets and cloudflared passes on.
 *
 * A request without the header (core calling /esplora/ on the same host) or with a value that
 * is not an IP falls back to the address of the connection.
 */
export function clientIp(mode: TrustProxy, req: FastifyRequest): string {
  const direct = req.socket.remoteAddress ?? req.ip;
  if (mode === "none") return direct;
  const name = mode === "cf" ? "cf-connecting-ip" : "x-forwarded-for";
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw.join(",") : raw;
  if (value === undefined) return direct;
  // CF-Connecting-IP holds one address; a list there is not trusted
  const ip = (mode === "cf" ? value : (value.split(",").pop() ?? "")).trim();
  return isIP(ip) !== 0 ? ip : direct;
}
