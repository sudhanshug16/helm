import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft, ArrowRight, Blocks, BookOpen, Bookmark, Boxes, Brain, Bug, Clock, Copy, CornerDownLeft, Crosshair, Download, FileText, FolderPlus, Globe, Globe2,
  History, Inbox, KeyRound, LayoutDashboard, LayoutGrid, MessageSquare, MessagesSquare, Moon, MoonStar, Network, PanelRight, Pin, Plus, Puzzle, Search, Server,
  Settings2, Shield, ShieldAlert, Sparkles, Sun, Undo2, UserPlus, Video, Volume2, Zap,
} from "lucide-react";
import {
  TaskKey, isTerminalRunStatus, type ChatDebugTarget, type MessageId, type ThreadId, type ClipRecord, type MacroSummary, type MemoryEpisode, type MemoryFact, type StudioAppSummary, type Task,
  type ThreadSearchHit, type WorkingMemoryBlock,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { activeProjects, episodePreview, episodeTitle, modKey, taskStatuses, textLabel } from "../lib/presentation";
import { copyableTabUrl, currentTab, sortTabs, urlHost } from "../lib/browser";
import type { BrowserBookmark, BrowserHistoryEntry } from "../lib/browser-features";
import { copyChatDebugLink } from "../lib/chat-debug-link";
import { getDesktopBridge, type DesktopBrowserApi } from "../lib/desktop-bridge";
import { locationOf, navLocationLabel, resolveNavLocation, sameLocation, type NavLocation } from "../lib/nav-history";
import {
  cyclePaletteCategory, groupPaletteResults, PALETTE_CATEGORIES, parsePaletteQuery, rankPaletteItems, SETTINGS_DIRECTORY, SETTINGS_TABS,
  type PaletteCategory, type PaletteItemCategory, type PaletteSearchable, type PaletteSection,
} from "../lib/palette-search";
import { startPointAsk } from "../lib/point-ask";
import { readPointAskConfig } from "../lib/point-context";
import { formatAcceleratorLabel } from "../lib/shortcut-recorder";
import { resolveTheme, useThemePref, type ThemePref } from "../lib/theme";
import { ProjectDot } from "./ProjectPicker";
import { defaultRoleOf, navWorld, useHelmStore, type HelmState, type Section, type SettingsTab } from "../store/useHelmStore";
import { sidebarAgents } from "./SidebarNav";
import { WebAppIcon } from "./WebAppIcon";
import { StatusIcon } from "./TaskGlyphs";
import { cx, Kbd, RoleAvatar, Spinner, useAction, useOverlayModal } from "./ui";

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

/** One palette row: what the ranker reads plus how it looks and what Enter does. */
export interface PaletteItem extends PaletteSearchable {
  icon: ReactNode;
  mono?: boolean;
  /** Small trailing indicators (audio, pinned, running). */
  badges?: ReactNode;
  /** Shown in the empty-query "Quick actions" list. */
  quick?: boolean;
  /** Also listed under these filter pills (Theme toggle is a setting and a command). */
  alsoIn?: readonly PaletteItemCategory[];
  run: () => void | Promise<unknown>;
}

/** Mirrors the sidebar: Browser ⌘1, Board ⌘2, Inbox ⌘3, Apps ⌘4 (id `macros`); Agents and Memory have no number shortcut. */
const sectionItems: { id: Section; label: string; icon: typeof Inbox; shortcut?: number }[] = [
  { id: "browser", label: "Browser", icon: Globe, shortcut: 1 }, { id: "board", label: "Board", icon: LayoutGrid, shortcut: 2 },
  { id: "inbox", label: "Inbox", icon: Inbox, shortcut: 3 }, { id: "macros", label: "Apps", icon: Blocks, shortcut: 4 }, { id: "agents", label: "Agents", icon: Boxes },
  { id: "clips", label: "Clips", icon: Video }, { id: "memory", label: "Memory", icon: Brain },
];
const sectionIcon = (section: string) => sectionItems.find((item) => item.id === section)?.icon ?? (section === "settings" ? Settings2 : Globe);

/** Results the pod / native browser returned for this palette session (all optional: offline pods simply leave them empty). */
export interface PaletteRemote {
  threadHits: ThreadSearchHit[];
  tasks: Task[];
  facts: MemoryFact[];
  episodes: MemoryEpisode[];
  studioApps: StudioAppSummary[];
  macros: MacroSummary[];
  blocks?: WorkingMemoryBlock[];
  clips: ClipRecord[];
  browserHistory: BrowserHistoryEntry[];
}

export const emptyPaletteRemote = (): PaletteRemote => ({
  threadHits: [], tasks: [], facts: [], episodes: [], studioApps: [], macros: [], clips: [], browserHistory: [],
});

/** The store fields the palette reads (selected shallowly so streaming deltas never re-render it). */
export const paletteSource = (state: HelmState) => ({
  tasks: state.tasks, history: state.history, threads: state.threads, roles: state.roles, defaultRoleId: state.defaultRoleId, runs: state.runs,
  facts: state.facts, episodes: state.episodes, blocks: state.blocks, webApps: state.webApps, browserTabs: state.browserTabs, activeAppTabs: state.activeAppTabs,
  browserBookmarks: state.browserBookmarks, browserTabMeta: state.browserTabMeta, navHistory: state.navHistory, decisions: state.decisions,
  secretRequests: state.secretRequests, pods: state.pods, podConfig: state.podConfig, podMode: state.podMode, origin: state.origin, projects: state.projects,
  activeProjectId: state.activeProjectId, quiet: state.quiet, section: state.section, threadId: state.threadId, agentRoleId: state.agentRoleId,
  taskId: state.taskId, activeAppId: state.activeAppId, activeBrowserTabId: state.activeBrowserTabId, settingsTab: state.settingsTab, appsMode: state.appsMode,
  viewDetail: state.viewDetail, nativeBrowser: state.nativeBrowser,
});
export type PaletteSource = ReturnType<typeof paletteSource>;

export interface PaletteOptions {
  newTask: () => void;
  newAgent?: () => void;
  theme: ThemePref;
  setTheme: (theme: ThemePref) => void;
  /** Desktop bridge capabilities (Point & Ask). */
  pointAsk?: boolean;
}

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) || undefined : undefined);
const hostLabel = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");
const clip = (text: string | undefined, max: number) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text);

