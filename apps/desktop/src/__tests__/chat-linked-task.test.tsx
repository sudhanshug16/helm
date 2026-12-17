import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Breadcrumb, type Task, type TaskId, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { TaskDetailDrawer, TaskTopPanel } from "../components/TaskDetailDrawer";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView, LinkedTaskHeader, shouldAutoExpandTaskHeader, TASK_HEADER_AUTO_EXPAND_HEIGHT, taskHeaderExpanded } from "../views/AgentsView";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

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
    expect(TASK_HEADER_AUTO_EXPAND_HEIGHT).toBe(760);
    expect(shouldAutoExpandTaskHeader(0)).toBe(false);
    expect(shouldAutoExpandTaskHeader(600)).toBe(false);
    expect(shouldAutoExpandTaskHeader(759)).toBe(false);
    expect(shouldAutoExpandTaskHeader(760)).toBe(true);
    expect(shouldAutoExpandTaskHeader(1100)).toBe(true);
  });
  test("the owner's toggle wins over the height default either way", () => {
    expect(taskHeaderExpanded(null, 1000)).toBe(true);
    expect(taskHeaderExpanded(null, 600)).toBe(false);
    expect(taskHeaderExpanded(false, 1000)).toBe(false);
    expect(taskHeaderExpanded(true, 600)).toBe(true);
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
    const html = header(view(taskThread.id));
    expect(html).toContain(`data-linked-task="${taskId}"`);
    expect(html).toContain(">T-499</span>");
    expect(html).toContain("Dock linked tasks beside chat");
    expect(html).toMatch(/aria-expanded="(true|false)"[^>]*aria-label="(Collapse|Expand) task details"/);
    // Debug link + side-chats toggle stay on the right, outside the dropdown button.
    expect(html).toContain('aria-label="Toggle side chats"');
    const dropdown = html.match(/<button[^>]*data-linked-task[^]*?<\/button>/)?.[0] ?? "";
    expect(dropdown).not.toContain("Toggle side chats");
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
    expect(html).not.toContain("data-task-inline-panel");
    expect(html).not.toContain("<dialog");
  });

  test("collapsed: chevron down plus compact status and PR badges", () => {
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

  test("renders title, description, properties strip, PR & gates and actions", () => {
    const html = panel();
    expect(html).toContain(`data-task-top-panel="${taskId}"`);
    expect(html).toContain("max-h-[38vh]");
    expect(html).toContain("overflow-y-auto");
    // A clearly separated pinned surface over the chat: elevated, crisp edge, shadow, and only the
    // inner area scrolls (fading at its bottom so clipped content never slices against the chat).
    expect(html).toMatch(/<section data-task-top-panel="[^"]+"[^>]*class="relative z-10 shrink-0 border-b border-line-2 bg-surface shadow-dock/);
    expect(html).toMatch(/<div data-task-top-scroll="true" class="fade-bottom max-h-\[38vh\] overflow-y-auto/);
    expect(html).toContain("Dock linked tasks beside chat");
    expect(html).toContain('title="Edit title (Enter / F2)"');
    expect(html).toContain("<strong>inline</strong>");
    expect(html).toContain('data-task-properties="strip"');
    for (const label of ['aria-label="Status"', 'aria-label="Priority"', 'aria-label="Due date"', 'aria-label="Add label"', "Updated"]) expect(html).toContain(label);
    expect(html).toContain("Pull request &amp; gates");
    expect(html).toContain(">#812</span>");
    expect(html).toContain("abcdef123456");
    for (const label of ['aria-label="Open in Board"', 'aria-label="Open full sheet"', 'aria-label="Collapse task details"', 'aria-label="Copy T-499"']) expect(html).toContain(label);
  });

  test("a PR without a head SHA still renders its gates", () => {
    const { headSha: _sha, ...pr } = (task as unknown as { pr: Record<string, unknown> }).pr;
    const html = panel({ ...task, pr } as unknown as Task);
    expect(html).toContain(">#812</span>");
    expect(html).toContain("Stale review");
    expect(html).not.toContain("abcdef123456");
  });

  test("no linked PR is a one-line note", () => {
    const html = panel({ ...task, pr: undefined } as Task);
    expect(html).toContain("No pull request linked yet.");
    expect(html).not.toContain("border-dashed");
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
    expect(html).not.toContain("Reply to Helm");
    expect(html).not.toContain("<dialog");
  });
});

describe("TaskDetailDrawer (Board)", () => {
  test("keeps its thread tab, composer and labelled properties in a non-modal docked sheet", () => {
    renderState({ mode: "live", roles: [role], threads: [taskThread], tasks: [task], messages: { [taskThread.id]: [transcript] }, messageCursors: {}, breadcrumbs: { [taskId]: [crumb] } });
    const html = renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(html).not.toContain("<dialog");
    expect(html).toContain(`data-task-sheet="${taskId}"`);
    expect(html).toContain('aria-label="Task pane"');
    expect(html).toContain("Reply to Helm");
    expect(html).toContain('data-task-properties="rows"');
    expect(html).toContain("Properties");
    expect(html).toContain("Pull request &amp; gates");
    expect(html).not.toContain("data-task-top-panel");
  });

  test("the top panel and drawer share one set of editors (no duplicated mutation logic)", () => {
    const code = readFileSync(join(import.meta.dir, "..", "components/TaskDetailDrawer.tsx"), "utf8");
    expect(code.match(/call\("tasks\.update"/g)).toHaveLength(1);
    expect(code.match(/call\("tasks\.get"/g)).toHaveLength(1);
    expect(code.match(/useTaskEditor\(id, initial\)/g)).toHaveLength(2);
    // Neither surface is a modal: both dock inside their view, so the sidebar stays usable.
    expect(code).not.toContain("useOverlayModal");
  });
});
