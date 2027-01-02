import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chatPreview, cleanPreviewText, helmAgentTemplate, newId, nowIso, searchSnippet,
  type AgentRole, type AgentRun, type ConnectorConfig, type ConnectorId, type MessageId, type PodId, type PodNode, type Project, type ProjectId, type RunId, type Skill, type SkillId, type Task, type TaskId, type Thread, type ThreadId, type ThreadMessage,
} from "@helm/protocol";
import { ChatSurface } from "../components/chat";
import { shouldAutoExpandTaskHeader } from "../lib/task-panel-layout";
import { useDeveloperMode } from "../lib/dev-mode";
import { AgentsView } from "../views/AgentsView";
import { BoardView } from "../views/BoardView";
import { SchedulesWorkspace } from "../views/SchedulesView";
import { SkillsSettings } from "../views/SkillsSettings";
import { IntegrationsSettings } from "../views/SystemIntegrations";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";
import { fakeTransport, storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); });
afterAll(async () => { await dom.restore(); });

const role = { ...helmAgentTemplate(), id: "agt_00000000000000000000000001", createdAt: nowIso(), updatedAt: nowIso() } as AgentRole;
const mac = "pod_01DA1LY000000000000000000A" as PodId;
const server = "pod_01DA1LY000000000000000000B" as PodId;

const pod = (id: PodId, name: string, status: PodNode["status"] = "online"): PodNode => ({
  id, name, baseUrl: `http://${name}.test:4242`, status, lastHeartbeatAt: nowIso(), version: "0.2.16",
  capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, harnesses: [], os: "macos", arch: "arm64", labels: [] },
});

const makeProject = (name: string): Project => ({
  id: newId("project") as ProjectId,
  name,
  slug: name.toLowerCase().replace(/\s+/g, "-"),
  color: "#38bdf8",
  description: "",
  createdAt: nowIso(),
  updatedAt: nowIso(),
});

const makeThread = (over: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId,
  roleId: role.id,
  kind: "side_chat",
  title: "Untitled",
  status: "active",
  autoArchiveOnTaskLand: false,
  unreadCount: 0,
  createdAt: nowIso(),
  updatedAt: nowIso(),
  ...over,
});

const makeRun = (threadId: ThreadId, over: Partial<AgentRun> = {}): AgentRun => ({
  id: newId("run") as RunId,
  agentId: role.id,
  threadId,
  podId: mac,
  epoch: 1,
  status: "completed",
  model: "mock",
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  estimatedCostUsd: 0,
  startedAt: nowIso(),
  finishedAt: nowIso(),
  ...over,
});