function Favicon({ url }: { url?: string }) {
  if (url && /^(https?:|data:image\/)/.test(url)) return <img src={url} alt="" width={14} height={14} draggable={false} className="shrink-0 rounded-[3px]" />;
  return <Globe size={15} />;
}

/** Open `url` in the Browser, switching to a tab already showing it. */
async function openUrl(url: string) {
  const state = useHelmStore.getState();
  const open = state.browserTabs.find((tab) => !tab.appId && tab.url === url);
  if (open) {
    state.openBrowser(open.tabId);
    await state.updateBrowserTab({ tabId: open.tabId, active: true }).catch(() => {});
    return;
  }
  const tab = await state.openBrowserTab({ url, activate: true });
  state.openBrowser(tab.tabId);
}

/** The chat on screen, for "Copy debug link": an Agent thread, a Board task's thread, or the open Studio App. */
export function currentChatTarget(source: Pick<PaletteSource, "section" | "threadId" | "agentRoleId" | "taskId" | "threads" | "tasks" | "appsMode" | "viewDetail">): ChatDebugTarget | undefined {
  if (source.taskId) {
    const task = source.tasks.find((item) => item.id === source.taskId);
    const threadId = task?.threadId ?? source.threads.find((item) => item.taskId === source.taskId && item.kind === "task_thread")?.id;
    if (threadId) return { kind: "thread", threadId };
  }
  if (source.section === "agents") {
    const threadId = source.threadId ?? source.threads.find((item) => item.roleId === source.agentRoleId && item.kind === "role_main")?.id;
    if (threadId) return { kind: "thread", threadId };
  }
  if (source.section === "macros" && source.appsMode === "apps" && source.viewDetail?.section === "macros" && source.viewDetail.entityId.startsWith("app_")) {
    return { kind: "studio", appId: source.viewDetail.entityId };
  }
  return undefined;
}

