import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type AgentRun, type MessageId, type Project, type ProjectId,
  type T3CodeWatch, type Thread, type ThreadId, type ThreadMessage,
} from "@helm/protocol";
import { addQuoteDraft, clearAllQuoteDrafts } from "../lib/composer-quotes";
import { useDeveloperMode } from "../lib/dev-mode";
import { ChatPane } from "../components/ChatPane";
import { countLiveSessionItems, LiveSessionRail, sessionNowSummary } from "../components/LiveSessionRail";
import { ReadOnlyComposerBar } from "../components/ReadOnlyComposerBar";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { ACTIVITY_FILTER_KEY, AgentsView, readActivityFilter, saveActivityFilter } from "../views/AgentsView";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
afterEach(() => useDeveloperMode.getState().resetForTests());

const roleId = newId("agent") as AgentId;
const role: AgentRole = { ...helmAgentTemplate(), id: roleId, createdAt: nowIso(), updatedAt: nowIso() };
const makeThread = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId,
  roleId,
  title,
  kind: "side_chat",
  status: "active",
  autoArchiveOnTaskLand: false,
  unreadCount: 0,
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:05:00.000Z",
  ...overrides,
});
const makeRun = (threadId: ThreadId, overrides: Partial<AgentRun> = {}): AgentRun => ({
  id: newId("run"),
  threadId,
  agentId: roleId,
  status: "running",
  startedAt: "2026-12-20T10:04:00.000Z",
  ...overrides,
} as unknown as AgentRun);
const makeWatch = (helmThreadId: ThreadId, overrides: Partial<T3CodeWatch> = {}): T3CodeWatch => ({
  id: `t3w_${Math.random().toString(36).slice(2, 12)}` as unknown as T3CodeWatch["id"],
  helmThreadId,
  serverName: "mac-mini",
  t3ThreadId: `t3_${Math.random().toString(36).slice(2, 10)}`,
  title: "Fix auth redirect",
  status: "watching",
  link: "t3-thread://mac-mini/thread-1",
  createdAt: "2026-12-20T10:01:00.000Z",
  updatedAt: "2026-12-20T10:04:30.000Z",
  ...overrides,
} as unknown as T3CodeWatch);

describe("ReadOnlyComposerBar", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => { await dom.cleanup(); });
  afterAll(() => dom.restore());

  test("archived mode renders read-only message, Unarchive button, and primary Fork CTA", async () => {
    let forked = 0;
    let unarchived = 0;
    const html = renderToStaticMarkup(
      <ReadOnlyComposerBar kind="archived" onFork={() => { forked++; }} onUnarchive={() => { unarchived++; }} />,
    );
    expect(html).toContain('data-readonly-composer-bar="archived"');
    expect(html).toContain("This thread is archived — read only");
    expect(html).toContain("data-unarchive-thread");
    expect(html).toContain("Unarchive");
    expect(html).toContain("Fork to new chat");
    expect(html).toContain("bg-primary");
    expect(html).toContain("text-primary-ink");

    const { container } = await dom.mount(
      <ReadOnlyComposerBar kind="archived" onFork={() => { forked++; }} onUnarchive={() => { unarchived++; }} />,
    );
    const unarchiveBtn = container.querySelector<HTMLButtonElement>("[data-unarchive-thread]")!;
    const forkBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Fork to new chat"))!;
    await click(unarchiveBtn);
    await click(forkBtn);
    expect(unarchived).toBe(1);
    expect(forked).toBe(1);
  });

  test("handoff mode renders live running and finished states with Open parent action", async () => {
    const runningHtml = renderToStaticMarkup(
      <ReadOnlyComposerBar
        kind="handoff"
        running
        summary="Running tests in packages/daemon"
        startedAt={new Date(Date.now() - 45_000).toISOString()}
        model="codex-5 · high"
        project="Helm"
        onOpenParent={() => {}}
      />,
    );
    expect(runningHtml).toContain('data-readonly-composer-bar="handoff"');
    expect(runningHtml).toContain("Runs on its own");
    expect(runningHtml).toContain("Running tests in packages/daemon");
    expect(runningHtml).toContain("Helm · codex-5 · high");
    expect(runningHtml).toContain("animate-pulse-dot");
    expect(runningHtml).toContain("Open parent");

    let openedParent = 0;
    const { container } = await dom.mount(
      <ReadOnlyComposerBar
        kind="handoff"
        running={false}
        model="claude-sonnet"
        project="Core"
        onOpenParent={() => { openedParent++; }}
      />,
    );
    expect(container.textContent).toContain("Background handoff finished");
    expect(container.textContent).toContain("Core · claude-sonnet");
    await click(container.querySelector<HTMLButtonElement>("[data-open-parent]")!);
    expect(openedParent).toBe(1);
  });
});

