import { useEffect, useMemo, useRef } from "react";
import type { AutomationUiRenderResult, AutomationUiTone } from "@helm/protocol";
import type { HubAutomationsApi } from "../lib/helm-client";
import type { IssueDraft } from "../lib/automations";
import { errorText } from "../store/useHelmStore";

/**
 * Sandboxed custom UI host for `uiMode: "sandbox"` automations.
 *
 * The automation's HTML runs in `<iframe sandbox="allow-scripts">` (opaque origin: no
 * cookies, storage, Helm DOM, preload bridge, top navigation, or popups) under a
 * strict CSP with no network access. Its only channel out is `window.helmApp`,
 * a tiny postMessage bridge stamped with a per-frame nonce; the parent checks the
 * message source and nonce before routing anything to the pod.
 *
 * The packaged shell's CSP (`script-src 'self'`) would be inherited by an
 * `about:srcdoc` frame and block inline scripts, so the frame loads a static
 * shell page (`app-sandbox.html`, with its own CSP) and the parent hands it the
 * document built by `buildSandboxDocument`.
 */

export const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none';";
/** Only scripts may run: no same-origin, top navigation, popups, forms, or modals. */
export const SANDBOX_FLAGS = "allow-scripts";
export const SANDBOX_SHELL_URL = "./app-sandbox.html";
const MAX_MESSAGE_BYTES = 512 * 1024;