/** Every searchable thing in Helm, as palette rows (pure over `source` + `remote`; actions read the live store). */
export function buildPaletteItems(source: PaletteSource, remote: PaletteRemote, opts: PaletteOptions): PaletteItem[] {
  const store = useHelmStore.getState();
  const {
    openTask, openThread, openFact, navigate, openSettings, openWebApp, openAgent, openBrowser, openBrowserTab, openWebAppModal, toggleAgentDrawer,
    openProjectModal, setActiveProject, openStudioApp, openMacro, openClip, openMemoryBlock, openMemoryEpisode, openNavLocation, pinPod, setPodMode, notify,
  } = store;
  const items: PaletteItem[] = [];
  const push = (...rows: PaletteItem[]) => { items.push(...rows); };
  const roleName = (id: string | undefined) => source.roles.find((role) => role.id === id)?.name;
  const inboxWaiting = source.decisions.filter((item) => item.status === "pending").length + source.secretRequests.filter((item) => item.status === "pending").length;
  const currentUrl = copyableTabUrl(currentTab(source)?.url);
  const resolvedTheme = resolveTheme(opts.theme);

  /* ---- Tabs: every open Browser tab and Web App sub-tab ---- */
  const here = currentTab(source);
  for (const tab of sortTabs(source.browserTabs)) {
    const app = tab.appId ? source.webApps.find((item) => item.id === tab.appId) : undefined;
    if (tab.appId && !app) continue;
    const meta = source.browserTabMeta[tab.tabId];
    const onScreen = here?.tabId === tab.tabId && (source.section === "browser" || source.section === "app");
    push({
      key: `tab:${tab.tabId}`, category: "tabs", group: "Open tabs", title: tab.title?.trim() || urlHost(tab.url) || "New tab",
      subtitle: app ? `${app.name} · ${urlHost(tab.url)}` : urlHost(tab.url), meta: onScreen ? "Current" : app ? "Web App tab" : "Tab",
      keywords: [tab.url, ...(app ? [app.name] : ["browser"])], boost: onScreen ? 1 : 3,
      icon: app ? <WebAppIcon app={app} favIconUrl={tab.favIconUrl} /> : <Favicon url={tab.favIconUrl} />,
      badges: <>{meta?.audible && <Volume2 size={12} aria-label="Playing audio" />}{tab.pinned && <Pin size={12} aria-label="Pinned" />}</>,
      run: () => {
        if (app) { openWebApp(app.id, tab.tabId); return; }
        openBrowser(tab.tabId);
        void useHelmStore.getState().updateBrowserTab({ tabId: tab.tabId, active: true }).catch(() => {});
      },
    });
  }

  /* ---- Apps: Web Apps (sites), Studio Apps, Scripted Apps & Automations ---- */
  push(...source.webApps.map((app): PaletteItem => ({
    key: `app-${app.id}`, category: "apps", group: "Sites", title: app.name, subtitle: hostLabel(app.url), meta: "Web App",
    keywords: ["open", "site", app.url], boost: 2, icon: <WebAppIcon app={app} />, run: () => openWebApp(app.id),
  })));
  push(...remote.studioApps.map((app): PaletteItem => ({
    key: `studio:${app.id}`, category: "apps", alsoIn: ["chats"], group: "Studio Apps", title: app.name, subtitle: clip(app.description, 90),
    meta: app.publishedRevision === null ? "Studio · draft" : "Studio App", keywords: ["studio", "app", "chat", app.id], recencyMs: ms(app.updatedAt),
    icon: <Sparkles size={15} />, run: () => openStudioApp(app.id),
  })));
  push(...remote.macros.map(({ manifest }): PaletteItem => ({
    key: `macro:${manifest.id}`, category: "apps", group: manifest.kind === "ui" ? "Scripted Apps" : "Automations", title: manifest.name,
    subtitle: clip(manifest.description, 90), meta: manifest.kind === "ui" ? "Scripted App" : "Automation",
    keywords: [manifest.id, manifest.scope, manifest.kind === "ui" ? "scripted app" : "automation macro", ...manifest.tags], recencyMs: ms(manifest.updatedAt),
    icon: manifest.kind === "ui" ? <LayoutDashboard size={15} /> : <Zap size={15} />, run: () => openMacro(manifest.id, manifest.kind),
  })));

  /* ---- Chats: agents, threads, deep message matches ---- */
  const live = new Set(source.runs.filter((run) => !isTerminalRunStatus(run.status)).map((run) => run.agentId));
  const defaultId = defaultRoleOf(source)?.id;
  push(...sidebarAgents(source.roles, defaultId).map((role): PaletteItem => ({
    key: `agent-${role.id}`, category: "chats", group: "Agents", title: role.name,
    subtitle: role.id === defaultId ? "Default agent" : role.kind === "ephemeral" ? "Temporary agent" : clip(role.description, 80),
    meta: `@${role.slug}`, keywords: [role.slug, "chat with", "agent", role.modelConfig.model, role.modelConfig.provider],
    boost: role.id === defaultId ? 3 : 1, icon: <RoleAvatar slug={role.slug} size="sm" live={live.has(role.id)} />,
    badges: live.has(role.id) ? <span className="size-1.5 rounded-full bg-ok" aria-label="Running" /> : undefined,
    run: () => openAgent(role.id),
  })));
  const openChat = (thread: { id: string; kind: string; taskId?: string }, messageId?: string) => {
    if (thread.kind === "task_thread" && thread.taskId) openTask(thread.taskId as Task["id"]);
    else openThread(thread.id as ThreadId, messageId as MessageId | undefined);
  };
  const kindLabel = (kind: string) => (kind === "role_main" ? "Main thread" : kind === "task_thread" ? "Task chat" : "Side chat");
  const knownThreads = new Set(source.threads.map((thread) => thread.id));
  push(...[...source.threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((thread): PaletteItem => {
    const agent = roleName(thread.roleId);
    return {
      key: `thread:${thread.id}`, category: "chats", group: "Chats", title: thread.title || (agent ? `${agent} · ${kindLabel(thread.kind)}` : "Untitled chat"),
      subtitle: [agent, kindLabel(thread.kind), thread.status === "archived" ? "Archived" : undefined].filter(Boolean).join(" · "),
      // A task's chat opens the task: the task row itself wins ties.
      keywords: [kindLabel(thread.kind), ...(agent ? [agent] : [])], recencyMs: ms(thread.updatedAt),
      boost: thread.status === "archived" ? -6 : thread.kind === "task_thread" ? -1 : 0,
      icon: <MessageSquare size={15} />, badges: thread.unreadCount > 0 ? <span className="size-1.5 rounded-full bg-info" aria-label="Unread" /> : undefined,
      run: () => openChat(thread),
    };
  }));
  for (const hit of remote.threadHits) {
    if (!hit.messageId && knownThreads.has(hit.threadId)) continue;
    const agent = roleName(hit.roleId);
    push({
      key: hit.messageId ? `msg:${hit.messageId}` : `thread:${hit.threadId}`, category: "chats", group: hit.messageId ? "Messages" : "Chats",
      title: hit.title || (agent ? `${agent} · ${kindLabel(hit.kind)}` : "Untitled chat"), subtitle: hit.snippet ?? [agent, kindLabel(hit.kind)].filter(Boolean).join(" · "),
      keywords: [...(agent ? [agent] : [])], recencyMs: ms(hit.updatedAt), remote: true,
      icon: hit.messageId ? <MessagesSquare size={15} /> : <MessageSquare size={15} />, run: () => openChat({ id: hit.threadId, kind: hit.kind, taskId: hit.taskId }, hit.messageId),
    });
  }

  /* ---- Tasks: board + shipped / archived + pod search; Inbox ---- */
  const remoteTaskIds = new Set(remote.tasks.map((task) => task.id));
  const tasks = [...new Map([...source.tasks, ...(source.history.archived ?? []), ...(source.history.shipped ?? []), ...remote.tasks].map((task) => [task.id, task])).values()];
  push(...tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((task): PaletteItem => ({
    key: `task:${task.id}`, category: "tasks", group: "Tasks", title: task.title, meta: task.key, mono: true,
    subtitle: [taskStatuses[task.status], roleName(task.ownerRoleId)].filter(Boolean).join(" · "),
    keywords: [task.key, task.status, ...(task.description ? [task.description.slice(0, 240)] : [])], recencyMs: ms(task.updatedAt),
    boost: task.status === "archived" || task.status === "shipped" ? -4 : 0, remote: remoteTaskIds.has(task.id),
    icon: <StatusIcon status={task.status} />, run: () => openTask(task.id),
  })));
  push(...source.decisions.filter((item) => item.status === "pending").map((decision): PaletteItem => ({
    key: `decision:${decision.id}`, category: "tasks", group: "Inbox", title: decision.summary, subtitle: `${decision.actionTool} · ${decision.requesterName || roleName(decision.roleId) || "Agent"}`,
    meta: "Needs approval", keywords: [decision.actionTool, decision.actionTarget, decision.riskClass, "approval", "inbox", "decision"], recencyMs: ms(decision.createdAt), boost: 4,
    icon: <ShieldAlert size={15} />, run: () => navigate("inbox"),
  })));
  push(...source.secretRequests.filter((item) => item.status === "pending").map((request): PaletteItem => ({
    key: `secret:${request.id}`, category: "tasks", group: "Inbox", title: request.title, subtitle: request.reason, meta: "Secret request",
    keywords: ["secret", "inbox", "credential", ...request.fields.map((field) => field.label)], recencyMs: ms(request.createdAt), boost: 4,
    icon: <KeyRound size={15} />, run: () => navigate("inbox"),
  })));

  /* ---- Memory: facts, episodes, working blocks ---- */
  const facts = [...new Map([...source.facts, ...remote.facts].map((fact) => [fact.id, fact])).values()];
  const remoteFactIds = new Set(remote.facts.map((fact) => fact.id));
  push(...facts.map((fact): PaletteItem => ({
    key: `fact:${fact.id}`, category: "memory", group: "Facts", title: `${fact.entity} — ${fact.object}`, meta: fact.predicate,
    keywords: [fact.entity, fact.predicate, "fact"], recencyMs: ms(fact.ingestedAt), remote: remoteFactIds.has(fact.id),
    icon: <Network size={15} />, run: () => openFact(fact.entity),
  })));
  const episodes = [...new Map([...source.episodes, ...remote.episodes].map((episode) => [episode.id, episode])).values()];
  const remoteEpisodeIds = new Set(remote.episodes.map((episode) => episode.id));
  push(...episodes.map((episode): PaletteItem => ({
    key: `episode:${episode.id}`, category: "memory", group: "Episodes", title: episodeTitle(episode),
    subtitle: clip(episodePreview(episode.snippet ?? episode.content, 140), 140), meta: textLabel(episode.kind),
    keywords: [episode.kind, "episode", "memory", episode.content.slice(0, 400)], recencyMs: ms(episode.occurredAt), remote: remoteEpisodeIds.has(episode.id),
    icon: <History size={15} />, run: () => openMemoryEpisode(episode),
  })));
  push(...(remote.blocks ?? source.blocks).map((block): PaletteItem => ({
    key: `block:${block.id}`, category: "memory", group: "Working memory", title: block.label,
    subtitle: [textLabel(block.scope), clip(block.content.replace(/\s+/g, " ").trim(), 100)].filter(Boolean).join(" · "), meta: "Block",
    keywords: [block.scope, "working memory", "block", block.content.slice(0, 400)], recencyMs: ms(block.updatedAt),
    icon: <BookOpen size={15} />, run: () => openMemoryBlock(block.id),
  })));

  /* ---- History: recently visited, bookmarks, browser history, clips ---- */
  const world = navWorld(source as unknown as HelmState);
  const current = locationOf(source);
  const visited: NavLocation[] = [];
  for (let i = source.navHistory.entries.length - 1; i >= 0 && visited.length < 12; i--) {
    const resolved = resolveNavLocation(source.navHistory.entries[i]!, world);
    if (!resolved || sameLocation(resolved, current) || visited.some((item) => sameLocation(item, resolved))) continue;
    visited.push(resolved);
  }
  visited.forEach((location, index) => {
    const Icon = sectionIcon(location.section);
    const app = location.appId ? source.webApps.find((item) => item.id === location.appId) : undefined;
    const label = navLocationLabel(location, world);
    push({
      key: `nav:${JSON.stringify(location)}`, category: "history", group: "Recently visited", title: label,
      subtitle: location.section === "app" ? "Web App" : textLabel(location.section === "macros" ? "Apps" : location.section), meta: index === 0 ? "Previous" : undefined,
      // Ranked below the tab / app / task it points at (same destination); the landing view keeps their order.
      keywords: ["recent", "visited", "back"], boost: -3,
      icon: app ? <WebAppIcon app={app} /> : <Icon size={15} />, run: () => openNavLocation(location),
    });
  });
  const openUrls = new Set(source.browserTabs.filter((tab) => !tab.appId).map((tab) => tab.url));
  push(...source.browserBookmarks.map((bookmark: BrowserBookmark): PaletteItem => ({
    key: `bookmark:${bookmark.url}`, category: "history", group: "Bookmarks", title: bookmark.title || urlHost(bookmark.url), subtitle: hostLabel(bookmark.url),
    meta: openUrls.has(bookmark.url) ? "Open" : "Bookmark", keywords: [bookmark.url, "bookmark"], recencyMs: ms(bookmark.createdAt), boost: 1,
    icon: <Bookmark size={15} />, run: () => openUrl(bookmark.url),
  })));
  const bookmarked = new Set(source.browserBookmarks.map((bookmark) => bookmark.url));
  push(...remote.browserHistory.filter((entry) => !bookmarked.has(entry.url)).map((entry): PaletteItem => ({
    key: `history:${entry.url}`, category: "history", group: "Browser history", title: entry.title || urlHost(entry.url), subtitle: hostLabel(entry.url),
    meta: openUrls.has(entry.url) ? "Open" : undefined, keywords: [entry.url, "history"], recencyMs: ms(entry.visitedAt),
    icon: <Favicon url={entry.favIconUrl} />, run: () => openUrl(entry.url),
  })));
  push(...remote.clips.map((item): PaletteItem => ({
    key: `clip:${item.id}`, category: "history", alsoIn: ["apps"], group: "Clips", title: item.title, subtitle: clip(item.summary?.replace(/\s+/g, " "), 100),
    meta: "Clip", keywords: ["clip", "recording", "video", ...(item.transcript ? [item.transcript.slice(0, 600)] : []), ...(item.summary ? [item.summary.slice(0, 300)] : [])],
    recencyMs: ms(item.updatedAt), icon: <Video size={15} />, run: () => openClip(item.id),
  })));

  /* ---- Settings & switchers ---- */
  const tabLabel = (tab: SettingsTab) => SETTINGS_TABS.find((item) => item.tab === tab)?.title ?? tab;
  push(...SETTINGS_TABS.map((entry): PaletteItem => ({
    key: `settings-${entry.id}`, category: "settings", group: "Settings", title: `Settings: ${entry.title}`, meta: source.section === "settings" && source.settingsTab === entry.tab ? "Current" : undefined,
    keywords: ["settings", "preferences", ...entry.keywords], icon: <Settings2 size={15} />, run: () => openSettings(entry.tab),
  })));
  push(...SETTINGS_DIRECTORY.map((entry): PaletteItem => ({
    key: `setting:${entry.id}`, category: "settings", group: "Settings", title: entry.title, subtitle: `Settings → ${tabLabel(entry.tab)}`,
    keywords: ["settings", ...entry.keywords], boost: 1, icon: <Settings2 size={15} />, run: () => openSettings(entry.tab),
  })));
  const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
  push({
    key: "theme-toggle", category: "settings", alsoIn: ["commands"], group: "Switch", title: `Switch to ${nextTheme} mode`, meta: `Now ${resolvedTheme}`,
    keywords: ["toggle theme", "dark mode", "light mode", "appearance", "theme"], quick: true, boost: 2,
    icon: nextTheme === "dark" ? <Moon size={15} /> : <Sun size={15} />, run: () => opts.setTheme(nextTheme),
  });
  if (opts.theme !== "system") {
    push({
      key: "theme-system", category: "settings", alsoIn: ["commands"], group: "Switch", title: "Use system theme", keywords: ["theme", "appearance", "auto", "os"],
      icon: <Moon size={15} />, run: () => opts.setTheme("system"),
    });
  }
  const pods = [...source.podConfig.pods];
  for (const pod of source.pods) if (!pods.some((item) => item.baseUrl === pod.baseUrl)) pods.push({ name: pod.name, baseUrl: pod.baseUrl, podId: pod.id });
  push(...pods.map((pod): PaletteItem => {
    const name = pod.name || source.pods.find((item) => item.baseUrl === pod.baseUrl)?.name || urlHost(pod.baseUrl);
    const connected = pod.baseUrl === source.origin;
    return {
      key: `pod:${pod.baseUrl}`, category: "settings", alsoIn: ["commands"], group: "Switch", title: `Switch pod: ${name}`, subtitle: hostLabel(pod.baseUrl),
      meta: connected ? "Connected" : undefined, keywords: ["pod", "server", "connect", "mesh"], boost: connected ? -2 : 0,
      icon: <Server size={15} />, run: () => { if (!connected) pinPod(pod.baseUrl); },
    };
  }));
  if (source.podMode === "pinned" && pods.length > 1) {
    push({
      key: "pod-auto", category: "settings", alsoIn: ["commands"], group: "Switch", title: "Switch pod: Auto (fastest)", keywords: ["pod", "auto", "failover", "fastest"],
      icon: <Server size={15} />, run: () => setPodMode("auto"),
    });
  }
  push({
    key: "project-all", category: "settings", alsoIn: ["commands"], group: "Switch", title: "Filter project: All projects", meta: source.activeProjectId ? "Global + all" : "Current",
    keywords: ["project", "filter", "global"], icon: <Globe2 size={15} />, run: () => setActiveProject(null),
  });
  push(...activeProjects(source.projects).map((project): PaletteItem => ({
    key: `project-${project.id}`, category: "settings", alsoIn: ["commands"], group: "Switch", title: `Filter project: ${project.name}`,
    meta: project.id === source.activeProjectId ? "Current" : undefined, keywords: ["project", "filter"],
    icon: <ProjectDot color={project.color} />, run: () => setActiveProject(project.id),
  })));

  /* ---- Commands & navigation ---- */
  const debugTarget = currentChatTarget(source);
  const commands: Omit<PaletteItem, "category">[] = [
    { key: "new", group: "Commands", title: "Create task", meta: "C", quick: true, keywords: ["new task", "add"], icon: <Plus size={15} />, run: opts.newTask },
    { key: "new-tab", group: "Commands", title: "New browser tab", meta: `${modKey}T`, quick: true, icon: <Globe size={15} />, run: async () => { const tab = await openBrowserTab({ activate: true }); openBrowser(tab.tabId); } },
    { key: "back", group: "Commands", title: "Go back", meta: `${modKey}[`, keywords: ["previous", "history", "navigate"], icon: <ArrowLeft size={15} />,
      run: () => { if (!useHelmStore.getState().goBack()) notify("Nothing to go back to"); } },
    { key: "forward", group: "Commands", title: "Go forward", meta: `${modKey}]`, keywords: ["next", "history", "navigate"], icon: <ArrowRight size={15} />,
      run: () => { if (!useHelmStore.getState().goForward()) notify("Nothing to go forward to"); } },
    ...(opts.newAgent ? [{ key: "new-agent", group: "Commands", title: "New Agent", keywords: ["create agent", "role"], icon: <UserPlus size={15} />, run: opts.newAgent }] : []),
    { key: "quiet", group: "Commands", title: source.quiet.enabled ? "Turn Quiet Time off" : "Turn Quiet Time on", keywords: ["do not disturb", "dnd", "notifications"], icon: <MoonStar size={15} />, run: async () => {
      const { config } = await useHelmStore.getState().call("quietTime.set", { config: { ...source.quiet, enabled: !source.quiet.enabled } });
      useHelmStore.setState({ quiet: config });
    } },
    { key: "new-project", group: "Commands", title: "New project", icon: <FolderPlus size={15} />, run: () => openProjectModal({ mode: "create" }) },
    { key: "reopen-tab", group: "Commands", title: "Reopen closed browser tab", meta: `⇧${modKey}T`, icon: <Undo2 size={15} />, run: () => useHelmStore.getState().reopenClosedBrowserTab() },
    ...(currentUrl ? [{
      key: "copy-url", group: "Commands", title: "Copy current URL", meta: `⇧${modKey}C`, icon: <Copy size={15} />,
      run: () => navigator.clipboard.writeText(currentUrl).then(() => useHelmStore.getState().notify("Copied URL")),
    }] : []),
    ...(debugTarget ? [{
      key: "copy-debug-link", group: "Commands", title: "Copy debug link for this chat", keywords: ["debug", "share", "hub", "helm://"], quick: true, icon: <Bug size={15} />,
      run: () => copyChatDebugLink(debugTarget, "auto", { callSystem: useHelmStore.getState().callSystem, notify }),
    }] : []),
    { key: "browser-history", group: "Commands", title: "Browser: History", meta: `${modKey}Y`, icon: <Clock size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("history"); } },
    { key: "browser-downloads", group: "Commands", title: "Browser: Downloads", meta: `⇧${modKey}J`, icon: <Download size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("downloads"); } },
    { key: "browser-extensions", group: "Commands", title: "Browser: Extensions", icon: <Puzzle size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("extensions"); } },
    { key: "ublock-dashboard", group: "Commands", title: "uBlock Origin: Open Dashboard", keywords: ["ad blocker"], icon: <Shield size={15} />, run: () => useHelmStore.getState().nativeBrowser?.openExtensionOptions?.({ id: "bundled:ublock-origin" }) },
    { key: "record-clip", group: "Commands", title: "Record Clip (Loom)", meta: `⇧${modKey}2`, keywords: ["screen recording", "video"], icon: <Video size={15} />, run: () => navigate("clips") },
    ...(opts.pointAsk ? [{
      key: "point-ask", group: "Commands", title: "Point & Ask on screen", meta: pointAskMeta(), icon: <Crosshair size={15} />,
      // Let the palette close (and its focus restore) before the overlay grabs the screen.
      run: () => { window.setTimeout(() => { void startPointAsk().catch((error: Error) => useHelmStore.getState().notify(error.message)); }, 60); },
    }] : []),
    { key: "new-web-app", group: "Commands", title: "Add site", keywords: ["web app", "new site"], icon: <Plus size={15} />, run: () => openWebAppModal({}) },
    { key: "agent-drawer", group: "Commands", title: "Toggle Agent drawer", meta: `${modKey}J`, quick: true, icon: <PanelRight size={15} />, run: () => toggleAgentDrawer() },
    ...sectionItems.map(({ id, label, icon: Icon, shortcut }) => ({
      key: `go-${id}`, group: "Navigate", title: `Go to ${label}`, meta: sectionMeta(id, shortcut, inboxWaiting), quick: true, icon: <Icon size={15} />, run: () => navigate(id),
    })),
    // Parts of the Apps section that have no sidebar row of their own.
    { key: "go-apps-scripted", group: "Navigate", title: "Go to Scripted apps", icon: <LayoutDashboard size={15} />, run: () => useHelmStore.getState().openApps("scripted") },
    { key: "go-apps-automations", group: "Navigate", title: "Go to Automations", icon: <Zap size={15} />, run: () => useHelmStore.getState().openApps("automations") },
    { key: "go-settings", group: "Navigate", title: "Go to Settings", meta: `${modKey},`, keywords: ["open settings", "preferences"], quick: true, icon: <Settings2 size={15} />, run: () => openSettings() },
  ];
  push(...commands.map((item): PaletteItem => ({ ...item, category: "commands" })));
  return items;
}

