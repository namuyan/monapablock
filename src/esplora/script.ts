/**
 * Script disassembly in the Esplora (rust-bitcoin) style, e.g.
 * "OP_DUP OP_HASH160 OP_PUSHBYTES_20 <hex> OP_EQUALVERIFY OP_CHECKSIG".
 * counterparty-core reads `scriptsig_asm` / `scriptpubkey_asm` in this form
 * (lib/backend/electrs.py pubkey_from_tx).
 */

const NAMES: Record<number, string> = {
  0: "OP_0",
  76: "OP_PUSHDATA1",
  77: "OP_PUSHDATA2",
  78: "OP_PUSHDATA4",
  79: "OP_PUSHNUM_NEG1",
  80: "OP_RESERVED",
  97: "OP_NOP",
  98: "OP_VER",
  99: "OP_IF",
  100: "OP_NOTIF",
  101: "OP_VERIF",
  102: "OP_VERNOTIF",
  103: "OP_ELSE",
  104: "OP_ENDIF",
  105: "OP_VERIFY",
  106: "OP_RETURN",
  107: "OP_TOALTSTACK",
  108: "OP_FROMALTSTACK",
  109: "OP_2DROP",
  110: "OP_2DUP",
  111: "OP_3DUP",
  112: "OP_2OVER",
  113: "OP_2ROT",
  114: "OP_2SWAP",
  115: "OP_IFDUP",
  116: "OP_DEPTH",
  117: "OP_DROP",
  118: "OP_DUP",
  119: "OP_NIP",
  120: "OP_OVER",
  121: "OP_PICK",
  122: "OP_ROLL",
  123: "OP_ROT",
  124: "OP_SWAP",
  125: "OP_TUCK",
  126: "OP_CAT",
  127: "OP_SUBSTR",
  128: "OP_LEFT",
  129: "OP_RIGHT",
  130: "OP_SIZE",
  131: "OP_INVERT",
  132: "OP_AND",
  133: "OP_OR",
  134: "OP_XOR",
  135: "OP_EQUAL",
  136: "OP_EQUALVERIFY",
  137: "OP_RESERVED1",
  138: "OP_RESERVED2",
  139: "OP_1ADD",
  140: "OP_1SUB",
  141: "OP_2MUL",
  142: "OP_2DIV",
  143: "OP_NEGATE",
  144: "OP_ABS",
  145: "OP_NOT",
  146: "OP_0NOTEQUAL",
  147: "OP_ADD",
  148: "OP_SUB",
  149: "OP_MUL",
  150: "OP_DIV",
  151: "OP_MOD",
  152: "OP_LSHIFT",
  153: "OP_RSHIFT",
  154: "OP_BOOLAND",
  155: "OP_BOOLOR",
  156: "OP_NUMEQUAL",
  157: "OP_NUMEQUALVERIFY",
  158: "OP_NUMNOTEQUAL",
  159: "OP_LESSTHAN",
  160: "OP_GREATERTHAN",
  161: "OP_LESSTHANOREQUAL",
  162: "OP_GREATERTHANOREQUAL",
  163: "OP_MIN",
  164: "OP_MAX",
  165: "OP_WITHIN",
  166: "OP_RIPEMD160",
  167: "OP_SHA1",
  168: "OP_SHA256",
  169: "OP_HASH160",
  170: "OP_HASH256",
  171: "OP_CODESEPARATOR",
  172: "OP_CHECKSIG",
  173: "OP_CHECKSIGVERIFY",
  174: "OP_CHECKMULTISIG",
  175: "OP_CHECKMULTISIGVERIFY",
  176: "OP_NOP1",
  177: "OP_CLTV",
  178: "OP_CSV",
  186: "OP_CHECKSIGADD",
  255: "OP_INVALIDOPCODE",
};

function opName(op: number): string {
  const n = NAMES[op];
  if (n !== undefined) return n;
  if (op >= 0x51 && op <= 0x60) return `OP_PUSHNUM_${op - 0x50}`;
  if (op >= 0xb3 && op <= 0xb9) return `OP_NOP${op - 0xb3 + 4}`;
  return `OP_RETURN_${op}`;
}

export function scriptToAsm(hex: string): string {
  const b = Buffer.from(hex, "hex");
  const out: string[] = [];
  let i = 0;
  while (i < b.length) {
    const op = b[i++] as number;
    let len = -1;
    if (op >= 0x01 && op <= 0x4b) len = op;
    else if (op === 0x4c) len = i + 1 <= b.length ? (b[i] as number) : -2;
    else if (op === 0x4d) len = i + 2 <= b.length ? b.readUInt16LE(i) : -2;
    else if (op === 0x4e) len = i + 4 <= b.length ? b.readUInt32LE(i) : -2;
    if (len === -1) {
      out.push(opName(op));
      continue;
    }
    if (len === -2) {
      out.push("<unexpected end>");
      break;
    }
    if (op === 0x4c) i += 1;
    else if (op === 0x4d) i += 2;
    else if (op === 0x4e) i += 4;
    if (i + len > b.length) {
      out.push("<push past end>");
      break;
    }
    const data = b.subarray(i, i + len).toString("hex");
    i += len;
    out.push(op <= 0x4b ? `OP_PUSHBYTES_${op} ${data}` : `${opName(op)} ${data}`);
  }
  return out.join(" ");
}

/** Monacoin Core scriptPubKey.type -> Esplora scriptpubkey_type. */
export function esploraScriptType(coreType: string | undefined): string {
  switch (coreType) {
    case "pubkeyhash":
      return "p2pkh";
    case "scripthash":
      return "p2sh";
    case "witness_v0_keyhash":
      return "v0_p2wpkh";
    case "witness_v0_scripthash":
      return "v0_p2wsh";
    case "witness_v1_taproot":
      return "v1_p2tr";
    case "nulldata":
      return "op_return";
    case "pubkey":
      return "p2pk";
    case "multisig":
      return "multisig";
    default:
      return "unknown";
  }
}
