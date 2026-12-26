import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { act } from "react";
import {
  helmAgentTemplate, newId, type AgentId, type AgentRole, type AgentRun, type HelmStreamEvent, type SecretRequest, type T3CodeWatch, type Task, type TaskId,
  type Thread, type ThreadId,
} from "@helm/protocol";
import { taskWaiting } from "../lib/attention";
import { useDeveloperMode } from "../lib/dev-mode";
import { clearAllDrafts } from "../lib/drafts";
import { runningTaskIds, unreadTaskIds } from "../lib/task-badges";
import { primaryT3Watch, t3PhaseByTask, t3WatchesForTask, t3WatchPhase } from "../lib/t3-watches";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { BoardView } from "../views/BoardView";
import { installDom, type TestDom } from "./helpers/dom";

type BadgeState = Pick<HelmState, "runs" | "threads" | "t3Watches" | "secretRequests" | "roles">;

/** What each card worked out by itself, scanning every run and thread, before the lookups were shared. */
const scan = (state: BadgeState, task: Task) => {
  const watch = primaryT3Watch(t3WatchesForTask(state, task.id));
  return {
    assigned: state.roles.some((item) => item.id === task.ownerRoleId),
    running: state.runs.some((run) => run.taskId === task.id && (run.status === "running" || run.status === "queued")),
    unread: state.threads.some((thread) => thread.taskId === task.id && thread.unreadCount > 0),
    t3: watch && t3WatchPhase(watch),
    waiting: taskWaiting(state, task).secrets > 0,
  };
};

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000).toISOString();
const makeTask = (overrides: Partial<Task> = {}): Task => ({
  id: newId("task") as TaskId, key: "T-1", title: "Synthetic", description: "", status: "working", priority: "medium", labels: [],
  createdBy: "owner", createdAt: at(0), updatedAt: at(0), ...overrides,
} as unknown as Task);
const makeThread = (overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId, title: "Synthetic chat", kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0,
  createdAt: at(0), updatedAt: at(0), ...overrides,
} as Thread);
const makeRun = (overrides: Partial<AgentRun> = {}): AgentRun =>
  ({ id: newId("run"), agentId: newId("agent"), status: "completed", inputTokens: 0, outputTokens: 0, startedAt: at(0), ...overrides }) as AgentRun;
const makeRole = (slug: string): AgentRole => ({ ...helmAgentTemplate(), slug, id: newId("agent") as AgentId, createdAt: at(0), updatedAt: at(0) });

/** Seeded, so a failure repeats. */
function random(seed: number) {
  const next = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const int = (max: number) => Math.floor(next() * max);
  return { int, chance: (p: number) => next() < p, pick: <T,>(items: readonly T[]): T => items[int(items.length)]! };
}
type Random = ReturnType<typeof random>;

const runStatuses: AgentRun["status"][] = ["queued", "running", "waiting_decision", "waiting_input", "completed", "failed", "cancelled"];
const watchStates = [["watching", "running"], ["watching", "waiting_for_children"], ["completed", "waiting_for_input"], ["completed", "completed"],
  ["failed", "failed"], ["cancelled", "stopped"], ["timed_out", undefined]] as const;

