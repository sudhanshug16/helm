import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate,
  newId,
  nowIso,
  projectThreadId,
  type AgentId,
  type AgentRole,
  type AgentRun,
  type Matter,
  type MatterEdgeId,
  type MatterId,
  type Project,
  type ProjectId,
  type Task,
  type TaskId,
  type Thread,
  type ThreadId,
  type ThreadMessage,
} from "@helm/protocol";
import { ChatTabBar } from "../components/ChatTabBar";
import { ProjectContextPanel, mattersForProject } from "../components/ProjectContextPanel";
import { AgentsNav } from "../components/SidebarNav";
import { sidebarRecentChats } from "../lib/chat-list";
import { useDeveloperMode } from "../lib/dev-mode";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView } from "../views/AgentsView";
import { BoardView } from "../views/BoardView";
import { SettingsLayout } from "../views/SettingsView";
import { click, installDom, type, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const at = "2026-12-26T10:00:00.000Z";

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: newId("project") as ProjectId,
    slug: "apollo",
    name: "Apollo Launch",
    description: "Q1 product launch coordination and customer migration.",
    color: "#7c8cff",
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function makeMatter(projectId: ProjectId, overrides: Partial<Matter> = {}): Matter {
  return {
    id: newId("matter") as MatterId,
    title: "Launch freeze date",
    summary: "No schema migrations after Jan 15 without VP sign-off.",
    status: "active",
    lockVersion: 1,
    eventCount: 1,
    firstOccurredAt: at,
    lastOccurredAt: at,
    createdAt: at,
    updatedAt: at,
    associations: [
      {
        id: newId("matterEdge") as MatterEdgeId,
        entityType: "project",
        entityId: projectId,
        state: "confirmed",
        origin: "explicit",
        createdAt: at,
      },
    ],
    ...overrides,
  } as Matter;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: newId("task") as TaskId,
    key: "T-42",
    title: "Finalize launch checklist",
    description: "",
    status: "working",
    domain: "engineering",
    priority: "high",
    ownerRoleId: role.id,
    assigneeRoleIds: [],
    labels: ["launch"],
    createdBy: "owner",
    createdAt: at,
    updatedAt: at,
    ...overrides,
  } as Task;
}

