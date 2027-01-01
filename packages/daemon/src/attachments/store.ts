import { ulid, type Attachment } from "@helm/protocol";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Largest file `POST /api/attachments/upload` accepts. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const ATTACHMENT_ID_PREFIX = "att_";
const ID_PATTERN = /^[a-zA-Z0-9_-]{8,80}$/;
const EXTENSION = /^[a-z0-9]{1,10}$/;
const MIME_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;
const DEFAULT_MIME = "application/octet-stream";
const URL_PATH = /^\/api\/attachments\/([^/?#]+)$/;

/** Extensions for pasted / unnamed files, by MIME type. */
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg", "image/heic": "heic",
  "application/pdf": "pdf", "application/json": "json", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "text/html": "html",
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/webm": "webm", "video/mp4": "mp4", "video/webm": "webm",
};

export class AttachmentTooLargeError extends Error {
  constructor(readonly maxBytes = MAX_ATTACHMENT_BYTES) {
    super(`File is too large: attachments can be at most ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    this.name = "AttachmentTooLargeError";
  }
}

/** An attachment's file on this machine. */
export interface ResolvedAttachment {
  path: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export type AttachmentResolver = (attachment: Attachment) => ResolvedAttachment | undefined;

export const isAttachmentId = (id: string): boolean => id.startsWith(ATTACHMENT_ID_PREFIX) && ID_PATTERN.test(id);

/** A display-safe base name: no directories, control characters or leading dots. */
export function sanitizeAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  // Control, bidi-override and line/paragraph separator characters would garble prompts, headers and the UI.
  const clean = base.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  if (clean.length <= 160) return clean;
  const ext = extname(clean).slice(0, 12);
  return `${clean.slice(0, 160 - ext.length)}${ext}`;
}

/** The declared MIME type without parameters, else one inferred from the file extension. */
export function attachmentMimeType(name: string, declared?: string): string {
  const given = (declared ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (MIME_TYPE.test(given) && given !== DEFAULT_MIME) return given;
  return extname(name) ? Bun.file(name).type.split(";", 1)[0]!.trim().toLowerCase() || DEFAULT_MIME : DEFAULT_MIME;
}

/** The id of a file that was uploaded to a pod, from the attachment that names it. */
export function uploadedAttachmentId(attachment: Pick<Attachment, "url">): string | undefined {
  if (!attachment.url) return undefined;
  try {
    const url = new URL(attachment.url, "http://pod.invalid");
    const id = url.protocol === "http:" || url.protocol === "https:" ? URL_PATH.exec(url.pathname)?.[1] : undefined;
    return id && isAttachmentId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Pod-local chat uploads: `<dir>/<id>.<ext>` next to `<dir>/<id>.meta.json`. */
export class AttachmentStore {
  constructor(readonly dir: string, private readonly maxBytes = MAX_ATTACHMENT_BYTES) {}

  save(input: { bytes: Uint8Array; name: string; mimeType?: string }): Attachment {
    return this.saveById(`${ATTACHMENT_ID_PREFIX}${ulid()}`, input);
  }

  /**
   * Save under a caller-chosen valid attachment id (e.g. content-addressed `att_ui_<sha256>`).
   * Idempotent when that id is already stored on disk.
   */
  saveById(id: string, input: { bytes: Uint8Array; name: string; mimeType?: string }): Attachment {
    if (!isAttachmentId(id)) throw new Error(`Invalid attachment id "${id}".`);
    if (!input.bytes.byteLength) throw new Error("The file is empty.");
    if (input.bytes.byteLength > this.maxBytes) throw new AttachmentTooLargeError(this.maxBytes);
    const existing = this.get(id);
    if (existing) {
      return {
        id,
        kind: existing.mimeType.startsWith("image/") ? "image" : "file",
        name: existing.name,
        mimeType: existing.mimeType,
        url: `/api/attachments/${id}`,
        sizeBytes: existing.sizeBytes ?? input.bytes.byteLength,
      };
    }
    const given = sanitizeAttachmentName(input.name);
    const mimeType = attachmentMimeType(given, input.mimeType);
    const givenExt = extname(given).slice(1).toLowerCase();
    const ext = EXTENSION.test(givenExt) ? givenExt : EXT_BY_MIME[mimeType] ?? "bin";
    const name = given || `attachment.${ext}`;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = `${id}.${ext}`;
    this.write(file, input.bytes);
    try {
      // Metadata lands last: an attachment exists only once both files are complete.
      this.write(`${id}.meta.json`, JSON.stringify({ id, file, name, mimeType, sizeBytes: input.bytes.byteLength, createdAt: new Date().toISOString() }));
    } catch (e) {
      rmSync(join(this.dir, file), { force: true });
      throw e;
    }
    return { id, kind: mimeType.startsWith("image/") ? "image" : "file", name, mimeType, url: `/api/attachments/${id}`, sizeBytes: input.bytes.byteLength };
  }

  /** Saves a copy of a file on this machine. */
  saveFile(path: string): Attachment {
    if (!isAbsolute(path)) throw new Error(`"${path}" is not a full path.`);
    const stat = statSync(path);
    // Reading a named pipe would hold up all of helmd, and some devices never end.
    if (!stat.isFile()) throw new Error(`"${path}" is not a file.`);
    if (stat.size > this.maxBytes) throw new AttachmentTooLargeError(this.maxBytes);
    return this.save({ bytes: readFileSync(path), name: basename(path) });
  }

  get(id: string): ResolvedAttachment | undefined {
    if (!isAttachmentId(id)) return undefined;
    try {
      const meta = JSON.parse(readFileSync(join(this.dir, `${id}.meta.json`), "utf8")) as { file?: unknown; name?: unknown; mimeType?: unknown };
      const file = String(meta.file);
      // The metadata never decides which directory is read.
      if (!file.startsWith(`${id}.`) || !EXTENSION.test(file.slice(id.length + 1))) return undefined;
      const path = join(this.dir, file);
      const stat = statSync(path);
      if (!stat.isFile()) return undefined;
      return { path, name: String(meta.name ?? file), mimeType: String(meta.mimeType ?? DEFAULT_MIME), sizeBytes: stat.size };
    } catch {
      return undefined;
    }
  }

  /** The local file behind an uploaded attachment, or a `file://` one (Point & Ask screenshots). */
  resolve(attachment: Attachment): ResolvedAttachment | undefined {
    const raw = attachment.url;
    if (!raw) return undefined;
    try {
      const url = new URL(raw, "http://pod.invalid");
      if (url.protocol === "file:") {
        const path = fileURLToPath(url);
        const stat = statSync(path);
        return stat.isFile() ? { path, name: attachment.name, mimeType: attachmentMimeType(path, attachment.mimeType), sizeBytes: stat.size } : undefined;
      }
      const id = uploadedAttachmentId(attachment);
      return id ? this.get(id) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Delete the whole store (temporary stores of in-memory pods only). */
  destroy(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  private write(file: string, data: Uint8Array | string): void {
    const path = join(this.dir, file);
    const tmp = `${path}.tmp`;
    try {
      writeFileSync(tmp, data, { mode: 0o600 });
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}

/** Types a browser can show without running anything from the file. */
const INLINE_TYPE = /^(?:image\/(?!svg)|audio\/|video\/|application\/(?:pdf|json)$|text\/(?!html|javascript|ecmascript|xml|xsl))/;

/** Response headers for a stored file: scriptable or unknown types always download. */
export function attachmentHeaders(file: Pick<ResolvedAttachment, "name" | "mimeType">): Record<string, string> {
  const ascii = file.name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(file.name.replace(/\p{Surrogate}/gu, "_")).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return {
    "content-type": file.mimeType.startsWith("text/") ? `${file.mimeType}; charset=utf-8` : file.mimeType,
    "content-disposition": `${INLINE_TYPE.test(file.mimeType) ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=86400",
  };
}
