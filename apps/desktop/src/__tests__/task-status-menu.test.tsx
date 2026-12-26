import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Task, type TaskId, type Thread, type ThreadId,
} from "@helm/protocol";
import { TaskDetailDrawer, TaskTopPanel } from "../components/TaskDetailDrawer";
import { computeStatusMenuPosition, TaskStatusMenu, validTaskStatusOptions } from "../components/TaskStatusMenu";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { click, installDom, press, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: newId("task") as TaskId,
    key: "T-42",
    title: "Clickable status menu",
    description: "",
    status: "working",
    priority: "normal",
    labels: [],
    ownerRoleId: role.id,
    createdBy: "owner",
    createdAt: "2026-12-22T09:00:00.000Z",
    updatedAt: "2026-12-22T09:00:00.000Z",
    ...overrides,
  } as unknown as Task;
}

describe("TaskStatusMenu pure helpers", () => {
  test("validTaskStatusOptions lists current status plus valid transitions only", () => {
    expect(validTaskStatusOptions("archived")).toEqual(["backlog", "archived"]);
    expect(validTaskStatusOptions("shipped")).toEqual(["working", "shipped", "archived"]);
    expect(validTaskStatusOptions("backlog")).not.toContain("ready");
    expect(validTaskStatusOptions("working")).toContain("ready");
    expect(validTaskStatusOptions("working")).toContain("shipped");
  });

  test("computeStatusMenuPosition places below trigger with room, flips above near bottom, and clamps left", () => {
    const below = computeStatusMenuPosition(
      { top: 100, bottom: 124, left: 200, right: 224 },
      { width: 180, height: 200 },
      { width: 1200, height: 800 },
    );
    expect(below).toEqual({ top: 128, left: 200, flipped: false });

    const flipped = computeStatusMenuPosition(
      { top: 700, bottom: 724, left: 200, right: 224 },
      { width: 180, height: 200 },
      { width: 1200, height: 800 },
    );
    expect(flipped).toEqual({ top: 496, left: 200, flipped: true });

    const clamped = computeStatusMenuPosition(
      { top: 100, bottom: 124, left: 1120, right: 1144 },
      { width: 180, height: 200 },
      { width: 1200, height: 800 },
    );
    expect(clamped).toEqual({ top: 128, left: 1012, flipped: false });
  });
});

