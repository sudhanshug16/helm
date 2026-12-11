/**
 * Point & Ask: what the owner pointed at on screen, and the `<helm_point_context>` block that
 * carries it to the agent. The question stays first; the block follows with the source app /
 * Helm tab, the element's role + text, surrounding context and a screenshot path. `ThreadMessages`
 * folds the block into a "Pointed at …" chip, like `<helm_view_context>`.
 *
 * Shared by the Electron main process (`electron/screen-point.ts`) and the renderer.
 */

export interface PointRect { x: number; y: number; width: number; height: number }

/** Where a point target came from. */
export type PointSource =
  /** Any OS app, via the macOS Accessibility helper. */
  | "os"
  /** A Helm Browser / Web App tab (live DOM hit-test), in the main window or a popped-out window. */
  | "helm-tab"
  /** Helm's own UI (the React shell). */
  | "helm-shell"
  /** A dragged rectangle (no element). */
  | "region";

export interface PointTarget {
  kind: "element" | "region";
  source: PointSource;
  /** Global screen rect in logical points / DIP (top-left origin). */
  bounds: PointRect;
  appName?: string;
  bundleId?: string;
  pid?: number;
  windowTitle?: string;
  role?: string;
  title?: string;
  description?: string;
  value?: string;
  /** One-line preview for the floating chip. */
  snippet?: string;
  /** Element + surrounding context, capped (~4 KB). */
  contextText?: string;
  /** Helm tabs only. */
  tabId?: number;
  appId?: string;
  url?: string;
}

/** A cropped screenshot of the pointed-at element / region saved by the main process. */
export interface PointScreenshot {
  path: string;
  width: number;
  height: number;
  sizeBytes: number;
  /** Small data URL preview for the composer chip (never sent to the agent). */
  thumbDataUrl?: string;
}

export const POINT_CONTEXT_OPEN = "<helm_point_context>";
export const POINT_CONTEXT_CLOSE = "</helm_point_context>";
/** Cap for the element / surrounding context text inside the block. */
export const POINT_CONTEXT_MAX = 4000;

