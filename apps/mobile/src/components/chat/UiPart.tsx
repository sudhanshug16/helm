import { Component, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Linking, Platform, Pressable, ScrollView, Switch, Text, TextInput, View } from "react-native";
import { useRouter, type Href } from "expo-router";
import {
  CHAT_UI_MAX_HEIGHT,
  CHAT_UI_MAX_PAYLOAD_BYTES,
  CHAT_UI_MIN_HEIGHT,
  mcpAppBlockedDomains,
  type AutomationUiActionDef,
  type AutomationUiBlock,
  type AutomationUiField,
  type AutomationUiSpec,
  type AutomationUiTone,
  type ChatUi,
  type DaemonSystemOutput,
  type ToolCall,
} from "@helm/protocol";
import { parseDate } from "../../lib/dates";
import { formatRemoteFieldValue, useFieldFormDraft, type DraftOwner } from "../../lib/drafts";
import { errorText, useHelm } from "../../lib/helm";
import { useTheme, type ThemeColors } from "../../lib/theme";
import { MarkdownText } from "./MarkdownText";
import {
  createViewDraftGate,
  createViewIssueGate,
  createViewLinkGate,
  MAX_VIEW_ISSUE_CHARS,
  type PendingIssueRequest,
  type PendingLinkRequest,
  type ViewDraftGate,
  type ViewIssueGate,
  type ViewLinkGate,
} from "./sandbox-gate";
import { badgeToneFor, humanizeValue } from "../apps/types";
import { Banner, Button, Chip, Feedback, ModalSheet, monoFont, useUi, type ButtonTone, type Tone } from "../ui";

export type MobileUiActionOutcome = DaemonSystemOutput<"chats.uiAction">;
export type MobileUiActionSummary = Extract<MobileUiActionOutcome, { status: "confirm_required" }>["summary"];

/** Minimal typed surface for `react-native-webview` (loaded dynamically when linked in native builds). */
export interface SandboxWebViewProps {
  source: { html: string; baseUrl?: string };
  originWhitelist: string[];
  javaScriptEnabled: boolean;
  domStorageEnabled: boolean;
  sharedCookiesEnabled?: boolean;
  thirdPartyCookiesEnabled?: boolean;
  incognito?: boolean;
  allowFileAccess?: boolean;
  allowFileAccessFromFileURLs?: boolean;
  allowUniversalAccessFromFileURLs?: boolean;
  setSupportMultipleWindows?: boolean;
  javaScriptCanOpenWindowsAutomatically?: boolean;
  injectedJavaScriptBeforeContentLoaded?: string;
  injectedJavaScriptForMainFrameOnly?: boolean;
  injectedJavaScriptBeforeContentLoadedForMainFrameOnly?: boolean;
  mixedContentMode?: "never";
  scrollEnabled?: boolean;
  style?: { height: number; width?: string | number; backgroundColor?: string };
  onShouldStartLoadWithRequest?: (request: { url: string }) => boolean;
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
  onError?: () => void;
  onRenderProcessGone?: () => void;
  onContentProcessDidTerminate?: () => void;
  ref?: unknown;
}

export interface MobileUiPartProps {
  ui: ChatUi;
  call?: ToolCall;
  /** Called for markdown fallback taps, or ONLY after the person explicitly taps "Open" in Helm's link bar. */
  onOpenLink?: (url: string) => void;
  /** Place text from an interactive view into the chat composer as a draft (never auto-sent). */
  onDraftMessage?: (text: string) => void;
  /** Invoked ONLY after the person reads/edits Helm's own "Tell the owner" line and taps Send. */
  onFlagIssue?: (input: { title: string; detail: string }) => void;
  onRunAction?: (input: {
    uiId: ChatUi["id"];
    action: string;
    arguments: Record<string, unknown>;
    confirmed: boolean;
  }) => Promise<MobileUiActionOutcome>;
  onKeepAsApp?: (ui: ChatUi) => Promise<DaemonSystemOutput<"apps.keep">>;
  onOpenApp?: (appId: string) => void;
  hideKeepAsApp?: boolean;
  /** Optional WebView component injection (e.g. `react-native-webview` or test stub). */
  WebViewComponent?: ComponentType<SandboxWebViewProps>;
  /** Override boot readiness timeout in ms (defaults to 5000). */
  bootTimeoutMs?: number;
}

export type UiPartProps = MobileUiPartProps;

/* ------------------------------ sandbox constants ------------------------------ */

export const MOBILE_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; form-action 'none'; base-uri 'none';";

/**
 * Injected into the WebView main frame AND every child frame (`srcdoc` / `about:blank`) before any
 * page script runs, removing WebRTC and WebTransport constructors since inline WebView HTML carries
 * no HTTP `Connection-Allowlist` header.
 */
export const MOBILE_SANDBOX_BEFORE_CONTENT_JS = `(function(){
  "use strict";
  var blocked = [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "mozRTCPeerConnection",
    "RTCDataChannel",
    "RTCSessionDescription",
    "RTCIceCandidate",
    "WebTransport"
  ];
  for (var i = 0; i < blocked.length; i++) {
    try {
      Object.defineProperty(window, blocked[i], { value: undefined, writable: false, configurable: false });
    } catch (e) {}
  }
})(); true;`;

const STRIP_META_REFRESH_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh\b)[^>]*>/gi;
const STRIP_BASE_RE = /<base\b[^>]*>/gi;
const STRIP_LINK_RE = /<link\b[^>]*rel\s*=\s*(?:"[^"]*(?:dns-prefetch|preconnect|prefetch|preload|prerender|stylesheet|modulepreload|manifest|icon)[^"]*"|'[^']*(?:dns-prefetch|preconnect|prefetch|preload|prerender|stylesheet|modulepreload|manifest|icon)[^']*'|(?:dns-prefetch|preconnect|prefetch|preload|prerender|stylesheet|modulepreload|manifest|icon)\b)[^>]*>/gi;
const STRIP_PING_ATTR_RE = /\s+ping\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

