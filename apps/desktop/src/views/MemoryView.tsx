import { useEffect, useState } from "react";
import { ArrowRight, BookOpen, Brain, History, Network, Plus, Search, ShieldCheck } from "lucide-react";
import { isFactCurrent, type MemoryFact, type MemorySearchHit, type ProjectId, type WorkingMemoryBlock } from "@helm/protocol";
import { EvidenceLink } from "./InboxView";
import { ProjectBadge, ProjectDot, ProjectPicker, ProjectSelect } from "../components/ProjectPicker";
import { cx, EmptyState, Markdown, Modal, Pill, Segmented, Spinner, useAction, ViewHeader } from "../components/ui";
import { dateLabel, dateTime, matchesBlockProject, matchesFactProject, projectById, shortTime, textLabel } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";

type Tab = "episodic" | "graph" | "working";

function FactTypePill({ fact }: { fact: MemoryFact }) {
  return fact.factType === "source_of_record" ? <Pill tone="info"><ShieldCheck size={10} />Source of record</Pill> : <Pill>{textLabel(fact.factType)}</Pill>;
}

/** "Global", the project's name, or the role / task scope. */
function useBlockScope(block: WorkingMemoryBlock) {
  const project = useHelmStore((state) => block.scope === "project" ? projectById(state.projects, block.scopeId) : undefined);
  return { project, label: project?.name ?? (block.scope === "project" ? "Project" : textLabel(block.scope)) };
}

function NewBlockModal({ close, onCreated }: { close: () => void; onCreated: (block: WorkingMemoryBlock) => void }) {
  const { call, activeProjectId, notify } = useHelmStore();
  const [label, setLabel] = useState("");
  const [projectId, setProjectId] = useState<ProjectId | null>(activeProjectId);
  const action = useAction();
  return <Modal title="New working block" width={440} onClose={close}
    description="A short Markdown brief agents carry into every run. Project blocks only ride along on that project's work.">
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const name = label.trim();
      if (!name) return;
      void action.run(async () => {
        const { block, created } = await call("memory.blocks.create", { label: name, ...(projectId && { projectId }) });
        useHelmStore.setState((state) => ({ blocks: upsert(state.blocks, block) }));
        notify(created ? `${block.label} created` : `${block.label} already exists — opened it`);
        onCreated(block);
        close();
      });
    }}>
      <label className="label">Label<input className="field" autoFocus required maxLength={120} placeholder="Conventions, Current priorities, Client brief…"
        value={label} onChange={(event) => setLabel(event.target.value)} /></label>
      <label className="label">Scope<ProjectSelect className="h-9" label="Block scope" value={projectId} onChange={setProjectId} /></label>
      <div className="flex justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !label.trim()}>Create block</button>
      </div>
    </form>
  </Modal>;
}