const one = (text: string | undefined, max = 160): string => {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Strip characters that would let pointed-at text forge or close the context block. */
function sanitizeBlockText(text: string): string {
  return text.replace(/<\/?helm_(?:point|view)_context>/gi, "").replace(/\r\n?/g, "\n");
}

function capText(text: string, max: number): string {
  const clean = sanitizeBlockText(text).trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** `AXStaticText` → `static text`, `button` stays `button`. */
export function friendlyRole(role: string | undefined): string | undefined {
  if (!role) return undefined;
  const bare = role.replace(/^AX/, "");
  if (!bare) return undefined;
  return bare.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

/** Display label for the source app (`Slack`, `Helm`, `Admin (Helm Web App)`). */
export function pointAppLabel(target: Pick<PointTarget, "source" | "appName">): string {
  const name = one(target.appName, 60);
  if (target.source === "helm-shell") return "Helm";
  if (target.source === "helm-tab") return name || "Helm Browser";
  return name || (target.source === "region" ? "Screen region" : "App");
}

/** One-line chip summary: `Slack · "I'll write back to all three…"`. */
export function pointSummary(target: PointTarget): string {
  const app = pointAppLabel(target);
  if (target.kind === "region") return `${app} · region ${Math.round(target.bounds.width)}×${Math.round(target.bounds.height)}`;
  const snippet = one(target.snippet || target.title || target.value || target.description, 60);
  return snippet ? `${app} · "${snippet}"` : app;
}

function sourceLine(target: PointTarget): string {
  switch (target.source) {
    case "helm-tab": {
      const handle = target.tabId !== undefined ? ` (tabId=${target.tabId})` : "";
      const kind = target.appId ? "Helm Web App" : "Helm Browser tab";
      return `Source: ${kind} · ${pointAppLabel(target)}${handle}${target.url ? ` · ${one(target.url, 300)}` : ""}`;
    }
    case "helm-shell":
      return `Source: Helm app UI${target.windowTitle ? ` · "${one(target.windowTitle)}"` : ""}`;
    case "region":
      return `Source: dragged screen region${target.appName ? ` over ${one(target.appName, 80)}` : ""}${target.windowTitle ? ` — "${one(target.windowTitle)}"` : ""}`;
    default: {
      const app = one(target.appName, 80) || "another app";
      const bundle = target.bundleId ? ` (${one(target.bundleId, 120)})` : "";
      return `Source: ${app}${bundle}${target.windowTitle ? ` · window "${one(target.windowTitle)}"` : ""}`;
    }
  }
}

export interface FormatPointMessageInput {
  question: string;
  target: PointTarget;
  screenshot?: Pick<PointScreenshot, "path" | "width" | "height">;
}

/**
 * The message sent to the agent: the question, then the `<helm_point_context>` block.
 * Pointed-at text is capped and can never close or forge the block.
 */
export function formatPointMessage({ question, target, screenshot }: FormatPointMessageInput): string {
  const text = question.trim();
  const lines: string[] = [`Pointed at: ${pointSummary(target)}`, sourceLine(target)];
  if (target.kind === "element") {
    const role = friendlyRole(target.role);
    const label = one(target.title || target.description, 200);
    if (role || label) lines.push(`Element: ${role ?? "element"}${label ? ` "${label}"` : ""}`);
    if (target.value && target.value !== target.title) lines.push(`Value: ${one(target.value, 300)}`);
  }
  const b = target.bounds;
  lines.push(`Bounds: x=${Math.round(b.x)} y=${Math.round(b.y)} ${Math.round(b.width)}×${Math.round(b.height)} (screen points)`);
  if (screenshot) lines.push(`Screenshot: ${screenshot.path} (${screenshot.width}×${screenshot.height} PNG, attached)`);
  const context = target.contextText ? capText(target.contextText, POINT_CONTEXT_MAX) : "";
  if (context) lines.push("Context:", context);
  else if (target.kind === "region") lines.push("(No text captured for this region; see the screenshot.)");
  const block = lines.map(sanitizeBlockText).join("\n");
  return `${text}\n\n${POINT_CONTEXT_OPEN}\n${block}\n${POINT_CONTEXT_CLOSE}`;
}

export interface ParsedPointContext {
  body: string;
  /** Lines inside the block (undefined when the message has none). */
  context?: string[];
  /** One-line summary for the chip: `Slack · "Launch review"`. */
  summary?: string;
}

const BLOCK = /\n*<helm_point_context>\n([\s\S]*?)\n<\/helm_point_context>\s*$/;

/** Inverse of {@link formatPointMessage}: split the trailing point block from the question. */
export function parsePointContext(content: string): ParsedPointContext {
  const match = BLOCK.exec(content);
  if (!match) return { body: content };
  const context = match[1]!.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  const head = context.find((line) => line.startsWith("Pointed at: "));
  const summary = head?.slice("Pointed at: ".length).trim();
  return { body: content.slice(0, match.index).trimEnd(), context, summary: summary || undefined };
}

/* ------------------------- hotkey settings (local) ------------------------ */

export const POINT_ASK_DEFAULT_SHORTCUT = "Alt+Shift+Space";

export interface PointAskConfig {
  enabled: boolean;
  /** Electron accelerator; empty = no hotkey (Command Palette / menu still work). */
  shortcut: string;
  /** Agent to ask; empty = Talk to Agent target, else the default agent. */
  agentRoleId?: string;
}

const STORAGE_KEY = "helm.pointAsk";

export function defaultPointAskConfig(): PointAskConfig {
  return { enabled: true, shortcut: POINT_ASK_DEFAULT_SHORTCUT };
}

/** Coerce stored JSON into a config (unknown / malformed → defaults). */
export function parsePointAskConfig(raw: unknown): PointAskConfig {
  const base = defaultPointAskConfig();
  if (!raw || typeof raw !== "object") return base;
  const value = raw as Record<string, unknown>;
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : base.enabled,
    shortcut: typeof value.shortcut === "string" ? value.shortcut.trim() : base.shortcut,
    ...(typeof value.agentRoleId === "string" && value.agentRoleId && { agentRoleId: value.agentRoleId }),
  };
}

export function readPointAskConfig(): PointAskConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return parsePointAskConfig(raw ? JSON.parse(raw) : undefined);
  } catch {
    return defaultPointAskConfig();
  }
}

export function savePointAskConfig(config: PointAskConfig): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch { /* storage may be disabled */ }
}

/* ---------------------- floating mini-chat (IPC shapes) ------------------- */

export interface PointChatMessage {
  id: string;
  role: "owner" | "agent";
  text: string;
  /** Still streaming from the pod. */
  streaming?: boolean;
}

/** Live state of a Point & Ask conversation, pushed from the Helm renderer (which owns the pod stream). */
export interface PointChatSnapshot {
  sessionId: string;
  threadId?: string;
  agentName?: string;
  phase: "sending" | "working" | "waiting" | "done" | "error";
  /** `Running browser_click…`, `Thinking…`, `Needs your decision in Helm`. */
  status?: string;
  messages: PointChatMessage[];
  error?: string;
}

export interface PointAgentOption { id: string; name: string }

/** Main → popover render state. */
export interface PointPopoverState {
  phase: "compose" | "chat";
  theme: "dark" | "light";
  isMac: boolean;
  kind: PointTarget["kind"];
  appLabel: string;
  summary: string;
  snippet: string;
  thumb?: string;
  agents: PointAgentOption[];
  agentRoleId?: string;
  dictationAvailable: boolean;
  chat?: PointChatSnapshot;
  /** Dictated text to append to the input (id increments per insert). */
  insert?: { id: number; text: string };
  error?: string;
}

/** Main → overlay render state. */
export interface PointOverlayState {
  mode: "pointing" | "anchored";
  theme: "dark" | "light";
  isMac: boolean;
  /** Overlay-local rect kept highlighted after a selection. */
  anchor?: PointRect;
}

/** Overlay `hit` response: what to highlight (overlay-local rect) plus an optional hint pill. */
export interface PointHoverResult {
  token?: number;
  local?: PointRect;
  appLabel?: string;
  snippet?: string;
  hint?: "accessibility" | "region-only";
}