function scriptJson(value: unknown): string {
  return (JSON.stringify(value ?? null) ?? "null")
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function newNonce(): string {
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

function sanitizeHtml(raw: string): string {
  return raw
    .replace(STRIP_META_REFRESH_RE, "")
    .replace(STRIP_BASE_RE, "")
    .replace(STRIP_LINK_RE, "")
    .replace(STRIP_PING_ATTR_RE, "");
}

function mobileThemeCss(scheme: "dark" | "light", c: ThemeColors): string {
  const vars: Record<string, string> = {
    "--c-canvas": c.bg,
    "--c-surface": c.panel,
    "--c-hover": c.panelAlt,
    "--c-line": c.line,
    "--c-line-2": c.line,
    "--c-fg": c.text,
    "--c-fg-2": c.muted,
    "--c-fg-3": c.muted,
    "--c-primary": c.primary,
    "--c-primary-ink": c.primaryInk,
    "--c-info": c.accent,
    "--c-info-soft": c.accentSoft,
    "--c-ok": c.green,
    "--c-ok-soft": c.greenDark,
    "--c-warn": c.gold,
    "--c-warn-soft": c.goldDark,
    "--c-bad": c.red,
    "--c-bad-soft": c.redDark,
    "--color-background-primary": c.panel,
    "--color-background-secondary": c.bg,
    "--color-text-primary": c.text,
    "--color-text-secondary": c.muted,
    "--color-border-primary": c.line,
  };
  const decls = Object.entries(vars).map(([k, v]) => `${k}:${v};`).join("");
  return `:root{color-scheme:${scheme};${decls}}*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:8px;background:transparent;color:var(--c-fg);font-family:-apple-system,BlinkMacSystemFont,"Inter",system-ui,sans-serif;font-size:14px;line-height:1.5}`;
}

/** Build the hardened HTML document for Mobile WebView (same CSP, opaque origin, nonce bridge, auto-height, MCP Apps messages). */
export function buildMobileSandboxDocument(opts: {
  html: string;
  initialData?: unknown;
  nonce: string;
  scheme: "dark" | "light";
  colors: ThemeColors;
}): string {
  if (opts.html.length > CHAT_UI_MAX_PAYLOAD_BYTES) {
    throw new Error("View HTML exceeds the 2 MB size limit.");
  }
  const clean = sanitizeHtml(opts.html);
  const bridge = `(function(){
    "use strict";
    var NONCE = ${scriptJson(opts.nonce)};
    var seq = 0;
    function sendOut(msg) {
      var text = JSON.stringify(msg);
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(text);
      } else if (window.parent && window.parent !== window) {
        window.parent.postMessage(msg, "*");
      }
    }
    try {
      ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate", "WebTransport"].forEach(function (name) {
        if (name in window) {
          Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
        }
      });
    } catch (e) {}
    var api = {
      initialData: ${scriptJson(opts.initialData)},
      data: ${scriptJson(opts.initialData)},
      theme: ${scriptJson(opts.scheme)},
      callAction: function(action, payload) {
        sendOut({ __helmApp: true, nonce: NONCE, id: ++seq, type: "callAction", action: String(action), payload: payload || {} });
        return Promise.resolve({ queued: true });
      },
      openLink: function(url) { sendOut({ jsonrpc: "2.0", id: ++seq, method: "ui/open-link", params: { url: String(url) } }); return Promise.resolve(); },
      sendMessage: function(text) { sendOut({ jsonrpc: "2.0", id: ++seq, method: "ui/message", params: { role: "user", content: { type: "text", text: String(text) } } }); return Promise.resolve(); },
      flagIssue: function(draft) { sendOut({ __helmApp: true, nonce: NONCE, id: ++seq, type: "flagIssue", draft: draft || {} }); return Promise.resolve({ pending: true }); }
    };
    Object.defineProperty(window, "helmApp", { value: api, writable: false, configurable: false });
    window.addEventListener("error", function(ev) {
      sendOut({ __helmApp: true, nonce: NONCE, id: 0, type: "runtimeError", message: String((ev && ev.message) || "Script error").slice(0, 300) });
    });
    window.addEventListener("unhandledrejection", function(ev) {
      sendOut({ __helmApp: true, nonce: NONCE, id: 0, type: "runtimeError", message: String((ev && ev.reason) || "Unhandled rejection").slice(0, 300) });
    });
    document.addEventListener("click", function(ev) {
      var t = ev.target;
      while (t && t.nodeType === 1) {
        if (t.tagName === "A" && t.hasAttribute("href")) {
          var href = t.getAttribute("href") || "";
          if (!href.startsWith("#")) {
            ev.preventDefault();
            if (/^https?:\\/\\//i.test(href)) sendOut({ jsonrpc: "2.0", id: ++seq, method: "ui/open-link", params: { url: href } });
          }
          return;
        }
        t = t.parentElement;
      }
    }, true);
    function measure() {
      var b = document.body, r = document.documentElement;
      if (!b || !r) return;
      var h = Math.ceil(Math.max(b.scrollHeight || 0, b.offsetHeight || 0, r.scrollHeight || 0));
      if (h > 0) sendOut({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: h } });
    }
    window.addEventListener("load", function() {
      sendOut({ __helmApp: true, nonce: NONCE, id: 0, type: "booted" });
      measure();
      if (typeof ResizeObserver === "function") {
        try { var ro = new ResizeObserver(measure); ro.observe(document.body); } catch (e) {}
      }
    });
  })();`;
  return `<!doctype html>
<html data-theme="${opts.scheme}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${MOBILE_SANDBOX_CSP}">
<meta http-equiv="x-dns-prefetch-control" content="off">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<style id="helm-sandbox-theme">${mobileThemeCss(opts.scheme, opts.colors)}</style>
<script>${bridge}</script>
</head><body>${clean}</body></html>`;
}

/** Check whether a WebView navigation request should be permitted (ONLY `about:blank`). */
export function isAllowedMobileSandboxUrl(url: string): boolean {
  return url === "about:blank";
}

function resolveNativeWebView(override?: ComponentType<SandboxWebViewProps>): ComponentType<SandboxWebViewProps> | undefined {
  if (override) return override;
  if (Platform.OS === "web") return undefined;
  try {
    // Real native dependency (`react-native-webview`) resolved in iOS/Android builds.
    // Under Node/Bun without native Metro platform resolution, its default export is an unsupported-platform stub.
    const mod = require("react-native-webview") as { WebView?: ComponentType<SandboxWebViewProps>; default?: ComponentType<SandboxWebViewProps> };
    const candidate = mod.WebView ?? mod.default;
    if (!candidate || String(candidate).includes("does not support this platform")) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

/* ------------------------------ error boundary ------------------------------ */

class MobileUiBoundary extends Component<{ onError: (msg: string) => void; children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError() { return { broken: true }; }
  override componentDidCatch(error: unknown) {
    this.props.onError(error instanceof Error ? error.message : String(error));
  }
  override render() { return this.state.broken ? null : this.props.children; }
}

/* ------------------------------ block helpers ------------------------------ */

type Payload = Record<string, unknown>;

function uiTone(tone?: AutomationUiTone): Tone {
  switch (tone) {
    case "accent": return "accent";
    case "ok": return "green";
    case "warn": return "gold";
    case "danger": return "red";
    default: return "neutral";
  }
}

function buttonTone(tone?: AutomationUiTone): ButtonTone {
  if (tone === "danger") return "danger";
  if (tone === "accent" || tone === "ok") return "primary";
  return "normal";
}

function formatCell(value: unknown, kind?: string): string {
  if (value === undefined || value === null || value === "") return "—";
  if (kind === "date") {
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
      const [y, m, d] = value.trim().split("-").map(Number);
      const local = new Date(y!, m! - 1, d!);
      if (!Number.isNaN(local.getTime())) return local.toLocaleDateString([], { dateStyle: "medium" });
    }
    const date = typeof value === "string" || typeof value === "number" ? parseDate(value) : undefined;
    if (date && !Number.isNaN(date.getTime())) return date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  }
  if (kind === "number") {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(n)) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value).slice(0, 240);
  if (kind === "badge") return humanizeValue(String(value));
  return String(value);
}

interface NativeBlockCtx {
  busy: boolean;
  params?: Payload;
  draftKeyPrefix?: string;
  draftOwner?: DraftOwner;
  onAction: (action: string, payload?: Payload) => void;
  onParamsChange?: (params: Payload) => void;
}

function NativeActionRow({ actions, ctx, payload }: { actions?: AutomationUiActionDef[]; ctx: NativeBlockCtx; payload?: (d: AutomationUiActionDef) => Payload | undefined }) {
  const s = useUi();
  if (!actions?.length) return null;
  return (
    <View style={s.actions}>
      {actions.map((def) => (
        <Button key={def.id} size="sm" tone={buttonTone(def.tone)} label={def.label} disabled={ctx.busy}
          onPress={() => ctx.onAction(def.action, payload?.(def) ?? def.payload)} />
      ))}
    </View>
  );
}

function NativeTableBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "table" }>; ctx: NativeBlockCtx }) {
  const s = useUi();
  const { colors: c } = useTheme();
  const [page, setPage] = useState(0);
  const pageSize = 15;
  const total = block.rows.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pages - 1);
  const slice = block.rows.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const [first, ...rest] = block.columns;

  return (
    <View style={{ gap: 8 }}>
      {block.title ? (
        <View style={s.spread}>
          <Text style={[s.label, { fontSize: 14, flex: 1 }]}>{block.title}</Text>
          {total > 0 ? <Text style={s.muted}>{total} {total === 1 ? "row" : "rows"}</Text> : null}
        </View>
      ) : null}
      {slice.length === 0 ? (
        <View style={[s.panel, { padding: 12 }]}><Text style={s.muted}>{block.emptyMessage ?? "No rows."}</Text></View>
      ) : slice.map((row, idx) => {
        const key = `${String(row[block.rowIdKey] ?? "")}-${safePage}-${idx}`;
        const inner = (pressed: boolean) => (
          <View style={[s.panel, { padding: 12, gap: 6, backgroundColor: pressed ? c.panelAlt : c.panel }]}>
            {first ? (
              <View style={s.spread}>
                <Text style={[s.label, { flex: 1, fontSize: 14 }]} numberOfLines={2}>{formatCell(row[first.key], first.kind)}</Text>
                {block.detailAction ? <Text style={{ color: c.muted, fontSize: 16 }}>›</Text> : null}
              </View>
            ) : null}
            {rest.map((col) => {
              const text = formatCell(row[col.key], col.kind);
              const isNeg = col.kind === "number" && Number(row[col.key]) < 0;
              return (
                <View key={col.key} style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                  <Text style={{ color: c.muted, fontSize: 12, width: "34%", maxWidth: 112, flexShrink: 0 }} numberOfLines={2}>{col.label}</Text>
                  {col.kind === "badge" && text !== "—"
                    ? <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}><Chip label={text} tone={badgeToneFor(row[col.key])} selected /></View>
                    : <Text selectable style={{ flex: 1, minWidth: 0, color: isNeg ? c.gold : c.text, fontSize: 13, fontFamily: col.kind === "mono" ? monoFont : undefined }}>{text}</Text>}
                </View>
              );
            })}
            <NativeActionRow actions={block.rowActions} ctx={ctx} payload={(def) => ({ ...def.payload, rowId: row[block.rowIdKey], row })} />
          </View>
        );
        return block.detailAction ? (
          <Pressable key={key} accessibilityRole="button" disabled={ctx.busy} onPress={() => ctx.onAction(block.detailAction!, row)}>
            {({ pressed }) => inner(pressed)}
          </Pressable>
        ) : <View key={key}>{inner(false)}</View>;
      })}
      {pages > 1 ? (
        <View style={[s.row, { justifyContent: "space-between" }]}>
          <Button size="sm" label="‹ Prev" disabled={safePage <= 0} onPress={() => setPage((p) => Math.max(0, p - 1))} />
          <Text style={s.muted}>Page {safePage + 1} of {pages}</Text>
          <Button size="sm" label="Next ›" disabled={safePage >= pages - 1} onPress={() => setPage((p) => Math.min(pages - 1, p + 1))} />
        </View>
      ) : null}
    </View>
  );
}