describe("Finding 15: clean previews and All chats filters", () => {
  test("cleanPreviewText, searchSnippet, and chatPreview strip [helm ...] prefixes and raw ULIDs", () => {
    const raw = '[helm run.failed] A turn in "Weekly Stripe revenue digest" (thr_01MB9NQRTY9BG7MNQAN3VBTZQF, run_01MB9NQRTY9BG7MNQAN3VBTZQG) failed: API key expired';
    const cleaned = cleanPreviewText(raw);
    expect(cleaned).toBe('A turn in "Weekly Stripe revenue digest" failed: API key expired');
    expect(cleaned).not.toContain("[helm");
    expect(cleaned).not.toContain("thr_");
    expect(cleaned).not.toContain("run_");

    const snippet = searchSnippet(raw, ["Stripe"], 140);
    expect(snippet).toContain("Weekly Stripe revenue digest");
    expect(snippet).not.toContain("[helm");
    expect(snippet).not.toContain("thr_");
    expect(snippet).not.toContain("run_");

    const thread = makeThread({ title: "Run failure pager", firstQuestion: raw });
    const preview = chatPreview({ thread });
    expect(preview.line).toContain("Weekly Stripe revenue digest");
    expect(preview.line).not.toContain("[helm");
    expect(preview.line).not.toContain("thr_");
  });

  test("All chats has New chat, Recent count, project/computer/state filters, failed badge, and Closes with wording", async () => {
    const billing = makeProject("Billing");
    const mobile = makeProject("Mobile");
    const tBilling = makeThread({ title: "Stripe webhook fix", projectId: billing.id, pinnedPodId: mac, autoArchiveOnTaskLand: true });
    const tFailed = makeThread({ title: "Broken digest", projectId: mobile.id, pinnedPodId: server });
    const tWorking = makeThread({ title: "Live sync", pinnedPodId: mac });

    const failedRun = makeRun(tFailed.id, { podId: server, status: "failed", error: "401 Unauthorized" });
    const liveRun = makeRun(tWorking.id, { podId: mac, status: "running", finishedAt: undefined });

    renderState({
      mode: "live",
      origin: "http://127.0.0.1:4242",
      connectedPodId: mac,
      chatHistoryOpen: true,
      roles: [role],
      projects: [billing, mobile],
      pods: [pod(mac, "MacBook Pro"), pod(server, "Studio Server")],
      computers: [{ podId: mac, online: true }, { podId: server, online: true }],
      threads: [tBilling, tFailed, tWorking],
      runs: [failedRun, liveRun],
    } as Partial<HelmState>);
    fakeTransport({});

    const { container } = await dom.mount(<AgentsView />);
    expect(container.querySelector("[data-new-chat]")?.textContent).toContain("New chat");
    expect(container.textContent).not.toContain("Archives on ship");
    expect(container.textContent).toContain("Closes when done");
    expect(container.querySelector("[data-chat-row-failed]")).not.toBeNull();

    // Open single Filter menu -> filter by project -> only Billing chat remains, with removable chip.
    const filterTrigger = container.querySelector<HTMLButtonElement>("[data-all-chats-filter-trigger]")!;
    expect(filterTrigger).not.toBeNull();
    await click(filterTrigger);
    const pickFilter = async (label: string) => {
      const menu = container.querySelector("[data-all-chats-filter-menu]")!;
      const opt = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((b) => b.textContent?.trim() === label)!;
      expect(opt).toBeTruthy();
      await click(opt);
    };
    await pickFilter("Billing");
    expect([...container.querySelectorAll("[data-chat-row]")].map((n) => n.getAttribute("data-chat-row"))).toEqual([tBilling.id]);
    expect(container.querySelector("[data-all-chats-filter-chips]")?.textContent).toContain("Project: Billing");

    // Clear project filter, filter by computer -> Studio Server -> only Broken digest remains.
    await pickFilter("All projects");
    await pickFilter("Studio Server");
    expect([...container.querySelectorAll("[data-chat-row]")].map((n) => n.getAttribute("data-chat-row"))).toEqual([tFailed.id]);

    // Clear computer filter, filter by state -> Failed -> only Broken digest remains.
    await pickFilter("All computers");
    await pickFilter("Failed");
    expect([...container.querySelectorAll("[data-chat-row]")].map((n) => n.getAttribute("data-chat-row"))).toEqual([tFailed.id]);

    // Clicking New chat opens a fresh draft.
    await click(button(container, "New chat"));
    expect(useHelmStore.getState().chatDraft).toBe(true);
  });
});

