import { useCallback, useMemo, useRef, useState } from "react";
import { Clock, RefreshCw, Sparkles, TriangleAlert } from "lucide-react";
import { appActionId, buildMakeItLivePrompt, type ActionId, type AppCodeComponent, type ComponentId } from "@helm/protocol";
import { AppSandboxFrame } from "../../../components/AppSandboxFrame";
import { cx } from "../../../components/ui";
import { formatSnapshotStamp, resolveActionArgs } from "./format";
import { InlineActionErrorBar, RefreshHairline } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Sandboxed `code` part host backed directly by Helm's single canonical `<AppSandboxFrame>`
 * (from `xd/chat-4`: opaque origin, strict CSP, hang watchdog, live theme sync, auto-height,
 * and MCP Apps + `window.helmApp` bridge).
 *
 * Enforces contract `▸R`:
 * 1. May call ONLY declared actions listed in `component.actions` AND present in `doc.actions`.
 * 2. ALWAYS opens `ConfirmActionSheet` for non-read-only tools (even undoable ones) — never silent auto-writes.
 * 3. Shows `component.fallback` offline (when no cached data exists) or if the sandbox fails.
 */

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
  const latestRef = useRef({ ctx, component, dataSnapshot });
  latestRef.current = { ctx, component, dataSnapshot };

  const handleToolCall = useCallback(
    async (rawActionName: string, payload: Record<string, unknown>) => {
      const current = latestRef.current;
      const actionName = rawActionName.trim();
      const allowed = current.component.actions ?? [];
      const actionDef = current.ctx.doc.actions?.[actionName as ActionId];
      if (!actionName || !allowed.includes(actionName as ActionId) || !actionDef) {
        throw new Error("This view isn’t allowed to run that action.");
      }
      const resolvedArgs = {
        ...resolveActionArgs(actionDef.input, {
          params: current.ctx.params,
          filters: current.ctx.filters,
        }),
        ...payload,
      };
      const actionKey = appActionId({ kind: "codeAction", actionId: actionName as ActionId });
      if (!actionKey) throw new Error("This view isn’t allowed to run that action.");
      const res = await current.ctx.runAction({
        actionKey,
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
        throw new Error("Cancelled.");
      }
      if (res.ok || res.status === "dry_run") {
        return { data: latestRef.current.dataSnapshot, result: res.result ?? null, status: res.status };
      }
      throw new Error(res.message ?? "Action failed.");
    },
    [componentId],
  );

  const handleRefresh = useCallback(async () => {
    await latestRef.current.ctx.refresh(true);
    return { data: latestRef.current.dataSnapshot };
  }, []);

  const height = component.height ?? 360;
  const actionError = ctx.getAnchorError(`code:${componentId}`);
  const isStaticSnapshot = Boolean(component.snapshotAt && sourceEntries.length === 0);
  const showPartSnapshotBar = isStaticSnapshot && !ctx.shellShowsSnapshotBanner;
  const snapshotLabel = showPartSnapshotBar ? formatSnapshotStamp(component.snapshotAt) : undefined;

  return (
    <section
      aria-label={component.title ?? "Custom view"}
      data-app-part="code"
      data-part-id={componentId}
      className="relative flex min-w-0 flex-col gap-2"
    >
      {(component.title || showPartSnapshotBar) && (
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {component.title && (
              <h3 className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{component.title}</h3>
            )}
            {snapshotLabel && (
              <span
                className="inline-flex items-center gap-1 text-xs text-fg-3"
                data-snapshot-stamp={componentId}
              >
                <Clock size={12} className="shrink-0" aria-hidden />
                <span>{snapshotLabel}</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {showPartSnapshotBar && ctx.onAskHelmToFix && (
              <button
                type="button"
                className="btn h-7 px-2.5 text-xs"
                data-make-it-live={componentId}
                onClick={() =>
                  ctx.onAskHelmToFix?.({
                    componentId,
                    message: buildMakeItLivePrompt(ctx.doc, componentId),
                  })
                }
              >
                <Sparkles size={12} aria-hidden />
                Make it live
              </button>
            )}
            {!isStaticSnapshot && component.title && (
              <button
                type="button"
                className="icon-btn size-7"
                aria-label={`Reload ${component.title}`}
                title="Reload view"
                onClick={() => {
                  setSandboxError(null);
                  setReloadTick((t) => t + 1);
                }}
              >
                <RefreshCw size={12} />
              </button>
            )}
          </div>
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
              Show again
            </button>
          )}
        </div>
      ) : (
        <div
          className={cx(
            "relative overflow-hidden rounded-xl border border-line bg-surface shadow-card transition-opacity",
            anyRefreshing && "opacity-65",
          )}
          data-code-sandbox={componentId}
        >
          <RefreshHairline active={anyRefreshing} />
          <AppSandboxFrame
            key={`${componentId}:${reloadTick}`}
            automationId={`code:${componentId}`}
            automationName={component.title ?? "Custom view"}
            html={html}
            initialData={dataSnapshot}
            initialHeight={height}
            hasTools={(component.actions?.length ?? 0) > 0}
            onToolCall={handleToolCall}
            onRefresh={handleRefresh}
            onToast={(message) => latestRef.current.ctx.notify(message)}
            onFlagIssue={(draft) => {
              void latestRef.current.ctx.onFlagIssue({
                title: draft.title?.trim() || `${latestRef.current.component.title ?? "Custom view"} issue`,
                detail: draft.description,
                componentId,
              });
            }}
            onError={(message) => setSandboxError(message || "This view couldn’t start.")}
            className="block w-full border-0 bg-transparent"
          />
          <noscript>{component.fallback}</noscript>
        </div>
      )}
    </section>
  );
}
