import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, CircleDot, Database, FileText, History, RefreshCw, Rocket, RotateCcw, TriangleAlert } from "lucide-react";
import {
  type AppDoc,
  type McpServerConfig,
  type PageId,
  type StudioConnectionMetadata,
  type StudioHistoryEntry,
  type StudioIssue,
  type StudioPublishResult,
  type StudioValidateContext,
  validateApp,
} from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import type { StudioApi } from "./api";
import { relative } from "./Configure";
import type { DraftController, DraftState } from "./draft";
import { disconnectedPages, rebindOps, SAMPLE_CONNECTION_ISSUE, sortIssues } from "./model";
import { STUDIO_SAMPLE_CONNECTION, studioConnections, studioSampleMetadata, usesSampleConnection } from "./starters";

/** Plain description of a connection's state on this pod. */
export function connectionState(connection: string, servers: readonly McpServerConfig[]): { label: string; usable: boolean; tone: "ok" | "warn" | "quiet" } {
  if (connection === STUDIO_SAMPLE_CONNECTION) return { label: "Sample data · offline", usable: false, tone: "warn" };
  const server = servers.find((s) => s.id === connection);
  if (!server) return { label: "Not registered on this pod", usable: false, tone: "warn" };
  if (!server.enabled) return { label: "Disabled in Integrations", usable: false, tone: "warn" };
  return { label: server.transport === "http" ? "Remote MCP server" : "Local MCP server", usable: true, tone: "ok" };
}

function ServerPicker({ servers, value, onChange, label }: { servers: readonly McpServerConfig[]; value: string; onChange(id: string): void; label: string }) {
  const enabled = servers.filter((s) => s.enabled);
  return <select aria-label={label} className="field h-7 w-auto min-w-[160px] text-sm" value={value} onChange={(e) => onChange(e.target.value)}>
    <option value="">{enabled.length ? "Choose an MCP server…" : "No enabled MCP servers"}</option>
    {enabled.map((s) => <option key={s.id} value={s.id}>{s.name || s.id}</option>)}
  </select>;
}

/** Rebind the App's sample or missing connection to a real server, then discover its fields. */
function Rebind({ controller, state, from, servers, discover }: { controller: DraftController; state: DraftState; from: string; servers: readonly McpServerConfig[]; discover(connection: string): void }) {
  const [choice, setChoice] = useState("");
  return <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
    <ServerPicker servers={servers} value={choice} onChange={setChoice} label={`Replace ${from}`} />
    <button type="button" className="btn h-7" disabled={!choice} onClick={() => {
      const ops = rebindOps(state.draft, choice, from);
      if (ops.length && controller.apply(ops, `Read data from ${choice}`)) discover(choice);
    }}>Use this server</button>
    {servers.filter((s) => s.enabled).length === 0 && <span className="text-xs text-fg-3">Register one in Settings → Integrations → MCP servers.</span>}
  </div>;
}