function NativeChartBlock({ block }: { block: Extract<AutomationUiBlock, { type: "chart" }> }) {
  const s = useUi();
  const { colors: c } = useTheme();
  const points = block.data.flatMap((row) => {
    const raw = row[block.yKey];
    if (raw === null || raw === undefined || raw === "") return [];
    const value = Number(raw);
    return Number.isFinite(value) ? [{ label: formatCell(row[block.xKey]), value }] : [];
  });
  if (!points.length) {
    return <View style={[s.panel, { padding: 12 }]}><Text style={s.muted}>{block.title ?? "No chart data."}</Text></View>;
  }
  const suffix = block.valueSuffix ?? "";
  const maxAbs = Math.max(1, ...points.map((p) => Math.abs(p.value)));
  const colorFor = (v: number) => (v < 0 ? c.gold : c.accent); // colorblind-safe blue vs amber

  return (
    <View style={[s.panel, { padding: 12, gap: 8 }]}>
      <View style={s.spread}>
        {block.title ? <Text style={[s.label, { flex: 1 }]}>{block.title}</Text> : null}
        <Text style={s.muted}>{points.length} {points.length === 1 ? "point" : "points"}</Text>
      </View>
      {points.slice(0, 30).map((point, i) => (
        <View key={`${point.label}-${i}`} style={{ gap: 3 }}>
          <View style={s.spread}>
            <Text style={[s.muted, { flex: 1, fontSize: 12 }]} numberOfLines={1}>{point.label}</Text>
            <Text style={{ color: point.value < 0 ? c.gold : c.text, fontSize: 12, fontWeight: "600" }}>
              {point.value.toLocaleString(undefined, { maximumFractionDigits: 1 })}{suffix}
            </Text>
          </View>
          <View style={{ height: 7, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
            <View style={{ width: `${Math.max(2, (Math.abs(point.value) / maxAbs) * 100)}%`, height: "100%", backgroundColor: colorFor(point.value), borderRadius: 4 }} />
          </View>
        </View>
      ))}
    </View>
  );
}

function NativeFormBlock({ block, ctx, blockIndex }: { block: Extract<AutomationUiBlock, { type: "form" }>; ctx: NativeBlockCtx; blockIndex: number }) {
  const s = useUi();
  const { colors: c } = useTheme();
  const savedDefaults = useMemo<Payload>(
    () => Object.fromEntries(block.fields.map((f) => [f.name, f.defaultValue ?? (f.type === "boolean" ? false : "")])),
    [block.fields],
  );
  const draftKey = ctx.draftKeyPrefix ? `${ctx.draftKeyPrefix}.form.${blockIndex}.${block.action}` : undefined;
  const { values, remoteChanges, setField, useRemoteValue, clearSubmitted } = useFieldFormDraft(
    draftKey,
    savedDefaults,
    { ...(ctx.draftOwner ? { owner: ctx.draftOwner } : {}) },
  );
  const [error, setError] = useState<string>();
  const submit = () => {
    for (const f of block.fields) {
      const v = values[f.name];
      if (f.required && f.type !== "boolean" && (v === undefined || v === null || String(v).trim() === "")) {
        setError(`${f.label} is required`);
        return;
      }
    }
    setError(undefined);
    const submitted = { ...values };
    ctx.onAction(block.action, values);
    clearSubmitted(submitted);
  };
  return (
    <View style={[s.panel, { padding: 12, gap: 10 }]}>
      {block.title ? <Text style={[s.label, { fontSize: 14 }]}>{block.title}</Text> : null}
      {block.description ? <Text style={s.muted}>{block.description}</Text> : null}
      {block.fields.map((field: AutomationUiField) => {
        const hasRemoteChange = Object.prototype.hasOwnProperty.call(remoteChanges, field.name);
        const remoteValue = hasRemoteChange ? remoteChanges[field.name] : undefined;
        return (
          <View key={field.name} style={{ gap: 4 }}>
            {field.type === "boolean" ? (
              <View style={s.spread}>
                <Text style={s.label}>{field.label}</Text>
                <Switch value={Boolean(values[field.name])} onValueChange={(v) => setField(field.name, v)} />
              </View>
            ) : field.type === "select" ? (
              <>
                <Text style={s.label}>{field.label}{field.required ? " *" : ""}</Text>
                <View style={s.actions}>
                  {(field.options ?? []).map((opt) => (
                    <Chip key={opt.value} label={opt.label} selected={values[field.name] === opt.value}
                      onPress={() => setField(field.name, values[field.name] === opt.value ? "" : opt.value)} />
                  ))}
                </View>
              </>
            ) : (
              <>
                <Text style={s.label}>{field.label}{field.required ? " *" : ""}</Text>
                <TextInput
                  value={String(values[field.name] ?? "")}
                  onChangeText={(text) => setField(field.name, text)}
                  placeholder={field.placeholder}
                  placeholderTextColor={c.muted}
                  keyboardType={field.type === "number" ? "decimal-pad" : "default"}
                  multiline={field.type === "textarea"}
                  accessibilityLabel={field.label}
                  style={[s.input, field.type === "textarea" && { minHeight: 72, textAlignVertical: "top" }]}
                />
              </>
            )}
            {hasRemoteChange ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <Text style={[s.muted, { fontSize: 12, flexShrink: 1 }]} numberOfLines={1}>
                  Updated elsewhere: {formatRemoteFieldValue(remoteValue)}
                </Text>
                <Pressable accessibilityRole="button" hitSlop={6} onPress={() => useRemoteValue(field.name)}>
                  <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Use it</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      })}
      <Feedback text={error} error />
      <Button tone="primary" label={block.submitLabel ?? "Submit"} disabled={ctx.busy} onPress={submit} />
    </View>
  );
}

function NativeFiltersBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "filters" }>; ctx: NativeBlockCtx }) {
  const s = useUi();
  const { colors: c } = useTheme();
  const defaults = useMemo(() => {
    const out: Payload = {};
    for (const f of block.fields) {
      if (f.defaultValue !== undefined) out[f.name] = f.defaultValue;
      else if (f.type === "boolean") out[f.name] = false;
      else out[f.name] = "";
    }
    return out;
  }, [block.fields]);
  const [values, setValues] = useState<Payload>(() => ({
    ...defaults,
    ...(block.values ?? {}),
    ...(ctx.params ?? {}),
  }));

  if (!block.fields.length || !ctx.onParamsChange) return null;

  const apply = (next: Payload) => {
    const out: Payload = { ...(ctx.params ?? {}) };
    for (const f of block.fields) {
      const v = next[f.name];
      if (v === undefined || v === null || v === "") delete out[f.name];
      else if (f.type === "number") {
        const n = Number(v);
        if (Number.isFinite(n)) out[f.name] = n;
        else delete out[f.name];
      } else {
        out[f.name] = v;
      }
    }
    ctx.onParamsChange?.(out);
  };

  return (
    <View style={[s.panel, { padding: 12, gap: 10 }]}>
      {block.fields.map((field) => {
        const cur = values[field.name];
        if (field.type === "boolean") {
          return (
            <View key={field.name} style={[s.row, { justifyContent: "space-between" }]}>
              <Text style={s.label}>{field.label}</Text>
              <Switch value={Boolean(cur)} onValueChange={(v) => setValues((prev) => ({ ...prev, [field.name]: v }))} />
            </View>
          );
        }
        if (field.type === "select" && field.options?.length) {
          return (
            <View key={field.name} style={{ gap: 6 }}>
              <Text style={s.label}>{field.label}</Text>
              <View style={s.actions}>
                {!field.required ? (
                  <Chip
                    label={field.placeholder ?? "Any"}
                    selected={!cur}
                    onPress={() => setValues((prev) => ({ ...prev, [field.name]: "" }))}
                  />
                ) : null}
                {field.options.map((opt) => (
                  <Chip
                    key={opt.value}
                    label={opt.label}
                    selected={String(cur ?? "") === opt.value}
                    onPress={() => setValues((prev) => ({ ...prev, [field.name]: opt.value }))}
                  />
                ))}
              </View>
            </View>
          );
        }
        return (
          <View key={field.name} style={{ gap: 4 }}>
            <Text style={s.label}>{field.label}</Text>
            <TextInput
              value={cur === undefined || cur === null ? "" : String(cur)}
              onChangeText={(text) => setValues((prev) => ({ ...prev, [field.name]: text }))}
              placeholder={field.placeholder}
              placeholderTextColor={c.muted}
              keyboardType={field.type === "number" ? "decimal-pad" : "default"}
              accessibilityLabel={field.label}
              style={s.input}
            />
          </View>
        );
      })}
      <View style={s.actions}>
        <Button
          size="sm"
          label="Reset"
          disabled={ctx.busy}
          onPress={() => {
            setValues(defaults);
            apply(defaults);
          }}
        />
        <Button
          size="sm"
          tone="primary"
          label="Apply"
          disabled={ctx.busy}
          onPress={() => apply(values)}
        />
      </View>
    </View>
  );
}

function NativeBlock({ block, ctx, blockIndex }: { block: AutomationUiBlock; ctx: NativeBlockCtx; blockIndex: number }) {
  const s = useUi();
  const { colors: c } = useTheme();
  switch (block.type) {
    case "header":
      return (
        <View style={{ gap: 6 }}>
          <Text style={s.subheading}>{block.title}</Text>
          {block.subtitle ? <Text style={s.muted}>{block.subtitle}</Text> : null}
          {block.badges?.length ? <View style={s.actions}>{block.badges.map((b, i) => <Chip key={i} label={b.label} tone={uiTone(b.tone)} selected />)}</View> : null}
          <NativeActionRow actions={block.actions} ctx={ctx} />
        </View>
      );
    case "metrics":
      return (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {block.items.map((item, i) => {
            const tone = uiTone(item.tone);
            const isNeg = typeof item.value === "number" && item.value < 0;
            const ink = tone === "green" ? c.green : tone === "gold" ? c.gold : tone === "red" ? c.red : tone === "accent" ? c.accent : isNeg ? c.gold : c.text;
            return (
              <View key={`${item.label}-${i}`} style={[s.panel, { padding: 11, gap: 2, flexGrow: 1, flexBasis: "45%", minWidth: 120 }]}>
                <Text style={s.muted} numberOfLines={1}>{item.label}</Text>
                <Text style={{ fontSize: 21, fontWeight: "700", color: ink }} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}>
                  {typeof item.value === "number" ? item.value.toLocaleString() : item.value}
                </Text>
                {item.delta ? <Text style={[s.muted, { fontSize: 12 }]} numberOfLines={1}>{item.delta}</Text> : null}
              </View>
            );
          })}
        </View>
      );
    case "table": return <NativeTableBlock block={block} ctx={ctx} />;
    case "chart": return <NativeChartBlock block={block} />;
    case "form": return <NativeFormBlock block={block} ctx={ctx} blockIndex={blockIndex} />;
    case "detail":
      return (
        <View style={[s.panel, { padding: 12, gap: 8 }]}>
          <Text style={[s.label, { fontSize: 14 }]}>{block.title}</Text>
          {block.subtitle ? <Text style={s.muted}>{block.subtitle}</Text> : null}
          {block.fields.map((f, i) => (
            <View key={`${f.label}-${i}`} style={{ flexDirection: "row", gap: 10 }}>
              <Text style={{ color: c.muted, fontSize: 12, width: 96 }}>{f.label}</Text>
              <Text selectable style={{ flex: 1, color: c.text, fontSize: 13, fontFamily: f.mono ? monoFont : undefined }}>{formatCell(f.value)}</Text>
            </View>
          ))}
          <NativeActionRow actions={block.actions} ctx={ctx} />
        </View>
      );
    case "markdown": return <MarkdownText text={block.content} />;
    case "alert": return <Banner tone={uiTone(block.tone) === "neutral" ? "accent" : uiTone(block.tone)} title={block.title ?? "Note"} body={block.message} />;
    case "filters": return <NativeFiltersBlock block={block} ctx={ctx} />;
    default: return null;
  }
}