describe("LiveSessionRail & countLiveSessionItems", () => {
  test("countLiveSessionItems counts active handoffs, active/waiting T3 watches, and other live runs", () => {
    const parent = makeThread("Main", { kind: "role_main" });
    const other = makeThread("Side");
    const liveHandoff = makeThread("Audit PR", {
      parentThreadId: parent.id,
      handoff: { originRunId: newId("run"), skill: "builder", effort: "high" },
    });
    const settledHandoff = makeThread("Old handoff", {
      parentThreadId: parent.id,
      handoff: { originRunId: newId("run"), skill: "general", effort: "low" },
    });
    const t3Running = makeWatch(parent.id, { t3ThreadId: "t3_same", status: "watching", updatedAt: "2026-12-20T10:05:00.000Z" });
    const t3DupSettled = makeWatch(parent.id, { t3ThreadId: "t3_same", status: "completed", updatedAt: "2026-12-20T10:04:00.000Z" });
    const t3Waiting = makeWatch(other.id, { status: "completed", t3Status: "waiting_for_input" });
    const t3Done = makeWatch(other.id, { status: "completed", t3Status: "completed" });

    expect(countLiveSessionItems({ threads: [parent], runs: [], t3Watches: [] })).toBe(0);
    const snapshot = {
      threads: [parent, other, liveHandoff, settledHandoff],
      runs: [
        makeRun(liveHandoff.id, { status: "running" }),
        makeRun(settledHandoff.id, { status: "completed" }),
        makeRun(other.id, { status: "running" }),
        makeRun(parent.id, { status: "completed" }),
      ],
      t3Watches: [t3Running, t3DupSettled, t3Waiting, t3Done],
    };
    // Developer Mode off: T3 watches are excluded from the live count.
    expect(countLiveSessionItems(snapshot)).toBe(2);
    useDeveloperMode.getState().setDeveloperMode(true);
    expect(countLiveSessionItems(snapshot)).toBe(4); // 1 live handoff + 1 other live run + 2 active/waiting T3 threads
  });

  test("sessionNowSummary prefers run summary, then streaming tail, then status label", () => {
    const tid = newId("thread") as ThreadId;
    expect(sessionNowSummary(tid, makeRun(tid, { summary: "⚙ git diff" }))).toBe("⚙ git diff");
    expect(sessionNowSummary(tid, makeRun(tid, { summary: "" }), {
      m1: { threadId: tid, runId: newId("run"), text: "First line\nChecking build output", segments: [], toolCalls: {} },
    })).toBe("Checking build output");
    expect(sessionNowSummary(tid, makeRun(tid, { status: "running", summary: "" }))).toBe("Thinking…");
    expect(sessionNowSummary(tid, makeRun(tid, { status: "waiting_input", summary: "" }))).toBe("Waiting for input");
  });

  test("renders calm empty state when nothing is active", () => {
    renderState({ threads: [], runs: [], t3Watches: [], projects: [], streaming: {} });
    const html = renderToStaticMarkup(<LiveSessionRail />);
    expect(html).toContain("data-live-session-rail");
    expect(html).toContain("data-session-empty");
    expect(html).toContain("No active subagents or background runs");
    expect(html).not.toContain("T3 Code");
  });

  test("renders Subagents / Handoffs, T3 Code Threads (Developer Mode only), and Active Helm Runs sections", () => {
    const projectId = newId("project") as ProjectId;
    const project = { id: projectId, name: "Billing" } as unknown as Project;
    const parent = makeThread("Main", { kind: "role_main" });
    const side = makeThread("Deploy release");
    const childHandoff = makeThread("Check invoices", {
      parentThreadId: parent.id,
      handoff: { originRunId: newId("run"), projectId, skill: "general", effort: "medium" },
    });
    const otherActiveHandoff = makeThread("Index logs", {
      parentThreadId: side.id,
      handoff: { originRunId: newId("run"), skill: "builder", effort: "high" },
    });
    const watch = makeWatch(parent.id, { title: "Refactor billing" });

    renderState({
      projects: [project],
      threads: [parent, side, childHandoff, otherActiveHandoff],
      runs: [
        makeRun(childHandoff.id, { status: "completed", summary: "Done", finishedAt: "2026-12-20T10:06:00.000Z" }),
        makeRun(otherActiveHandoff.id, { status: "running", summary: "Scanning logs…" }),
        makeRun(side.id, { status: "running", summary: "Preparing release notes" }),
      ],
      t3Watches: [watch],
    });
    const offHtml = renderToStaticMarkup(<LiveSessionRail threadId={parent.id} />);
    expect(offHtml).toContain("Subagents / Handoffs");
    expect(offHtml).not.toContain("T3 Code Threads");
    expect(offHtml).not.toContain("Refactor billing");
    expect(offHtml).toContain("Active Helm Runs");

    useDeveloperMode.getState().setDeveloperMode(true);
    const html = renderToStaticMarkup(<LiveSessionRail threadId={parent.id} />);
    expect(html).toContain("Subagents / Handoffs");
    expect(html).toContain("Billing · Check invoices");
    expect(html).toContain("Index logs");
    // Current thread's handoff appears before another thread's handoff.
    expect(html.indexOf("Billing · Check invoices")).toBeLessThan(html.indexOf("Index logs"));
    expect(html).toContain("T3 Code Threads");
    expect(html).toContain("Refactor billing");
    expect(html).toContain("Open in T3");
    expect(html).toContain("Active Helm Runs");
    expect(html).toContain("Deploy release");
    expect(html).toContain("Preparing release notes");
  });
});

