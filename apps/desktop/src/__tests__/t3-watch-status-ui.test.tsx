import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type AgentRun, type HelmStreamEvent, type T3CodeWatch, type Task, type TaskId,
  type Thread, type ThreadId,
} from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { AgentsNav } from "../components/SidebarNav";
import { TaskDetailDrawer, TaskTopPanel } from "../components/TaskDetailDrawer";
import { useDeveloperMode } from "../lib/dev-mode";
import {
  isT3WatchLive, liveT3ThreadIds, primaryT3Watch, t3WatchesForTask, t3WatchesForThread, t3WatchPhase, t3WatchShortLabel, t3WatchTone,
  waitingT3ThreadIds,
} from "../lib/t3-watches";
import { applyEvent, snapshot, useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView } from "../views/AgentsView";
import { BoardView } from "../views/BoardView";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
afterEach(() => useDeveloperMode.getState().resetForTests());

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const base = { roleId: role.id, status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: "2026-12-22T09:00:00.000Z", updatedAt: "2026-12-22T09:00:00.000Z" } as const;
const thread = (kind: Thread["kind"], overrides: Partial<Thread> = {}): Thread =>
  ({ ...base, id: newId("thread") as ThreadId, kind, title: kind === "role_main" ? "Main" : "Fix login", ...overrides }) as Thread;
const task = (overrides: Partial<Task> = {}): Task => ({
  id: newId("task") as TaskId, key: "T-7", title: "Ship T3 status", description: "", status: "working", priority: "medium", labels: [],
  ownerRoleId: role.id, createdBy: "owner", createdAt: "2026-12-22T09:00:00.000Z", updatedAt: "2026-12-22T09:00:00.000Z", ...overrides,
} as unknown as Task);

let seq = 0;
const watch = (helmThreadId: ThreadId, overrides: Partial<T3CodeWatch> = {}): T3CodeWatch => ({
  id: `t3w_${String(++seq).padStart(4, "0")}`, serverName: "t3code", t3ThreadId: `t3-thread-${seq}`, helmThreadId,
  status: "watching", t3Status: "running", createdAt: "2026-12-22T10:00:00.000Z", updatedAt: `2026-12-22T10:00:${String(seq % 60).padStart(2, "0")}.000Z`,
  ...overrides,
});

const receive = (state: HelmState, event: HelmStreamEvent): HelmState => ({ ...state, ...applyEvent(state, event) });

describe("T3 watch store wiring", () => {
  test("snapshot hydrates linked T3 watches and tolerates pods without the method", async () => {
    const side = thread("side_chat");
    const live = watch(side.id);
    const calls: { method: string; params: unknown }[] = [];
    const transport = (system: Record<string, (params: never) => unknown>) => ({
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "tasks.list") return { items: [] };
        if (method === "agents.list") return { roles: [role] };
        throw new Error("nope");
      },
      callSystem: async (method: string, params: unknown) => {
        calls.push({ method, params });
        const h = system[method];
        if (!h) throw new Error("method_not_found");
        return h(params as never);
      },
      connect: () => {}, close: () => {},
    }) as unknown as Parameters<typeof snapshot>[0];
    const { data } = await snapshot(transport({ "integrations.t3_code.watches.list": () => ({ items: [live] }) }), new AbortController().signal);
    expect(data.t3Watches).toEqual([live]);
    expect(calls.find((c) => c.method === "integrations.t3_code.watches.list")?.params).toEqual({ limit: 100 });
    // Older pods: the key is left out, so the store keeps its empty default.
    const { data: older } = await snapshot(transport({}), new AbortController().signal);
    expect(older.t3Watches).toBeUndefined();
    expect(useHelmStore.getState().t3Watches).toEqual([]);
  });

  test("t3.watch.updated upserts by id and ignores stale frames", () => {
    const side = thread("side_chat");
    const first = watch(side.id, { updatedAt: "2026-12-22T10:00:01.000Z" });
    let state = receive(useHelmStore.getState(), { type: "t3.watch.updated", watch: first });
    expect(state.t3Watches).toEqual([first]);
    const done = { ...first, status: "completed" as const, t3Status: "completed", updatedAt: "2026-12-22T10:05:00.000Z" };
    state = receive(state, { type: "t3.watch.updated", watch: done });
    expect(state.t3Watches).toEqual([done]);
    state = receive(state, { type: "t3.watch.updated", watch: first });
    expect(state.t3Watches).toEqual([done]);
    const other = watch(side.id);
    state = receive(state, { type: "t3.watch.updated", watch: other });
    expect(state.t3Watches.map((w) => w.id).sort()).toEqual([done.id, other.id].sort());
  });
});

