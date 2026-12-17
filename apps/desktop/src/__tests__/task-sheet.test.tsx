import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Task, type TaskId, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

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
const taskId = newId("task") as TaskId;
const thread = {
  roleId: role.id, status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
  id: newId("thread") as ThreadId, kind: "task_thread", taskId, title: "T-7: Sheet",
} as Thread;
const task = {
  id: taskId, key: "T-7", title: "Keep the sheet open", description: "A **long** brief", status: "working", priority: "high",
  labels: [], ownerRoleId: role.id, threadId: thread.id, createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(),
} as unknown as Task;
const reply = { id: newId("message"), threadId: thread.id, authorType: "agent", authorId: role.id, content: "LATEST-REPLY", toolCalls: [], attachments: [], createdAt: nowIso() } as unknown as ThreadMessage;

describe("Board task survives leaving the Board", () => {
  const leaveAndReturn: [string, () => void][] = [
    ["a Web App", () => useHelmStore.getState().openWebApp("app_slack")],
    ["the Browser", () => useHelmStore.getState().openBrowser()],
    ["Chat", () => useHelmStore.getState().openChat()],
    ["a thread", () => useHelmStore.getState().openThread(thread.id)],
    ["a new chat", () => useHelmStore.getState().startNewChat()],
    ["Settings", () => useHelmStore.getState().openSettings("general")],
    ["Apps", () => useHelmStore.getState().openApps()],
    ["Memory", () => useHelmStore.getState().navigate("memory")],
  ];
  for (const [name, leave] of leaveAndReturn) {
    test(`Board → ${name} → Board keeps the task open`, () => {
      useHelmStore.setState({ tasks: [task] });
      useHelmStore.getState().openTask(taskId);
      expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId });
      leave();
      expect(useHelmStore.getState().section).not.toBe("board");
      expect(useHelmStore.getState().taskId).toBe(taskId);
      useHelmStore.getState().navigate("board");
      expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId });
    });
  }

  test("closing the sheet (openTask()) clears the task and stays on the Board", () => {
    useHelmStore.getState().openTask(taskId);
    useHelmStore.getState().openTask();
    expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId: undefined });
  });

  test("Back / Forward restore the Board exactly: closed vs. with its task", () => {
    useHelmStore.setState({ tasks: [task] });
    useHelmStore.getState().openTask(taskId);
    useHelmStore.getState().openNavLocation({ section: "board" });
    expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId: undefined });
    useHelmStore.getState().openNavLocation({ section: "settings", settingsTab: "general" });
    useHelmStore.getState().openNavLocation({ section: "board", taskId });
    expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId });
  });

  test("a Web App re-select is not blocked by a task left open on the Board", () => {
    useHelmStore.setState({ section: "app", activeAppId: "app_slack", taskId, activeAppTabs: {}, appUnread: {} });
    useHelmStore.getState().openWebApp("app_slack");
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack", taskId });
  });
});

describe("TaskDetailDrawer layout", () => {
  const render = () => {
    renderState({ mode: "live", roles: [role], threads: [thread], tasks: [task], messages: { [thread.id]: [reply] }, messageCursors: {}, breadcrumbs: {} });
    return renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
  };

  test("is a non-modal region docked in its view with a view-only scrim", () => {
    const html = render();
    expect(html).not.toContain("<dialog");
    expect(html).toContain('role="region"');
    expect(html).toMatch(/data-task-sheet="[^"]+" class="absolute inset-0 z-20/);
    expect(html).toContain("data-task-sheet-scrim");
    const code = readFileSync(join(import.meta.dir, "..", "components/TaskDetailDrawer.tsx"), "utf8");
    expect(code).not.toContain("useOverlayModal");
    expect(code).not.toContain("showModal");
  });

  test("renders the transcript as regular chat in its own scroll pane, below an elevated header with a description toggle", () => {
    const html = render();
    const header = html.indexOf("data-task-sheet-header");
    const pane = html.indexOf('data-task-sheet-pane="thread"');
    expect(header).toBeGreaterThan(-1);
    expect(pane).toBeGreaterThan(header);
    expect(html.indexOf("data-task-description")).toBeGreaterThan(header);
    expect(html.indexOf("data-task-description")).toBeLessThan(pane);
    // The chat variant owns its own scroller (and the Jump to latest pill), not the document layout.
    expect(html.slice(pane)).toContain('data-transcript="chat"');
    expect(html.slice(pane)).toContain("LATEST-REPLY");
    expect(html).toContain("data-task-description-toggle");
    expect(html).toMatch(/data-task-description-toggle[^>]*aria-expanded="true"/);
    expect(html).toContain("Reply to Helm");
  });

  test("the Board and Chat views are positioning parents for the docked sheet", () => {
    for (const file of ["views/BoardView.tsx", "views/AgentsView.tsx"]) {
      const code = readFileSync(join(import.meta.dir, "..", file), "utf8");
      expect(code).toContain('return <div className="relative flex min-h-0 flex-1 flex-col">');
    }
  });
});
