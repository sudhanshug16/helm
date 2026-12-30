import { afterEach, describe, expect, test } from "bun:test";
import {
  helmAgentTemplate, newId, nowIso,
  type AgentId, type AgentRole, type AgentRun, type SecretRequest, type T3CodeWatch, type Task, type TaskId, type Thread, type ThreadId,
} from "@helm/protocol";
import { CHAT_LAST_ACTIVE_KEY, selectChatsToTidy } from "../lib/auto-tidy";
import { DEFAULT_BROWSER_PREFS } from "../lib/browser-features";
import { chatLabel } from "../lib/chat-list";
import { OPEN_CHAT_TABS_KEY } from "../lib/open-chat-tabs";
import { SPLIT_TABS_STORAGE_KEY } from "../lib/split-tabs";
import { SIDEBAR_WORK_ORDER_KEY } from "../lib/work-sidebar";
import { applyEvent, useHelmStore } from "../store/useHelmStore";
import { storeHarness } from "./helpers/store";

const { initial } = storeHarness();
const roleId = newId("agent") as AgentId;
const role: AgentRole = { ...helmAgentTemplate(), id: roleId, createdAt: nowIso(), updatedAt: nowIso() };
const HOUR_MS = 60 * 60 * 1000;

const makeThread = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId,
  kind: "side_chat",
  roleId,
  title,
  status: "active",
  unreadCount: 0,
  autoArchiveOnTaskLand: false,
  createdAt: "2026-12-26T08:00:00.000Z",
  updatedAt: "2026-12-26T08:00:00.000Z",
  ...overrides,
});

const makeTask = (key: string, title: string, status: Task["status"], overrides: Partial<Task> = {}): Task => ({
  id: newId("task") as TaskId,
  key,
  title,
  description: "",
  status,
  priority: "medium",
  labels: [],
  createdBy: "owner",
  createdAt: "2026-12-26T08:00:00.000Z",
  updatedAt: "2026-12-26T08:00:00.000Z",
  ...overrides,
}) as unknown as Task;

const resetStore = () => {
  try {
    localStorage.removeItem(OPEN_CHAT_TABS_KEY);
    localStorage.removeItem(SIDEBAR_WORK_ORDER_KEY);
    localStorage.removeItem(SPLIT_TABS_STORAGE_KEY);
    localStorage.removeItem(CHAT_LAST_ACTIVE_KEY);
  } catch { /* ignore */ }
  useHelmStore.setState({
    ...initial,
    roles: [role],
    defaultRoleId: roleId,
    browserClosedTabs: [],
    browserPrefs: DEFAULT_BROWSER_PREFS,
    chatLastActiveAt: {},
    splitGroups: [],
    openChatTabs: [],
    sidebarWorkOrder: [],
    notices: [],
    noticeActions: [],
  }, true);
};

/* ------------------------------------------------------------------------ */
/* 1. Chat Auto-Tidy + Shipped Task Removal + Primary Task Chat Title       */
/* ------------------------------------------------------------------------ */

