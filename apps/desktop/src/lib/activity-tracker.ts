import {
  activityTargetKey,
  sanitizeActivityUrl,
  type ActivityKind,
  type AgentRole,
  type PodBrowserTab,
  type Project,
  type Task,
  type Thread,
  type UserActivityEntry,
  type UserActivityInput,
  type UserViewContext,
  type WebApp,
} from "@helm/protocol";
import { currentTab } from "./browser";

/**
 * Unified Helm navigation tracker. Pure logic (no React / Zustand / IPC):
 * `deriveActivityView` maps a store snapshot to "where the owner is", and
 * `ActivityTracker` turns a stream of those views into visits with dwell
 * times, a local ring buffer (instant Talk to Agent context), and debounced
 * `activity.record` batches for the pod. Wiring lives in `activity-wiring.ts`.
 */

/** The store fields the tracker reads (a structural subset of `HelmState`). */
export interface ActivitySnapshot {
  section: string;
  activeAppId?: string;
  activeAppTabs?: Readonly<Record<string, number>>;
  activeBrowserTabId?: number;
  browserTabs: readonly PodBrowserTab[];
  webApps: readonly Pick<WebApp, "id" | "name">[];
  taskId?: string;
  tasks: readonly Pick<Task, "id" | "key" | "title" | "projectId">[];
  projects: readonly Pick<Project, "id" | "name">[];
  activeProjectId?: string | null;
  threadId?: string;
  threads: readonly Pick<Thread, "id" | "title" | "kind" | "roleId" | "taskId">[];
  agentRoleId?: string;
  roles: readonly Pick<AgentRole, "id" | "name" | "slug">[];
  settingsTab?: string;
  memoryEntity?: string;
  /** Selection a view reported (selected macro / clip) for the section it belongs to. */
  viewDetail?: { section: string; entityId: string; title?: string };
}

/** One place in Helm, before it becomes a visit. */
export type ActivityView = Omit<UserActivityInput, "id" | "ts" | "dwellMs" | "source">;

const SETTINGS_LABELS: Record<string, string> = {
  general: "General", approvals: "Approvals", permissions: "Permissions", dictation: "Dictation", browser: "Browser",
  pods: "Pods & Mesh", hub: "Helm Hub", integrations: "Integrations", harnesses: "Harnesses", secrets: "Secrets", updates: "Updates",
};

const isBlankUrl = (url?: string) => !url || url === "about:blank" || url.startsWith("about:blank");

function compact<T extends object>(obj: T): T {
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) if (record[key] === undefined || record[key] === "") delete record[key];
  return obj;
}

/** Typed builder so literal `kind`s narrow to `ActivityKind`. */
const view = (v: ActivityView): ActivityView => compact(v);

/** Where the owner is in Helm right now, or `undefined` for views not worth recording (blank tabs). */
export function deriveActivityView(s: ActivitySnapshot): ActivityView | undefined {
  const project = s.activeProjectId ? s.projects.find((p) => p.id === s.activeProjectId) : undefined;
  if (s.taskId && (s.section === "board" || s.section === "inbox")) {
    const task = s.tasks.find((t) => t.id === s.taskId || t.key === s.taskId);
    return view({
      kind: "task", section: s.section, title: task?.title ?? "Task", subtitle: task?.key, entityId: s.taskId,
      projectId: task?.projectId ?? project?.id,
    });
  }
  switch (s.section) {
    case "app": {
      if (!s.activeAppId) return undefined;
      const app = s.webApps.find((a) => a.id === s.activeAppId);
      const tab = currentTab({ ...s, section: "app" });
      if (tab && isBlankUrl(tab.url)) return undefined;
      return view({
        kind: "web_app", section: "app", title: tab?.title || app?.name || "Web App", appId: s.activeAppId, appName: app?.name,
        tabId: tab?.tabId, url: tab?.url ? sanitizeActivityUrl(tab.url) : undefined,
      });
    }
    case "browser": {
      const tab = currentTab({ ...s, section: "browser" });
      if (!tab || isBlankUrl(tab.url)) return undefined;
      return view({ kind: "browser_tab", section: "browser", title: tab.title || tab.url, tabId: tab.tabId, url: sanitizeActivityUrl(tab.url) });
    }
    case "board":
      return view({ kind: "board", section: "board", title: "Board", subtitle: project?.name ?? "All projects", projectId: project?.id });
    case "agents": {
      const thread = s.threadId ? s.threads.find((t) => t.id === s.threadId) : undefined;
      const role = s.roles.find((r) => r.id === (thread?.roleId ?? s.agentRoleId));
      if (s.threadId) {
        const title = thread?.title?.trim() || (thread?.kind === "role_main" && role ? `${role.name} main chat` : "Chat");
        return view({ kind: "thread", section: "agents", title, subtitle: role ? `@${role.slug}` : undefined, entityId: s.threadId });
      }
      if (!role) return view({ kind: "agent", section: "agents", title: "Agents" });
      return view({ kind: "agent", section: "agents", title: role.name, subtitle: `@${role.slug}`, entityId: role.id });
    }
    case "inbox":
      return view({ kind: "inbox", section: "inbox", title: "Inbox", subtitle: project?.name, projectId: project?.id });
    case "macros":
    case "clips": {
      const kind: ActivityKind = s.section === "macros" ? "macro" : "clip";
      const detail = s.viewDetail?.section === s.section ? s.viewDetail : undefined;
      const fallback = s.section === "macros" ? "Macros" : "Clips";
      return view({ kind, section: s.section, title: detail?.title || fallback, entityId: detail?.entityId });
    }
    case "memory":
      return view({ kind: "memory", section: "memory", title: "Memory", subtitle: s.memoryEntity, entityId: s.memoryEntity });
    case "settings":
      return view({
        kind: "settings", section: "settings", title: "Settings",
        subtitle: s.settingsTab ? SETTINGS_LABELS[s.settingsTab] ?? s.settingsTab : undefined,
      });
    default:
      return undefined;
  }
}