describe("ChatPane shell polish", () => {
  test("centeredWelcome centers emptyState and the real Composer together with welcomeHalo while keeping footer attrs", () => {
    renderState({ roles: [role], defaultRoleId: roleId, browserTabs: [] });
    const html = renderToStaticMarkup(
      <ChatPane
        role={role}
        centeredWelcome
        composerKey="draft"
        composerDataAttrs={{ "data-draft-chat": "" }}
        emptyState={<p>WELCOME-HERO</p>}
        send={async () => {}}
      />,
    );
    expect(html).toContain("data-centered-welcome");
    expect(html).toContain("WELCOME-HERO");
    expect(html).toContain("data-chat-pane-footer");
    expect(html).toContain("data-draft-chat");
    expect(html).toContain("data-composer");
    expect(html).toContain("composer-welcome-halo");
  });

  test("docks ActiveRunBar inside Composer bannerStack (with no ContextRingGauge) and jumps to cited messages", async () => {
    const dom = await installDom();
    const tid = newId("thread") as ThreadId;
    const msgId = newId("message") as MessageId;
    const msg: ThreadMessage = {
      id: msgId,
      threadId: tid,
      authorType: "agent",
      authorId: roleId,
      authorName: role.name,
      content: "Important architecture detail to cite.",
      attachments: [],
      toolCalls: [],
      createdAt: "2026-12-20T10:02:00.000Z",
    };
    try {
      renderState({
        roles: [role],
        defaultRoleId: roleId,
        threads: [makeThread("Active thread", { id: tid })],
        runs: [
          makeRun(tid, { status: "completed", startedAt: "2026-12-20T10:01:00.000Z", inputTokens: 12000, cachedTokens: 3000, outputTokens: 1500 }),
          makeRun(tid, { status: "running", startedAt: "2026-12-20T10:05:00.000Z", summary: "Analyzing diff" }),
        ],
        messages: { [tid]: [msg] },
        secretRequests: [],
        t3Watches: [],
      });
      addQuoteDraft(`composer:thread:${tid}`, { text: "Important architecture detail", author: "Helm", messageId: msgId });
      const { container } = await dom.mount(<ChatPane threadId={tid} role={role} running send={async () => {}} />);
      // ActiveRunBar is docked inside the Composer form rather than floating separately.
      const composerForm = container.querySelector("[data-composer]")!;
      expect(composerForm.querySelector('[data-run-bar="running"]')).toBeTruthy();
      expect(composerForm.textContent).toContain("Analyzing diff");
      // Context window ring gauge was removed from Composer.
      expect(composerForm.querySelector("[data-context-ring]")).toBeNull();

      // Clicking a quote chip jumps directly to the source message and highlights it.
      const targetNode = document.getElementById(msgId)!;
      let scrolled = 0;
      targetNode.scrollIntoView = () => { scrolled++; };
      const chipJumpBtn = composerForm.querySelector<HTMLButtonElement>("[data-composer-quote] [data-citation-chip-jump]")!;
      expect(chipJumpBtn).toBeTruthy();
      await click(chipJumpBtn);
      expect(scrolled).toBe(1);
      expect(targetNode.dataset.citationHighlighted).toBe("true");
      expect(targetNode.classList.contains("jump-highlight")).toBe(true);
    } finally {
      await dom.cleanup();
      clearAllQuoteDrafts();
      dom.restore();
    }
  });

  test("readOnlyBar replaces Composer while preserving ActiveRunBar when a run is live", () => {
    const tid = newId("thread") as ThreadId;
    renderState({
      roles: [role],
      defaultRoleId: roleId,
      threads: [makeThread("Handoff", { id: tid })],
      runs: [makeRun(tid, { status: "running", summary: "Still working" })],
      messages: { [tid]: [] },
      secretRequests: [],
      t3Watches: [],
    });
    const html = renderToStaticMarkup(
      <ChatPane
        threadId={tid}
        role={role}
        running
        readOnlyBar={<ReadOnlyComposerBar kind="handoff" running onOpenParent={() => {}} />}
        send={async () => {}}
      />,
    );
    expect(html).toContain('data-readonly-composer-bar="handoff"');
    expect(html).toContain('data-run-bar="running"');
    expect(html).not.toContain("data-composer");
  });
});

