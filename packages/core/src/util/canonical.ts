import { createHash } from "node:crypto";
import { ID_PREFIXES, type IdKind, type PrefixedId } from "@helm/protocol";

/**
 * Canonical JSON: object keys sorted recursively, no whitespace, `undefined`
 * object members dropped. Two structurally equal values always serialize to
 * the same string, so hashes are stable across pods and runtimes.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalize);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = normalize((value as Record<string, unknown>)[key]);
  }
  return out;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * An id made from what a row was copied from, the same on every pod. Unlike `deterministicId`, whose hash gives two of
 * 20,000 keys the same id now and then, this is safe for any number of rows.
 */
export function sourceId<K extends IdKind>(kind: K, key: string): PrefixedId<(typeof ID_PREFIXES)[K]> {
  let bits = BigInt(`0x${sha256Hex(key).slice(0, 20)}`);
  let tail = "";
  for (let i = 0; i < 16; i++, bits >>= 5n) tail = BASE32[Number(bits & 31n)] + tail;
  return `${ID_PREFIXES[kind]}_${"0".repeat(10)}${tail}` as PrefixedId<(typeof ID_PREFIXES)[K]>;
}