describe("Chat auto-tidy & primary task chat title display", () => {
  afterEach(resetStore);

  test("selectChatsToTidy removes shipped/archived task chats & idle unactioned chats while protecting active work", () => {
    const now = Date.parse("2026-12-26T12:00:00.000Z");
    const oldIso = new Date(now - 2 * HOUR_MS).toISOString();
    const freshIso = new Date(now - 10 * 60_000).toISOString();

    const main = makeThread("Main", { kind: "role_main", updatedAt: oldIso });
    const idleSide = makeThread("Old quick question", { updatedAt: oldIso });
    const recentSide = makeThread("Recent brainstorm", { updatedAt: freshIso });
    const unreadSide = makeThread("Unread reply", { unreadCount: 1, updatedAt: oldIso });
    const runningSide = makeThread("Running agent", { updatedAt: oldIso });
    const t3Side = makeThread("Live T3 task", { updatedAt: oldIso });
    const secretSide = makeThread("Needs approval", { updatedAt: oldIso });
    const activeVisible = makeThread("Viewing right now", { updatedAt: oldIso });
    const archivedShipped = makeThread("T-10: Shipped", { kind: "task_thread", status: "archived", updatedAt: freshIso });
    const workingTask = makeTask("T-20", "In progress feature", "working");
    const workingTaskChat = makeThread("T-20: In progress feature", { kind: "task_thread", taskId: workingTask.id, updatedAt: oldIso });
    const shippedTask = makeTask("T-21", "Already shipped", "shipped");
    const shippedTaskChat = makeThread("T-21: Already shipped", { kind: "task_thread", taskId: shippedTask.id, updatedAt: freshIso });

    const all = [main, idleSide, recentSide, unreadSide, runningSide, t3Side, secretSide, activeVisible, archivedShipped, workingTaskChat, shippedTaskChat];
    const runs: Pick<AgentRun, "threadId" | "status">[] = [{ threadId: runningSide.id, status: "running" }];
    const t3Watches: T3CodeWatch[] = [{
      id: "w_1",
      serverName: "t3",
      t3ThreadId: "t3_1",
      helmThreadId: t3Side.id,
      status: "watching",
      t3Status: "working",
      createdAt: oldIso,
      updatedAt: oldIso,
    } as unknown as T3CodeWatch];
    const secretRequests: Pick<SecretRequest, "threadId" | "taskId" | "status">[] = [{ threadId: secretSide.id, status: "pending" }];

    const res = selectChatsToTidy({
      openChatTabs: all.map((t) => t.id),
      threads: all,
      tasks: [workingTask, shippedTask],
      runs,
      secretRequests,
      t3Watches,
      section: "agents",
      activeThreadId: activeVisible.id,
      chatLastActiveAt: {},
      now,
      idleMs: HOUR_MS,
      enabled: true,
    });

    expect(res.archivedIds.sort()).toEqual([archivedShipped.id, shippedTaskChat.id].sort());
    expect(res.idleIds).toEqual([idleSide.id]);
    // Main, recent, unread, running, T3, waiting secret, active-on-screen, and active working task stay untouched!
    expect(res.removeIds).not.toContain(main.id);
    expect(res.removeIds).not.toContain(recentSide.id);
    expect(res.removeIds).not.toContain(unreadSide.id);
    expect(res.removeIds).not.toContain(runningSide.id);
    expect(res.removeIds).not.toContain(t3Side.id);
    expect(res.removeIds).not.toContain(secretSide.id);
    expect(res.removeIds).not.toContain(activeVisible.id);
    expect(res.removeIds).not.toContain(workingTaskChat.id);
  });

  test("live thread.updated archive event removes shipped chat from sidebar without losing it from threads", () => {
    const c1 = makeThread("T-551: Shipped task", { kind: "task_thread" });
    const c2 = makeThread("Other chat");
    useHelmStore.setState({
      mode: "live",
      section: "board",
      threadId: c1.id,
      threads: [c1, c2],
      openChatTabs: [c1.id, c2.id],
      sidebarWorkOrder: [`chat:${c1.id}`, `chat:${c2.id}`],
    });
    const patch = applyEvent(useHelmStore.getState(), { type: "thread.updated", thread: { ...c1, status: "archived" } });
    useHelmStore.setState(patch);
    expect(useHelmStore.getState().openChatTabs).toEqual([c2.id]);
    expect(useHelmStore.getState().sidebarWorkOrder).toEqual([`chat:${c2.id}`]);
    expect(useHelmStore.getState().threads.find((t) => t.id === c1.id)?.status).toBe("archived");
  });

  test("chatLabel resolves the task title for a promoted primary side_chat even before DB title sync", () => {
    const taskId = newId("task") as TaskId;
    const primarySide = makeThread("Build the proposed project", { kind: "side_chat", taskId });
    const task = makeTask("T-551", "ActiveAdmin pickup slot dropdown red highlight", "working", { id: taskId, threadId: primarySide.id });
    expect(chatLabel(primarySide, undefined, task).title).toBe("T-551: ActiveAdmin pickup slot dropdown red highlight");

    // A secondary side chat linked to the same task keeps its own title
    const secondary = makeThread("QA checklist", { kind: "side_chat", taskId });
    expect(chatLabel(secondary, undefined, task).title).toBe("QA checklist");
  });
});

describe("tidyIdleChats", () => {
  afterEach(resetStore);

  test("idle chats leave the open list", () => {
    const oldIso = new Date(Date.now() - 3 * HOUR_MS).toISOString();
    const idleChat = makeThread("Old question", { updatedAt: oldIso });
    useHelmStore.setState({
      mode: "live",
      section: "board",
      threads: [idleChat],
      openChatTabs: [idleChat.id],
      sidebarWorkOrder: [`chat:${idleChat.id}`],
      browserTabs: [],
    });
    const tidied = useHelmStore.getState().tidyIdleChats();
    expect(tidied).toEqual({ archived: 0, idle: 1 });
    expect(useHelmStore.getState().openChatTabs).toEqual([]);
  });
});
