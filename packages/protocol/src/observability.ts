/**
 * Privacy scrubber + Sentry Free Tier quota guard shared by Helm Desktop
 * (main + renderer), `helmd`, and Helm Hub. Pure: no I/O, no SDK imports, so
 * every runtime applies exactly the same rules before an event leaves the
 * machine.
 *
 *   - `scrubSensitiveText` redacts tokens / secrets, strips URL queries and
 *     fragments, and replaces home-directory usernames in file paths.
 *   - `scrubSentryEvent` walks a whole Sentry event (message, exception,
 *     breadcrumbs, extra, contexts, tags, request, spans…), redacting sensitive
 *     keys and scrubbing every string, and drops PII (`user.ip_address`,
 *     cookies, request bodies, local variables, `server_name`).
 *   - `createEventRateLimiter` drops noisy non-actionable errors and caps
 *     repeats per fingerprint and per session so a retry loop can never burn
 *     the 5,000 errors / month Free Tier quota.
 */

/** Replacement for any redacted value. */
export const REDACTED = "[redacted]";

/* ------------------------------------------------------------------------ */
/* Text scrubbing                                                           */
/* ------------------------------------------------------------------------ */

/** `scheme://…` up to whitespace / quotes / brackets. */
const URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s"'<>()[\]{}`\\]+)/gi;

/** Credential-shaped substrings, applied in order (most specific first). */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // HTTP auth schemes: `Bearer abc…`, `Basic dXNlcjpw…`, `Token abc…`.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`],
  // Header lines / pairs: `Authorization: …`, `Cookie=…`, `X-Helm-Token: …`.
  [/\b((?:proxy-)?authorization|set-cookie|cookie|x-helm-token|x-api-key|x-auth-token|x-goog-api-key|anthropic-api-key)(["']?\s*[:=]\s*["']?)[^\n\r"',;}]+/gi, `$1$2${REDACTED}`],
  // `api_key=…`, `token=…`, `"password": "…"` (query strings, JSON, logs).
  [/\b([a-z0-9_-]*(?:api[_-]?key|apikey|token|secret|password|passwd|pwd|credential|session[_-]?id|client[_-]?secret)[a-z0-9_-]*)(["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"'&,;}]+/gi, `$1$2${REDACTED}`],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Vendor API keys.
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bxoxd-[A-Za-z0-9%+/=_-]{6,}/g, REDACTED],
  [/\bxox[a-z]-[A-Za-z0-9-]{6,}/g, REDACTED],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bgsk_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  // Helm tokens (owner / mesh / hub API keys).
  [/\bhelm_[A-Za-z0-9_-]{12,}/g, REDACTED],
  // Email addresses (TLD must be alphabetic so `helm@1.2.3` releases survive).
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, "[email]"],
];