function world(rand: Random, size = 12) {
  const roles = [makeRole("helm"), makeRole("other")];
  const tasks = Array.from({ length: size }, (_, i) => makeTask({ key: `T-${i + 1}`, ownerRoleId: rand.chance(0.7) ? rand.pick(roles).id : undefined }));
  const taskId = () => rand.chance(0.7) ? rand.pick(tasks).id : undefined;
  const threads = Array.from({ length: size * 2 }, () => makeThread({ taskId: taskId(), unreadCount: rand.chance(0.2) ? 1 + rand.int(3) : 0 }));
  for (const task of tasks) if (rand.chance(0.5)) task.threadId = rand.pick(threads).id;
  let tick = 0;
  const watch = (id: string): T3CodeWatch => {
    const [status, t3Status] = rand.pick(watchStates);
    return { id, serverName: "t3code", t3ThreadId: `t3-${rand.int(6)}`, helmThreadId: rand.pick(threads).id, ...(rand.chance(0.5) && { taskId: taskId() }),
      status, t3Status, createdAt: at(0), updatedAt: at(++tick) } as T3CodeWatch;
  };
  const secret = (): SecretRequest => ({ id: newId("secret_request" as never), status: "pending", createdAt: at(++tick),
    ...(rand.chance(0.6) ? { taskId: taskId() } : { threadId: rand.pick(threads).id }) }) as unknown as SecretRequest;
  const run = (): AgentRun => makeRun({ taskId: taskId(), threadId: rand.pick(threads).id, status: rand.pick(runStatuses) });
  const state: BadgeState & { tasks: Task[] } = {
    roles, tasks, threads, runs: Array.from({ length: size }, run),
    t3Watches: rand.chance(0.2) ? [] : Array.from({ length: 5 }, (_, i) => watch(`watch-${i}`)),
    secretRequests: rand.chance(0.5) ? [] : [secret()],
  };
  /** One pod event that may change any badge. */
  const event = (current: BadgeState): HelmStreamEvent => {
    switch (rand.int(7)) {
      case 0: return { type: "run.started", run: run() };
      case 1: case 2: { const changed = { ...rand.pick(current.runs), status: rand.pick(runStatuses) }; return { type: "run.updated", run: changed }; }
      case 3: return { type: "thread.updated", thread: { ...rand.pick(current.threads), taskId: taskId(), unreadCount: rand.int(3) } };
      case 4: return { type: "thread.created", thread: makeThread({ taskId: taskId(), unreadCount: rand.int(2) }) };
      case 5: return { type: "t3.watch.updated", watch: watch(`watch-${rand.int(8)}`) };
      default: {
        const open = current.secretRequests[0];
        return open && rand.chance(0.6) ? { type: "secret_request.resolved", request: { ...open, status: "submitted" } as never } : { type: "secret_request.created", request: secret() };
      }
    }
  };
  return { state, event };
}

test("the shared lookups agree with a full scan per task on random states", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const { state } = world(random(seed));
    for (const task of state.tasks) {
      const { running, unread, t3 } = scan(state, task);
      expect({ seed, running: runningTaskIds(state.runs).has(task.id), unread: unreadTaskIds(state.threads).has(task.id), t3: t3PhaseByTask(state).get(task.id) })
        .toEqual({ seed, running, unread, t3 });
    }
  }
});

/** The lookups are cached per array, so one changed in place would leave badges stuck. Frozen ones throw instead. */
test("no event changes runs, threads, roles or watches in place", () => {
  const { state, event } = world(random(7), 6);
  const cached = ["runs", "threads", "roles", "t3Watches"] as const;
  let current = { ...useHelmStore.getInitialState(), ...state };
  const role = state.roles[1]!;
  const events: HelmStreamEvent[] = [{ type: "agent.deleted", agentId: role.id } as HelmStreamEvent];
  for (let step = 0; step < 500; step++) {
    for (const key of cached) { Object.freeze(current[key]); for (const item of current[key]) Object.freeze(item); }
    current = { ...current, ...applyEvent(current, events[step] ?? event(current)) };
  }
  expect(current.roles).toEqual([state.roles[0]!]);
  expect(current.runs).not.toEqual(state.runs);
  expect(current.threads).not.toEqual(state.threads);
});