const CATEGORY_LABEL = Object.fromEntries(PALETTE_CATEGORIES.map((item) => [item.id, item.label])) as Record<PaletteCategory, string>;
const inCategory = (item: PaletteItem, category: PaletteCategory) => category === "all" || item.category === category || !!item.alsoIn?.includes(category);

/**
 * What the palette shows for `query` in `category`. Empty query in All: a "Jump back in" landing (recent places +
 * open tabs, recent chats, recent tasks, quick actions). Empty query in a pill: everything in it, most recent first.
 * Otherwise ranked results: "Top hits" across categories, then the rest grouped (see `groupPaletteResults`).
 */
export function paletteSections(items: readonly PaletteItem[], query: string, category: PaletteCategory, now = Date.now()): PaletteSection<PaletteItem>[] {
  const scoped = category === "all" ? items : items.filter((item) => inCategory(item, category));
  if (!query.trim() && category === "all") {
    const recent = [
      ...items.filter((item) => item.group === "Recently visited"),
      ...items.filter((item) => item.category === "tabs").sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0)),
    ];
    const seenTitles = new Set<string>();
    const jump = recent.filter((item) => {
      const id = item.title.toLowerCase();
      if (seenTitles.has(id)) return false;
      seenTitles.add(id);
      return true;
    }).slice(0, 5);
    const chats = items.filter((item) => item.group === "Chats" && item.key.startsWith("thread:") && (item.boost ?? 0) > -6)
      .sort((a, b) => (b.recencyMs ?? 0) - (a.recencyMs ?? 0)).slice(0, 4);
    const tasks = items.filter((item) => item.group === "Tasks" && (item.boost ?? 0) >= 0).sort((a, b) => (b.recencyMs ?? 0) - (a.recencyMs ?? 0)).slice(0, 4);
    const inbox = items.filter((item) => item.group === "Inbox").slice(0, 3);
    const quick = items.filter((item) => item.quick);
    return [
      { title: "Jump back in", items: jump }, { title: "Waiting on you", items: inbox }, { title: "Recent chats", items: chats },
      { title: "Recent tasks", items: tasks }, { title: "Quick actions & navigate", items: quick },
    ].filter((section) => section.items.length);
  }
  const ranked = rankPaletteItems(scoped, query, "all", now);
  return groupPaletteResults(ranked, { category });
}

