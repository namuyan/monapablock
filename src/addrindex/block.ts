import { createHash } from "node:crypto";

/** Minimal parser for serialized Monacoin blocks (Bitcoin format, with segwit). */

export interface TxIn {
  /** Previous txid in display (RPC) byte order. */
  prevTxid: Buffer;
  vout: number;
  scriptSig: Buffer;
  witness: Buffer[];
  coinbase: boolean;
}

export interface TxOut {
  value: bigint;
  script: Buffer;
}

export interface Tx {
  /** txid in display (RPC) byte order. */
  txid: Buffer;
  ins: TxIn[];
  outs: TxOut[];
}

export interface Block {
  /** Previous block hash as hex (display order). */
  prev: string;
  time: number;
  txs: Tx[];
}

export function sha256d(b: Uint8Array): Buffer {
  return createHash("sha256").update(createHash("sha256").update(b).digest()).digest();
}

/** Display order <-> internal order. */
export function reversed(b: Uint8Array): Buffer {
  return Buffer.from(b).reverse();
}

class Reader {
  pos = 0;
  readonly buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
  }

  need(n: number): void {
    if (this.pos + n > this.buf.length) throw new Error("block data ends early");
  }
  u8(): number {
    this.need(1);
    return this.buf[this.pos++] ?? 0;
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  u64(): bigint {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }
  varint(): number {
    const b = this.u8();
    if (b < 0xfd) return b;
    if (b === 0xfd) {
      this.need(2);
      const v = this.buf.readUInt16LE(this.pos);
      this.pos += 2;
      return v;
    }
    if (b === 0xfe) return this.u32();
    const v = this.u64();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("varint too large");
    return Number(v);
  }
  bytes(n: number): Buffer {
    this.need(n);
    const v = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
}

const ZERO_HASH = Buffer.alloc(32);

function readTx(r: Reader): Tx {
  const start = r.pos;
  r.u32(); // version
  let segwit = false;
  if (r.buf[r.pos] === 0x00 && r.buf[r.pos + 1] === 0x01) {
    segwit = true;
    r.pos += 2;
  }
  const bodyStart = r.pos;
  const nIn = r.varint();
  const ins: TxIn[] = [];
  for (let i = 0; i < nIn; i++) {
    const prev = r.bytes(32);
    const vout = r.u32();
    const scriptSig = r.bytes(r.varint());
    r.u32(); // sequence
    ins.push({
      prevTxid: reversed(prev),
      vout,
      scriptSig,
      witness: [],
      coinbase: vout === 0xffffffff && prev.equals(ZERO_HASH),
    });
  }
  const nOut = r.varint();
  const outs: TxOut[] = [];
  for (let i = 0; i < nOut; i++) {
    const value = r.u64();
    outs.push({ value, script: r.bytes(r.varint()) });
  }
  const bodyEnd = r.pos;
  if (segwit) {
    for (const input of ins) {
      const n = r.varint();
      for (let i = 0; i < n; i++) input.witness.push(r.bytes(r.varint()));
    }
  }
  const lockStart = r.pos;
  r.u32(); // locktime
  const stripped = segwit
    ? Buffer.concat([
        r.buf.subarray(start, start + 4),
        r.buf.subarray(bodyStart, bodyEnd),
        r.buf.subarray(lockStart, lockStart + 4),
      ])
    : r.buf.subarray(start, r.pos);
  return { txid: reversed(sha256d(stripped)), ins, outs };
}

/** One serialized transaction (getrawtransaction verbosity 0). */
export function parseTx(raw: Buffer): Tx {
  return readTx(new Reader(raw));
}

export function parseBlock(raw: Buffer): Block {
  const r = new Reader(raw);
  r.u32(); // version
  const prev = reversed(r.bytes(32)).toString("hex");
  r.bytes(32); // merkle root
  const time = r.u32();
  r.u32(); // bits
  r.u32(); // nonce
  const n = r.varint();
  const txs: Tx[] = [];
  for (let i = 0; i < n; i++) txs.push(readTx(r));
  return { prev, time, txs };
}

/** Pushed data items of a script, or null if it contains non-push opcodes or is malformed. */
export function scriptPushes(script: Buffer): Buffer[] | null {
  const out: Buffer[] = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i++] ?? 0;
    let len: number;
    if (op === 0) len = 0;
    else if (op <= 75) len = op;
    else if (op === 0x4c) len = script[i++] ?? 0;
    else if (op === 0x4d) {
      if (i + 2 > script.length) return null;
      len = script.readUInt16LE(i);
      i += 2;
    } else if (op === 0x4e) {
      if (i + 4 > script.length) return null;
      len = script.readUInt32LE(i);
      i += 4;
    } else return null;
    if (i + len > script.length) return null;
    out.push(script.subarray(i, i + len));
    i += len;
  }
  return out;
}

/** Is `b` a SEC-encoded public key? */
export function isPubkey(b: Uint8Array): boolean {
  return (b.length === 33 && (b[0] === 2 || b[0] === 3)) || (b.length === 65 && b[0] === 4);
}

/** The public key of a P2PK script (<pubkey> OP_CHECKSIG), or null. */
export function p2pkPubkey(script: Buffer): Buffer | null {
  const len = script[0];
  if ((len === 33 || len === 65) && script.length === len + 2 && script[len + 1] === 0xac) {
    const pk = script.subarray(1, len + 1);
    return isPubkey(pk) ? pk : null;
  }
  return null;
}