/** Home-directory usernames in POSIX, Windows, and JSON-escaped Windows paths. */
const PATH_PATTERNS: Array<[RegExp, string]> = [
  [/(\/Users\/)(?!<user>)[^/\s"'`:]+/g, "$1<user>"],
  [/(\/home\/)(?!<user>)[^/\s"'`:]+/g, "$1<user>"],
  [/\b([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))(?!<user>)[^\\/\s"'`:]+/gi, "$1<user>"],
];

/** `https://user:pass@host/path?q#f` → `https://host/path`. */
function stripUrl(scheme: string, rest: string): string {
  let out = rest;
  const cut = out.search(/[?#]/);
  if (cut >= 0) out = out.slice(0, cut);
  // Credentials embedded before the host (`user:pass@`), only in the authority part.
  const slash = out.indexOf("/");
  const authority = slash >= 0 ? out.slice(0, slash) : out;
  const at = authority.lastIndexOf("@");
  if (at >= 0) out = out.slice(at + 1);
  return scheme + out;
}

/**
 * Redact secrets, strip URL query strings / fragments / credentials, and
 * replace home-directory usernames with `<user>`. Idempotent.
 */
export function scrubSensitiveText(text: string): string {
  if (!text) return text;
  let out = text.replace(URL_RE, (_m, scheme: string, rest: string) => stripUrl(scheme, rest));
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  for (const [re, replacement] of PATH_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/* ------------------------------------------------------------------------ */
/* Event scrubbing                                                          */
/* ------------------------------------------------------------------------ */

/** Normalized (lowercase, no `_`/`-`) key fragments whose values are always redacted. */
const SENSITIVE_KEY_PARTS = [
  "transcript", "prompt", "clipboard", "password", "passwd", "secret", "token", "apikey", "authorization",
  "cookie", "credential", "privatekey", "sessionid", "email", "ipaddress", "hostname", "username",
];
/** Normalized keys redacted when they equal or end with one of these (payloads, not metadata). */
const SENSITIVE_KEY_SUFFIXES = ["body", "audio", "payload", "pagecontent", "html"];

const normalizeKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");

/** True for keys like `transcript`, `apiKey`, `X-Helm-Token`, `requestBody`. */
export function isSensitiveKey(key: string): boolean {
  const k = normalizeKey(key);
  if (!k) return false;
  return SENSITIVE_KEY_PARTS.some((part) => k.includes(part)) || SENSITIVE_KEY_SUFFIXES.some((suffix) => k.endsWith(suffix));
}

const MAX_DEPTH = 12;

function scrubValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return scrubSensitiveText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  if (depth > MAX_DEPTH) return "[truncated]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) && inner !== null && inner !== undefined && inner !== "" ? REDACTED : scrubValue(inner, depth + 1, seen);
  }
  return out;
}

/** Recursively redact sensitive keys and scrub every string in a plain value. */
export function scrubData<T>(value: T): T {
  return scrubValue(value, 0, new WeakSet()) as T;
}

type AnyRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is AnyRecord => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Structural, non-key-based fields that would otherwise be redacted by the
 * generic key walk, or that must be dropped entirely.
 */
function scrubFrames(frames: unknown): unknown {
  if (!Array.isArray(frames)) return frames;
  return frames.map((frame) => {
    if (!isRecord(frame)) return frame;
    const { vars: _vars, ...rest } = frame;
    return rest;
  });
}

function scrubExceptionValues(exception: unknown): unknown {
  if (!isRecord(exception) || !Array.isArray(exception.values)) return exception;
  return {
    ...exception,
    values: exception.values.map((entry) => {
      if (!isRecord(entry) || !isRecord(entry.stacktrace)) return entry;
      return { ...entry, stacktrace: { ...entry.stacktrace, frames: scrubFrames(entry.stacktrace.frames) } };
    }),
  };
}

/**
 * Return a scrubbed copy of a Sentry event (error or transaction): every
 * string is passed through `scrubSensitiveText`, sensitive keys are redacted
 * anywhere in the tree, local variables are dropped from stack frames, and
 * PII fields (`user.ip_address` / `email` / `username`, `request.cookies` /
 * `data` / `query_string` / `env`, `server_name`) are removed.
 */
export function scrubSentryEvent<T extends object>(event: T): T {
  const source = event as AnyRecord;
  const draft: AnyRecord = { ...source };

  // PII that must never leave the machine, regardless of content.
  delete draft.server_name;
  if (isRecord(draft.user)) {
    const { id } = draft.user;
    draft.user = typeof id === "string" || typeof id === "number" ? { id } : undefined;
    if (draft.user === undefined) delete draft.user;
  }
  if (isRecord(draft.request)) {
    const { cookies: _c, data: _d, query_string: _q, env: _e, ...request } = draft.request;
    draft.request = request;
  }
  if (isRecord(draft.contexts) && isRecord(draft.contexts.device)) {
    const { name: _deviceName, ...device } = draft.contexts.device;
    draft.contexts = { ...draft.contexts, device };
  }
  if (draft.exception) draft.exception = scrubExceptionValues(draft.exception);
  if (isRecord(draft.threads) && Array.isArray(draft.threads.values)) {
    draft.threads = {
      ...draft.threads,
      values: draft.threads.values.map((thread) =>
        isRecord(thread) && isRecord(thread.stacktrace) ? { ...thread, stacktrace: { ...thread.stacktrace, frames: scrubFrames(thread.stacktrace.frames) } } : thread),
    };
  }
  // Never let Sentry infer the client IP from the connection.
  if (isRecord(draft.sdk)) draft.sdk = { ...draft.sdk, settings: { ...(isRecord(draft.sdk.settings) ? draft.sdk.settings : {}), infer_ip: "never" } };

  const scrubbed = scrubData(draft) as AnyRecord;
  // Identifiers the SDK and Sentry need verbatim (never user content).
  for (const key of PRESERVED_EVENT_FIELDS) if (key in source) scrubbed[key] = source[key];
  return scrubbed as T;
}

const PRESERVED_EVENT_FIELDS = ["event_id", "timestamp", "start_timestamp", "release", "dist", "environment", "platform", "level", "type"] as const;

/* ------------------------------------------------------------------------ */
/* Rate limiting / noise suppression                                        */
/* ------------------------------------------------------------------------ */

/** Errors that are never actionable: aborted requests, loopback/offline network blips, ResizeObserver. */
export const NOISY_ERROR_PATTERNS: readonly RegExp[] = [
  /^AbortError\b/,
  /\bAbortError\b/,
  /\b(?:the|this) operation was aborted\b/i,
  /\bsignal is aborted\b/i,
  /\b(?:ECONNREFUSED|ConnectionRefused)\b.*\b(?:127\.0\.0\.1|localhost|\[?::1\]?|0\.0\.0\.0)\b/i,
  /\b(?:127\.0\.0\.1|localhost|\[?::1\]?)\b.*\b(?:ECONNREFUSED|ConnectionRefused)\b/i,
  /\bERR_INTERNET_DISCONNECTED\b/,
  /\bERR_NETWORK_CHANGED\b/,
  /\bERR_NETWORK_IO_SUSPENDED\b/,
  /\bResizeObserver loop\b/,
];

interface FrameLike { filename?: unknown; abs_path?: unknown; function?: unknown; lineno?: unknown; in_app?: unknown }

function primaryException(event: AnyRecord): AnyRecord | undefined {
  const exception = event.exception;
  if (!isRecord(exception) || !Array.isArray(exception.values) || !exception.values.length) return undefined;
  // Sentry orders chained exceptions oldest → newest; the last one is the one thrown.
  const last = exception.values[exception.values.length - 1];
  return isRecord(last) ? last : undefined;
}

function eventMessage(event: AnyRecord): string {
  const ex = primaryException(event);
  if (ex && typeof ex.value === "string") return ex.value;
  if (typeof event.message === "string") return event.message;
  if (isRecord(event.message) && typeof event.message.formatted === "string") return event.message.formatted;
  if (isRecord(event.logentry)) {
    const entry = event.logentry;
    if (typeof entry.formatted === "string") return entry.formatted;
    if (typeof entry.message === "string") return entry.message;
  }
  return "";
}

function eventType(event: AnyRecord): string {
  const ex = primaryException(event);
  if (ex && typeof ex.type === "string") return ex.type;
  return typeof event.level === "string" ? `message:${event.level}` : "message";
}

/** Strip volatile fragments (ids, numbers, quoted values) so repeats of one bug share a fingerprint. */
export function normalizeErrorMessage(message: string): string {
  return scrubSensitiveText(message)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "<id>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<id>")
    .replace(/(["'`])(?:(?!\1).){1,200}\1/g, "$1…$1")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function topFrame(event: AnyRecord): string {
  const ex = primaryException(event);
  const frames = ex && isRecord(ex.stacktrace) && Array.isArray(ex.stacktrace.frames) ? (ex.stacktrace.frames as FrameLike[]) : [];
  if (!frames.length) return "";
  // Newest frame is last; prefer the newest in-app frame when the SDK marks them.
  const inApp = [...frames].reverse().find((frame) => frame && frame.in_app === true);
  const frame = inApp ?? frames[frames.length - 1];
  if (!frame) return "";
  const file = String(frame.filename ?? frame.abs_path ?? "").split(/[\\/]/).pop() ?? "";
  return `${file}:${String(frame.function ?? "?")}:${String(frame.lineno ?? "?")}`;
}

/** `type | normalized message | top frame` — stable across repeats of one bug. */
export function sentryEventFingerprint(event: object): string {
  const record = event as AnyRecord;
  return `${eventType(record)}|${normalizeErrorMessage(eventMessage(record))}|${topFrame(record)}`;
}

/** True for errors that are never worth a Sentry event (see `NOISY_ERROR_PATTERNS`). */
export function isNoisyErrorEvent(event: object, patterns: readonly RegExp[] = NOISY_ERROR_PATTERNS): boolean {
  const record = event as AnyRecord;
  const text = `${eventType(record)}: ${eventMessage(record)}`;
  return patterns.some((re) => re.test(text));
}

export interface EventRateLimiterOptions {
  /** Max events sent for one fingerprint per session (default 3). */
  maxPerFingerprint?: number;
  /** Max events sent per session, all fingerprints combined (default 30). */
  maxPerSession?: number;
  /** Extra patterns (matched against `Type: message`) to always drop. */
  ignore?: readonly RegExp[];
  /** Disable the built-in noisy-error filter (default false). */
  keepNoisy?: boolean;
}

export interface EventRateLimiter {
  /** Records the event and returns whether it may be sent. */
  shouldSend(event: object): boolean;
  /** Events allowed through so far this session. */
  readonly sentCount: number;
  /** Events dropped so far this session (noise + caps). */
  readonly droppedCount: number;
  reset(): void;
}

/**
 * Per-session quota guard for the Sentry Free Tier (5,000 errors / month):
 * drops known noise, at most `maxPerFingerprint` repeats of one error, and
 * anything past `maxPerSession`.
 */
export function createEventRateLimiter(options: EventRateLimiterOptions = {}): EventRateLimiter {
  const maxPerFingerprint = Math.max(0, options.maxPerFingerprint ?? 3);
  const maxPerSession = Math.max(0, options.maxPerSession ?? 30);
  const patterns = [...(options.keepNoisy ? [] : NOISY_ERROR_PATTERNS), ...(options.ignore ?? [])];
  const counts = new Map<string, number>();
  let sent = 0;
  let dropped = 0;
  const drop = () => { dropped += 1; return false; };
  return {
    shouldSend(event) {
      if (patterns.length && isNoisyErrorEvent(event, patterns)) return drop();
      if (sent >= maxPerSession) return drop();
      const fingerprint = sentryEventFingerprint(event);
      const seen = counts.get(fingerprint) ?? 0;
      if (seen >= maxPerFingerprint) return drop();
      // Bound memory under pathological fingerprint churn (the session cap already bounds sends).
      if (counts.size > 1000) counts.clear();
      counts.set(fingerprint, seen + 1);
      sent += 1;
      return true;
    },
    get sentCount() { return sent; },
    get droppedCount() { return dropped; },
    reset() { counts.clear(); sent = 0; dropped = 0; },
  };
}

/* ------------------------------------------------------------------------ */
/* Config helpers                                                           */
/* ------------------------------------------------------------------------ */

/** `HELM_TELEMETRY=0|false|off|no` (or `DO_NOT_TRACK=1`) disables telemetry. */
export function telemetryDisabledByEnv(env: Record<string, string | undefined>): boolean {
  const flag = env.HELM_TELEMETRY?.trim().toLowerCase();
  if (flag && ["0", "false", "off", "no", "disabled"].includes(flag)) return true;
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  return !!dnt && dnt !== "0" && dnt !== "false";
}

/** First non-empty DSN from `HELM_SENTRY_DSN` / `SENTRY_DSN`, unless telemetry is disabled. */
export function resolveSentryDsn(env: Record<string, string | undefined>, fallback?: string): string | undefined {
  if (telemetryDisabledByEnv(env)) return undefined;
  const dsn = env.HELM_SENTRY_DSN?.trim() || env.SENTRY_DSN?.trim() || fallback?.trim();
  return dsn || undefined;
}