/* ------------------------------------------------------------------------ */
/* Remote data: fetched on open (cached briefly) and per query               */
/* ------------------------------------------------------------------------ */

export type OpenData = Pick<PaletteRemote, "studioApps" | "macros" | "blocks" | "clips"> & { recentHistory: BrowserHistoryEntry[] };
export type QueryData = Pick<PaletteRemote, "threadHits" | "tasks" | "facts" | "episodes"> & { history: BrowserHistoryEntry[] };

/** What the loaders talk to (the live store in the app; fakes in tests). */
export interface PaletteFetchDeps {
  call: HelmState["call"];
  callSystem: HelmState["callSystem"];
  nativeBrowser?: Pick<DesktopBrowserApi, "listHistory">;
}

/**
 * Lists the palette loads when it opens: Studio Apps, Scripted Apps / Automations, working blocks, Clips and recent
 * browser history. Each lands through `merge` as soon as it arrives; a failing or missing method (offline pod, older
 * pod, plain browser) is simply skipped. Never rejects.
 */
export async function loadPaletteOpenData(deps: PaletteFetchDeps, signal: AbortSignal, merge: (patch: Partial<OpenData>) => void): Promise<void> {
  const land = (patch: Partial<OpenData>) => { if (!signal.aborted) merge(patch); };
  await Promise.allSettled([
    deps.callSystem("studio.list", {}, signal).then(({ items }) => land({ studioApps: items })),
    deps.callSystem("macros.list", {}, signal).then(({ items }) => land({ macros: items })),
    deps.call("memory.blocks.list", {}, signal).then(({ blocks }) => land({ blocks })),
    deps.callSystem("clips.list", {}, signal).then(({ clips }) => land({ clips })),
    deps.nativeBrowser?.listHistory ? deps.nativeBrowser.listHistory({ limit: 200 }).then((recentHistory) => land({ recentHistory })) : Promise.resolve(),
  ]);
}

