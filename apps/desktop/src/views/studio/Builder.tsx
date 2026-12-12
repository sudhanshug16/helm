import { useEffect, useRef, useState } from "react";
import { ArrowUp, FileText, Sparkles, TriangleAlert, X } from "lucide-react";
import {
  type AppDoc,
  checkProposalScope,
  type ComponentId,
  type PageId,
  type StudioConnectionMetadata,
  type StudioOp,
  type StudioProposal,
  type StudioSuggestAnchor,
  type StudioTableComponent,
} from "@helm/protocol";
import { cx, Kbd, Spinner } from "../../components/ui";
import type { StudioApi } from "./api";
import { ComponentConfigure, type ConfigureContext, PageConfigure } from "./Configure";
import { COMPONENT_LABEL, componentTitle, fieldLabel, pageOf } from "./model";
import { componentIcon } from "./PageView";

/**
 * The Builder popover, anchored to one component (or a page). Two tabs, both always one click away:
 *
 * - **Ask** sends a prompt to `studio.suggest` scoped to the anchor, with only the App document and the
 *   connection metadata the author discovered (never rows). The proposal is previewed as plain-language
 *   changes; nothing applies until the author presses Apply, which saves the same typed ops.
 * - **Configure** edits the same thing by hand and works without any model.
 */

export type BuilderTab = "ask" | "configure";
export type BuilderAnchor = { kind: "component"; componentId: ComponentId } | { kind: "page"; pageId: PageId };

type AskState =
  | { phase: "idle" }
  | { phase: "asking"; prompt: string }
  | { phase: "proposal"; prompt: string; proposal: StudioProposal }
  | { phase: "error"; prompt: string; message: string };

export function Builder({ ctx, api, anchor, tab, onTab, onClose, metadata, baseRevision, pending, sheet, initialAsk }: {
  ctx: ConfigureContext;
  api: StudioApi;
  anchor: BuilderAnchor;
  tab: BuilderTab;
  onTab(tab: BuilderTab): void;
  onClose(): void;
  /** Metadata sent with a suggestion: what the author explicitly discovered (plus sample fields). */
  metadata: readonly StudioConnectionMetadata[];
  /** Last confirmed draft revision and unsaved edits; a proposal applies only on the revision it was made for. */
  baseRevision: number;
  pending: number;
  /** Narrow layouts dock the Builder as a bottom sheet. */
  sheet?: boolean;
  /** Test / harness seed for the Ask tab. */
  initialAsk?: AskState;
}) {
  const { doc } = ctx;
  const component = anchor.kind === "component" ? doc.components[anchor.componentId] : undefined;
  const pageId = anchor.kind === "page" ? anchor.pageId : pageOf(doc, anchor.componentId);
  const page = pageId ? doc.pages[pageId] : undefined;
  const Icon = component ? componentIcon(component.type) : FileText;
  const noun = component ? COMPONENT_LABEL[component.type].toLowerCase() : "page";
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && ref.current?.contains(document.activeElement)) { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  if (anchor.kind === "component" && !component) return null;
  const title = component ? COMPONENT_LABEL[component.type] : page?.name ?? "Page";
  const named = anchor.kind === "component" ? componentTitle(doc, anchor.componentId) : "";
  const chipDetail = component ? (named && named !== title ? named : page?.name ?? "") : "Page";

  return <div ref={ref} role="dialog" aria-label={`Builder for ${title}`} data-studio-builder onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
    className={cx("flex flex-col overflow-hidden border border-line-2 bg-raised text-fg shadow-pop",
      sheet ? "max-h-[72%] w-full rounded-t-2xl rounded-b-none animate-rise-in" : "max-h-[min(560px,70vh)] w-[380px] max-w-[calc(100vw-48px)] rounded-2xl animate-pop-in")}>
    <header className="flex h-[42px] shrink-0 items-center gap-2 border-b border-line pr-1.5 pl-2.5">
      <span className="inline-flex h-[26px] min-w-0 items-center gap-1.5 rounded-lg bg-field pr-2 pl-1 text-xs shadow-[inset_0_0_0_1px_var(--c-line)]">
        <span className="grid size-[18px] shrink-0 place-items-center rounded-[5px] bg-info-soft text-info"><Icon size={11} /></span>
        <b className="font-semibold">{title}</b>
        <span className="truncate text-fg-2">· {chipDetail}</span>
      </span>
      <div role="tablist" aria-label="Builder" className="ml-auto inline-flex gap-0.5">
        {(["ask", "configure"] as const).map((t) => <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => onTab(t)}
          className={cx("h-[26px] rounded-[7px] px-2 text-xs font-medium", tab === t ? "bg-active text-fg" : "text-fg-2 hover:bg-field hover:text-fg")}>
          {t === "ask" ? "Ask" : anchor.kind === "page" ? "Settings" : "Configure"}
        </button>)}
      </div>
      <button type="button" className="icon-btn size-7" aria-label="Close Builder" onClick={onClose}><X size={14} /></button>
    </header>
    {tab === "configure"
      ? <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {anchor.kind === "component" ? <ComponentConfigure ctx={ctx} componentId={anchor.componentId} /> : <PageConfigure ctx={ctx} pageId={anchor.pageId} onDeleted={onClose} />}
      </div>
      : <Ask ctx={ctx} api={api} anchor={anchor} noun={noun} metadata={metadata} baseRevision={baseRevision} pending={pending}
        onConfigure={() => onTab("configure")} {...(initialAsk ? { initial: initialAsk } : {})} />}
  </div>;
}