describe("an open Board", () => {
  const initial: HelmState = { ...useHelmStore.getInitialState() };
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  // No task open: its sheet reads the threads too, and other test files leave one in the shared initial state.
  beforeEach(() => useHelmStore.setState({ taskId: undefined, call: (() => new Promise(() => {})) as unknown as HelmState["call"] }));
  afterEach(async () => {
    await dom.cleanup();
    clearAllDrafts();
    localStorage.clear();
    useDeveloperMode.getState().resetForTests();
    useHelmStore.setState(initial, true);
    jest.useRealTimers();
    setSystemTime();
  });
  afterAll(() => dom.restore());

  const shown = (root: ParentNode, task: Task) => {
    const card = root.querySelector(`[data-task="${task.id}"]`)!;
    return {
      assigned: !card.textContent!.includes("Unassigned"),
      running: [...card.querySelectorAll("span")].some((item) => item.textContent === "Running"),
      unread: !!card.querySelector('[aria-label="Unread reply"]'),
      t3: card.querySelector("[data-task-t3]")?.getAttribute("data-task-t3") ?? card.querySelector("[data-task-t3-chip]")?.getAttribute("data-task-t3-chip") ?? undefined,
      waiting: card.hasAttribute("data-waiting"),
    };
  };

  test("every badge follows its task as events arrive", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const { state, event } = world(random(14), 6);
    useHelmStore.setState(state);
    const { container } = await dom.mount(<BoardView addFocus={0} />);
    const seen = new Set<string>();
    for (let step = 0; step < 40; step++) {
      await act(async () => useHelmStore.setState((current) => applyEvent(current, event(current))));
      const current = useHelmStore.getState();
      for (const task of state.tasks) {
        const wanted = scan(current, task);
        expect({ step, ...shown(container, task) }).toEqual({ step, ...wanted });
        for (const [badge, value] of Object.entries(wanted)) seen.add(`${badge}:${value}`);
      }
    }
    // The walk really turned every badge on and off.
    for (const badge of ["assigned", "running", "unread", "waiting"]) expect([...seen]).toEqual(expect.arrayContaining([`${badge}:true`, `${badge}:false`]));
    expect([...seen]).toEqual(expect.arrayContaining(["t3:undefined", "t3:running", "t3:waiting_input", "t3:completed"]));
  }, 20_000);

  /** Counts reads of `key` on each item. */
  const counted = <T extends object>(items: T[], key: keyof T) => {
    let reads = 0;
    const wrapped = items.map((item) => Object.defineProperty({ ...item }, key, { enumerable: true, get: () => { reads++; return item[key]; } }));
    return { items: wrapped, take: () => { const count = reads; reads = 0; return count; } };
  };

  test.each(["board", "list"])("text streaming in another chat reads no run or thread, and one thread changing draws no card (%s)", async (layout) => {
    localStorage.setItem("helm.board.view", layout);
    const { state } = world(random(3), 30);
    const chat = makeThread();
    const runs = counted(state.runs, "taskId"), threads = counted([...state.threads, chat], "taskId"), tasks = counted(state.tasks, "title");
    useHelmStore.setState({ ...state, runs: runs.items, threads: threads.items, tasks: tasks.items });
    const reads = () => ({ runs: runs.take(), threads: threads.take(), drawn: tasks.take() });
    const cost = async (event: HelmStreamEvent) => {
      reads();
      await act(async () => useHelmStore.setState((current) => applyEvent(current, event)));
      return reads();
    };
    const delta = () => cost({ type: "message.delta", threadId: chat.id, runId: newId("run"), messageId: newId("message"), delta: "word " });
    await dom.mount(<BoardView addFocus={0} />);
    expect(tasks.take()).toBeGreaterThanOrEqual(30);
    for (let i = 0; i < 3; i++) expect(await delta()).toEqual({ runs: 0, threads: 0, drawn: 0 });
    const updated = await cost({ type: "thread.updated", thread: { ...chat, updatedAt: at(5) } });
    expect(updated.drawn).toBe(0);
    // A few passes over the threads, not one or more for each of the 30 cards.
    expect(updated.threads).toBeLessThan(threads.items.length * 8);
  });

  test.each(["board", "list"])("\"5m ago\" keeps counting on a Board nothing else updates (%s)", async (layout) => {
    localStorage.setItem("helm.board.view", layout);
    jest.useFakeTimers();
    setSystemTime(new Date(at(0)));
    const task = makeTask();
    useHelmStore.setState({ tasks: [task] });
    const { container } = await dom.mount(<BoardView addFocus={0} />);
    const label = () => container.querySelector(`[data-task="${task.id}"] .tnum:last-child`)!.textContent;
    expect(label()).toBe("just now");
    for (const minutes of [1, 2, 5]) {
      setSystemTime(new Date(at(minutes * 60)));
      await act(async () => { jest.advanceTimersByTime(30_000); });
      expect(label()).toBe(`${minutes}m ago`);
    }
  });
});
