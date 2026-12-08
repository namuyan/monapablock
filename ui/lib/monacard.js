/**
 * Monacard: an asset whose description is JSON
 *   {"monacard": {"name", "owner", "desc", "tag", "cid", "ver"}}
 * The card image is the IPFS content `cid`.
 */

/**
 * The card in an asset description, or null.
 * @param {string|null|undefined} description
 */
export function parseMonacard(description) {
  if (typeof description !== "string" || !description.startsWith("{")) return null;
  let v;
  try {
    v = JSON.parse(description);
  } catch {
    return null;
  }
  const c = v?.monacard;
  if (c === null || typeof c !== "object" || Array.isArray(c) || typeof c.cid !== "string") {
    return null;
  }
  const s = (x) => (x === undefined || x === null ? null : String(x));
  return {
    name: s(c.name),
    owner: s(c.owner),
    desc: s(c.desc),
    tag: s(c.tag),
    cid: c.cid,
    ver: s(c.ver),
  };
}

/**
 * URL of an IPFS CID through a gateway ("/ipfs/" or "https://gw.example/ipfs/").
 * Returns null when no gateway is configured or the CID looks wrong.
 * @param {string} cid
 * @param {string|null} gateway
 */
export function ipfsUrl(cid, gateway) {
  if (!gateway || !/^[A-Za-z0-9]{40,130}$/.test(cid)) return null;
  return gateway + cid;
}
