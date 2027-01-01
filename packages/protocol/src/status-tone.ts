/**
 * One canonical status -> colour mapping shared by desktop apps, phone apps,
 * chat views, daemon previews, and Helm Hub.
 */
export type StatusTone = "neutral" | "ok" | "warn" | "bad" | "info";

/**
 * Serializable regex sources so Hub's self-contained browser JS can run the
 * exact same status -> colour logic with zero drift.
 */
export const STATUS_TONE_PATTERNS = {
  bad: "\\b(late|overdue|failed|fail|error|cancel|cancelled|canceled|urgent|critical|blocked|rejected|declined|locked|expired|missing|past due|no show|missed|recalled|deactivated|disabled|false|budget exceeded)\\b",
  warn: "\\b(pending|waiting|hold|on hold|high|rush|warning|review|needs|delayed|partial|paused|draft|open|medium|degraded|stale|acknowledged|todo|to do)\\b",
  ok: "\\b(delivered|done|complete|completed|paid|active|approved|ok|ready|confirmed|resolved|success|succeeded|attended|verified|clean|live|healthy|enabled|pass|passed|yes|true)\\b",
  info: "\\b(out for delivery|in transit|in progress|in wash|assigned|scheduled|washing|drying|folding|pickup|picked up|dispatched|running|processing|new|en route|queued|info)\\b",
} as const;

const BAD_RE = new RegExp(STATUS_TONE_PATTERNS.bad);
const WARN_RE = new RegExp(STATUS_TONE_PATTERNS.warn);
const OK_RE = new RegExp(STATUS_TONE_PATTERNS.ok);
const INFO_RE = new RegExp(STATUS_TONE_PATTERNS.info);

/** Map any status / state / priority label to its semantic Helm tone. */
export function statusTone(value: unknown): StatusTone {
  const s = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  if (!s) return "neutral";
  if (BAD_RE.test(s)) return "bad";
  if (WARN_RE.test(s)) return "warn";
  if (OK_RE.test(s)) return "ok";
  if (INFO_RE.test(s)) return "info";
  return "neutral";
}

/** True when a field name represents an integer cent amount (e.g. `total_cents`, `amount_cents`). */
export function isCentsField(fieldOrHint: string): boolean {
  return /(?:^|[_\s.-])cents\b|_cents\b/i.test(fieldOrHint);
}

const MONEY_FIELD_RE =
  /(?:^|[_\s-])(price|amount|total|subtotal|cost|fee|payout|revenue|balance|refund|tip|tax|spend|budget|usd|eur|gbp|dollars?|cents)(?:$|[_\s-])|[$€£]/i;

const NON_MONEY_COUNT_RE = /(?:count|qty|quantity|bags|items|orders|num|index|id)\b/i;

/** Detect whether a field + label represents money and which currency code to use. */
export function detectMoneyField(
  field: string,
  label = "",
  rowCurrency?: unknown,
): { isMoney: boolean; isCents: boolean; currency?: string } {
  const hint = `${field} ${label}`;
  const cents = isCentsField(field) || isCentsField(label);
  const isMoney = cents || (MONEY_FIELD_RE.test(hint) && !NON_MONEY_COUNT_RE.test(hint));
  if (!isMoney) return { isMoney: false, isCents: false };

  let currency: string | undefined;
  if (/€|\beur\b/i.test(hint)) currency = "EUR";
  else if (/£|\bgbp\b/i.test(hint)) currency = "GBP";
  else if (/\$|\busd\b|\bdollars?\b/i.test(hint)) currency = "USD";
  else if (typeof rowCurrency === "string" && /^[A-Z]{3}$/i.test(rowCurrency.trim())) {
    currency = rowCurrency.trim().toUpperCase();
  } else if (cents || /(?:total|amount|price|cost|fee|payout|revenue|balance|refund|subtotal|spend)/i.test(hint)) {
    currency = "USD";
  }
  return { isMoney: true, isCents: cents, ...(currency ? { currency } : {}) };
}

/** Format a numeric value consistently across desktop, phone, and previews. */
export function formatDisplayNumber(
  value: unknown,
  opts?: { currency?: string; fractionDigits?: number; isCents?: boolean },
): string {
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(raw)) return value === undefined || value === null || value === "" ? "—" : String(value);
  const n = opts?.isCents ? raw / 100 : raw;
  if (opts?.currency) {
    try {
      return n.toLocaleString("en-US", {
        style: "currency",
        currency: opts.currency,
        minimumFractionDigits: opts.fractionDigits ?? 2,
        maximumFractionDigits: opts.fractionDigits ?? 2,
      });
    } catch {
      // Fallback to fixed-decimal if unknown currency code
    }
  }
  if (opts?.fractionDigits !== undefined) {
    return n.toLocaleString("en-US", {
      minimumFractionDigits: opts.fractionDigits,
      maximumFractionDigits: opts.fractionDigits,
    });
  }
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}