/** Snapshot of the owner's OS focus when Talk to Agent started (from Electron). */
export interface OsFocusInfo {
  helmFocused: boolean;
  focusedOsApp?: string;
  focusedOsWindowTitle?: string;
}

/** A visit in the local ring buffer. */
export type LocalActivityEntry = UserActivityEntry;

export interface ActivityTrackerOptions {
  /** Ship a batch to the pod. Rejects (offline) → the batch is retried with the next flush. */
  send: (batch: { entries: UserActivityInput[]; current?: UserViewContext }) => Promise<unknown>;
  /** Owner preference "Share screen & navigation context with agents". */
  isEnabled?: () => boolean;
  /** Whether the pod is reachable right now (skips flushing while offline). */
  isOnline?: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: () => string;
  /** Settle time before a new view counts as a visit (SPA redirects / title flicker). */
  debounceMs?: number;
  /** Batch window for `activity.record`. */
  flushMs?: number;
  /** Local ring buffer size. */
  bufferSize?: number;
  /** Project names for `UserViewContext.projectName`. */
  projectName?: (id: string) => string | undefined;
  source?: UserActivityInput["source"];
}

interface OpenVisit {
  entry: LocalActivityEntry;
  key: string;
  startedAt: number;
}

const MAX_QUEUE = 200;
let idCounter = 0;
const defaultId = () => `v${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export class ActivityTracker {
  private readonly buffer: LocalActivityEntry[] = [];
  private readonly queue = new Map<string, UserActivityInput>();
  private visit?: OpenVisit;
  /** Latest observed view (may still be settling). */
  private latest?: { view: ActivityView; key: string; since: number };
  private settleTimer?: unknown;
  private flushTimer?: unknown;
  private flushing?: Promise<void>;
  private readonly o: Required<Omit<ActivityTrackerOptions, "projectName">> & Pick<ActivityTrackerOptions, "projectName">;

  constructor(opts: ActivityTrackerOptions) {
    this.o = {
      isEnabled: () => true,
      isOnline: () => true,
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      newId: defaultId,
      debounceMs: 800,
      flushMs: 1500,
      bufferSize: 50,
      source: "desktop",
      ...Object.fromEntries(Object.entries(opts).filter(([, value]) => value !== undefined)),
    } as typeof this.o;
  }

  get enabled(): boolean {
    return this.o.isEnabled();
  }

  /** Feed the current view (call on every relevant store change; duplicates are cheap no-ops). */
  observe(view: ActivityView | undefined): void {
    if (!this.enabled) {
      // Sharing off: keep nothing, so turning it back on never resurfaces older history.
      if (this.buffer.length || this.visit || this.latest || this.queue.size) this.clear();
      return;
    }
    if (!view) {
      // Blank tab / unrecorded view: drop a still-settling view; the open visit stays "current".
      this.cancelSettle();
      this.latest = undefined;
      return;
    }
    const key = activityTargetKey(view);
    const now = this.o.now();
    // Same place as the open visit: refresh its title in place (SPA title updates), no new visit.
    if (this.visit && this.visit.key === key) {
      this.cancelSettle();
      this.latest = { view, key, since: this.visit.startedAt };
      if (view.title !== this.visit.entry.title || view.subtitle !== this.visit.entry.subtitle) {
        this.visit.entry = { ...this.visit.entry, ...view };
        this.replaceInBuffer(this.visit.entry);
        this.enqueue(this.visit.entry);
      }
      return;
    }
    if (this.latest?.key === key && this.settleTimer !== undefined) {
      this.latest = { view, key, since: this.latest.since };
      return;
    }
    this.cancelSettle();
    this.latest = { view, key, since: now };
    this.settleTimer = this.o.setTimer(() => {
      this.settleTimer = undefined;
      this.commit();
    }, this.o.debounceMs);
  }

  private cancelSettle(): void {
    if (this.settleTimer !== undefined) this.o.clearTimer(this.settleTimer);
    this.settleTimer = undefined;
  }

  /** The settled view becomes a visit; the previous visit gets its dwell time. */
  private commit(): void {
    const latest = this.latest;
    if (!latest || !this.enabled || this.visit?.key === latest.key) return;
    this.closeVisit(latest.since);
    const entry: LocalActivityEntry = {
      ...latest.view,
      id: this.o.newId(),
      ts: new Date(latest.since).toISOString(),
      source: this.o.source,
    };
    this.visit = { entry, key: latest.key, startedAt: latest.since };
    this.buffer.push(entry);
    if (this.buffer.length > this.o.bufferSize) this.buffer.splice(0, this.buffer.length - this.o.bufferSize);
    this.enqueue(entry);
  }

  private closeVisit(endedAt: number): void {
    if (!this.visit) return;
    const dwellMs = Math.max(0, Math.round(endedAt - this.visit.startedAt));
    const closed = { ...this.visit.entry, dwellMs };
    this.replaceInBuffer(closed);
    this.enqueue(closed);
    this.visit = undefined;
  }

  private replaceInBuffer(entry: LocalActivityEntry): void {
    const index = this.buffer.findIndex((e) => e.id === entry.id);
    if (index >= 0) this.buffer[index] = entry;
  }

  /** Record a standalone visit (e.g. the frontmost OS app when Talk to Agent starts outside Helm). */
  recordExternal(view: ActivityView): void {
    if (!this.enabled) return;
    const entry: LocalActivityEntry = { ...view, id: this.o.newId(), ts: new Date(this.o.now()).toISOString(), source: this.o.source };
    this.buffer.push(entry);
    if (this.buffer.length > this.o.bufferSize) this.buffer.splice(0, this.buffer.length - this.o.bufferSize);
    this.enqueue(entry);
  }

  private enqueue(entry: UserActivityInput): void {
    this.queue.set(entry.id!, entry);
    while (this.queue.size > MAX_QUEUE) this.queue.delete(this.queue.keys().next().value!);
    if (this.flushTimer === undefined) {
      this.flushTimer = this.o.setTimer(() => {
        this.flushTimer = undefined;
        void this.flush();
      }, this.o.flushMs);
    }
  }

  /** Send queued visits (+ the current view) to the pod. Failed batches are retried next time. */
  async flush(): Promise<void> {
    if (this.flushing) await this.flushing;
    if (!this.enabled) {
      this.queue.clear();
      return;
    }
    if (!this.queue.size || !this.o.isOnline()) return;
    const entries = [...this.queue.values()];
    this.queue.clear();
    const current = this.getCurrentViewContext();
    this.flushing = (async () => {
      try {
        await this.o.send({ entries, ...(current ? { current } : {}) });
      } catch {
        // Offline / older pod: keep newer updates, restore the rest for the next flush.
        for (const entry of entries) if (!this.queue.has(entry.id!)) this.queue.set(entry.id!, entry);
      }
    })();
    try {
      await this.flushing;
    } finally {
      this.flushing = undefined;
    }
  }

  /** Newest first, current visit included. Empty while sharing is off. */
  getRecentActivity(limit = 10): LocalActivityEntry[] {
    if (!this.enabled) return [];
    return this.buffer.slice(-limit).reverse();
  }

  /** What the owner is looking at (the latest observed view, even if it is still settling). */
  getCurrentViewContext(os?: OsFocusInfo): UserViewContext | undefined {
    if (!this.enabled) return undefined;
    const view = this.latest?.view ?? this.visit?.entry;
    const capturedAt = new Date(this.o.now()).toISOString();
    if (!view) {
      return os ? compact({ capturedAt, helmFocused: os.helmFocused, section: "unknown", focusedOsApp: os.focusedOsApp, focusedOsWindowTitle: os.focusedOsWindowTitle }) as UserViewContext : undefined;
    }
    const entityTitle = view.entityId && (view.kind === "task" || view.kind === "thread" || view.kind === "macro" || view.kind === "clip" || view.kind === "agent")
      ? view.title : undefined;
    const helmFocused = os?.helmFocused ?? true;
    return compact({
      capturedAt,
      helmFocused,
      ...(!helmFocused && { focusedOsApp: os?.focusedOsApp, focusedOsWindowTitle: os?.focusedOsWindowTitle }),
      section: view.section,
      appId: view.appId,
      appName: view.appName,
      tabId: view.tabId,
      url: view.url,
      title: view.title,
      entityId: view.entityId,
      entityTitle,
      projectId: view.projectId,
      projectName: view.projectId ? this.o.projectName?.(view.projectId) : undefined,
    }) as UserViewContext;
  }

  /** Forget everything locally (Clear history / sharing turned off). */
  clear(): void {
    this.cancelSettle();
    if (this.flushTimer !== undefined) this.o.clearTimer(this.flushTimer);
    this.flushTimer = undefined;
    this.buffer.length = 0;
    this.queue.clear();
    this.visit = undefined;
    this.latest = undefined;
  }

  dispose(): void {
    this.clear();
  }
}