describe("t3-watches helpers", () => {
  test("phase, labels and tones", () => {
    const id = newId("thread") as ThreadId;
    expect(t3WatchPhase(watch(id))).toBe("running");
    expect(t3WatchShortLabel(watch(id))).toBe("T3 running");
    expect(t3WatchShortLabel(watch(id, { t3Status: "waiting_for_children" }))).toBe("T3 waiting on children");
    const input = watch(id, { status: "completed", t3Status: "waiting_input" });
    expect(t3WatchPhase(input)).toBe("waiting_input");
    expect(t3WatchShortLabel(input)).toBe("T3 needs input");
    expect(t3WatchShortLabel(watch(id, { status: "completed", t3Status: "completed" }))).toBe("T3 done");
    expect(t3WatchShortLabel(watch(id, { status: "failed", t3Status: "failed" }))).toBe("T3 failed");
    expect(t3WatchShortLabel(watch(id, { status: "cancelled" }))).toBe("T3 stopped");
    expect(t3WatchShortLabel(watch(id, { status: "timed_out", t3Status: "still running" }))).toBe("T3 timed out");
    expect(isT3WatchLive(watch(id))).toBe(true);
    expect(isT3WatchLive(input)).toBe(false);
    expect(["running", "waiting_input", "completed", "failed", "cancelled", "timed_out"].map((p) => t3WatchTone(p as never)))
      .toEqual(["info", "warn", "ok", "bad", "quiet", "warn"]);
  });

  test("per-thread and per-task selection: latest per T3 thread, live first, linked side chats included", () => {
    const linked = task();
    const taskThread = thread("task_thread", { taskId: linked.id });
    const side = thread("side_chat", { taskId: linked.id });
    const unrelated = thread("side_chat");
    const oldDone = watch(taskThread.id, { t3ThreadId: "t3-a", status: "completed", t3Status: "completed", updatedAt: "2026-12-22T10:00:01.000Z" });
    const liveA = watch(taskThread.id, { t3ThreadId: "t3-a", updatedAt: "2026-12-22T10:00:02.000Z" });
    const sideInput = watch(side.id, { t3ThreadId: "t3-b", status: "completed", t3Status: "waiting_input", updatedAt: "2026-12-22T10:00:03.000Z" });
    const sideDone = watch(side.id, { t3ThreadId: "t3-c", status: "completed", t3Status: "completed", updatedAt: "2026-12-22T10:00:09.000Z" });
    const elsewhere = watch(unrelated.id, { t3ThreadId: "t3-d" });
    const state = { threads: [taskThread, side, unrelated], t3Watches: [oldDone, liveA, sideInput, sideDone, elsewhere] };

    expect(t3WatchesForThread(state, taskThread.id)).toEqual([liveA]);
    expect(t3WatchesForThread(state, side.id)).toEqual([sideInput, sideDone]);
    expect(t3WatchesForTask(state, linked.id)).toEqual([liveA, sideInput, sideDone]);
    expect(primaryT3Watch(t3WatchesForTask(state, linked.id))).toBe(liveA);
    // Tagged with the task even when the chat is no longer loaded.
    expect(t3WatchesForTask({ threads: [], t3Watches: [{ ...elsewhere, taskId: linked.id }] }, linked.id)).toHaveLength(1);
    // Relinking a chat to another task moves its T3 threads with it.
    const relinked = { ...state, threads: [taskThread, { ...side, taskId: undefined }, unrelated] };
    expect(t3WatchesForTask(relinked, linked.id)).toEqual([liveA]);

    expect([...liveT3ThreadIds(state)].sort()).toEqual([taskThread.id, unrelated.id].sort());
    expect([...waitingT3ThreadIds(state)]).toEqual([side.id]);
    // A newer settled row on the same T3 thread clears an older "needs input".
    const answered = { ...sideInput, id: "t3w_9999", t3Status: "completed", updatedAt: "2026-12-22T11:00:00.000Z" };
    expect(waitingT3ThreadIds({ t3Watches: [sideInput, answered] }).size).toBe(0);
  });
});

