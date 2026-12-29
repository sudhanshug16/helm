import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft, ArrowRight, Blocks, Bookmark, Brain, Bug, Clock, Copy, CornerDownLeft, Crosshair, Download, FileText, FolderPlus, Globe,
  KeyRound, Keyboard, LayoutDashboard, LayoutGrid, MessageSquare, MessagesSquare, Moon, MoonStar, Pin, Plus, Puzzle, Search, Server,
  Settings2, Shield, Sparkles, Sun, Undo2, Video, Volume2, Zap, type LucideIcon,
} from "lucide-react";
import {
  isTerminalRunStatus, TaskKey, type ChatDebugTarget, type MessageId, type ThreadId, type ClipRecord, type AutomationSummary,
  type Matter, type StudioAppSummary, type Task, type ThreadSearchHit,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { findAttachedRecordForThread } from "../lib/attached-chats";
import { NUMBERED_PLACE_SLOTS, resolvePlaceSlots, slotIndexOfPlace, type PlaceKey } from "../lib/places";
import { activeProjects, modKey, taskStatuses, placeLabel } from "../lib/presentation";
import { copyableTabUrl, currentTab, sortTabs, urlHost } from "../lib/browser";
import type { BrowserBookmark, BrowserHistoryEntry } from "../lib/browser-features";
import { copyChatDebugLink } from "../lib/chat-debug-link";
import { useDeveloperMode, useIsDeveloperMode } from "../lib/dev-mode";
import { getDesktopBridge, type DesktopBrowserApi } from "../lib/desktop-bridge";
import { locationOf, navLocationLabel, resolveNavLocation, sameLocation, type NavLocation } from "../lib/nav-history";
import {
  buildLandingSections, dedupePaletteItems, normalizeUrlKey, prIdentityKey,
  type DedupeablePaletteItem, type PaletteChip, type PaletteSecondaryAction,
} from "../lib/palette-dedupe";
import {
  cyclePaletteCategory, filterSettingsEntries, groupPaletteResults, PALETTE_CATEGORIES, parsePaletteQuery,
  rankPaletteItems, SETTINGS_DIRECTORY, SETTINGS_TABS,
  type PaletteCategory, type PaletteItemCategory, type PaletteSection, type PaletteSettingsTab,
} from "../lib/palette-search";
import { startPointAsk } from "../lib/point-ask";
import { readPointAskConfig } from "../lib/point-context";
import { formatAcceleratorLabel } from "../lib/shortcut-recorder";
import {
  formatNavShortcut, navShortcutKeyForApp, navShortcutKeyForProject, navShortcutKeyForSection, type NavShortcutSectionId,
} from "../lib/nav-shortcuts";
import { resolveTheme, useThemePref, type ThemePref } from "../lib/theme";
import { ProjectDot } from "./ProjectPicker";
import { navWorld, taskPrimaryThread, useHelmStore, type HelmState, type Section, type SettingsTab } from "../store/useHelmStore";

import { WebAppIcon } from "./WebAppIcon";
import { StatusIcon } from "./TaskGlyphs";
import { cx, Kbd, Spinner, useAction, useOverlayModal } from "./ui";

/** Palette meta for a section: its number shortcut (e.g. `⌘2`), if any. */
export function sectionMeta(shortcut: number | undefined, mod = modKey): string | undefined {
  return shortcut ? `${mod}${shortcut}` : undefined;
}

/** The Point & Ask hotkey label for the palette (`⌥⇧Space`), when one is set. */
function pointAskMeta(): string | undefined {
  const config = readPointAskConfig();
  if (!config.enabled || !config.shortcut) return undefined;
  return formatAcceleratorLabel(config.shortcut, modKey === "⌘");
}

/** One palette row: what the ranker + deduper read plus how it looks and what Enter does. */
export interface PaletteItem extends DedupeablePaletteItem {
  icon: ReactNode;
  mono?: boolean;
  /** Small trailing indicators (audio, pinned). */
  badges?: ReactNode;
  /** Shown in the empty-query "Quick actions" list. */
  quick?: boolean;
  /** Also listed under these filter pills (Theme toggle is a setting and a command). */
  alsoIn?: readonly PaletteItemCategory[];
  chips?: PaletteChip[];
  secondaryAction?: PaletteSecondaryAction;
  run: () => void | Promise<unknown>;
}

/** Optional chat link shape (folded into entity deduplication when present on the store). */
export interface PaletteThreadLink {
  id: string;
  threadId: string;
  kind: string;
  externalId: string;
  url?: string;
  title?: string;
  status?: string;
  removedAt?: string;
}

/** Mirrors the sidebar: Browser ⌘1, Work ⌘2 (id `board`), Apps ⌘3 (id `apps`); Chat and Clips have no number shortcut; Memory lives in Settings. */
const sectionItems: { id: Section; label: string; icon: LucideIcon; shortcut?: number }[] = [
  { id: "browser", label: "Browser", icon: Globe, shortcut: 1 }, { id: "board", label: "Work", icon: LayoutGrid, shortcut: 2 },
  { id: "apps", label: "Apps", icon: Blocks, shortcut: 3 }, { id: "agents", label: "Chat", icon: MessagesSquare },
  { id: "clips", label: "Clips", icon: Video },
];
const sectionIcon = (section: string) =>
  sectionItems.find((item) => item.id === section)?.icon ?? (section === "settings" ? Settings2 : section === "memory" ? Brain : Globe);

/** Results the pod / native browser returned for this palette session (all optional: offline pods simply leave them empty). */
export interface PaletteRemote {
  threadHits: ThreadSearchHit[];
  tasks: Task[];
  /** Matters found by `memory.matters.search` for the typed text. */
  matters: Matter[];
  studioApps: StudioAppSummary[];
  automations: AutomationSummary[];
  clips: ClipRecord[];
  browserHistory: BrowserHistoryEntry[];
}

/** The store fields the palette reads (selected shallowly so streaming deltas never re-render it). */
export const paletteSource = (state: HelmState) => ({
  tasks: state.tasks, history: state.history, threads: state.threads, roles: state.roles, defaultRoleId: state.defaultRoleId, runs: state.runs,
  matters: state.matters, webApps: state.webApps, browserTabs: state.browserTabs, activeAppTabs: state.activeAppTabs,
  browserBookmarks: state.browserBookmarks, browserTabMeta: state.browserTabMeta, navHistory: state.navHistory,
  secretRequests: state.secretRequests, pods: state.pods, podConfig: state.podConfig, podMode: state.podMode, origin: state.origin, projects: state.projects,
  quiet: state.quiet, section: state.section, threadId: state.threadId,
  taskId: state.taskId, activeAppId: state.activeAppId, activeBrowserTabId: state.activeBrowserTabId, settingsTab: state.settingsTab, appsMode: state.appsMode,
  viewDetail: state.viewDetail, nativeBrowser: state.nativeBrowser, navShortcuts: state.navShortcuts,
  threadLinks: state.threadLinks, pinnedPlaces: state.pinnedPlaces, sidebarOrder: state.sidebarOrder,
  attachedChats: state.attachedChats,
});
export type PaletteSource = ReturnType<typeof paletteSource>;

export interface PaletteOptions {
  newTask: () => void;
  theme: ThemePref;
  setTheme: (theme: ThemePref) => void;
  /** Desktop bridge capabilities (Point & Ask). */
  pointAsk?: boolean;
  /** Developer Mode toggle (defaults to reading `localStorage["helm.developerMode"] === "on"`). */
  developerMode?: boolean;
}

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) || undefined : undefined);
const hostLabel = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");
const clip = (text: string | undefined, max: number) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text);
const secondaryShortcutLabel = () => (modKey === "⌘" ? "⌥↵" : "Alt+↵");