describe("Project Context Chats: Sidebar, chat-list, ChatTabBar, AgentsView & ProjectContextPanel", () => {
  let dom: TestDom;
  const initial: HelmState = { ...useHelmStore.getInitialState() };

  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => {
    await dom.cleanup();
    localStorage.clear();
    useDeveloperMode.getState().resetForTests();
    useHelmStore.setState(initial, true);
  });
  afterAll(() => dom.restore());

  test("sidebarRecentChats excludes canonical project threads while keeping side chats and main unread count", () => {
    const project = makeProject();
    const canonical: Thread = {
      id: projectThreadId(project.id),
      roleId: role.id,
      projectId: project.id,
      title: project.name,
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 1,
      createdAt: at,
      updatedAt: "2026-12-26T10:05:00.000Z",
    };
    const side: Thread = {
      id: newId("thread") as ThreadId,
      roleId: role.id,
      title: "Regular chat",
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: at,
      updatedAt: "2026-12-26T10:04:00.000Z",
    };
    const recent = sidebarRecentChats([canonical, side]);
    expect(recent.items.map((t) => t.id)).toEqual([side.id]);
    expect(recent.items.some((t) => t.id === canonical.id)).toBe(false);
  });

  test("Sidebar Projects opens project chat on click, highlights active project chat, shows running/unread/memory indicators, and has Edit/Shortcut/Archive context menu", async () => {
    const project = makeProject();
    const other = makeProject({ name: "Billing", slug: "billing", color: "#4cb782" });
    const projThread: Thread = {
      id: projectThreadId(project.id),
      roleId: role.id,
      projectId: project.id,
      title: project.name,
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: at,
      updatedAt: at,
    };
    const otherThread: Thread = {
      id: projectThreadId(other.id),
      roleId: role.id,
      projectId: other.id,
      title: other.name,
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 2,
      createdAt: at,
      updatedAt: at,
    };
    const matter = makeMatter(project.id);
    const archivedCalls: string[] = [];

    useHelmStore.setState({
      mode: "live",
      section: "board",
      roles: [role],
      defaultRoleId: role.id,
      projects: [project, other],
      threads: [projThread, otherThread],
      matters: [matter],
      runs: [],
      archiveProject: (async (id: ProjectId) => {
        archivedCalls.push(id);
        return { ...project, archivedAt: nowIso() };
      }) as HelmState["archiveProject"],
    });

    const { container } = await dom.mount(<AgentsNav />);
    const projBtn = container.querySelector<HTMLButtonElement>(`[data-sidebar-project="${project.id}"]`)!;
    expect(projBtn).toBeTruthy();
    // Memory count shown when idle and read
    expect(projBtn.textContent).toContain("1");
    // Other project shows unread indicator
    const otherBtn = container.querySelector<HTMLButtonElement>(`[data-sidebar-project="${other.id}"]`)!;
    expect(otherBtn.querySelector('[aria-label="Unread"]')).toBeTruthy();

    // Clicking project opens its canonical project chat in Agents view and highlights the sidebar row
    await click(projBtn);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: projThread.id });
    expect(container.querySelector(`[data-sidebar-project="${project.id}"]`)?.getAttribute("aria-current")).toBe("page");

    // Running state replaces memory count with live spinner
    await act(async () => {
      useHelmStore.setState({
        runs: [{ id: newId("run"), threadId: projThread.id, agentId: role.id, status: "running", startedAt: at } as unknown as AgentRun],
      });
    });
    expect(container.querySelector(`[data-sidebar-project="${project.id}"] .animate-spin`)).toBeTruthy();

    // Right-click menu exposes Edit project, Set shortcut…, and Archive project
    await act(async () => {
      projBtn.parentElement!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const menu = container.querySelector("[data-sidebar-menu]")!;
    expect(menu.textContent).toContain("Edit project");
    expect(menu.textContent).toContain("Set shortcut");
    expect(menu.textContent).toContain("Archive project");

    const editBtn = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Edit project"))!;
    await click(editBtn);
    expect(useHelmStore.getState().projectModal).toEqual({ mode: "edit", id: project.id });

    // Reopen context menu and click Archive project
    await act(async () => {
      projBtn.parentElement!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const archiveBtn = [...container.querySelectorAll<HTMLButtonElement>("[data-sidebar-menu] button")].find((b) => b.textContent?.includes("Archive project"))!;
    await click(archiveBtn);
    expect(archivedCalls).toEqual([project.id]);
  });

  test("ChatTabBar renders ProjectDot for idle project chat tabs", () => {
    const project = makeProject({ color: "#eb5757" });
    const projThread: Thread = {
      id: projectThreadId(project.id),
      roleId: role.id,
      projectId: project.id,
      title: project.name,
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: at,
      updatedAt: at,
    };
    renderState({ projects: [project] });
    const html = renderToStaticMarkup(
      <ChatTabBar
        tabs={[projThread]}
        activeThreadId={projThread.id}
        draft={false}
        totalChats={1}
        unreadCount={0}
        allChatsOpen={false}
        onToggleAllChats={() => {}}
        titleOf={(t) => t.title}
        liveThreadIds={new Set()}
        t3LiveThreadIds={new Set()}
        waitingThreadIds={new Set()}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onNewChat={() => {}}
        showSession={false}
        onToggleSession={() => {}}
        liveSessionCount={0}
      />,
    );
    expect(html).toContain("#eb5757");
  });

  test("AgentsView renders Project Context Chat header (no Link task), auto-expands ProjectContextPanel at 0 messages, collapses when messages exist, and supports memory CRUD + active tasks", async () => {
    const project = makeProject();
    const projThread: Thread = {
      id: projectThreadId(project.id),
      roleId: role.id,
      projectId: project.id,
      title: project.name,
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: at,
      updatedAt: at,
    };
    const existingMatter = makeMatter(project.id);
    const projTask = makeTask({ projectId: project.id });
    const rpcCalls: { method: string; params: unknown }[] = [];

    useHelmStore.setState({
      mode: "live",
      section: "agents",
      roles: [role],
      defaultRoleId: role.id,
      projects: [project],
      threads: [projThread],
      threadId: projThread.id,
      openChatTabs: [projThread.id],
      matters: [existingMatter],
      tasks: [projTask],
      messages: { [projThread.id]: [] },
      messageCursors: { [projThread.id]: undefined },
      call: (async (method: string, params: Record<string, unknown>) => {
        rpcCalls.push({ method, params });
        if (method === "memory.matters.list") return { items: [existingMatter] };
        if (method === "threads.messages") return { items: [] };
        if (method === "runs.list") return { items: [] };
        if (method === "memory.matters.create") {
          const created = makeMatter(project.id, {
            title: String(params.title),
            summary: String(params.summary ?? ""),
          });
          return { matter: { ...created, events: [] } };
        }
        if (method === "memory.matters.update") {
          if (Array.isArray(params.removeAssociationIds)) {
            return { matter: { ...existingMatter, lockVersion: 2, associations: [], events: [] } };
          }
          return {
            matter: {
              ...existingMatter,
              lockVersion: 2,
              title: String(params.title ?? existingMatter.title),
              summary: String(params.summary ?? existingMatter.summary),
              events: [],
            },
          };
        }
        if (method === "memory.matters.archive") {
          return { matter: { ...existingMatter, archivedAt: nowIso(), events: [] } };
        }
        return {};
      }) as unknown as HelmState["call"],
    });

    // 0 messages -> ProjectContextPanel starts EXPANDED, Link task button is hidden
    const { container, unmount } = await dom.mount(<AgentsView />);
    expect(container.querySelector(`[data-project-context-toggle="${project.id}"]`)?.textContent).toContain("Context · 1 memory");
    expect(container.querySelector(`[data-project-context-panel="${project.id}"]`)).toBeTruthy();
    expect(container.textContent).not.toContain("Link task");
    expect(container.textContent).toContain(project.description);
    expect(container.textContent).toContain("Launch freeze date");
    expect(container.querySelector(`[data-project-task="${projTask.id}"]`)).toBeTruthy();
    expect(container.querySelector(`[data-project-task="${projTask.id}"] [data-task-status-trigger="${projTask.id}"]`)).toBeTruthy();
    // Zero nested buttons anywhere in the view!
    expect(container.querySelectorAll("button button").length).toBe(0);

    // Inline + Add memory calls memory.matters.create with confirmed project association
    await click(container.querySelector<HTMLButtonElement>("[data-add-project-memory]")!);
    await type(container.querySelector<HTMLInputElement>('input[aria-label="Memory title"]')!, "Pricing tier v2");
    await type(container.querySelector<HTMLInputElement>('input[aria-label="Memory summary"]')!, "Pro plan starts at $49/mo");
    await act(async () => {
      container.querySelector<HTMLFormElement>("[data-project-memory-form]")!.requestSubmit();
      await Promise.resolve();
    });
    expect(rpcCalls.find((c) => c.method === "memory.matters.create")?.params).toMatchObject({
      title: "Pricing tier v2",
      summary: "Pro plan starts at $49/mo",
      associations: [{ entityType: "project", entityId: project.id, state: "confirmed" }],
    });
    expect(mattersForProject(useHelmStore.getState().matters, project.id)).toHaveLength(2);

    // Untagging existing matter calls memory.matters.update with removeAssociationIds
    await click(container.querySelector<HTMLButtonElement>(`[data-untag-project-memory="${existingMatter.id}"]`)!);
    expect(rpcCalls.find((c) => c.method === "memory.matters.update")?.params).toMatchObject({
      id: existingMatter.id,
      removeAssociationIds: [existingMatter.associations[0]!.id],
    });
    expect(mattersForProject(useHelmStore.getState().matters, project.id).map((m) => m.title)).toEqual(["Pricing tier v2"]);

    // Toggling header pill collapses panel
    await click(container.querySelector<HTMLButtonElement>(`[data-project-context-toggle="${project.id}"]`)!);
    expect(container.querySelector(`[data-project-context-panel="${project.id}"]`)).toBeNull();
    await unmount();

    // When messages exist -> ProjectContextPanel starts COLLAPSED by default
    const msg: ThreadMessage = {
      id: newId("message"),
      threadId: projThread.id,
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: "Let's plan launch week",
      attachments: [],
      toolCalls: [],
      createdAt: at,
    };
    useHelmStore.setState({ messages: { [projThread.id]: [msg] } });
    const mountedWithMsgs = await dom.mount(<AgentsView />);
    expect(mountedWithMsgs.container.querySelector(`[data-project-context-panel="${project.id}"]`)).toBeNull();
    expect(mountedWithMsgs.container.querySelector(`[data-project-context-toggle="${project.id}"]`)?.getAttribute("aria-expanded")).toBe("false");
  });

  test("BoardView renders TaskStatusMenu on Kanban cards & list rows with zero nested buttons and preserves task label pills when PR is hidden in non-dev mode", async () => {
    const project = makeProject();
    const taskWithPr = makeTask({
      projectId: project.id,
      labels: ["billing"],
      pr: {
        repo: "helm/helm",
        number: 99,
        url: "https://github.com/helm/helm/pull/99",
        ciStatus: "passed",
        codexClean: true,
        hasUxChanges: false,
        screenshotsAttached: false,
        deployStatus: "none",
      },
    });
    useHelmStore.setState({
      mode: "live",
      roles: [role],
      projects: [project],
      tasks: [taskWithPr],
      taskId: undefined,
      threads: [],
      runs: [],
      secretRequests: [],
    });

    // Non-dev mode: PR #99 is hidden, label pill "billing" IS visible, ProjectBadge IS visible, and TaskStatusMenu is present with zero nested buttons!
    localStorage.setItem("helm.board.view", "board");
    const boardMount = await dom.mount(<BoardView addFocus={0} />);
    expect(boardMount.container.querySelectorAll("button button").length).toBe(0);
    expect(boardMount.container.querySelector(`[data-task-status-trigger="${taskWithPr.id}"]`)).toBeTruthy();
    expect(boardMount.container.textContent).toContain("billing");
    expect(boardMount.container.textContent).toContain(project.name);
    expect(boardMount.container.textContent).not.toContain("#99");
    await boardMount.unmount();

    // Developer Mode on: PR #99 appears on card and suppresses duplicate label pill
    useDeveloperMode.getState().setDeveloperMode(true);
    const devBoard = await dom.mount(<BoardView addFocus={0} />);
    expect(devBoard.container.textContent).toContain("#99");
    await devBoard.unmount();

    // List view: zero nested buttons + clickable TaskStatusMenu (clicking status trigger opens menu without opening the task!)
    localStorage.setItem("helm.board.view", "list");
    const listMount = await dom.mount(<BoardView addFocus={0} />);
    expect(listMount.container.querySelectorAll("button button").length).toBe(0);
    const statusTrigger = listMount.container.querySelector<HTMLButtonElement>(`[data-task-status-trigger="${taskWithPr.id}"]`)!;
    expect(statusTrigger).toBeTruthy();
    await click(statusTrigger);
    expect(document.querySelector(`[data-task-status-menu="${taskWithPr.id}"]`)).toBeTruthy();
    expect(useHelmStore.getState().taskId).toBeUndefined();
  });

  test("SettingsLayout redirects harnesses tab to general when Developer Mode turns off", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const selected: string[] = [];
    const { container } = await dom.mount(<SettingsLayout tab="harnesses" onSelect={(tab) => selected.push(tab)} />);
    expect(container.textContent).toContain("Harnesses & Runs");
    expect(selected).toEqual([]);

    await act(async () => {
      useDeveloperMode.getState().setDeveloperMode(false);
    });
    expect(selected).toEqual(["general"]);
  });
});

// Keep ProjectContextPanel directly mountable without crashing when collapsed.
test("ProjectContextPanel returns null when collapsed", () => {
  const project = makeProject();
  expect(
    renderToStaticMarkup(
      <ProjectContextPanel
        project={project}
        expanded={false}
        onCollapse={() => {}}
        onEditProject={() => {}}
        onOpenTask={() => {}}
      />,
    ),
  ).toBe("");
});