/**
 * Pod-side search for typed text: task by key (`T-12`) or `tasks.list`, `threads.search` (message contents),
 * `memory.search` (facts + episodes) and native browser history. Same contract as `loadPaletteOpenData`.
 */
export async function loadPaletteQueryData(text: string, deps: PaletteFetchDeps, signal: AbortSignal, merge: (patch: Partial<QueryData>) => void): Promise<void> {
  const land = (patch: Partial<QueryData>) => { if (!signal.aborted) merge(patch); };
  const key = TaskKey.safeParse(text.toUpperCase());
  const taskRequest = key.success
    ? deps.call("tasks.get", { key: key.data }, signal).then(({ task }) => [task])
    : deps.call("tasks.list", { query: text, limit: 15 }, signal).then(({ items }) => items);
  await Promise.allSettled([
    taskRequest.then((tasks) => land({ tasks })),
    deps.call("threads.search", { query: text, limit: 12 }, signal).then(({ items }) => land({ threadHits: items })),
    deps.call("memory.search", { query: text, limit: 8 }, signal).then(({ hits, episodes }) => land({ facts: hits.map((hit) => hit.fact), episodes: episodes ?? [] })),
    deps.nativeBrowser?.listHistory ? deps.nativeBrowser.listHistory({ query: text, limit: 20 }).then((history) => land({ history })) : Promise.resolve(),
  ]);
}
/** Open-time lists survive briefly between palette openings, so ⌘P shows them instantly the next time. */
let openCache: { session: number; at: number; data: Partial<OpenData> } | undefined;
const OPEN_CACHE_MS = 30_000;