function linkPrKey(link: PaletteThreadLink): string | undefined {
  const fromUrl = link.url ? prIdentityKey(link.url) : undefined;
  if (fromUrl) return fromUrl;
  if (link.kind === "github_pr" && link.externalId) {
    const match = /^([^/\s]+\/[^/\s]+)#(\d+)$/.exec(link.externalId.trim());
    if (match) return prIdentityKey({ repo: match[1]!, number: Number(match[2]) });
  }
  return undefined;
}

function navCanonicalKey(location: NavLocation): string {
  if (location.section === "board" && location.taskId) return `task:${location.taskId}`;
  if (location.section === "agents" && location.threadId) return `thread:${location.threadId}`;
  if (location.section === "browser" && location.browserTabId !== undefined) return `tab:${location.browserTabId}`;
  if (location.section === "app" && location.tabId !== undefined) return `tab:${location.tabId}`;
  if (location.section === "app" && location.appId) return `app:${location.appId}`;
  if (location.section === "settings" && location.settingsTab) return `setting:${location.settingsTab}`;
  return `section:${location.section}`;
}

function Favicon({ url }: { url?: string }) {
  if (url && /^(https?:|data:image\/)/.test(url)) return <img src={url} alt="" width={14} height={14} draggable={false} className="shrink-0 rounded-[3px]" />;
  return <Globe size={15} />;
}

/** Open `url` in the Browser, switching to a tab already showing it (by normalized URL). */
async function openUrl(url: string) {
  const state = useHelmStore.getState();
  const targetKey = normalizeUrlKey(url);
  const open = state.browserTabs.find((tab) => !tab.appId && (tab.url === url || (targetKey && normalizeUrlKey(tab.url) === targetKey)));
  if (open) {
    state.openBrowser(open.tabId);
    await state.updateBrowserTab({ tabId: open.tabId, active: true }).catch(() => {});
    return;
  }
  const tab = await state.openBrowserTab({ url, activate: true });
  state.openBrowser(tab.tabId);
}

/** The chat on screen, for "Copy debug link": an Agent thread, a Board task's thread, or the open Studio App. */
export function currentChatTarget(source: Pick<PaletteSource, "section" | "threadId" | "taskId" | "threads" | "tasks" | "appsMode" | "viewDetail">): ChatDebugTarget | undefined {
  if (source.section === "board" && source.taskId) {
    const task = source.tasks.find((item) => item.id === source.taskId);
    const threadId = task?.threadId ?? taskPrimaryThread(task, source.threads, source.taskId)?.id;
    if (threadId) return { kind: "thread", threadId };
  }
  if (source.section === "agents") {
    const threadId = source.threadId ?? source.threads.find((item) => item.kind === "role_main")?.id;
    if (threadId) return { kind: "thread", threadId };
  }
  if (source.section === "apps" && source.appsMode === "apps" && source.viewDetail?.section === "apps" && source.viewDetail.entityId.startsWith("app_")) {
    return { kind: "studio", appId: source.viewDetail.entityId };
  }
  return undefined;
}

