import { parseChatDebugUri } from "./debug-chat";
import { parseHubJoinLink } from "./hub-join";
import { hasBidiControls, isLocalOrPrivateHost, parseIpv4Octets, stripBidiControls } from "./text-safety";

export { hasBidiControls, isLocalOrPrivateHost, stripBidiControls };

/* ------------------------------------------------------------------------ */
/* Constants                                                                */
/* ------------------------------------------------------------------------ */

/** F1b: Maximum decoded size for inline `data:image/*` payloads (2 MB). */
export const MAX_DATA_IMAGE_BYTES = 2 * 1024 * 1024;
/** F1b: Maximum width or height in pixels for inline `data:image/*` payloads. */
export const MAX_DATA_IMAGE_PX = 4096;

/** Upper bound on base64 characters that can decode to <= MAX_DATA_IMAGE_BYTES. */
const MAX_DATA_IMAGE_BASE64_CHARS = Math.ceil((MAX_DATA_IMAGE_BYTES * 4) / 3) + 4;

// eslint-disable-next-line no-control-regex
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

const SAFE_WEB_LINK = /^(https?:\/\/[^\s]+|mailto:[^\s]+|tel:[+\d][\d\s().-]*)$/i;
const SAFE_SLACK_LINK = /^slack:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/i;
const SAFE_POD_RELATIVE_IMAGE = /^\/api\/(?:attachments|files)\/[A-Za-z0-9._~/%-]+(?:\?[^\s#]*)?$/;
const DATA_IMAGE_HEADER_RE = /^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,([A-Za-z0-9+/=]+)$/i;

/** File extensions that look like `name.ext` rather than domain names when checking spoofed link labels. */
const NON_DOMAIN_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "md", "mdx", "json", "jsonc", "jsonl",
  "yml", "yaml", "toml", "ini", "cfg", "conf", "env", "lock", "log", "txt", "csv", "tsv",
  "xml", "html", "htm", "css", "scss", "less", "svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
  "apk", "aab", "ipa", "dmg", "pkg", "deb", "rpm", "exe", "msi", "dll", "so", "dylib", "wasm",
  "py", "rb", "go", "rs", "kt", "kts", "java", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "sql",
  "mp3", "mp4", "m4a", "wav", "ogg", "webm", "mov", "avi", "mkv", "ttf", "otf", "woff", "woff2",
  "map", "bak", "tmp", "patch", "diff", "pem", "key", "crt", "cer", "p12", "pub", "db", "sqlite",
]);

/* ------------------------------------------------------------------------ */
/* F2a: CommonMark §4.5 fenced code blocks & §5.1/§5.2 container tracking   */
/* ------------------------------------------------------------------------ */

export interface FenceOpen {
  readonly indent: number;
  readonly char: "`" | "~";
  readonly len: number;
  readonly marker: string;
  readonly info: string;
  readonly lang: string;
}

const BACKTICK_FENCE_OPEN_RE = /^( {0,3})(`{3,})([^`]*)$/;
const TILDE_FENCE_OPEN_RE = /^( {0,3})(~{3,})(.*)$/;

/**
 * Matches a CommonMark §4.5 opening code fence:
 * - 0..3 leading spaces (tabs count as 4 columns and are indented code, not fences)
 * - 3+ backticks (info string may contain spaces/quotes, but NO backticks)
 * - OR 3+ tildes (info string may contain any characters)
 */
export function matchFenceOpen(line: string): FenceOpen | null {
  const bt = BACKTICK_FENCE_OPEN_RE.exec(line);
  if (bt) {
    const indent = bt[1]!.length;
    const marker = bt[2]!;
    const info = bt[3]!.trim();
    const lang = info ? (info.split(/\s+/, 1)[0] ?? "") : "";
    return { indent, char: "`", len: marker.length, marker, info, lang };
  }
  const tilde = TILDE_FENCE_OPEN_RE.exec(line);
  if (tilde) {
    const indent = tilde[1]!.length;
    const marker = tilde[2]!;
    const info = tilde[3]!.trim();
    const lang = info ? (info.split(/\s+/, 1)[0] ?? "") : "";
    return { indent, char: "~", len: marker.length, marker, info, lang };
  }
  return null;
}

/**
 * Matches a CommonMark §4.5 closing code fence:
 * - 0..3 leading spaces
 * - same fence character repeated at least `open.len` times
 * - optional spaces/tabs only until end of line
 */
export function isFenceClose(line: string, open: Pick<FenceOpen, "char" | "len">): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  if (i >= line.length || line[i] !== open.char) return false;
  let count = 0;
  while (i < line.length && line[i] === open.char) {
    count++;
    i++;
  }
  if (count < open.len) return false;
  while (i < line.length) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t") return false;
    i++;
  }
  return true;
}

/** Strips up to `indent` leading spaces from a fenced code content line (CommonMark §4.5). */
export function stripFenceIndent(line: string, indent: number): string {
  if (indent <= 0) return line;
  let i = 0;
  while (i < indent && i < line.length && line[i] === " ") i++;
  return line.slice(i);
}

/** Matches one level of CommonMark §5.1 blockquote marker (`0..3` spaces + `>` + optional 1 space/tab). */
export function stripOneBlockquoteMarker(line: string): { prefix: string; rest: string } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  if (line[i] !== ">") return null;
  i++;
  if (line[i] === " ") i++;
  else if (line[i] === "\t") {
    // Tab after `>` expands to 3 remaining spaces (column 4), leaving 2 spaces in content.
    return { prefix: line.slice(0, i), rest: `  ${line.slice(i + 1)}` };
  }
  return { prefix: line.slice(0, i), rest: line.slice(i) };
}

export interface ListItemMatch {
  readonly ordered: boolean;
  readonly start: number;
  readonly marker: string;
  readonly contentIndent: number;
  readonly rest: string;
}

/** Matches a CommonMark §5.2 list item marker and computes its exact content indentation column. */
export function matchListItemStart(line: string): ListItemMatch | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  const lead = i;
  if (i >= line.length) return null;

  let ordered = false;
  let start = 1;
  let marker = "";

  const ch = line[i]!;
  if (ch === "-" || ch === "*" || ch === "+") {
    marker = ch;
    i++;
  } else if (ch >= "0" && ch <= "9") {
    const numStart = i;
    while (i < line.length && line[i]! >= "0" && line[i]! <= "9" && i - numStart < 9) i++;
    const delim = line[i];
    if (delim !== "." && delim !== ")") return null;
    ordered = true;
    start = Number(line.slice(numStart, i));
    marker = line.slice(numStart, i + 1);
    i++;
  } else {
    return null;
  }

  // Must be followed by at least one space/tab or end of line.
  if (i < line.length && line[i] !== " " && line[i] !== "\t") return null;

  const afterMarkerCol = lead + marker.length;
  let col = afterMarkerCol;
  let wsIdx = i;
  while (wsIdx < line.length && (line[wsIdx] === " " || line[wsIdx] === "\t")) {
    if (line[wsIdx] === "\t") col += 4 - (col % 4);
    else col += 1;
    wsIdx++;
  }

  // Empty list item (e.g. `-` or `1.` alone on a line) has content indent = marker width + 1.
  if (wsIdx >= line.length) {
    return { ordered, start, marker, contentIndent: afterMarkerCol + 1, rest: "" };
  }

  const spacesAfterMarker = col - afterMarkerCol;
  // CommonMark §5.2: 5+ spaces after marker starts an indented code block inside the item;
  // the list item's own content indent is marker width + 1, keeping the extra spaces in `rest`.
  if (spacesAfterMarker >= 5) {
    const contentIndent = afterMarkerCol + 1;
    const extraSpaces = spacesAfterMarker - 1;
    return { ordered, start, marker, contentIndent, rest: `${" ".repeat(extraSpaces)}${line.slice(wsIdx)}` };
  }

  return { ordered, start, marker, contentIndent: col, rest: line.slice(wsIdx) };
}

