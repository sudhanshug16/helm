import { useEffect, useState, type KeyboardEvent } from "react";
import { Archive, ArchiveRestore, Brain, ChevronDown, ChevronRight, Pencil, Plus, Search, X } from "lucide-react";
import type { DiagnosticIssue, Matter, MatterAssociation, MatterDetail, MatterEvent } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, Modal, Pill, Spinner, useAction, ViewHeader } from "../components/ui";
import { useDraft } from "../lib/drafts";
import { dateTime, projectById, shortTime, textLabel } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";

/** Escape in the search field: clear it and drop focus. */
function clearOnEscape(clear: () => void) {
  return (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    clear();
    event.currentTarget.blur();
  };
}

const SOURCE_LABEL: Record<MatterEvent["sourceKind"], string> = {
  thread_message: "Conversation",
  event: "Inbound event",
  explicit_remember: "Asked to remember",
  user_ui: "You",
  migration: "Imported",
};

/** Newest activity first; archived Matters only when asked for. */
export function visibleMatters(matters: readonly Matter[], showArchived: boolean): Matter[] {
  return matters.filter((m) => showArchived || !m.archivedAt).sort((a, b) => b.lastOccurredAt.localeCompare(a.lastOccurredAt) || b.id.localeCompare(a.id));
}

function AssociationPill({ association }: { association: MatterAssociation }) {
  const project = useHelmStore((state) => association.entityType === "project" ? projectById(state.projects, association.entityId) : undefined);
  const thread = useHelmStore((state) => association.entityType === "thread" ? state.threads.find((t) => t.id === association.entityId) : undefined);
  const label = project?.name ?? (thread?.title || undefined) ?? association.entityId;
  return <Pill tone={association.state === "tentative" ? "quiet" : "info"} title={`${textLabel(association.entityType)} · ${association.state} (${textLabel(association.origin)})`}>
    {textLabel(association.entityType)}: {label}{association.state === "tentative" && "?"}
  </Pill>;
}

function Timeline({ events }: { events: MatterEvent[] }) {
  return <ol className="flex flex-col gap-3 border-l border-line pl-4" aria-label="Evidence timeline">
    {events.map((event) => <li key={event.id} className="relative">
      <span className="absolute top-1.5 -left-[21px] size-2 rounded-full bg-line-2" aria-hidden />
      <p className="flex items-center gap-2 text-2xs text-fg-3 tnum">
        <span>{dateTime(event.occurredAt)}</span><span>·</span><span>{SOURCE_LABEL[event.sourceKind] ?? textLabel(event.sourceKind)}</span>
        {event.action === "create" && <Pill>First</Pill>}
      </p>
      <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap text-fg-2">{event.body}</p>
      {event.justification && <p className="mt-1 text-2xs text-fg-3 italic">{event.justification}</p>}
    </li>)}
  </ol>;
}

function MatterCard({ matter, open, toggle, edit }: { matter: Matter; open: boolean; toggle: () => void; edit: (detail: MatterDetail) => void }) {
  const { call, notify } = useHelmStore(useShallow((state) => ({ call: state.call, notify: state.notify })));
  const [detail, setDetail] = useState<MatterDetail>();
  const load = useAction();
  const archive = useAction();
  // (Re)load the full timeline when opened or when the Matter changed underneath.
  useEffect(() => {
    if (!open) return;
    void load.run(async () => setDetail((await call("memory.matters.get", { id: matter.id })).matter));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, matter.id, matter.lockVersion, matter.eventCount, call]);
  const setArchived = (archived: boolean) => void archive.run(async () => {
    const { matter: next } = await call("memory.matters.archive", { id: matter.id, archived, expectedLockVersion: matter.lockVersion });
    useHelmStore.setState((state) => ({ matters: upsert(state.matters, next) }));
    notify(archived ? "Memory archived" : "Memory restored");
  });
  return <article data-matter={matter.id} className={cx("card overflow-hidden", matter.archivedAt && "opacity-70")}>
    <button type="button" className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-hover" aria-expanded={open} onClick={toggle}>
      {open ? <ChevronDown size={14} className="mt-1 shrink-0 text-fg-3" /> : <ChevronRight size={14} className="mt-1 shrink-0 text-fg-3" />}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-[14px] font-semibold text-fg">{matter.title}</span>
          {matter.archivedAt && <Pill>Archived</Pill>}
        </span>
        {matter.summary && <span className="mt-0.5 block text-sm text-fg-2">{matter.summary}</span>}
        {matter.associations.length > 0 && <span className="mt-2 flex flex-wrap gap-1.5">
          {matter.associations.map((a) => <AssociationPill key={a.id} association={a} />)}
        </span>}
      </span>
      <span className="shrink-0 text-right text-2xs text-fg-3 tnum">
        <span className="block">{shortTime(matter.lastOccurredAt)}</span>
        <span className="block">{matter.eventCount} {matter.eventCount === 1 ? "entry" : "entries"}</span>
      </span>
    </button>
    {open && <div className="flex flex-col gap-4 border-t border-line px-4 py-4">
      {detail ? <Timeline events={detail.events} /> : load.busy ? <Spinner size={14} /> : null}
      <div className="flex gap-2">
        <button type="button" className="btn h-7 text-xs" disabled={!detail} onClick={() => detail && edit(detail)}><Pencil size={12} /> Edit</button>
        {matter.archivedAt
          ? <button type="button" className="btn h-7 text-xs" disabled={archive.busy} onClick={() => setArchived(false)}><ArchiveRestore size={12} /> Restore</button>
          : <button type="button" className="btn h-7 text-xs" disabled={archive.busy} onClick={() => setArchived(true)}><Archive size={12} /> Archive</button>}
      </div>
    </div>}
  </article>;
}