export function newSandboxNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** JSON that is safe inside an inline `<script>` (no `</script>`, `<!--`, or line separators). */
export function scriptJson(value: unknown): string {
  return (JSON.stringify(value ?? null) ?? "null")
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** The `window.helmApp` bridge injected before the automation's own markup. */
export function bridgeScript(nonce: string, initialData: unknown): string {
  return `(function () {
  "use strict";
  var NONCE = ${scriptJson(nonce)};
  var pending = Object.create(null);
  var seq = 0;
  function send(type, body) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      var message = { __helmApp: true, nonce: NONCE, id: id, type: type };
      for (var key in body) message[key] = body[key];
      window.parent.postMessage(message, "*");
    });
  }
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.__helmAppReply !== true || data.nonce !== NONCE) return;
    var entry = pending[data.id];
    if (!entry) return;
    delete pending[data.id];
    if (data.ok) {
      if (data.result && "data" in data.result) {
        api.data = data.result.data;
        try { window.dispatchEvent(new CustomEvent("helmapp:data", { detail: api.data })); } catch (e) {}
      }
      entry.resolve(data.result);
    } else {
      entry.reject(new Error(data.error || "Automation request failed"));
    }
  });
  var initial = ${scriptJson(initialData)};
  var api = {
    initialData: initial,
    data: initial,
    callAction: function (action, payload) { return send("callAction", { action: String(action), payload: payload || {} }); },
    refresh: function (params) { return send("refresh", { params: params || {} }); },
    toast: function (message, tone) { return send("toast", { message: String(message), tone: tone || "neutral" }); },
    flagIssue: function (draft) { return send("flagIssue", { draft: draft || {} }); }
  };
  Object.defineProperty(window, "helmApp", { value: api, writable: false, configurable: false });
})();`;
}

/** Full HTML document for the sandbox: strict CSP meta, the bridge, then the automation's markup. */
export function buildSandboxDocument({ html, initialData, nonce }: { html: string; initialData?: unknown; nonce: string }): string {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{color-scheme:dark light}html,body{margin:0;background:transparent}</style>
<script>${bridgeScript(nonce, initialData)}</script>
</head><body>
${html}
</body></html>`;
}

/* ------------------------------ parent-side bridge ------------------------------ */

export type SandboxTone = AutomationUiTone;
interface WindowLike { postMessage(message: unknown, targetOrigin: string): void }

export interface SandboxBridgeOptions {
  nonce: string;
  automationId: string;
  api: Pick<HubAutomationsApi, "automationsRunUiAction" | "automationsRenderUi">;
  /** The frame's `contentWindow`; messages from any other source are ignored. */
  getFrame: () => WindowLike | null | undefined;
  /** Current render params (sent along with actions). */
  getParams?: () => Record<string, unknown>;
  onShellReady?: () => void;
  onResult?: (result: AutomationUiRenderResult, params?: Record<string, unknown>) => void;
  onToast?: (message: string, tone: SandboxTone) => void;
  onFlagIssue?: (draft: IssueDraft) => void;
}

const TONES = new Set<SandboxTone>(["neutral", "accent", "ok", "warn", "danger"]);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Deep-copy untrusted JSON-ish data from the frame (drops functions / cycles, caps the size). */
function plainJson(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return {};
  try {
    const text = JSON.stringify(value);
    if (text === undefined || text.length > MAX_MESSAGE_BYTES) return undefined;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const DRAFT_KEYS = ["kind", "severity", "title", "description", "automationId", "runId", "mcpServerId", "mcpTool"] as const;

/** Result shape the frame receives: new data plus telemetry, never HTML. */
const frameResult = (result: AutomationUiRenderResult) => ({
  data: result.initialData ?? null, telemetry: result.telemetry, durationMs: result.durationMs, error: result.error ?? null,
});

/**
 * Parent-side `message` handler. Returns `"ignored"` (not for us), `"rejected"`
 * (bad nonce / malformed), or `"handled"`.
 */
export function createSandboxBridge(options: SandboxBridgeOptions) {
  const reply = (id: unknown, body: { ok: true; result?: unknown } | { ok: false; error: string }) => {
    options.getFrame()?.postMessage({ __helmAppReply: true, nonce: options.nonce, id, ...body }, "*");
  };
  return async function handleMessage(event: { source: unknown; data: unknown }): Promise<"ignored" | "rejected" | "handled"> {
    const frame = options.getFrame();
    if (!frame || event.source !== frame) return "ignored";
    const data = event.data;
    if (isRecord(data) && data.__helmAppShell === "ready") { options.onShellReady?.(); return "handled"; }
    if (!isRecord(data) || data.__helmApp !== true) return "ignored";
    if (data.nonce !== options.nonce || typeof data.id !== "number") return "rejected";
    const { id } = data;
    try {
      switch (data.type) {
        case "callAction": {
          const payload = plainJson(data.payload);
          if (typeof data.action !== "string" || !data.action.trim() || data.action.length > 200 || !payload) {
            reply(id, { ok: false, error: "Invalid action." });
            return "rejected";
          }
          const params = options.getParams?.() ?? {};
          const result = await options.api.automationsRunUiAction({ id: options.automationId, action: data.action, payload, params });
          options.onResult?.(result, params);
          reply(id, result.error ? { ok: false, error: result.error } : { ok: true, result: frameResult(result) });
          return "handled";
        }
        case "refresh": {
          const params = plainJson(data.params);
          if (!params) { reply(id, { ok: false, error: "Invalid params." }); return "rejected"; }
          const result = await options.api.automationsRenderUi({ id: options.automationId, params });
          options.onResult?.(result, params);
          reply(id, result.error ? { ok: false, error: result.error } : { ok: true, result: frameResult(result) });
          return "handled";
        }
        case "toast": {
          const message = typeof data.message === "string" ? data.message.slice(0, 300) : "";
          const tone = TONES.has(data.tone as SandboxTone) ? data.tone as SandboxTone : "neutral";
          if (message) options.onToast?.(message, tone);
          reply(id, { ok: true });
          return "handled";
        }
        case "flagIssue": {
          const raw = plainJson(data.draft) ?? {};
          const draft = Object.fromEntries(DRAFT_KEYS.filter((key) => typeof raw[key] === "string")
            .map((key) => [key, (raw[key] as string).slice(0, key === "description" ? 20_000 : 200)])) as IssueDraft;
          options.onFlagIssue?.({ ...draft, automationId: options.automationId });
          reply(id, { ok: true });
          return "handled";
        }
        default:
          reply(id, { ok: false, error: "Unknown bridge call." });
          return "rejected";
      }
    } catch (error) {
      reply(id, { ok: false, error: errorText(error) });
      return "handled";
    }
  };
}

/* ------------------------------ component ------------------------------ */

export function AppSandboxFrame({ automationId, automationName, html, initialData, api, params, onResult, onToast, onFlagIssue, height = 560, nonce: fixedNonce }: {
  automationId: string; automationName?: string; html: string; initialData?: unknown;
  api: Pick<HubAutomationsApi, "automationsRunUiAction" | "automationsRenderUi">;
  params?: Record<string, unknown>;
  onResult?: SandboxBridgeOptions["onResult"]; onToast?: SandboxBridgeOptions["onToast"]; onFlagIssue?: SandboxBridgeOptions["onFlagIssue"];
  height?: number; nonce?: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  // A fresh nonce per document: a reload never accepts the previous document's messages.
  const nonce = useMemo(() => fixedNonce ?? newSandboxNonce(), [fixedNonce, html]);
  const latest = useRef({ params, onResult, onToast, onFlagIssue, initialData });
  latest.current = { params, onResult, onToast, onFlagIssue, initialData };
  const delivered = useRef(false);

  useEffect(() => {
    delivered.current = false;
    const handle = createSandboxBridge({
      nonce, automationId, api,
      getFrame: () => frame.current?.contentWindow,
      getParams: () => latest.current.params ?? {},
      onShellReady: () => {
        if (delivered.current) return;
        delivered.current = true;
        frame.current?.contentWindow?.postMessage({ __helmAppHost: "render", doc: buildSandboxDocument({ html, initialData: latest.current.initialData, nonce }) }, "*");
      },
      onResult: (result, used) => latest.current.onResult?.(result, used),
      onToast: (message, tone) => latest.current.onToast?.(message, tone),
      onFlagIssue: (draft) => latest.current.onFlagIssue?.(draft),
    });
    const listener = (event: MessageEvent) => { void handle(event); };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [api, html, automationId, nonce]);

  return <iframe ref={frame} key={nonce} title={`${automationName ?? automationId} (sandboxed)`} src={SANDBOX_SHELL_URL}
    sandbox={SANDBOX_FLAGS} referrerPolicy="no-referrer" loading="eager" data-app-sandbox={automationId}
    className="block w-full rounded-xl border border-line bg-surface" style={{ height }} />;
}