/**
 * Strips `requiredCols` leading whitespace columns (tab-aware, 4-column tab stops) from `line`.
 * Returns `matched: false` if a non-whitespace character appears before `requiredCols`.
 */
export function stripContainerIndent(
  line: string,
  requiredCols: number,
  startCol = 0,
): { matched: boolean; rest: string } {
  let col = startCol;
  let i = 0;
  const target = startCol + requiredCols;
  while (i < line.length && col < target) {
    const ch = line[i];
    if (ch === " ") {
      col += 1;
      i++;
    } else if (ch === "\t") {
      const nextStop = col + (4 - (col % 4));
      if (nextStop > target) {
        const remainingSpaces = nextStop - target;
        return { matched: true, rest: `${" ".repeat(remainingSpaces)}${line.slice(i + 1)}` };
      }
      col = nextStop;
      i++;
    } else {
      return { matched: false, rest: line };
    }
  }
  if (col < target) return { matched: false, rest: line };
  return { matched: true, rest: line.slice(i) };
}

type ContainerFrame =
  | { readonly kind: "quote" }
  | { readonly kind: "list_item"; readonly indent: number };

export interface ContainerScanResult {
  /** `codeLines[i]` is true when line `i` is part of any CommonMark fenced code block (including inside quotes/lists). */
  readonly codeLines: readonly boolean[];
}

/**
 * Scans lines with a CommonMark container stack (blockquotes + list items) and marks every
 * line belonging to a fenced code block (opener, body, closer), even inside nested quotes/lists.
 */
export function scanFencedCodeLines(lines: readonly string[]): ContainerScanResult {
  const codeLines: boolean[] = new Array(lines.length).fill(false);
  const stack: ContainerFrame[] = [];
  let openFence: FenceOpen | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let rest = line;
    let matchedDepth = 0;

    for (; matchedDepth < stack.length; matchedDepth++) {
      const frame = stack[matchedDepth]!;
      if (frame.kind === "quote") {
        const stripped = stripOneBlockquoteMarker(rest);
        if (!stripped) break;
        rest = stripped.rest;
      } else {
        if (!rest.trim()) {
          rest = "";
          continue;
        }
        const stripped = stripContainerIndent(rest, frame.indent);
        if (!stripped.matched) break;
        rest = stripped.rest;
      }
    }

    const allMatched = matchedDepth === stack.length;

    if (openFence !== null) {
      if (allMatched) {
        codeLines[i] = true;
        if (rest.trim() && isFenceClose(rest, openFence)) {
          openFence = null;
        }
        continue;
      }
      // Enclosing container ended -> implicitly closes the fence before this line.
      openFence = null;
    }

    if (!allMatched) {
      stack.length = matchedDepth;
    }

    if (!rest.trim()) continue;

    // Open any new nested blockquote / list-item containers on this line.
    while (rest.trim()) {
      const quote = stripOneBlockquoteMarker(rest);
      if (quote) {
        stack.push({ kind: "quote" });
        rest = quote.rest;
        continue;
      }
      // Avoid misreading a thematic break (`---`, `***`) as a list item.
      if (/^ {0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/.test(rest)) break;
      const item = matchListItemStart(rest);
      if (item) {
        stack.push({ kind: "list_item", indent: item.contentIndent });
        rest = item.rest;
        continue;
      }
      break;
    }

    const fence = matchFenceOpen(rest);
    if (fence) {
      openFence = fence;
      codeLines[i] = true;
    }
  }

  return { codeLines };
}

/* ------------------------------------------------------------------------ */
/* F1b: Base64 `data:image/*` size (2 MB) & pixel dimension (4,096 px) cap  */
/* ------------------------------------------------------------------------ */

const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
  return table;
})();

function decodeBase64Prefix(b64: string, maxBytes: number): Uint8Array | null {
  const cleanLen = b64.length;
  const maxQuartets = Math.ceil(maxBytes / 3);
  const limitChars = Math.min(cleanLen, maxQuartets * 4);
  const out = new Uint8Array(Math.min(maxBytes + 3, Math.ceil((limitChars * 3) / 4)));
  let outPos = 0;

  for (let i = 0; i + 3 < limitChars && outPos < maxBytes; i += 4) {
    const c0 = b64.charCodeAt(i);
    const c1 = b64.charCodeAt(i + 1);
    const c2 = b64.charCodeAt(i + 2);
    const c3 = b64.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = B64_LOOKUP[c0]!;
    const v1 = B64_LOOKUP[c1]!;
    if (v0 < 0 || v1 < 0) return null;
    const pad2 = c2 === 61;
    const pad3 = c3 === 61;
    const v2 = pad2 ? 0 : B64_LOOKUP[c2]!;
    const v3 = pad3 ? 0 : B64_LOOKUP[c3]!;
    if (v2 < 0 || v3 < 0) return null;

    out[outPos++] = (v0 << 2) | (v1 >> 4);
    if (!pad2 && outPos < maxBytes) out[outPos++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
    if (!pad3 && outPos < maxBytes) out[outPos++] = ((v2 & 0x03) << 6) | v3;
  }
  return out.subarray(0, outPos);
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) =>
  ((b[i]! * 0x1000000) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!)) >>> 0;
const u32le = (b: Uint8Array, i: number) =>
  (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! * 0x1000000)) >>> 0;
const ascii4 = (b: Uint8Array, i: number) =>
  String.fromCharCode(b[i]!, b[i + 1]!, b[i + 2]!, b[i + 3]!);

export type SupportedImageFormat = "png" | "jpeg" | "gif" | "webp" | "avif";

export interface InspectedImageHeader {
  readonly format: SupportedImageFormat;
  readonly width: number;
  readonly height: number;
}

const AVIF_BRANDS = new Set(["avif", "avis", "mif1", "msf1"]);

function hasAvifBrand(bytes: Uint8Array): boolean {
  if (bytes.length < 12 || ascii4(bytes, 4) !== "ftyp") return false;
  const ftypSize = u32be(bytes, 0);
  if (ftypSize < 12 || ftypSize > bytes.length) return false;
  const major = ascii4(bytes, 8);
  if (AVIF_BRANDS.has(major)) return true;
  // Compatible brands start at offset 16 (after 4-byte minor_version at 12..15).
  for (let pos = 16; pos + 4 <= ftypSize; pos += 4) {
    if (AVIF_BRANDS.has(ascii4(bytes, pos))) return true;
  }
  return false;
}

interface AvifScanState {
  maxWidth: number;
  maxHeight: number;
  count: number;
  invalid: boolean;
}

/**
 * Walks ALL ISOBMFF container boxes and collects the maximum `(width, height)` across
 * EVERY `ispe` box (never stopping at the first thumbnail `ispe`, and failing closed on
 * malformed or zero-dimension boxes).
 */
function scanAllAvifIspe(bytes: Uint8Array, start: number, end: number, state: AvifScanState, depth = 0): void {
  if (depth > 8 || state.invalid) return;
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32be(bytes, pos);
    const type = ascii4(bytes, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) {
        state.invalid = true;
        return;
      }
      const hi = u32be(bytes, pos + 8);
      const lo = u32be(bytes, pos + 12);
      if (hi !== 0) {
        state.invalid = true;
        return;
      }
      size = lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) {
      state.invalid = true;
      return;
    }
    const payload = pos + headerSize;
    const boxEnd = pos + size;

    if (type === "ispe") {
      if (payload + 12 > boxEnd) {
        state.invalid = true;
        return;
      }
      const w = u32be(bytes, payload + 4);
      const h = u32be(bytes, payload + 8);
      if (w <= 0 || h <= 0) {
        state.invalid = true;
        return;
      }
      state.count++;
      if (w > state.maxWidth) state.maxWidth = w;
      if (h > state.maxHeight) state.maxHeight = h;
    } else if (type === "meta") {
      if (payload + 4 <= boxEnd) {
        scanAllAvifIspe(bytes, payload + 4, boxEnd, state, depth + 1);
      }
    } else if (
      type === "iprp" ||
      type === "ipco" ||
      type === "moov" ||
      type === "trak" ||
      type === "mdia" ||
      type === "minf" ||
      type === "stbl"
    ) {
      scanAllAvifIspe(bytes, payload, boxEnd, state, depth + 1);
    }
    pos = boxEnd;
  }
}

