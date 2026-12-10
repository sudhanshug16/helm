/**
 * Electron-free image sniffing + ICO unpacking for Web App icons.
 *
 * Electron's `nativeImage.createFromBuffer` only reliably decodes PNG/JPEG on every platform,
 * so `/favicon.ico` files are unpacked here (embedded PNG frames are used directly, 32bpp BMP frames
 * are converted to a BGRA bitmap). Everything else (SVG, WebP, GIF, exotic ICO frames) is handed to a
 * Chromium rasterizer by the caller.
 */

export type ImageKind = "png" | "jpeg" | "gif" | "webp" | "ico" | "svg" | "bmp" | "unknown";

export function sniffImageKind(buf: Uint8Array, contentType?: string): ImageKind {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "gif";
  if (buf.length >= 12 && ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 4) === "WEBP") return "webp";
  if (buf.length >= 6 && buf[0] === 0 && buf[1] === 0 && (buf[2] === 1 || buf[2] === 2) && buf[3] === 0) return "ico";
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "bmp";
  const type = (contentType ?? "").toLowerCase();
  const head = ascii(buf, 0, Math.min(buf.length, 1024)).toLowerCase();
  if (type.includes("svg") || head.includes("<svg")) return "svg";
  return "unknown";
}

function ascii(buf: Uint8Array, start: number, len: number): string {
  let out = "";
  for (let i = start; i < start + len && i < buf.length; i++) out += String.fromCharCode(buf[i]!);
  return out;
}

export type IcoFrame =
  | { kind: "png"; width: number; height: number; data: Uint8Array }
  | { kind: "bgra"; width: number; height: number; data: Uint8Array };

/** Pick the largest usable frame of an ICO/CUR file. Returns `undefined` when no frame can be decoded here. */
export function decodeIco(buf: Uint8Array): IcoFrame | undefined {
  if (sniffImageKind(buf) !== "ico") return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = view.getUint16(4, true);
  if (count === 0 || buf.length < 6 + count * 16) return undefined;

  const entries: { width: number; height: number; bpp: number; size: number; offset: number }[] = [];
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 16;
    entries.push({
      width: buf[at] || 256,
      height: buf[at + 1] || 256,
      bpp: view.getUint16(at + 6, true),
      size: view.getUint32(at + 8, true),
      offset: view.getUint32(at + 12, true),
    });
  }
  entries.sort((a, b) => b.width * b.height - a.width * a.height || b.bpp - a.bpp);

  for (const entry of entries) {
    if (entry.offset + entry.size > buf.length || entry.size < 8) continue;
    const data = buf.subarray(entry.offset, entry.offset + entry.size);
    if (sniffImageKind(data) === "png") {
      return { kind: "png", width: entry.width, height: entry.height, data };
    }
    const bmp = decodeIcoBmpFrame(data);
    if (bmp) return bmp;
  }
  return undefined;
}

/** Decode a 32bpp BITMAPINFOHEADER DIB frame (with AND mask) into a top-down BGRA bitmap. */
function decodeIcoBmpFrame(data: Uint8Array): IcoFrame | undefined {
  if (data.length < 40) return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const headerSize = view.getUint32(0, true);
  const width = view.getInt32(4, true);
  const height = Math.abs(view.getInt32(8, true)) / 2;
  const bpp = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  if (headerSize < 40 || bpp !== 32 || compression !== 0 || width <= 0 || width > 512 || height <= 0 || height > 512) return undefined;

  const stride = width * 4;
  const pixelStart = headerSize;
  const maskStride = Math.ceil(width / 32) * 4;
  const maskStart = pixelStart + stride * height;
  if (maskStart > data.length) return undefined;
  const hasMask = maskStart + maskStride * height <= data.length;

  const out = new Uint8Array(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const srcRow = pixelStart + (height - 1 - y) * stride;
    out.set(data.subarray(srcRow, srcRow + stride), y * stride);
    for (let x = 0; x < width; x++) if (out[y * stride + x * 4 + 3] !== 0) anyAlpha = true;
  }
  if (!anyAlpha) {
    // Legacy icons leave alpha at 0 and rely on the 1bpp AND mask for transparency.
    for (let y = 0; y < height; y++) {
      const maskRow = maskStart + (height - 1 - y) * maskStride;
      for (let x = 0; x < width; x++) {
        const transparent = hasMask && ((data[maskRow + (x >> 3)]! >> (7 - (x & 7))) & 1) === 1;
        out[y * stride + x * 4 + 3] = transparent ? 0 : 255;
      }
    }
  }
  return { kind: "bgra", width, height, data: out };
}

/** Parse a `data:` URL into bytes + MIME type (base64 or percent-encoded payloads). */
export function decodeDataUrl(url: string): { mime: string; bytes: Uint8Array } | undefined {
  const match = /^data:([^;,]*)((?:;[^;,]*)*?),(.*)$/is.exec(url);
  if (!match) return undefined;
  const mime = (match[1] || "text/plain").toLowerCase();
  const isBase64 = /;base64/i.test(match[2] ?? "");
  try {
    const bytes = isBase64
      ? Uint8Array.from(Buffer.from(match[3]!, "base64"))
      : new TextEncoder().encode(decodeURIComponent(match[3]!));
    return { mime, bytes };
  } catch {
    return undefined;
  }
}

/** Notification icon edge length: 128px for crisp sources, 64px for small favicons (avoids blurry 8× upscales). */
export function notificationIconSize(width: number, height: number): number {
  return Math.max(width, height) >= 96 ? 128 : 64;
}
