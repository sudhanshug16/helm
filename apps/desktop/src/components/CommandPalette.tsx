import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronRight, CircleHelp, Command, Database, LayoutGrid, MessageCircle, Moon, Plus, Search } from "lucide-react";
import { TaskKey, type MemoryFact, type Task } from "@helm/protocol";
import { taskSearch } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";
import { Modal, useAction } from "./ui";

type Item = { key: string; title: string; meta: string; icon: typeof Plus; run: () => void | Promise<unknown> };

export function CommandPalette({ close, newTask }: { close: () => void; newTask: () => void }) {
  const state = useHelmStore();
  const { call, mode, tasks, threads, history, facts, quiet, domain, setDomain, openTask, openThread, openFact, navigate } = state;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [remoteTasks, setRemoteTasks] = useState<Task[]>([]);
  const [remoteFacts, setRemoteFacts] = useState<MemoryFact[]>([]);
  const action = useAction();
  const active = useRef<HTMLButtonElement>(null);
  const term = query.trim().toLowerCase();
  useEffect(() => {
    if (!term || mode === "connecting") return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      const key = TaskKey.safeParse(term.toUpperCase());
      const taskSearchRequest = key.success
        ? call("tasks.get", { key: key.data }, abort.signal).then(({ task }) => [task])
        : call("tasks.list", { query: term, limit: 15 }, abort.signal).then(({ items }) => items);
      void taskSearchRequest.then((items) => { if (!abort.signal.aborted) setRemoteTasks(items); }).catch(() => {});
      void call("memory.search", { query: term, limit: 8 }, abort.signal).then(({ hits }) => {
        if (!abort.signal.aborted) setRemoteFacts(hits.map((hit) => hit.fact));
      }).catch(() => {});
    }, 180);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [term, mode, call]);
  const items: Item[] = useMemo(() => {
    const actions: Item[] = [
      { key: "new", title: "New task", meta: "Action", icon: Plus, run: newTask },
      { key: "quiet", title: "Toggle Quiet Time", meta: "Action", icon: Moon, run: async () => {
        const { config } = await call("quietTime.set", { config: { ...quiet, enabled: !quiet.enabled } });
        useHelmStore.setState({ quiet: config });
      } },
      { key: "inbox", title: "Jump to Decision Inbox", meta: "Navigate", icon: CircleHelp, run: () => navigate("inbox") },
      { key: "switch", title: "Switch Tech / Ops view", meta: "Action", icon: LayoutGrid, run: () => {
        setDomain(domain === "engineering" ? "ops" : "engineering");
        navigate("board");
      } },
    ].filter(({ title }) => title.toLowerCase().includes(term));
    if (!term) return actions;
    const knownTasks = [...new Map([...tasks, ...(history.archived ?? []), ...(history.shipped ?? []), ...remoteTasks].map((item) => [item.id, item])).values()];
    const knownFacts = [...new Map([...facts.filter((item) =>
      [item.entity, item.object, item.predicate].join(" ").toLowerCase().includes(term)), ...remoteFacts].map((item) => [item.id, item])).values()];
    return [
      ...actions,
      ...knownTasks.filter((task) => taskSearch(task, term) || remoteTasks.some((item) => item.id === task.id)).slice(0, 8).map((task) => ({
        key: task.id, title: task.title, meta: task.key, icon: LayoutGrid, run: () => openTask(task.id),
      })),
      ...threads.filter((thread) => thread.title.toLowerCase().includes(term)).slice(0, 6).map((thread) => ({
        key: thread.id, title: thread.title || "Untitled thread", meta: "Thread", icon: MessageCircle, run: () => openThread(thread.id),
      })),
      ...knownFacts.slice(0, 6).map((fact) => ({
        key: fact.id, title: `${fact.entity} · ${fact.object}`, meta: "Memory", icon: Database, run: () => openFact(fact.entity),
      })),
    ];
  }, [term, tasks, history, remoteTasks, facts, remoteFacts, threads, newTask, call, quiet, navigate, setDomain, domain, openTask, openThread, openFact]);
  const index = Math.min(selected, items.length - 1);
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [index]);
  const activate = (item?: Item) => {
    if (!item) return;
    void action.run(async () => { await item.run(); close(); });
  };

  return <Modal title="Command palette" className="command-modal" onClose={close}>
    <div className="palette-input"><Search size={20} /><input autoFocus placeholder="Search tasks, threads, memory…" aria-label="Search commands"
      value={query} onChange={(event) => { setQuery(event.target.value); setSelected(0); setRemoteFacts([]); setRemoteTasks([]); }}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setSelected(Math.max(0, Math.min(items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
        } else if (event.key === "Enter") { event.preventDefault(); activate(items[index]); }
      }} /></div>
    <div className="palette-results" aria-label="Search results">
      {items.map((item, i) => <button key={item.key} ref={i === index ? active : undefined} data-active={i === index}
        onMouseMove={() => setSelected(i)} disabled={action.busy} onClick={() => activate(item)}>
        <item.icon size={17} /><span>{item.title}</span><small>{item.meta}</small><ChevronRight size={14} /></button>)}
      {!items.length && <div className="pad muted">No results.</div>}
    </div>
    <footer className="palette-footer"><span><ArrowUp size={12} /><ArrowDown size={12} /> Navigate</span><span><kbd>Enter</kbd> Open</span><span><kbd>Esc</kbd> Close</span><Command size={14} /></footer>
  </Modal>;
}
