import { useEffect, useState } from "react";
import { BookOpen, Database, History, Network, Search, Shield, SlidersHorizontal } from "lucide-react";
import { isFactCurrent, type MemoryFact, type MemorySearchHit, type WorkingMemoryBlock } from "@helm/protocol";
import { EvidenceLink } from "./InboxView";
import { Badge, Empty, Markdown, PageHeading, Segment, useAction } from "../components/ui";
import { dateLabel, dateTime, textLabel } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";

function MemoryBlock({ block }: { block: WorkingMemoryBlock }) {
  const { call, notify } = useHelmStore();
  const [value, setValue] = useState(block.content);
  const [version, setVersion] = useState(block.version);
  const [preview, setPreview] = useState(false);
  const action = useAction();
  const outOfDate = block.version !== version;
  return <form className="surface memory-editor" onSubmit={(event) => {
    event.preventDefault();
    void action.run(async () => {
      const { block: updated } = await call("memory.blocks.update", { id: block.id, content: value, expectedVersion: version });
      useHelmStore.setState((state) => ({ blocks: upsert(state.blocks, updated) }));
      setVersion(updated.version);
      notify("Working memory saved");
    });
  }}>
    <header><div><h2>{block.label}</h2><small>{textLabel(block.scope)} · v{block.version} · {dateTime(block.updatedAt)}</small></div>
      <Segment label="Editor mode" value={preview ? "preview" : "edit"} onChange={(item) => setPreview(item === "preview")}
        options={[{ value: "edit", label: "Edit" }, { value: "preview", label: "Preview" }]} />
    </header>
    {preview ? <div className="block-preview"><Markdown content={value} /></div> :
      <textarea aria-label={`Edit ${block.label}`} value={value} rows={9} onChange={(event) => setValue(event.target.value)} />}
    <footer>
      {outOfDate && <><span className="tone-amber">Changed on the daemon.</span>
        <button type="button" className="btn" onClick={() => { setValue(block.content); setVersion(block.version); }}>Load current version</button></>}
      <button className="btn primary" disabled={action.busy || outOfDate || value === block.content}>Save block</button>
    </footer>
  </form>;
}

function WorkingMemory() {
  const { blocks, allowances, roles, call } = useHelmStore();
  const [selected, setSelected] = useState<WorkingMemoryBlock["id"]>();
  const action = useAction();
  const block = blocks.find((item) => item.id === selected) ?? blocks[0];
  const active = allowances.filter((item) => !item.revokedAt && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now()));
  return <div className="stack">
    <div className="memory-working">
      <aside className="surface memory-blocks"><header><h2>Working blocks</h2></header>{blocks.map((item) => <button className="memory-block" type="button" key={item.id}
        data-active={block?.id === item.id} onClick={() => setSelected(item.id)}><BookOpen size={15} />{item.label}<small>{textLabel(item.scope)}</small></button>)}
      </aside>
      {block ? <MemoryBlock key={block.id} block={block} /> : <Empty>No working memory blocks.</Empty>}
    </div>
    <section className="surface table-panel"><header><h2><Shield size={17} /> Active allowances</h2><Badge>{active.length}</Badge></header>
      <div className="table-scroll"><table><thead><tr><th>Tool / target</th><th>Role</th><th>Daily usage</th><th>Expires</th><th scope="col">Action</th></tr></thead>
        <tbody>{active.map((item) => <tr key={item.id}><td><strong className="mono">{item.toolPattern}</strong><small className="mono">{item.targetPattern}</small></td>
          <td>{roles.find((role) => role.id === item.roleId)?.name ?? item.roleId ?? "Any role"}</td>
          <td>{item.usesToday}{item.maxUsesPerDay ? ` / ${item.maxUsesPerDay}` : ""}</td><td>{dateLabel(item.expiresAt)}</td>
          <td><button className="btn deny" disabled={action.busy} onClick={() => void action.run(async () => {
            const result = await call("allowances.revoke", { id: item.id });
            useHelmStore.setState((state) => ({ allowances: upsert(state.allowances, result.allowance) }));
          })}>Revoke</button></td>
        </tr>)}</tbody></table></div>
      {!active.length && <Empty>No active allowances.</Empty>}
    </section>
  </div>;
}

function FactTable({ facts, filter }: { facts: MemoryFact[]; filter: "current" | "superseded" | "all" }) {
  const visible = facts.filter((item) => filter === "all" || (filter === "current" ? isFactCurrent(item) : !!item.supersededBy));
  return <section className="surface table-panel">
    <div className="table-scroll"><table><thead><tr><th>Entity / predicate</th><th>Fact</th><th>Valid from</th><th>Valid until</th><th>Provenance</th></tr></thead>
      <tbody>{visible.map((fact) => <tr key={fact.id}>
        <td><strong>{fact.entity}</strong><small>{fact.predicate}</small></td><td><strong>{fact.object}</strong>
          <small>{fact.factType === "source_of_record" ? <Badge tone="accent">Source of record</Badge>
            : <Badge>{textLabel(fact.factType)}</Badge>}{fact.supersededBy && <Badge tone="amber">Superseded</Badge>}</small></td>
        <td>{dateLabel(fact.validFrom)}</td><td>{dateLabel(fact.validUntil)}</td>
        <td>{fact.provenanceMessageIds.map((id) => <EvidenceLink key={id} id={id} />)}
          {!fact.provenanceMessageIds.length && "—"}</td>
      </tr>)}</tbody></table></div>
    {!visible.length && <Empty>{facts.length ? "No facts match this filter." : "Enter an entity to inspect its history."}</Empty>}
  </section>;
}

