/** A date without a time is a calendar day: read it as local midnight, not UTC, so it never shows as the day before. */
export function parseDate(value: string | number): Date {
  return new Date(typeof value === "string" && /^\s*\d{4}-\d{2}-\d{2}\s*$/.test(value) ? `${value.trim()}T00:00:00` : value);
}
