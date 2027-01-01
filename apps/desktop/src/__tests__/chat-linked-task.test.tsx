import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Breadcrumb, type Task, type TaskId, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { TaskDetailDrawer, TaskTopPanel } from "../components/TaskDetailDrawer";
import { useDeveloperMode } from "../lib/dev-mode";
import {
  AgentsView,
  autoTaskPanelPlacement,
  LinkedTaskHeader,
  readTaskPanelDock,
  resolveTaskPanelPlacement,
  saveTaskPanelDock,
  shouldAutoExpandTaskHeader,
  TASK_PANEL_DOCK_KEY,
  taskHeaderExpanded,
  toggleTaskPanelDock,
} from "../views/AgentsView";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
afterEach(() => useDeveloperMode.getState().resetForTests());

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const base = { roleId: role.id, status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } as const;
const taskId = newId("task") as TaskId;
const taskThread = { ...base, id: newId("thread") as ThreadId, kind: "task_thread", taskId, title: "T-499: Dock tasks" } as Thread;
const sideChat = { ...base, id: newId("thread") as ThreadId, kind: "side_chat", title: "Plain chat" } as Thread;
const main = { ...base, id: newId("thread") as ThreadId, kind: "role_main", title: "Main" } as Thread;
const task = {
  id: taskId, key: "T-499", title: "Dock linked tasks beside chat", description: "Needs **inline** pane", status: "working", priority: "high",
  labels: ["desktop"], ownerRoleId: role.id, threadId: taskThread.id, createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(),
  pr: {
    repo: "helm/helm", number: 812, url: "https://github.com/helm/helm/pull/812", headSha: "abcdef1234567890", ciStatus: "passed",
    codexClean: true, codexReviewSha: "abcdef1234567890", hasUxChanges: true, screenshotsAttached: false, deployStatus: "none",
  },
} as unknown as Task;
const crumb = { id: newId("breadcrumb"), taskId, kind: "pr_opened", label: "Opened PR #812", actorId: "system", payload: {}, createdAt: nowIso() } as unknown as Breadcrumb;
const transcript = { id: newId("message"), threadId: taskThread.id, author: "agent", content: "UNIQUE-TRANSCRIPT-LINE", toolCalls: [], attachments: [], createdAt: nowIso() } as unknown as ThreadMessage;

describe("shouldAutoExpandTaskHeader", () => {
  test("tall chat panes start the task expanded, short ones collapsed into the dropdown", () => {
    expect(shouldAutoExpandTaskHeader(0)).toBe(false);
    expect(shouldAutoExpandTaskHeader(600)).toBe(false);
    expect(shouldAutoExpandTaskHeader(759)).toBe(false);
    expect(shouldAutoExpandTaskHeader(760)).toBe(true);
    expect(shouldAutoExpandTaskHeader(1100)).toBe(true);
    // Right sidebar consumes zero vertical chat height, so it stays expanded on shorter displays.
    expect(shouldAutoExpandTaskHeader(600, "right")).toBe(true);
    expect(shouldAutoExpandTaskHeader(350, "right")).toBe(false);
  });
  test("the owner's toggle wins over the height default either way", () => {
    expect(taskHeaderExpanded(null, 1000)).toBe(true);
    expect(taskHeaderExpanded(null, 600)).toBe(false);
    expect(taskHeaderExpanded(false, 1000)).toBe(false);
    expect(taskHeaderExpanded(true, 600)).toBe(true);
    expect(taskHeaderExpanded(null, 600, "right")).toBe(true);
    expect(taskHeaderExpanded(false, 600, "right")).toBe(false);
  });
});