export function MemoryView() {
  const { mode, session, facts, memoryEntity, call } = useHelmStore();
  const [tab, setTab] = useState<"episodic" | "graph" | "working">(memoryEntity ? "graph" : "episodic");
  const [query, setQuery] = useState("");
  const [entity, setEntity] = useState(memoryEntity ?? "");
  const [entityHistory, setEntityHistory] = useState<MemoryFact[]>();
  const [hits, setHits] = useState<MemorySearchHit[]>();
  const [filter, setFilter] = useState<"current" | "superseded" | "all">("current");
  const action = useAction();

  useEffect(() => {
    if (!memoryEntity) return;
    setTab("graph");
    setEntity(memoryEntity);
    let cancelled = false;
    void call("memory.facts.history", { entity: memoryEntity }).then(({ facts }) => {
      if (!cancelled) setEntityHistory(facts);
    }).catch((error: Error) => { if (!cancelled) useHelmStore.getState().notify(error.message); });
    return () => { cancelled = true; };
  }, [call, memoryEntity]);
  useEffect(() => {
    if (mode !== "demo") return;
    let cancelled = false;
    void call("memory.search", { query: "*", limit: 30 }).then((result) => {
      if (cancelled) return;
      setHits((current) => current ?? result.hits);
      useHelmStore.setState((state) => ({ facts: result.hits.map((hit) => hit.fact).reduce(upsert, state.facts) }));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [call, mode, session]);

  return <main className="view-scroll">
    <PageHeading title="Memory" subtitle="Search what Helm learned and manage what agents carry forward." />
    <div className="view-tabs"><Segment label="Memory tabs" value={tab} onChange={setTab} options={[
      { value: "episodic", label: <><History size={15} /> Episodic search</> },
      { value: "graph", label: <><Network size={15} /> Knowledge graph</> },
      { value: "working", label: <><Database size={15} /> Working memory & allowances</> },
    ]} /></div>
    {tab === "working" ? <WorkingMemory /> : tab === "graph" ? <div className="stack">
      <div className="memory-tools">
        <form className="search-field" onSubmit={(event) => {
          event.preventDefault();
          if (!entity.trim()) { setEntityHistory(undefined); return; }
          void action.run(async () => {
            const result = await call("memory.facts.history", { entity: entity.trim() });
            setEntityHistory(result.facts);
          });
        }}><Network size={17} /><input aria-label="Entity filter" list="memory-entities" placeholder="Filter by entity…" value={entity}
          onChange={(event) => setEntity(event.target.value)} />
          <datalist id="memory-entities">{[...new Set(facts.map((fact) => fact.entity))].map((item) => <option key={item} value={item} />)}</datalist>
          <button className="btn" disabled={action.busy}>Trace history</button></form>
        <Segment label="Fact validity" value={filter} onChange={setFilter} options={[
          { value: "current", label: "Active" }, { value: "superseded", label: "Superseded" }, { value: "all", label: "All facts" },
        ]} />
      </div>
      <FactTable facts={entityHistory ?? facts} filter={filter} />
    </div> : <div className="stack medium-width">
      <form className="search-field" onSubmit={(event) => {
        event.preventDefault();
        if (!query.trim()) return;
        void action.run(async () => {
          const result = await call("memory.search", { query: query.trim(), limit: 40 });
          setHits(result.hits);
          useHelmStore.setState((state) => ({ facts: result.hits.map((hit) => hit.fact).reduce(upsert, state.facts) }));
        });
      }}><Search size={18} /><input aria-label="Search memory" value={query} onChange={(event) => setQuery(event.target.value)}
        placeholder="Search facts, decisions, and preferences…" />
        <button className="btn" disabled={action.busy || !query.trim()}>Search</button></form>
      <div className="memory-timeline">
        {hits?.slice().sort((a, b) => b.fact.ingestedAt.localeCompare(a.fact.ingestedAt)).map(({ fact, matchedBy }) => <article className="surface memory-result" key={fact.id}>
          <header><span className="quick-icon"><History size={16} /></span><div><strong>{fact.entity}</strong><small>{dateTime(fact.ingestedAt)}</small></div>
            <Badge tone={fact.factType === "source_of_record" ? "accent" : "quiet"}>{textLabel(fact.factType)}</Badge></header>
          <p>{fact.predicate} <strong>{fact.object}</strong></p>
          <footer><Badge><SlidersHorizontal size={12} /> {textLabel(matchedBy)} match</Badge>
            <button className="btn subtle" onClick={() => {
              useHelmStore.setState({ memoryEntity: fact.entity });
              setTab("graph");
            }}>Trace fact</button></footer>
        </article>)}
        {!hits?.length && <Empty>{hits ? "No matching memory." : "Search memory using an entity, decision, or phrase."}</Empty>}
      </div>
    </div>}
  </main>;
}
