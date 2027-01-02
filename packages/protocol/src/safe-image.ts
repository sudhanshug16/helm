/**
 * Single safe-image validator used across Hub, Hub dashboard, Desktop, and Mobile.
 *
 * Rules:
 * - Only PNG, JPEG, and WebP verified by their real magic bytes (never SVG, GIF, HTML, or text).
 * - Strict size limits (`MAX_APPROVAL_IMAGE_BYTES`, `MAX_COMPANY_ICON_BYTES`).
 * - Stored private approval/app pictures are addressed through `/api/images/<64-hex-sha256>`.
 * - The public company profile icon (shown on `/join`) has its own address `/api/public/company-icon/<64-hex-sha256>`.
 * - Pure TypeScript with zero `node:` imports so browsers, React Native, Daemon, and Hub share it.
 */

export type SafeImageMime = "image/png" | "image/jpeg" | "image/webp";

export const MAX_APPROVAL_IMAGE_BYTES = 512 * 1024;
export const MAX_COMPANY_ICON_BYTES = 64 * 1024;

export const HUB_IMAGE_BLOB_PATH_PREFIX = "/api/images/";
export const HUB_IMAGE_BLOB_PATH_RE = /^\/api\/images\/[0-9a-f]{64}$/;

export const HUB_COMPANY_ICON_PATH_PREFIX = "/api/public/company-icon/";
export const HUB_COMPANY_ICON_PATH_RE = /^\/api\/public\/company-icon\/[0-9a-f]{64}$/;

export function hubImageBlobPath(sha256: string): string {
  return `${HUB_IMAGE_BLOB_PATH_PREFIX}${sha256.toLowerCase()}`;
}

export function extractHubImageHash(path: string): string | null {
  const s = path.trim();
  if (!HUB_IMAGE_BLOB_PATH_RE.test(s)) return null;
  return s.slice(HUB_IMAGE_BLOB_PATH_PREFIX.length);
}

export function hubCompanyIconPath(sha256: string): string {
  return `${HUB_COMPANY_ICON_PATH_PREFIX}${sha256.toLowerCase()}`;
}

export function extractHubCompanyIconHash(path: string): string | null {
  const s = path.trim();
  if (!HUB_COMPANY_ICON_PATH_RE.test(s)) return null;
  return s.slice(HUB_COMPANY_ICON_PATH_PREFIX.length);
}

/** Detect PNG, JPEG, or WebP strictly from real magic bytes. */
export function detectSafeImageMime(bytes: Uint8Array): SafeImageMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const map = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i++) {
    map[BASE64_CHARS.charCodeAt(i)] = i;
  }
  return map;
})();

function decodeBase64Strict(b64: string, maxBytes: number): Uint8Array | null {
  if (!b64 || b64.length % 4 !== 0) return null;
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const outLen = (b64.length / 4) * 3 - pad;
  if (outLen <= 0 || outLen > maxBytes) return null;

  const out = new Uint8Array(outLen);
  let outIdx = 0;
  const limit = b64.length;
  for (let i = 0; i < limit; i += 4) {
    const c0 = b64.charCodeAt(i);
    const c1 = b64.charCodeAt(i + 1);
    const c2 = b64.charCodeAt(i + 2);
    const c3 = b64.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = BASE64_LOOKUP[c0]!;
    const v1 = BASE64_LOOKUP[c1]!;
    const isLast = i + 4 === limit;
    const v2 = c2 === 61 && isLast && pad >= 1 ? 0 : BASE64_LOOKUP[c2]!;
    const v3 = c3 === 61 && isLast && pad >= 1 ? 0 : BASE64_LOOKUP[c3]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    if (c2 === 61 && c3 !== 61) return null;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

const DATA_IMAGE_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;

/**
 * Decode and validate a base64 `data:image/...` URI strictly by its real PNG/JPEG/WebP
 * bytes and byte-size limit. Returns `null` for SVG, GIF, HTML, oversized images, or
 * mismatched magic bytes.
 */
export function decodeSafeRasterImageDataUri(
  raw: unknown,
  opts: { maxBytes?: number } = {},
): { mime: SafeImageMime; bytes: Uint8Array } | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  const maxBytes = opts.maxBytes ?? MAX_APPROVAL_IMAGE_BYTES;
  // Base64 expands bytes by 4/3 plus header; fail fast before decoding huge strings.
  if (s.length > Math.ceil((maxBytes * 4) / 3) + 64) return null;
  const match = DATA_IMAGE_URI_RE.exec(s);
  if (!match) return null;
  const declared = match[1]!.toLowerCase();
  const expectedMime: SafeImageMime =
    declared === "png" ? "image/png" : declared === "webp" ? "image/webp" : "image/jpeg";
  const bytes = decodeBase64Strict(match[2]!, maxBytes);
  if (!bytes) return null;
  const actualMime = detectSafeImageMime(bytes);
  if (!actualMime || actualMime !== expectedMime) return null;
  return { mime: actualMime, bytes };
}

/**
 * One safe-image function for every page (Hub dashboard, join page, Desktop, Mobile).
 * Allows ONLY:
 * - Content-addressed Hub image blob addresses `/api/images/<64-hex-sha256>` (authenticated)
 * - The public company icon address `/api/public/company-icon/<64-hex-sha256>`
 * - A validated PNG, JPEG, or WebP `data:image/...;base64,...` URI whose real bytes match
 *   and fit within `maxBytes`.
 *
 * Rejects SVG, GIF, external URLs, `javascript:`, and every other `/api/...` path.
 */
export function safeImageSrc(
  src: unknown,
  opts: { maxBytes?: number; baseUrl?: string } = {},
): string {
  if (typeof src !== "string") return "";
  const s = src.trim();
  if (!s) return "";
  if (HUB_IMAGE_BLOB_PATH_RE.test(s) || HUB_COMPANY_ICON_PATH_RE.test(s)) {
    const base = opts.baseUrl?.trim().replace(/\/+$/, "");
    return base ? `${base}${s}` : s;
  }
  if (s.startsWith("data:")) {
    return decodeSafeRasterImageDataUri(s, opts) ? s : "";
  }
  return "";
}
