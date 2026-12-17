import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type PodBrowserTab, type Task, type TaskId, type Thread, type ThreadId, type ThreadMessage,
} from "@helm/protocol";
import { AgentDrawer } from "../components/AgentDrawer";
import { ChatPane } from "../components/ChatPane";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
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

const src = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const taskId = newId("task") as TaskId;
const base = { roleId: role.id, status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } as const;
const main = { ...base, id: newId("thread") as ThreadId, kind: "role_main", title: "Main" } as Thread;
const taskThread = { ...base, id: newId("thread") as ThreadId, kind: "task_thread", taskId, title: "T-9: Unify" } as Thread;
const task = {
  id: taskId, key: "T-9", title: "Unify chat", description: "", status: "working", priority: "high",
  labels: [], ownerRoleId: role.id, threadId: taskThread.id, createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(),
} as unknown as Task;
const reply = (threadId: ThreadId, content: string) => ({
  id: newId("message"), threadId, authorType: "agent", authorId: role.id, content, toolCalls: [], attachments: [], createdAt: nowIso(),
}) as unknown as ThreadMessage;
const tab: PodBrowserTab = {
  tabId: 7, url: "https://example.com/docs", title: "Example Docs", pinned: false, active: true, loading: false,
  canGoBack: false, canGoForward: false, paused: false, agentActive: false,
};

function seed() {
  renderState({
    mode: "live", roles: [role], defaultRoleId: role.id, threads: [main, taskThread], tasks: [task], browserTabs: [tab],
    messages: { [main.id]: [reply(main.id, "MAIN-REPLY")], [taskThread.id]: [reply(taskThread.id, "TASK-REPLY")] },
    messageCursors: {}, breadcrumbs: {},
  });
}

/** The one transcript list class every chat surface renders. */
const TRANSCRIPT = "mx-auto flex w-full max-w-[740px] flex-col gap-3";

function expectUnifiedChat(html: string, reply: string) {
  expect(html).toContain("data-chat-pane");
  expect(html).toContain('data-transcript="chat"');
  expect(html).toContain(TRANSCRIPT);
  expect(html).toContain(reply);
  expect(html).toContain("data-model-switcher");
  expect(html).toContain("data-tab-context-chip");
  expect(html.match(/data-chat-pane="true"/g)).toHaveLength(1);
}

describe("one chat UI across Helm", () => {
  test("⌘J drawer renders ChatPane with the unified transcript, model switcher and the on-screen tab attached", () => {
    seed();
    const html = renderToStaticMarkup(<AgentDrawer contextTabId={7} />);
    expectUnifiedChat(html, "MAIN-REPLY");
    expect(html).toContain("Example Docs");
    expect(html).not.toContain(">Attach tab<");
  });

  test("Chat renders the same ChatPane, detached by default (Attach tab)", () => {
    seed();
    useHelmStore.setState({ threadId: main.id });
    const html = renderToStaticMarkup(<AgentsView />);
    expectUnifiedChat(html, "MAIN-REPLY");
    expect(html).toContain(">Attach tab<");
  });

  test("Board task sheet renders the same ChatPane, docked under its header", () => {
    seed();
    const html = renderToStaticMarkup(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    expectUnifiedChat(html, "TASK-REPLY");
    expect(html).toContain(">Attach tab<");
    expect(html).toContain("fade-top");
    expect(html).toContain("pt-6");
  });

  test("ChatPane without a thread shows its empty state above the composer", () => {
    seed();
    const html = renderToStaticMarkup(<ChatPane role={role} emptyState={<p>EMPTY-STATE</p>} send={async () => {}} />);
    expect(html).toContain("EMPTY-STATE");
    expect(html).not.toContain("data-transcript");
    expect(html).toContain("data-model-switcher");
  });

  test("the transcript has a single layout: no variants, no document branch", () => {
    const code = src("components/ThreadMessages.tsx");
    expect(code).not.toContain("TranscriptVariant");
    expect(code).not.toContain('"document"');
    expect(code).not.toMatch(/variant[=?:]/);
    for (const file of ["components/AgentDrawer.tsx", "views/AgentsView.tsx", "components/TaskDetailDrawer.tsx"]) {
      const view = src(file);
      expect(view).toContain("<ChatPane");
      expect(view).not.toContain("<ThreadMessages");
      expect(view).not.toMatch(/<Composer[\s/>]/);
    }
    expect(src("components/BackgroundWork.tsx")).not.toContain("variant=");
  });
});
