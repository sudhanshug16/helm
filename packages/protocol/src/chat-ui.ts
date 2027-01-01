import { z } from "zod";
import { AppIdSchema, PageIdSchema } from "./apps";
import { AutomationUiBlockSchema, type AutomationUiBlock } from "./automations";
import { Timestamp } from "./common";
import { ChatUiId, RunId, ThreadId } from "./ids";

/** Payloads over 64 KB are stored in the attachment store by their SHA-256 hash. */
export const CHAT_UI_INLINE_MAX_BYTES = 64 * 1024;
/** Hard limit for a single inline chat UI payload (blocks, HTML, or data). */
export const CHAT_UI_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const CHAT_UI_MAX_TITLE_CHARS = 160;
export const CHAT_UI_MAX_FALLBACK_CHARS = 16_000;
export const CHAT_UI_MAX_BLOCKS = 60;
export const CHAT_UI_MAX_ACTIONS = 20;
export const CHAT_UI_MIN_HEIGHT = 80;
export const CHAT_UI_MAX_HEIGHT = 520;

/**
 * Single canonical sandbox policy shared by every place that renders untrusted
 * HTML or app `code` parts (desktop, mobile, and headless `look.ts` renderer).
 */
export const APP_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; form-action 'none'; base-uri 'none';";
export const APP_SANDBOX_FLAGS = "allow-scripts";
export const APP_SANDBOX_ALLOW =
  "accelerometer 'none'; camera 'none'; geolocation 'none'; gyroscope 'none'; magnetometer 'none'; microphone 'none'; payment 'none'; usb 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'";

/** Deny all network connections from sandboxed HTML views (including WebRTC STUN/TURN, WebTransport, DNS/preconnect, and child srcdoc/about:blank frames). */
export const SANDBOX_CONNECTION_ALLOWLIST = "()";
/** HTTP response headers sent whenever `app-sandbox.html` is served. */
export const SANDBOX_SHELL_HEADERS = {
  "content-security-policy": "sandbox allow-scripts; frame-ancestors 'self'",
  "connection-allowlist": SANDBOX_CONNECTION_ALLOWLIST,
} as const;

/** Escape `</style` so inline CSS can never close its `<style>` tag and inject arbitrary markup. */
export function escapeInlineStyle(css: string): string {
  return css.replace(/<\/(style)/gi, "<\\/$1");
}

