import { createHash } from "node:crypto";
import type { Network } from "./constants.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** P2PKH version byte (counterblock: 0x32 on mainnet, 0x6f on testnet and regtest). */
export const P2PKH_VERSION: Readonly<Record<Network, number>> = {
  mainnet: 0x32,
  testnet4: 0x6f,
  regtest: 0x6f,
};

function sha256(b: Uint8Array): Buffer {
  return createHash("sha256").update(b).digest();
}

export function hash160(b: Uint8Array): Buffer {
  return createHash("ripemd160").update(sha256(b)).digest();
}

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export function base58CheckEncode(version: number, payload: Uint8Array): string {
  const body = Buffer.concat([Buffer.from([version]), payload]);
  const checksum = sha256(sha256(body)).subarray(0, 4);
  return base58Encode(Buffer.concat([body, checksum]));
}

/** Is `hex` a well-formed SEC public key (compressed 33 bytes or uncompressed 65 bytes)? */
export function isSecPubkey(hex: string): boolean {
  if (!/^[0-9a-fA-F]+$/.test(hex)) return false;
  if (hex.length === 66) return hex.startsWith("02") || hex.startsWith("03");
  if (hex.length === 130) return hex.startsWith("04");
  return false;
}

/** counterblock blockchain.pubkey_to_address (P2PKH of the key as given). */
export function pubkeyToAddress(pubkeyHex: string, network: Network): string | null {
  if (!isSecPubkey(pubkeyHex)) return null;
  return base58CheckEncode(P2PKH_VERSION[network], hash160(Buffer.from(pubkeyHex, "hex")));
}

/** counterblock is_multisig: "1_addr1_addr2_2" style multisig descriptors. */
export function multisigMembers(address: string): string[] | null {
  const parts = address.split("_");
  return parts.length > 1 ? parts.slice(1, -1) : null;
}

/** P2SH version bytes, preferred first (Monacoin moved P2SH from 0x05/0xc4 to 0x37/0x75). */
export const P2SH_VERSIONS: Readonly<Record<Network, readonly number[]>> = {
  mainnet: [0x37, 0x05],
  testnet4: [0x75, 0xc4],
  regtest: [0x75, 0xc4],
};

export const BECH32_HRP: Readonly<Record<Network, string>> = {
  mainnet: "mona",
  testnet4: "tmona",
  regtest: "rmona",
};

export function base58Decode(s: string): Buffer | null {
  let n = 0n;
  for (const c of s) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

export function base58CheckDecode(s: string): { version: number; payload: Buffer } | null {
  const raw = base58Decode(s);
  if (!raw || raw.length < 5) return null;
  const body = raw.subarray(0, -4);
  if (!sha256(sha256(body)).subarray(0, 4).equals(raw.subarray(-4))) return null;
  return { version: body[0] ?? 0, payload: Buffer.from(body.subarray(1)) };
}

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function bech32Polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i] ?? 0;
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function convertBits(data: number[], from: number, to: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << to) - 1;
  for (const v of data) {
    if (v >> from) return null;
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
    return null;
  }
  return out;
}

/** BIP173/BIP350 segwit address -> witness version and program. */
export function segwitDecode(
  hrp: string,
  address: string,
): { version: number; program: Buffer } | null {
  if (address.toLowerCase() !== address && address.toUpperCase() !== address) return null;
  const a = address.toLowerCase();
  const pos = a.lastIndexOf("1");
  if (pos < 1 || pos + 7 > a.length || a.length > 90 || a.slice(0, pos) !== hrp) return null;
  const data: number[] = [];
  for (const c of a.slice(pos + 1)) {
    const v = BECH32_CHARSET.indexOf(c);
    if (v < 0) return null;
    data.push(v);
  }
  const check = bech32Polymod([...hrpExpand(hrp), ...data]);
  const version = data[0] ?? -1;
  if (version < 0 || version > 16) return null;
  if (check !== (version === 0 ? 1 : 0x2bc830a3)) return null;
  const program = convertBits(data.slice(1, -6), 5, 8, false);
  if (!program || program.length < 2 || program.length > 40) return null;
  if (version === 0 && program.length !== 20 && program.length !== 32) return null;
  return { version, program: Buffer.from(program) };
}

/** scriptPubKey paid by `address` (P2PKH, P2SH in either version, segwit), or null. */
export function addressToScript(address: string, network: Network): Buffer | null {
  const seg = segwitDecode(BECH32_HRP[network], address);
  if (seg) {
    const op = seg.version === 0 ? 0x00 : 0x50 + seg.version;
    return Buffer.concat([Buffer.from([op, seg.program.length]), seg.program]);
  }
  const b58 = base58CheckDecode(address);
  if (b58?.payload.length !== 20) return null;
  if (b58.version === P2PKH_VERSION[network]) return p2pkhScript(b58.payload);
  if (P2SH_VERSIONS[network].includes(b58.version)) {
    return Buffer.concat([Buffer.from([0xa9, 0x14]), b58.payload, Buffer.from([0x87])]);
  }
  return null;
}

export function p2pkhScript(hash: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), hash, Buffer.from([0x88, 0xac])]);
}

export function p2wpkhScript(hash: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([0x00, 0x14]), hash]);
}