describe("T3 status in Desktop UI", () => {
  test("ActiveRunBar shows a live T3 bar with Open in T3 in Developer Mode and hides it when Developer Mode is off", () => {
    const side = thread("side_chat");
    const live = watch(side.id, { title: "Fix login bug", link: "https://t3.example/t/1" });
    renderState({ threads: [side], t3Watches: [live] });
    // Developer Mode off by default: T3 run bar is hidden.
    expect(renderToStaticMarkup(<ActiveRunBar threadId={side.id} />)).toBe("");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<ActiveRunBar threadId={side.id} />);
    expect(html).toContain('data-t3-run-bar="running"');
    expect(html).toContain("T3 Code");
    expect(html).toContain("Fix login bug");
    expect(html).toContain("Open in T3");
    expect(html).not.toContain("data-run-bar=");

    const run = { id: newId("run"), roleId: role.id, threadId: side.id, status: "running", trigger: "owner", summary: "Thinking…", startedAt: nowIso(), createdAt: nowIso() } as unknown as AgentRun;
    renderState({ runs: [run] });
    const both = renderToStaticMarkup(<ActiveRunBar threadId={side.id} />);
    expect(both.indexOf('data-run-bar="running"')).toBeGreaterThan(-1);
    expect(both.indexOf('data-t3-run-bar="running"')).toBeGreaterThan(both.indexOf('data-run-bar="running"'));

    renderState({ runs: [], t3Watches: [{ ...live, status: "completed", t3Status: "waiting_input" }] });
    const waiting = renderToStaticMarkup(<ActiveRunBar threadId={side.id} />);
    expect(waiting).toContain('data-t3-run-bar="waiting_input"');
    expect(waiting).toContain("Fix login bug");
    renderState({ t3Watches: [{ ...live, status: "completed", t3Status: "completed" }] });
    expect(renderToStaticMarkup(<ActiveRunBar threadId={side.id} />)).toBe("");
  });

  test("sidebar chat rows spin with a T3 tag while T3 runs, and show the amber dot when T3 needs input (Developer Mode only)", () => {
    const main = thread("role_main");
    const running = thread("side_chat", { title: "Delegated build", updatedAt: "2026-12-22T09:05:00.000Z" });
    const waiting = thread("side_chat", { title: "Asked a question", updatedAt: "2026-12-22T09:04:00.000Z" });
    const idle = thread("side_chat", { title: "Quiet chat", updatedAt: "2026-12-22T09:03:00.000Z" });
    renderState({
      roles: [role], threads: [main, running, waiting, idle],
      t3Watches: [watch(running.id), watch(waiting.id, { status: "completed", t3Status: "waiting_input" })],
    });
    // Developer Mode off: T3 tags, spinners, and T3 waiting dots stay hidden.
    const offHtml = renderToStaticMarkup(<AgentsNav />);
    expect(offHtml).not.toContain("data-sidebar-t3");
    expect(offHtml).not.toContain('title="T3 waiting for input"');

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<AgentsNav />);
    const rowOf = (id: ThreadId) => html.match(new RegExp(`data-sidebar-chat="${id}"(?:(?!data-sidebar-chat=)[^])*`))?.[0] ?? "";
    expect(rowOf(running.id)).toContain("animate-spin");
    expect(rowOf(running.id)).toContain('data-sidebar-t3="running"');
    expect(rowOf(waiting.id)).not.toContain("animate-spin");
    expect(rowOf(waiting.id)).toContain('title="T3 waiting for input"');
    expect(rowOf(waiting.id)).toContain("bg-warn");
    expect(rowOf(idle.id)).not.toContain("animate-spin");
    expect(rowOf(idle.id)).not.toContain("data-sidebar-t3");
  });

  test("chat header shows T3 status (Composer stays in normal mode) and the Chats rail spins / badges T3 threads", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const main = thread("role_main");
    const open = thread("side_chat", { title: "Delegated build", updatedAt: "2026-12-22T09:05:00.000Z" });
    const failed = thread("side_chat", { title: "Broken run", updatedAt: "2026-12-22T09:04:00.000Z" });
    const asked = thread("side_chat", { title: "Needs answer", updatedAt: "2026-12-22T09:03:00.000Z" });
    renderState({
      mode: "live", roles: [role], defaultRoleId: role.id, threads: [main, open, failed, asked], threadId: open.id, messages: {}, messageCursors: {},
      t3Watches: [
        watch(open.id, { link: "https://t3.example/t/open", title: "Build it" }),
        watch(failed.id, { status: "failed", t3Status: "failed" }),
        watch(asked.id, { status: "completed", t3Status: "waiting_input" }),
      ],
    });
    const html = renderToStaticMarkup(<AgentsView initialAllChatsOpen />);
    const header = html.match(/<header[^]*?<\/header>/)?.[0] ?? "";
    expect(header).toContain('data-chat-t3-status="running"');
    expect(header).toContain("T3 running");
    // Only Helm's own run puts the header in "Working" / steer mode.
    expect(header).not.toContain(">Working<");
    const rowOf = (id: ThreadId) => html.match(new RegExp(`data-chat-row="${id}"(?:(?!data-chat-row=)[^])*`))?.[0] ?? "";
    expect(rowOf(open.id)).toContain("data-chat-row-live");
    expect(rowOf(open.id)).toContain('data-t3-status="running"');
    expect(rowOf(failed.id)).toContain('data-t3-status="failed"');
    expect(rowOf(failed.id)).toContain("T3 failed");
    expect(rowOf(failed.id)).not.toContain("data-chat-row-live");
    expect(rowOf(asked.id)).toContain('data-t3-status="waiting_input"');
    expect(rowOf(asked.id)).toContain("T3 needs input");

    renderState({ threadId: asked.id });
    const askedHtml = renderToStaticMarkup(<AgentsView />);
    expect(askedHtml.match(/<header[^]*?<\/header>/)?.[0] ?? "").toContain('data-chat-t3-status="waiting_input"');
  });

  test("Board cards and list rows show T3 running / input / failed in Developer Mode only", () => {
    const runningThread = thread("task_thread");
    const runningTask = task({ key: "T-1", title: "T3 is building", threadId: runningThread.id });
    runningThread.taskId = runningTask.id;
    const inputTask = task({ key: "T-2", title: "T3 asked something" });
    const side = thread("side_chat", { taskId: inputTask.id });
    const failedTask = task({ key: "T-3", title: "T3 broke" });
    const doneTask = task({ key: "T-4", title: "T3 finished" });
    const idleTask = task({ key: "T-5", title: "Plain chore" });
    renderState({
      roles: [role], tasks: [runningTask, inputTask, failedTask, doneTask, idleTask], threads: [runningThread, side],
      t3Watches: [
        watch(runningThread.id),
        watch(side.id, { status: "completed", t3Status: "waiting_input" }),
        watch(newId("thread") as ThreadId, { taskId: failedTask.id, status: "failed", t3Status: "failed" }),
        watch(newId("thread") as ThreadId, { taskId: doneTask.id, status: "completed", t3Status: "completed" }),
      ],
    });
    try { localStorage.removeItem("helm.board.view"); } catch { /* no storage in tests */ }
    // Developer Mode off: no T3 badges or chips on Board cards.
    const boardOff = renderToStaticMarkup(<BoardView addFocus={0} />);
    expect(boardOff).not.toContain("data-task-t3");

    useDeveloperMode.getState().setDeveloperMode(true);
    const board = renderToStaticMarkup(<BoardView addFocus={0} />);
    const cardOf = (t: Task) => board.match(new RegExp(`data-task="${t.id}"(?:(?!data-task=)[^])*`))?.[0] ?? "";
    expect(cardOf(runningTask)).toContain('data-task-t3="running"');
    expect(cardOf(runningTask)).toContain("T3 running");
    expect(cardOf(runningTask)).not.toContain(">Running<");
    expect(cardOf(inputTask)).toContain('data-task-t3="waiting_input"');
    expect(cardOf(inputTask)).toContain("T3 input");
    expect(cardOf(failedTask)).toContain('data-task-t3="failed"');
    expect(cardOf(doneTask)).not.toContain("data-task-t3=");
    expect(cardOf(doneTask)).toContain('data-task-t3-chip="completed"');
    expect(cardOf(idleTask)).toContain("Plain chore");
    expect(cardOf(idleTask)).not.toContain("data-task-t3");
    expect(cardOf(idleTask)).not.toContain(">T3");
    // T3 status never marks a card as waiting on a secret.
    expect(board).not.toContain('data-waiting="true"');

    const storage = { getItem: () => "list", setItem: () => {}, removeItem: () => {} };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    try {
      const list = renderToStaticMarkup(<BoardView addFocus={0} />);
      const rowOf = (t: Task) => list.match(new RegExp(`data-task="${t.id}"(?:(?!data-task=)[^])*`))?.[0] ?? "";
      expect(rowOf(runningTask)).toContain('data-task-t3="running"');
      expect(rowOf(inputTask)).toContain('data-task-t3="waiting_input"');
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous); else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("TaskDetailDrawer shows a header pill and a linked T3 Code section; TaskTopPanel shows a compact strip", () => {
    const linked = task();
    const taskThread = thread("task_thread", { taskId: linked.id });
    const side = thread("side_chat", { taskId: linked.id, title: "Side" });
    const withThread = { ...linked, threadId: taskThread.id } as Task;
    renderState({
      mode: "live", roles: [role], defaultRoleId: role.id, tasks: [withThread], threads: [taskThread, side], messages: {}, messageCursors: {}, breadcrumbs: { [linked.id]: [] },
      t3Watches: [
        watch(side.id, { title: "Refactor auth", link: "https://t3.example/t/auth", serverName: "t3code_jalebi" }),
        watch(taskThread.id, { title: "Old attempt", status: "completed", t3Status: "completed" }),
      ],
    });
    // Developer Mode off: T3 pill, T3 section, and PR & gates are hidden on both surfaces.
    const drawerOff = renderToStaticMarkup(<TaskDetailDrawer id={linked.id} initial={withThread} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(drawerOff).not.toContain("data-task-drawer-t3");
    expect(drawerOff).not.toContain("data-task-t3-section");
    expect(drawerOff).not.toContain("Pull request &amp; gates");
    const panelOff = renderToStaticMarkup(<TaskTopPanel id={linked.id} initial={withThread} onCollapse={() => {}} />);
    expect(panelOff).not.toContain("data-task-t3-section");
    expect(panelOff).not.toContain("Pull request &amp; gates");

    useDeveloperMode.getState().setDeveloperMode(true);
    const drawer = renderToStaticMarkup(<TaskDetailDrawer id={linked.id} initial={withThread} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(drawer).toContain('data-task-drawer-t3="running"');
    expect(drawer).toContain("data-task-t3-section");
    expect(drawer).toContain("Refactor auth");
    expect(drawer).toContain("t3code_jalebi");
    expect(drawer).toContain("Old attempt");
    expect(drawer).toContain('data-task-t3-thread="running"');
    expect(drawer).toContain('data-task-t3-thread="completed"');
    expect(drawer.indexOf("data-task-t3-section")).toBeLessThan(drawer.indexOf("Pull request &amp; gates"));
    // The task thread's ActiveRunBar only follows that thread: the side chat's T3 run shows in the section, not as a bar.
    expect(drawer).not.toContain("data-t3-run-bar");

    const panel = renderToStaticMarkup(<TaskTopPanel id={linked.id} initial={withThread} onCollapse={() => {}} />);
    expect(panel).toContain("data-task-t3-section");
    expect(panel).toContain("Refactor auth");
    expect(panel).toContain("T3 running");

    renderState({ t3Watches: [] });
    const quiet = renderToStaticMarkup(<TaskTopPanel id={linked.id} initial={withThread} onCollapse={() => {}} />);
    expect(quiet).not.toContain("data-task-t3-section");
  });
});