export function PublishDialog({ controller, state, metadata, servers, appsContext, sites, discover, discovering, onGoTo, onOpenLive, onClose, initialResult }: {
  controller: DraftController;
  state: DraftState;
  metadata: Readonly<Record<string, StudioConnectionMetadata | null>>;
  servers: readonly McpServerConfig[];
  appsContext?: StudioValidateContext["apps"];
  sites: readonly string[];
  discover(connection: string): void;
  discovering: ReadonlySet<string>;
  onGoTo(issue: StudioIssue): void;
  onOpenLive(): void;
  onClose(): void;
  initialResult?: StudioPublishResult;
}) {
  const doc = state.draft;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<StudioPublishResult | { ok: false; reason: "error"; message: string } | undefined>(initialResult);
  const connections = studioConnections(doc);
  const local = useMemo(() => {
    const metas = connections.map((c) => (c === STUDIO_SAMPLE_CONNECTION ? studioSampleMetadata(c) : metadata[c])).filter((m): m is StudioConnectionMetadata => !!m);
    const validation = validateApp(doc, { metadata: metas, requireMetadata: true, ...(appsContext ? { apps: appsContext } : {}), sites });
    const issues = validation.issues.filter((i) => !(i.code === "metadata_missing" && i.message.includes(`"${STUDIO_SAMPLE_CONNECTION}"`)));
    return { issues: usesSampleConnection(doc) ? [SAMPLE_CONNECTION_ISSUE, ...issues] : issues, disconnected: validation.disconnectedPageIds };
  }, [doc, metadata, appsContext, sites]);
  const blockers = sortIssues(local.issues.filter((i) => i.severity !== "warning"));
  const warnings = local.issues.filter((i) => i.severity === "warning");
  const missingMeta = connections.filter((c) => c !== STUDIO_SAMPLE_CONNECTION && !metadata[c] && connectionState(c, servers).usable);
  const badConnections = connections.filter((c) => c !== STUDIO_SAMPLE_CONNECTION && !connectionState(c, servers).usable);
  const nothing = Object.keys(doc.components).length === 0;
  const canPublish = blockers.length === 0 && !busy && state.pending === 0 && !state.offline && !nothing;

  const publish = async () => {
    setBusy(true);
    const r = await controller.publish();
    setResult(r);
    setBusy(false);
  };

  if (result?.ok) {
    return <Modal title="Published" description={`Live now runs revision ${result.summary.publishedRevision}.`} onClose={onClose} width={480}>
      <div className="flex flex-col gap-3">
        <p className="flex items-center gap-2 text-sm text-fg"><span className="grid size-6 place-items-center rounded-full bg-ok-soft text-ok"><Check size={14} /></span>
          Your draft keeps going separately. Live changes only when you publish again.</p>
        {result.disconnectedPageIds.length > 0 && <IssueList title="Pages nobody can reach yet" tone="warn" issues={result.disconnectedPageIds.map((pageId) => ({
          severity: "warning", code: "disconnected_page", message: `No link from Home reaches “${result.published.pages[pageId]?.name ?? pageId}”.`, path: `pages.${pageId}`, pageId,
        }))} onGoTo={(i) => { onGoTo(i); onClose(); }} />}
        {result.issues.filter((i) => i.code !== "disconnected_page").length > 0 && <IssueList title="Heads up" tone="quiet" issues={result.issues.filter((i) => i.code !== "disconnected_page")} onGoTo={(i) => { onGoTo(i); onClose(); }} />}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn" onClick={onClose}>Keep editing</button>
          <button type="button" className="btn btn-primary" onClick={() => { onOpenLive(); onClose(); }}>Open Live</button>
        </div>
      </div>
    </Modal>;
  }

  return <Modal title={`Publish ${doc.name}`} description={`Promotes draft revision ${doc.revision} to the version Live runs. Your draft stays editable.`} onClose={onClose} width={520}>
    <div className="flex flex-col gap-3">
      {nothing && <p className="text-sm text-fg-3">Add something to the App before publishing.</p>}
      {usesSampleConnection(doc) && <div className="rounded-lg bg-warn-soft px-3 py-2.5 text-sm">
        <p className="flex items-center gap-1.5 font-medium text-warn"><Database size={14} /> Runs on sample data</p>
        <p className="mt-0.5 text-fg-2">Choose the MCP server this App reads. Every query and action moves to it; layout and links stay the same.</p>
        <Rebind controller={controller} state={state} from={STUDIO_SAMPLE_CONNECTION} servers={servers} discover={discover} />
      </div>}
      {badConnections.map((c) => <div key={c} className="rounded-lg bg-warn-soft px-3 py-2.5 text-sm">
        <p className="font-medium text-warn">“{c}”: {connectionState(c, servers).label}</p>
        <Rebind controller={controller} state={state} from={c} servers={servers} discover={discover} />
      </div>)}
      {missingMeta.map((c) => <div key={c} className="flex flex-wrap items-center gap-2 rounded-lg bg-field px-3 py-2 text-sm shadow-[inset_0_0_0_1px_var(--c-line)]">
        <span className="min-w-0 flex-1">Discover fields on <b className="font-medium">{servers.find((s) => s.id === c)?.name || c}</b> so Publish can check them.</span>
        <button type="button" className="btn h-7" disabled={discovering.has(c)} onClick={() => discover(c)}>{discovering.has(c) ? <Spinner size={12} /> : <RefreshCw size={12} />} Discover fields</button>
      </div>)}
      {blockers.filter((i) => i.code !== "sample_connection" && i.code !== "metadata_missing").length > 0 &&
        <IssueList title="Fix before publishing" tone="bad" issues={blockers.filter((i) => i.code !== "sample_connection" && i.code !== "metadata_missing")} onGoTo={(i) => { onGoTo(i); onClose(); }} />}
      {warnings.length > 0 && <IssueList title={local.disconnected.length ? "Heads up · unreachable pages publish too" : "Heads up"} tone="warn" issues={warnings} onGoTo={(i) => { onGoTo(i); onClose(); }} />}
      {result && !result.ok && <div className="rounded-lg bg-bad-soft px-3 py-2 text-sm" role="alert">
        <p className="font-medium text-bad">{result.reason === "blocked" ? "Publish was blocked." : "Couldn’t publish."}</p>
        <p className="mt-0.5 text-fg-2">{result.message}</p>
        {result.reason === "blocked" && result.issues.length > 0 && <IssueList title="Reported by helmd" tone="bad" issues={result.issues} onGoTo={(i) => { onGoTo(i); onClose(); }} />}
      </div>}
      {blockers.length === 0 && !nothing && !result && <p className="flex items-center gap-1.5 text-sm text-fg-2"><Check size={14} className="text-ok" /> Ready. Publish re-checks fields against the live connection.</p>}
      <div className="flex items-center justify-end gap-2 pt-1">
        {state.pending > 0 && <span className="mr-auto text-xs text-fg-3">Saving your last change…</span>}
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn btn-primary" disabled={!canPublish} onClick={() => void publish()}>
          {busy ? <Spinner size={12} className="text-primary-ink" /> : <Rocket size={13} />} Publish revision {doc.revision}
        </button>
      </div>
    </div>
  </Modal>;
}