describe("Adaptive task panel placement (right sidebar vs top) & user toggle", () => {
  test("autoTaskPanelPlacement puts MacBook Air default on right and higher-def displays (including Air More Space) on top", () => {
    // MacBook Air 13" M2/M3/M4 default (1470x923 -> canvas ~1250x879) -> right sidebar
    expect(autoTaskPanelPlacement(1250, 879)).toBe("right");
    // MacBook Air 13" M1 default (1440x875 -> canvas ~1220x831) -> right sidebar
    expect(autoTaskPanelPlacement(1220, 831)).toBe("right");
    // MacBook Pro 14" default (1512x945 -> canvas ~1292x901) -> right sidebar
    expect(autoTaskPanelPlacement(1292, 901)).toBe("right");
    // MacBook Air 13" "More Space" (1710x1112 -> canvas ~1490x970..1031) -> top
    expect(autoTaskPanelPlacement(1490, 970)).toBe("top");
    expect(autoTaskPanelPlacement(1490, 1031)).toBe("top");
    // External high-def monitor (2000x1102 -> canvas ~1780x1058) -> top
    expect(autoTaskPanelPlacement(1780, 1058)).toBe("top");
    // Narrow half-screen window -> top (don't crush chat column)
    expect(autoTaskPanelPlacement(720, 840)).toBe("top");
  });

  test("user toggle overrides auto placement and returns to auto when toggled back", () => {
    // On MacBook Air (auto = right): toggling pins "top", toggling again returns to "auto".
    expect(toggleTaskPanelDock("auto", 1250, 879)).toBe("top");
    expect(resolveTaskPanelPlacement("top", 1250, 879)).toBe("top");
    expect(toggleTaskPanelDock("top", 1250, 879)).toBe("auto");
    expect(resolveTaskPanelPlacement("auto", 1250, 879)).toBe("right");

    // On high-def monitor (auto = top): toggling pins "right", toggling again returns to "auto".
    expect(toggleTaskPanelDock("auto", 1780, 1058)).toBe("right");
    expect(resolveTaskPanelPlacement("right", 1780, 1058)).toBe("right");
    expect(toggleTaskPanelDock("right", 1780, 1058)).toBe("auto");
    expect(resolveTaskPanelPlacement("auto", 1780, 1058)).toBe("top");

    // Explicit "right" safely falls back to "top" if the window is shrunk ultra-narrow (<640px).
    expect(resolveTaskPanelPlacement("right", 560, 800)).toBe("top");
  });
});

describe("Adaptive task panel DOM interactions in AgentsView", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => {
    await dom.cleanup();
    localStorage.clear();
  });
  afterAll(() => dom.restore());

  const setViewport = (width: number, height: number) => {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
    Object.defineProperty(window, "innerHeight", { value: height, configurable: true, writable: true });
  };

  test("auto-docks to right sidebar on MacBook Air viewport, toggles smoothly to top & back, and auto-docks to top on high-def", async () => {
    renderState({
      mode: "live", roles: [role], defaultRoleId: role.id, threads: [main, taskThread, sideChat], tasks: [task],
      threadId: taskThread.id, messages: { [taskThread.id]: [transcript] }, messageCursors: {}, breadcrumbs: { [taskId]: [crumb] },
      call: (async () => ({ task, breadcrumbs: [crumb] })) as never,
    });

    // MacBook Air default (1470x923 -> canvas 1250x879): starts on the right sidebar!
    setViewport(1470, 923);
    const airView = await dom.mount(<AgentsView />);
    expect(airView.container.querySelector(`[data-task-side-panel="${taskId}"]`)).not.toBeNull();
    expect(airView.container.querySelector(`[data-task-top-panel="${taskId}"]`)).toBeNull();
    expect(airView.container.querySelector('[data-task-properties="rows"]')).not.toBeNull();
    expect(airView.container.querySelector('[data-chat-task-split="right"]')).not.toBeNull();

    // Open Activity before toggling to prove toggling preserves TaskTopPanel state without unmounting.
    const activityBtn = airView.container.querySelector<HTMLButtonElement>("[data-task-activity-toggle]")!;
    await click(activityBtn);
    expect(activityBtn.getAttribute("aria-expanded")).toBe("true");

    // Toggle to top via the ··· overflow menu!
    await click(airView.container.querySelector<HTMLButtonElement>("[data-task-more-trigger]")!);
    const toTopBtn = airView.container.querySelector<HTMLButtonElement>('[data-task-dock-toggle="right"]')!;
    expect(toTopBtn.textContent).toContain("Move to top");
    await click(toTopBtn);
    expect(airView.container.querySelector(`[data-task-top-panel="${taskId}"]`)).not.toBeNull();
    expect(airView.container.querySelector(`[data-task-side-panel="${taskId}"]`)).toBeNull();
    expect(airView.container.querySelector('[data-task-properties="strip"]')).not.toBeNull();
    expect(airView.container.querySelector("[data-task-activity-toggle]")?.getAttribute("aria-expanded")).toBe("true");
    expect(readTaskPanelDock()).toBe("top");
    expect(localStorage.getItem(TASK_PANEL_DOCK_KEY)).toBe("top");

    // Toggle back to right -> restores "auto" so high-def screens still auto-adapt!
    await click(airView.container.querySelector<HTMLButtonElement>("[data-task-more-trigger]")!);
    const toRightBtn = airView.container.querySelector<HTMLButtonElement>('[data-task-dock-toggle="top"]')!;
    expect(toRightBtn.textContent).toContain("Move to right sidebar");
    await click(toRightBtn);
    expect(airView.container.querySelector(`[data-task-side-panel="${taskId}"]`)).not.toBeNull();
    expect(readTaskPanelDock()).toBe("auto");
    expect(localStorage.getItem(TASK_PANEL_DOCK_KEY)).toBeNull();
    await airView.unmount();

    // High-def / MacBook Air "More Space" (1710x1075 -> canvas 1490x1031): auto-docks to top!
    setViewport(1710, 1075);
    const hdView = await dom.mount(<AgentsView />);
    expect(hdView.container.querySelector(`[data-task-top-panel="${taskId}"]`)).not.toBeNull();
    expect(hdView.container.querySelector(`[data-task-side-panel="${taskId}"]`)).toBeNull();
    await hdView.unmount();

    // Persisted "right" override is honored on high-def too.
    saveTaskPanelDock("right");
    const pinnedRight = await dom.mount(<AgentsView />);
    expect(pinnedRight.container.querySelector(`[data-task-side-panel="${taskId}"]`)).not.toBeNull();
    await pinnedRight.unmount();
  });
});

