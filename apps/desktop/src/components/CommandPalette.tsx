import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Blocks, Boxes, Brain, Clock, Copy, CornerDownLeft, Crosshair, Download, FolderPlus, Globe, Globe2, Inbox, LayoutDashboard, LayoutGrid, MessageSquare, MoonStar, PanelRight, Plus, Puzzle, Search, Settings2, Shield, Undo2, Video, Zap } from "lucide-react";
import { TaskKey, type MemoryFact, type Task } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { activeProjects, modKey, taskSearch } from "../lib/presentation";
import { copyableTabUrl, currentTab } from "../lib/browser";
import { getDesktopBridge } from "../lib/desktop-bridge";
import { startPointAsk } from "../lib/point-ask";
import { readPointAskConfig } from "../lib/point-context";
import { formatAcceleratorLabel } from "../lib/shortcut-recorder";
import { ProjectDot } from "./ProjectPicker";
import { defaultRoleOf, useHelmStore, type Section, type SettingsTab } from "../store/useHelmStore";
import { sidebarAgents } from "./SidebarNav";
import { WebAppIcon } from "./WebAppIcon";
import { StatusIcon } from "./TaskGlyphs";
import { cx, Kbd, Spinner, useAction, useOverlayModal } from "./ui";

/** Palette meta for a section: Inbox leads with what's waiting (e.g. `3 waiting · ⌘3`). */
export function sectionMeta(id: Section, shortcut: number | undefined, waiting: number, mod = modKey): string | undefined {
  const keys = shortcut ? `${mod}${shortcut}` : undefined;
  if (id !== "inbox" || waiting <= 0) return keys;
  return keys ? `${waiting} waiting · ${keys}` : `${waiting} waiting`;
}

/** The Point & Ask hotkey label for the palette (`⌥⇧Space`), when one is set. */
function pointAskMeta(): string | undefined {
  const config = readPointAskConfig();
  if (!config.enabled || !config.shortcut) return undefined;
  return formatAcceleratorLabel(config.shortcut, modKey === "⌘");
}

type Item = { key: string; group: string; title: string; meta?: string; mono?: boolean; icon: React.ReactNode; run: () => void | Promise<unknown> };

/** Mirrors the sidebar: Browser ⌘1, Board ⌘2, Inbox ⌘3, Apps ⌘4 (id `macros`); Agents and Memory have no number shortcut. */
const sectionItems: { id: Section; label: string; icon: typeof Inbox; shortcut?: number }[] = [
  { id: "browser", label: "Browser", icon: Globe, shortcut: 1 }, { id: "board", label: "Board", icon: LayoutGrid, shortcut: 2 },
  { id: "inbox", label: "Inbox", icon: Inbox, shortcut: 3 }, { id: "macros", label: "Apps", icon: Blocks, shortcut: 4 }, { id: "agents", label: "Agents", icon: Boxes },
  { id: "clips", label: "Clips", icon: Video }, { id: "memory", label: "Memory", icon: Brain },
];

/** Settings sub-pages, mirrored from the Settings rail (kept here so the palette stays out of the lazy Settings chunk). */
const settingsItems: { id: SettingsTab; label: string }[] = [
  { id: "general", label: "General" }, { id: "approvals", label: "Approvals" }, { id: "permissions", label: "Permissions" },
  { id: "dictation", label: "Dictation" }, { id: "browser", label: "Browser & Extensions" }, { id: "pods", label: "Pods & Mesh" },
  { id: "hub", label: "Helm Hub" },   { id: "integrations", label: "Integrations" }, { id: "harnesses", label: "Harnesses & Runs" }, { id: "secrets", label: "Secrets & Data" },
  { id: "updates", label: "Updates" },
];

