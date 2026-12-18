import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Task, type TaskId, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { linkableTasks } from "../components/TaskLinkPicker";
import { taskPrimaryThread, useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView } from "../views/AgentsView";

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
const linkedChat = { ...base, id: newId("thread") as ThreadId, kind: "side_chat", taskId, title: "Launch chat" } as Thread;
const plainChat = { ...base, id: newId("thread") as ThreadId, kind: "side_chat", title: "Plain chat" } as Thread;
const otherTaskId = newId("task") as TaskId;
const taskThread = { ...base, id: newId("thread") as ThreadId, kind: "task_thread", taskId: otherTaskId, title: "T-7: Other" } as Thread;
const main = { ...base, id: newId("thread") as ThreadId, kind: "role_main", title: "Main" } as Thread;
const mkTask = (id: TaskId, key: string, title: string, status: Task["status"], extra: Partial<Task> = {}) => ({
  id, key, title, description: "", status, priority: "medium", labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(), ...extra,
}) as unknown as Task;
const task = mkTask(taskId, "T-522", "Plan the launch", "working", { threadId: linkedChat.id });
const otherTask = mkTask(otherTaskId, "T-7", "Other", "backlog", { threadId: taskThread.id });
const history = { id: newId("message"), threadId: linkedChat.id, authorType: "owner", authorId: "owner", authorName: "", content: "SIDE-CHAT-HISTORY-LINE", toolCalls: [], attachments: [], createdAt: nowIso() } as unknown as ThreadMessage;

describe("taskPrimaryThread", () => {
  test("prefers task.threadId (a linked side chat), then the task thread, then any active linked chat", () => {
    expect(taskPrimaryThread(task, [taskThread, linkedChat])?.id).toBe(linkedChat.id);
    const dedicated = { ...taskThread, id: newId("thread") as ThreadId, taskId } as Thread;
    expect(taskPrimaryThread({ id: taskId }, [linkedChat, dedicated])?.id).toBe(dedicated.id);
    expect(taskPrimaryThread({ id: taskId }, [plainChat, linkedChat])?.id).toBe(linkedChat.id);
    expect(taskPrimaryThread({ id: taskId }, [{ ...linkedChat, status: "archived" }])).toBeUndefined();
    expect(taskPrimaryThread(undefined, [linkedChat], taskId)?.id).toBe(linkedChat.id);
  });
});

describe("linkableTasks", () => {
  test("filters by key or title, active first, and skips the current task", () => {
    const backlog = mkTask(newId("task") as TaskId, "T-10", "Launch backlog item", "backlog");
    const shipped = mkTask(newId("task") as TaskId, "T-11", "Launch shipped", "shipped");
    const all = [backlog, task, shipped, otherTask];
    expect(linkableTasks(all, "launch").map((t) => t.key)).toEqual(["T-522", "T-10"]);
    expect(linkableTasks(all, "T-522").map((t) => t.key)).toEqual(["T-522"]);
    expect(linkableTasks(all, "522").map((t) => t.key)).toEqual(["T-522"]);
    expect(linkableTasks(all, "", taskId).map((t) => t.key)).toEqual(["T-10", "T-7"]);
  });
});

describe("TaskDetailDrawer with a linked side chat", () => {
  test("shows the side chat's history via task.threadId instead of the empty state", () => {
    renderState({ mode: "live", roles: [role], threads: [linkedChat], tasks: [task], messages: { [linkedChat.id]: [history] }, messageCursors: {}, breadcrumbs: { [taskId]: [] } });
    const html = renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expect(html).toContain("SIDE-CHAT-HISTORY-LINE");
    expect(html).not.toContain("Brief Helm on this task");
  });
});

describe("Chat header link controls", () => {
  const view = (threadId: ThreadId) => {
    renderState({ mode: "live", roles: [role], defaultRoleId: role.id, threads: [main, taskThread, linkedChat, plainChat], tasks: [task, otherTask], threadId,
      messages: {}, messageCursors: {}, breadcrumbs: { [taskId]: [], [otherTaskId]: [] } });
    return renderToStaticMarkup(<AgentsView />);
  };
  const header = (html: string) => html.match(/<header[^]*?<\/header>/)?.[0] ?? "";

  test("an unlinked side chat shows Link task; no Change task / Unlink", () => {
    const html = view(plainChat.id);
    expect(header(html)).toContain('aria-label="Link task"');
    expect(html).not.toContain('aria-label="Change task"');
    expect(html).not.toContain('aria-label="Unlink task"');
  });

  test("a linked side chat shows Change task and Unlink in the task panel, not Link task", () => {
    const html = view(linkedChat.id);
    expect(html).not.toContain('aria-label="Link task"');
    const panel = html.slice(html.indexOf("data-task-top-panel"));
    expect(panel).toContain('aria-label="Change task"');
    expect(panel).toContain('aria-label="Unlink task"');
  });

  test("a task thread and the main chat get no link controls", () => {
    for (const id of [taskThread.id, main.id]) {
      const html = view(id);
      expect(html).not.toContain('aria-label="Link task"');
      expect(html).not.toContain('aria-label="Change task"');
      expect(html).not.toContain('aria-label="Unlink task"');
    }
  });
});

describe("linkThreadToTask store action", () => {
  test("calls threads.linkTask and upserts the thread, the task, and clears the old task's pointer", async () => {
    const relinked = { ...linkedChat, taskId: otherTaskId } as Thread;
    const target = { ...otherTask, threadId: otherTask.threadId } as Task;
    const calls: unknown[] = [];
    renderState({
      threads: [linkedChat], tasks: [task, otherTask],
      call: (async (method: string, params: unknown) => { calls.push([method, params]); return { thread: relinked, task: target }; }) as unknown as HelmState["call"],
    });
    await useHelmStore.getState().linkThreadToTask(linkedChat.id, otherTaskId);
    expect(calls).toEqual([["threads.linkTask", { threadId: linkedChat.id, taskId: otherTaskId }]]);
    const state = useHelmStore.getState();
    expect(state.threads.find((t) => t.id === linkedChat.id)?.taskId).toBe(otherTaskId);
    expect(state.tasks.find((t) => t.id === taskId)?.threadId).toBeUndefined();
  });
});
