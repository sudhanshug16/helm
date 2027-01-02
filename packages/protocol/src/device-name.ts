/**
 * One shared sanitizer for device and computer names arriving from outside (daemon, Hub, join,
 * rename, announce, mobile, desktop): single line, zero ASCII/C1 control characters, zero ANSI
 * escape sequences, zero Unicode BiDi/direction overrides, collapsed whitespace, trimmed, max 80 chars.
 */

const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_OTHER = /\x1b[@-Z\\-_]|\x1b/g;
const LINE_BREAKS = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const CONTROL_AND_BIDI = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export const MAX_DEVICE_NAME_LENGTH = 80;

/** Clean an external device or computer name; returns `""` when nothing printable remains. */
export function cleanDeviceName(raw: string | null | undefined, maxLen = MAX_DEVICE_NAME_LENGTH): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(ANSI_OSC, "")
    .replace(ANSI_CSI, "")
    .replace(ANSI_OTHER, "")
    .replace(LINE_BREAKS, " ")
    .replace(CONTROL_AND_BIDI, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

/** Clean an external device or computer name, falling back to `"Phone"` / `"Computer"` when empty. */
export function sanitizeDeviceName(
  raw: string | null | undefined,
  fallback: "Phone" | "Computer" | string = "Phone",
  maxLen = MAX_DEVICE_NAME_LENGTH,
): string {
  return cleanDeviceName(raw, maxLen) || fallback;
}
