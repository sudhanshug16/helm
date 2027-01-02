import { useCallback, useMemo, useState } from "react";
import {
  AutomationUiSpecSchema,
  filterBlocksSpecForDeclaredActions,
  LEGACY_BLOCKS_BUTTONS_CTA,
  LEGACY_BLOCKS_BUTTONS_NOTICE,
  type ActionId,
  type AppBlocksComponent,
  type ComponentId,
  type StudioRow,
} from "@helm/protocol";
import { AppUiRenderer } from "../../../components/AppUiRenderer";
import { InlineActionErrorBar, PartErrorCard, RefreshHairline } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Live structured-blocks part backed by Helm's single canonical `<AppUiRenderer>`
 * (the exact same block renderer used by chat views).
 *
 * - Page scripts are strictly read-only (`render(ctx)` / `run(ctx)`).
 * - Filter changes (`onParamsChange`) update `filters[componentId]` and re-run the script via `apps.page`.
 * - Buttons, forms, and row actions in blocks name a declared `doc.actions[actionId]` entry and go
 *   through the ONE normal `ctx.runAction` path (actions.ts, the MCP door, Helm's own confirmation + ledger).
 * - Legacy migrated pages whose buttons are not yet declared in `doc.actions` keep their live view
 *   working and show once "The buttons of this page need to be set up again" with "Ask Helm to do it".
 */
export function BlocksPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppBlocksComponent;
}) {
  const view = component.query ? ctx.getSource(component.query) : undefined;
  const [actionBusy, setActionBusy] = useState(false);

  const baseSpec = useMemo(() => {
    const parsed = AutomationUiSpecSchema.safeParse(view?.data);
    return parsed.success ? parsed.data : null;
  }, [view?.data]);

  const filtered = useMemo(
    () => (baseSpec ? filterBlocksSpecForDeclaredActions(baseSpec, ctx.doc.actions) : null),
    [baseSpec, ctx.doc.actions],
  );

  const activeSpec = filtered?.spec ?? null;
  const blockParams = useMemo<Record<string, unknown>>(
    () => ({ ...ctx.params, ...(ctx.filters[componentId] ?? {}) }),
    [ctx.params, ctx.filters, componentId],
  );

  const handleParamsChange = useCallback(
    (nextParams: Record<string, unknown>) => {
      ctx.setFilterValues(componentId, nextParams);
    },
    [ctx, componentId],
  );

  const handleAction = useCallback(
    async (actionName: string, payload?: Record<string, unknown>) => {
      const actionId = actionName as ActionId;
      const declared = ctx.doc.actions?.[actionId];
      if (!declared) return;
      setActionBusy(true);
      try {
        await ctx.runAction({
          actionKey: actionId,
          actionId,
          actionDef: declared,
          label: declared.label,
          anchor: `blocks:${componentId}`,
          componentId,
          args: payload ?? {},
          ...(payload ? { row: payload as StudioRow } : {}),
        });
      } finally {
        setActionBusy(false);
      }
    },
    [componentId, ctx],
  );

  const handleAskHelmSetupButtons = useCallback(() => {
    const names = filtered?.removedActions.length ? ` (${filtered.removedActions.join(", ")})` : "";
    ctx.onAskHelmToFix?.({
      componentId,
      ...(component.query ? { queryId: component.query } : {}),
      message: `${LEGACY_BLOCKS_BUTTONS_NOTICE}${names}. Read the old onAction code in this page's script and declare matching app actions (doc.actions) with their tools and arguments, then update the blocks to reference those action ids.`,
    });
  }, [component.query, componentId, ctx, filtered?.removedActions]);

  if (view?.firstLoading && !activeSpec) {
    return (
      <section className="card p-4" data-part={componentId} data-part-type="blocks">
        <div className="h-5 w-40 animate-pulse rounded bg-hover" />
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="h-16 animate-pulse rounded-lg bg-hover" />
          <div className="h-16 animate-pulse rounded-lg bg-hover" />
          <div className="h-16 animate-pulse rounded-lg bg-hover" />
        </div>
        <div className="mt-3 h-36 animate-pulse rounded-lg bg-hover" />
      </section>
    );
  }

  if (view?.error && !activeSpec) {
    const pendingSlot = ctx.pageResult?.connections.find((c) => c.state !== "matched")?.slot;
    return (
      <div data-part={componentId} data-part-type="blocks">
        <PartErrorCard
          ctx={ctx}
          source={view}
          componentId={componentId}
          {...(pendingSlot ? { connectionSlot: pendingSlot } : {})}
        />
      </div>
    );
  }

  if (!activeSpec) {
    return (
      <section className="card p-4 text-sm text-fg-3" data-part={componentId} data-part-type="blocks">
        {component.emptyText ?? "Nothing to show yet."}
      </section>
    );
  }

  const anchor = `blocks:${componentId}`;
  const inlineErr = ctx.getAnchorError(anchor);

  return (
    <div className="relative flex min-w-0 flex-col gap-2" data-part={componentId} data-part-type="blocks">
      <RefreshHairline active={Boolean(view?.refreshing) || actionBusy} />
      {inlineErr && <InlineActionErrorBar ctx={ctx} error={inlineErr} onDismiss={() => ctx.clearAnchorError(anchor)} />}
      <AppUiRenderer
        spec={activeSpec}
        params={blockParams}
        busy={Boolean(view?.refreshing) || actionBusy}
        error={view?.error ? view.error.message : null}
        onParamsChange={handleParamsChange}
        onAction={handleAction}
        draftKeyPrefix={`app:${ctx.doc.id}:${componentId}`}
        draftOwner={{ appId: ctx.doc.id, ...(ctx.company ? { company: ctx.company } : {}) }}
      />
      {filtered?.hasUndeclaredActions && (
        <div
          className="card flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-fg-2"
          data-legacy-blocks-buttons-notice="true"
        >
          <span>{LEGACY_BLOCKS_BUTTONS_NOTICE}</span>
          {ctx.onAskHelmToFix && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleAskHelmSetupButtons}
            >
              {LEGACY_BLOCKS_BUTTONS_CTA}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