/** Every searchable thing in Helm, as palette rows (pure over `source` + `remote`; actions read the live store). */
export function buildPaletteItems(source: PaletteSource, remote: PaletteRemote, opts: PaletteOptions): PaletteItem[] {
  const store = useHelmStore.getState();
  const {
    openTask, openThread, navigate, openSettings, openWebApp, openBrowser, openBrowserTab, openWebAppModal,
    openProjectModal, openStudioApp, openAutomation, openClip, openMatter, openNavLocation, pinPod, setPodMode, notify,
  } = store;
  const developerMode = opts.developerMode ?? useDeveloperMode.getState().developerMode;
  const items: PaletteItem[] = [];
  const push = (...rows: PaletteItem[]) => { items.push(...rows); };
  const roleName = (id: string | undefined) => source.roles.find((role) => role.id === id)?.name;
  const currentUrl = copyableTabUrl(currentTab(source)?.url);
  const resolvedTheme = resolveTheme(opts.theme);
  const projectById = new Map(source.projects.map((project) => [project.id, project]));
  const liveRuns = source.runs.filter((run) => !isTerminalRunStatus(run.status));
  const liveThreadIds = new Set(liveRuns.map((run) => run.threadId).filter(Boolean));
  const liveTaskIds = new Set(liveRuns.map((run) => run.taskId).filter(Boolean));

  const projectMemoryCounts = new Map<string, number>();
  for (const matter of source.matters) {
    if (matter.archivedAt) continue;
    for (const assoc of matter.associations) {
      if (assoc.entityType === "project") {
        projectMemoryCounts.set(assoc.entityId, (projectMemoryCounts.get(assoc.entityId) ?? 0) + 1);
      }
    }
  }

  const linksByThreadId = new Map<string, PaletteThreadLink[]>();
  for (const link of source.threadLinks ?? []) {
    if (link.removedAt) continue;
    const list = linksByThreadId.get(link.threadId) ?? [];
    list.push(link);
    linksByThreadId.set(link.threadId, list);
  }

  /* ---- Tabs: every open Browser tab and Web App sub-tab ---- */
  const here = currentTab(source);
  for (const tab of sortTabs(source.browserTabs)) {
    const app = tab.appId ? source.webApps.find((item) => item.id === tab.appId) : undefined;
    if (tab.appId && !app) continue;
    const meta = source.browserTabMeta[tab.tabId];
    const onScreen = here?.tabId === tab.tabId && (source.section === "browser" || source.section === "app");
    const urlKey = normalizeUrlKey(tab.url);
    const prKey = prIdentityKey(tab.url);
    push({
      key: `tab:${tab.tabId}`, category: "tabs", group: "Open tabs", title: tab.title?.trim() || urlHost(tab.url) || "New tab",
      subtitle: app ? `${app.name} · ${urlHost(tab.url)}` : urlHost(tab.url), meta: onScreen ? "Current" : app ? "Web App" : undefined,
      typeLabel: "Tab", chips: [{ label: "Tab", kind: "type" }],
      keywords: [tab.url, ...(app ? [app.name] : ["browser"])], boost: onScreen ? 1 : 3,
      icon: app ? <WebAppIcon app={app} favIconUrl={tab.favIconUrl} /> : <Favicon url={tab.favIconUrl} />,
      badges: <>{meta?.audible && <Volume2 size={12} aria-label="Playing audio" />}{tab.pinned && <Pin size={12} aria-label="Pinned" />}</>,
      dedupe: { kind: "tab", canonicalKey: `tab:${tab.tabId}`, tabId: tab.tabId, appId: tab.appId, url: tab.url, urlKey, prKey },
      run: () => {
        if (app) { openWebApp(app.id, tab.tabId); return; }
        openBrowser(tab.tabId);
        void useHelmStore.getState().updateBrowserTab({ tabId: tab.tabId, active: true }).catch(() => {});
      },
    });
  }

  const isMac = modKey === "⌘";
  const customShortcut = (key: string) => formatNavShortcut(source.navShortcuts?.[key], isMac);
  const resolvedPlaceSlots = source.pinnedPlaces
    ? resolvePlaceSlots(source.pinnedPlaces, source.webApps, source.projects, source.sidebarOrder ?? [], source.threads)
    : [];
  const placeSlotMeta = (key: PlaceKey): string | undefined => {
    const idx = slotIndexOfPlace(resolvedPlaceSlots, key);
    return idx >= 0 && idx < NUMBERED_PLACE_SLOTS ? sectionMeta(idx + 1) : undefined;
  };

  /* ---- Apps: Web Apps (sites), Studio Apps, Scripted Apps & Automations ---- */
  push(...source.webApps.map((app): PaletteItem => ({
    key: `app-${app.id}`, category: "apps", group: "Sites", title: app.name, subtitle: hostLabel(app.url),
    meta: customShortcut(navShortcutKeyForApp(app.id)) ?? placeSlotMeta(`app:${app.id}`),
    typeLabel: "Site", chips: [{ label: "Site", kind: "type" }],
    keywords: ["open", "site", "web app", app.url], boost: 2, icon: <WebAppIcon app={app} />,
    dedupe: { kind: "app", canonicalKey: `app:${app.id}`, appId: app.id, url: app.url, urlKey: normalizeUrlKey(app.url) },
    run: () => openWebApp(app.id),
  })));
  push(...remote.studioApps.map((app): PaletteItem => ({
    key: `studio:${app.id}`, category: "apps", alsoIn: ["chats"], group: "Studio Apps", title: app.name, subtitle: clip(app.description, 90),
    meta: app.publishedRevision === null ? "Draft" : undefined,
    typeLabel: "Studio", chips: [{ label: "Studio", kind: "type" }],
    keywords: ["studio", "app", "chat", app.id], recencyMs: ms(app.updatedAt),
    icon: <Sparkles size={15} />,
    dedupe: { kind: "other", canonicalKey: `studio:${app.id}` },
    run: () => openStudioApp(app.id),
  })));
  push(...remote.automations.map(({ manifest }): PaletteItem => ({
    key: `automation:${manifest.id}`, category: "apps", group: manifest.kind === "ui" ? "Scripted Apps" : "Automations", title: manifest.name,
    subtitle: clip(manifest.description, 90),
    typeLabel: manifest.kind === "ui" ? "App" : "Automation",
    chips: [{ label: manifest.kind === "ui" ? "App" : "Automation", kind: "type" }],
    keywords: [manifest.id, manifest.scope, manifest.kind === "ui" ? "scripted app" : "automation", ...manifest.tags], recencyMs: ms(manifest.updatedAt),
    icon: manifest.kind === "ui" ? <LayoutDashboard size={15} /> : <Zap size={15} />,
    dedupe: { kind: "other", canonicalKey: `automation:${manifest.id}` },
    run: () => openAutomation(manifest.id, manifest.kind),
  })));

  /* ---- Projects (open Project Context Chat; absorb canonical project thread in dedupe) ---- */
  push(...activeProjects(source.projects).map((project): PaletteItem => {
    const memoryCount = projectMemoryCounts.get(project.id) ?? 0;
    return {
      key: `project-${project.id}`, category: "chats", group: "Projects", title: project.name,
      subtitle: clip(project.description, 100) || undefined,
      meta: customShortcut(navShortcutKeyForProject(project.id)) ?? placeSlotMeta(`project:${project.id}`),
      typeLabel: "Project",
      chips: [
        { label: "Project", kind: "type" },
        ...(memoryCount > 0 ? [{ label: `${memoryCount} ${memoryCount === 1 ? "memory" : "memories"}`, kind: "memory" as const }] : []),
      ],
      keywords: ["project", project.slug, ...(project.description ? [project.description.slice(0, 200)] : [])],
      boost: 1,
      icon: <ProjectDot color={project.color} />,
      dedupe: { kind: "project", canonicalKey: `project:${project.id}`, projectId: project.id },
      run: () => useHelmStore.getState().openProjectChat(project.id),
    };
  }));

  /* ---- Chats: threads & deep message matches ---- */
  const openChat = (thread: { id: string; kind: string; taskId?: string }, messageId?: string) => {
    if (thread.kind === "task_thread" && thread.taskId) openTask(thread.taskId as Task["id"]);
    else openThread(thread.id as ThreadId, messageId as MessageId | undefined);
  };
  const kindLabel = (kind: string) => (kind === "role_main" ? "Main thread" : kind === "task_thread" ? "Task chat" : "Side chat");
  const allTasks = [...new Map([...source.tasks, ...(source.history.archived ?? []), ...(source.history.shipped ?? []), ...remote.tasks].map((task) => [task.id, task])).values()];
  const taskById = new Map<string, Task>(allTasks.map((task) => [task.id, task]));
  const threadById = new Map<string, PaletteSource["threads"][number]>(source.threads.map((thread) => [thread.id, thread]));
  const threadIdsByTaskId = new Map<string, Set<string>>();
  for (const thread of source.threads) {
    if (!thread.taskId) continue;
    const set = threadIdsByTaskId.get(thread.taskId) ?? new Set<string>();
    set.add(thread.id);
    threadIdsByTaskId.set(thread.taskId, set);
  }

  push(...source.threads.filter((t) => !t.handoff).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((thread): PaletteItem => {
    const agent = roleName(thread.roleId);
    const linkedTask = thread.taskId ? taskById.get(thread.taskId) : undefined;
    const isPrimaryTaskChat = Boolean(linkedTask && (thread.kind === "task_thread" || linkedTask.threadId === thread.id));
    const title = isPrimaryTaskChat && linkedTask ? `${linkedTask.key}: ${linkedTask.title}` : (thread.title || kindLabel(thread.kind));
    const threadProjectId = (thread as { projectId?: string }).projectId;
    const threadLinks = linksByThreadId.get(thread.id) ?? [];
    const linkKeywords = threadLinks.flatMap((link) => [link.title, link.externalId, link.url].filter((v): v is string => Boolean(v)));
    const attached = source.attachedChats ? findAttachedRecordForThread(source.attachedChats, thread.id) : undefined;
    const unread = thread.unreadCount > 0;
    const live = liveThreadIds.has(thread.id);
    return {
      key: `thread:${thread.id}`, category: "chats", group: "Chats", title,
      subtitle: [attached?.sourceTitle ? `Attached to ${attached.sourceTitle}` : undefined, thread.kind === "side_chat" && linkedTask ? linkedTask.key : undefined, kindLabel(thread.kind), thread.status === "archived" ? "Archived" : undefined].filter(Boolean).join(" · "),
      typeLabel: "Chat",
      chips: [
        { label: "Chat", kind: "type" },
        ...(attached?.sourceTitle ? [{ label: attached.sourceTitle, kind: "tab" as const }] : []),
        ...(thread.kind === "side_chat" && linkedTask ? [{ label: linkedTask.key, kind: "key" as const, mono: true }] : []),
      ],
      keywords: [kindLabel(thread.kind), ...(agent ? [agent] : []), ...(linkedTask ? [linkedTask.key, linkedTask.title] : []), ...(attached?.sourceTitle ? [attached.sourceTitle] : []), ...(attached?.sourceUrl ? [attached.sourceUrl] : []), ...linkKeywords],
      recencyMs: ms(thread.updatedAt),
      boost: thread.status === "archived" ? -6 : thread.kind === "task_thread" ? -1 : 0,
      unread,
      live,
      icon: <MessageSquare size={15} />,
      dedupe: {
        kind: "thread",
        canonicalKey: `thread:${thread.id}`,
        threadId: thread.id,
        threadKind: thread.kind,
        taskId: thread.taskId,
        projectId: threadProjectId,
        hasParentThread: Boolean(thread.parentThreadId),
        unread,
        live,
      },
      run: () => openChat(thread),
    };
  }));
  const background = new Set(source.threads.filter((t) => t.handoff).map((t) => t.id));
  for (const hit of remote.threadHits) {
    if (background.has(hit.threadId)) continue;
    const agent = roleName(hit.roleId);
    const hitProjectId = (hit as { projectId?: string }).projectId;
    const jump = () => openChat({ id: hit.threadId, kind: hit.kind, taskId: hit.taskId }, hit.messageId);
    push({
      key: hit.messageId ? `msg:${hit.messageId}` : `thread:${hit.threadId}`, category: "chats", group: hit.messageId ? "Messages" : "Chats",
      title: hit.title || kindLabel(hit.kind), subtitle: hit.snippet ?? kindLabel(hit.kind),
      typeLabel: "Chat", chips: [{ label: "Chat", kind: "type" }],
      keywords: [...(agent ? [agent] : []), ...(hit.snippet ? [hit.snippet] : [])], recencyMs: ms(hit.updatedAt), remote: true,
      icon: hit.messageId ? <MessagesSquare size={15} /> : <MessageSquare size={15} />,
      dedupe: {
        kind: "message",
        canonicalKey: hit.messageId ? `msg:${hit.messageId}` : `msg:title:${hit.threadId}`,
        threadId: hit.threadId,
        threadKind: hit.kind,
        taskId: hit.taskId,
        projectId: hitProjectId,
        messageId: hit.messageId,
        snippet: hit.snippet,
        jumpToMessage: jump,
      },
      run: jump,
    });
  }

  /* ---- Tasks: board + shipped / archived + pod search; pending secret requests ---- */
  const remoteTaskIds = new Set(remote.tasks.map((task) => task.id));
  push(...allTasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((task): PaletteItem => {
    const project = task.projectId ? projectById.get(task.projectId) : undefined;
    const pr = task.pr;
    const prKey = prIdentityKey(pr);
    const prUrlKey = pr?.url ? normalizeUrlKey(pr.url) : undefined;
    const relatedThreadIds = new Set<string>(threadIdsByTaskId.get(task.id) ?? []);
    if (task.threadId) relatedThreadIds.add(task.threadId);
    const taskLinks = [...relatedThreadIds].flatMap((tid) => linksByThreadId.get(tid) ?? []);
    const extraPrKeys = taskLinks.map(linkPrKey).filter((k): k is string => Boolean(k));
    const extraUrlKeys = taskLinks.map((link) => (link.url ? normalizeUrlKey(link.url) : "")).filter(Boolean);
    const linkKeywords = taskLinks.flatMap((link) => [link.title, link.externalId, link.url].filter((v): v is string => Boolean(v)));
    const boost = task.status === "archived" || task.status === "shipped"
      ? -4
      : task.status === "needs_decision" || task.status === "working"
        ? 3
        : 2;
    const live = liveTaskIds.has(task.id) || (task.threadId ? liveThreadIds.has(task.threadId) : false);
    const keywords = [
      task.key,
      task.status,
      taskStatuses[task.status],
      ...task.labels,
      project?.name,
      pr?.repo,
      pr ? `#${pr.number}` : undefined,
      pr ? `PR #${pr.number}` : undefined,
      pr ? `PR ${pr.number}` : undefined,
      pr?.url,
      ...linkKeywords,
      task.description ? task.description.slice(0, 240) : undefined,
    ].filter((value): value is string => Boolean(value));
    const chips: PaletteChip[] = [
      { label: "Task", kind: "type" },
      { label: task.key, kind: "key", mono: true },
      ...(developerMode && pr ? [{ label: `PR #${pr.number}`, kind: "pr" as const, mono: true }] : []),
    ];
    return {
      key: `task:${task.id}`, category: "tasks", group: "Tasks", title: task.title, mono: true,
      subtitle: [taskStatuses[task.status], project?.name, roleName(task.ownerRoleId)].filter(Boolean).join(" · "),
      typeLabel: "Task", chips, keywords, recencyMs: ms(task.updatedAt),
      boost, remote: remoteTaskIds.has(task.id), live,
      icon: <StatusIcon status={task.status} />,
      dedupe: {
        kind: "task",
        canonicalKey: `task:${task.id}`,
        taskId: task.id,
        taskKey: task.key,
        threadId: task.threadId,
        projectId: task.projectId,
        url: pr?.url,
        urlKey: prUrlKey,
        prKey,
        prNumber: pr?.number,
        extraPrKeys,
        extraUrlKeys,
        live,
        showPrBadge: developerMode,
      },
      run: () => openTask(task.id),
    };
  }));
  push(...source.secretRequests.filter((item) => item.status === "pending").map((request): PaletteItem => ({
    key: `secret:${request.id}`, category: "tasks", group: "Waiting on you", title: request.title, subtitle: request.reason,
    typeLabel: "Secret", chips: [{ label: "Secret", kind: "type" }],
    keywords: ["secret", "credential", "waiting", ...request.fields.map((field) => field.label)], recencyMs: ms(request.createdAt), boost: 4,
    // Complete it inline in its chat; requests without a thread live in Settings → Secrets & Data.
    icon: <KeyRound size={15} />,
    dedupe: { kind: "other", canonicalKey: `secret:${request.id}` },
    run: () => request.threadId ? openThread(request.threadId) : openSettings("secrets"),
  })));

  /* ---- Memory: Matters (recent ones locally, older ones through search) ---- */
  const matters = [...new Map([...source.matters.filter((m) => !m.archivedAt), ...remote.matters].map((m) => [m.id, m])).values()];
  const remoteMatterIds = new Set(remote.matters.map((m) => m.id));
  push(...matters.map((matter): PaletteItem => ({
    key: `matter:${matter.id}`, category: "memory", group: "Memories", title: matter.title, subtitle: clip(matter.summary, 140),
    meta: matter.archivedAt ? "Archived" : undefined,
    typeLabel: "Memory", chips: [{ label: "Memory", kind: "type" }],
    keywords: ["memory", "remember", ...matter.associations.map((a) => a.entityType)], recencyMs: ms(matter.lastOccurredAt), remote: remoteMatterIds.has(matter.id),
    icon: <Brain size={15} />,
    dedupe: { kind: "other", canonicalKey: `matter:${matter.id}` },
    run: () => openMatter(matter.id),
  })));

  /* ---- History: recently visited (landing-only), bookmarks, browser history, clips ---- */
  const tabLabel = (tab: PaletteSettingsTab) => SETTINGS_TABS.find((item) => item.tab === tab)?.title ?? tab;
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
    let label = navLocationLabel(location, world);
    if (location.section === "agents" && location.threadId) {
      const thr = threadById.get(location.threadId);
      const linked = thr?.taskId ? taskById.get(thr.taskId) : undefined;
      if (linked && (thr?.kind === "task_thread" || linked.threadId === thr?.id)) label = `${linked.key}: ${linked.title}`;
      else if (thr?.title) label = thr.title;
    } else if (location.section === "settings" && location.settingsTab) {
      label = `Settings → ${tabLabel(location.settingsTab as PaletteSettingsTab)}`;
    }
    const navTypeLabel =
      location.section === "board" && location.taskId ? "Task"
        : location.section === "agents" ? "Chat"
          : location.section === "browser" ? "Tab"
            : location.section === "app" ? "Site"
              : location.section === "settings" ? "Setting"
                : placeLabel(location.section);
    push({
      key: `nav:${JSON.stringify(location)}`, category: "history", group: "Recently visited", title: label,
      subtitle: location.section === "app" ? "Web App" : placeLabel(location.section), meta: index === 0 ? "Previous" : undefined,
      typeLabel: navTypeLabel, chips: [{ label: navTypeLabel, kind: "type" }],
      keywords: ["recent", "visited", "back"], boost: -3,
      icon: app ? <WebAppIcon app={app} /> : <Icon size={15} />,
      dedupe: {
        kind: "nav",
        canonicalKey: navCanonicalKey(location),
        navRank: index,
        appId: location.appId,
        tabId: location.tabId ?? location.browserTabId,
        taskId: location.taskId,
        threadId: location.threadId,
      },
      run: () => openNavLocation(location),
    });
  });

  const openBrowserTabs = source.browserTabs.filter((tab) => !tab.appId);
  const openUrlKeys = new Set(openBrowserTabs.map((tab) => normalizeUrlKey(tab.url)).filter(Boolean));
  const openPrKeys = new Set(openBrowserTabs.map((tab) => prIdentityKey(tab.url)).filter((k): k is string => Boolean(k)));
  const isUrlOpen = (urlKey: string, prKey?: string) => (Boolean(urlKey) && openUrlKeys.has(urlKey)) || (Boolean(prKey) && openPrKeys.has(prKey!));

  const bookmarkByUrlKey = new Map<string, PaletteItem>();
  const bookmarkByPrKey = new Map<string, PaletteItem>();
  for (const bookmark of source.browserBookmarks as BrowserBookmark[]) {
    const urlKey = normalizeUrlKey(bookmark.url);
    const prKey = prIdentityKey(bookmark.url);
    const row: PaletteItem = {
      key: `bookmark:${bookmark.url}`, category: "history", group: "Bookmarks", title: bookmark.title || urlHost(bookmark.url), subtitle: hostLabel(bookmark.url),
      meta: isUrlOpen(urlKey, prKey) ? "Open" : undefined,
      typeLabel: "Bookmark", chips: [{ label: "Bookmark", kind: "type" }],
      keywords: [bookmark.url, "bookmark"], recencyMs: ms(bookmark.createdAt), boost: 1,
      icon: <Bookmark size={15} />,
      dedupe: { kind: "bookmark", canonicalKey: `bookmark:${urlKey || bookmark.url}`, url: bookmark.url, urlKey, prKey },
      run: () => openUrl(bookmark.url),
    };
    if (urlKey && !bookmarkByUrlKey.has(urlKey)) bookmarkByUrlKey.set(urlKey, row);
    if (prKey && !bookmarkByPrKey.has(prKey)) bookmarkByPrKey.set(prKey, row);
    push(row);
  }
  for (const entry of remote.browserHistory) {
    const urlKey = normalizeUrlKey(entry.url);
    const prKey = prIdentityKey(entry.url);
    const existingBookmark = (prKey ? bookmarkByPrKey.get(prKey) : undefined) ?? (urlKey ? bookmarkByUrlKey.get(urlKey) : undefined);
    if (existingBookmark) {
      if (entry.title && !existingBookmark.keywords?.includes(entry.title)) {
        existingBookmark.keywords = [...(existingBookmark.keywords ?? []), entry.title];
      }
      continue;
    }
    push({
      key: `history:${entry.url}`, category: "history", group: "Browser history", title: entry.title || urlHost(entry.url), subtitle: hostLabel(entry.url),
      meta: isUrlOpen(urlKey, prKey) ? "Open" : undefined,
      typeLabel: "History", chips: [{ label: "History", kind: "type" }],
      keywords: [entry.url, "history"], recencyMs: ms(entry.visitedAt),
      icon: <Favicon url={entry.favIconUrl} />,
      dedupe: { kind: "history", canonicalKey: `history:${urlKey || entry.url}`, url: entry.url, urlKey, prKey },
      run: () => openUrl(entry.url),
    });
  }
  push(...remote.clips.map((item): PaletteItem => ({
    key: `clip:${item.id}`, category: "history", alsoIn: ["apps"], group: "Clips", title: item.title, subtitle: clip(item.summary?.replace(/\s+/g, " "), 100),
    typeLabel: "Clip", chips: [{ label: "Clip", kind: "type" }],
    keywords: ["clip", "recording", "video", ...(item.transcript ? [item.transcript.slice(0, 600)] : []), ...(item.summary ? [item.summary.slice(0, 300)] : [])],
    recencyMs: ms(item.updatedAt), icon: <Video size={15} />,
    dedupe: { kind: "other", canonicalKey: `clip:${item.id}` },
    run: () => openClip(item.id),
  })));

  /* ---- Settings & switchers ---- */
  push(...filterSettingsEntries(SETTINGS_TABS, developerMode).map((entry): PaletteItem => ({
    key: `settings-${entry.id}`, category: "settings", group: "Settings", title: `Settings: ${entry.title}`,
    meta: source.section === "settings" && (source.settingsTab as string) === entry.tab ? "Current" : undefined,
    typeLabel: "Setting", chips: [{ label: "Setting", kind: "type" }],
    keywords: ["settings", "preferences", ...entry.keywords], icon: <Settings2 size={15} />,
    dedupe: { kind: "other", canonicalKey: `setting:${entry.tab}` },
    run: () => openSettings(entry.tab as SettingsTab),
  })));
  push(...filterSettingsEntries(SETTINGS_DIRECTORY, developerMode).map((entry): PaletteItem => ({
    key: `setting:${entry.id}`, category: "settings", group: "Settings", title: entry.title, subtitle: `Settings → ${tabLabel(entry.tab)}`,
    typeLabel: "Setting", chips: [{ label: "Setting", kind: "type" }],
    keywords: ["settings", ...entry.keywords], boost: 1, icon: <Settings2 size={15} />,
    dedupe: { kind: "other", canonicalKey: `setting-item:${entry.id}` },
    run: () => openSettings(entry.tab as SettingsTab),
  })));
  const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
  push({
    key: "theme-toggle", category: "settings", alsoIn: ["commands"], group: "Switch", title: `Switch to ${nextTheme} mode`, meta: `Now ${resolvedTheme}`,
    typeLabel: "Setting", chips: [{ label: "Setting", kind: "type" }],
    keywords: ["toggle theme", "dark mode", "light mode", "appearance", "theme"], quick: true, boost: 2,
    icon: nextTheme === "dark" ? <Moon size={15} /> : <Sun size={15} />,
    dedupe: { kind: "other", canonicalKey: "cmd:theme-toggle" },
    run: () => opts.setTheme(nextTheme),
  });
  if (opts.theme !== "system") {
    push({
      key: "theme-system", category: "settings", alsoIn: ["commands"], group: "Switch", title: "Use system theme",
      typeLabel: "Setting", chips: [{ label: "Setting", kind: "type" }],
      keywords: ["theme", "appearance", "auto", "os"],
      icon: <Moon size={15} />,
      dedupe: { kind: "other", canonicalKey: "cmd:theme-system" },
      run: () => opts.setTheme("system"),
    });
  }
  const pods = [...source.podConfig.pods];
  for (const pod of source.pods) if (!pods.some((item) => item.baseUrl === pod.baseUrl)) pods.push({ name: pod.name, baseUrl: pod.baseUrl, podId: pod.id });
  push(...pods.map((pod): PaletteItem => {
    const name = pod.name || source.pods.find((item) => item.baseUrl === pod.baseUrl)?.name || urlHost(pod.baseUrl);
    const connected = pod.baseUrl === source.origin;
    return {
      key: `pod:${pod.baseUrl}`, category: "settings", alsoIn: ["commands"], group: "Switch", title: `Switch pod: ${name}`, subtitle: hostLabel(pod.baseUrl),
      meta: connected ? "Connected" : undefined,
      typeLabel: "Setting", chips: [{ label: "Setting", kind: "type" }],
      keywords: ["pod", "server", "connect", "mesh"], boost: connected ? -2 : 0,
      icon: <Server size={15} />,
      dedupe: { kind: "other", canonicalKey: `pod:${pod.baseUrl}` },
      run: () => { if (!connected) pinPod(pod.baseUrl); },
    };
  }));
  if (source.podMode === "pinned" && pods.length > 1) {
    push({
      key: "pod-auto", category: "settings", alsoIn: ["commands"], group: "Switch", title: "Switch pod: Auto (fastest)",
      typeLabel: "Setting", chips: [{ label: "Setting", kind: "type" }],
      keywords: ["pod", "auto", "failover", "fastest"],
      icon: <Server size={15} />,
      dedupe: { kind: "other", canonicalKey: "cmd:pod-auto" },
      run: () => setPodMode("auto"),
    });
  }

  /* ---- Commands & navigation ---- */
  const debugTarget = currentChatTarget(source);
  const commands: Omit<PaletteItem, "category">[] = [
    { key: "new", group: "Commands", title: "Create task", meta: "C", quick: true, keywords: ["new task", "add"], icon: <Plus size={15} />, run: opts.newTask },
    { key: "new-tab", group: "Commands", title: "New browser tab", meta: `${modKey}T`, quick: true, icon: <Globe size={15} />, run: async () => { const tab = await openBrowserTab({ activate: true }); openBrowser(tab.tabId); } },
    { key: "new-chat", group: "Commands", title: "New chat", meta: `${modKey}N`, quick: true, icon: <MessageSquare size={15} />, run: () => useHelmStore.getState().startNewChat() },
    { key: "back", group: "Commands", title: "Go back", meta: `${modKey}[`, keywords: ["previous", "history", "navigate"], icon: <ArrowLeft size={15} />,
      run: () => { if (!useHelmStore.getState().goBack()) notify("Nothing to go back to"); } },
    { key: "forward", group: "Commands", title: "Go forward", meta: `${modKey}]`, keywords: ["next", "history", "navigate"], icon: <ArrowRight size={15} />,
      run: () => { if (!useHelmStore.getState().goForward()) notify("Nothing to go forward to"); } },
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
    ...(developerMode && debugTarget ? [{
      key: "copy-debug-link", group: "Commands", title: "Copy debug link for this chat", keywords: ["debug", "share", "hub", "helm://"], quick: true, icon: <Bug size={15} />,
      run: () => copyChatDebugLink(debugTarget, "auto", { callSystem: useHelmStore.getState().callSystem, notify }),
    }] : []),
    { key: "browser-history", group: "Commands", title: "Browser: History", meta: `${modKey}Y`, icon: <Clock size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("history"); } },
    { key: "browser-downloads", group: "Commands", title: "Browser: Downloads", meta: `⇧${modKey}J`, icon: <Download size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("downloads"); } },
    { key: "browser-extensions", group: "Commands", title: "Browser: Extensions", icon: <Puzzle size={15} />, run: () => { navigate("browser"); useHelmStore.getState().setBrowserPanel("extensions"); } },
    { key: "ublock-dashboard", group: "Commands", title: "uBlock Origin: Open Dashboard", keywords: ["ad blocker"], icon: <Shield size={15} />, run: () => useHelmStore.getState().nativeBrowser?.openExtensionOptions?.({ id: "bundled:ublock-origin" }) },
    { key: "record-clip", group: "Commands", title: "Record Clip (Loom)", meta: customShortcut(navShortcutKeyForSection("clips")) ?? `⇧${modKey}2`, keywords: ["screen recording", "video"], icon: <Video size={15} />, run: () => navigate("clips") },
    { key: "keyboard-shortcuts", group: "Commands", title: "Keyboard shortcuts", keywords: ["hotkeys", "keybindings", "custom shortcuts", "remap"], quick: true, icon: <Keyboard size={15} />, run: () => openSettings("shortcuts") },
    ...(opts.pointAsk ? [{
      key: "point-ask", group: "Commands", title: "Ask Helm", meta: pointAskMeta(), icon: <Crosshair size={15} />,
      // Let the palette close (and its focus restore) before the overlay grabs the screen.
      run: () => { window.setTimeout(() => { void startPointAsk().catch((error: Error) => useHelmStore.getState().notify(error.message)); }, 60); },
    }] : []),
    { key: "new-web-app", group: "Commands", title: "Add site", keywords: ["web app", "new site"], icon: <Plus size={15} />, run: () => openWebAppModal({}) },

    ...sectionItems.map(({ id, label, icon: Icon, shortcut }) => {
      const placeKey = (id === "board" || id === "apps" || id === "clips" || id === "settings") ? `section:${id}` as PlaceKey : undefined;
      return {
        key: `go-${id}`, group: "Navigate", title: `Go to ${label}`,
        meta: customShortcut(navShortcutKeyForSection(id as NavShortcutSectionId)) ?? (placeKey ? placeSlotMeta(placeKey) : undefined) ?? (placeKey ? undefined : sectionMeta(shortcut)),
        // Work was called the Board: typing "board" still finds it.
        keywords: id === "board" ? ["board"] : undefined, quick: true, icon: <Icon size={15} />, run: () => navigate(id),
      };
    }),
    // Parts of the Apps section that have no sidebar row of their own.
    { key: "go-apps-scripted", group: "Navigate", title: "Go to Scripted apps", icon: <LayoutDashboard size={15} />, run: () => useHelmStore.getState().openApps("scripted") },
    { key: "go-apps-automations", group: "Navigate", title: "Go to Automations", icon: <Zap size={15} />, run: () => useHelmStore.getState().openApps("automations") },
    { key: "go-settings", group: "Navigate", title: "Go to Settings", meta: customShortcut(navShortcutKeyForSection("settings")) ?? `${modKey},`, keywords: ["open settings", "preferences"], quick: true, icon: <Settings2 size={15} />, run: () => openSettings() },
  ];
  push(...commands.map((item): PaletteItem => ({
    ...item,
    category: "commands",
    typeLabel: "Command",
    chips: [{ label: "Command", kind: "type" }],
    dedupe: { kind: "other", canonicalKey: `cmd:${item.key}` },
  })));
  return items;
}