function IssueList({ title, issues, tone, onGoTo }: { title: string; issues: readonly StudioIssue[]; tone: "bad" | "warn" | "quiet"; onGoTo(issue: StudioIssue): void }) {
  return <section>
    <h3 className="section-title pb-1.5">{title}</h3>
    <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-lg shadow-[inset_0_0_0_1px_var(--c-line)]">
      {issues.slice(0, 12).map((issue, i) => <li key={`${issue.path}-${i}`} className="flex items-start gap-2 px-3 py-2 text-[12.5px]">
        <TriangleAlert size={13} className={cx("mt-0.5 shrink-0", tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : "text-fg-3")} />
        <span className="min-w-0 flex-1 text-fg">{issue.message}</span>
        {(issue.componentId || issue.pageId) && <button type="button" className="btn btn-ghost -my-0.5 h-6 px-2 text-xs" onClick={() => onGoTo(issue)}>Show</button>}
      </li>)}
      {issues.length > 12 && <li className="px-3 py-2 text-xs text-fg-3">and {issues.length - 12} more</li>}
    </ul>
  </section>;
}

const HISTORY_LABEL: Record<StudioHistoryEntry["kind"], string> = { create: "Created", save: "Saved", restore: "Restored", publish: "Published" };

export function HistoryDialog({ api, controller, state, onClose, initialItems }: {
  api: StudioApi; controller: DraftController; state: DraftState; onClose(): void; initialItems?: StudioHistoryEntry[];
}) {
  const [items, setItems] = useState<StudioHistoryEntry[] | undefined>(initialItems);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<number>();
  const now = Date.now();
  const load = () => {
    setError(undefined);
    api.history(state.confirmed.id, 100).then(({ items: list }) => setItems(list), (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(() => { if (!initialItems) load(); }, []);
  const published = state.summary.publishedRevision;
  return <Modal title="History" description="Every save is a revision. Restoring saves that content as a new revision, so nothing is lost." onClose={onClose} width={520}>
    {error ? <div className="flex flex-col items-start gap-2 text-sm"><p className="text-bad">Couldn’t load history: {error}</p><button type="button" className="btn" onClick={load}>Retry</button></div>
      : !items ? <div className="flex items-center gap-2 py-6 text-sm text-fg-3"><Spinner /> Loading history…</div>
      : items.length === 0 ? <p className="py-6 text-sm text-fg-3">No history yet.</p>
      : <ol className="flex flex-col">
        {items.map((entry, i) => {
          const current = entry.kind !== "publish" && entry.revision === state.confirmed.revision && i === items.findIndex((e) => e.kind !== "publish");
          return <li key={`${entry.revision}-${entry.kind}-${i}`} className="grid grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-2.5 border-b border-line py-2.5 last:border-b-0">
            <span className={cx("mt-0.5 grid size-[18px] place-items-center rounded-full", entry.kind === "publish" ? "bg-ok-soft text-ok" : "bg-active text-fg-3")}>
              {entry.kind === "publish" ? <Rocket size={10} /> : entry.kind === "restore" ? <RotateCcw size={10} /> : <CircleDot size={10} />}
            </span>
            <div className="min-w-0">
              <p className="text-[12.5px] text-fg">
                <b className="font-medium">{HISTORY_LABEL[entry.kind]}</b>
                {entry.kind === "restore" && entry.restoredFrom !== undefined ? ` revision ${entry.restoredFrom}` : ""}
                <span className="text-fg-3"> · r{entry.revision} · {relative(entry.at, now)}</span>
                {current && <span className="ml-1.5 pill">Current draft</span>}
                {entry.kind === "publish" && entry.revision === published && <span className="ml-1.5 pill pill-ok">Live</span>}
              </p>
              {entry.summary && <p className="mt-0.5 truncate text-xs text-fg-2">{entry.summary}</p>}
            </div>
            {!current && entry.kind !== "publish" && <button type="button" className="btn h-6 px-2 text-xs" disabled={busy !== undefined}
              onClick={async () => { setBusy(entry.revision); const ok = await controller.restore(entry.revision); setBusy(undefined); if (ok) onClose(); }}>
              {busy === entry.revision ? <Spinner size={11} /> : <History size={11} />} Restore
            </button>}
          </li>;
        })}
      </ol>}
  </Modal>;
}

export function DataDialog({ controller, state, servers, metadata, metadataErrors, discover, discovering, onClose }: {
  controller: DraftController; state: DraftState; servers: readonly McpServerConfig[];
  metadata: Readonly<Record<string, StudioConnectionMetadata | null>>; metadataErrors: Readonly<Record<string, string>>;
  discover(connection: string): void; discovering: ReadonlySet<string>; onClose(): void;
}) {
  const used = studioConnections(state.draft);
  const now = Date.now();
  const others = servers.filter((s) => !used.includes(s.id));
  return <Modal title="Data connections" description="Apps read MCP servers registered on this pod, with each viewer’s own access. Discovering fields reads tools and schema only, never records." onClose={onClose} width={540}>
    <div className="flex flex-col gap-3">
      {used.length === 0 && <p className="text-sm text-fg-3">This App doesn’t read any data yet. Add a table and choose a connection in its Configure tab, or discover a server’s fields below first.</p>}
      {used.map((c) => {
        const status = connectionState(c, servers);
        const meta = c === STUDIO_SAMPLE_CONNECTION ? studioSampleMetadata(c) : metadata[c];
        const server = servers.find((s) => s.id === c);
        return <section key={c} className="rounded-lg px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--c-line)]">
          <div className="flex flex-wrap items-center gap-2">
            <Database size={14} className="text-fg-3" />
            <b className="text-sm font-medium text-fg">{c === STUDIO_SAMPLE_CONNECTION ? "Sample data" : server?.name || c}</b>
            <span className={cx("pill", status.tone === "ok" ? "pill-ok" : status.tone === "warn" ? "pill-warn" : "")}>{status.label}</span>
            {c !== STUDIO_SAMPLE_CONNECTION && status.usable && <button type="button" className="btn ml-auto h-6 px-2 text-xs" disabled={discovering.has(c)} onClick={() => discover(c)}>
              {discovering.has(c) ? <Spinner size={11} /> : <RefreshCw size={11} />} {meta ? "Refresh fields" : "Discover fields"}
            </button>}
          </div>
          <p className="mt-1 text-xs text-fg-3">
            {c === STUDIO_SAMPLE_CONNECTION ? "Invented rows for building offline. Choose a real server to publish."
              : metadataErrors[c] ? <span className="text-bad">{metadataErrors[c]}</span>
              : meta ? `${meta.resources.length} resources and ${meta.tools.length} tools · discovered ${relative(meta.fetchedAt, now)}`
              : "Fields not discovered yet."}
          </p>
          {(c === STUDIO_SAMPLE_CONNECTION || !status.usable || used.length === 1) && <div className="mt-1">
            <p className="text-2xs text-fg-3">{c === STUDIO_SAMPLE_CONNECTION || !status.usable ? "Move this App to:" : "Switch this App to another server:"}</p>
            <Rebind controller={controller} state={state} from={c} servers={servers.filter((s) => s.id !== c)} discover={discover} />
          </div>}
        </section>;
      })}
      {others.length > 0 && <section>
        <h3 className="section-title pb-1.5">Other servers on this pod</h3>
        <ul className="flex flex-col divide-y divide-line rounded-lg shadow-[inset_0_0_0_1px_var(--c-line)]">
          {others.map((s) => <li key={s.id} className="flex items-center gap-2 px-3 py-2 text-[12.5px]">
            <span className="min-w-0 flex-1 truncate text-fg">{s.name || s.id}{!s.enabled && <span className="text-fg-3"> · disabled</span>}</span>
            <span className="text-2xs text-fg-3">{metadata[s.id] ? `${metadata[s.id]?.resources.length} resources` : metadataErrors[s.id] ? "discovery failed" : ""}</span>
            {s.enabled && <button type="button" className="btn h-6 px-2 text-xs" disabled={discovering.has(s.id)} onClick={() => discover(s.id)}>
              {discovering.has(s.id) ? <Spinner size={11} /> : <RefreshCw size={11} />} {metadata[s.id] ? "Refresh" : "Discover"}
            </button>}
          </li>)}
        </ul>
      </section>}
      {servers.length === 0 && <p className="text-xs text-fg-3">No MCP servers are registered on this pod. Add one in Settings → Integrations → MCP servers.</p>}
      <div className="flex justify-end pt-1"><button type="button" className="btn" onClick={onClose}>Done</button></div>
    </div>
  </Modal>;
}

/** A small anchored menu (page picker, More). Closes on outside click and Escape; arrow keys move focus. */
export function MenuButton({ label, button, children, align = "left", width = 300, className, buttonClassName, open: controlledOpen, onOpenChange }: {
  label: string; button: ReactNode; children: (close: () => void) => ReactNode; align?: "left" | "right"; width?: number; className?: string; buttonClassName?: string;
  open?: boolean; onOpenChange?(open: boolean): void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => { setLocalOpen(next); onOpenChange?.(next); };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); ref.current?.querySelector<HTMLButtonElement>("button")?.focus(); } };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey, true); };
  }, [open]);
  return <div ref={ref} className={cx("relative", className)}>
    <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label={label} className={buttonClassName} onClick={() => setOpen(!open)}>{button}</button>
    {open && <div role="menu" aria-label={label} style={{ width: `min(${width}px, calc(100vw - 24px))` }}
      className={cx("absolute top-[calc(100%+6px)] z-50 rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in", align === "right" ? "right-0" : "left-0")}
      onKeyDown={(e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        const items = [...(e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])"))];
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
        next?.focus();
        e.preventDefault();
      }}>
      {children(() => setOpen(false))}
    </div>}
  </div>;
}

