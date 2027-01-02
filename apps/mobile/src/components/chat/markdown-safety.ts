import { parseChatDebugUri, parseHubJoinLink } from "@helm/protocol";

/* ------------------------------------------------------------------------ */
/* Constants                                                                */
/* ------------------------------------------------------------------------ */

/** F1b: Maximum decoded size for inline `data:image/*` payloads (2 MB). */
export const MAX_DATA_IMAGE_BYTES = 2 * 1024 * 1024;
/** F1b: Maximum width or height in pixels for inline `data:image/*` payloads. */
export const MAX_DATA_IMAGE_PX = 4096;

/** Upper bound on base64 characters that can decode to <= MAX_DATA_IMAGE_BYTES. */
const MAX_DATA_IMAGE_BASE64_CHARS = Math.ceil((MAX_DATA_IMAGE_BYTES * 4) / 3) + 4;

/** F3: Unicode bidirectional formatting/override/isolate characters used for text/link spoofing. */
const BIDI_CONTROLS_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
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
/* F3: BiDi direction-trick stripping                                       */
/* ------------------------------------------------------------------------ */

/** Strips Unicode BiDi override, isolate, embedding, and directional mark controls. */
export function stripBidiControls(text: string): string {
  return BIDI_CONTROLS_RE.test(text) ? text.replace(BIDI_CONTROLS_RE, "") : text;
}

export function hasBidiControls(text: string): boolean {
  BIDI_CONTROLS_RE.lastIndex = 0;
  return BIDI_CONTROLS_RE.test(text);
}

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
/* F1a: Local / LAN / loopback / phone address classifier                   */
/* ------------------------------------------------------------------------ */

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateOrReservedIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  let host = raw.toLowerCase();
  // Strip zone id (`fe80::1%eth0`).
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
  if (!host.includes(":")) return null;

  // Handle embedded IPv4 tail (e.g. `::ffff:192.168.1.1`).
  const lastColon = host.lastIndexOf(":");
  const tail = host.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = host.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const parts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function isPrivateOrReservedIpv6(groups: number[]): boolean {
  const allZero = groups.every((g) => g === 0);
  if (allZero) return true; // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1 loopback

  // IPv4-mapped `::ffff:a.b.c.d` or IPv4-compatible `::a.b.c.d` or NAT64 `64:ff9b::/96`
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const isV4Compat = groups.slice(0, 6).every((g) => g === 0);
  const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (isV4Mapped || isV4Compat || isNat64) {
    const v4: [number, number, number, number] = [
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff,
    ];
    return isPrivateOrReservedIpv4(v4);
  }

  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local (ULA)
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 Site-local (deprecated)
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  if (first === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

/**
 * Returns `true` when `hostname` refers to this phone, loopback, LAN, Tailscale/CGNAT,
 * link-local, local DNS suffix, non-FQDN single-label host, or obfuscated numeric IP.
 * Untrusted remote images pointing to such hosts are NEVER loaded (not even after tap).
 */
export function isLocalOrPrivateHost(rawHost: string): boolean {
  let host = rawHost.trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.+$/, "");
  if (!host) return true;

  // IPv6 literal
  if (host.includes(":")) {
    const groups = parseIpv6Groups(host);
    return groups ? isPrivateOrReservedIpv6(groups) : true;
  }

  // Standard dotted IPv4 literal
  const v4 = parseIpv4Octets(host);
  if (v4) return isPrivateOrReservedIpv4(v4);

  // Reject obfuscated numeric IP forms (decimal `2130706433`, hex `0x7f000001`, octal `0177.0.0.1`, shorthand `127.1`).
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i.test(host)) return true;

  // Known local hostnames and local-network suffixes
  if (
    host === "localhost" ||
    host === "ip6-localhost" ||
    host === "ip6-loopback" ||
    host === "metadata.google.internal" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".arpa")
  ) {
    return true;
  }

  // Single-label hosts (`router`, `printer`, `intranet`) have no dot -> local network only.
  if (!host.includes(".")) return true;

  return false;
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
const u32be = (b: Uint8Array, i: number) =>
  ((b[i]! * 0x1000000) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!)) >>> 0;
const ascii4 = (b: Uint8Array, i: number) =>
  String.fromCharCode(b[i]!, b[i + 1]!, b[i + 2]!, b[i + 3]!);