const CATEGORY_LABEL = Object.fromEntries(PALETTE_CATEGORIES.map((item) => [item.id, item.label])) as Record<PaletteCategory, string>;
const inCategory = (item: PaletteItem, category: PaletteCategory) => category === "all" || item.category === category || !!item.alsoIn?.includes(category);

/**
 * What the palette shows for `query` in `category`. Empty query in All: a deduplicated "Jump back in" landing
 * (recent places + open tabs, recent chats, recent tasks, quick actions). Empty query in a pill: everything in it,
 * most recent first. Otherwise entity-first deduplicated & ranked results ("Top hits" across categories, then grouped).
 */
export function paletteSections(
  items: readonly PaletteItem[],
  query: string,
  category: PaletteCategory,
  now = Date.now(),
  opts: { developerMode?: boolean } = {},
): PaletteSection<PaletteItem>[] {
  const secondaryShortcut = secondaryShortcutLabel();
  if (!query.trim() && category === "all") {
    return buildLandingSections(items, { developerMode: opts.developerMode, now, secondaryShortcut });
  }
  const { items: deduped } = dedupePaletteItems(items, {
    category,
    query,
    developerMode: opts.developerMode,
    now,
    secondaryShortcut,
  });
  const scoped = category === "all" ? deduped : deduped.filter((item) => inCategory(item, category));
  const ranked = rankPaletteItems(scoped, query, "all", now);
  return groupPaletteResults(ranked, { category });
}

