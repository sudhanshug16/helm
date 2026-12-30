import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type AgentRun, type T3CodeWatch, type Thread, type ThreadId } from "@helm/protocol";
import { addOpenChatTab, OPEN_CHAT_TABS_KEY, pruneOpenChatTabs, removeOpenChatTab, resolveOpenChatTabs } from "../lib/open-chat-tabs";
import { useDeveloperMode } from "../lib/dev-mode";
import { Markdown } from "../components/ui";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView } from "../views/AgentsView";
import { click, installDom, press, type, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

const roleId = newId("agent") as AgentId;
const role: AgentRole = { ...helmAgentTemplate(), id: roleId, createdAt: nowIso(), updatedAt: nowIso() };

let tick = 0;
const makeThread = (title: string, overrides: Partial<Thread> = {}): Thread => {
  const at = new Date(Date.UTC(2026, 11, 20, 10, tick++)).toISOString();
  return {
    id: newId("thread") as ThreadId,
    roleId,
    title,
    kind: "side_chat",
    status: "active",
    autoArchiveOnTaskLand: false,
    unreadCount: 0,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
};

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
  title: "Ship Option D",
  status: "watching",
  link: "t3-thread://mac-mini/t1",
  createdAt: "2026-12-20T10:01:00.000Z",
  updatedAt: "2026-12-20T10:04:30.000Z",
  ...overrides,
} as unknown as T3CodeWatch);

/* ------------------------------------------------------------------------ */
/* 1. Pure helpers: open-chat-tabs.ts                                        */
/* ------------------------------------------------------------------------ */