describe("AgentsView: Activity filter, Session rail tab, centered welcome, and archived read-only bar", () => {
  let dom: TestDom;
  const initialState: HelmState = { ...useHelmStore.getInitialState() };
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => {
    await dom.cleanup();
    try { localStorage.removeItem(ACTIVITY_FILTER_KEY); } catch { /* ignore */ }
    useHelmStore.setState(initialState, true);
  });
  afterAll(() => dom.restore());

  test("Activity filter defaults to all, toggles to clean, and persists in localStorage", async () => {
    expect(readActivityFilter()).toBe("all");
    saveActivityFilter("clean");
    expect(localStorage.getItem(ACTIVITY_FILTER_KEY)).toBe("clean");
    expect(readActivityFilter()).toBe("clean");
    localStorage.removeItem(ACTIVITY_FILTER_KEY);

    const main = makeThread("Main", { kind: "role_main" });
    renderState({ roles: [role], defaultRoleId: roleId, threads: [main], threadId: main.id, runs: [], t3Watches: [] });
    const { container } = await dom.mount(<AgentsView />);
    const btn = container.querySelector<HTMLButtonElement>("[data-activity-filter]")!;
    expect(btn.getAttribute("data-activity-filter")).toBe("all");
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    await click(btn);
    expect(btn.getAttribute("data-activity-filter")).toBe("clean");
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem(ACTIVITY_FILTER_KEY)).toBe("clean");
  });

  test("Dedicated right Session drawer starts closed, shows live dot + count in ChatTabBar, and opens on toggle", async () => {
    const main = makeThread("Main", { kind: "role_main" });
    const side = makeThread("Active side chat");
    renderState({
      roles: [role],
      defaultRoleId: roleId,
      threads: [main, side],
      threadId: main.id,
      runs: [makeRun(side.id, { status: "running", summary: "Indexing workspace" })],
      t3Watches: [],
    });
    const { container } = await dom.mount(<AgentsView />);
    const sessionToggle = container.querySelector<HTMLButtonElement>("[data-session-toggle]")!;
    expect(sessionToggle).toBeTruthy();
    expect(sessionToggle.getAttribute("aria-expanded")).toBe("false");
    expect(sessionToggle.querySelector("[data-session-live-dot]")).toBeTruthy();
    expect(container.querySelector("[data-live-session-rail]")).toBeNull();
    expect(container.querySelector("[data-session-drawer]")).toBeNull();

    await click(sessionToggle);
    expect(sessionToggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("[data-session-drawer]")).toBeTruthy();
    expect(container.querySelector('[data-resize-handle="vertical"]')).toBeTruthy();
    expect(container.querySelector("[data-live-session-rail]")).toBeTruthy();
    expect(container.textContent).toContain("Active Helm Runs");
    expect(container.textContent).toContain("Indexing workspace");
  });

  test("only bare browser tabs omit the draft header and the desktop pin action", () => {
    const side = makeThread("Weekly notes");
    const renderChat = (chatDraft: boolean) => {
      renderState({ roles: [role], defaultRoleId: roleId, threads: [side], chatDraft, threadId: chatDraft ? undefined : side.id });
      return renderToStaticMarkup(<AgentsView />);
    };
    const initial = window.location.href;
    try {
      window.history.replaceState(null, "", "/app/?popout=section:agents&bare=1");
      const draft = renderChat(true);
      expect(draft).toContain("data-draft-chat");
      expect(draft).not.toContain("data-activity-filter");
      expect(renderChat(false)).not.toContain("data-chat-pin-top-bar");
      window.history.replaceState(null, "", "/");
      expect(renderChat(true)).toContain("data-activity-filter");
      expect(renderChat(false)).toContain("data-chat-pin-top-bar");
    } finally {
      window.history.replaceState(null, "", initial);
    }
  });

  test("blank + New chat draft renders centered welcome dock; archived chat renders ReadOnlyComposerBar", () => {
    const main = makeThread("Main", { kind: "role_main" });
    const archived = makeThread("Old chat", { status: "archived" });

    renderState({ roles: [role], defaultRoleId: roleId, threads: [main, archived], chatDraft: true });
    const draftHtml = renderToStaticMarkup(<AgentsView />);
    expect(draftHtml).toContain("data-centered-welcome");
    expect(draftHtml).toContain("data-draft-chat");

    renderState({ roles: [role], defaultRoleId: roleId, threads: [main, archived], chatDraft: false, threadId: archived.id });
    const archivedHtml = renderToStaticMarkup(<AgentsView />);
    expect(archivedHtml).toContain('data-readonly-composer-bar="archived"');
    expect(archivedHtml).toContain("This thread is archived — read only");
    expect(archivedHtml).not.toContain("data-composer=");
    // Header keeps Archived pill without duplicating Fork/Unarchive buttons.
    const header = archivedHtml.match(/<header[^]*?<\/header>/)?.[0] ?? "";
    expect(header).toContain("Archived");
    expect(header).not.toContain("data-unarchive-thread");
    expect(header).not.toContain("Fork to new chat");
  });
});

describe("styles.css chat polish keyframes", () => {
  test("defines welcome halo and jump highlight with reduced-motion handling", () => {
    const css = readFileSync(join(import.meta.dir, "..", "styles.css"), "utf8");
    expect(css).toContain("@keyframes helm-welcome-halo");
    expect(css).toContain(".composer-welcome-halo");
    expect(css).toContain("@keyframes jump-highlight");
    expect(css).toContain(".jump-highlight");
    expect(css).toContain("prefers-reduced-motion: reduce");
  });
});