describe("Findings 16 & 25: Work board columns, single Filter menu, and narrow quick-add", () => {
  const makeTask = (n: number, over: Partial<Task> = {}): Task => ({
    id: newId("task") as TaskId,
    key: `T-${n}` as const,
    title: `Task ${n}`,
    description: "",
    status: "backlog",
    domain: "hybrid",
    priority: "normal",
    assigneeRoleIds: [],
    labels: [],
    createdBy: "owner",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...over,
  });

  test("collapses empty columns into narrow strips with their name, keeps populated columns flexible, and filters by project, priority, and label in one Filter menu", async () => {
    const billing = makeProject("Billing");
    const mobile = makeProject("Mobile");
    const tasks = [
      makeTask(1, { status: "backlog", title: "Stripe retry", projectId: billing.id, priority: "urgent", labels: ["finance"] }),
      makeTask(2, { status: "working", title: "Push alerts", projectId: mobile.id, priority: "high", labels: ["ios"] }),
      makeTask(3, { status: "ready", title: "Release notes", projectId: billing.id, priority: "low", labels: ["launch"] }),
    ];
    renderState({
      mode: "live",
      origin: "http://127.0.0.1:4242",
      connectedPodId: mac,
      roles: [role],
      projects: [billing, mobile],
      tasks,
      counts: { active: 3, shipped: 0, archived: 0 },
    } as Partial<HelmState>);
    fakeTransport({});

    const { container } = await dom.mount(<BoardView addFocus={0} />);
    // Populated columns are expanded, empty ones (needs_decision, blocked, in_review, parked) collapse to narrow strips.
    const collapsed = [...container.querySelectorAll("[data-board-column-collapsed]")].map((el) => el.getAttribute("data-board-column"));
    expect(collapsed).toEqual(["needs_decision", "blocked", "in_review", "parked"]);
    expect(container.querySelector('[data-board-column="blocked"]')?.textContent).toContain("Blocked");

    // Clicking a collapsed strip expands it.
    await click(container.querySelector<HTMLElement>('[data-board-column="blocked"] button')!);
    expect(container.querySelector('[data-board-column="blocked"]')?.hasAttribute("data-board-column-collapsed")).toBe(false);

    // Quick-add has concise placeholder and no invisible hint stealing space when empty.
    const quickAdd = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="New task"]')!;
    expect(quickAdd.placeholder).toBe("Add a task — Helm will title and start it…");
    expect(quickAdd.closest("form")?.textContent).not.toContain("create & dispatch");

    // Open the single Filter menu and filter by Project, Priority, and Label.
    await click(container.querySelector<HTMLElement>("[data-board-filter-trigger]")!);
    const menu = container.querySelector<HTMLElement>("[data-board-filter-menu]")!;
    expect(menu.textContent).toContain("Project");
    expect(menu.textContent).toContain("Priority");
    expect(menu.textContent).toContain("Label");

    // Select Billing project -> only T-1 and T-3 remain.
    await click([...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent?.includes("Billing"))!);
    expect([...container.querySelectorAll("[data-task]")].map((el) => el.getAttribute("data-task"))).toEqual([tasks[0]!.id, tasks[2]!.id]);

    // Also select Urgent priority -> only T-1 remains.
    await click([...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent?.includes("Urgent"))!);
    expect([...container.querySelectorAll("[data-task]")].map((el) => el.getAttribute("data-task"))).toEqual([tasks[0]!.id]);

    // Also select ios label (mismatch) -> shows no matches with Clear filters action.
    await click([...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent === "ios")!);
    expect(container.querySelectorAll("[data-task]")).toHaveLength(0);
    await click(button(container, "Clear filters"));
    expect(container.querySelectorAll("[data-task]")).toHaveLength(3);
  });
});

