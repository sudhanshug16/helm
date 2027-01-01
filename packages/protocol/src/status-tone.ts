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

/** True when a field name represents minor currency units (e.g. `total_cents`, `amount_paise`, `price_fils`). */
export function isCentsField(fieldOrHint: string): boolean {
  return /(?:^|[_\s.-])(cents|paise|paisa|pence|fils|minor|minor_units)\b|_(cents|paise|paisa|pence|fils|minor)\b/i.test(fieldOrHint);
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "HUF", "IDR", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
]);
const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/** Return standard decimal places for an ISO 4217 currency code (JPY=0, KWD=3, INR/USD=2). */
export function currencyFractionDigits(currency?: string): number {
  if (!currency) return 2;
  const code = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  try {
    const resolved = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions();
    if (typeof resolved.maximumFractionDigits === "number") return resolved.maximumFractionDigits;
  } catch {
    // Fall back to 2 decimals for unrecognized codes
  }
  return 2;
}

const CURRENCY_TEXT_PATTERNS: readonly [RegExp, string][] = [
  [/₹|\binr\b|_inr\b|\brupees?\b|\bpaise\b|_paise\b|\bpaisa\b/i, "INR"],
  [/\bjpy\b|_jpy\b|\byen\b|¥/i, "JPY"],
  [/\bkwd\b|_kwd\b|\bkuwaiti\s+dinars?\b|\bfils\b|_fils\b/i, "KWD"],
  [/€|\beur\b|_eur\b|\beuros?\b/i, "EUR"],
  [/£|\bgbp\b|_gbp\b|\bpounds?\b|\bpence\b|_pence\b/i, "GBP"],
  [/\$|\busd\b|_usd\b|\bdollars?\b/i, "USD"],
  [/\bcad\b|_cad\b/i, "CAD"],
  [/\baud\b|_aud\b/i, "AUD"],
  [/\bchf\b|_chf\b/i, "CHF"],
  [/\bsgd\b|_sgd\b/i, "SGD"],
  [/\baed\b|_aed\b/i, "AED"],
  [/\bsar\b|_sar\b/i, "SAR"],
  [/\bbhd\b|_bhd\b/i, "BHD"],
  [/\bomr\b|_omr\b/i, "OMR"],
  [/\bjod\b|_jod\b/i, "JOD"],
  [/\btnd\b|_tnd\b/i, "TND"],
  [/\bkrw\b|_krw\b|₩/i, "KRW"],
  [/\bvnd\b|_vnd\b|₫/i, "VND"],
  [/\bmxn\b|_mxn\b/i, "MXN"],
  [/\bbrl\b|_brl\b/i, "BRL"],
  [/\bzar\b|_zar\b/i, "ZAR"],
  [/\bnzd\b|_nzd\b/i, "NZD"],
  [/\bhkd\b|_hkd\b/i, "HKD"],
  [/\bcny\b|_cny\b|\brmb\b/i, "CNY"],
  [/\bsek\b|_sek\b/i, "SEK"],
  [/\bnok\b|_nok\b/i, "NOK"],
  [/\bdkk\b|_dkk\b/i, "DKK"],
];

/** Extract an explicit ISO currency code from a field name, label, or schema description; never guesses. */
export function extractCurrencyFromText(text?: string | null): string | undefined {
  if (!text) return undefined;
  for (const [re, code] of CURRENCY_TEXT_PATTERNS) {
    if (re.test(text)) return code;
  }
  return undefined;
}

/** Read an explicit 3-letter ISO currency code from a record or answer object (`currency`, `currency_code`, etc.). */
export function readCurrencyFromRecord(record: Record<string, unknown> | undefined | null): string | undefined {
  if (!record || typeof record !== "object") return undefined;
  for (const key of ["currency", "currency_code", "iso_currency", "currencyCode", "isoCurrency"]) {
    const val = record[key];
    if (typeof val === "string" && /^[A-Z]{3}$/i.test(val.trim())) {
      return val.trim().toUpperCase();
    }
  }
  return undefined;
}

