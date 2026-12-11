/**
 * Formatting helpers for Monaparty values. No framework, no dependency.
 */

const UNIT = 100_000_000n;

/**
 * A raw quantity as a decimal string: divisible assets have 8 decimals (1 = 0.00000001).
 * Exact for BigInt and integer strings.
 * @param {bigint|number|string} quantity
 * @param {boolean} divisible
 */
export function normalizeQuantity(quantity, divisible) {
  let q;
  try {
    q = BigInt(typeof quantity === "number" ? Math.trunc(quantity) : quantity);
  } catch {
    return String(quantity);
  }
  if (!divisible) return q.toString();
  const neg = q < 0n;
  const abs = neg ? -q : q;
  const frac = (abs % UNIT).toString().padStart(8, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / UNIT}${frac === "" ? "" : `.${frac}`}`;
}

/**
 * Group the integer part by thousands ("1234567.5" → "1,234,567.5").
 * @param {string|number|bigint|null|undefined} value
 */
export function groupDigits(value) {
  if (value === null || value === undefined || value === "") return "";
  const s = typeof value === "number" ? numberText(value) : String(value);
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(s);
  if (m === null) return s;
  return `${m[1]}${m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${m[3] ?? ""}`;
}

/** A number without exponent notation (up to 8 decimals, trailing zeros removed). */
function numberText(n) {
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return n.toFixed(0);
  return n.toFixed(8).replace(/\.?0+$/, "");
}

/**
 * Seconds or milliseconds since the epoch → Date. counterblock mixes both: block_time is in
 * seconds in some answers and milliseconds in others.
 * @param {number|bigint} t
 */
export function toDate(t) {
  const n = Number(t);
  return new Date(n > 1e11 ? n : n * 1000);
}

/** @param {number|bigint|null|undefined} t */
export function formatTime(t) {
  if (t === null || t === undefined) return "";
  const d = toDate(t);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** "0123456789abcdef…" → "01234567…cdef" */
export function shortHash(h, head = 8, tail = 4) {
  if (typeof h !== "string" || h.length <= head + tail + 1) return h ?? "";
  return `${h.slice(0, head)}…${h.slice(-tail)}`;
}

/** The name to show for an asset: its longname (A.B) when it has one. */
export function assetLabel(asset, longname) {
  return longname ? longname : asset;
}

const ADDRESS = {
  mainnet:
    /^(M[1-9A-HJ-NP-Za-km-z]{25,34}|P[1-9A-HJ-NP-Za-km-z]{25,34}|mona1[02-9ac-hj-np-z]{8,87})$/,
  testnet4:
    /^([mn2][1-9A-HJ-NP-Za-km-z]{25,34}|p[1-9A-HJ-NP-Za-km-z]{25,34}|tmona1[02-9ac-hj-np-z]{8,87})$/,
  regtest: /^([mn2][1-9A-HJ-NP-Za-km-z]{25,34}|rmona1[02-9ac-hj-np-z]{8,87})$/,
};

/**
 * What a search box input refers to.
 * @param {string} text
 * @param {"mainnet"|"testnet4"|"regtest"} network
 * @returns {{type: "tx"|"rawtx"|"address"|"block"|"pair"|"asset"|"unknown", value: string, value2?: string}}
 */
export function classifyInput(text, network = "mainnet") {
  const s = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return { type: "tx", value: s.toLowerCase() };
  if (/^[0-9a-fA-F]{120,}$/.test(s) && s.length % 2 === 0) return { type: "rawtx", value: s };
  if ((ADDRESS[network] ?? ADDRESS.mainnet).test(s)) return { type: "address", value: s };
  if (/^\d{1,9}$/.test(s)) return { type: "block", value: s };
  const pair = /^([A-Za-z0-9.]+)\s*\/\s*([A-Za-z0-9.]+)$/.exec(s);
  if (pair) return { type: "pair", value: pair[1].toUpperCase(), value2: pair[2].toUpperCase() };
  if (/^[A-Za-z][A-Za-z0-9.\-_@!]{2,}$/.test(s) || /^A\d{17,21}$/.test(s)) {
    // asset names are upper case; subassets (A.b) keep the case of their tail
    const dot = s.indexOf(".");
    const v = dot < 0 ? s.toUpperCase() : s.slice(0, dot).toUpperCase() + s.slice(dot);
    return { type: "asset", value: v };
  }
  return { type: "unknown", value: s };
}