describe("Finding 19: In-chat Cmd/Ctrl+F (unloaded messages) & edit last own message", () => {
  const msg = (threadId: ThreadId, n: number, over: Partial<ThreadMessage> = {}): ThreadMessage => ({
    id: `msg_01F1ND3D1T00000000000000${String(n).padStart(2, "0")}` as MessageId,
    threadId,
    authorType: "owner",
    authorId: "owner",
    authorName: "Owner",
    content: `Message ${n}`,
    attachments: [],
    toolCalls: [],
    createdAt: new Date(Date.UTC(2027, 0, 1, 10, 0, n)).toISOString(),
    ...over,
  });

  test("Cmd/Ctrl+F opens in-chat find, searches unloaded messages via threads.find, and loads older pages to focus the match", async () => {
    const thread = makeThread({ title: "Long audit" });
    const olderMsg = msg(thread.id, 1, { content: "Early clue: golden-token-99" });
    const recentMsg = msg(thread.id, 2, { content: "Latest status update" });

    renderState({
      mode: "live",
      origin: "http://127.0.0.1:4242",
      connectedPodId: mac,
      roles: [role],
      threads: [thread],
      messages: { [thread.id]: [recentMsg] },
      messageCursors: { [thread.id]: "cursor-page-2" },
    } as Partial<HelmState>);
    const calls = fakeTransport({
      "threads.find": () => ({ items: [{ messageId: olderMsg.id, createdAt: olderMsg.createdAt, snippet: "Early clue: golden-token-99" }], total: 1 }),
      "threads.messages": () => ({ items: [olderMsg], nextCursor: undefined }),
    });

    const { container } = await dom.mount(<ChatSurface threadId={thread.id} role={role} send={async () => {}} />);
    expect(container.querySelector("[data-chat-find-bar]")).toBeNull();

    // Press Ctrl+F / Cmd+F to open find bar.
    const { act } = await import("react");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: false, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
    });
    const findBar = container.querySelector("[data-chat-find-bar]");
    expect(findBar).not.toBeNull();

    await type(field(container, "Find in this chat"), "golden-token-99");
    await act(async () => { await new Promise((r) => setTimeout(r, 180)); });

    expect(calls.some((c) => c.method === "threads.find")).toBe(true);
    expect(calls.some((c) => c.method === "threads.messages")).toBe(true);
    expect(container.querySelector("[data-chat-find-count]")?.textContent).toBe("1 of 1");
    expect(container.textContent).toContain("Early clue: golden-token-99");

    // Escape closes the find bar.
    await press(field(container, "Find in this chat"), "Escape");
    expect(container.querySelector("[data-chat-find-bar]")).toBeNull();
  });

  test("only the last owner message can be edited, and previous versions stay readable", async () => {
    const thread = makeThread({ title: "Quick edit" });
    const earlier = msg(thread.id, 1, { content: "First prompt" });
    const reply1 = msg(thread.id, 2, { authorType: "agent", authorId: role.id, authorName: "Helm", content: "First answer" });
    const latest = msg(thread.id, 3, { content: "Second prompt with typo" });

    renderState({
      mode: "live",
      origin: "http://127.0.0.1:4242",
      connectedPodId: mac,
      roles: [role],
      threads: [thread],
      messages: { [thread.id]: [earlier, reply1, latest] },
    } as Partial<HelmState>);
    const calls = fakeTransport({
      "threads.editMessage": ({ messageId, content }: { messageId: MessageId; content: string }) => ({
        message: {
          ...latest,
          id: messageId,
          content,
          editedAt: nowIso(),
          previousVersions: [{ content: latest.content, editedAt: nowIso() }],
        },
        runId: newId("run"),
      }),
    });

    const { container } = await dom.mount(<ChatSurface threadId={thread.id} role={role} send={async () => {}} />);
    // Only the last owner message has the edit button (earlier owner message and agent reply do not).
    expect(container.querySelector(`#${earlier.id} [data-edit-message]`)).toBeNull();
    expect(container.querySelector(`#${reply1.id} [data-edit-message]`)).toBeNull();
    const editBtn = container.querySelector<HTMLElement>(`#${latest.id} [data-edit-message]`)!;
    expect(editBtn).not.toBeNull();

    await click(editBtn);
    const editor = container.querySelector<HTMLTextAreaElement>("[data-edit-message-input]")!;
    await type(editor, "Second prompt fixed");
    await click(container.querySelector<HTMLElement>("[data-save-edit-message]")!);

    expect(calls.find((c) => c.method === "threads.editMessage")?.params).toMatchObject({
      threadId: thread.id,
      messageId: latest.id,
      content: "Second prompt fixed",
      wake: true,
    });
    expect(container.querySelector(`#${latest.id}`)?.textContent).toContain("Second prompt fixed");
    // Previous version toggle reveals the original text.
    const toggle = container.querySelector<HTMLElement>(`#${latest.id} [data-message-versions-toggle]`)!;
    expect(toggle.textContent).toContain("Previous version");
    await click(toggle);
    expect(container.querySelector(`#${latest.id} [data-message-versions]`)?.textContent).toContain("Second prompt with typo");
  });
});