function useOpenData(): Partial<OpenData> {
  const session = useHelmStore((state) => state.session);
  const [data, setData] = useState<Partial<OpenData>>(() => (openCache?.session === session ? openCache.data : {}));
  useEffect(() => {
    if (openCache?.session === session && Date.now() - openCache.at < OPEN_CACHE_MS) return;
    const abort = new AbortController();
    void loadPaletteOpenData(useHelmStore.getState(), abort.signal, (patch) => {
      openCache = { session, at: Date.now(), data: { ...(openCache?.session === session ? openCache.data : {}), ...patch } };
      setData((current) => ({ ...current, ...patch }));
    });
    return () => abort.abort();
  }, [session]);
  return data;
}

/** Pod-side search for the typed text (debounced; a newer query aborts the older one; failures just leave results out). */
function useQueryData(text: string): { data: Partial<QueryData>; searching: boolean } {
  const [data, setData] = useState<Partial<QueryData>>({});
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    setData({});
    if (!text) { setSearching(false); return; }
    const abort = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      void loadPaletteQueryData(text, useHelmStore.getState(), abort.signal, (patch) => setData((current) => ({ ...current, ...patch })))
        .finally(() => { if (!abort.signal.aborted) setSearching(false); });
    }, 140);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [text]);
  return { data, searching };
}

/* ------------------------------------------------------------------------ */
/* The palette                                                              */
/* ------------------------------------------------------------------------ */