describe("TaskStatusMenu DOM interactions", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => { await dom.cleanup(); });
  afterAll(() => dom.restore());

  test("opens portal menu on click, stops parent card propagation, and updates task status + counts", async () => {
    const task = makeTask({ status: "working" });
    const calls: { method: string; params: unknown }[] = [];
    let countsRefreshed = 0;
    let parentClicks = 0;
    let parentMouseDowns = 0;
    const changed: Task[] = [];

    renderState({
      tasks: [task],
      call: (async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "tasks.update") {
          const { patch } = params as { id: string; patch: { status: Task["status"] } };
          return { task: { ...task, status: patch.status, updatedAt: "2026-12-22T10:00:00.000Z" } };
        }
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["call"],
      getCounts: (async () => { countsRefreshed++; }) as unknown as HelmState["getCounts"],
    });

    const { container } = await dom.mount(
      <div
        data-parent-card
        onMouseDown={() => { parentMouseDowns++; }}
        onClick={() => { parentClicks++; }}
      >
        <TaskStatusMenu task={task} onChanged={(next) => changed.push(next)} />
      </div>,
    );

    const trigger = container.querySelector<HTMLButtonElement>(`[data-task-status-trigger="${task.id}"]`)!;
    expect(trigger).toBeTruthy();
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).toBeNull();

    // Clicking trigger never leaks to parent container.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    await click(trigger);
    expect(parentMouseDowns).toBe(0);
    expect(parentClicks).toBe(0);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Menu is portal-mounted directly under document.body (outside container).
    const menu = document.body.querySelector<HTMLElement>(`[data-task-status-menu="${task.id}"]`)!;
    expect(menu).toBeTruthy();
    expect(menu.parentElement).toBe(document.body);
    expect(menu.querySelector('[data-task-status-option="working"]')?.getAttribute("aria-checked")).toBe("true");

    // Pick "ready".
    const readyOption = menu.querySelector<HTMLButtonElement>('[data-task-status-option="ready"]')!;
    await click(readyOption);
    await act(async () => { await Promise.resolve(); });

    expect(calls).toEqual([{ method: "tasks.update", params: { id: task.id, patch: { status: "ready" } } }]);
    expect(useHelmStore.getState().tasks.find((t) => t.id === task.id)?.status).toBe("ready");
    expect(countsRefreshed).toBe(1);
    expect(changed).toHaveLength(1);
    expect(changed[0]?.status).toBe("ready");
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).toBeNull();
    expect(parentClicks).toBe(0);
  });

  test("selecting the already-active status closes without calling tasks.update", async () => {
    const task = makeTask({ status: "archived" });
    let called = 0;
    renderState({
      tasks: [task],
      call: (async () => { called++; return { task }; }) as unknown as HelmState["call"],
    });

    const { container } = await dom.mount(<TaskStatusMenu task={task} />);
    await click(container.querySelector<HTMLButtonElement>(`[data-task-status-trigger="${task.id}"]`)!);
    const menu = document.body.querySelector(`[data-task-status-menu="${task.id}"]`)!;
    // Archived only offers Backlog and Archived.
    const optionValues = [...menu.querySelectorAll("[data-task-status-option]")].map((el) => el.getAttribute("data-task-status-option"));
    expect(optionValues).toEqual(["backlog", "archived"]);

    await click(menu.querySelector<HTMLButtonElement>('[data-task-status-option="archived"]')!);
    expect(called).toBe(0);
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).toBeNull();
  });

  test("supports ArrowDown / ArrowUp / Enter keyboard navigation and dismisses on Escape, outside mousedown, scroll, and resize", async () => {
    const task = makeTask({ status: "archived" });
    const updates: Task["status"][] = [];
    renderState({
      tasks: [task],
      call: (async (_method: string, params: unknown) => {
        const { patch } = params as { patch: { status: Task["status"] } };
        updates.push(patch.status);
        return { task: { ...task, status: patch.status } };
      }) as unknown as HelmState["call"],
      getCounts: (async () => {}) as unknown as HelmState["getCounts"],
    });

    const { container } = await dom.mount(<TaskStatusMenu task={task} />);
    const trigger = container.querySelector<HTMLButtonElement>(`[data-task-status-trigger="${task.id}"]`)!;

    // Open and dismiss via outside mousedown.
    await click(trigger);
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).toBeNull();

    // Open and dismiss via resize.
    await click(trigger);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).toBeNull();

    // Open and dismiss via document scroll.
    await click(trigger);
    await act(async () => { document.dispatchEvent(new Event("scroll")); });
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).toBeNull();

    // Open and dismiss via Escape.
    await click(trigger);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector(`[data-task-status-menu="${task.id}"]`)).toBeNull();

    // Keyboard nav: options are ["backlog", "archived"], current is index 1 ("archived").
    // ArrowUp moves to index 0 ("backlog"), Enter selects "backlog".
    await click(trigger);
    const menu = document.body.querySelector<HTMLElement>(`[data-task-status-menu="${task.id}"]`)!;
    await press(menu, "ArrowUp");
    await press(menu, "Enter");
    await act(async () => { await Promise.resolve(); });
    expect(updates).toEqual(["backlog"]);
  });

  test("wired into TaskDetailDrawer header and TaskTopPanel right-sidebar header; Escape closes menu without closing drawer", async () => {
    const taskThread: Thread = {
      id: newId("thread") as ThreadId,
      roleId: role.id,
      kind: "task_thread",
      title: "T-42",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    } as Thread;
    let currentTask = makeTask({ status: "working", threadId: taskThread.id });
    taskThread.taskId = currentTask.id;
    let drawerClosed = 0;

    renderState({
      mode: "live",
      roles: [role],
      defaultRoleId: role.id,
      tasks: [currentTask],
      threads: [taskThread],
      messages: { [taskThread.id]: [] },
      messageCursors: {},
      breadcrumbs: { [currentTask.id]: [] },
      call: (async (method: string, params: unknown) => {
        if (method === "tasks.get") return { task: currentTask, breadcrumbs: [] };
        if (method === "tasks.update") {
          const { patch } = params as { patch: { status: Task["status"] } };
          currentTask = { ...currentTask, status: patch.status };
          return { task: currentTask };
        }
        return { items: [] };
      }) as unknown as HelmState["call"],
      getCounts: (async () => {}) as unknown as HelmState["getCounts"],
    });

    const drawer = await dom.mount(
      <TaskDetailDrawer id={currentTask.id} initial={currentTask} onClose={() => { drawerClosed++; }} onNavigate={() => {}} canPrev={false} canNext={false} />,
    );
    const drawerTrigger = drawer.container.querySelector<HTMLButtonElement>(`[data-task-status-trigger="${currentTask.id}"]`)!;
    expect(drawerTrigger).toBeTruthy();

    await click(drawerTrigger);
    expect(document.body.querySelector(`[data-task-status-menu="${currentTask.id}"]`)).not.toBeNull();

    // Pressing Escape dismisses ONLY the status menu, NOT the TaskDetailDrawer!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector(`[data-task-status-menu="${currentTask.id}"]`)).toBeNull();
    expect(drawerClosed).toBe(0);

    // Selecting an active status updates the store live.
    await click(drawerTrigger);
    const readyOpt = document.body.querySelector<HTMLButtonElement>('[data-task-status-option="ready"]')!;
    await click(readyOpt);
    await act(async () => { await Promise.resolve(); });
    expect(useHelmStore.getState().tasks.find((t) => t.id === currentTask.id)?.status).toBe("ready");
    await drawer.unmount();

    // TaskTopPanel right-sidebar header also mounts TaskStatusMenu.
    const sidePanel = await dom.mount(
      <TaskTopPanel id={currentTask.id} initial={currentTask} placement="right" onCollapse={() => {}} />,
    );
    const sideTrigger = sidePanel.container.querySelector<HTMLButtonElement>(`[data-task-status-trigger="${currentTask.id}"]`)!;
    expect(sideTrigger).toBeTruthy();
    await click(sideTrigger);
    expect(document.body.querySelector(`[data-task-status-menu="${currentTask.id}"]`)).not.toBeNull();
  });
});
