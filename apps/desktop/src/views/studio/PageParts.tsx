import type { ReactNode } from "react";
import { Check, Info, TriangleAlert, X } from "lucide-react";
import type { AppDoc, ComponentId, StudioLink, StudioQueryResult } from "@helm/protocol";
import { cx } from "../../components/ui";
import type { NavEntry, PageRunner, RunnerState } from "./runner";

/** Pieces PageView and the widget renderers share. Kept separate because PageView imports StudioWidgets, so StudioWidgets cannot import PageView. */

export type ViewMode = "edit" | "preview" | "live";

/** What any component renderer needs from the page around it. */
export type PageHost = {
  doc: AppDoc;
  /** Other installed Apps by id (names for cross-App link captions). */
  appNames?: Readonly<Record<string, string>>;
  siteNames?: Readonly<Record<string, string>>;
  runner: PageRunner;
  state: RunnerState;
  mode: ViewMode;
  entry: NavEntry;
  /** Edit mode: open Ask anchored on a component. */
  onAsk?(componentId: ComponentId): void;
  openSite?(siteId: string): boolean;
  openIntegrations?(): void;
};

export function Callout({ tone, children, action, onDismiss, live }: {
  tone: "ok" | "warn" | "bad" | "info"; children: ReactNode; action?: ReactNode; onDismiss?: () => void; live?: boolean;
}) {
  const toneClass = { ok: "bg-ok-soft text-ok", warn: "bg-warn-soft text-warn", bad: "bg-bad-soft text-bad", info: "bg-info-soft text-info" }[tone];
  return <div role={tone === "bad" ? "alert" : live ? "status" : undefined} className={cx("flex items-start gap-2 rounded-lg px-3 py-2 text-sm", toneClass)}>
    {tone === "ok" ? <Check size={14} className="mt-0.5 shrink-0" /> : tone === "info" ? <Info size={14} className="mt-0.5 shrink-0" /> : <TriangleAlert size={14} className="mt-0.5 shrink-0" />}
    <div className="min-w-0 flex-1 text-fg">{children}</div>
    {action}
    {onDismiss && <button type="button" className="icon-btn -my-1 -mr-1.5 size-6" aria-label="Dismiss" onClick={onDismiss}><X size={13} /></button>}
  </div>;
}

export function Bar({ w, h = 8 }: { w: number | string; h?: number }) {
  return <span className="relative block max-w-full overflow-hidden rounded bg-active" style={{ width: w, height: h }}>
    <span className="absolute inset-0 animate-shimmer bg-[linear-gradient(90deg,transparent,color-mix(in_srgb,var(--c-fg)_6%,transparent),transparent)]" />
  </span>;
}

export function targetName(props: Pick<PageHost, "doc" | "appNames" | "siteNames">, link: StudioLink): { name: string; outside: boolean } {
  const { doc } = props;
  if (link.kind === "page") return { name: doc.pages[link.pageId]?.name ?? "Removed page", outside: false };
  if (link.kind === "app") {
    if (link.appId && link.appId === doc.id) return { name: doc.pages[link.pageId ?? doc.homePageId]?.name ?? "Removed page", outside: false };
    return { name: (link.appId ? props.appNames?.[link.appId] : undefined) ?? link.hubAppId ?? "Another App", outside: true };
  }
  if (link.kind === "record") return { name: link.resource, outside: false };
  if (link.kind === "site") return { name: props.siteNames?.[link.siteId] ?? link.siteId, outside: true };
  return { name: link.kind === "mailto" ? "Email" : "Phone", outside: true };
}

/** Friendly state for a query that did not return rows, or undefined when it did. */
export function queryProblem(result: StudioQueryResult | undefined, connection: string | undefined, mode: ViewMode, openIntegrations?: () => void): ReactNode | undefined {
  if (!result || result.status === "ok") return undefined;
  if (result.status === "skipped") {
    const text = result.reason === "missing_id" ? "Open this page from a row to choose a record." : result.reason === "parent_unavailable" ? "Waiting on data this depends on." : "Nothing to show yet.";
    return <p className="rounded-lg border border-line px-4 py-6 text-center text-sm text-fg-3">{text}</p>;
  }
  if (result.status === "unavailable") {
    return <div className="flex flex-col items-start gap-2 rounded-lg border border-line px-4 py-4 text-sm" role="status">
      <p className="font-medium text-fg">{result.reason === "needs_sign_in" ? `Sign in to ${connection ?? "this connection"} to see this.` : "Not available to you."}</p>
      <p className="text-fg-3">{result.message}</p>
      {result.reason === "needs_sign_in" && openIntegrations && mode === "live" && <button type="button" className="btn h-7" onClick={openIntegrations}>Open Integrations</button>}
    </div>;
  }
  return <div className="rounded-lg bg-bad-soft px-4 py-3 text-sm" role="alert">
    <p className="font-medium text-bad">The server couldn’t load this.</p>
    <p className="mt-0.5 text-fg-2">{result.message}{result.fields?.length ? ` (fields: ${result.fields.join(", ")})` : ""}</p>
  </div>;
}

/** "Describe it" prompt under an unbound placeholder. Edit offers Ask; Preview and Live explain. */
export function AskHint({ host, componentId, noun, sample, children }: {
  host: Pick<PageHost, "mode" | "onAsk">; componentId: ComponentId; noun: string; sample?: boolean; children?: ReactNode;
}) {
  const ask = host.mode === "edit" && host.onAsk;
  return <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-0.5 text-xs text-fg-3">
    {children}
    {ask ? <>
      <span>Not connected to data yet{sample ? " · showing sample data" : ""}.</span>
      <button type="button" className="font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg"
        onClick={(e) => { e.stopPropagation(); host.onAsk?.(componentId); }}>Ask to connect it</button>
    </> : <span>This {noun} isn’t connected to data yet{sample ? " · sample data" : ""}.</span>}
  </div>;
}