export function CommandPalette({ close, newTask, newAgent }: { close: () => void; newTask: () => void; newAgent?: () => void }) {
  const source = useHelmStore(useShallow(paletteSource));
  const { theme, setTheme } = useThemePref(useShallow((state) => ({ theme: state.theme, setTheme: state.setTheme })));
  useOverlayModal();
  const [query, setQuery] = useState("");
  const [pill, setPill] = useState<PaletteCategory>("all");
  const [selected, setSelected] = useState(0);
  const action = useAction();
  const active = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const parsed = parsePaletteQuery(query);
  const category = parsed.category ?? pill;
  const text = parsed.text;
  const open = useOpenData();
  const { data: found, searching } = useQueryData(text);
  useEffect(() => { dialog.current?.showModal(); }, []);

  const remote = useMemo((): PaletteRemote => {
    const history = new Map<string, BrowserHistoryEntry>();
    for (const entry of [...(found.history ?? []), ...(open.recentHistory ?? [])]) if (!history.has(entry.url)) history.set(entry.url, entry);
    return {
      threadHits: found.threadHits ?? [], tasks: found.tasks ?? [], facts: found.facts ?? [], episodes: found.episodes ?? [],
      studioApps: open.studioApps ?? [], macros: open.macros ?? [], blocks: open.blocks, clips: open.clips ?? [], browserHistory: [...history.values()],
    };
  }, [found, open]);
  // The shell passes fresh callbacks each render: read them through a ref so items only rebuild when data changes.
  const handlers = useRef({ newTask, newAgent });
  handlers.current = { newTask, newAgent };
  const canCreateAgent = !!newAgent;
  const items = useMemo(() => buildPaletteItems(source, remote, {
    newTask: () => handlers.current.newTask(), newAgent: canCreateAgent ? () => handlers.current.newAgent?.() : undefined,
    theme, setTheme, pointAsk: !!getDesktopBridge()?.pointAsk,
  }), [source, remote, canCreateAgent, theme, setTheme]);
  const sections = useMemo(() => paletteSections(items, text, category), [items, text, category]);
  const rows = useMemo(() => sections.flatMap((section) => section.items.map((item, index) => ({ item, section: section.title, first: index === 0 }))), [sections]);
  const index = Math.min(selected, rows.length - 1);
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [index]);
  const activate = (item?: PaletteItem) => {
    if (!item) return;
    void action.run(async () => { await item.run(); close(); });
  };
  const choosePill = (next: PaletteCategory) => {
    setPill(next);
    setSelected(0);
    // A typed prefix would override the pill: drop it so the click wins.
    if (parsed.category) setQuery(parsed.text);
  };

  return createPortal(<dialog ref={dialog} aria-label="Command palette"
    className="mx-auto mt-[13vh] w-[min(680px,calc(100vw-32px))] overflow-hidden rounded-2xl border border-line-2 bg-raised/95 p-0 text-fg shadow-pop backdrop-blur-xl animate-pop-in backdrop:bg-scrim backdrop:backdrop-blur-[6px] backdrop:animate-fade-in"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="flex h-14 items-center gap-3 border-b border-line px-4">
      {searching ? <Spinner size={16} /> : <Search size={16} className="text-fg-3" />}
      <input autoFocus placeholder="Search tabs, chats, apps, tasks, memory, settings… or run a command" aria-label="Search commands"
        className="min-w-0 flex-1 bg-transparent text-[15px] text-fg outline-none placeholder:text-fg-3"
        value={query} onChange={(event) => { setQuery(event.target.value); setSelected(0); }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp" || (event.ctrlKey && (event.key === "n" || event.key === "p"))) {
            event.preventDefault();
            const down = event.key === "ArrowDown" || event.key === "n";
            setSelected(Math.max(0, Math.min(rows.length - 1, index + (down ? 1 : -1))));
          } else if (event.key === "Tab") {
            event.preventDefault();
            choosePill(cyclePaletteCategory(category, event.shiftKey ? -1 : 1));
          } else if (event.key === "Enter") { event.preventDefault(); activate(rows[index]?.item); }
        }} />
      <Kbd>Esc</Kbd>
    </div>
    <div role="tablist" aria-label="Filter results" className="flex items-center gap-1 overflow-x-auto border-b border-line px-3 py-2">
      {PALETTE_CATEGORIES.map(({ id, label }) => <button key={id} type="button" role="tab" aria-selected={category === id} tabIndex={-1} data-pill={id}
        onMouseDown={(event) => event.preventDefault()} onClick={() => choosePill(id)}
        className={cx("h-6 shrink-0 rounded-full px-2.5 text-xs transition-colors duration-75", category === id ? "bg-active font-medium text-fg" : "text-fg-3 hover:bg-hover hover:text-fg-2")}>{label}</button>)}
    </div>
    <div className="max-h-[min(460px,58vh)] overflow-y-auto p-2" role="listbox" aria-label="Results">
      {rows.map(({ item, section, first }, i) => <div key={`${section}:${item.key}`}>
        {first && <p className={cx("section-title px-2.5 pb-1.5", i === 0 ? "pt-1" : "pt-3")}>{section}</p>}
        <button ref={i === index ? active : undefined} role="option" aria-selected={i === index} data-key={item.key}
          onMouseEnter={() => setSelected(i)} disabled={action.busy} onClick={() => activate(item)}
          className={cx("flex h-10 w-full items-center gap-3 rounded-lg px-2.5 text-left transition-colors duration-75", i === index ? "bg-active text-fg" : "text-fg-2")}>
          <span className={cx("grid w-4 shrink-0 place-items-center", i === index ? "text-fg" : "text-fg-3")}>{item.icon}</span>
          <span className="flex min-w-0 flex-1 items-baseline gap-2">
            <span className="min-w-0 shrink truncate text-[13.5px]">{item.title}</span>
            {item.subtitle && <span className="min-w-0 flex-1 truncate text-xs text-fg-3">{item.subtitle}</span>}
          </span>
          {item.badges && <span className="flex shrink-0 items-center gap-1 text-fg-3">{item.badges}</span>}
          {item.meta && <span className={cx("shrink-0 text-xs text-fg-3", item.mono && "font-mono")}>{item.meta}</span>}
          {section === "Top hits" && <span className="shrink-0 rounded border border-line px-1.5 text-2xs text-fg-3">{CATEGORY_LABEL[item.category]}</span>}
          {i === index && <CornerDownLeft size={13} className="shrink-0 text-fg-3" />}
        </button>
      </div>)}
      {!rows.length && <p className="px-3 py-10 text-center text-sm text-fg-3">{searching ? "Searching…" : text ? `No results for “${text}”` : `Nothing in ${CATEGORY_LABEL[category]} yet`}</p>}
    </div>
    <footer className="flex h-10 items-center gap-4 border-t border-line px-4 text-2xs text-fg-3">
      <span className="flex items-center gap-1.5"><Kbd>↑</Kbd><Kbd>↓</Kbd> navigate</span>
      <span className="flex items-center gap-1.5"><Kbd>↵</Kbd> open</span>
      <span className="flex items-center gap-1.5"><Kbd>Tab</Kbd> filter</span>
      <span className="hidden items-center gap-1 sm:flex" title="Prefixes: > commands · # tasks · @ chats · / tabs · ? memory · , settings">
        <FileText size={11} /> <span className="font-mono">&gt; # @ / ? ,</span>
      </span>
      <span className="ml-auto flex items-center gap-1.5">Helm<Kbd>{modKey}</Kbd><Kbd>P</Kbd></span>
    </footer>
  </dialog>, document.body);
}
