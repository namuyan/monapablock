import type { Config } from "../shared/config.ts";

/**
 * Error texts for the public API without the addresses and paths of this server.
 *
 * When Monacoin Core, counterparty-core or the IPFS node does not answer, the error says where it
 * was looked for (`request to http://… failed`, core's "Cannot communicate with Bitcoin Core at
 * `http://…`", Python's "HTTPConnectionPool(host='…', port=…)"). The operator has the full text in
 * the log; outside, it only helps to find the node.
 */
const URLS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s`'"<>)\]},]+/gi;
const PYTHON_HOST = /\bhost='[^']*'(,\s*port=\d+)?/gi;
const ONION = /\b[a-z2-7]{16,56}\.onion(:\d+)?/gi;
const IPV4 = /\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g;
const IPV6 = /\[[0-9a-f:.]*:[0-9a-f:.]*\](:\d+)?|(?<![\w:.])::1(?::\d+)?(?![\w:.])/gi;

export function redactText(text: string, config?: Pick<Config, "dataDir">): string {
  const s = config ? text.replaceAll(config.dataDir, "<data>") : text;
  return s
    .replace(URLS, "<upstream>")
    .replace(PYTHON_HOST, "host=<upstream>")
    .replace(ONION, "<upstream>")
    .replace(IPV4, "<upstream>")
    .replace(IPV6, "<upstream>");
}