/** Shared native structured-blocks renderer used by both chat views and migrated `blocks` app parts. */
export function NativeBlocksView({
  spec,
  params,
  busy = false,
  onAction,
  onParamsChange,
  draftKeyPrefix,
  draftOwner,
}: {
  spec: AutomationUiSpec;
  params?: Payload;
  busy?: boolean;
  onAction: (action: string, payload?: Payload) => void;
  onParamsChange?: (params: Payload) => void;
  draftKeyPrefix?: string;
  draftOwner?: DraftOwner;
}) {
  const ctx: NativeBlockCtx = {
    busy,
    ...(params ? { params } : {}),
    ...(draftKeyPrefix ? { draftKeyPrefix } : {}),
    ...(draftOwner ? { draftOwner } : {}),
    onAction,
    ...(onParamsChange ? { onParamsChange } : {}),
  };
  return (
    <View style={{ gap: 10 }}>
      {spec.blocks.map((block, index) => (
        <NativeBlock key={`${block.type}-${index}`} block={block} ctx={ctx} blockIndex={index} />
      ))}
    </View>
  );
}

/* ------------------------------ Mobile UiPart ------------------------------ */

interface MobilePendingConfirm {
  action: string;
  arguments: Payload;
  summary: MobileUiActionSummary;
}