describe("Chat title bar as the linked-task dropdown", () => {
  const view = (threadId: ThreadId, tasks: Task[] = [task]) => {
    renderState({ mode: "live", roles: [role], defaultRoleId: role.id, threads: [main, taskThread, sideChat], tasks, threadId,
      messages: { [taskThread.id]: [transcript] }, messageCursors: {}, breadcrumbs: { [taskId]: [crumb] } });
    return renderToStaticMarkup(<AgentsView />);
  };
  const header = (html: string) => html.match(/<header[^]*?<\/header>/)?.[0] ?? "";

  test("a task-linked chat's title is the dropdown: status, key, title and chevron", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const html = header(view(taskThread.id));
    expect(html).toContain(`data-linked-task="${taskId}"`);
    expect(html).toContain(">T-499</span>");
    expect(html).toContain("Dock linked tasks beside chat");
    expect(html).toMatch(/aria-expanded="(true|false)"[^>]*aria-label="(Collapse|Expand) task details"/);
    // Activity filter + debug link stay on the right, outside the dropdown button.
    expect(html).toContain("data-activity-filter");
    expect(html).toContain(`data-copy-debug-link="helm://chat/thread/${taskThread.id}"`);
    const dropdown = html.match(/<button[^>]*data-linked-task[^]*?<\/button>/)?.[0] ?? "";
    expect(dropdown).not.toContain("data-activity-filter");
    expect(dropdown).not.toContain("data-copy-debug-link");
  });

  test("chats without a task keep a plain title: no dropdown, no task panel", () => {
    for (const id of [sideChat.id, main.id]) {
      const html = view(id);
      expect(header(html)).not.toContain("data-linked-task");
      expect(header(html)).not.toContain("task details");
      expect(html).not.toContain("data-task-top-panel");
    }
  });

  test("with room (no window → tall default) the task starts expanded above the transcript, never as a side column or sheet", () => {
    const html = view(taskThread.id);
    expect(header(html)).toContain('aria-expanded="true"');
    expect(header(html)).toContain('aria-label="Collapse task details"');
    const panel = html.indexOf(`data-task-top-panel="${taskId}"`);
    expect(panel).toBeGreaterThan(html.indexOf("</header>"));
    expect(html.indexOf("UNIQUE-TRANSCRIPT-LINE")).toBeGreaterThan(panel);
    expect(html).not.toContain("<dialog");
  });

  test("collapsed: chevron down plus compact status and Developer Mode PR badge, with sibling TaskStatusMenu", () => {
    const offHtml = renderToStaticMarkup(<LinkedTaskHeader task={task} title={task.title} expanded={false} onToggle={() => {}} />);
    expect(offHtml).toContain(`data-task-status-trigger="${task.id}"`);
    expect(offHtml).toContain('aria-expanded="false"');
    expect(offHtml).toContain('aria-label="Expand task details"');
    expect(offHtml).toContain("Working");
    expect(offHtml).not.toContain("#812");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<LinkedTaskHeader task={task} title={task.title} expanded={false} onToggle={() => {}} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Expand task details"');
    expect(html).toContain("#812");
    expect(html).toContain("Working");
    const open = renderToStaticMarkup(<LinkedTaskHeader task={task} title={task.title} expanded onToggle={() => {}} />);
    expect(open).toContain('aria-label="Collapse task details"');
    expect(open).not.toContain("#812");
  });

  test("falls back to `Task` while the linked task loads", () => {
    const html = renderToStaticMarkup(<LinkedTaskHeader title="T-499: Dock tasks" expanded={false} onToggle={() => {}} />);
    expect(html).toContain('data-linked-task=""');
    expect(html).toContain(">Task</span>");
  });
});

