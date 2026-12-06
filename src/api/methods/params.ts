import type { Json } from "../../shared/json.ts";
import { RpcError } from "../jsonrpc.ts";

/** Argument checks with counterblock's error texts where it had them. */

export function asStringList(value: Json | undefined, message: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    throw new RpcError(message);
  return value as string[];
}

export function asString(value: Json | undefined, name: string): string {
  if (typeof value !== "string" || value === "") throw new RpcError(`${name} must be a string`);
  return value;
}

export function asOptString(value: Json | undefined, name: string): string | null {
  if (value === undefined || value === null) return null;
  return asString(value, name);
}

export function asInt(value: Json | undefined, name: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === "bigint" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n))
    throw new RpcError(`${name} must be an integer`);
  return n;
}

/** Python truthiness for flag-like arguments. */
export function truthy(value: Json | undefined): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return value !== 0n;
}

/** Guard against path injection in values placed into upstream URLs. */
export function pathSafe(value: string, name: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new RpcError(`invalid ${name}`);
  return value;
}
