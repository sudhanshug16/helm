import { z } from "zod";
import { PodId } from "./ids";

/**
 * Local diagnostic log: a small, size-bounded, crash-safe JSONL ring buffer
 * shared by helmd (`<dataDir>/logs/helmd.jsonl`) and Helm Desktop's main
 * process (`<userData>/logs/main.jsonl`), plus the redactor applied both when
 * an entry is written and again when a bundle is exported.
 *
 * Pure: file I/O is injected through {@link DiagLogFs} (see
 * `@helm/protocol/diag-log-node` for the Node / Bun adapter), so the renderer
 * can import the types, redactor and in-memory ring without pulling in `fs`.
 */

export const DIAG_AREAS = [
  "app", "focus", "browser", "permissions", "dictation", "clips", "sidecar", "harness", "mcp", "hub", "renderer", "studio", "agents",
] as const;
export const DiagArea = z.enum(DIAG_AREAS);
export type DiagArea = z.infer<typeof DiagArea>;

export const DiagLevel = z.enum(["debug", "info", "warn", "error"]);
export type DiagLevel = z.infer<typeof DiagLevel>;

export const DiagLogEntry = z.object({
  ts: z.string(),
  level: DiagLevel,
  area: DiagArea,
  msg: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type DiagLogEntry = z.infer<typeof DiagLogEntry>;

/** One file's cap; each runtime keeps the current file plus one `.prev` file. */
export const DIAG_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Human copy shown in Settings. */
export const DIAG_LOG_CAP_NOTE = "Local rotating logs · capped at 10 MB · tokens, prompts & transcripts redacted";

/** `system.diagnostics_bundle`: this pod's runtime facts plus its recent redacted log tail. */
export const PodDiagnosticsBundle = z.object({
  podId: PodId,
  version: z.string(),
  uptimeMs: z.number().nonnegative(),
  platform: z.string(),
  arch: z.string().optional(),
  /** `bun 1.x` or `node 2x.x`. */
  runtime: z.string(),
  /** Absent when the pod keeps its diagnostic log in memory only (`:memory:` / tests). */
  logDir: z.string().nullable(),
  entries: z.array(DiagLogEntry),
});
export type PodDiagnosticsBundle = z.infer<typeof PodDiagnosticsBundle>;

/* ------------------------------ redaction ------------------------------ */

const REDACTED = "[redacted]";

/** Keys whose (non-numeric, non-boolean) values never reach a diagnostic log. */
export const DIAG_SENSITIVE_KEY =
  /(token|secret|password|passwd|passphrase|authorization|api[_-]?key|apikey|cookie|transcript|prompt|clipboard|signature|credential|private[_-]?key)/i;

const TEXT_RULES: [RegExp, string | ((match: string, ...groups: string[]) => string), string?][] = [
  // Authorization headers / bearer tokens.
  [/\b(Bearer|Basic)[ \t]{1,16}[A-Za-z0-9._~+/=-]{6,}/gi, (_m, scheme: string) => `${scheme} ${REDACTED}`],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, REDACTED, "eyJ"],
  // Provider keys: OpenAI / Anthropic (sk-, sk-ant-), Google (AIza), GitHub (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_), Slack (xox?-),
  // Helm (`helm_` + random body; Helm tool names and tags such as `helm_browser_action` / `<helm_point_context>` stay readable).
  [/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED, "sk-"],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, REDACTED, "AIza"],
  [/\bgh[pousr]_[A-Za-z0-9]{12,}/g, REDACTED, "gh"],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}/g, REDACTED, "github_pat_"],
  // Slack: `d` session cookies (`xoxd-`, often %-encoded) first, then every `xox?-` token (xoxc / xoxb / xoxp / xoxe / xoxa / xoxr …) and app tokens.
  [/\bxoxd-[A-Za-z0-9%+/=_-]+/g, REDACTED, "xoxd-"],
  [/\bxox[a-z]-[A-Za-z0-9-]+/g, REDACTED, "xox"],
  [/\bxapp-[A-Za-z0-9-]+/g, REDACTED, "xapp-"],
  [/\bhelm_[A-Za-z0-9_-]{8,}/g, (m) => (isHelmSecret(m) ? REDACTED : m), "helm_"],
  // Helm Hub user / admin keys and Groq keys. Checked in a callback, not a lookahead, so matching stays linear.
  [/\b(?:hka?|gsk)_[A-Za-z0-9_-]{8,}/g, (m) => (looksRandom(m.slice(m.indexOf("_") + 1)) ? REDACTED : m), "_"],
  // URLs: drop credentials, query strings and fragments (keep scheme, host, path).
  [/\b([a-z][a-z0-9+.-]{1,20}):\/\/([^\s"'<>`/?#@]*@)?([^\s"'<>`?#]*)(\?[^\s"'<>`#]*)?(#[^\s"'<>`]*)?/gi,
    (_m, scheme: string, _cred: string | undefined, rest: string, query: string | undefined, hash: string | undefined) =>
      `${scheme}://${rest}${query ? "?[redacted]" : ""}${hash ? "#[redacted]" : ""}`, "://"],
  // `key=value` pairs that look like credentials (env dumps, query fragments outside a full URL).
  // Lookbehind + bounded key affix keeps matching strictly O(N) on long hyphenated strings.
  [/(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,64}(?:token|secret|password|api[_-]?key|apikey|signature)[A-Za-z0-9_-]{0,64})=([^\s&"'<>]+)/gi,
    (_m, key: string) => `${key}=${REDACTED}`, "="],
  // Home directories: keep the path, drop the user name.
  [/\/Users\/(?!<user>|Shared\b)[^/\s"'`]+/g, "/Users/<user>", "/Users/"],
  [/\/home\/(?!<user>)[^/\s"'`]+/g, "/home/<user>", "/home/"],
  [/\b([A-Za-z]:\\+Users\\+)(?!<user>|Public\b)[^\\\s"'`]+/gi, (_m, prefix: string) => `${prefix}<user>`, "\\"],
  // Email addresses (lookbehind + RFC-bounded labels keep matching strictly O(N) on dotted runs).
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}\b/g, "<email>", "@"],
];

/**
 * True for `helm_`-prefixed values that look like credentials rather than identifiers. Helm tool names,
 * settings keys and tags are lowercase snake_case words (`helm_thread_send`, `helm_hub_info`,
 * `helm_point_context`); tokens carry random material: uppercase letters (base64 / base64url), a long
 * segment mixing letters and digits or made of digits (hex, ULIDs), or one very long segment.
 */
export function isHelmSecret(value: string): boolean {
  if (!value.startsWith("helm_")) return false;
  const body = value.slice(5);
  return body.length >= 8 && looksRandom(body);
}

function looksRandom(body: string): boolean {
  if (/[A-Z]/.test(body)) return true;
  return body.split(/[_-]/).some((seg) =>
    seg.length >= 24 || (seg.length >= 6 && /\d/.test(seg) && /[a-z]/.test(seg)) || (seg.length >= 8 && /^\d+$/.test(seg)));
}

/** Strip tokens, API keys, URL query strings, home-directory user names and emails from free text. */
export function redactDiagText(text: string): string {
  let out = text;
  for (const [pattern, replacement, hint] of TEXT_RULES) {
    if (hint && !out.includes(hint)) continue;
    out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement as (substring: string, ...args: unknown[]) => string);
  }
  return out;
}

const MAX_DEPTH = 6;
const MAX_ARRAY = 50;
const MAX_KEYS = 60;
const MAX_STRING = 2_000;

/** Deep-redact any value for a diagnostic log: sensitive keys, token-like text, bounded size. */
export function redactDiagValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const clean = redactDiagText(value);
    return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}… [${clean.length - MAX_STRING} more chars]` : clean;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: redactDiagValue(value.message, depth + 1), ...("code" in value && value.code !== undefined ? { code: String(value.code) } : {}) };
  }
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((item) => redactDiagValue(item, depth + 1));
    if (value.length > MAX_ARRAY) items.push(`[${value.length - MAX_ARRAY} more]`);
    return items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, item] of entries.slice(0, MAX_KEYS)) {
      if (item === undefined) continue;
      out[key] = DIAG_SENSITIVE_KEY.test(key) ? redactSensitive(item) : redactDiagValue(item, depth + 1);
    }
    if (entries.length > MAX_KEYS) out["…"] = `${entries.length - MAX_KEYS} more keys`;
    return out;
  }
  return String(value);
}

/** A sensitive key keeps only harmless metadata (counts / flags / length), never content. */
const ALREADY_REDACTED = /^\[redacted( \d+ chars)?\]$/;
function redactSensitive(value: unknown): unknown {
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "string") return !value.length || ALREADY_REDACTED.test(value) ? value : `[redacted ${value.length} chars]`;
  return REDACTED;
}

/** Redact one entry (message + data). Safe to apply repeatedly. */
export function redactDiagEntry(entry: DiagLogEntry): DiagLogEntry {
  const data = entry.data === undefined ? undefined : redactDiagValue(entry.data);
  return {
    ts: entry.ts,
    level: entry.level,
    area: entry.area,
    msg: redactDiagValue(entry.msg) as string,
    ...(data && typeof data === "object" && !Array.isArray(data) && Object.keys(data).length ? { data: data as Record<string, unknown> } : {}),
  };
}

/** Coerce a free-form area (e.g. from a logger call) to a known {@link DiagArea}. */
export function toDiagArea(area: unknown, fallback: DiagArea = "app"): DiagArea {
  return typeof area === "string" && (DIAG_AREAS as readonly string[]).includes(area) ? (area as DiagArea) : fallback;
}

/** Build a redacted entry. */
export function makeDiagEntry(level: DiagLevel, area: DiagArea, msg: string, data?: Record<string, unknown>, now: Date = new Date()): DiagLogEntry {
  return redactDiagEntry({ ts: now.toISOString(), level, area, msg, ...(data ? { data } : {}) });
}

/* ------------------------------ parsing / formatting ------------------------------ */

/** Parse JSONL leniently: blank, partial (torn write) or foreign lines are skipped. */
export function parseDiagJsonl(text: string): DiagLogEntry[] {
  const out: DiagLogEntry[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = DiagLogEntry.safeParse(JSON.parse(line));
      if (parsed.success) out.push(parsed.data);
    } catch { /* torn or corrupt line */ }
  }
  return out;
}

/** One human-readable line: `2026-01-01T00:00:00.000Z WARN  focus    message {"k":1}`. */
export function formatDiagEntry(entry: DiagLogEntry): string {
  const data = entry.data && Object.keys(entry.data).length ? ` ${JSON.stringify(entry.data)}` : "";
  return `${entry.ts} ${entry.level.toUpperCase().padEnd(5)} ${entry.area.padEnd(11)} ${entry.msg}${data}`;
}

/* ------------------------------ in-memory ring ------------------------------ */

/** Fixed-capacity in-memory ring of entries (oldest dropped first). */
export class DiagRing {
  private readonly items: DiagLogEntry[] = [];
  constructor(readonly capacity = 100) {}

  push(entry: DiagLogEntry): void {
    this.items.push(entry);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }

  /** Oldest → newest, last `limit` entries. */
  entries(limit = this.capacity): DiagLogEntry[] {
    return limit <= 0 ? [] : this.items.slice(-limit);
  }

  clear(): void { this.items.length = 0; }
  get size(): number { return this.items.length; }
}

/* ------------------------------ rotating file log ------------------------------ */

/** Minimal synchronous file API (injected so this module stays I/O-free). */
export interface DiagLogFs {
  mkdirp(dir: string): void;
  /** Append `data` (creating the file); must be a single write. */
  append(path: string, data: string): void;
  /** File size in bytes, 0 when missing. */
  size(path: string): number;
  /** Atomic rename, replacing `to`. */
  rename(from: string, to: string): void;
  /** Up to the last `maxBytes` bytes as UTF-8, `""` when missing. */
  readTail(path: string, maxBytes: number): string;
}

export interface RotatingDiagLogOptions {
  /** Directory + file paths; omit (or omit `fs`) for a memory-only log. */
  dir?: string;
  file?: string;
  prevFile?: string;
  fs?: DiagLogFs;
  /** Per-file cap (default 5 MB). */
  maxBytes?: number;
  /** In-memory ring kept alongside the files (default 500). */
  memory?: number;
  /** Longest single line written; larger entries keep their message and drop `data`. */
  maxLineBytes?: number;
}

const utf8Length = (text: string) => {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
};

/**
 * Size-bounded JSONL log: `file` rotates to `prevFile` when the next line would
 * push it past `maxBytes`, so the pair never exceeds 2 × `maxBytes`. Writes are
 * single appends (a crash tears at most the last line, which readers skip) and
 * never throw: diagnostics must not break the app they describe.
 */
export class RotatingDiagLog {
  readonly dir: string | null;
  readonly file: string | null;
  readonly prevFile: string | null;
  readonly maxBytes: number;
  private readonly fs?: DiagLogFs;
  private readonly ring: DiagRing;
  private readonly maxLineBytes: number;
  private bytes?: number;
  private failures = 0;

  constructor(opts: RotatingDiagLogOptions = {}) {
    this.fs = opts.fs && opts.file ? opts.fs : undefined;
    this.dir = this.fs ? opts.dir ?? null : null;
    this.file = this.fs ? opts.file ?? null : null;
    this.prevFile = this.fs ? opts.prevFile ?? (opts.file ? opts.file.replace(/\.jsonl$/, "") + ".prev.jsonl" : null) : null;
    this.maxBytes = Math.max(1_024, opts.maxBytes ?? DIAG_LOG_MAX_BYTES);
    this.maxLineBytes = Math.min(opts.maxLineBytes ?? 16 * 1024, this.maxBytes);
    this.ring = new DiagRing(opts.memory ?? 500);
  }

  get persistent(): boolean { return !!this.fs && !!this.file; }

  log(level: DiagLevel, area: DiagArea, msg: string, data?: Record<string, unknown>): DiagLogEntry {
    let entry: DiagLogEntry;
    try {
      entry = makeDiagEntry(level, area, msg, data);
    } catch {
      entry = { ts: new Date().toISOString(), level, area, msg: redactDiagText(String(msg)) };
    }
    this.write(entry);
    return entry;
  }

  debug(area: DiagArea, msg: string, data?: Record<string, unknown>) { return this.log("debug", area, msg, data); }
  info(area: DiagArea, msg: string, data?: Record<string, unknown>) { return this.log("info", area, msg, data); }
  warn(area: DiagArea, msg: string, data?: Record<string, unknown>) { return this.log("warn", area, msg, data); }
  error(area: DiagArea, msg: string, data?: Record<string, unknown>) { return this.log("error", area, msg, data); }

  /** Append an (already built) entry; it is redacted again before it touches disk. */
  write(input: DiagLogEntry): void {
    const entry = redactDiagEntry(input);
    this.ring.push(entry);
    if (!this.fs || !this.file || this.failures >= 5) return;
    let line = JSON.stringify(entry);
    if (utf8Length(line) + 1 > this.maxLineBytes) {
      const { data: _dropped, ...rest } = entry;
      line = JSON.stringify({ ...rest, msg: rest.msg.slice(0, 1_000), data: { truncated: true } });
    }
    line += "\n";
    try {
      if (this.bytes === undefined) {
        if (this.dir) this.fs.mkdirp(this.dir);
        this.bytes = this.fs.size(this.file);
        // A previous run may have died mid-line: start on a fresh line so this entry is not glued to the torn one.
        if (this.bytes > 0 && this.fs.readTail(this.file, 1) !== "\n") line = `\n${line}`;
      }
      const size = utf8Length(line);
      if (this.bytes > 0 && this.bytes + size > this.maxBytes) {
        if (this.prevFile) this.fs.rename(this.file, this.prevFile);
        this.bytes = 0;
        if (line.startsWith("\n")) line = line.slice(1);
      }
      this.fs.append(this.file, line);
      this.bytes += utf8Length(line);
      this.failures = 0;
    } catch {
      this.failures++;
      this.bytes = undefined;
    }
  }

  /**
   * The newest `limit` entries, oldest first, across `.prev` + current (or the
   * in-memory ring for a memory-only log). Torn / corrupt lines are skipped.
   */
  tail(limit = 200): DiagLogEntry[] {
    if (limit <= 0) return [];
    if (!this.fs || !this.file) return this.ring.entries(limit);
    try {
      const budget = Math.min(this.maxBytes, Math.max(64 * 1024, limit * 4 * 1024));
      const current = parseDiagJsonl(this.fs.readTail(this.file, budget));
      if (current.length >= limit || !this.prevFile) return current.slice(-limit);
      const prev = parseDiagJsonl(this.fs.readTail(this.prevFile, budget));
      return [...prev, ...current].slice(-limit);
    } catch {
      return this.ring.entries(limit);
    }
  }
}