export function CommandPalette({ close, newTask }: { close: () => void; newTask: () => void }) {
  const {
    call, tasks, threads, history, facts, quiet, projects, activeProjectId, setActiveProject, openProjectModal, openTask, openThread, openFact, navigate, openSettings,
    webApps, roles, defaultId, openWebApp, openAgent, openBrowserTab, openBrowser, openWebAppModal, toggleAgentDrawer, inboxWaiting, currentUrl,
  } = useHelmStore(useShallow((state) => ({
    // The on-screen Web App / Browser tab's URL (none on Board, Inbox, Settings, …), for "Copy current URL".
    currentUrl: copyableTabUrl(currentTab(state)?.url),
    toggleAgentDrawer: state.toggleAgentDrawer,
    inboxWaiting: state.decisions.filter((item) => item.status === "pending").length + state.secretRequests.filter((item) => item.status === "pending").length,
    webApps: state.webApps, roles: state.roles, defaultId: defaultRoleOf(state)?.id, openWebApp: state.openWebApp, openAgent: state.openAgent,
    openBrowserTab: state.openBrowserTab, openBrowser: state.openBrowser, openWebAppModal: state.openWebAppModal,
    call: state.call, tasks: state.tasks, threads: state.threads, history: state.history, facts: state.facts, quiet: state.quiet,
    projects: state.projects, activeProjectId: state.activeProjectId, setActiveProject: state.setActiveProject, openProjectModal: state.openProjectModal,
    openTask: state.openTask, openThread: state.openThread, openFact: state.openFact, navigate: state.navigate, openSettings: state.openSettings,
  })));
  useOverlayModal();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [remoteTasks, setRemoteTasks] = useState<Task[]>([]);
  const [remoteFacts, setRemoteFacts] = useState<MemoryFact[]>([]);
  const [searching, setSearching] = useState(false);
  const action = useAction();
  const active = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const term = query.trim().toLowerCase();
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (!term) { setSearching(false); return; }
    const abort = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      const key = TaskKey.safeParse(term.toUpperCase());
      const taskRequest = key.success
        ? call("tasks.get", { key: key.data }, abort.signal).then(({ task }) => [task])
        : call("tasks.list", { query: term, limit: 15 }, abort.signal).then(({ items }) => items);
      void Promise.allSettled([
        taskRequest.then((items) => { if (!abort.signal.aborted) setRemoteTasks(items); }),
        call("memory.search", { query: term, limit: 8 }, abort.signal).then(({ hits }) => { if (!abort.signal.aborted) setRemoteFacts(hits.map((hit) => hit.fact)); }),
      ]).finally(() => { if (!abort.signal.aborted) setSearching(false); });
    }, 160);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [term, call]);

  const items: Item[] = useMemo(() => {
    const commands: Item[] = [
      { key: "new", group: "Commands", title: "Create task", meta: "C", icon: <Plus size={15} />, run: newTask },
      { key: "quiet", group: "Commands", title: quiet.enabled ? "Turn Quiet Time off" : "Turn Quiet Time on", icon: <MoonStar size={15} />, run: async () => {
        const { config } = await call("quietTime.set", { config: { ...quiet, enabled: !quiet.enabled } });
        useHelmStore.setState({ quiet: config });
      } },
      { key: "new-project", group: "Commands", title: "New project", icon: <FolderPlus size={15} />, run: () => openProjectModal({ mode: "create" }) },
      { key: "new-tab", group: "Commands", title: "New browser tab", meta: `${modKey}T`, icon: <Globe size={15} />, run: async () => { const tab = await openBrowserTab({ activate: true }); openBrowser(tab.tabId); } },
      { key: "reopen-tab", group: "Commands", title: "Reopen closed browser tab", meta: `⇧${modKey}T`, icon: <Undo2 size={15} />, run: () => useHelmStore.getState().reopenClosedBrowserTab() },
      ...(currentUrl ? [{
        key: "copy-url", group: "Commands", title: "Copy current URL", meta: `⇧${modKey}C`, icon: <Copy size={15} />,
        run: () => navigator.clipboard.writeText(currentUrl).then(() => useHelmStore.getState().notify("Copied URL")),
      }] : []),
      { key: "browser-history", group: "Commands", title: "Browser: History", meta: `${modKey}Y`, icon: <Clock size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("history"); } },
      { key: "browser-downloads", group: "Commands", title: "Browser: Downloads", meta: `⇧${modKey}J`, icon: <Download size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("downloads"); } },
      { key: "browser-extensions", group: "Commands", title: "Browser: Extensions", icon: <Puzzle size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("extensions"); } },
      { key: "ublock-dashboard", group: "Commands", title: "uBlock Origin: Open Dashboard", icon: <Shield size={15} />, run: () => useHelmStore.getState().nativeBrowser?.openExtensionOptions?.({ id: "bundled:ublock-origin" }) },
      { key: "record-clip", group: "Commands", title: "Record Clip (Loom)", meta: `⇧${modKey}2`, icon: <Video size={15} />, run: () => navigate("clips") },
      ...(getDesktopBridge()?.pointAsk ? [{
        key: "point-ask", group: "Commands", title: "Point & Ask on screen", meta: pointAskMeta(), icon: <Crosshair size={15} />,
        // Let the palette close (and its focus restore) before the overlay grabs the screen.
        run: () => { window.setTimeout(() => { void startPointAsk().catch((error: Error) => useHelmStore.getState().notify(error.message)); }, 60); },
      }] : []),
      { key: "new-web-app", group: "Commands", title: "Add site", icon: <Plus size={15} />, run: () => openWebAppModal({}) },
      { key: "agent-drawer", group: "Commands", title: "Toggle Agent drawer", meta: `${modKey}J`, icon: <PanelRight size={15} />, run: () => toggleAgentDrawer() },
      ...(activeProjectId ? [{
        key: "project-all", group: "Commands", title: "Filter project: All projects", meta: "Global + all", icon: <Globe2 size={15} />,
        run: () => setActiveProject(null),
      }] : []),
      ...activeProjects(projects).filter((project) => project.id !== activeProjectId).map((project) => ({
        key: `project-${project.id}`, group: "Commands", title: `Filter project: ${project.name}`, icon: <ProjectDot color={project.color} />,
        run: () => setActiveProject(project.id),
      })),
      ...webApps.map((app) => ({
        key: `app-${app.id}`, group: "Sites", title: `Open ${app.name}`, meta: app.url.replace(/^https?:\/\//, "").replace(/\/$/, ""),
        icon: <WebAppIcon app={app} />, run: () => openWebApp(app.id),
      })),
      // Pinned (permanent) agents; temporary agents stay reachable from the sidebar.
      ...sidebarAgents(roles.filter((role) => role.kind === "permanent"), defaultId).map((role) => ({
        key: `agent-${role.id}`, group: "Agents", title: `Chat with ${role.name}`, meta: role.id === defaultId ? "Default" : undefined,
        icon: <MessageSquare size={15} />, run: () => openAgent(role.id),
      })),
      ...sectionItems.map(({ id, label, icon: Icon, shortcut }) => ({
        key: `go-${id}`, group: "Navigate", title: `Go to ${label}`, meta: sectionMeta(id, shortcut, inboxWaiting), icon: <Icon size={15} />, run: () => navigate(id),
      })),
      // Parts of the Apps section that have no sidebar row of their own.
      { key: "go-apps-scripted", group: "Navigate", title: "Go to Scripted apps", icon: <LayoutDashboard size={15} />, run: () => useHelmStore.getState().openApps("scripted") },
      { key: "go-apps-automations", group: "Navigate", title: "Go to Automations", icon: <Zap size={15} />, run: () => useHelmStore.getState().openApps("automations") },
      { key: "go-settings", group: "Navigate", title: "Go to Settings", meta: `${modKey},`, icon: <Settings2 size={15} />, run: () => openSettings() },
      ...settingsItems.map(({ id, label }) => ({
        key: `settings-${id}`, group: "Navigate", title: `Settings: ${label}`, icon: <Settings2 size={15} />, run: () => openSettings(id),
      })),
    ].filter(({ title }) => !term || title.toLowerCase().includes(term));
    if (!term) {
      const recent = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5).map((task) => ({
        key: task.id, group: "Recent tasks", title: task.title, meta: task.key, mono: true, icon: <StatusIcon status={task.status} />, run: () => openTask(task.id),
      }));
      const group = (name: string) => commands.filter((item) => item.group === name);
      return [...group("Commands"), ...recent, ...group("Sites"), ...group("Agents"), ...group("Navigate")];
    }
    const knownTasks = [...new Map([...tasks, ...(history.archived ?? []), ...(history.shipped ?? []), ...remoteTasks].map((item) => [item.id, item])).values()];
    const knownFacts = [...new Map([...facts.filter((item) =>
      [item.entity, item.object, item.predicate].join(" ").toLowerCase().includes(term)), ...remoteFacts].map((item) => [item.id, item])).values()];
    return [
      ...knownTasks.filter((task) => taskSearch(task, term) || remoteTasks.some((item) => item.id === task.id)).slice(0, 8).map((task) => ({
        key: task.id, group: "Tasks", title: task.title, meta: task.key, mono: true, icon: <StatusIcon status={task.status} />, run: () => openTask(task.id),
      })),
      ...threads.filter((thread) => thread.title.toLowerCase().includes(term)).slice(0, 6).map((thread) => ({
        key: thread.id, group: "Threads", title: thread.title || "Untitled thread", meta: thread.kind === "side_chat" ? "Side chat" : "Thread",
        icon: <MessageSquare size={15} />, run: () => openThread(thread.id),
      })),
      ...knownFacts.slice(0, 6).map((fact) => ({
        key: fact.id, group: "Memory", title: `${fact.entity} — ${fact.object}`, meta: fact.predicate, icon: <Brain size={15} />, run: () => openFact(fact.entity),
      })),
      ...commands,
    ];
  }, [term, tasks, history, remoteTasks, facts, remoteFacts, threads, newTask, call, quiet, navigate, projects, activeProjectId, setActiveProject,
    openProjectModal, openTask, openThread, openFact, openSettings, webApps, roles, defaultId, openWebApp, openAgent, openBrowserTab, openBrowser, openWebAppModal, toggleAgentDrawer, inboxWaiting, currentUrl]);
  const index = Math.min(selected, items.length - 1);
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [index]);
  const activate = (item?: Item) => {
    if (!item) return;
    void action.run(async () => { await item.run(); close(); });
  };

  return createPortal(<dialog ref={dialog} aria-label="Command palette"
    className="mx-auto mt-[13vh] w-[min(640px,calc(100vw-32px))] overflow-hidden rounded-2xl border border-line-2 bg-raised/95 p-0 text-fg shadow-pop backdrop-blur-xl animate-pop-in backdrop:bg-scrim backdrop:backdrop-blur-[6px] backdrop:animate-fade-in"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="flex h-14 items-center gap-3 border-b border-line px-4">
      {searching ? <Spinner size={16} /> : <Search size={16} className="text-fg-3" />}
      <input autoFocus placeholder="Search tasks, threads, memory, or run a command…" aria-label="Search commands"
        className="min-w-0 flex-1 bg-transparent text-[15px] text-fg outline-none placeholder:text-fg-3"
        value={query} onChange={(event) => { setQuery(event.target.value); setSelected(0); setRemoteFacts([]); setRemoteTasks([]); }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp" || (event.ctrlKey && (event.key === "n" || event.key === "p"))) {
            event.preventDefault();
            const down = event.key === "ArrowDown" || event.key === "n";
            setSelected(Math.max(0, Math.min(items.length - 1, index + (down ? 1 : -1))));
          } else if (event.key === "Enter") { event.preventDefault(); activate(items[index]); }
        }} />
      <Kbd>Esc</Kbd>
    </div>
    <div className="max-h-[min(440px,60vh)] overflow-y-auto p-2" role="listbox" aria-label="Results">
      {items.map((item, i) => {
        const header = i === 0 || items[i - 1]!.group !== item.group;
        return <div key={item.key}>
          {header && <p className={cx("section-title px-2.5 pb-1.5", i === 0 ? "pt-1" : "pt-3")}>{item.group}</p>}
          <button ref={i === index ? active : undefined} role="option" aria-selected={i === index}
            onMouseEnter={() => setSelected(i)} disabled={action.busy} onClick={() => activate(item)}
            className={cx("flex h-10 w-full items-center gap-3 rounded-lg px-2.5 text-left transition-colors duration-75", i === index ? "bg-active text-fg" : "text-fg-2")}>
            <span className={cx("grid w-4 place-items-center", i === index ? "text-fg" : "text-fg-3")}>{item.icon}</span>
            <span className="min-w-0 flex-1 truncate text-[13.5px]">{item.title}</span>
            {item.meta && <span className={cx("shrink-0 text-xs text-fg-3", item.mono && "font-mono")}>{item.meta}</span>}
            {i === index && <CornerDownLeft size={13} className="shrink-0 text-fg-3" />}
          </button>
        </div>;
      })}
      {!items.length && <p className="px-3 py-10 text-center text-sm text-fg-3">{searching ? "Searching…" : `No results for “${query.trim()}”`}</p>}
    </div>
    <footer className="flex h-10 items-center gap-4 border-t border-line px-4 text-2xs text-fg-3">
      <span className="flex items-center gap-1.5"><Kbd>↑</Kbd><Kbd>↓</Kbd> navigate</span>
      <span className="flex items-center gap-1.5"><Kbd>↵</Kbd> open</span>
      <span className="ml-auto flex items-center gap-1.5">Helm<Kbd>{modKey}</Kbd><Kbd>P</Kbd></span>
    </footer>
  </dialog>, document.body);
}