/**
 * Walks ALL WebP RIFF chunks (`EXIF`/`ICCP`/`JUNK`/`VP8X`/`VP8L`/`VP8 `/`ANMF`),
 * rejecting malformed/contradictory headers and taking the max dimensions across all chunks.
 */
function inspectWebp(bytes: Uint8Array): InspectedImageHeader | null {
  const len = bytes.length;
  if (len < 20 || ascii4(bytes, 0) !== "RIFF" || ascii4(bytes, 8) !== "WEBP") return null;

  let pos = 12;
  let maxWidth = 0;
  let maxHeight = 0;
  let found = 0;
  let vp8xDims: { width: number; height: number } | null = null;
  let frameMaxW = 0;
  let frameMaxH = 0;

  while (pos + 8 <= len) {
    const fourcc = ascii4(bytes, pos);
    const chunkSize = u32le(bytes, pos + 4);
    const payload = pos + 8;
    const paddedSize = chunkSize + (chunkSize & 1);
    const nextPos = payload + paddedSize;
    if (nextPos <= pos) return null;

    if (fourcc === "VP8X") {
      if (chunkSize < 10 || payload + 10 > len) return null;
      const width = 1 + u24le(bytes, payload + 4);
      const height = 1 + u24le(bytes, payload + 7);
      if (width <= 0 || height <= 0) return null;
      if (vp8xDims && (vp8xDims.width !== width || vp8xDims.height !== height)) return null;
      vp8xDims = { width, height };
      found++;
      if (width > maxWidth) maxWidth = width;
      if (height > maxHeight) maxHeight = height;
    } else if (fourcc === "VP8L") {
      if (chunkSize < 5 || payload + 5 > len || bytes[payload] !== 0x2f) return null;
      const bits = u32le(bytes, payload + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width <= 0 || height <= 0) return null;
      found++;
      if (width > maxWidth) maxWidth = width;
      if (height > maxHeight) maxHeight = height;
      if (width > frameMaxW) frameMaxW = width;
      if (height > frameMaxH) frameMaxH = height;
    } else if (fourcc === "VP8 ") {
      if (
        chunkSize < 10 ||
        payload + 10 > len ||
        bytes[payload + 3] !== 0x9d ||
        bytes[payload + 4] !== 0x01 ||
        bytes[payload + 5] !== 0x2a
      ) {
        return null;
      }
      const width = u16le(bytes, payload + 6) & 0x3fff;
      const height = u16le(bytes, payload + 8) & 0x3fff;
      if (width <= 0 || height <= 0) return null;
      found++;
      if (width > maxWidth) maxWidth = width;
      if (height > maxHeight) maxHeight = height;
      if (width > frameMaxW) frameMaxW = width;
      if (height > frameMaxH) frameMaxH = height;
    } else if (fourcc === "ANMF") {
      if (chunkSize < 16 || payload + 16 > len) return null;
      const width = 1 + u24le(bytes, payload + 6);
      const height = 1 + u24le(bytes, payload + 9);
      if (width <= 0 || height <= 0) return null;
      found++;
      if (width > maxWidth) maxWidth = width;
      if (height > maxHeight) maxHeight = height;
      if (width > frameMaxW) frameMaxW = width;
      if (height > frameMaxH) frameMaxH = height;
    }

    if (nextPos > len) {
      // Allow a truncated trailing compressed bitstream chunk ONLY if we already validated a header
      // for VP8/VP8L/VP8X (e.g. minimal header-only unit test buffers); non-dimension chunks must fit.
      if (fourcc !== "VP8 " && fourcc !== "VP8L" && fourcc !== "VP8X") return null;
      break;
    }
    pos = nextPos;
  }

  if (found === 0 || maxWidth <= 0 || maxHeight <= 0) return null;
  // Contradictory WebP header: VP8X canvas smaller than a frame chunk.
  if (vp8xDims && (frameMaxW > vp8xDims.width || frameMaxH > vp8xDims.height)) return null;
  return { format: "webp", width: maxWidth, height: maxHeight };
}

/**
 * Inspects image magic bytes and dimensions across PNG, GIF, WebP, JPEG, and AVIF.
 * Fails closed (`null`) on unknown, malformed, truncated, or contradictory headers.
 */
export function inspectImageHeader(bytes: Uint8Array): InspectedImageHeader | null {
  const len = bytes.length;

  // PNG: 8-byte signature + 13-byte IHDR chunk
  if (
    len >= 24 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
    u32be(bytes, 8) === 13 &&
    ascii4(bytes, 12) === "IHDR"
  ) {
    const width = u32be(bytes, 16);
    const height = u32be(bytes, 20);
    if (width <= 0 || height <= 0) return null;
    return { format: "png", width, height };
  }

  // GIF: GIF87a / GIF89a
  if (len >= 10 && ascii4(bytes, 0) === "GIF8" && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    const width = u16le(bytes, 6);
    const height = u16le(bytes, 8);
    if (width <= 0 || height <= 0) return null;
    return { format: "gif", width, height };
  }

  // WebP: RIFF....WEBP (walk ALL RIFF chunks)
  if (len >= 20 && ascii4(bytes, 0) === "RIFF" && ascii4(bytes, 8) === "WEBP") {
    return inspectWebp(bytes);
  }

  // JPEG: SOI (FF D8) + walk ALL markers until EOI/SOS
  if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    let maxWidth = 0;
    let maxHeight = 0;
    let sofCount = 0;
    while (pos + 1 < len) {
      while (pos < len && bytes[pos] !== 0xff) pos++;
      while (pos < len && bytes[pos] === 0xff) pos++;
      if (pos >= len) break;
      const marker = bytes[pos++]!;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // standalone
      if (pos + 1 >= len) return null;
      const segLen = u16be(bytes, pos);
      if (segLen < 2 || pos + segLen > len) return null;
      // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen < 7 || pos + 7 > len) return null;
        const height = u16be(bytes, pos + 3);
        const width = u16be(bytes, pos + 5);
        if (width <= 0 || height <= 0) return null;
        sofCount++;
        if (width > maxWidth) maxWidth = width;
        if (height > maxHeight) maxHeight = height;
      }
      pos += segLen;
    }
    if (sofCount === 0 || maxWidth <= 0 || maxHeight <= 0) return null;
    return { format: "jpeg", width: maxWidth, height: maxHeight };
  }

  // AVIF ISOBMFF (`ftyp` with AVIF/MIAF brand; walk ALL `ispe` boxes)
  if (len >= 12 && ascii4(bytes, 4) === "ftyp") {
    if (!hasAvifBrand(bytes)) return null;
    const state: AvifScanState = { maxWidth: 0, maxHeight: 0, count: 0, invalid: false };
    scanAllAvifIspe(bytes, 0, len, state);
    if (state.invalid || state.count === 0 || state.maxWidth <= 0 || state.maxHeight <= 0) return null;
    return { format: "avif", width: state.maxWidth, height: state.maxHeight };
  }

  return null;
}

/** Reads pixel dimensions from PNG, GIF, WebP, JPEG, or AVIF headers. Returns `null` if invalid/unknown. */
export function readImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const inspected = inspectImageHeader(bytes);
  return inspected ? { width: inspected.width, height: inspected.height } : null;
}

export type DataImageValidation =
  | { readonly ok: true; readonly uri: string }
  | { readonly ok: false; readonly reason: "invalid" | "bytes" | "dimensions" };

/**
 * Validates a `data:image/*;base64,...` URI against F1b & R15-F1a:
 * - <= 2 MB decoded bytes
 * - Fails CLOSED on unknown, truncated, or contradictory image headers
 * - Magic bytes must match the declared MIME type (`png`/`jpeg`/`gif`/`webp`/`avif`)
 * - All WebP chunks and all AVIF `ispe` boxes checked against <= 4,096 px per side
 */
