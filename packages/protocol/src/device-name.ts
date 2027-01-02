import { z } from "zod";

/**
 * One shared sanitizer for names a person or agent gives (chats, tasks, apps, projects, triggers,
 * roles, devices, computers): single line, zero ASCII/C1 control characters, zero ANSI escape
 * sequences, zero Unicode BiDi/direction overrides, collapsed whitespace, trimmed, capped in length.
 */

const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_OTHER = /\x1b[@-Z\\-_]|\x1b/g;
const LINE_BREAKS = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const CONTROL_AND_BIDI = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export const MAX_NAME_LENGTH = 120;
export const MAX_DEVICE_NAME_LENGTH = 80;

/** Clean any human- or agent-provided name (chat, task, app, project, trigger, device). Returns `""` if nothing printable remains. */
export function cleanName(raw: string | null | undefined, maxLen = MAX_NAME_LENGTH): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(ANSI_OSC, "")
    .replace(ANSI_CSI, "")
    .replace(ANSI_OTHER, "")
    .replace(LINE_BREAKS, " ")
    .replace(CONTROL_AND_BIDI, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

/** Clean an external device or computer name; returns `""` when nothing printable remains. */
export function cleanDeviceName(raw: string | null | undefined, maxLen = MAX_DEVICE_NAME_LENGTH): string {
  return cleanName(raw, maxLen);
}

/** Clean an external device or computer name, falling back to `"Phone"` / `"Computer"` when empty. */
export function sanitizeDeviceName(
  raw: string | null | undefined,
  fallback: "Phone" | "Computer" | string = "Phone",
  maxLen = MAX_DEVICE_NAME_LENGTH,
): string {
  return cleanDeviceName(raw, maxLen) || fallback;
}

/* ------------------------------------------------------------------------ */
/* Cryptographic phone proof for cross-store (Hub <-> computer) merging     */
/* ------------------------------------------------------------------------ */

/** Domain tag for the phone's one-way proof (`SHA-256(domain + clientId + ":" + clientSecret)`). */
export const PHONE_PROOF_DOMAIN = "helm-phone-proof:v1:";
/** Domain tag for the stored/replicated merge digest (`SHA-256(domain + clientProof)`). Never stores raw `clientProof`. */
export const PHONE_MERGE_DOMAIN = "helm-phone-merge:v1:";

/** 64-character lowercase hex SHA-256 proof submitted by the phone app. */
export const ClientProofSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{64}$/i, "invalid client proof")
  .transform((v) => v.toLowerCase());

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure RFC 6234 SHA-256 hex digest over UTF-8 text (zero Node/WebCrypto dependency; works in Bun, browsers, and Hermes). */
export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

/** Computed on the phone from its per-install `(clientId, clientSecret)`. `clientSecret` never leaves the phone. */
export function computePhoneProof(clientId: string, clientSecret: string): string {
  return sha256HexSync(`${PHONE_PROOF_DOMAIN}${clientId}:${clientSecret}`);
}

/**
 * Computed by Hub and daemon from the phone's `clientProof`. Only this second-round digest is
 * stored, replicated, or returned in device lists — so reading a device list never lets another
 * caller forge `clientProof`.
 */
export function hashPhoneProof(clientProof: string): string {
  return sha256HexSync(`${PHONE_MERGE_DOMAIN}${clientProof.trim().toLowerCase()}`);
}

/** What a computer shows its Hub to prove it is the same one after signing in with a new key. The Hub keeps only a digest of it. */
export function computerProof(podId: string, localSecret: string): string {
  return sha256HexSync(`helm-computer-proof:v1:${podId}:${localSecret}`);
}