describe("TaskTopPanel", () => {
  const panel = (value: Task = task) => {
    renderState({ mode: "live", roles: [role], threads: [taskThread], tasks: [value], messages: { [taskThread.id]: [transcript] }, messageCursors: {}, breadcrumbs: { [taskId]: [crumb] } });
    return renderToStaticMarkup(<TaskTopPanel id={taskId} initial={value} onCollapse={() => {}} onOpenSheet={() => {}} onOpenBoard={() => {}} />);
  };

  test("renders title, description, properties strip, PR & gates (Developer Mode only) and actions", () => {
    const offHtml = panel();
    expect(offHtml).not.toContain("Pull request &amp; gates");
    expect(offHtml).not.toContain(">#812</span>");
    expect(panel({ ...task, pr: undefined } as Task)).not.toContain("No pull request linked");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = panel();
    expect(html).toContain(`data-task-top-panel="${taskId}"`);
    expect(html).toContain("Dock linked tasks beside chat");
    expect(html).toContain('title="Edit title (Enter / F2)"');
    expect(html).toContain("<strong>inline</strong>");
    expect(html).toContain('data-task-properties="strip"');
    for (const label of ['aria-label="Status"', 'aria-label="Priority"', 'aria-label="Due date"', 'aria-label="Add label"', "Updated"]) expect(html).toContain(label);
    expect(html).toContain("Pull request &amp; gates");
    expect(html).toContain(">#812</span>");
    expect(html).toContain("abcdef123456");
    for (const label of ['aria-label="Expand task"', 'aria-label="More task actions"', 'aria-label="Collapse task details"', 'aria-label="Copy T-499"']) expect(html).toContain(label);
  });

  test("a PR without a head SHA still renders its gates", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const { headSha: _sha, ...pr } = (task as unknown as { pr: Record<string, unknown> }).pr;
    const html = panel({ ...task, pr } as unknown as Task);
    expect(html).toContain(">#812</span>");
    expect(html).toContain("Stale review");
    expect(html).not.toContain("abcdef123456");
  });

  test("no linked PR is a one-line note", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const html = panel({ ...task, pr: undefined } as Task);
    expect(html).toContain("No pull request linked yet.");
  });

  test("activity stays collapsed behind its toggle", () => {
    const html = panel();
    expect(html).toMatch(/data-task-activity-toggle[^>]*aria-expanded="false"/);
    expect(html).toMatch(/Activity \((<!-- -->)?1(<!-- -->)?\)/);
    expect(html).not.toContain("Opened PR #812");
  });

  test("never duplicates the chat transcript or composer above the chat", () => {
    const html = panel();
    expect(html).not.toContain("UNIQUE-TRANSCRIPT-LINE");
    expect(html).not.toContain('aria-label="Task pane"');
    expect(html).not.toContain("Message Helm…");
    expect(html).not.toContain("<dialog");
  });
});

describe("TaskDetailDrawer (Board)", () => {
  test("keeps its thread tab, composer and labelled properties in a non-modal docked sheet", () => {
    renderState({ mode: "live", roles: [role], threads: [taskThread], tasks: [task], messages: { [taskThread.id]: [transcript] }, messageCursors: {}, breadcrumbs: { [taskId]: [crumb] } });
    const offHtml = renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(offHtml).not.toContain("Pull request &amp; gates");
    expect(offHtml).not.toContain("No pull request linked");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(html).not.toContain("<dialog");
    expect(html).toContain(`data-task-sheet="${taskId}"`);
    expect(html).toContain('aria-label="Task pane"');
    expect(html).toContain("Message Helm…");
    expect(html).toContain('data-task-properties="rows"');
    expect(html).toContain("Properties");
    expect(html).toContain("Pull request &amp; gates");
    expect(html).not.toContain("data-task-top-panel");
  });
});