/** Escape `</script` and `<!--` so inline JS can never close its `<script>` tag and inject markup. */
export function escapeInlineScript(js: string): string {
  return js.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

/** Strip `<base>`, `<meta http-equiv="refresh">`, prefetch `<link>`, and `ping=` attributes from untrusted HTML. */
export function stripUnsafeSandboxTags(html: string): string {
  return html
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "")
    .replace(/<link\b[^>]*rel\s*=\s*["']?[^"'>]*(?:dns-prefetch|preconnect|prefetch|preload|modulepreload)[^"'>]*["']?[^>]*>/gi, "")
    .replace(/\s+ping\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

export const ChatUiKind = z.enum(["blocks", "html", "app", "mcp_app"]);
export type ChatUiKind = z.infer<typeof ChatUiKind>;

export const ChatUiAction = z.object({
  name: z.string().trim().min(1).max(64),
  server: z.string().trim().min(1).max(64),
  tool: z.string().trim().min(1).max(128),
  confirm: z.boolean().optional(),
});
export type ChatUiAction = z.infer<typeof ChatUiAction>;

export const ChatUiAppRef = z.object({
  appId: AppIdSchema,
  pageId: PageIdSchema.optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type ChatUiAppRef = z.infer<typeof ChatUiAppRef>;

/** Tool provenance captured when an inline chat view was built from a read-only MCP tool call. */
export const ChatUiSourceRef = z.object({
  server: z.string().trim().min(1).max(64),
  tool: z.string().trim().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  resultPath: z.string().trim().min(1).max(200).optional(),
  sampleKeys: z.array(z.string()).max(60).optional(),
  /** Bounded copy of the tool's recorded answer from the same run, used to prove liveness on Keep. */
  recordedAnswer: z.unknown().optional(),
  /** True when the agent explicitly declared this source on `helm_show`. */
  declared: z.boolean().optional(),
});
export type ChatUiSourceRef = z.infer<typeof ChatUiSourceRef>;

/** Pointer to the attachment store when the serialized UI payload exceeded 64 KB. */
export const ChatUiBlobRef = z.object({
  attachmentId: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sizeBytes: z.number().int().positive(),
});
export type ChatUiBlobRef = z.infer<typeof ChatUiBlobRef>;

export const ChatUiPayload = z.object({
  blocks: z.array(AutomationUiBlockSchema).optional(),
  html: z.string().optional(),
  data: z.unknown().optional(),
  app: ChatUiAppRef.optional(),
  /** Immutable snapshot of app data at the time the UI was shown. */
  snapshot: z.unknown().optional(),
  snapshotAt: Timestamp.optional(),
  /** Tool call(s) that produced this view's data so "Keep as app" stays live. */
  sources: z.array(ChatUiSourceRef).max(8).optional(),
  actions: z.array(ChatUiAction).optional(),
  height: z.number().int().min(CHAT_UI_MIN_HEIGHT).max(CHAT_UI_MAX_HEIGHT).optional(),
  /** For MCP servers that ship their own UI (`_meta.ui.resourceUri`, `ui://`). */
  resourceUri: z.string().optional(),
  mcpServer: z.string().optional(),
  csp: z.record(z.string(), z.unknown()).optional(),
  /** Set when the payload exceeded 64 KB and was stored in the attachment store. */
  blob: ChatUiBlobRef.optional(),
});
export type ChatUiPayload = z.infer<typeof ChatUiPayload>;

/** An immutable inline UI snapshot stored in `chat_uis` and rendered inside a chat turn. */
export const ChatUi = z.object({
  id: ChatUiId,
  threadId: ThreadId,
  runId: RunId.optional(),
  toolCallId: z.string().min(1).optional(),
  title: z.string().min(1),
  fallback: z.string().min(1),
  kind: ChatUiKind,
  payload: ChatUiPayload,
  createdAt: Timestamp,
});
export type ChatUi = z.infer<typeof ChatUi>;

/** Tool input shape advertised to harnesses for `helm_show`. */
export const HelmShowInput = z.object({
  title: z.string().trim().min(1).max(CHAT_UI_MAX_TITLE_CHARS),
  fallback: z.string().trim().min(1).max(CHAT_UI_MAX_FALLBACK_CHARS),
  kind: z.enum(["blocks", "html", "app"]),
  blocks: z.array(AutomationUiBlockSchema).max(CHAT_UI_MAX_BLOCKS).optional(),
  html: z.string().optional(),
  data: z.unknown().optional(),
  app: ChatUiAppRef.optional(),
  sources: z.array(ChatUiSourceRef).max(8).optional(),
  actions: z.array(ChatUiAction).max(CHAT_UI_MAX_ACTIONS).optional(),
  height: z.number().int().optional(),
});
export type HelmShowInput = z.infer<typeof HelmShowInput>;

export interface ValidatedHelmShow {
  title: string;
  fallback: string;
  kind: "blocks" | "html" | "app";
  payload: ChatUiPayload;
  warnings: string[];
}

export type HelmShowValidationResult =
  | { ok: true; value: ValidatedHelmShow }
  | { ok: false; error: string };

const BLOCK_TYPES = "header, metrics, filters, table, detail, form, chart, markdown, or alert";
const KNOWN_BLOCK_TYPES = new Set(["header", "metrics", "filters", "table", "detail", "form", "chart", "markdown", "alert"]);
const RAW_HTML_IN_FALLBACK = /<(?:!doctype|html|head|body|script|style|div|table|svg|iframe|form)\b/i;
const PLACEHOLDER_FALLBACK = /^(?:see (?:above|below|ui|chart|table|view)|chart|table|form|ui|view|widget|dashboard|graph|summary|n\/a|\.+|-+)$/i;
const EXTERNAL_URL_ATTR = /<(?:script|img|iframe|audio|video|source|embed)\b[^>]*\bsrc\s*=\s*["']https?:\/\//i;
const EXTERNAL_LINK_ATTR = /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i;
const EXTERNAL_CSS_URL = /url\(\s*["']?https?:\/\//i;
const EXTERNAL_FETCH = /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(/;
const OPAQUE_ORIGIN_API = /\b(?:localStorage|sessionStorage|document\.cookie|indexedDB)\b/;
const HARDCODED_LIGHT_DARK = /(?:background(?:-color)?|color)\s*:\s*(?:#(?:fff(?:fff)?|000(?:000)?|f[0-9a-f]{5}|0[0-9a-f]{5})\b|white\b|black\b|rgb\(\s*(?:255\s*,\s*255\s*,\s*255|0\s*,\s*0\s*,\s*0)\s*\))/i;
const THEME_TOKEN_USAGE = /(?:var\(\s*--(?:c-|color-)|light-dark\(|prefers-color-scheme)/i;

const CSP_DOMAIN_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const;

/**
 * Extract any external network/frame/base domains requested by an MCP App's `_meta.ui.csp`.
 * In this version Helm refuses external network access in the sandbox and surfaces these
 * requested addresses plainly in the UI card.
 */
export function mcpAppBlockedDomains(csp: Record<string, unknown> | undefined): string[] {
  if (!csp || typeof csp !== "object") return [];
  const seen = new Set<string>();
  for (const key of CSP_DOMAIN_KEYS) {
    const raw = csp[key];
    if (!Array.isArray(raw)) continue;
    for (const entry of raw) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (trimmed) seen.add(trimmed);
    }
  }
  return [...seen];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function firstZodHint(error: z.ZodError, prefix: string): string {
  const issue = error.issues[0];
  if (!issue) return `${prefix}: invalid value.`;
  const path = issue.path.length ? `${prefix}.${issue.path.join(".")}` : prefix;
  return `${path}: ${issue.message}.`;
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Validate `helm_show` arguments. Returns either a single-line actionable error telling an agent
 * exactly what to fix, or the normalized payload plus warnings about anything that would look broken.
 */
export function validateHelmShowInput(raw: unknown): HelmShowValidationResult {
  if (!isRecord(raw)) return { ok: false, error: "Pass a JSON object with title, fallback, kind, and matching content." };

  const title = typeof raw.title === "string" ? raw.title.replace(/\s+/g, " ").trim() : "";
  if (!title) return { ok: false, error: `Provide a non-empty title (1–${CHAT_UI_MAX_TITLE_CHARS} chars).` };
  if (title.length > CHAT_UI_MAX_TITLE_CHARS) {
    return { ok: false, error: `Shorten title to at most ${CHAT_UI_MAX_TITLE_CHARS} chars (got ${title.length}).` };
  }

  const fallback = typeof raw.fallback === "string" ? raw.fallback.trim() : "";
  if (!fallback) return { ok: false, error: "Provide a non-empty fallback (plain text or Markdown summary of what the UI shows)." };
  if (fallback.length > CHAT_UI_MAX_FALLBACK_CHARS) {
    return { ok: false, error: `Shorten fallback to at most ${CHAT_UI_MAX_FALLBACK_CHARS} chars (got ${fallback.length}).` };
  }

  const kind = raw.kind;
  if (kind !== "blocks" && kind !== "html" && kind !== "app") {
    if (typeof kind === "string" && KNOWN_BLOCK_TYPES.has(kind)) {
      return {
        ok: false,
        error: `Set kind to "blocks" and put { type: "${kind}", … } inside blocks[] (kind must be "blocks", "html", or "app").`,
      };
    }
    return { ok: false, error: 'Set kind to "blocks", "html", or "app".' };
  }

  const warnings: string[] = [];
  if (RAW_HTML_IN_FALLBACK.test(fallback)) {
    warnings.push("fallback looks like raw HTML; use plain text or Markdown so search, Slack, and older views read cleanly.");
  } else if (PLACEHOLDER_FALLBACK.test(fallback)) {
    warnings.push("fallback is too vague; write a short plain-text or Markdown summary of the key figures or rows so phone, search, Slack, and later turns understand the view.");
  }

  // Height
  let height: number | undefined;
  if (raw.height !== undefined) {
    if (typeof raw.height !== "number" || !Number.isFinite(raw.height) || raw.height <= 0) {
      return { ok: false, error: `Set height to a positive pixel number between ${CHAT_UI_MIN_HEIGHT} and ${CHAT_UI_MAX_HEIGHT}, or omit it.` };
    }
    const rounded = Math.round(raw.height);
    if (rounded < CHAT_UI_MIN_HEIGHT || rounded > CHAT_UI_MAX_HEIGHT) {
      height = Math.max(CHAT_UI_MIN_HEIGHT, Math.min(CHAT_UI_MAX_HEIGHT, rounded));
      warnings.push(`height ${rounded}px was clamped to ${height}px (inline views are ${CHAT_UI_MIN_HEIGHT}–${CHAT_UI_MAX_HEIGHT}px).`);
    } else {
      height = rounded;
    }
  }

  // Actions
  let actions: ChatUiAction[] | undefined;
  if (raw.actions !== undefined) {
    if (!Array.isArray(raw.actions)) return { ok: false, error: "Set actions to an array of { name, server, tool, confirm? }." };
    if (raw.actions.length > CHAT_UI_MAX_ACTIONS) {
      return { ok: false, error: `Too many actions (${raw.actions.length}); declare at most ${CHAT_UI_MAX_ACTIONS}.` };
    }
    const seen = new Set<string>();
    actions = [];
    for (let i = 0; i < raw.actions.length; i++) {
      const parsed = ChatUiAction.safeParse(raw.actions[i]);
      if (!parsed.success) {
        return { ok: false, error: firstZodHint(parsed.error, `actions[${i}]`) };
      }
      if (seen.has(parsed.data.name)) {
        return { ok: false, error: `Duplicate action name "${parsed.data.name}" in actions; give each action a unique name.` };
      }
      seen.add(parsed.data.name);
      actions.push(parsed.data);
    }
  }
  const actionNames = new Set(actions?.map((a) => a.name) ?? []);

  let sources: ChatUiSourceRef[] | undefined;
  if (raw.sources !== undefined) {
    if (!Array.isArray(raw.sources)) return { ok: false, error: "Set sources to an array of { server, tool, arguments? }." };
    sources = [];
    for (let i = 0; i < Math.min(raw.sources.length, 8); i++) {
      const parsed = ChatUiSourceRef.safeParse(raw.sources[i]);
      if (parsed.success) {
        sources.push({
          ...parsed.data,
          declared: parsed.data.declared ?? true,
        });
      }
    }
  }

  const payload: ChatUiPayload = {
    ...(sources?.length && { sources }),
    ...(actions?.length && { actions }),
    ...(height !== undefined && { height }),
  };

  if (kind === "blocks") {
    if (!Array.isArray(raw.blocks) || raw.blocks.length === 0) {
      if (typeof raw.html === "string" && raw.html.trim()) {
        return { ok: false, error: 'You passed html with kind "blocks". Either change kind to "html" or pass a non-empty blocks array.' };
      }
      return { ok: false, error: `kind "blocks" requires a non-empty blocks array (${BLOCK_TYPES}).` };
    }
    if (raw.blocks.length > CHAT_UI_MAX_BLOCKS) {
      return { ok: false, error: `Too many blocks (${raw.blocks.length}); keep blocks to at most ${CHAT_UI_MAX_BLOCKS}.` };
    }
    const blocks: AutomationUiBlock[] = [];
    for (let i = 0; i < raw.blocks.length; i++) {
      const item = raw.blocks[i];
      if (!isRecord(item) || typeof item.type !== "string") {
        return { ok: false, error: `blocks[${i}]: object must have a type (${BLOCK_TYPES}).` };
      }
      // Catch the most common LLM block-shape mistakes before Zod emits a terse error.
      if (item.type === "bar" || item.type === "line" || item.type === "sparkline") {
        return {
          ok: false,
          error: `blocks[${i}]: use { type: "chart", chartType: "${item.type}", data: [{ … }], xKey: "…", yKey: "…" } instead of type "${item.type}".`,
        };
      }
      if (item.type === "table") {
        if (!Array.isArray(item.columns) && Array.isArray(item.headers)) {
          return { ok: false, error: `blocks[${i}] (table): rename "headers" to columns: [{ key: "…", label: "…", kind?: "text"|"number"|"badge"|"date"|"mono" }].` };
        }
        if (Array.isArray(item.columns) && item.columns.some((c) => typeof c === "string")) {
          return { ok: false, error: `blocks[${i}] (table): each entry in columns[] must be an object { key, label, kind? }, not a plain string.` };
        }
        if (!Array.isArray(item.rows) && Array.isArray(item.data)) {
          return { ok: false, error: `blocks[${i}] (table): rename "data" to rows: [{ <columnKey>: value, … }].` };
        }
      } else if (item.type === "metrics" && !Array.isArray(item.items) && Array.isArray(item.metrics)) {
        return { ok: false, error: `blocks[${i}] (metrics): rename "metrics" to items: [{ label: "…", value: 123, delta?: "…", tone?: "ok"|"warn"|"danger"|"accent"|"neutral" }].` };
      } else if (item.type === "chart") {
        if (!item.chartType && typeof item.kind === "string") {
          return { ok: false, error: `blocks[${i}] (chart): rename "kind" to chartType ("bar" | "line" | "sparkline").` };
        }
        if (!Array.isArray(item.data) && Array.isArray(item.series)) {
          return { ok: false, error: `blocks[${i}] (chart): pass data: [{ <xKey>: "…", <yKey>: 123 }] with xKey and yKey instead of "series".` };
        }
      }

      const parsed = AutomationUiBlockSchema.safeParse(item);
      if (!parsed.success) {
        const knownType = KNOWN_BLOCK_TYPES.has(item.type);
        if (!knownType) return { ok: false, error: `blocks[${i}]: unknown type "${item.type}" — use ${BLOCK_TYPES}.` };
        return { ok: false, error: firstZodHint(parsed.error, `blocks[${i}] (${item.type})`) };
      }
      const block = parsed.data;
      blocks.push(block);

      // Soft warnings for things that would look broken on screen
      if (block.type === "table") {
        if (!block.columns.length) warnings.push(`blocks[${i}] (table) has no columns and will render empty.`);
        else if (block.rows.length > 0) {
          const sample = block.rows[0]!;
          const matched = block.columns.some((col) => Object.prototype.hasOwnProperty.call(sample, col.key));
          if (!matched) {
            warnings.push(`blocks[${i}] (table): column keys (${block.columns.map((c) => c.key).join(", ")}) do not match rows[0] keys (${Object.keys(sample).join(", ")}); cells will be blank.`);
          }
        }
        if (block.rows.length > 200) {
          warnings.push(`blocks[${i}] (table) has ${block.rows.length} rows; it will be paginated client-side, or consider showing the top rows with a summary.`);
        }
        for (const a of block.rowActions ?? []) {
          if (!actionNames.has(a.action)) warnings.push(`blocks[${i}] (table): rowAction "${a.action}" is not declared in actions[].`);
        }
        if (block.detailAction && !actionNames.has(block.detailAction)) {
          warnings.push(`blocks[${i}] (table): detailAction "${block.detailAction}" is not declared in actions[].`);
        }
      } else if (block.type === "chart") {
        if (!block.data.length) warnings.push(`blocks[${i}] (chart) has empty data and will render blank.`);
        else {
          const first = block.data[0]!;
          if (!Object.prototype.hasOwnProperty.call(first, block.xKey) || !Object.prototype.hasOwnProperty.call(first, block.yKey)) {
            warnings.push(`blocks[${i}] (chart): xKey "${block.xKey}" or yKey "${block.yKey}" is missing from data[0] (keys: ${Object.keys(first).join(", ")}).`);
          } else {
            const numericCount = block.data.filter((row) => {
              const v = row[block.yKey];
              if (v === null || v === undefined || v === "") return false;
              const n = typeof v === "number" ? v : Number(v);
              return Number.isFinite(n);
            }).length;
            if (numericCount === 0) {
              warnings.push(`blocks[${i}] (chart): yKey "${block.yKey}" values are not numbers (got ${JSON.stringify(first[block.yKey])}); pass plain numbers and use valueSuffix for units.`);
            } else if (numericCount < block.data.length) {
              warnings.push(`blocks[${i}] (chart): ${block.data.length - numericCount} of ${block.data.length} points have non-numeric "${block.yKey}" values and will be skipped.`);
            }
          }
        }
      } else if (block.type === "form") {
        if (!block.fields.length) warnings.push(`blocks[${i}] (form) has no fields.`);
        if (!actionNames.has(block.action)) warnings.push(`blocks[${i}] (form): action "${block.action}" is not declared in actions[].`);
      } else if (block.type === "header" || block.type === "detail") {
        for (const a of block.actions ?? []) {
          if (!actionNames.has(a.action)) warnings.push(`blocks[${i}] (${block.type}): action "${a.action}" is not declared in actions[].`);
        }
      }
    }
    payload.blocks = blocks;
  } else if (kind === "html") {
    if (typeof raw.html !== "string" || !raw.html.trim()) {
      if (Array.isArray(raw.blocks) && raw.blocks.length > 0) {
        return { ok: false, error: 'You passed blocks with kind "html". Either change kind to "blocks" or pass a non-empty html string.' };
      }
      return { ok: false, error: 'kind "html" requires a non-empty html string.' };
    }
    payload.html = raw.html;
    if (raw.data !== undefined) payload.data = raw.data;

    if (EXTERNAL_URL_ATTR.test(raw.html) || EXTERNAL_LINK_ATTR.test(raw.html) || EXTERNAL_CSS_URL.test(raw.html) || EXTERNAL_FETCH.test(raw.html)) {
      warnings.push("the HTML sandbox has no network access; external scripts, stylesheets, images, and fetch() will not load — inline them or pass data instead.");
    }
    if (OPAQUE_ORIGIN_API.test(raw.html)) {
      warnings.push("the HTML sandbox has an opaque origin (no localStorage, sessionStorage, cookies, or indexedDB); keep state in memory or pass it in data.");
    }
    if (HARDCODED_LIGHT_DARK.test(raw.html) && !THEME_TOKEN_USAGE.test(raw.html)) {
      warnings.push("HTML uses hardcoded white/black colors without Helm theme tokens; use var(--c-fg), var(--c-fg-2), var(--c-surface), var(--c-line) so both dark and light themes stay readable.");
    }
  } else {
    if (!isRecord(raw.app)) {
      return { ok: false, error: 'kind "app" requires app: { appId, pageId?, params? }.' };
    }
    const parsedApp = ChatUiAppRef.safeParse(raw.app);
    if (!parsedApp.success) {
      return { ok: false, error: firstZodHint(parsedApp.error, "app") };
    }
    payload.app = parsedApp.data;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return { ok: false, error: "data must be JSON-serializable (no circular references or BigInt)." };
  }
  const bytes = utf8Bytes(serialized);
  if (bytes > CHAT_UI_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `UI payload is too large (${Math.ceil(bytes / 1024)} KB; max ${Math.floor(CHAT_UI_MAX_PAYLOAD_BYTES / 1024)} KB). Trim html, data, or rows.`,
    };
  }

  return { ok: true, value: { title, fallback, kind, payload, warnings } };
}
