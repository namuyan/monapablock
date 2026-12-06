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