function suggestionsFor(doc: AppDoc, anchor: BuilderAnchor): string[] {
  if (anchor.kind === "page") return ["Add a table of records", "Add a short intro at the top"];
  const c = doc.components[anchor.componentId];
  if (!c) return [];
  if (c.type === "table") {
    if (!c.query) return [];
    return [c.rowLink ? "Add a row button to a detail page" : "Open a detail page when a row is clicked", "Let people filter by status", "Sort newest first"];
  }
  if (c.type === "filters") return ["Add a search box", "Only filter by status"];
  if (c.type === "text") return ["Make it a short heading", "Explain what people do on this page"];
  if (c.type === "detail") return ["Show contact fields", "Use the name as the title"];
  return ["Point it at Home"];
}

function Ask({ ctx, api, anchor, noun, metadata, baseRevision, pending, onConfigure, initial }: {
  ctx: ConfigureContext; api: StudioApi; anchor: BuilderAnchor; noun: string; metadata: readonly StudioConnectionMetadata[];
  baseRevision: number; pending: number; onConfigure(): void; initial?: AskState;
}) {
  const { doc } = ctx;
  const component = anchor.kind === "component" ? doc.components[anchor.componentId] : undefined;
  const unbound = component?.type === "table" ? !component.query : component?.type === "detail" ? !component.query : false;
  const [prompt, setPrompt] = useState("");
  const [state, setState] = useState<AskState>(initial ?? { phase: "idle" });
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { input.current?.focus(); return () => abort.current?.abort(); }, []);

  const send = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || state.phase === "asking") return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setState({ phase: "asking", prompt: trimmed });
    const protocolAnchor: StudioSuggestAnchor = anchor.kind === "component" ? { kind: "component", componentId: anchor.componentId } : { kind: "page", pageId: anchor.pageId };
    try {
      const { proposal } = await api.suggest({ appId: doc.id, baseRevision, anchor: protocolAnchor, prompt: trimmed, metadata: metadata.slice(0, 10) as StudioConnectionMetadata[] }, controller.signal);
      if (controller.signal.aborted) return;
      setState({ phase: "proposal", prompt: trimmed, proposal });
      setPrompt("");
    } catch (error) {
      if (controller.signal.aborted) return;
      setState({ phase: "error", prompt: trimmed, message: error instanceof Error ? error.message : String(error) });
    }
  };

  const proposal = state.phase === "proposal" ? state.proposal : undefined;
  const scope = proposal ? checkProposalScope(doc, proposal.anchor, proposal.ops) : undefined;
  const stale = proposal && (proposal.baseRevision !== baseRevision || pending > 0);
  const blocking = proposal?.issues.filter((i) => i.severity === "error") ?? [];
  const canApply = !!proposal && proposal.ops.length > 0 && !stale && scope?.ok && blocking.length === 0;

  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="min-h-0 flex-1 overflow-y-auto">
      {state.phase === "asking" && <div className="flex items-center gap-2 px-3.5 pt-3 text-[12.5px]" role="status">
        <Spinner size={13} /><span className="text-shimmer">Builder is drafting a change to this {noun}…</span>
        <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-xs" onClick={() => { abort.current?.abort(); setState({ phase: "idle" }); setPrompt(state.prompt); }}>Stop</button>
      </div>}
      {state.phase === "error" && <div className="mx-3 mt-3 rounded-lg bg-bad-soft px-3 py-2 text-[12.5px]" role="alert">
        <p className="font-medium text-bad">Builder couldn’t suggest a change.</p>
        <p className="mt-0.5 text-fg-2">{state.message}</p>
        <div className="mt-2 flex gap-1.5">
          <button type="button" className="btn h-6 px-2 text-xs" onClick={() => void send(state.prompt)}>Try again</button>
          <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={onConfigure}>Configure manually</button>
        </div>
      </div>}
      {proposal && <div className="flex flex-col gap-2 px-3.5 pt-3 pb-1">
        <p className="text-2xs text-fg-3">“{state.phase === "proposal" ? state.prompt : ""}”</p>
        <p className="text-[12.5px] leading-[18px] text-fg">{proposal.summary}</p>
        <div>
          <h4 className="section-title pb-1">Changes</h4>
          {proposal.ops.length === 0 ? <p className="text-xs text-fg-3">No changes proposed.</p>
            : <ul className="flex flex-col gap-1">{proposal.ops.map((op, i) => {
              const outside = scope?.outOfScope.some((o) => o.opIndex === i);
              return <li key={i} className={cx("flex items-start gap-1.5 text-[12.5px]", outside && "text-warn")}>
                <span aria-hidden className={cx("mt-[7px] size-1 shrink-0 rounded-full", outside ? "bg-warn" : "bg-fg-3")} />{describeChange(doc, op)}
              </li>;
            })}</ul>}
        </div>
        {proposal.issues.length > 0 && <ul className="flex flex-col gap-1">
          {proposal.issues.slice(0, 6).map((issue, i) => <li key={i} className={cx("flex items-start gap-1.5 text-xs", issue.severity === "warning" ? "text-fg-3" : "text-warn")}>
            <TriangleAlert size={12} className="mt-0.5 shrink-0" />{issue.message}
          </li>)}
        </ul>}
        {scope && !scope.ok && <p className="text-xs text-warn" role="alert">This suggestion reaches outside the selected {noun}, so it can’t be applied here.</p>}
        {stale && <p className="text-xs text-warn" role="alert">The App changed since this suggestion was made. Ask again to get one for the current draft.</p>}
        <div className="flex gap-1.5 pt-1 pb-1">
          <button type="button" className="btn btn-primary h-7" disabled={!canApply} onClick={() => {
            if (proposal && ctx.apply(proposal.ops, proposal.summary.split("\n")[0]?.slice(0, 120) || "Builder change")) setState({ phase: "idle" });
          }}>Apply</button>
          <button type="button" className="btn h-7" onClick={() => setState({ phase: "idle" })}>Cancel</button>
          {stale && <button type="button" className="btn btn-ghost h-7" onClick={() => void send(state.phase === "proposal" ? state.prompt : "")}>Ask again</button>}
        </div>
      </div>}
    </div>
    {state.phase !== "asking" && !proposal && <>
      <form className="flex flex-col gap-2 px-3 pt-2.5 pb-1" onSubmit={(e) => { e.preventDefault(); void send(prompt); }}>
        <textarea ref={input} rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label={`Ask Builder about this ${noun}`}
          placeholder={unbound ? `Describe what this ${noun} should show…` : `Ask for a change to this ${noun}…`}
          className="max-h-[120px] min-h-[44px] w-full resize-none border-0 bg-transparent px-0.5 py-0.5 text-[13.5px] leading-5 text-fg outline-none placeholder:text-fg-3"
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(prompt); } }} />
        {suggestionsFor(doc, anchor).length > 0 && !prompt && <div className="flex flex-wrap gap-1.5">
          {suggestionsFor(doc, anchor).map((s) => <button key={s} type="button" onClick={() => { setPrompt(s); input.current?.focus(); }}
            className="inline-flex h-6 items-center rounded-full bg-field px-2.5 text-[11.5px] text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)] hover:bg-active hover:text-fg">{s}</button>)}
        </div>}
      </form>
      <div className="flex items-center gap-2 px-3 pb-2.5">
        <span className="min-w-0 flex-1 truncate text-2xs text-fg-3" title="Builder sees this App’s design and the fields you discovered. It never sees rows.">
          <Sparkles size={10} className="mr-1 inline" />Scoped to this {noun} · design and fields only, never rows
        </span>
        <Kbd>↵</Kbd>
        <button type="button" className="grid size-7 shrink-0 place-items-center rounded-full bg-primary text-primary-ink disabled:opacity-35" aria-label="Send to Builder"
          disabled={!prompt.trim()} onClick={() => void send(prompt)}><ArrowUp size={14} /></button>
      </div>
    </>}
    {proposal && <div className="h-1" />}
  </div>;
}