describe("open-chat-tabs pure helpers", () => {
  test("addOpenChatTab appends without duplicating and preserves existing order", () => {
    const a = newId("thread") as ThreadId;
    const b = newId("thread") as ThreadId;
    const c = newId("thread") as ThreadId;
    expect(addOpenChatTab([], a)).toEqual([a]);
    expect(addOpenChatTab([a, b], c)).toEqual([a, b, c]);
    expect(addOpenChatTab([a, b, c], b)).toEqual([a, b, c]);
  });

  test("removeOpenChatTab picks nearest neighbor when closing active tab and keeps active when closing inactive", () => {
    const a = newId("thread") as ThreadId;
    const b = newId("thread") as ThreadId;
    const c = newId("thread") as ThreadId;
    // Closing middle active tab -> right neighbor
    expect(removeOpenChatTab([a, b, c], b, b)).toEqual({ open: [a, c], nextActive: c });
    // Closing last active tab -> left neighbor
    expect(removeOpenChatTab([a, b, c], c, c)).toEqual({ open: [a, b], nextActive: b });
    // Closing first active tab -> right neighbor
    expect(removeOpenChatTab([a, b, c], a, a)).toEqual({ open: [b, c], nextActive: b });
    // Closing sole tab -> no nextActive
    expect(removeOpenChatTab([a], a, a)).toEqual({ open: [] });
    // Closing inactive tab -> active stays unchanged
    expect(removeOpenChatTab([a, b, c], a, c)).toEqual({ open: [b, c], nextActive: c });
  });

  test("pruneOpenChatTabs drops deleted, archived, and handoff ids unless currently active", () => {
    const live = makeThread("Live");
    const archived = makeThread("Archived", { status: "archived" });
    const handoff = makeThread("Handoff", { handoff: { originRunId: newId("run"), skill: "general", effort: "low" } });
    const deleted = newId("thread") as ThreadId;

    expect(pruneOpenChatTabs([live.id, archived.id, handoff.id, deleted, live.id], [live, archived, handoff])).toEqual([live.id]);
    // Active archived thread stays visible while open.
    expect(pruneOpenChatTabs([live.id, archived.id, deleted], [live, archived], archived.id)).toEqual([live.id, archived.id]);
  });

  test("resolveOpenChatTabs auto-seeds on first open when empty, and respects empty draft state", () => {
    const threads = Array.from({ length: 6 }, (_, i) => makeThread(`Chat ${i}`));
    const active = threads[1]!;
    const seeded = resolveOpenChatTabs([], threads, active.id, false);
    expect(seeded).toHaveLength(4);
    expect(seeded[0]).toBe(active.id);
    expect(resolveOpenChatTabs([], threads, undefined, true)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------ */
/* 2. Store: openChatTabs, closeChatTab                                       */
/* ------------------------------------------------------------------------ */

describe("open chats in the store", () => {
  afterEach(() => {
    try { localStorage.removeItem(OPEN_CHAT_TABS_KEY); } catch { /* ignore */ }
  });

  test("openThread / openChat seed and append non-handoff threads to openChatTabs; closeChatTab never archives threads", () => {
    const main = makeThread("Main", { kind: "role_main", updatedAt: "2026-12-25T10:03:00.000Z" });
    const a = makeThread("Alpha", { updatedAt: "2026-12-25T10:02:00.000Z" });
    const b = makeThread("Beta", { updatedAt: "2026-12-25T10:01:00.000Z" });
    const handoff = makeThread("Worker", { handoff: { originRunId: newId("run"), skill: "builder", effort: "high" } });

    renderState({ roles: [role], defaultRoleId: roleId, threads: [main, a, b, handoff], openChatTabs: [], chatDraft: false });
    const store = useHelmStore.getState();

    // First openChat auto-seeds active non-handoff threads starting with Main (excluding handoffs).
    store.openChat();
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, a.id, b.id]);

    // Opening a handoff never adds it to openChatTabs; closing `a` switches to neighbor `b`, never archiving.
    store.openThread(handoff.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, a.id, b.id]);

    store.openThread(a.id);
    store.closeChatTab(a.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, b.id]);
    expect(useHelmStore.getState().threadId).toBe(b.id);
    expect(useHelmStore.getState().threads.find((t) => t.id === a.id)?.status).toBe("active");

    // Re-opening `a` appends it to the end of the horizontal strip.
    store.openThread(a.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, b.id, a.id]);
    store.closeChatTab(a.id);

    // Closing remaining tabs eventually lands on blank draft without archiving any thread.
    store.closeChatTab(b.id);
    expect(useHelmStore.getState().threadId).toBe(main.id);
    store.closeChatTab(main.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([]);
    expect(useHelmStore.getState().chatDraft).toBe(true);
    expect(useHelmStore.getState().threads.find((t) => t.id === main.id)?.status).toBe("active");
  });

  test("closing an unread chat reads it", async () => {
    const thread = makeThread("New", { unreadCount: 1 });
    const calls: string[] = [];
    useHelmStore.setState({ threads: [thread], call: (async (method: string) => { calls.push(method); return { ok: true }; }) as never });
    useHelmStore.getState().closeChatTab(thread.id);
    await Bun.sleep(0);
    expect(calls).toEqual(["threads.markRead"]);
    expect(useHelmStore.getState().threads[0]!.unreadCount).toBe(0);
  });
});

/* ------------------------------------------------------------------------ */
/* 3. All chats page & Session drawer                                        */
/* ------------------------------------------------------------------------ */

describe("All chats page & Dedicated Resizable Session Drawer", () => {
  let dom: TestDom;
  const initial: HelmState = { ...useHelmStore.getInitialState() };

  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => {
    await dom.cleanup();
    try {
      localStorage.removeItem(OPEN_CHAT_TABS_KEY);
      localStorage.removeItem("helm.pane.chat-session-rail");
    } catch { /* ignore */ }
    useHelmStore.setState(initial, true);
    useDeveloperMode.getState().resetForTests();
  });
  afterAll(() => dom.restore());

  test("the All chats page opens a chat on click; Escape leaves the selection, then clears the search", async () => {
    const main = makeThread("Main", { kind: "role_main" });
    const a = makeThread("Alpha project");
    const b = makeThread("Beta triage", { unreadCount: 1 });
    useHelmStore.setState({
      mode: "live", section: "agents", roles: [role], defaultRoleId: roleId, threads: [main, a, b], threadId: main.id,
      openChatTabs: [main.id], chatHistoryOpen: true, call: (async () => ({ items: [] })) as unknown as HelmState["call"],
    });

    const { container } = await dom.mount(<AgentsView />);
    const page = container.querySelector("[data-all-chats-page]")!;
    expect(page.querySelector(`[data-chat-row="${b.id}"]`)).toBeTruthy();
    expect(container.querySelector("[data-chat-canvas]")).toBeNull();
    const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search chats and messages"]')!;
    await type(searchInput, "Alpha");
    expect(page.querySelector(`[data-chat-row="${b.id}"]`)).toBeNull();
    await click(container.querySelector<HTMLButtonElement>("[data-chat-toolbar] button")!);
    expect(container.querySelector('[data-chat-toolbar][data-selecting="true"]')).toBeTruthy();
    await escape();
    expect(container.querySelector('[data-chat-toolbar][data-selecting="true"]')).toBeNull();
    expect(searchInput.value).toBe("Alpha");
    await escape();
    expect(searchInput.value).toBe("");
    // In the field itself, Escape clears the search too.
    await type(searchInput, "Alpha");
    await press(searchInput, "Escape");
    expect(searchInput.value).toBe("");

    await click(container.querySelector<HTMLButtonElement>(`[data-chat-row="${b.id}"] button`)!);
    expect(useHelmStore.getState().threadId).toBe(b.id);
    expect(useHelmStore.getState().openChatTabs).toContain(b.id);
  });

  test("a chat link in a message opens that chat", async () => {
    const thread = makeThread("Split off");
    const opened: string[] = [];
    useHelmStore.setState({ threads: [thread], openDeepLink: (url) => { opened.push(url); return true; } });
    const { container } = await dom.mount(<Markdown content={`Continue in [Split off](helm://chat/thread/${thread.id}).`} />);
    await click(container.querySelector("a")!);
    expect(opened).toEqual([`helm://chat/thread/${thread.id}`]);
  });

  test("Dedicated resizable right Session drawer toggles cleanly and resizes via keyboard", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const main = makeThread("Main", { kind: "role_main" });
    const side = makeThread("Deploy release");
    useHelmStore.setState({
      mode: "live",
      section: "agents",
      roles: [role],
      defaultRoleId: roleId,
      threads: [main, side],
      threadId: main.id,
      openChatTabs: [main.id],
      runs: [makeRun(side.id, { summary: "Running migration" })],
      t3Watches: [makeWatch(main.id)],
    });

    const { container } = await dom.mount(<AgentsView />);
    expect(container.querySelector("[data-session-drawer]")).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>("[data-session-toggle]")!;
    expect(toggle.querySelector("[data-session-live-count]")?.textContent).toBe("2");
    await click(toggle);

    const drawer = container.querySelector<HTMLElement>("[data-session-drawer]")!;
    expect(drawer).toBeTruthy();
    expect(drawer.style.width).toBe("280px");
    expect(container.querySelector("[data-live-session-rail]")).toBeTruthy();

    const handle = container.querySelector<HTMLElement>('[aria-label="Resize session drawer"]')!;
    expect(handle).toBeTruthy();
    // edge="start": ArrowLeft grows the right drawer by 16px (280 -> 296)
    await press(handle, "ArrowLeft");
    expect(drawer.style.width).toBe("296px");
    expect(localStorage.getItem("helm.pane.chat-session-rail")).toBe("296");

    // Close button dismisses drawer
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Close session drawer"]')!);
    expect(container.querySelector("[data-session-drawer]")).toBeNull();
  });
});