function readAvifIspe(bytes: Uint8Array, start: number, end: number, depth = 0): { width: number; height: number } | null {
  if (depth > 8) return null;
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32be(bytes, pos);
    const type = ascii4(bytes, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) return null;
      // 64-bit extended size (only payloads within 2 MB matter)
      const hi = u32be(bytes, pos + 8);
      const lo = u32be(bytes, pos + 12);
      if (hi !== 0) return null;
      size = lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) return null;
    const payload = pos + headerSize;
    const boxEnd = pos + size;

    if (type === "ispe" && payload + 12 <= boxEnd) {
      return { width: u32be(bytes, payload + 4), height: u32be(bytes, payload + 8) };
    }
    if (type === "meta" && payload + 4 <= boxEnd) {
      const inner = readAvifIspe(bytes, payload + 4, boxEnd, depth + 1);
      if (inner) return inner;
    } else if (type === "iprp" || type === "ipco") {
      const inner = readAvifIspe(bytes, payload, boxEnd, depth + 1);
      if (inner) return inner;
    }
    pos = boxEnd;
  }
  return null;
}

/** Reads pixel dimensions from PNG, GIF, WebP, JPEG, or AVIF headers. Returns `null` if incomplete/unknown. */
export function readImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const len = bytes.length;
  // PNG: 8-byte signature + IHDR
  if (
    len >= 24 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
    ascii4(bytes, 12) === "IHDR"
  ) {
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }

  // GIF: GIF87a / GIF89a
  if (len >= 10 && ascii4(bytes, 0) === "GIF8" && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }

  // WebP: RIFF....WEBP
  if (len >= 30 && ascii4(bytes, 0) === "RIFF" && ascii4(bytes, 8) === "WEBP") {
    const chunk = ascii4(bytes, 12);
    if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { width, height };
    }
  }

  // JPEG: SOI (FF D8) + scan markers until SOF
  if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 1 < len) {
      while (pos < len && bytes[pos] !== 0xff) pos++;
      while (pos < len && bytes[pos] === 0xff) pos++;
      if (pos >= len) break;
      const marker = bytes[pos++]!;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // standalone
      if (pos + 1 >= len) break;
      const segLen = u16be(bytes, pos);
      if (segLen < 2 || pos + segLen > len) break;
      // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (pos + 7 <= len) {
          return { height: u16be(bytes, pos + 3), width: u16be(bytes, pos + 5) };
        }
        break;
      }
      pos += segLen;
    }
  }

  // AVIF / HEIF ISOBMFF (`ftyp`)
  if (len >= 12 && ascii4(bytes, 4) === "ftyp") {
    return readAvifIspe(bytes, 0, len);
  }

  return null;
}

export type DataImageValidation =
  | { readonly ok: true; readonly uri: string }
  | { readonly ok: false; readonly reason: "invalid" | "bytes" | "dimensions" };

