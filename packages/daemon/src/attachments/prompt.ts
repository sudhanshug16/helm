import type { Attachment, ThreadMessage } from "@helm/protocol";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { AttachmentResolver } from "./store";

export type { AttachmentResolver } from "./store";

/** Image formats every supported vision model takes. */
const RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** Longest inline text (a `text` snippet, or a text file for models that cannot open files). */
export const MAX_INLINE_TEXT_BYTES = 32 * 1024;
/** Images sent with one prompt, newest first (providers get much stricter about dimensions beyond 20). */
export const MAX_PROMPT_IMAGES = 20;
/** Direct API: 10 MB base64 per image, 8000 px per side, and room for the rest of the request. */
export const DIRECT_IMAGE_MAX_BYTES = 7 * 1024 * 1024;
const DIRECT_TOTAL_IMAGE_BYTES = 14 * 1024 * 1024;
const DIRECT_TOTAL_TEXT_BYTES = 128 * 1024;
const DIRECT_IMAGE_MAX_SIDE = 8000;

const TEXT_TYPE = /^(?:text\/|application\/(?:json|xml|yaml|x-yaml|toml|javascript|typescript|x-sh|sql|x-ndjson|[a-z.+-]+\+(?:json|xml))$|image\/svg\+xml$)/;
/** Source files whose MIME type is wrong or unknown (browsers call `.ts` a video). */
const TEXT_EXTENSION = /\.(?:txt|md|mdx|csv|tsv|log|json|jsonl|ya?ml|toml|ini|conf|env|xml|html?|css|scss|[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|sql|graphql|proto|diff|patch|svg|vue|svelte|tf|dockerfile)$/i;

export const hasAttachments = (m: { attachments?: readonly unknown[] }): boolean => (m.attachments?.length ?? 0) > 0;
/** A message the model has something to read in: text, or only attachments. */
export const hasPromptContent = (m: { content: string; attachments?: readonly unknown[] }): boolean => !!m.content.trim() || hasAttachments(m);

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const quoted = (name: string): string => JSON.stringify(name.replace(/\s+/g, " ").trim());

/** One line per attachment: what it is and where the agent can read it. */
export function formatMessageAttachments(attachments: readonly Attachment[], resolve?: AttachmentResolver): string {
  return attachments.map((a) => {
    const file = resolve?.(a);
    const mimeType = file?.mimeType ?? a.mimeType;
    const size = file?.sizeBytes ?? a.sizeBytes;
    const facts = [mimeType, size === undefined ? undefined : formatSize(size)].filter(Boolean).join(", ");
    const head = `Attached ${a.kind} ${quoted(a.name)}${facts ? ` (${facts})` : ""}`;
    if (file) return `[${head} saved at: ${file.path}]`;
    if (a.text) {
      const cut = a.text.length > MAX_INLINE_TEXT_BYTES;
      return `[${head}]\n${a.text.slice(0, MAX_INLINE_TEXT_BYTES)}${cut ? "\n…[truncated]" : ""}\n[End of ${quoted(a.name)}]`;
    }
    if (a.url && /^https?:/i.test(a.url) && !/\/api\/attachments\//.test(a.url)) return `[${head}: ${a.url}]`;
    if (a.url?.startsWith("data:")) return `[${head}, sent inline]`;
    return `[${head}: the file is not available on this pod]`;
  }).join("\n");
}

/** A transcript line's text followed by its attachment list. */
export function withAttachments(m: Pick<ThreadMessage, "content"> & { attachments?: Attachment[] }, resolve?: AttachmentResolver): string {
  if (!m.attachments?.length) return m.content;
  const list = formatMessageAttachments(m.attachments, resolve);
  return m.content.trim() ? `${m.content}\n${list}` : list;
}

/** The raster format of `bytes` from its signature: a wrong extension or MIME type would make providers reject the request. */
function sniffRaster(bytes: Uint8Array): string | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/** Pixel size from the file header; `undefined` when it cannot be read. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    switch (sniffRaster(bytes)) {
      case "image/png": return { width: view.getUint32(16), height: view.getUint32(20) };
      case "image/gif": return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
      case "image/webp": {
        const chunk = String.fromCharCode(...bytes.subarray(12, 16));
        if (chunk === "VP8X") return { width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(26, true) >>> 8) };
        if (chunk === "VP8L") {
          const bits = view.getUint32(21, true);
          return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
        }
        return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      }
      case "image/jpeg":
        for (let at = 2; at < bytes.length;) {
          const marker = view.getUint8(at + 1);
          if (view.getUint8(at) !== 0xff) return undefined;
          if (marker === 0xff) { at++; continue; }
          // Start-of-frame segments carry the size (C4, C8 and CC are other tables).
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
          at += 2 + view.getUint16(at + 2);
        }
    }
  } catch { /* Truncated header. */ }
  return undefined;
}

const couldBeRaster = (a: Attachment, mimeType: string | undefined): boolean =>
  RASTER_TYPES.has(mimeType ?? "") || (!mimeType && (a.kind === "image" || a.kind === "screenshot"));