describe("Findings 21, 23, 26, 27: Skills plain language, narrow layout, unified placeholder & connector labels", () => {
  test("Finding 21: Skills hides raw slugs, effort tokens, and tool globs outside Developer Mode", async () => {
    const skill: Skill = {
      id: newId("skill") as SkillId,
      slug: "build-an-app",
      title: "Build an app",
      description: "Make a clear, useful Helm app from one sentence in any chat.",
      body: "# App builder",
      builtin: true,
      defaultEffort: "high",
      scopeTools: ["helm_app_*", "skill_read"],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    useDeveloperMode.getState().setDeveloperMode(false);
    renderState({ mode: "live", origin: "http://127.0.0.1:4242", connectedPodId: mac, roles: [role], skills: [skill] } as Partial<HelmState>);
    fakeTransport({ "skills.list": () => ({ skills: [skill] }) });

    const normal = await dom.mount(<SkillsSettings />);
    expect(normal.container.textContent).toContain("Build an app");
    expect(normal.container.textContent).toContain("Built-in");
    expect(normal.container.textContent).not.toContain("build-an-app");
    expect(normal.container.textContent).not.toContain("effort high");
    expect(normal.container.textContent).not.toContain("helm_app_*");
    await normal.unmount();

    // Developer Mode reveals slugs, effort, and tool globs.
    useDeveloperMode.getState().setDeveloperMode(true);
    const dev = await dom.mount(<SkillsSettings />);
    expect(dev.container.textContent).toContain("build-an-app");
    expect(dev.container.textContent).toContain("effort high");
    expect(dev.container.textContent).toContain("helm_app_*");
    useDeveloperMode.getState().setDeveloperMode(false);
  });

  test("Finding 23: Top-docked task panel auto-collapses below 960px width so narrow 820px chat is never crushed", () => {
    expect(shouldAutoExpandTaskHeader(800, "top", 820)).toBe(false);
    expect(shouldAutoExpandTaskHeader(800, "top", 1280)).toBe(true);
    expect(shouldAutoExpandTaskHeader(600, "right", 1024)).toBe(true);
  });

  test("Finding 27: Integrations Event Connectors omit redundant kind subtitle and capitalize GitHub consistently", async () => {
    const connectors: ConnectorConfig[] = [
      { id: "conn_01A00000000000000000000001" as ConnectorId, kind: "github", name: "GitHub", enabled: true, config: {}, status: "disconnected" },
      { id: "conn_01A00000000000000000000002" as ConnectorId, kind: "github", name: "GitHub", enabled: true, config: {}, status: "connected", statusMessage: "Listening to acme/app" },
      { id: "conn_01A00000000000000000000003" as ConnectorId, kind: "android", name: "Android", enabled: true, config: {}, status: "disconnected" },
      { id: "conn_01A00000000000000000000004" as ConnectorId, kind: "github", name: "Work Repo", enabled: true, config: {}, status: "connected" },
    ];
    useDeveloperMode.getState().setDeveloperMode(false);
    renderState({ mode: "live", origin: "http://127.0.0.1:4242", connectedPodId: mac, roles: [role], connectors } as Partial<HelmState>);
    fakeTransport({});

    const { container } = await dom.mount(<IntegrationsSettings />);
    expect(container.textContent).not.toContain("Github");
    expect(container.textContent).toContain("Listening to acme/app");
    // Custom-named connector shows properly capitalized "GitHub" kind label.
    expect(container.textContent).toContain("Work Repo");
    // Disconnected "Android" does not repeat "Android" twice.
    expect(container.textContent?.match(/Android/g)?.length).toBe(1);
  });

  test("Finding 26: composer uses one consistent 'Message Helm…' placeholder and task pane moves rare actions into overflow menu", async () => {
    const taskId = newId("task") as TaskId;
    const chat = makeThread({ title: "Linked chat", taskId });
    const archived = makeThread({ title: "Old chat", status: "archived" });
    const task: Task = {
      id: taskId, key: "T-42", title: "Ship weekly digest", description: "Prepare weekly digest",
      status: "working", priority: "medium", labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(),
    } as unknown as Task;

    renderState({
      mode: "live", origin: "http://127.0.0.1:4242", connectedPodId: mac,
      roles: [role], threads: [chat, archived], tasks: [task],
      threadId: chat.id,
      threadMessages: { [chat.id]: [], [archived.id]: [] },
      loadedThreads: { [chat.id]: true, [archived.id]: true },
    } as Partial<HelmState>);
    fakeTransport({});

    const activeView = await dom.mount(<AgentsView />);
    expect(activeView.container.querySelector<HTMLTextAreaElement>('textarea[placeholder="Message Helm…"]')).not.toBeNull();
    // Rare task pane actions are tucked into the ··· overflow menu.
    const moreBtn = activeView.container.querySelector<HTMLElement>("[data-task-more-trigger]")!;
    expect(moreBtn).not.toBeNull();
    await click(moreBtn);
    const menu = activeView.container.querySelector("[data-task-more-menu]")!;
    expect(menu.textContent).toContain("Change linked task");
    expect(menu.textContent).toContain("Unlink task");
    expect(menu.textContent).toContain("Open in Work");
    expect(menu.textContent).toContain("Move to");
    await activeView.unmount();

    useHelmStore.setState({ threadId: archived.id });
    const archivedView = await dom.mount(<AgentsView />);
    expect(archivedView.container.textContent).toContain("This chat is archived");
    expect(archivedView.container.querySelector('textarea[placeholder="Message Helm…"]')).toBeNull();
  });

  test("Finding 19: global keyboard focus ring is enforced and every page exposes tab-reachable interactive controls", async () => {
    const css = readFileSync(resolve(import.meta.dir, "../styles.css"), "utf8");
    expect(css).toMatch(/:focus-visible[\s\S]*?outline:\s*2px solid var\(--c-info\)\s*!important/);

    const chat = makeThread({ title: "Daily chat" });
    const task: Task = {
      id: newId("task") as TaskId, key: "T-7", title: "Review release notes", description: "",
      status: "working", priority: "medium", labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(),
    } as unknown as Task;
    renderState({
      mode: "live", origin: "http://127.0.0.1:4242", connectedPodId: mac,
      roles: [role], threads: [chat], tasks: [task],
      threadId: chat.id,
      threadMessages: { [chat.id]: [] },
      loadedThreads: { [chat.id]: true },
      triggers: [],
      skills: [],
      connectors: [],
    } as Partial<HelmState>);
    fakeTransport({
      "triggers.list": () => ({ items: [] }),
      "skills.list": () => ({ skills: [] }),
    });

    const pages: Array<[string, ReactElement, (() => void)?]> = [
      ["Chat", <AgentsView />, () => useHelmStore.setState({ chatHistoryOpen: false })],
      ["All chats", <AgentsView />, () => useHelmStore.setState({ chatHistoryOpen: true })],
      ["Work", <BoardView addFocus={0} />],
      ["Schedules", <SchedulesWorkspace />],
      ["Skills", <SkillsSettings />],
      ["Integrations", <IntegrationsSettings />],
    ];
    for (const [name, element, setup] of pages) {
      setup?.();
      const mounted = await dom.mount(element);
      const tabbables = [...mounted.container.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])")]
        .filter((el) => el.tabIndex >= 0);
      expect({ page: name, tabbableCount: tabbables.length }.tabbableCount).toBeGreaterThan(0);
      for (const el of tabbables.slice(0, 12)) {
        el.focus();
        expect(document.activeElement).toBe(el);
      }
      await mounted.unmount();
    }
  });
});