/** Validates a `data:image/*;base64,...` URI against F1b (<= 2 MB decoded, <= 4,096 px per side). */
export function validateDataImageUri(uri: string): DataImageValidation {
  // Fast length check before running regex over multi-MB strings.
  const commaIdx = uri.indexOf(",");
  if (commaIdx === -1) return { ok: false, reason: "invalid" };
  const header = uri.slice(0, commaIdx);
  if (!/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64$/i.test(header)) {
    return { ok: false, reason: "invalid" };
  }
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

  // Decode header prefix first (64 KB covers PNG/GIF/WebP/AVIF and almost all JPEGs).
  const initialBytes = decodeBase64Prefix(b64, Math.min(decodedBytes, 65_536));
  if (!initialBytes) return { ok: false, reason: "invalid" };
  let dims = readImageDimensions(initialBytes);
  // If JPEG/AVIF metadata pushed SOF/ispe past 64 KB, inspect the full <= 2 MB payload.
  if (!dims && decodedBytes > initialBytes.length) {
    const fullBytes = decodeBase64Prefix(b64, decodedBytes);
    if (!fullBytes) return { ok: false, reason: "invalid" };
    dims = readImageDimensions(fullBytes);
  }

  if (dims) {
    if (dims.width <= 0 || dims.height <= 0 || dims.width > MAX_DATA_IMAGE_PX || dims.height > MAX_DATA_IMAGE_PX) {
      return { ok: false, reason: "dimensions" };
    }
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
 * Returns the URL when it uses an allowed link scheme (`https:`, `http:`, `mailto:`, `tel:`,
 * `slack://`, or validated `helm://` chat/join links) with no control or BiDi characters, else `null`.
 */
export function safeLinkUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_OR_BIDI_RE.test(trimmed)) return null;
  if (SAFE_WEB_LINK.test(trimmed)) {
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      } catch {
        return null;
      }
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

function extractApparentAddress(rawLabel: string): { scheme?: string; host: string } | null {
  const cleaned = stripInlineFormatting(rawLabel);
  if (!cleaned) return null;

  // 1. Explicit scheme inside label (`https://...`, `http://...`, `helm://...`, `slack://...`, `mailto:...`).
  const schemeMatch = /\b(https?|helm|slack):\/\/([^\s/\\?#]+)/i.exec(cleaned);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    const rawAuthority = schemeMatch[2]!;
    const hostPart = rawAuthority.includes("@") ? rawAuthority.slice(rawAuthority.lastIndexOf("@") + 1) : rawAuthority;
    const host = hostPart.replace(/:\d+$/, "").replace(/[.,;:!?'")\]}]+$/, "");
    if (host) return { scheme, host: normalizeHostForCompare(host) };
  }

  const mailtoMatch = /\bmailto:([^\s/?#]+)/i.exec(cleaned);
  if (mailtoMatch) {
    return { scheme: "mailto", host: mailtoMatch[1]!.toLowerCase().replace(/[.,;:!?'")\]}]+$/, "") };
  }

  // 2. Email-looking label (`user@bank.com`)
  const emailMatch = /^[^\s@]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/.exec(cleaned);
  if (emailMatch) {
    return { scheme: "mailto", host: cleaned.toLowerCase() };
  }

  // 3. `www.<domain>` anywhere in the label
  const wwwMatch = /\b(www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/i.exec(cleaned);
  if (wwwMatch) {
    return { host: normalizeHostForCompare(wwwMatch[1]!) };
  }

  // 4. Bare IPv4 address (`192.168.1.1` or `10.0.0.1/admin`)
  const ipMatch = /^(?:https?:\/\/)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/[^\s]*)?$/.exec(cleaned);
  if (ipMatch && parseIpv4Octets(ipMatch[1]!)) {
    return { host: ipMatch[1]! };
  }

  // 5. Bare domain or domain/path (`github.com`, `docs.helm.dev/guide`, `paypal.co.uk/login`).
  // Reject filenames like `README.md`, `index.tsx`, `package.json`.
  const domainMatch = /^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?::\d+)?(?:\/[^\s]*)?$/.exec(cleaned);
  if (domainMatch) {
    const candidateHost = domainMatch[1]!.toLowerCase();
    const tld = candidateHost.slice(candidateHost.lastIndexOf(".") + 1);
    if (tld.length >= 2 && /^[a-z]+$/.test(tld) && !NON_DOMAIN_EXTENSIONS.has(tld)) {
      return { host: normalizeHostForCompare(candidateHost) };
    }
  }

  return null;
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
 * different from `targetUrl` (e.g. `[https://github.com](https://evil.example)`).
 */
export function detectSpoofedLink(labelText: string, targetUrl: string): SpoofedLinkInfo | null {
  const apparent = extractApparentAddress(labelText);
  if (!apparent) return null;
  const target = extractTargetHost(targetUrl);
  if (!target) return null;

  if (apparent.scheme === "mailto") {
    if (target.scheme === "mailto" && target.host === apparent.host) return null;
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

  if (apparent.scheme && (apparent.scheme === "helm" || apparent.scheme === "slack") && apparent.scheme !== target.scheme) {
    return {
      label: stripInlineFormatting(labelText),
      apparentHost: `${apparent.scheme}://${apparent.host}`,
      targetHost: target.host || targetUrl,
      targetUrl,
    };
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

export interface PreparedNativeMarkdown {
  readonly markdown: string;
  readonly externalImages: readonly ExternalMarkdownImage[];
  readonly tooLargeImages: readonly TooLargeMarkdownImage[];
  readonly spoofedLinks: ReadonlyMap<string, SpoofedLinkInfo>;
}

const normalizeRefLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Parses a CommonMark link destination starting at `pos` inside `text`:
 * either `<...>` (no unescaped `<`, `>`, or newline) or non-whitespace with balanced parens.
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
      if (ch === "\\" && i + 1 < text.length) {
        url += text[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === ">") {
        return { url, nextPos: i + 1 };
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
  return { url, nextPos: i };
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

/**
 * Parses a CommonMark §4.7 link reference definition starting at `lines[startLine]`.
 * Supports single-line and multi-line definitions (`[x]:\n  url\n  "title"`).
 */
function parseReferenceDefinition(
  lines: readonly string[],
  codeLines: readonly boolean[],
  startLine: number,
): { label: string; url: string; endLine: number } | null {
  if (codeLines[startLine]) return null;
  const first = lines[startLine]!;
  if (!/^ {0,3}\[/.test(first)) return null;

  // Join up to 4 non-code, non-blank lines (label + destination + optional title).
  const maxEnd = Math.min(lines.length, startLine + 5);
  let joined = "";
  const lineStarts: number[] = [];
  for (let l = startLine; l < maxEnd; l++) {
    if (codeLines[l]) break;
    if (l > startLine && !lines[l]!.trim()) break;
    lineStarts.push(joined.length);
    joined += (l > startLine ? "\n" : "") + lines[l]!;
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
              const spoofed = detectSpoofedLink(displayLabel, safe);
              if (spoofed && !spoofedLinks.has(safe)) {
                spoofedLinks.set(safe, spoofed);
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
  };
}