const MONEY_FIELD_RE =
  /(?:^|[_\s-])(price|amount|total|subtotal|cost|fee|payout|revenue|balance|refund|tip|tax|spend|budget|usd|eur|gbp|inr|jpy|kwd|cad|aud|chf|sgd|aed|sar|dollars?|rupees?|euros?|pounds?|yen|dinars?|cents|paise|paisa|pence|fils|minor)(?:$|[_\s-])|[$€£₹¥₩₫]/i;

const NON_MONEY_COUNT_RE = /(?:count|qty|quantity|bags|items|orders|num|index|id)\b/i;

/**
 * Detect whether a field + label represents money and which currency code is KNOWN.
 * NEVER invents a currency: when currency is unknown, returns `currency: undefined`
 * so callers format with decimals (and divide minor units) without adding a bogus symbol.
 */
export function detectMoneyField(
  field: string,
  label = "",
  rowCurrency?: unknown,
  opts?: { columnCurrency?: string; schemaHint?: string },
): { isMoney: boolean; isCents: boolean; currency?: string; fractionDigits: number; minorDivisor: number } {
  const hint = `${field} ${label}`;
  const minor = isCentsField(field) || isCentsField(label);

  let currency: string | undefined;
  if (typeof opts?.columnCurrency === "string" && /^[A-Z]{3}$/i.test(opts.columnCurrency.trim())) {
    currency = opts.columnCurrency.trim().toUpperCase();
  } else {
    currency = extractCurrencyFromText(field) ?? extractCurrencyFromText(label);
  }
  if (!currency && typeof rowCurrency === "string" && /^[A-Z]{3}$/i.test(rowCurrency.trim())) {
    currency = rowCurrency.trim().toUpperCase();
  }
  if (!currency && opts?.schemaHint) {
    currency = extractCurrencyFromText(opts.schemaHint);
  }

  const isMoney = minor || Boolean(opts?.columnCurrency) || Boolean(extractCurrencyFromText(hint)) || (MONEY_FIELD_RE.test(hint) && !NON_MONEY_COUNT_RE.test(hint));
  if (!isMoney) return { isMoney: false, isCents: false, fractionDigits: 2, minorDivisor: 1 };

  const fractionDigits = currency ? currencyFractionDigits(currency) : 2;
  const minorDivisor = minor
    ? (/(?:^|[_\s.-])cents\b|_cents\b/i.test(hint) && !currency ? 100 : 10 ** fractionDigits)
    : 1;

  return {
    isMoney: true,
    isCents: minor,
    ...(currency ? { currency } : {}),
    fractionDigits,
    minorDivisor,
  };
}

/**
 * Format a numeric value consistently across desktop, phone, Hub, and previews.
 * Uses the person's region (`locale: undefined` by default) for grouping/decimal separators,
 * and shows a currency symbol ONLY when `opts.currency` is explicitly known.
 */
export function formatDisplayNumber(
  value: unknown,
  opts?: { currency?: string; fractionDigits?: number; isCents?: boolean; minorDivisor?: number; locale?: string },
): string {
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(raw)) return value === undefined || value === null || value === "" ? "—" : String(value);

  const digits = opts?.fractionDigits ?? (opts?.currency ? currencyFractionDigits(opts.currency) : undefined);
  const divisor = opts?.minorDivisor ?? (opts?.isCents ? 10 ** (digits ?? 2) : 1);
  const n = divisor > 1 ? raw / divisor : raw;
  const locale = opts?.locale;

  if (opts?.currency) {
    const curDigits = opts?.fractionDigits ?? currencyFractionDigits(opts.currency);
    try {
      return n.toLocaleString(locale, {
        style: "currency",
        currency: opts.currency,
        minimumFractionDigits: curDigits,
        maximumFractionDigits: curDigits,
      });
    } catch {
      // Fall back to fixed-decimal if unknown currency code
    }
  }
  if (digits !== undefined) {
    return n.toLocaleString(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }
  return n.toLocaleString(locale, { maximumFractionDigits: 2 });
}