/** Plain-language line for one proposed op. */
export function describeChange(doc: AppDoc, op: StudioOp): string {
  const page = (id: PageId) => `“${doc.pages[id]?.name ?? "new page"}”`;
  const comp = (id: ComponentId) => doc.components[id] ? `${COMPONENT_LABEL[doc.components[id]!.type].toLowerCase()} “${componentTitle(doc, id)}”` : "component";
  switch (op.op) {
    case "setApp": return op.name ? `Rename the App to “${op.name}”` : "Update the App description";
    case "addPage": return `Add page “${op.name}”${op.params ? ` (takes ${Object.keys(op.params).join(", ")})` : ""}`;
    case "updatePage": return op.name ? `Rename page ${page(op.pageId)} to “${op.name}”` : `Change page ${page(op.pageId)} settings`;
    case "removePage": return `Delete page ${page(op.pageId)}`;
    case "setHome": return `Make ${page(op.pageId)} Home`;
    case "addComponent": return `Add a ${COMPONENT_LABEL[op.component.type].toLowerCase()} to ${page(op.pageId)}`;
    case "moveComponent": return `Move ${comp(op.componentId)} to position ${op.index + 1}`;
    case "removeComponent": return `Remove ${comp(op.componentId)}`;
    case "removeQuery": return `Stop loading ${doc.queries[op.queryId]?.resource ?? "data"}`;
    case "upsertQuery": {
      const before = doc.queries[op.queryId];
      if (!before) return `Load ${fieldLabel(op.query.resource).toLowerCase()} (${op.query.kind === "aggregate" ? "grouped counts" : op.query.kind === "get" ? "one record" : op.query.kind === "lookup" ? "matching rows" : "a list"}) from ${op.query.connection}`;
      const changes: string[] = [];
      if (before.connection !== op.query.connection) changes.push(`connection → ${op.query.connection}`);
      if (before.resource !== op.query.resource) changes.push(`resource → ${op.query.resource}`);
      if (JSON.stringify("filters" in before ? before.filters : undefined) !== JSON.stringify("filters" in op.query ? op.query.filters : undefined)) changes.push("filters");
      if (JSON.stringify("sort" in before ? before.sort : undefined) !== JSON.stringify("sort" in op.query ? op.query.sort : undefined)) changes.push("sort");
      if (JSON.stringify("fields" in before ? before.fields : undefined) !== JSON.stringify("fields" in op.query ? op.query.fields : undefined)) changes.push("fields loaded");
      return `Change how ${fieldLabel(op.query.resource).toLowerCase()} loads${changes.length ? `: ${changes.join(", ")}` : ""}`;
    }
    case "updateComponent": {
      const before = doc.components[op.componentId];
      if (before?.type === "table" && op.component.type === "table") {
        const after = op.component as StudioTableComponent;
        const added = after.columns.filter((c) => !before.columns.some((b) => b.field === c.field && b.from === c.from)).map((c) => c.label);
        const removed = before.columns.filter((b) => !after.columns.some((c) => c.field === b.field && c.from === b.from)).map((c) => c.label);
        const parts: string[] = [];
        if (added.length) parts.push(`add ${added.join(", ")}`);
        if (removed.length) parts.push(`remove ${removed.join(", ")}`);
        if (JSON.stringify(before.rowLink) !== JSON.stringify(after.rowLink)) parts.push(after.rowLink ? "change where rows open" : "rows open nothing");
        if (JSON.stringify(before.rowButtons) !== JSON.stringify(after.rowButtons)) parts.push("row buttons");
        if (!before.query && after.query) parts.push("bind it to data");
        if (before.title !== after.title && after.title) parts.push(`title “${after.title}”`);
        return `Update ${comp(op.componentId)}${parts.length ? `: ${parts.join("; ")}` : ""}`;
      }
      if (before?.type === "text" && op.component.type === "text") return `Rewrite ${comp(op.componentId)}`;
      return `Update ${comp(op.componentId)}`;
    }
  }
}

export type { AskState };
