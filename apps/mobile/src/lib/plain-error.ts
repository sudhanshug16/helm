import { classifyAiFailure, redactText, toPlainError, type PlainErrorOptions } from "@helm/protocol";

export interface PlainError {
  /** One short line in plain English. Never raw JSON, stack traces, or paths. */
  readonly message: string;
  /** Redacted raw technical detail, shown only behind a "Details" toggle. */
  readonly details?: string;
  /** Whether a "Try again" action makes sense. */
  readonly canRetry: boolean;
}

function isPlainError(value: unknown): value is PlainError {
  return (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof (value as { message: unknown }).message === "string" &&
    "canRetry" in value &&
    typeof (value as { canRetry: unknown }).canRetry === "boolean" &&
    !(value instanceof Error)
  );
}

function rawString(err: unknown): string {
  if (typeof err === "string") return err.trim();
  if (err instanceof Error) return (err.message || err.name || "").trim();
  if (err && typeof err === "object") {
    const obj = err as { message?: unknown; error?: unknown };
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
    if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim();
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return err == null ? "" : String(err).trim();
}

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.trim()) return code.trim();
  }
  return undefined;
}

/** True when a string looks like a JSON payload or serialized object/array. */
function looksLikeJson(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  if ((s.startsWith("{") && (s.includes(":") || s.endsWith("}"))) || (s.startsWith("[") && s.includes("{"))) {
    return true;
  }
  return /\{\s*"[^"]+"\s*:/.test(s);
}

function oneLine(text: string, max = 140): string {
  const clean = redactText(text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim());
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

function redactedDetails(raw: string, explicit?: string): string | undefined {
  const candidate = (explicit ?? raw).trim();
  if (!candidate) return undefined;
  const clean = redactText(candidate.replace(/\r\n/g, "\n").trim());
  return clean.length > 800 ? `${clean.slice(0, 797).trimEnd()}…` : clean;
}

/**
 * Turns any thrown value, RPC error, HTTP error, or raw JSON string into
 * one short line of plain words plus optional redacted technical details.
 */
export function plainError(err: unknown, opts: PlainErrorOptions = {}): PlainError {
  if (isPlainError(err) && !looksLikeJson(err.message)) return err;

  const raw = rawString(err);
  const code = opts.code ?? errorCode(err);

  // The phone is newer than the computer it talks to, which does not know this call yet.
  if (/^unknown method \S+$/i.test(raw.trim())) {
    return { message: "This computer needs the newest Helm for that. Update it in Settings › Computers.", canRetry: false };
  }

  // `UNKNOWN_PHONE`: it answers, so the network is fine, and trying again changes nothing.
  if (raw === "The pod rejected this access token") {
    return { message: "This computer doesn't know this phone. Connect it again with a code from Helm on the computer.", canRetry: false };
  }

  // Check AI-specific failures first (missing key, expired login, rate limit, bad model).
  const ai = raw ? classifyAiFailure(raw) : undefined;
  if (ai) {
    const message = oneLine(ai.summary || ai.title);
    const details = redactedDetails(raw, ai.details ?? opts.details);
    return {
      message,
      ...(details && details !== message ? { details } : {}),
      canRetry: ai.kind === "limit",
    };
  }

  // Catch arbitrary raw JSON payloads before falling through to generic text.
  if (looksLikeJson(raw)) {
    const translated = toPlainError(raw, { ...opts, code });
    const message = looksLikeJson(translated.message)
      ? oneLine(opts.fallback ?? (opts.subject ? `${opts.subject} couldn't finish that. Try again.` : "Something went wrong. Try again."))
      : oneLine(translated.message);
    const details = redactedDetails(raw, translated.details ?? opts.details);
    return {
      message,
      ...(details && details !== message ? { details } : {}),
      canRetry: translated.canRetry,
    };
  }

  const translated = toPlainError(err, { ...opts, code });
  const message = oneLine(translated.message);
  const details = translated.details
    ? redactedDetails(translated.details)
    : raw && raw !== message && (raw.length > message.length + 12 || /\n/.test(raw))
      ? redactedDetails(raw)
      : undefined;

  return {
    message,
    ...(details && details !== message ? { details } : {}),
    canRetry: translated.canRetry,
  };
}

/** Convenience helper when only the single plain-English sentence is needed. */
export function plainErrorText(err: unknown, opts: PlainErrorOptions = {}): string {
  return plainError(err, opts).message;
}
