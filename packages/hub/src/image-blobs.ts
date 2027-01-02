import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  MAX_APPROVAL_IMAGE_BYTES,
  decodeSafeRasterImageDataUri,
  detectSafeImageMime,
  hubImageBlobPath,
  type SafeImageMime,
} from "@helm/protocol";
import type { HubContext } from "./context";

/**
 * Content-addressed raster image store for Hub pictures (approval screenshots
 * and company icons).
 *
 * Only real PNG, JPEG, or WebP bytes (checked by magic bytes + byte size limit)
 * are stored under `<dataDir>/image-blobs/<aa>/<sha256>` and addressed solely
 * via `/api/images/<64-hex-sha256>`.
 */

const HASH_RE = /^[0-9a-f]{64}$/;

function blobPathFor(dataDir: string, sha256: string): string {
  return join(dataDir, "image-blobs", sha256.slice(0, 2), sha256);
}

/**
 * Validate `raw` as a real PNG/JPEG/WebP data URI within `maxBytes`, persist the
 * raw bytes atomically by SHA-256 hash, and return its canonical `/api/images/<sha256>` path.
 * Returns `null` if `raw` is not a valid safe raster image (e.g. SVG, GIF, URL, or oversized).
 */
export function storeSafeImageBlob(
  ctx: Pick<HubContext, "dataDir">,
  raw: unknown,
  maxBytes = MAX_APPROVAL_IMAGE_BYTES,
): { hash: string; path: string; mime: SafeImageMime; sizeBytes: number } | null {
  const decoded = decodeSafeRasterImageDataUri(raw, { maxBytes });
  if (!decoded) return null;
  const hash = createHash("sha256").update(decoded.bytes).digest("hex");
  const dest = blobPathFor(ctx.dataDir, hash);
  const existingValid = existsSync(dest) && readSafeImageBlob(ctx, hash) !== null;
  if (!existingValid) {
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, decoded.bytes, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, dest);
    } finally {
      if (existsSync(tmp)) rmSync(tmp, { force: true });
    }
  }
  return { hash, path: hubImageBlobPath(hash), mime: decoded.mime, sizeBytes: decoded.bytes.byteLength };
}

/**
 * Read a stored image blob by its 64-hex SHA-256 hash and re-verify its real
 * PNG/JPEG/WebP magic bytes before serving.
 */
export function readSafeImageBlob(
  ctx: Pick<HubContext, "dataDir">,
  rawHash: string,
): { bytes: Uint8Array; mime: SafeImageMime } | null {
  const hash = rawHash.trim().toLowerCase();
  if (!HASH_RE.test(hash)) return null;
  const diskPath = blobPathFor(ctx.dataDir, hash);
  if (!existsSync(diskPath)) return null;
  const buf = readFileSync(diskPath);
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const mime = detectSafeImageMime(bytes);
  if (!mime) return null;
  return { bytes, mime };
}
