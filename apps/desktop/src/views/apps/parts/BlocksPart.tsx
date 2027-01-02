import { useCallback, useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import {
  AutomationUiSpecSchema,
  type AppBlocksComponent,
  type AutomationUiSpec,
  type ComponentId,
} from "@helm/protocol";
import { AppUiRenderer } from "../../../components/AppUiRenderer";
import { InlineActionErrorBar, PartErrorCard, RefreshHairline } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Live structured-blocks part backed by Helm's single canonical `<AppUiRenderer>`
 * (the exact same block renderer used by chat views).
 *
 * - Filter changes (`onParamsChange`) update `filters[componentId]` and re-run the script via `apps.page`.
 * - Actions, row links (`detailAction` / `rowActions`), and forms run through `ctx.runAction` (`apps.action`),
 *   so non-read-only tool calls ALWAYS pass through the one MCP door + confirmation sheet + ledger.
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
  const view = ctx.getSource(component.query);
  const [overrideSpec, setOverrideSpec] = useState<AutomationUiSpec | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const baseSpec = useMemo(() => {
    const parsed = AutomationUiSpecSchema.safeParse(view.data);
    return parsed.success ? parsed.data : null;
  }, [view.data]);

  const activeSpec = overrideSpec ?? baseSpec;
  const blockParams = useMemo<Record<string, unknown>>(
    () => ({ ...ctx.params, ...(ctx.filters[componentId] ?? {}) }),
    [ctx.params, ctx.filters, componentId],
  );

  const handleParamsChange = useCallback(
    (nextParams: Record<string, unknown>) => {
      setOverrideSpec(null);
      ctx.setFilterValues(componentId, nextParams);
    },
    [ctx, componentId],
  );

  const handleAction = useCallback(
    async (actionName: string, payload?: Record<string, unknown>) => {
      setActionBusy(true);
      try {
        const res = await ctx.runAction({
          actionKey: actionName,
          label: actionName,
          anchor: `blocks:${componentId}`,
          componentId,
          args: {
            __blocksAction: true,
            payload: payload ?? {},
            input: blockParams,
          },
        });
        if (!res || !res.ok || res.status !== "done") return;
        const resultObj =
          res.result && typeof res.result === "object" && !Array.isArray(res.result)
            ? (res.result as { spec?: unknown })
            : undefined;
        if (resultObj?.spec) {
          const parsed = AutomationUiSpecSchema.safeParse(resultObj.spec);
          if (parsed.success) {
            if (res.refresh) {
              setOverrideSpec(null);
            } else {
              setOverrideSpec(parsed.data);
            }
          }
        } else if (res.refresh) {
          setOverrideSpec(null);
        }
      } finally {
        setActionBusy(false);
      }
    },
    [blockParams, componentId, ctx],
  );

  if (view.firstLoading && !activeSpec) {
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

  if (view.error && !activeSpec) {
    const waitingSlot = ctx.pageResult?.connections.find(
      (c) => c.state === "needs_consent" || c.state === "ambiguous" || c.state === "needs_signin",
    )?.slot;
    return (
      <div data-part={componentId} data-part-type="blocks">
        <PartErrorCard
          ctx={ctx}
          source={view}
          componentId={componentId}
          {...(waitingSlot ? { connectionSlot: waitingSlot } : {})}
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
      <RefreshHairline active={view.refreshing || actionBusy} />
      {overrideSpec && (
        <div>
          <button
            type="button"
            className="btn btn-ghost h-7 px-2 text-xs"
            onClick={() => setOverrideSpec(null)}
          >
            <ArrowLeft size={13} /> Back
          </button>
        </div>
      )}
      {inlineErr && <InlineActionErrorBar ctx={ctx} error={inlineErr} onDismiss={() => ctx.clearAnchorError(anchor)} />}
      <AppUiRenderer
        spec={activeSpec}
        params={blockParams}
        busy={view.refreshing || actionBusy}
        error={view.error ? view.error.message : null}
        onParamsChange={handleParamsChange}
        onAction={handleAction}
        draftKeyPrefix={`app:${ctx.doc.id}:${componentId}`}
        draftOwner={{ appId: ctx.doc.id, ...(ctx.company ? { company: ctx.company } : {}) }}
      />
    </div>
  );
}
