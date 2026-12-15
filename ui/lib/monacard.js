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
 * The description that moves a Monacard 1.0 card to 2.0: minified JSON with the card's
 * name, owner, desc, tag and its 1.0 CID (the image is not uploaded again). The asset's owner
 * writes it with an issuance of quantity 0 (a description change; allowed on locked assets
 * too). Same as v2Description in src/shared/monacard-v1.ts.
 * @param {{ name: string|null, owner: string|null, desc: string|null, tag: string|null, cid: string }} c
 */
export function v2Description(c) {
  const card = { name: c.name ?? "", owner: c.owner ?? "", desc: c.desc ?? "" };
  if (c.tag) card.tag = c.tag;
  card.cid = c.cid;
  card.ver = "2";
  return JSON.stringify({ monacard: card });
}

/** Bytes of a text in UTF-8 (the size of a description on chain). */
export function utf8Bytes(text) {
  return new TextEncoder().encode(text).length;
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

/**
 * URL of a card's thumbnail: base + "<cid>.webp" (base "/thumb/" is monapablock's, a WebP of
 * about 420×600 and under 100 KB). Returns null when no base is configured or the CID looks
 * wrong. Pages should show these and link to the full image (ipfsUrl) only on request.
 * @param {string} cid
 * @param {string|null} base
 */
export function thumbUrl(cid, base) {
  if (!base || !/^[A-Za-z0-9]{40,130}$/.test(cid)) return null;
  return `${base + cid}.webp`;
}

/**
 * The tags of a card's "tag" text: separated by half-width commas and spaces (tabs and line
 * breaks too), empty ones dropped, each once, in order. Full-width "、" and "　" do not
 * separate. get_monacards' tag filter uses the same rule.
 * @param {string|null|undefined} tag
 * @returns {string[]}
 */
export function splitTags(tag) {
  if (typeof tag !== "string") return [];
  return [...new Set(tag.split(/[,\x20\t\r\n]+/).filter((t) => t !== ""))];
}

/**
 * Tags of the cards a keyword finds that contain the typed text, most used first. This uses
 * get_monacards (no API of its own): pass the cards get_monacards returns for
 * { keyword: typed, limit: 100 }; the suggestions come from those (the newest matches).
 * @param {{ tag: string|null }[]} cards
 * @param {string} typed
 * @param {number} [max]
 */
export function collectTags(cards, typed, max = 15) {
  const key = typed.toLowerCase();
  const count = new Map();
  for (const c of cards) {
    for (const tag of splitTags(c.tag)) {
      if (tag.toLowerCase().includes(key)) count.set(tag, (count.get(tag) ?? 0) + 1);
    }
  }
  return [...count]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([tag]) => tag);
}