export function UiPart({
  ui,
  onOpenLink,
  onDraftMessage,
  onFlagIssue,
  onRunAction,
  onKeepAsApp,
  onOpenApp,
  hideKeepAsApp,
  WebViewComponent,
  bootTimeoutMs = 5_000,
}: MobileUiPartProps) {
  const router = useRouter();
  const s = useUi();
  const { scheme, colors: c } = useTheme();
  const { pod } = useHelm();

  const [brokenReason, setBrokenReason] = useState<string>();
  const [showText, setShowText] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [busy, setBusy] = useState(false);
  const [keptAppId, setKeptAppId] = useState<string>();
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();
  const [pendingConfirm, setPendingConfirm] = useState<MobilePendingConfirm>();
  const [pendingLink, setPendingLink] = useState<PendingLinkRequest | null>(null);
  const [pendingIssue, setPendingIssue] = useState<PendingIssueRequest | null>(null);
  const [issueText, setIssueText] = useState("");
  const [webHeight, setWebHeight] = useState(() =>
    Math.max(CHAT_UI_MIN_HEIGHT, Math.min(CHAT_UI_MAX_HEIGHT, ui.payload.height ?? 240)),
  );
  const nonce = useMemo(() => newNonce(), [ui.id, ui.payload.html]);
  const bootedRef = useRef(false);
  const linkGateRef = useRef<ViewLinkGate>(createViewLinkGate());
  const draftGateRef = useRef<ViewDraftGate>(createViewDraftGate());
  const issueGateRef = useRef<ViewIssueGate>(createViewIssueGate());

  useEffect(() => {
    setPendingLink(null);
    setPendingIssue(null);
    setIssueText("");
    linkGateRef.current = createViewLinkGate();
    draftGateRef.current = createViewDraftGate();
    issueGateRef.current = createViewIssueGate();
  }, [nonce]);

  const confirmPendingLink = useCallback(() => {
    const href = linkGateRef.current.confirm();
    setPendingLink(null);
    if (!href) return;
    if (onOpenLink) onOpenLink(href);
    else void Linking.openURL(href).catch(() => undefined);
  }, [onOpenLink]);

  const cancelPendingLink = useCallback(() => {
    linkGateRef.current.cancel();
    setPendingLink(null);
  }, []);

  const confirmPendingIssue = useCallback(() => {
    const confirmed = issueGateRef.current.confirm(issueText);
    if (!confirmed) return;
    setPendingIssue(null);
    setIssueText("");
    onFlagIssue?.({ title: confirmed.title, detail: confirmed.text });
  }, [issueText, onFlagIssue]);

  const cancelPendingIssue = useCallback(() => {
    issueGateRef.current.cancel();
    setPendingIssue(null);
    setIssueText("");
  }, []);

  const blockedDomains = useMemo(
    () => (ui.kind === "mcp_app" ? mcpAppBlockedDomains(ui.payload.csp) : []),
    [ui.kind, ui.payload.csp],
  );

  const callUiAction = useCallback(
    async (action: string, args: Payload, confirmed: boolean): Promise<MobileUiActionOutcome> => {
      const input = { uiId: ui.id, action, arguments: args, confirmed };
      if (onRunAction) return onRunAction(input);
      return pod.callSystem("chats.uiAction", input);
    },
    [onRunAction, pod, ui.id],
  );

  const triggerAction = useCallback(async (action: string, rawArgs: Payload = {}) => {
    const args: Payload = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      if (k === "confirmed" || k === "__helmConfirmed") continue;
      args[k] = v;
    }
    setBusy(true);
    setStatus(undefined);
    try {
      const res = await callUiAction(action, args, false);
      if (res.status === "ok") {
        setStatus({ text: `Done: “${action}”.` });
      } else {
        setPendingConfirm({ action, arguments: args, summary: res.summary });
      }
    } catch (err) {
      setStatus({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  }, [callUiAction]);

  const confirmAction = useCallback(async () => {
    if (!pendingConfirm) return;
    const current = pendingConfirm;
    setBusy(true);
    try {
      const res = await callUiAction(current.action, current.arguments, true);
      setPendingConfirm(undefined);
      setStatus(res.status === "ok" ? { text: `Done: “${current.action}”.` } : { text: "Confirmation required.", error: true });
    } catch (err) {
      setPendingConfirm(undefined);
      setStatus({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  }, [callUiAction, pendingConfirm]);

  const keepAsApp = useCallback(async () => {
    setBusy(true);
    setStatus(undefined);
    try {
      const res = onKeepAsApp
        ? await onKeepAsApp(ui)
        : await pod.callSystem("apps.keep", { chatUiId: ui.id, name: ui.title });
      const savedName = res.summary?.name ?? res.doc?.name ?? ui.title;
      const savedId = res.summary?.id ?? res.doc?.id;
      if (savedId) setKeptAppId(savedId);
      setStatus({ text: `Kept as “${savedName}”.` });
    } catch (err) {
      setStatus({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  }, [onKeepAsApp, pod, ui]);

  const requestLink = useCallback((rawUrl: string) => {
    const outcome = linkGateRef.current.request(rawUrl);
    if (outcome.kind === "prompt") setPendingLink(outcome.link);
  }, []);

  const requestDraft = useCallback((rawText: string) => {
    if (!onDraftMessage) return;
    const outcome = draftGateRef.current.request(rawText);
    if (outcome.kind === "draft") onDraftMessage(outcome.text);
  }, [onDraftMessage]);

  const requestIssue = useCallback((rawDraft: unknown) => {
    if (!onFlagIssue) return;
    const outcome = issueGateRef.current.request(rawDraft);
    if (outcome.kind === "prompt") {
      setPendingIssue(outcome.issue);
      setIssueText(outcome.issue.text);
    }
  }, [onFlagIssue]);

  const handleSandboxMessage = useCallback((raw: string) => {
    let data: unknown;
    try { data = JSON.parse(raw); } catch { return; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const msg = data as Record<string, unknown>;
    if (msg.__helmApp === true) {
      if (msg.nonce !== nonce) return;
      if (msg.type === "booted") { bootedRef.current = true; return; }
      if (msg.type === "runtimeError") { setBrokenReason(String(msg.message ?? "Script error")); return; }
      if (msg.type === "callAction" && typeof msg.action === "string") {
        const payload = msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload) ? msg.payload as Payload : {};
        void triggerAction(msg.action, payload);
      } else if (msg.type === "openLink" && typeof msg.url === "string") {
        requestLink(msg.url);
      } else if (msg.type === "sendMessage" && typeof msg.text === "string") {
        requestDraft(msg.text);
      } else if (msg.type === "flagIssue") {
        requestIssue(msg.draft);
      }
      return;
    }
    if (msg.jsonrpc === "2.0" && typeof msg.method === "string") {
      const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params as Record<string, unknown> : {};
      if (msg.method === "ui/notifications/size-changed" && typeof params.height === "number" && Number.isFinite(params.height)) {
        setWebHeight(Math.max(CHAT_UI_MIN_HEIGHT, Math.min(CHAT_UI_MAX_HEIGHT, Math.round(params.height))));
      } else if (msg.method === "tools/call" && typeof params.name === "string") {
        const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments as Payload : {};
        void triggerAction(params.name, args);
      } else if (msg.method === "ui/open-link" && typeof params.url === "string") {
        requestLink(params.url);
      } else if (msg.method === "ui/message" && params.role === "user") {
        const content = params.content as { type?: string; text?: string } | undefined;
        if (content?.type === "text" && typeof content.text === "string") {
          requestDraft(content.text);
        }
      }
    }
  }, [nonce, requestDraft, requestIssue, requestLink, triggerAction]);

  const sandboxDoc = useMemo(() => {
    if ((ui.kind !== "html" && ui.kind !== "mcp_app") || !ui.payload.html?.trim()) return undefined;
    try {
      return buildMobileSandboxDocument({
        html: ui.payload.html,
        initialData: ui.payload.data,
        nonce,
        scheme,
        colors: c,
      });
    } catch (err) {
      return { error: errorText(err) } as const;
    }
  }, [ui.kind, ui.payload.html, ui.payload.data, nonce, scheme, c]);

  const NativeWebView = resolveNativeWebView(WebViewComponent);

  // Boot watchdog for native WebView (5 s default from mount)
  useEffect(() => {
    if (!NativeWebView || typeof sandboxDoc !== "string" || showText || brokenReason || bootTimeoutMs <= 0) return;
    bootedRef.current = false;
    const timer = setTimeout(() => {
      if (!bootedRef.current) setBrokenReason("The view stopped responding while loading.");
    }, bootTimeoutMs);
    return () => clearTimeout(timer);
  }, [NativeWebView, sandboxDoc, showText, brokenReason, bootTimeoutMs, retrySeq]);

  const showAgain = useCallback(() => {
    setBrokenReason(undefined);
    setShowText(false);
    setRetrySeq((n) => n + 1);
  }, []);

  const renderFallback = (reason?: string) => (
    <View style={{ gap: 8 }}>
      {reason !== undefined ? (
        <Banner
          tone="gold"
          title="Something in this view broke"
          body={reason || undefined}
          action={<Button size="sm" label="Show again" onPress={showAgain} />}
        />
      ) : null}
      <MarkdownText text={ui.fallback} onOpenLink={onOpenLink} />
    </View>
  );

  const renderBody = () => {
    if (showText || brokenReason !== undefined) {
      return renderFallback(showText ? undefined : brokenReason);
    }

    if (ui.kind === "blocks") {
      if (!ui.payload.blocks?.length) return renderFallback("This view has no blocks.");
      const ctx: NativeBlockCtx = {
        busy,
        draftKeyPrefix: `chat.ui.${ui.id}`,
        ...(ui.payload.app ? {
          draftOwner: {
            appId: ui.payload.app.appId,
            ...(ui.payload.app.appId.startsWith("app_h") ? { company: "company" } : {}),
          },
        } : {}),
        onAction: (action, payload) => { void triggerAction(action, payload); },
      };
      return (
        <View style={{ gap: 10 }}>
          {ui.payload.blocks.map((block, i) => <NativeBlock key={`${block.type}-${i}`} block={block} ctx={ctx} blockIndex={i} />)}
        </View>
      );
    }

    if (ui.kind === "html" || ui.kind === "mcp_app") {
      if (!sandboxDoc) return renderFallback("This view has no HTML content.");
      if (typeof sandboxDoc !== "string") return renderFallback(sandboxDoc.error);

      if (NativeWebView) {
        return (
          <View
            style={{ gap: 8 }}
            onTouchStart={() => {
              linkGateRef.current.noteUserClick();
              draftGateRef.current.noteUserClick();
              issueGateRef.current.noteUserClick();
            }}
          >
            <NativeWebView
              key={retrySeq}
              source={{ html: sandboxDoc, baseUrl: "about:blank" }}
              originWhitelist={["about:blank"]}
              javaScriptEnabled
              domStorageEnabled={false}
              sharedCookiesEnabled={false}
              thirdPartyCookiesEnabled={false}
              incognito
              allowFileAccess={false}
              allowFileAccessFromFileURLs={false}
              allowUniversalAccessFromFileURLs={false}
              setSupportMultipleWindows={false}
              javaScriptCanOpenWindowsAutomatically={false}
              injectedJavaScriptBeforeContentLoaded={MOBILE_SANDBOX_BEFORE_CONTENT_JS}
              injectedJavaScriptForMainFrameOnly={false}
              injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
              mixedContentMode="never"
              style={{ height: webHeight, width: "100%", backgroundColor: "transparent" }}
              onShouldStartLoadWithRequest={(req) => isAllowedMobileSandboxUrl(req.url)}
              onMessage={(ev) => handleSandboxMessage(ev.nativeEvent.data)}
              onError={() => setBrokenReason("The view could not be loaded.")}
              onRenderProcessGone={() => setBrokenReason("The view stopped responding.")}
              onContentProcessDidTerminate={() => setBrokenReason("The view stopped responding.")}
            />
            {pendingLink ? (
              <View
                accessibilityRole="summary"
                accessibilityLabel="Open this address?"
                style={{
                  borderTopWidth: 1,
                  borderTopColor: c.line,
                  backgroundColor: c.panelAlt,
                  borderRadius: 10,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: 6 }}>
                  <Text style={{ color: c.text, fontSize: 12, fontWeight: "700" }}>Open this address?</Text>
                  <Text selectable style={{ color: c.muted, fontSize: 12, fontWeight: "600" }}>{pendingLink.host}</Text>
                </View>
                <Text selectable style={{ color: c.muted, fontSize: 11, fontFamily: monoFont, lineHeight: 16 }}>
                  {pendingLink.href}
                </Text>
                <View style={[s.actions, { justifyContent: "flex-end" }]}>
                  <Button label="Cancel" onPress={cancelPendingLink} />
                  <Button tone="primary" label="Open" onPress={confirmPendingLink} />
                </View>
              </View>
            ) : null}
            {pendingIssue ? (
              <View
                accessibilityRole="summary"
                accessibilityLabel="Tell the owner"
                style={{
                  borderTopWidth: 1,
                  borderTopColor: c.line,
                  backgroundColor: c.panelAlt,
                  borderRadius: 10,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  gap: 8,
                }}
              >
                <Text style={{ color: c.text, fontSize: 12, fontWeight: "700" }}>Tell the owner</Text>
                <TextInput
                  value={issueText}
                  onChangeText={(next) => setIssueText(next.slice(0, MAX_VIEW_ISSUE_CHARS))}
                  maxLength={MAX_VIEW_ISSUE_CHARS}
                  accessibilityLabel="Note for the owner"
                  placeholder="Write a short note…"
                  placeholderTextColor={c.muted}
                  style={[s.input, { minHeight: 40, fontSize: 13 }]}
                />
                <View style={[s.actions, { justifyContent: "flex-end" }]}>
                  <Button label="Cancel" onPress={cancelPendingIssue} />
                  <Button tone="primary" label="Send" disabled={!issueText.trim()} onPress={confirmPendingIssue} />
                </View>
              </View>
            ) : null}
          </View>
        );
      }

      // Fallback when WebView is unavailable (e.g. Expo Go without linked WebView or web preview without iframe bridge)
      return renderFallback();
    }

    // `kind: "app"` or any future kind: clean snapshot note + Markdown fallback
    return (
      <View style={{ gap: 8 }}>
        {ui.kind === "app" && ui.payload.snapshotAt ? (
          <Text style={s.muted}>Saved snapshot from {new Date(ui.payload.snapshotAt).toLocaleDateString([], { day: "numeric", month: "long" })}</Text>
        ) : null}
        <MarkdownText text={ui.fallback} />
      </View>
    );
  };

  return (
    <View style={[s.panel, { padding: 12, gap: 10 }]}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 140, gap: 2 }}>
          <Text style={[s.label, { fontSize: 15 }]} numberOfLines={2}>{ui.title}</Text>
          {ui.kind === "mcp_app" && ui.payload.mcpServer ? (
            <Text style={[s.muted, { fontSize: 11 }]}>From {ui.payload.mcpServer}</Text>
          ) : null}
        </View>
        <View style={[s.actions, { flexShrink: 0 }]}>
          <Button size="sm" tone="normal" label={showText ? "View" : "Text"} onPress={() => setShowText((v) => !v)} />
          {!hideKeepAsApp ? (
            keptAppId ? (
              <Button
                size="sm"
                tone="accent"
                label="Open app"
                onPress={() => {
                  if (onOpenApp) onOpenApp(keptAppId);
                  else router.push(`/app/${keptAppId}` as Href);
                }}
              />
            ) : (
              <Button size="sm" tone="normal" label={busy ? "Keeping…" : "Keep as app"} disabled={busy} onPress={() => void keepAsApp()} />
            )
          ) : null}
        </View>
      </View>

      {blockedDomains.length > 0 ? (
        <Text style={[s.muted, { fontSize: 12 }]}>
          External network addresses requested by {ui.payload.mcpServer ?? "this view"} are blocked in this version ({blockedDomains.join(", ")}).
        </Text>
      ) : null}

      <Feedback text={status?.text} error={status?.error} />

      <MobileUiBoundary onError={(msg) => setBrokenReason(msg)}>
        {renderBody()}
      </MobileUiBoundary>

      <ModalSheet
        visible={Boolean(pendingConfirm)}
        onClose={() => setPendingConfirm(undefined)}
        title="Confirm action"
        footer={pendingConfirm ? (
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Cancel" disabled={busy} onPress={() => setPendingConfirm(undefined)} />
            <Button tone="primary" label={busy ? "Working…" : "Confirm"} disabled={busy} onPress={() => void confirmAction()} />
          </View>
        ) : undefined}
      >
        {pendingConfirm ? (
          <ScrollView style={{ maxHeight: 320 }} contentContainerStyle={{ gap: 10 }}>
            <Text style={s.body}>
              Run <Text style={{ fontWeight: "700" }}>{humanizeValue(pendingConfirm.summary.action)}</Text>
              {pendingConfirm.summary.server !== "helm" ? ` via ${humanizeValue(pendingConfirm.summary.server)}` : ""}?
            </Text>
            <Text style={s.muted}>Helm asks before taking any action that can make changes.</Text>
            <View style={[s.panel, { padding: 10, gap: 4 }]}>
              <Text style={s.muted}>Values to send</Text>
              {Object.keys(pendingConfirm.summary.arguments).length ? (
                Object.entries(pendingConfirm.summary.arguments).map(([k, v]) => (
                  <View key={k} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                    <Text style={[s.muted, { width: "34%", maxWidth: 108, flexShrink: 0 }]} numberOfLines={2}>{humanizeValue(k)}</Text>
                    <Text style={[s.body, { flex: 1, minWidth: 0, fontSize: 13 }]} selectable>
                      {typeof v === "string" ? v : JSON.stringify(v)}
                    </Text>
                  </View>
                ))
              ) : (
                <Text style={s.muted}>No values</Text>
              )}
            </View>
            <Text style={[s.muted, { fontSize: 11, fontFamily: monoFont }]}>
              {pendingConfirm.summary.server === "helm"
                ? pendingConfirm.summary.tool
                : `${pendingConfirm.summary.server} / ${pendingConfirm.summary.tool}`}
            </Text>
          </ScrollView>
        ) : null}
      </ModalSheet>
    </View>
  );
}
