import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import type { ActionId, AppCodeComponent, ComponentId } from "@helm/protocol";
import {
  buildSandboxDocument,
  newSandboxNonce,
  SANDBOX_FLAGS,
  SANDBOX_SHELL_URL,
} from "../../../components/AppSandboxFrame";
import { cx } from "../../../components/ui";
import { resolveActionArgs } from "./format";
import { InlineActionErrorBar, RefreshHairline } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Sandboxed `code` part host:
 * - Works against today's `AppSandboxFrame` primitives (`SANDBOX_SHELL_URL`, `SANDBOX_FLAGS`, `buildSandboxDocument`)
 *   so switching to `xd/chat-4`'s unified sandbox on merge is a clean 1-file swap.
 * - Feeds named read-only page sources into `window.helmApp.initialData` (and updates via `helmapp:data` on refresh).
 * - Enforces contract `▸R`:
 *   1. May call ONLY declared actions listed in `component.actions` AND present in `doc.actions`.
 *   2. ALWAYS opens `ConfirmActionSheet` for non-read-only tools (even undoable ones) — never silent auto-writes.
 * - Shows `component.fallback` offline (when no cached data exists) or if the sandbox fails.
 */

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const MAX_PAYLOAD_BYTES = 256 * 1024;

function sanitizePayload(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return {};
  try {
    const json = JSON.stringify(value);
    if (json === undefined || json.length > MAX_PAYLOAD_BYTES) return undefined;
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function composeCodePartHtml(component: AppCodeComponent): string {
  const parts: string[] = [];
  if (component.css?.trim()) {
    parts.push(`<style>${component.css}</style>`);
  }
  if (component.html?.trim()) {
    parts.push(component.html);
  }
  if (component.js?.trim()) {
    parts.push(`<script>\n${component.js}\n</script>`);
  }
  return parts.join("\n");
}

export function CodePart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppCodeComponent;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [sandboxError, setSandboxError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  // Collect named read-only source data for the sandbox.
  const sourceEntries = Object.entries(component.sources ?? {});
  const sourceViews = sourceEntries.map(([name, qid]) => ({ name, qid, view: ctx.getSource(qid) }));
  const anyRefreshing = sourceViews.some((s) => s.view.refreshing);
  const allEmptyOffline =
    ctx.offline &&
    sourceViews.length > 0 &&
    sourceViews.every((s) => s.view.rows.length === 0 && s.view.data === undefined);

  const dataSnapshot = useMemo(() => {
    const obj: Record<string, unknown> = {};
    for (const { name, view } of sourceViews) {
      obj[name] = view.rows.length > 0 ? view.rows : (view.data ?? []);
    }
    return {
      sources: obj,
      params: ctx.params,
      mode: ctx.mode,
      actions: component.actions ?? [],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.pageResult, ctx.previousResult, ctx.params, ctx.mode, component.actions]);

  const html = useMemo(() => composeCodePartHtml(component), [component.html, component.css, component.js]);
  const nonce = useMemo(() => newSandboxNonce(), [html, reloadTick]);
  const deliveredRef = useRef(false);
  const latestRef = useRef({ ctx, component, dataSnapshot });
  latestRef.current = { ctx, component, dataSnapshot };

  // Push fresh data to an already-loaded sandbox without reloading the iframe.
  useEffect(() => {
    if (!deliveredRef.current) return;
    frameRef.current?.contentWindow?.postMessage(
      { __helmAppReply: true, nonce, id: 0, ok: true, result: { data: dataSnapshot } },
      "*",
    );
  }, [dataSnapshot, nonce]);

  useEffect(() => {
    deliveredRef.current = false;
    const reply = (id: unknown, body: { ok: true; result?: unknown } | { ok: false; error: string }) => {
      frameRef.current?.contentWindow?.postMessage({ __helmAppReply: true, nonce, id, ...body }, "*");
    };

    const onMessage = async (event: MessageEvent) => {
      const frame = frameRef.current?.contentWindow;
      if (!frame || event.source !== frame) return;
      const msg = event.data;
      if (isRecord(msg) && msg.__helmAppShell === "ready") {
        if (deliveredRef.current) return;
        deliveredRef.current = true;
        const docHtml = buildSandboxDocument({
          html,
          initialData: latestRef.current.dataSnapshot,
          nonce,
        });
        frame.postMessage({ __helmAppHost: "render", doc: docHtml }, "*");
        return;
      }
      if (!isRecord(msg) || msg.__helmApp !== true) return;
      if (msg.nonce !== nonce || typeof msg.id !== "number") return;

      const { id } = msg;
      const current = latestRef.current;

      try {
        switch (msg.type) {
          case "callAction": {
            const actionName = typeof msg.action === "string" ? msg.action.trim() : "";
            const allowed = current.component.actions ?? [];
            const actionDef = current.ctx.doc.actions?.[actionName as ActionId];
            if (!actionName || !allowed.includes(actionName as ActionId) || !actionDef) {
              reply(id, { ok: false, error: "This view isn’t allowed to run that action." });
              return;
            }
            const payload = sanitizePayload(msg.payload);
            if (!payload) {
              reply(id, { ok: false, error: "Invalid action data." });
              return;
            }
            const resolvedArgs = {
              ...resolveActionArgs(actionDef.input, {
                params: current.ctx.params,
                filters: current.ctx.filters,
              }),
              ...payload,
            };
            const res = await current.ctx.runAction({
              actionKey: `code:${componentId}:${actionName}`,
              label: actionDef.label,
              anchor: `code:${componentId}`,
              componentId,
              actionId: actionName as ActionId,
              actionDef,
              args: resolvedArgs,
              confirmHint: {
                title: actionDef.confirm?.title ?? `${actionDef.label}?`,
                ...(actionDef.confirm?.message ? { message: actionDef.confirm.message } : {}),
                confirmLabel: actionDef.confirm?.confirmLabel ?? actionDef.label,
                ...(actionDef.tone ? { tone: actionDef.tone } : {}),
              },
              // Contract ▸R: code parts always show confirm for non-read-only tools (even undo-able ones).
              fromCodePart: true,
            });
            if (!res) {
              reply(id, { ok: false, error: "Cancelled." });
            } else if (res.ok || res.status === "dry_run") {
              reply(id, { ok: true, result: { data: latestRef.current.dataSnapshot, result: res.result ?? null, status: res.status } });
            } else {
              reply(id, { ok: false, error: res.message ?? "Action failed." });
            }
            return;
          }
          case "refresh": {
            await current.ctx.refresh(true);
            reply(id, { ok: true, result: { data: latestRef.current.dataSnapshot } });
            return;
          }
          case "toast": {
            const text = typeof msg.message === "string" ? msg.message.slice(0, 200) : "";
            if (text) current.ctx.notify(text);
            reply(id, { ok: true });
            return;
          }
          case "flagIssue": {
            const draft = sanitizePayload(msg.draft) ?? {};
            await current.ctx.onFlagIssue({
              title: typeof draft.title === "string" && draft.title.trim() ? draft.title.slice(0, 200) : `${current.component.title ?? "Custom view"} issue`,
              detail: typeof draft.description === "string" ? draft.description.slice(0, 2000) : undefined,
              componentId,
            });
            reply(id, { ok: true });
            return;
          }
          default:
            reply(id, { ok: false, error: "Unsupported request." });
        }
      } catch (err) {
        reply(id, { ok: false, error: err instanceof Error ? err.message : "Action failed." });
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [componentId, html, nonce]);

  const height = component.height ?? 360;
  const actionError = ctx.getAnchorError(`code:${componentId}`);

  return (
    <section
      aria-label={component.title ?? "Custom view"}
      data-app-part="code"
      data-part-id={componentId}
      className="relative flex min-w-0 flex-col gap-2"
    >
      {component.title && (
        <header className="flex items-center justify-between gap-2">
          <h3 className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{component.title}</h3>
          <button
            type="button"
            className="icon-btn size-6"
            aria-label={`Reload ${component.title}`}
            title="Reload view"
            onClick={() => {
              setSandboxError(null);
              setReloadTick((t) => t + 1);
            }}
          >
            <RefreshCw size={12} />
          </button>
        </header>
      )}

      {actionError && (
        <InlineActionErrorBar
          ctx={ctx}
          error={actionError}
          onDismiss={() => ctx.clearAnchorError(actionError.anchor)}
        />
      )}

      {allEmptyOffline || sandboxError ? (
        <div
          role="status"
          data-code-fallback={componentId}
          className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4 text-sm"
          style={{ minHeight: Math.min(height, 140) }}
        >
          <div className="flex items-center gap-2 text-xs font-medium text-fg-2">
            <TriangleAlert size={14} className="text-warn" aria-hidden />
            <span>{sandboxError ?? "Offline summary"}</span>
          </div>
          <p className="text-xs leading-relaxed text-fg-2 selectable">{component.fallback}</p>
          {sandboxError && (
            <button
              type="button"
              className="btn h-7 w-fit px-2.5 text-xs"
              onClick={() => {
                setSandboxError(null);
                setReloadTick((t) => t + 1);
              }}
            >
              Try again
            </button>
          )}
        </div>
      ) : (
        <div
          className={cx(
            "relative overflow-hidden rounded-xl border border-line bg-surface shadow-card transition-opacity",
            anyRefreshing && "opacity-65",
          )}
          style={{ height }}
        >
          <RefreshHairline active={anyRefreshing} />
          <iframe
            ref={frameRef}
            key={nonce}
            title={component.title ?? "Custom view"}
            src={SANDBOX_SHELL_URL}
            sandbox={SANDBOX_FLAGS}
            referrerPolicy="no-referrer"
            loading="eager"
            data-code-sandbox={componentId}
            onError={() => setSandboxError("This view couldn’t start.")}
            className="block h-full w-full border-0 bg-transparent"
          />
          <noscript>{component.fallback}</noscript>
        </div>
      )}
    </section>
  );
}