export function validateDataImageUri(uri: string): DataImageValidation {
  // Fast length check before running regex over multi-MB strings.
  const commaIdx = uri.indexOf(",");
  if (commaIdx === -1) return { ok: false, reason: "invalid" };
  const header = uri.slice(0, commaIdx);
  const mimeMatch = /^data:image\/(png|jpeg|jpg|gif|webp|avif);base64$/i.exec(header);
  if (!mimeMatch) {
    return { ok: false, reason: "invalid" };
  }
  const declaredRaw = mimeMatch[1]!.toLowerCase();
  const declaredFormat: SupportedImageFormat = declaredRaw === "jpg" ? "jpeg" : (declaredRaw as SupportedImageFormat);

  const b64 = uri.slice(commaIdx + 1);
  if (!b64) return { ok: false, reason: "invalid" };
  if (b64.length > MAX_DATA_IMAGE_BASE64_CHARS) {
    return { ok: false, reason: "bytes" };
  }
  if (!DATA_IMAGE_HEADER_RE.test(uri)) {
    return { ok: false, reason: "invalid" };
  }

  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const decodedBytes = Math.floor((b64.length * 3) / 4) - padding;
  if (decodedBytes > MAX_DATA_IMAGE_BYTES) {
    return { ok: false, reason: "bytes" };
  }

  // PNG and GIF headers are always in the first 64 bytes; WebP, AVIF, and JPEG may place
  // chunks/ispe/SOF later in the file, so decode the full <= 2 MB payload for them.
  const bytesToDecode =
    declaredFormat === "png" || declaredFormat === "gif"
      ? Math.min(decodedBytes, 64)
      : decodedBytes;
  const bytes = decodeBase64Prefix(b64, bytesToDecode);
  if (!bytes) return { ok: false, reason: "invalid" };

  const inspected = inspectImageHeader(bytes);
  // Fail CLOSED: unrecognized/corrupt/contradictory header OR magic-byte mismatch is rejected.
  if (!inspected || inspected.format !== declaredFormat) {
    return { ok: false, reason: "invalid" };
  }
  if (
    inspected.width <= 0 ||
    inspected.height <= 0 ||
    inspected.width > MAX_DATA_IMAGE_PX ||
    inspected.height > MAX_DATA_IMAGE_PX
  ) {
    return { ok: false, reason: "dimensions" };
  }
  return { ok: true, uri };
}

/* ------------------------------------------------------------------------ */
/* F1a + F1b: Image URL classification & link URL validation                */
/* ------------------------------------------------------------------------ */

/**
 * Returns `true` when `url` is an attachment/file on one of the user's own paired computers
 * or Hub Cloud Pod (`trustedPodUrls`), or a relative `/api/attachments/...` or `/api/files/...` path.
 */
export function isTrustedPodImageUrl(url: string, trustedPodUrls: readonly string[] = []): boolean {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_OR_BIDI_RE.test(trimmed)) return false;

  const hasTraversal = (value: string) => {
    if (value.includes("..") || /%2e%2e/i.test(value) || value.includes("\\")) return true;
    try {
      return decodeURIComponent(value).includes("..");
    } catch {
      return true;
    }
  };

  if (SAFE_POD_RELATIVE_IMAGE.test(trimmed)) {
    return !hasTraversal(trimmed);
  }

  if (!/^https?:\/\//i.test(trimmed) || trustedPodUrls.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
    return false;
  }
  if (hasTraversal(parsed.pathname)) return false;

  for (const rawPodUrl of trustedPodUrls) {
    if (!rawPodUrl) continue;
    let podParsed: URL;
    try {
      podParsed = new URL(rawPodUrl);
    } catch {
      continue;
    }
    if (parsed.origin !== podParsed.origin) continue;
    const basePath = podParsed.pathname.replace(/\/+$/, "");
    if (
      parsed.pathname.startsWith(`${basePath}/api/attachments/`) ||
      parsed.pathname.startsWith(`${basePath}/api/files/`)
    ) {
      return true;
    }
  }
  return false;
}

export type MarkdownImageDecision =
  | { readonly kind: "inline"; readonly src: string }
  | { readonly kind: "external"; readonly url: string; readonly host: string }
  | { readonly kind: "too_large"; readonly reason: "bytes" | "dimensions" }
  | { readonly kind: "blocked" };

/**
 * Classifies a Markdown image URL under Helm's security rules:
 * - `inline`: safe `data:image/*` (<= 2 MB & <= 4,096 px) or own pod/Hub attachment/file -> auto-loads.
 * - `external`: public (non-LAN, non-phone) `http(s)://` URL -> NEVER auto-loads; requires explicit tap.
 * - `too_large`: `data:image/*` exceeding 2 MB or 4,096 px -> shows `"Image is too large to show here"`.
 * - `blocked`: disallowed scheme, local/LAN/phone address, credentials, or malformed URL -> never loads.
 */
export function classifyMarkdownImage(
  url: string,
  trustedPodUrls: readonly string[] = [],
): MarkdownImageDecision {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_OR_BIDI_RE.test(trimmed)) return { kind: "blocked" };

  if (/^data:image\//i.test(trimmed)) {
    const check = validateDataImageUri(trimmed);
    if (check.ok) return { kind: "inline", src: check.uri };
    if (check.reason === "bytes" || check.reason === "dimensions") {
      return { kind: "too_large", reason: check.reason };
    }
    return { kind: "blocked" };
  }

  if (isTrustedPodImageUrl(trimmed, trustedPodUrls)) {
    return { kind: "inline", src: trimmed };
  }

  if (/^https?:\/\/[^\s]+$/i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { kind: "blocked" };
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return { kind: "blocked" };
    }
    if (isLocalOrPrivateHost(parsed.hostname)) {
      return { kind: "blocked" };
    }
    return { kind: "external", url: parsed.href, host: parsed.hostname.toLowerCase() };
  }

  return { kind: "blocked" };
}

/**
 * A web address a person may open with a click, without control or direction characters and without a login in it.
 * Local addresses count: `http://localhost:3000` is what an agent often hands over. Only what loads by itself
 * (images) is kept from them, in `classifyMarkdownImage`.
 */