/** Create (no `matter`) or edit (title / summary, optional appended note) a Matter. */
function MatterModal({ matter, close, onSaved }: { matter?: MatterDetail; close: () => void; onSaved: (m: MatterDetail) => void }) {
  const call = useHelmStore((state) => state.call);
  // Unsaved text is kept per Matter (and once for a new one): Cancel discards it, closing the dialog another way doesn't.
  const scope = matter ? `memory.edit.${matter.id}` : "memory";
  const [title, setTitle, clearTitle] = useDraft(`${scope}.title`, matter?.title);
  const [summary, setSummary, clearSummary] = useDraft(`${scope}.summary`, matter?.summary);
  const [note, setNote, clearNote] = useDraft(`${scope}.note`);
  const discard = () => { clearTitle(); clearSummary(); clearNote(); };
  const action = useAction();
  return <Modal title={matter ? "Edit memory" : "New memory"} width={480} onClose={close}
    description={matter ? "Evidence is never rewritten: a note is added to the timeline." : "Agents see the title and one-line summary in every conversation."}>
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      if (!title.trim()) return;
      void action.run(async () => {
        const result = matter
          ? await call("memory.matters.update", {
            id: matter.id, expectedLockVersion: matter.lockVersion,
            ...(title.trim() !== matter.title ? { title: title.trim() } : {}),
            ...(summary.trim() !== matter.summary ? { summary: summary.trim() } : {}),
            ...(note.trim() ? { note: note.trim() } : {}),
          })
          : await call("memory.matters.create", { title: title.trim(), summary: summary.trim(), ...(note.trim() ? { body: note.trim() } : {}) });
        useHelmStore.setState((state) => ({ matters: upsert(state.matters, result.matter) }));
        discard();
        onSaved(result.matter);
        close();
      });
    }}>
      <label className="label">Title
        <input autoFocus aria-label="Title" className="field" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Vendor payments" />
      </label>
      <label className="label">Summary
        <input aria-label="Summary" className="field" maxLength={500} value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="One line agents carry into context" />
      </label>
      <label className="label">{matter ? "Add a note (optional)" : "Details (optional)"}
        <textarea aria-label="Note" className="field min-h-24 py-2" value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="flex justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-ghost" onClick={() => { discard(); close(); }}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={!title.trim() || action.busy}>{action.busy && <Spinner size={12} />}{matter ? "Save" : "Create"}</button>
      </div>
    </form>
  </Modal>;
}

/** Older memory that Helm could not copy into this list (see `system.diagnostics`). */
export function CopyProblem({ issue }: { issue: DiagnosticIssue }) {
  return <div role="alert" className="card border-warn/50 bg-warn/10 px-4 py-3 text-sm">
    <p className="text-fg">{issue.message}</p>
    {issue.cause && <p className="mt-1 text-xs text-fg-3">{issue.cause}</p>}
  </div>;
}