/* ------------------------------------------------------------------------ */
/* Remote data: fetched on open (cached briefly) and per query               */
/* ------------------------------------------------------------------------ */

export type OpenData = Pick<PaletteRemote, "studioApps" | "automations" | "clips"> & { recentHistory: BrowserHistoryEntry[] };
export type QueryData = Pick<PaletteRemote, "threadHits" | "tasks" | "matters"> & { history: BrowserHistoryEntry[] };

/** What the loaders talk to (the live store in the app; fakes in tests). */
export interface PaletteFetchDeps {
  call: HelmState["call"];
  callSystem: HelmState["callSystem"];
  nativeBrowser?: Pick<DesktopBrowserApi, "listHistory">;
}

/**
 * Lists the palette loads when it opens: Studio Apps, Scripted Apps / Automations, Clips and recent
 * browser history. Each lands through `merge` as soon as it arrives; a failing or missing method (offline pod, older
 * pod, plain browser) is simply skipped. Never rejects.
 */
export async function loadPaletteOpenData(deps: PaletteFetchDeps, signal: AbortSignal, merge: (patch: Partial<OpenData>) => void): Promise<void> {
  const land = (patch: Partial<OpenData>) => { if (!signal.aborted) merge(patch); };
  await Promise.allSettled([
    deps.callSystem("studio.list", {}, signal).then(({ items }) => land({ studioApps: items })),
    deps.callSystem("automations.list", {}, signal).then(({ items }) => land({ automations: items })),
    deps.callSystem("clips.list", {}, signal).then(({ clips }) => land({ clips })),
    deps.nativeBrowser?.listHistory ? deps.nativeBrowser.listHistory({ limit: 200 }).then((recentHistory) => land({ recentHistory })) : Promise.resolve(),
  ]);
}