export function clickableWebUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_OR_BIDI_RE.test(trimmed)) return null;
  if (!/^https?:\/\/[^\s]+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Returns the URL when it uses an allowed link scheme (`https:`, `http:`,
 * `mailto:`, `tel:`, `slack://`, or validated `helm://` chat/join links) with no control or BiDi
 * characters and no embedded credentials, else `null`.
 */
export function safeLinkUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_OR_BIDI_RE.test(trimmed)) return null;
  if (SAFE_WEB_LINK.test(trimmed)) {
    if (/^https?:\/\//i.test(trimmed)) {
      return clickableWebUrl(trimmed) ? trimmed : null;
    }
    return trimmed;
  }
  if (SAFE_SLACK_LINK.test(trimmed)) return trimmed;
  if (/^helm:\/\//i.test(trimmed)) {
    if (parseChatDebugUri(trimmed) || parseHubJoinLink(trimmed)) return trimmed;
    return null;
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* F3: Spoofed link display-text detector                                   */
/* ------------------------------------------------------------------------ */

export interface SpoofedLinkInfo {
  readonly label: string;
  readonly apparentHost: string;
  readonly targetHost: string;
  readonly targetUrl: string;
}

const normalizeHostForCompare = (host: string) =>
  host.trim().toLowerCase().replace(/^www\./, "").replace(/\.+$/, "");

function stripInlineFormatting(text: string): string {
  return stripBidiControls(text)
    .replace(/\\([\\`*_~[\]()#>!+.-])/g, "$1")
    .replace(/[`*_~]/g, "")
    .trim();
}

function extractApparentAddresses(rawLabel: string): { scheme?: string; host: string }[] {
  const cleaned = stripInlineFormatting(rawLabel);
  if (!cleaned) return [];
  const results: { scheme?: string; host: string }[] = [];

  // 1. Explicit schemes anywhere in the label (`https://...`, `http://...`, `helm://...`, `slack://...`).
  for (const m of cleaned.matchAll(/\b(https?|helm|slack):\/\/([^\s/\\?#()[\]{}"'<>]+)/gi)) {
    const scheme = m[1]!.toLowerCase();
    const rawAuthority = m[2]!;
    const hostPart = rawAuthority.includes("@") ? rawAuthority.slice(rawAuthority.lastIndexOf("@") + 1) : rawAuthority;
    const host = hostPart.replace(/:\d+$/, "").replace(/[.,;:!?'")\]}]+$/, "");
    if (host) results.push({ scheme, host: normalizeHostForCompare(host) });
  }

  // 2. Explicit `mailto:` anywhere in the label.
  for (const m of cleaned.matchAll(/\bmailto:([^\s/?#()[\]{}"'<>]+)/gi)) {
    const addr = m[1]!.toLowerCase().replace(/[.,;:!?'")\]}]+$/, "");
    if (addr) results.push({ scheme: "mailto", host: addr });
  }

  // 3. Email addresses anywhere in the label (`support@bank.com`).
  for (const m of cleaned.matchAll(/\b([^\s@()[\]{}"'<>]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g)) {
    const prev = m.index !== undefined && m.index > 0 ? cleaned[m.index - 1] : "";
    if (prev === ":") continue; // already matched as `mailto:`
    results.push({ scheme: "mailto", host: m[1]!.toLowerCase() });
  }

  // 4. `www.<domain>` anywhere in the label.
  for (const m of cleaned.matchAll(/\b(www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/gi)) {
    results.push({ host: normalizeHostForCompare(m[1]!) });
  }

  // 5. Bare IPv4 addresses anywhere in the label (`192.168.1.1` or `10.0.0.1/admin`).
  for (const m of cleaned.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/[^\s()[\]{}"'<>]*)?/g)) {
    if (parseIpv4Octets(m[1]!)) {
      results.push({ host: m[1]! });
    }
  }

  // 6. Bare domains anywhere in a sentence (`Sign in at github.com/settings`, `bank.com (verified)`).
  // Rejects filenames (`README.md`, `index.tsx`, `package.json`), emails (`@`), and URL paths (`/`).
  const domainRe = /([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)(?::\d{1,5})?(?:\/[^\s()[\]{}"'<>]*)?/g;
  for (const m of cleaned.matchAll(domainRe)) {
    const idx = m.index ?? 0;
    const prev = idx > 0 ? cleaned[idx - 1]! : "";
    if (prev && /[A-Za-z0-9@._/:-]/.test(prev)) continue;
    const candidateHost = m[1]!.toLowerCase();
    const tld = candidateHost.slice(candidateHost.lastIndexOf(".") + 1);
    if (tld.length >= 2 && /^[a-z]+$/.test(tld) && !NON_DOMAIN_EXTENSIONS.has(tld)) {
      results.push({ host: normalizeHostForCompare(candidateHost) });
    }
  }

  return results;
}

function extractTargetHost(targetUrl: string): { scheme: string; host: string } | null {
  try {
    const parsed = new URL(targetUrl);
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    if (scheme === "mailto") {
      return { scheme, host: parsed.pathname.trim().toLowerCase() };
    }
    if (scheme === "tel") {
      return { scheme, host: parsed.pathname.trim().toLowerCase() };
    }
    return { scheme, host: normalizeHostForCompare(parsed.hostname || parsed.host) };
  } catch {
    return null;
  }
}

/**
 * Detects links whose visible text looks like a URL/domain/address pointing somewhere
 * different from `targetUrl` (e.g. `[https://github.com](https://evil.example)`,
 * `[Sign in at github.com/settings](https://evil.example)`).
 */
export function detectSpoofedLink(labelText: string, targetUrl: string): SpoofedLinkInfo | null {
  const apparents = extractApparentAddresses(labelText);
  if (apparents.length === 0) return null;
  const target = extractTargetHost(targetUrl);
  if (!target) return null;

  for (const apparent of apparents) {
    if (apparent.scheme === "mailto") {
      if (target.scheme === "mailto" && target.host === apparent.host) continue;
      return {
        label: stripInlineFormatting(labelText),
        apparentHost: apparent.host,
        targetHost: target.host || targetUrl,
        targetUrl,
      };
    }

    if (apparent.host !== target.host) {
      return {
        label: stripInlineFormatting(labelText),
        apparentHost: apparent.host,
        targetHost: target.host || targetUrl,
        targetUrl,
      };
    }

    if (
      apparent.scheme &&
      (apparent.scheme === "helm" || apparent.scheme === "slack") &&
      apparent.scheme !== target.scheme
    ) {
      return {
        label: stripInlineFormatting(labelText),
        apparentHost: `${apparent.scheme}://${apparent.host}`,
        targetHost: target.host || targetUrl,
        targetUrl,
      };
    }
  }

  return null;
}

/* ------------------------------------------------------------------------ */
/* F2b + F1a/b + F3: Reference & multi-line Markdown sanitizer              */
/* ------------------------------------------------------------------------ */

export interface ExternalMarkdownImage {
  readonly url: string;
  readonly host: string;
  readonly alt: string;
}

export interface TooLargeMarkdownImage {
  readonly alt: string;
  readonly reason: "bytes" | "dimensions";
}

export interface PreparedLinkEntry {
  readonly label: string;
  readonly url: string;
}

export interface PreparedNativeMarkdown {
  readonly markdown: string;
  readonly externalImages: readonly ExternalMarkdownImage[];
  readonly tooLargeImages: readonly TooLargeMarkdownImage[];
  readonly spoofedLinks: ReadonlyMap<string, SpoofedLinkInfo>;
  readonly links: readonly PreparedLinkEntry[];
}

const normalizeRefLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  AMP: "&",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: "\"",
  QUOT: "\"",
  apos: "'",
  nbsp: "\u00A0",
  colon: ":",
  sol: "/",
  bsol: "\\",
  quest: "?",
  equals: "=",
  num: "#",
  percnt: "%",
  plus: "+",
  commat: "@",
  period: ".",
  hyphen: "-",
  dash: "-",
  lowbar: "_",
  tilde: "~",
  semi: ";",
  comma: ",",
  excl: "!",
  lpar: "(",
  rpar: ")",
  lsqb: "[",
  rsqb: "]",
  ast: "*",
  dollar: "$",
  verbar: "|",
};

/** Decodes CommonMark §6.2 numeric and named HTML character references inside link/image destinations. */
export function decodeCommonMarkEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (match, dec, hex, named) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\uFFFD";
      return String.fromCodePoint(cp);
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\uFFFD";
      return String.fromCodePoint(cp);
    }
    if (named !== undefined && Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, named)) {
      return NAMED_HTML_ENTITIES[named]!;
    }
    return match;
  });
}

function canonicalLinkKey(url: string): string {
  const decoded = decodeCommonMarkEntities(url).trim();
  try {
    return new URL(decoded).href;
  } catch {
    return decoded;
  }
}

/**
 * Parses a CommonMark link destination starting at `pos` inside `text`:
 * either `<...>` (no unescaped `<`, `>`, or newline) or non-whitespace with balanced parens.
 * Unescapes CommonMark ASCII punctuation escapes and decodes HTML character references so
 * safety checks inspect the exact URL `md4c` / CommonMark will open.
 */
function parseDestination(text: string, pos: number, stopAtParen: boolean): { url: string; nextPos: number } | null {
  let i = pos;
  if (i >= text.length) return null;

  if (text[i] === "<") {
    i++;
    let url = "";
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\n" || ch === "<") return null;
      if (ch === "\\" && i + 1 < text.length && /[\\!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~]/.test(text[i + 1]!)) {
        url += text[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === ">") {
        return { url: decodeCommonMarkEntities(url), nextPos: i + 1 };
      }
      url += ch;
      i++;
    }
    return null;
  }

  let url = "";
  let parenDepth = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") break;
    if (ch === "\\" && i + 1 < text.length && /[\\!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~]/.test(text[i + 1]!)) {
      url += text[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      url += ch;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        if (stopAtParen) break;
        return null;
      }
      parenDepth--;
      url += ch;
      i++;
      continue;
    }
    url += ch;
    i++;
  }
  if (!url || parenDepth !== 0) return null;
  return { url: decodeCommonMarkEntities(url), nextPos: i };
}

/** Skips an optional CommonMark link title (`"..."`, `'...'`, `(...)`) starting at `pos`. */
function skipOptionalTitle(text: string, pos: number): number | null {
  if (pos >= text.length) return pos;
  const open = text[pos];
  const close = open === "\"" ? "\"" : open === "'" ? "'" : open === "(" ? ")" : null;
  if (!close) return null;
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === close) return i + 1;
    // Blank line terminates title per CommonMark.
    if (ch === "\n" && text[i + 1] === "\n") return null;
    i++;
  }
  return null;
}

function stripQuoteDepth(line: string, maxDepth: number): { depth: number; rest: string } {
  let rest = line;
  let depth = 0;
  while (depth < maxDepth) {
    const q = stripOneBlockquoteMarker(rest);
    if (!q) break;
    rest = q.rest;
    depth++;
  }
  return { depth, rest };
}

/**
 * Parses a CommonMark §4.7 link reference definition starting at `lines[startLine]`.
 * Supports single-line, multi-line labels up to CommonMark's 999-character limit,
 * and definitions inside blockquotes (`> [r]: https://...`).
 */
function parseReferenceDefinition(
  lines: readonly string[],
  codeLines: readonly boolean[],
  startLine: number,
): { label: string; url: string; endLine: number } | null {
  if (codeLines[startLine]) return null;
  const first = lines[startLine]!;
  // Allow reference definitions inside blockquotes (`> [r]: ...`, `> > [r]: ...`).
  const firstStripped = stripQuoteDepth(first, 16);
  const quoteDepth = firstStripped.depth;
  if (!/^ {0,3}\[/.test(firstStripped.rest)) return null;

  // Scan up to CommonMark's 999-char label budget + destination/title (never capped at 5 lines).
  const maxLines = Math.min(lines.length, startLine + 1024);
  let joined = "";
  const lineStarts: number[] = [];
  for (let l = startLine; l < maxLines; l++) {
    if (codeLines[l]) break;
    let content = lines[l]!;
    if (quoteDepth > 0) {
      const stripped = stripQuoteDepth(content, quoteDepth);
      if (stripped.depth < quoteDepth) break;
      content = stripped.rest;
    }
    if (l > startLine && !content.trim()) break;
    lineStarts.push(joined.length);
    joined += (l > startLine ? "\n" : "") + content;
    if (joined.length > 16_384) break;
  }

  let i = 0;
  while (i < 3 && joined[i] === " ") i++;
  if (joined[i] !== "[") return null;
  i++;

  // Parse label (cannot contain unescaped `[` or `]`, at most 999 chars).
  let label = "";
  while (i < joined.length) {
    const ch = joined[i]!;
    if (ch === "\\" && i + 1 < joined.length) {
      label += joined[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "[") return null;
    if (ch === "]") {
      i++;
      break;
    }
    label += ch;
    i++;
    if (label.length > 999) return null;
  }
  if (!label.trim() || joined[i] !== ":") return null;
  i++;

  // Optional spaces/tabs and at most one newline before destination.
  let sawNewline = false;
  while (i < joined.length) {
    const ch = joined[i];
    if (ch === " " || ch === "\t") {
      i++;
    } else if (ch === "\n" && !sawNewline) {
      sawNewline = true;
      i++;
    } else {
      break;
    }
  }

  const dest = parseDestination(joined, i, false);
  if (!dest) return null;
  let afterDest = dest.nextPos;

  const lineIndexForPos = (pos: number): number => {
    let idx = 0;
    for (let k = 0; k < lineStarts.length; k++) {
      if (lineStarts[k]! <= pos) idx = k;
    }
    return startLine + idx;
  };

  const restOfLineBlank = (pos: number): number | null => {
    let j = pos;
    while (j < joined.length && (joined[j] === " " || joined[j] === "\t")) j++;
    if (j >= joined.length || joined[j] === "\n") return j;
    return null;
  };

  // Optional whitespace + title.
  let wsEnd = afterDest;
  let titleNewline = false;
  while (wsEnd < joined.length) {
    const ch = joined[wsEnd];
    if (ch === " " || ch === "\t") wsEnd++;
    else if (ch === "\n" && !titleNewline) {
      titleNewline = true;
      wsEnd++;
    } else break;
  }

  if (wsEnd > afterDest && wsEnd < joined.length && (joined[wsEnd] === "\"" || joined[wsEnd] === "'" || joined[wsEnd] === "(")) {
    const afterTitle = skipOptionalTitle(joined, wsEnd);
    if (afterTitle !== null && restOfLineBlank(afterTitle) !== null) {
      return {
        label: normalizeRefLabel(label),
        url: dest.url,
        endLine: lineIndexForPos(afterTitle - 1),
      };
    }
    // If title was on a separate line and invalid, CommonMark still accepts the definition on the destination's line.
    if (!titleNewline) return null;
  }

  if (restOfLineBlank(afterDest) === null) return null;
  return {
    label: normalizeRefLabel(label),
    url: dest.url,
    endLine: lineIndexForPos(Math.max(0, afterDest - 1)),
  };
}

/** Precomputes matching `[` -> `]` indices in strict O(n) time (skipping escapes and inline code spans). */
function buildBracketPairs(text: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < n && text[i + ticks] === "`") ticks++;
      const closer = "`".repeat(ticks);
      let searchFrom = i + ticks;
      let closeIdx = -1;
      while (searchFrom < n) {
        const found = text.indexOf(closer, searchFrom);
        if (found === -1) break;
        const beforeOk = found === i + ticks || text[found - 1] !== "`";
        const afterOk = found + ticks >= n || text[found + ticks] !== "`";
        if (beforeOk && afterOk) {
          closeIdx = found;
          break;
        }
        searchFrom = found + 1;
      }
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "[") {
      stack.push(i);
    } else if (ch === "]" && stack.length > 0) {
      pairs.set(stack.pop()!, i);
    }
    i++;
  }
  return pairs;
}

/** Parses inline `(\s*dest\s*optionalTitle\s*)` starting at `(` (supports multi-line whitespace!). */
function parseInlineTarget(text: string, parenPos: number): { url: string; endPos: number } | null {
  if (text[parenPos] !== "(") return null;
  let i = parenPos + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  if (text[i] === ")") return { url: "", endPos: i + 1 };

  const dest = parseDestination(text, i, true);
  if (!dest) return null;
  i = dest.nextPos;

  let hadSpace = false;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) {
    hadSpace = true;
    i++;
  }

  if (hadSpace && i < text.length && (text[i] === "\"" || text[i] === "'" || text[i] === "(")) {
    const afterTitle = skipOptionalTitle(text, i);
    if (afterTitle === null) return null;
    i = afterTitle;
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  }

  if (text[i] !== ")") return null;
  return { url: dest.url, endPos: i + 1 };
}

/**
 * Full security sanitizer & analyzer for Markdown before it reaches native `md4c` (`EnrichedMarkdownText`):
 * - F1a: Remote third-party images never auto-load (collected in `externalImages`, omitted from native markdown);
 *        local/LAN/phone addresses are blocked completely; own pod/Hub attachments load inline.
 * - F1b: `data:image/*` capped at 2 MB and 4,096 px; oversized data URIs collected in `tooLargeImages` & stripped.
 * - F2a: CommonMark container-aware fenced code blocks stay verbatim.
 * - F2b: Reference-style (full/collapsed/shortcut) and multi-line links & images are resolved or neutralized.
 * - F3: BiDi controls stripped from prose and links; mismatched link-text hosts recorded in `spoofedLinks`.
 * - Raw HTML tags outside code escaped (`<tag>` -> `&lt;tag>`).
 */
export function analyzeNativeMarkdown(
  source: string,
  trustedPodUrls: readonly string[] = [],
): PreparedNativeMarkdown {
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const { codeLines } = scanFencedCodeLines(lines);

  // Pass 1: Collect CommonMark link reference definitions (first definition wins) & mark definition lines.
  const refDefs = new Map<string, string>();
  const defLines = new Array<boolean>(lines.length).fill(false);
  for (let l = 0; l < lines.length; l++) {
    if (codeLines[l]) continue;
    const def = parseReferenceDefinition(lines, codeLines, l);
    if (def) {
      if (!refDefs.has(def.label)) refDefs.set(def.label, def.url);
      for (let d = l; d <= def.endLine; d++) defLines[d] = true;
      l = def.endLine;
    }
  }

  const externalImages: ExternalMarkdownImage[] = [];
  const tooLargeImages: TooLargeMarkdownImage[] = [];
  const spoofedLinks = new Map<string, SpoofedLinkInfo>();
  const links: PreparedLinkEntry[] = [];

  const sanitizeProseBlock = (block: string, depth = 0): string => {
    if (depth > 8) return stripBidiControls(block).replace(/<(?=[A-Za-z/!?])/g, "&lt;");
    const bracketPairs = block.includes("[") && block.includes("]") ? buildBracketPairs(block) : null;
    let out = "";
    let i = 0;
    const n = block.length;

    while (i < n) {
      const ch = block[i]!;

      // Drop Unicode BiDi control characters in prose & links (F3).
      if (
        ch === "\u061C" || ch === "\u200E" || ch === "\u200F" ||
        (ch >= "\u202A" && ch <= "\u202E") || (ch >= "\u2066" && ch <= "\u2069")
      ) {
        i++;
        continue;
      }

      // Preserve backslash-escaped punctuation verbatim (except BiDi).
      if (ch === "\\" && i + 1 < n) {
        const next = block[i + 1]!;
        if (!hasBidiControls(next)) {
          out += ch + next;
          i += 2;
          continue;
        }
      }

      // Preserve inline code spans verbatim (CommonMark §6.1: matching backtick run).
      if (ch === "`") {
        let ticks = 1;
        while (i + ticks < n && block[i + ticks] === "`") ticks++;
        const closer = "`".repeat(ticks);
        let searchFrom = i + ticks;
        let closeIdx = -1;
        while (searchFrom < n) {
          const found = block.indexOf(closer, searchFrom);
          if (found === -1) break;
          // Closer must have exact backtick count (not preceded or followed by extra backtick).
          const beforeOk = found === i + ticks || block[found - 1] !== "`";
          const afterOk = found + ticks >= n || block[found + ticks] !== "`";
          if (beforeOk && afterOk) {
            closeIdx = found;
            break;
          }
          searchFrom = found + 1;
        }
        if (closeIdx !== -1) {
          out += block.slice(i, closeIdx + ticks);
          i = closeIdx + ticks;
          continue;
        }
        out += closer;
        i += ticks;
        continue;
      }

      // Image: `![alt](url)`, `![alt][ref]`, `![ref][]`, `![ref]`
      if (ch === "!" && i + 1 < n && block[i + 1] === "[" && bracketPairs) {
        const closeBracket = bracketPairs.get(i + 1);
        if (closeBracket !== undefined) {
          const rawAlt = block.slice(i + 2, closeBracket);
          let resolvedUrl: string | null = null;
          let endPos = -1;

          const nextChar = block[closeBracket + 1];
          if (nextChar === "(") {
            const target = parseInlineTarget(block, closeBracket + 1);
            if (target) {
              resolvedUrl = target.url;
              endPos = target.endPos;
            }
          } else if (nextChar === "[") {
            const closeRef = bracketPairs.get(closeBracket + 1);
            if (closeRef !== undefined) {
              const refText = block.slice(closeBracket + 2, closeRef);
              const key = normalizeRefLabel(refText || rawAlt);
              const found = refDefs.get(key);
              if (found !== undefined) {
                resolvedUrl = found;
                endPos = closeRef + 1;
              }
            }
          } else {
            const key = normalizeRefLabel(rawAlt);
            const found = refDefs.get(key);
            if (found !== undefined) {
              resolvedUrl = found;
              endPos = closeBracket + 1;
            }
          }

          if (resolvedUrl !== null && endPos !== -1) {
            const cleanAlt = stripBidiControls(rawAlt).replace(/\s+/g, " ").trim();
            const decision = classifyMarkdownImage(resolvedUrl, trustedPodUrls);
            if (decision.kind === "inline") {
              out += `![${cleanAlt}](${decision.src})`;
            } else if (decision.kind === "external") {
              externalImages.push({ url: decision.url, host: decision.host, alt: cleanAlt });
              // Omit the external image & host from native markdown so md4c never fetches it.
            } else if (decision.kind === "too_large") {
              tooLargeImages.push({ alt: cleanAlt, reason: decision.reason });
            } else {
              out += `[${cleanAlt || "Image"}]`;
            }
            i = endPos;
            continue;
          }
        }
      }

      // Link: `[text](url)`, `[text][ref]`, `[ref][]`, `[ref]`
      if (ch === "[" && bracketPairs) {
        const closeBracket = bracketPairs.get(i);
        if (closeBracket !== undefined) {
          const rawLabel = block.slice(i + 1, closeBracket);
          let resolvedUrl: string | null = null;
          let endPos = -1;

          const nextChar = block[closeBracket + 1];
          if (nextChar === "(") {
            const target = parseInlineTarget(block, closeBracket + 1);
            if (target) {
              resolvedUrl = target.url;
              endPos = target.endPos;
            }
          } else if (nextChar === "[") {
            const closeRef = bracketPairs.get(closeBracket + 1);
            if (closeRef !== undefined) {
              const refText = block.slice(closeBracket + 2, closeRef);
              const key = normalizeRefLabel(refText || rawLabel);
              const found = refDefs.get(key);
              if (found !== undefined) {
                resolvedUrl = found;
                endPos = closeRef + 1;
              }
            }
          } else {
            const key = normalizeRefLabel(rawLabel);
            const found = refDefs.get(key);
            if (found !== undefined) {
              resolvedUrl = found;
              endPos = closeBracket + 1;
            }
          }

          if (resolvedUrl !== null && endPos !== -1) {
            const sanitizedLabel = sanitizeProseBlock(rawLabel, depth + 1);
            const safe = safeLinkUrl(resolvedUrl);
            if (safe) {
              const displayLabel = sanitizedLabel.trim() ? sanitizedLabel : extractTargetHost(safe)?.host || "Link";
              links.push({ label: displayLabel, url: safe });
              const spoofed = detectSpoofedLink(displayLabel, safe);
              if (spoofed) {
                if (!spoofedLinks.has(safe)) spoofedLinks.set(safe, spoofed);
                const canon = canonicalLinkKey(safe);
                if (!spoofedLinks.has(canon)) spoofedLinks.set(canon, spoofed);
              }
              out += `[${displayLabel}](${safe})`;
            } else {
              out += sanitizedLabel;
            }
            i = endPos;
            continue;
          }
        }
      }

      // Escape raw HTML tags/comments (`<tag`, `</tag`, `<!--`, `<!`) outside code.
      if (ch === "<" && i + 1 < n && /[A-Za-z/!?]/.test(block[i + 1]!)) {
        out += "&lt;";
        i++;
        continue;
      }

      out += ch;
      i++;
    }

    return out;
  };

  // Pass 2: Reassemble code lines verbatim, drop reference definition lines, sanitize contiguous prose blocks.
  const outSegments: string[] = [];
  let proseLines: string[] = [];

  const flushProse = () => {
    if (proseLines.length === 0) return;
    outSegments.push(sanitizeProseBlock(proseLines.join("\n")));
    proseLines = [];
  };

  for (let l = 0; l < lines.length; l++) {
    if (codeLines[l]) {
      flushProse();
      outSegments.push(lines[l]!);
    } else if (defLines[l]) {
      flushProse();
      // Drop a single blank line immediately before a removed reference definition to avoid trailing gaps.
      if (outSegments.length > 0 && outSegments[outSegments.length - 1] === "") {
        outSegments.pop();
      }
    } else {
      proseLines.push(lines[l]!);
    }
  }
  flushProse();

  const markdown = outSegments.join("\n").trimEnd();
  return {
    markdown,
    externalImages,
    tooLargeImages,
    spoofedLinks,
    links,
  };
}

/**
 * Tap-time spoof check using the exact URL the native Markdown renderer (`md4c`) hands over.
 * Catches any HTML-entity/escape/normalization difference between the pre-scanner and native parser,
 * and warns if an unexpected URL is opened whose host does not appear in the message text.
 */
export function resolveSpoofedLinkForTap(
  tappedUrl: string,
  analyzed: PreparedNativeMarkdown,
): SpoofedLinkInfo | null {
  const safe = safeLinkUrl(decodeCommonMarkEntities(tappedUrl));
  if (!safe) return null;
  const canon = canonicalLinkKey(safe);

  const direct = analyzed.spoofedLinks.get(safe) ?? analyzed.spoofedLinks.get(canon);
  if (direct) return { ...direct, targetUrl: safe };

  let matchedKnownLink = false;
  for (const entry of analyzed.links) {
    if (entry.url === safe || canonicalLinkKey(entry.url) === canon) {
      matchedKnownLink = true;
      const spoofed = detectSpoofedLink(entry.label, safe);
      if (spoofed) return spoofed;
    }
  }

  // If `md4c` produced a link our pre-scanner did not see (e.g., an unusual reference or autolink),
  // check the visible text directly against the exact URL being opened.
  if (!matchedKnownLink) {
    const target = extractTargetHost(safe);
    const strippedDoc = stripInlineFormatting(analyzed.markdown).toLowerCase();
    if (target && target.host && !strippedDoc.includes(target.host)) {
      const fromText = detectSpoofedLink(analyzed.markdown, safe);
      if (fromText) return fromText;
      return {
        label: target.host,
        apparentHost: "",
        targetHost: target.host,
        targetUrl: safe,
      };
    }
  }

  return null;
}

/* ------------------------------------------------------------------------ */
/* R15-F1c: Safe external image fetch (`redirect: "manual"`, 10 MB cap)     */
/* ------------------------------------------------------------------------ */

/** R15-F1c: Maximum response size when fetching an explicitly tapped external image (10 MB). */
export const MAX_EXTERNAL_IMAGE_BYTES = 10 * 1024 * 1024;
/** R15-F1c: Maximum manual redirect hops allowed for an explicitly tapped external image. */
export const MAX_EXTERNAL_IMAGE_REDIRECTS = 5;

export type SafeExternalImageFetchResult =
  | {
      readonly kind: "ok";
      readonly bytes: Uint8Array;
      readonly format: SupportedImageFormat;
      readonly finalUrl: string;
      readonly host: string;
    }
  | {
      readonly kind: "too_large";
      readonly reason: "bytes" | "dimensions";
      readonly finalUrl: string;
      readonly host: string;
    }
  | {
      readonly kind: "blocked";
      readonly reason: "local_or_private" | "redirect_limit" | "invalid_url";
      readonly finalUrl: string;
      readonly host: string;
    }
  | {
      readonly kind: "cannot_verify";
      readonly finalUrl: string;
      readonly host: string;
    }
  | {
      readonly kind: "error";
      readonly reason: "http_error" | "invalid_image" | "network";
      readonly finalUrl: string;
      readonly host: string;
    };

async function readResponseBytesCapped(res: Response, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const reader = res.body?.getReader?.();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return "too_large";
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) return "too_large";
  return buf;
}

/** Whether an answer's address is where it was asked for; platforms that report none pass. */
function sameOrigin(answered: string | undefined, asked: string): boolean {
  if (!answered) return true;
  try {
    return new URL(answered).origin === new URL(asked).origin;
  } catch {
    return false;
  }
}

export type ExternalImageFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Fetches a user-tapped external image with `redirect: "manual"`, checking EVERY redirect hop
 * against `classifyMarkdownImage` (blocking loopback/LAN/private redirects), capping size at
 * 10 MB, and verifying image magic bytes + <= 4,096 px dimensions before returning local bytes.
 * Returns `{ kind: "cannot_verify" }` when the platform hides redirects (opaque redirect / CORS).
 */
export async function fetchSafeExternalImageBytes(
  initialUrl: string,
  options: {
    readonly fetchImpl?: ExternalImageFetch;
    readonly signal?: AbortSignal;
    readonly maxBytes?: number;
    readonly maxRedirects?: number;
  } = {},
): Promise<SafeExternalImageFetchResult> {
  const fetchFn: ExternalImageFetch =
    options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const maxBytes = options.maxBytes ?? MAX_EXTERNAL_IMAGE_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_EXTERNAL_IMAGE_REDIRECTS;

  const firstCheck = classifyMarkdownImage(initialUrl, []);
  if (firstCheck.kind !== "external") {
    return { kind: "blocked", reason: "invalid_url", finalUrl: initialUrl, host: "" };
  }

  let currentUrl = firstCheck.url;
  let currentHost = firstCheck.host;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let res: Response;
    try {
      res = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch {
      return { kind: "cannot_verify", finalUrl: currentUrl, host: currentHost };
    }

    // Browser/platform opaque redirect hides the `Location` header -> refuse to guess.
    if (res.type === "opaqueredirect" || res.status === 0) {
      return { kind: "cannot_verify", finalUrl: currentUrl, host: currentHost };
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        return { kind: "cannot_verify", finalUrl: currentUrl, host: currentHost };
      }
      if (hop >= maxRedirects) {
        return { kind: "blocked", reason: "redirect_limit", finalUrl: currentUrl, host: currentHost };
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        return { kind: "blocked", reason: "invalid_url", finalUrl: currentUrl, host: currentHost };
      }
      const nextCheck = classifyMarkdownImage(nextUrl, []);
      if (nextCheck.kind !== "external") {
        return { kind: "blocked", reason: "local_or_private", finalUrl: nextUrl, host: currentHost };
      }
      currentUrl = nextCheck.url;
      currentHost = nextCheck.host;
      continue;
    }

    // Some platforms (React Native's own fetch) ignore `redirect: "manual"` and follow silently:
    // an answer that came from somewhere unchecked is never shown.
    if (res.redirected || !sameOrigin(res.url, currentUrl)) {
      return { kind: "cannot_verify", finalUrl: currentUrl, host: currentHost };
    }

    if (!res.ok) {
      return { kind: "error", reason: "http_error", finalUrl: currentUrl, host: currentHost };
    }

    const contentLengthHeader = res.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredLen = Number(contentLengthHeader);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        return { kind: "too_large", reason: "bytes", finalUrl: currentUrl, host: currentHost };
      }
    }

    let bodyResult: Uint8Array | "too_large";
    try {
      bodyResult = await readResponseBytesCapped(res, maxBytes);
    } catch {
      return { kind: "error", reason: "network", finalUrl: currentUrl, host: currentHost };
    }
    if (bodyResult === "too_large") {
      return { kind: "too_large", reason: "bytes", finalUrl: currentUrl, host: currentHost };
    }

    const inspected = inspectImageHeader(bodyResult);
    if (!inspected) {
      return { kind: "error", reason: "invalid_image", finalUrl: currentUrl, host: currentHost };
    }
    if (inspected.width > MAX_DATA_IMAGE_PX || inspected.height > MAX_DATA_IMAGE_PX) {
      return { kind: "too_large", reason: "dimensions", finalUrl: currentUrl, host: currentHost };
    }

    return {
      kind: "ok",
      bytes: bodyResult,
      format: inspected.format,
      finalUrl: currentUrl,
      host: currentHost,
    };
  }

  return { kind: "blocked", reason: "redirect_limit", finalUrl: currentUrl, host: currentHost };
}