export function MenuItem({ icon, title, detail, meta, onClick, disabled, tone, current }: {
  icon?: ReactNode; title: ReactNode; detail?: ReactNode; meta?: ReactNode; onClick(): void; disabled?: boolean; tone?: "bad"; current?: boolean;
}) {
  return <button type="button" role="menuitem" disabled={disabled} aria-current={current || undefined} onClick={onClick}
    className={cx("flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] hover:bg-hover focus-visible:bg-hover focus-visible:outline-none disabled:opacity-45", tone === "bad" ? "text-bad" : "text-fg", current && "font-medium")}>
    {icon && <span className={cx("shrink-0", tone === "bad" ? "text-bad" : "text-fg-2")}>{icon}</span>}
    <span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{title}</span>{detail && <span className="text-2xs leading-[14px] font-normal text-fg-3">{detail}</span>}</span>
    {meta && <span className="ml-auto shrink-0 text-2xs text-fg-3">{meta}</span>}
  </button>;
}

export function MenuSection({ children }: { children: ReactNode }) {
  return <div className="section-title px-2 pt-1.5 pb-1">{children}</div>;
}

export const PageIcon = FileText;
export type { PageId, AppDoc };

/** Pages nobody can reach, for the page picker dot. */
export const unreachableCount = (doc: AppDoc) => disconnectedPages(doc).length;