/**
 * Pod-side search for typed text: task by key (`T-12`) or `tasks.list`, `threads.search` (message contents),
 * `memory.matters.search` (Matters) and native browser history. Same contract as `loadPaletteOpenData`.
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
    deps.call("memory.matters.search", { query: text, limit: 8 }, signal).then(({ matters }) => land({ matters })),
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

export function CommandPalette({
  close,
  newTask,
  developerMode: developerModeProp,
}: {
  close: () => void;
  newTask: () => void;
  developerMode?: boolean;
}) {
  const source = useHelmStore(useShallow(paletteSource));
  const { theme, setTheme } = useThemePref(useShallow((state) => ({ theme: state.theme, setTheme: state.setTheme })));
  const storeDevMode = useIsDeveloperMode();
  const developerMode = developerModeProp ?? storeDevMode;

  useOverlayModal();
  const [query, setQuery] = useState("");
  const [pill, setPill] = useState<PaletteCategory>("all");
  const [selected, setSelected] = useState(0);
  const action = useAction();
  const active = useRef<HTMLDivElement>(null);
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
      threadHits: found.threadHits ?? [], tasks: found.tasks ?? [], matters: found.matters ?? [],
      studioApps: open.studioApps ?? [], automations: open.automations ?? [], clips: open.clips ?? [], browserHistory: [...history.values()],
    };
  }, [found, open]);
  // The shell passes fresh callbacks each render: read them through a ref so items only rebuild when data changes.
  const handlers = useRef({ newTask });
  handlers.current = { newTask };
  const items = useMemo(() => buildPaletteItems(source, remote, {
    newTask: () => handlers.current.newTask(),
    theme, setTheme, pointAsk: !!getDesktopBridge()?.pointAsk, developerMode,
  }), [source, remote, theme, setTheme, developerMode]);
  const sections = useMemo(() => paletteSections(items, text, category, Date.now(), { developerMode }), [items, text, category, developerMode]);
  const rows = useMemo(() => sections.flatMap((section) => section.items.map((item, index) => ({ item, section: section.title, first: index === 0 }))), [sections]);
  const index = Math.min(selected, Math.max(0, rows.length - 1));
  const activeItem = rows[index]?.item;
  useEffect(() => { active.current?.scrollIntoView({ block: "nearest" }); }, [index]);
  const activate = (item?: PaletteItem) => {
    if (!item) return;
    void action.run(async () => { await item.run(); close(); });
  };
  const activateSecondary = (item?: PaletteItem) => {
    if (!item?.secondaryAction) return;
    const secondary = item.secondaryAction;
    void action.run(async () => { await secondary.run(); close(); });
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
          } else if (event.key === "Enter") {
            event.preventDefault();
            const currentItem = rows[index]?.item;
            if (event.altKey && currentItem?.secondaryAction) activateSecondary(currentItem);
            else activate(currentItem);
          }
        }} />
      <Kbd>Esc</Kbd>
    </div>
    <div role="tablist" aria-label="Filter results" className="flex items-center gap-1 overflow-x-auto border-b border-line px-3 py-2">
      {PALETTE_CATEGORIES.map(({ id, label }) => <button key={id} type="button" role="tab" aria-selected={category === id} tabIndex={-1} data-pill={id}
        onMouseDown={(event) => event.preventDefault()} onClick={() => choosePill(id)}
        className={cx("h-6 shrink-0 rounded-full px-2.5 text-xs transition-colors duration-75", category === id ? "bg-active font-medium text-fg" : "text-fg-3 hover:bg-hover hover:text-fg-2")}>{label}</button>)}
    </div>
    <div className="max-h-[min(460px,58vh)] overflow-y-auto p-2" role="listbox" aria-label="Results">
      {rows.map(({ item, section, first }, i) => {
        const chips = item.chips?.length ? item.chips : item.typeLabel ? [{ label: item.typeLabel, kind: "type" as const }] : [];
        return <div key={`${section}:${item.key}`}>
          {first && <p className={cx("section-title px-2.5 pb-1.5", i === 0 ? "pt-1" : "pt-3")}>{section}</p>}
          <div ref={i === index ? active : undefined} role="option" aria-selected={i === index} data-key={item.key}
            onMouseEnter={() => setSelected(i)}
            onClick={() => { if (!action.busy) activate(item); }}
            className={cx(
              "flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors duration-75",
              i === index ? "bg-active text-fg" : "text-fg-2",
              action.busy && "pointer-events-none opacity-60",
            )}>
            <span className={cx("grid w-4 shrink-0 place-items-center", i === index ? "text-fg" : "text-fg-3")}>{item.icon}</span>
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="min-w-0 shrink truncate text-[13.5px]">{item.title}</span>
              {item.subtitle && <span className="min-w-0 flex-1 truncate text-xs text-fg-3">{item.subtitle}</span>}
            </span>
            {(item.live || item.unread || item.bookmarked || item.badges) && (
              <span className="flex shrink-0 items-center gap-1 text-fg-3">
                {item.live && <span aria-label="Running"><Spinner size={11} /></span>}
                {item.unread && <span className="size-1.5 rounded-full bg-info" aria-label="Unread" />}
                {item.bookmarked && <Bookmark size={11} aria-label="Bookmarked" />}
                {item.badges}
              </span>
            )}
            {item.meta && <span className={cx("shrink-0 text-xs text-fg-3", item.mono && "font-mono")}>{item.meta}</span>}
            {chips.length > 0 && (
              <span data-palette-chips={item.key} className="inline-flex shrink-0 items-center gap-1 rounded border border-line bg-surface/60 px-1.5 py-0.5 text-2xs text-fg-3">
                {chips.map((chip, chipIdx) => (
                  <span key={`${chip.kind ?? "c"}-${chip.label}-${chipIdx}`} data-chip={chip.kind} className={cx("inline-flex items-center gap-1", chip.mono && "font-mono")}>
                    {chipIdx > 0 && <span aria-hidden="true" className="opacity-45">·</span>}
                    <span>{chip.label}</span>
                  </span>
                ))}
              </span>
            )}
            {item.secondaryAction && (
              <button
                type="button"
                tabIndex={-1}
                disabled={action.busy}
                data-secondary-action={item.key}
                title={`${item.secondaryAction.label} (${item.secondaryAction.shortcut})`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation();
                  activateSecondary(item);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-2xs font-medium text-fg-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-fg"
              >
                <span>{item.secondaryAction.shortLabel}</span>
              </button>
            )}
            {i === index && <CornerDownLeft size={13} className="shrink-0 text-fg-3" />}
          </div>
        </div>;
      })}
      {!rows.length && <p className="px-3 py-10 text-center text-sm text-fg-3">{searching ? "Searching…" : text ? `No results for “${text}”` : `Nothing in ${CATEGORY_LABEL[category]} yet`}</p>}
    </div>
    <footer className="flex h-10 items-center gap-4 border-t border-line px-4 text-2xs text-fg-3">
      <span className="flex items-center gap-1.5"><Kbd>↑</Kbd><Kbd>↓</Kbd> navigate</span>
      <span className="flex items-center gap-1.5"><Kbd>↵</Kbd> open</span>
      {activeItem?.secondaryAction && (
        <span className="flex items-center gap-1.5" data-secondary-hint>
          <Kbd>{activeItem.secondaryAction.shortcut}</Kbd> {activeItem.secondaryAction.label.toLowerCase()}
        </span>
      )}
      <span className="flex items-center gap-1.5"><Kbd>Tab</Kbd> filter</span>
      <span className="hidden items-center gap-1 sm:flex" title="Prefixes: > commands · # tasks · @ chats · / tabs · ? memory · , settings">
        <FileText size={11} /> <span className="font-mono">&gt; # @ / ? ,</span>
      </span>
      <span className="ml-auto flex items-center gap-1.5">Helm<Kbd>{modKey}</Kbd><Kbd>P</Kbd></span>
    </footer>
  </dialog>, document.body);
}
