/** `http://` / `https://` links the OS hands to Helm, which may be the default browser (`open-url`, `second-instance`). */
const MAX_INCOMING_WEB_URL_CHARS = 8_192;

/**
 * Validate an incoming OS-delivered web URL (`http://` or `https://`).
 * Rejects non-HTTP(S) schemes, URLs with embedded credentials, empty hosts, and oversized strings.
 */
export function normalizeIncomingWebUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (!text || text.length > MAX_INCOMING_WEB_URL_CHARS) return undefined;
  if (!/^https?:\/\//i.test(text)) return undefined;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname || parsed.username || parsed.password) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Extract the first valid `http://` or `https://` URL passed on the process command line
 * (Linux / Windows default-browser launches and `second-instance` activations).
 * Skips executable path (`argv[0]`) and option flags (`--...`).
 */
export function webUrlFromArgv(argv: readonly string[]): string | undefined {
  let seenDoubleDash = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!seenDoubleDash && arg === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && arg.startsWith("-")) continue;
    const url = normalizeIncomingWebUrl(arg);
    if (url) return url;
  }
  return undefined;
}