function BlockListItem({ block, active, onSelect }: { block: WorkingMemoryBlock; active: boolean; onSelect: () => void }) {
  const scope = useBlockScope(block);
  return <button type="button" onClick={onSelect} data-block={block.id}
    className={cx("flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]", active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover")}>
    <BookOpen size={13} className="shrink-0 text-fg-3" /><span className="min-w-0 flex-1 truncate">{block.label}</span>
    <span className="flex max-w-[80px] items-center gap-1 text-2xs text-fg-3">{scope.project && <ProjectDot color={scope.project.color} size={6} />}
      <span className="truncate">{scope.label}</span></span></button>;
}

function MemoryBlockEditor({ block }: { block: WorkingMemoryBlock }) {
  const { call, notify } = useHelmStore();
  const scope = useBlockScope(block);
  const [value, setValue] = useState(block.content);
  const [version, setVersion] = useState(block.version);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const action = useAction();
  const outOfDate = block.version !== version;
  const dirty = value !== block.content;
  return <form className="flex min-h-0 min-w-0 flex-1 flex-col" onSubmit={(event) => {
    event.preventDefault();
    void action.run(async () => {
      const { block: updated } = await call("memory.blocks.update", { id: block.id, content: value, expectedVersion: version });
      useHelmStore.setState((state) => ({ blocks: upsert(state.blocks, updated) }));
      setVersion(updated.version);
      notify("Working memory saved");
    });
  }}>
    <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-5">
      <div className="min-w-0 flex-1"><h2 className="truncate text-sm font-semibold">{block.label}</h2>
        <p className="text-2xs text-fg-3 tnum">{scope.label} · v{block.version} · {dateTime(block.updatedAt)}</p></div>
      <Segmented label="Editor mode" size="sm" value={mode} onChange={setMode} options={[{ value: "edit", label: "Edit" }, { value: "preview", label: "Preview" }]} />
      <button className="btn btn-primary" disabled={action.busy || outOfDate || !dirty}>Save</button>
    </header>
    {outOfDate && <div className="flex items-center gap-3 border-b border-line bg-warn-soft px-5 py-2 text-sm text-warn">
      Changed on the pod since you started editing.
      <button type="button" className="btn ml-auto h-6 text-xs" onClick={() => { setValue(block.content); setVersion(block.version); }}>Load latest</button></div>}
    {mode === "preview" ? <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5"><Markdown content={value || "_Empty block_"} /></div>
      : <textarea aria-label={`Edit ${block.label}`} value={value} onChange={(event) => setValue(event.target.value)} spellCheck={false}
        onKeyDown={(event) => { if (event.key === "s" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }}
        className="min-h-0 flex-1 resize-none bg-transparent px-6 py-5 font-mono text-sm leading-6 text-fg outline-none placeholder:text-fg-3" placeholder="Markdown the agents carry into every run…" />}
  </form>;
}

function WorkingMemory() {
  const { blocks: allBlocks, allowances, roles, call, activeProjectId } = useHelmStore();
  const [selected, setSelected] = useState<WorkingMemoryBlock["id"]>();
  const [creating, setCreating] = useState(false);
  const action = useAction();
  // Project selected: its blocks first, then Global / role / task blocks. All projects: everything.
  const blocks = allBlocks.filter((item) => matchesBlockProject(item, activeProjectId))
    .sort((a, b) => Number(b.scope === "project") - Number(a.scope === "project") || Number(b.scope === "global") - Number(a.scope === "global") || a.label.localeCompare(b.label));
  const block = blocks.find((item) => item.id === selected) ?? blocks[0];
  const active = allowances.filter((item) => !item.revokedAt && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now()));
  return <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-5">
    <section className="card flex h-[440px] shrink-0 overflow-hidden">
      <aside className="flex w-[220px] shrink-0 flex-col border-r border-line bg-rail">
        <div className="flex h-12 items-center border-b border-line pr-2 pl-4">
          <p className="section-title flex-1">Working blocks</p>
          <button type="button" className="icon-btn size-6" title="New working block" aria-label="New working block" onClick={() => setCreating(true)}><Plus size={13} /></button>
        </div>
        <div className="flex flex-col gap-0.5 overflow-y-auto p-2">
          {blocks.map((item) => <BlockListItem key={item.id} block={item} active={block?.id === item.id} onSelect={() => setSelected(item.id)} />)}
          {!blocks.length && <p className="px-2 py-3 text-xs text-fg-3">No blocks yet.</p>}
        </div>
      </aside>
      {block ? <MemoryBlockEditor key={block.id} block={block} />
        : <div className="grid flex-1 place-items-center"><EmptyState icon={BookOpen} title="No working memory"
          action={<button className="btn" onClick={() => setCreating(true)}><Plus size={13} /> New block</button>}>
          Blocks are short Markdown briefs agents carry into every run — preferences, current priorities, conventions.</EmptyState></div>}
    </section>
    {creating && <NewBlockModal close={() => setCreating(false)} onCreated={(created) => setSelected(created.id)} />}
    <section className="card overflow-hidden">
      <header className="flex h-11 items-center gap-2 border-b border-line px-4">
        <ShieldCheck size={14} className="text-fg-3" /><h2 className="text-sm font-semibold">Allowances</h2><span className="text-xs text-fg-3 tnum">{active.length}</span>
      </header>
      {active.length ? <table className="w-full text-sm">
        <thead><tr className="border-b border-line text-left text-2xs font-medium tracking-wide text-fg-3 uppercase">
          <th className="px-4 py-2 font-medium">Tool · target</th><th className="px-4 py-2 font-medium">Role</th>
          <th className="px-4 py-2 text-right font-medium">Today</th><th className="px-4 py-2 font-medium">Expires</th><th className="w-24 px-4 py-2" /></tr></thead>
        <tbody>{active.map((item) => <tr key={item.id} className="group border-b border-line last:border-0 hover:bg-hover">
          <td className="px-4 py-2.5"><span className="block font-mono text-xs text-fg">{item.toolPattern}</span><span className="block font-mono text-2xs text-fg-3">{item.targetPattern}</span></td>
          <td className="px-4 py-2.5 text-fg-2">{roles.find((role) => role.id === item.roleId)?.name ?? "Any role"}</td>
          <td className="px-4 py-2.5 text-right text-fg-2 tnum">{item.usesToday}{item.maxUsesPerDay ? ` / ${item.maxUsesPerDay}` : ""}</td>
          <td className="px-4 py-2.5 text-fg-2 tnum">{item.expiresAt ? dateLabel(item.expiresAt) : "Never"}</td>
          <td className="px-4 py-2.5 text-right"><button className="btn btn-danger h-6 text-xs opacity-60 group-hover:opacity-100" disabled={action.busy} onClick={() => void action.run(async () => {
            const result = await call("allowances.revoke", { id: item.id });
            useHelmStore.setState((state) => ({ allowances: upsert(state.allowances, result.allowance) }));
          })}>Revoke</button></td>
        </tr>)}</tbody>
      </table> : <EmptyState compact icon={ShieldCheck} title="No standing allowances">Choose “Create allowance” on a decision to let an agent repeat a safe action without asking.</EmptyState>}
    </section>
  </div>;
}

function FactTimeline({ facts, filter }: { facts: MemoryFact[]; filter: "current" | "superseded" | "all" }) {
  const visible = facts.filter((item) => filter === "all" || (filter === "current" ? isFactCurrent(item) : !isFactCurrent(item)))
    .sort((a, b) => b.validFrom.localeCompare(a.validFrom));
  if (!visible.length) return <EmptyState compact icon={Network} title={facts.length ? "No facts match this filter" : "No facts for this entity"} />;
  return <ol className="relative flex flex-col gap-2">
    <span aria-hidden className="absolute top-4 bottom-4 left-[7px] w-px bg-line" />
    {visible.map((fact) => {
      const current = isFactCurrent(fact);
      return <li key={fact.id} className="relative flex gap-4">
        <span className={cx("relative z-[1] mt-4 size-[15px] shrink-0 rounded-full border-2 border-canvas", current ? "bg-ok" : "bg-fg-3")} />
        <article className={cx("card flex min-w-0 flex-1 flex-col gap-2 p-4", !current && "opacity-70")}>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-semibold text-fg">{fact.entity}</span>
            <span className="font-mono text-xs text-fg-3">{fact.predicate}</span>
            <span className="ml-auto flex items-center gap-1.5"><ProjectBadge projectId={fact.scopeProjectId} /><FactTypePill fact={fact} />
              {current ? <Pill tone="ok">Active</Pill> : <Pill>{fact.supersededBy ? "Superseded" : "Expired"}</Pill>}</span>
          </div>
          <p className={cx("text-[14px] text-fg", !current && "line-through decoration-fg-3")}>{fact.object}</p>
          <div className="flex flex-wrap items-center gap-2 text-2xs text-fg-3 tnum">
            <span>Valid {dateLabel(fact.validFrom)} <ArrowRight size={9} className="inline" /> {fact.validUntil ? dateLabel(fact.validUntil) : "now"}</span>
            <span>·</span><span>Learned {dateLabel(fact.ingestedAt)}</span>
            <span>·</span><span>{Math.round(fact.confidence * 100)}% confidence</span>
            {fact.provenanceMessageIds.length > 0 && <span className="ml-auto flex gap-1">{fact.provenanceMessageIds.slice(0, 3).map((id) => <EvidenceLink key={id} id={id} />)}</span>}
          </div>
        </article>
      </li>;
    })}
  </ol>;
}

export function MemoryView() {
  const { facts, memoryEntity, call, activeProjectId, projects } = useHelmStore();
  const activeProject = projectById(projects, activeProjectId ?? undefined);
  // With a project selected, search covers that project + Global by default; one click widens to every project.
  const [reach, setReach] = useState<"project" | "all">("project");
  const [tab, setTab] = useState<Tab>(memoryEntity ? "graph" : "episodic");
  const [query, setQuery] = useState("");
  const [entity, setEntity] = useState(memoryEntity ?? "");
  const [entityHistory, setEntityHistory] = useState<MemoryFact[]>();
  const [hits, setHits] = useState<MemorySearchHit[]>();
  const [filter, setFilter] = useState<"current" | "superseded" | "all">("current");
  const [searching, setSearching] = useState(false);
  const trace = useAction();

  const traceEntity = (name: string) => {
    setEntity(name);
    setTab("graph");
    void trace.run(async () => {
      const result = await call("memory.facts.history", { entity: name });
      setEntityHistory(result.facts);
    });
  };
  useEffect(() => {
    if (memoryEntity) traceEntity(memoryEntity);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memoryEntity]);
  // Live search as you type; a newer query aborts the older one.
  useEffect(() => {
    const term = query.trim();
    if (!term) { setHits(undefined); setSearching(false); return; }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      const scope = activeProjectId ? { projectId: activeProjectId, includeGlobal: true, includeAllProjects: reach === "all" } : {};
      call("memory.search", { query: term, limit: 40, ...scope }, controller.signal).then((result) => {
        if (controller.signal.aborted) return;
        setHits(result.hits);
        useHelmStore.setState((state) => ({ facts: result.hits.map((hit) => hit.fact).reduce(upsert, state.facts) }));
      }).catch((error: Error) => {
        if (!controller.signal.aborted) useHelmStore.getState().notify(error.message);
      }).finally(() => {
        if (!controller.signal.aborted) setSearching(false);
      });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, call, activeProjectId, reach]);
  const entities = [...new Set(facts.filter((fact) => matchesFactProject(fact, activeProjectId, reach === "all")).map((fact) => fact.entity))].sort();

  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title="Memory" icon={Brain}>
      <ProjectPicker />
      <Segmented label="Memory" value={tab} onChange={setTab} options={[
        { value: "episodic", label: <><History size={12} /> Episodic</> },
        { value: "graph", label: <><Network size={12} /> Knowledge graph</> },
        { value: "working", label: <><BookOpen size={12} /> Working & allowances</> },
      ]} />
    </ViewHeader>
    {tab === "working" ? <WorkingMemory /> : tab === "graph" ? <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[820px] flex-col gap-5 px-6 py-6">
        <div className="flex items-center gap-2">
          <form className="flex h-9 flex-1 items-center gap-2 rounded-lg border border-line bg-surface px-3 shadow-card focus-within:border-line-2" onSubmit={(event) => {
            event.preventDefault();
            if (entity.trim()) traceEntity(entity.trim()); else setEntityHistory(undefined);
          }}>
            <Network size={14} className="text-fg-3" />
            <input aria-label="Entity" list="memory-entities" placeholder="Trace an entity — a person, repo, customer…" value={entity}
              onChange={(event) => setEntity(event.target.value)} className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-fg-3" />
            <datalist id="memory-entities">{entities.map((item) => <option key={item} value={item} />)}</datalist>
            {trace.busy && <Spinner size={13} />}
          </form>
          <Segmented label="Validity" value={filter} onChange={setFilter} options={[
            { value: "current", label: "Active" }, { value: "superseded", label: "Superseded" }, { value: "all", label: "All" },
          ]} />
        </div>
        {entityHistory ? <FactTimeline facts={entityHistory} filter={filter} />
          : entities.length ? <div className="flex flex-col gap-2"><p className="section-title">Known entities</p>
            <div className="flex flex-wrap gap-1.5">{entities.slice(0, 40).map((item) => <button key={item} className="btn h-7" onClick={() => traceEntity(item)}>{item}</button>)}</div></div>
            : <EmptyState icon={Network} title="Bi-temporal knowledge graph">Facts carry when they were true and when Helm learned them. Trace an entity to see how its story changed.</EmptyState>}
      </div>
    </div> : <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[760px] flex-col gap-5 px-6 py-8">
        <label className="flex h-11 items-center gap-3 rounded-xl border border-line-2 bg-surface px-4 shadow-card transition-shadow focus-within:shadow-[0_0_0_3px_var(--c-line),var(--shadow-card)]">
          <Search size={16} className="text-fg-3" />
          <input autoFocus aria-label="Search memory" value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder="Search what Helm remembers — decisions, preferences, people…" className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-fg-3" />
          {searching && <Spinner size={14} />}
        </label>
        {activeProject && <div className="-mt-2 flex items-center gap-2 text-xs text-fg-3">
          <Segmented label="Search reach" size="sm" value={reach} onChange={setReach} options={[
            { value: "project", label: <><ProjectDot color={activeProject.color} size={6} /> Global + {activeProject.name}</> },
            { value: "all", label: "Include all projects" },
          ]} />
          <span>{reach === "all" ? "Searching every project and Global." : `Searching ${activeProject.name} and Global memory.`}</span>
        </div>}
        {hits ? hits.length ? <div className="flex flex-col gap-2">
          <p className="section-title tnum">{hits.length} {hits.length === 1 ? "result" : "results"}</p>
          {hits.slice().sort((a, b) => b.score - a.score).map(({ fact, matchedBy }) => <article key={fact.id} className="card group flex flex-col gap-1.5 p-4 transition-colors hover:border-line-2">
            <div className="flex items-center gap-2"><span className="text-sm font-semibold">{fact.entity}</span>
              <span className="font-mono text-xs text-fg-3">{fact.predicate}</span>
              <span className="ml-auto flex items-center gap-1.5"><ProjectBadge projectId={fact.scopeProjectId} /><FactTypePill fact={fact} /><Pill>{textLabel(matchedBy)}</Pill></span></div>
            <p className="text-[14px] text-fg">{fact.object}</p>
            <div className="flex items-center gap-2 text-2xs text-fg-3 tnum"><span>{shortTime(fact.ingestedAt)}</span>
              {!isFactCurrent(fact) && <Pill className="h-4">Superseded</Pill>}
              <button className="btn btn-ghost ml-auto h-6 px-1.5 text-xs opacity-0 group-hover:opacity-100" onClick={() => traceEntity(fact.entity)}>Trace history <ArrowRight size={11} /></button></div>
          </article>)}
        </div> : <EmptyState compact icon={Search} title="Nothing remembered for that">Try a person, a repo, or a phrase from a past decision.</EmptyState>
          : <EmptyState icon={History} title="Search episodic memory">Helm distills facts from threads and decisions as agents work. Results update as you type.</EmptyState>}
      </div>
    </div>}
  </div>;
}