/** Memory: every Matter Helm remembers — search, read the evidence timeline, create, edit, archive. */
export function MemoryView({ embedded = false }: { embedded?: boolean } = {}) {
  const { matters, call, loadMatters, notify } = useHelmStore(useShallow((state) => ({
    matters: state.matters, call: state.call, loadMatters: state.loadMatters, notify: state.notify,
  })));
  const entityLink = useHelmStore((state) => state.entityLink);
  const [query, setQuery] = useDraft("memory.query");
  const [showArchived, setShowArchived] = useState(false);
  const [results, setResults] = useState<MatterDetail[]>();
  const [searching, setSearching] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const [editing, setEditing] = useState<MatterDetail | "new">();

  const callSystem = useHelmStore((state) => state.callSystem);
  const [problems, setProblems] = useState<DiagnosticIssue[]>([]);

  // Opening Memory refreshes the list from the pod.
  useEffect(() => { void loadMatters().catch(() => {}); }, [loadMatters]);
  useEffect(() => {
    const controller = new AbortController();
    callSystem("system.diagnostics", {}, controller.signal)
      .then(({ issues }) => { if (!controller.signal.aborted) setProblems(issues.filter((issue) => issue.kind === "memory_copy_failed")); })
      .catch(() => {});
    return () => controller.abort();
  }, [callSystem]);
  // Another surface asked for a specific Matter: open it.
  useEffect(() => {
    if (entityLink?.kind !== "matter") return;
    useHelmStore.getState().clearEntityLink(entityLink.nonce);
    setQuery("");
    setOpenId(entityLink.id);
    requestAnimationFrame(() => document.querySelector(`[data-matter="${entityLink.id}"]`)?.scrollIntoView({ block: "nearest" }));
  }, [entityLink]);
  // Live hybrid search as you type; a newer query aborts the older one.
  useEffect(() => {
    const term = query.trim();
    if (!term) { setResults(undefined); setSearching(false); return; }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      call("memory.matters.search", { query: term, limit: 30, includeArchived: showArchived }, controller.signal)
        .then((result) => { if (!controller.signal.aborted) setResults(result.matters); })
        .catch((error: Error) => { if (!controller.signal.aborted) notify(error.message); })
        .finally(() => { if (!controller.signal.aborted) setSearching(false); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, showArchived, call, notify]);

  // Search hits are shown with the live copy from the store when it is newer.
  const listed = results
    ? results.map((hit) => matters.find((m) => m.id === hit.id && m.lockVersion >= hit.lockVersion) ?? hit)
    : visibleMatters(matters, showArchived);

  const controls = <>
    <label className="flex items-center gap-1.5 text-xs text-fg-3">
      <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived
    </label>
    <button type="button" className="btn h-7 text-xs" onClick={() => setEditing("new")}><Plus size={13} /> New memory</button>
  </>;

  const body = <>
    {embedded && <div className="flex flex-wrap items-center justify-end gap-2">{controls}</div>}
    {problems.map((issue) => <CopyProblem key={issue.cause ?? issue.message} issue={issue} />)}
    <label className="flex h-11 items-center gap-3 rounded-xl border border-line-2 bg-surface px-4 shadow-card transition-[border-color,box-shadow] focus-within:border-[color-mix(in_srgb,var(--c-fg)_28%,transparent)] focus-within:shadow-[0_0_0_3px_var(--c-line),var(--shadow-card)]">
      <Search size={16} className="text-fg-3" />
      <input autoFocus aria-label="Search memory" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={clearOnEscape(() => setQuery(""))}
        placeholder="Search what Helm remembers — decisions, preferences, people…" className="h-full min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-fg-3" />
      {searching && <Spinner size={14} />}
      {query && <button type="button" className="icon-btn size-7" aria-label="Clear search" title="Clear  Esc" onClick={() => setQuery("")}><X size={13} /></button>}
    </label>
    <p className="section-title tnum">{results ? `${listed.length} ${listed.length === 1 ? "match" : "matches"}` : `${listed.length} ${listed.length === 1 ? "memory" : "memories"}`}</p>
    {listed.map((matter) => <MatterCard key={matter.id} matter={matter} open={openId === matter.id}
      toggle={() => setOpenId((id) => (id === matter.id ? undefined : matter.id))} edit={setEditing} />)}
    {!listed.length && (results
      ? <EmptyState compact icon={Search} title="Nothing remembered for that">Try a person, a project, or a phrase from a past decision.</EmptyState>
      : <EmptyState icon={Brain} title="Nothing remembered yet"
        action={<button className="btn" onClick={() => setEditing("new")}><Plus size={13} /> New memory</button>}>
        Helm remembers decisions, preferences and people from your conversations in the background. Ask an agent to “remember this” to save something right away.
      </EmptyState>)}
  </>;

  const modal = editing && <MatterModal matter={editing === "new" ? undefined : editing} close={() => setEditing(undefined)}
    onSaved={(m) => { setOpenId(m.id); if (results) setResults((r) => r?.map((x) => (x.id === m.id ? m : x))); }} />;

  if (embedded) {
    return <div className="flex flex-col gap-4" data-memory-embedded>
      {body}
      {modal}
    </div>;
  }

  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title="Memory" icon={Brain}>{controls}</ViewHeader>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[780px] flex-col gap-4 px-6 py-8">
        {body}
      </div>
    </div>
    {modal}
  </div>;
}