function readRaster(a: Attachment, resolve: AttachmentResolver | undefined, maxBytes: number): { mimeType: string; bytes: Uint8Array } | undefined {
  try {
    const file = resolve?.(a);
    let bytes: Uint8Array | undefined;
    if (file) {
      if (couldBeRaster(a, file.mimeType) && statSync(file.path).size <= maxBytes) bytes = readFileSync(file.path);
    } else {
      const inline = /^data:(image\/[a-z+.-]+);base64,/i.exec(a.url ?? "");
      if (inline && couldBeRaster(a, inline[1]!.toLowerCase()) && a.url!.length * 0.75 <= maxBytes) bytes = Buffer.from(a.url!.slice(inline[0].length), "base64");
    }
    const mimeType = bytes && bytes.byteLength <= maxBytes ? sniffRaster(bytes) : undefined;
    return bytes && mimeType ? { mimeType, bytes } : undefined;
  } catch {
    return undefined;
  }
}

/** Base64 of an attached PNG / JPEG / WebP / GIF, or `undefined` when it isn't one, is missing or exceeds `maxBytes`. */
export function readImageBase64(attachment: Attachment, resolve?: AttachmentResolver, maxBytes = 10 * 1024 * 1024): { mimeType: string; data: string } | undefined {
  const image = readRaster(attachment, resolve, maxBytes);
  return image && { mimeType: image.mimeType, data: Buffer.from(image.bytes).toString("base64") };
}

/** Every attachment of `messages`, oldest first. */
const attachmentsOf = (messages: readonly { attachments?: Attachment[] }[]): Attachment[] => messages.flatMap((m) => m.attachments ?? []);

/** The newest `MAX_PROMPT_IMAGES` images `read` accepts, in message order. */
function newestImages<T>(messages: readonly { attachments?: Attachment[] }[], read: (a: Attachment) => T | undefined): T[] {
  const out: T[] = [];
  for (const a of attachmentsOf(messages).reverse()) {
    if (out.length >= MAX_PROMPT_IMAGES) break;
    const image = read(a);
    if (image !== undefined) out.push(image);
  }
  return out.reverse();
}

/** Base64 images attached to a turn's messages (ACP `image` content blocks). */
export function promptImages(messages: readonly { attachments?: Attachment[] }[], resolve?: AttachmentResolver): { mimeType: string; data: string }[] {
  return newestImages(messages, (a) => readImageBase64(a, resolve));
}

/** Local paths of the images attached to a turn's messages (Codex `localImage` inputs). */
export function promptImagePaths(messages: readonly { attachments?: Attachment[] }[], resolve?: AttachmentResolver): string[] {
  return newestImages(messages, (a) => {
    const file = resolve?.(a);
    if (!file || !couldBeRaster(a, file.mimeType)) return undefined;
    try {
      const fd = openSync(file.path, "r");
      try {
        const head = new Uint8Array(16);
        readSync(fd, head, 0, head.length, 0);
        return sniffRaster(head) ? file.path : undefined;
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  });
}

/** The first `MAX_INLINE_TEXT_BYTES` of an attached UTF-8 text file. */
function readText(a: Attachment, resolve: AttachmentResolver | undefined): { text: string; truncated: boolean } | undefined {
  const file = resolve?.(a);
  if (!file || !(TEXT_TYPE.test(file.mimeType) || TEXT_EXTENSION.test(file.name))) return undefined;
  try {
    const fd = openSync(file.path, "r");
    try {
      const buffer = new Uint8Array(MAX_INLINE_TEXT_BYTES + 1);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      const truncated = read > MAX_INLINE_TEXT_BYTES;
      // `stream` tolerates a character cut in half at the limit; anything else that isn't UTF-8 throws.
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, Math.min(read, MAX_INLINE_TEXT_BYTES)), { stream: truncated });
      return text.includes("\0") ? undefined : { text, truncated };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export type InlineAttachment = { type: "image"; mimeType: string; data: string } | { type: "text"; text: string };

/**
 * What a direct-API model, which cannot open local files, gets inline: images and text files within the
 * provider limits, newest messages first. A request over those limits would fail on every later turn too,
 * because the whole history is sent again.
 */
export function inlineAttachments(messages: readonly { attachments?: Attachment[] }[], resolve?: AttachmentResolver): Map<Attachment, InlineAttachment> {
  const out = new Map<Attachment, InlineAttachment>();
  let images = 0;
  let imageBytes = 0;
  let textBytes = 0;
  for (const a of attachmentsOf(messages).reverse()) {
    const image = images < MAX_PROMPT_IMAGES ? readRaster(a, resolve, Math.min(DIRECT_IMAGE_MAX_BYTES, DIRECT_TOTAL_IMAGE_BYTES - imageBytes)) : undefined;
    if (image) {
      const size = imageDimensions(image.bytes);
      if (size && Math.max(size.width, size.height) > DIRECT_IMAGE_MAX_SIDE) continue;
      images++;
      imageBytes += image.bytes.byteLength;
      out.set(a, { type: "image", mimeType: image.mimeType, data: Buffer.from(image.bytes).toString("base64") });
      continue;
    }
    const file = textBytes < DIRECT_TOTAL_TEXT_BYTES ? readText(a, resolve) : undefined;
    if (!file) continue;
    textBytes += Buffer.byteLength(file.text);
    out.set(a, { type: "text", text: `[Contents of ${quoted(a.name)}]\n${file.text}${file.truncated ? "\n…[truncated]" : ""}\n[End of ${quoted(a.name)}]` });
  }
  return out;
}
