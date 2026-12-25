import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type AgentId, type AgentRole, type AgentRun, type Thread, type ThreadId } from "@helm/protocol";
import { dockBadgeCount } from "../lib/attention";
import { HelmRpcError } from "../lib/helm-client";
import { navScopeDisplay } from "../lib/nav-scope";
import {
  applyThreadBulk, bulkSummary, emptyChatSelection, pruneChatSelection, selectAllChats, sidebarRecentChats, toggleChatSelection,
} from "../lib/chat-list";
import { AgentsNav } from "../components/SidebarNav";
import { AgentsView, ChatListToolbar, ChatMassActionBar } from "../views/AgentsView";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };

afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot, so patch that too. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const roleId = newId("agent") as AgentId;
const role = { id: roleId, name: "Helm", slug: "orchestrator", kind: "permanent", modelConfig: { provider: "acp", model: "codex-5" } } as AgentRole;
let minute = 0;
/** Each new chat is a minute newer than the last. */
const chat = (title: string, overrides: Partial<Thread> = {}): Thread => {
  const at = new Date(Date.UTC(2026, 11, 14, 9, minute++)).toISOString();
  return {
    id: newId("thread") as ThreadId, roleId, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
    unreadCount: 0, createdAt: at, updatedAt: at, ...overrides,
  };
};
const ids = (threads: readonly Thread[]) => threads.map((thread) => thread.id);

describe("sidebarRecentChats", () => {
  test("unread chats first (newest first), then the most recent read chats, capped at 5", () => {
    const read = Array.from({ length: 4 }, (_, i) => chat(`Read ${i}`));
    const unread = [chat("Unread A", { unreadCount: 2 }), chat("Unread B", { unreadCount: 1 })];
    const { items, totalUnread, overflowUnread } = sidebarRecentChats([...read, ...unread]);
    expect(items.map((t) => t.title)).toEqual(["Unread B", "Unread A", "Read 3", "Read 2", "Read 1"]);
    expect(totalUnread).toBe(2);
    expect(overflowUnread).toBe(0);
  });

  test("more than 5 unread: only unread rows show, the rest is overflow", () => {
    const unread = Array.from({ length: 8 }, (_, i) => chat(`U${i}`, { unreadCount: 1 }));
    const { items, totalUnread, overflowUnread } = sidebarRecentChats([chat("Read"), ...unread]);
    expect(items.map((t) => t.title)).toEqual(["U7", "U6", "U5", "U4", "U3"]);
    expect(totalUnread).toBe(8);
    expect(overflowUnread).toBe(3);
  });

  test("excludes archived, background handoffs and main threads (main still counts toward the badge)", () => {
    const main = chat("Main", { kind: "role_main", unreadCount: 3 });
    const archived = chat("Archived", { status: "archived", unreadCount: 4 });
    const handoff = chat("Handoff", { unreadCount: 1, handoff: { originRunId: newId("run") as AgentRun["id"], skill: "general", effort: "high" } });
    const task = chat("Task chat", { kind: "task_thread", taskId: newId("task") as Thread["taskId"], unreadCount: 1 });
    const side = chat("Side");
    const result = sidebarRecentChats([main, archived, handoff, task, side]);
    expect(ids(result.items)).toEqual([task.id, side.id]);
    expect(result.totalUnread).toBe(2); // main + task chat, never archived / handoff
    expect(sidebarRecentChats([])).toEqual({ items: [], totalUnread: 0, overflowUnread: 0 });
  });

  test("the badge, number keys and sidebar share one sort per list, and a changed list is sorted again", () => {
    let reads = 0;
    const counted = (thread: Thread) => Object.defineProperty({ ...thread }, "status", { enumerable: true, get: () => { reads++; return thread.status; } });
    const threads = [counted(chat("Read")), counted(chat("Unread", { unreadCount: 1 }))];
    const state = { ...useHelmStore.getInitialState(), section: "agents" as const, navScope: "item" as const, threads };
    for (let write = 0; write < 5; write++) {
      expect(dockBadgeCount(state)).toBe(1);
      expect(navScopeDisplay(state)).toBe("item");
      expect(sidebarRecentChats(threads).items.map((t) => t.title)).toEqual(["Unread", "Read"]);
    }
    expect(reads).toBe(threads.length);
    const read = applyThreadBulk(threads, [threads[1]!.id], "mark_read", threads[1]!.updatedAt);
    expect(dockBadgeCount({ ...state, threads: read })).toBe(0);
    expect(dockBadgeCount(state)).toBe(1);
  });
});

describe("chat selection helpers", () => {
  const order = Array.from({ length: 6 }, () => newId("thread") as ThreadId);

  test("click toggles and moves the anchor; Shift+click selects the contiguous range in either direction", () => {
    let sel = toggleChatSelection(emptyChatSelection, order[1]!, order);
    expect([...sel.ids]).toEqual(order.slice(1, 2));
    sel = toggleChatSelection(sel, order[4]!, order, true);
    expect([...sel.ids].sort()).toEqual(order.slice(1, 5).sort());
    expect(sel.anchor).toBe(order[1]);
    // Toggle off, then a backwards range from the new anchor.
    sel = toggleChatSelection(sel, order[4]!, order);
    expect(sel.ids.has(order[4]!)).toBe(false);
    sel = toggleChatSelection(sel, order[0]!, order, true);
    expect([...sel.ids].sort()).toEqual(order.slice(0, 5).sort());
    // Shift without an anchor behaves like a plain click.
    expect([...toggleChatSelection(emptyChatSelection, order[2]!, order, true).ids]).toEqual(order.slice(2, 3));
  });

  test("select all covers every row in the view; prune drops rows that left it", () => {
    const all = selectAllChats(order);
    expect(all.ids.size).toBe(6);
    const pruned = pruneChatSelection(all, order.slice(2));
    expect([...pruned.ids]).toEqual(order.slice(2));
    expect(pruned.anchor).toBeUndefined();
    expect(pruneChatSelection(pruned, order)).toBe(pruned); // unchanged → same object
  });

  test("applyThreadBulk updates only the changed threads; summaries read naturally", () => {
    const a = chat("A", { unreadCount: 2 });
    const b = chat("B", { unreadCount: 1 });
    const read = applyThreadBulk([a, b], [a.id], "mark_read", "2026-12-14T10:00:00.000Z");
    expect(read[0]).toMatchObject({ unreadCount: 0, lastReadAt: "2026-12-14T10:00:00.000Z" });
    expect(read[1]).toBe(b);
    expect(applyThreadBulk([a], [a.id], "archive", "")[0]).toMatchObject({ status: "archived", unreadCount: 0 });
    expect(applyThreadBulk([{ ...a, status: "archived" }], [a.id], "unarchive", "")[0]?.status).toBe("active");
    expect(bulkSummary("mark_read", 15)).toBe("Marked 15 chats read");
    expect(bulkSummary("archive", 8)).toBe("Archived 8 chats");
    expect(bulkSummary("unarchive", 1)).toBe("Restored 1 chat");
  });
});

describe("bulkUpdateThreads", () => {
  test("uses one threads.bulk call and updates threads right away", async () => {
    const a = chat("A", { unreadCount: 2 });
    const b = chat("B", { unreadCount: 1 });
    const calls: { method: string; params: unknown }[] = [];
    useHelmStore.setState({
      threads: [a, b],
      call: (async (method: string, params: unknown) => {
        calls.push({ method, params });
        return { updated: 2, threadIds: [a.id, b.id] };
      }) as HelmState["call"],
    });
    const result = await useHelmStore.getState().bulkUpdateThreads([a.id, b.id, a.id], "mark_read");
    expect(result).toEqual({ updated: 2, threadIds: [a.id, b.id] });
    expect(calls).toEqual([{ method: "threads.bulk", params: { threadIds: [a.id, b.id], action: "mark_read" } }]);
    expect(useHelmStore.getState().threads.map((t) => t.unreadCount)).toEqual([0, 0]);
  });

  test("archiving the chat on screen moves Chat to the default agent's main thread", async () => {
    const main = chat("Main", { kind: "role_main" });
    const side = chat("Side");
    useHelmStore.setState({
      roles: [role], defaultRoleId: roleId, threads: [main, side], section: "agents", threadId: side.id,
      call: (async () => ({ updated: 1, threadIds: [side.id] })) as unknown as HelmState["call"],
    });
    await useHelmStore.getState().bulkUpdateThreads([side.id], "archive");
    expect(useHelmStore.getState().threadId).toBe(main.id);
    expect(useHelmStore.getState().threads.find((t) => t.id === side.id)?.status).toBe("archived");
  });

  test("older pods without threads.bulk: per-thread markRead / archive, skipping no-ops and main threads", async () => {
    const main = chat("Main", { kind: "role_main", unreadCount: 1 });
    const a = chat("A", { unreadCount: 2 });
    const read = chat("Read");
    const calls: string[] = [];
    useHelmStore.setState({
      threads: [main, a, read],
      call: (async (method: string, params: { threadId?: ThreadId }) => {
        if (method === "threads.bulk") throw new HelmRpcError("not_found", "unknown method threads.bulk");
        calls.push(`${method}:${params.threadId}`);
        return { ok: true };
      }) as unknown as HelmState["call"],
    });
    const marked = await useHelmStore.getState().bulkUpdateThreads([main.id, a.id, read.id], "mark_read");
    expect(marked.threadIds).toEqual([main.id, a.id]);
    expect(calls).toEqual([`threads.markRead:${main.id}`, `threads.markRead:${a.id}`]);
    calls.length = 0;
    const archived = await useHelmStore.getState().bulkUpdateThreads([main.id, a.id], "archive");
    expect(archived).toEqual({ updated: 1, threadIds: [a.id] });
    expect(calls).toEqual([`threads.archive:${a.id}`]);
    expect(useHelmStore.getState().threads.map((t) => [t.status, t.unreadCount])).toEqual([["active", 0], ["archived", 0], ["active", 0]]);
    await expect(useHelmStore.getState().bulkUpdateThreads([a.id], "unarchive")).rejects.toThrow("can’t restore archived chats");
  });

  test("other errors are not swallowed by the fallback", async () => {
    const a = chat("A", { unreadCount: 1 });
    useHelmStore.setState({
      threads: [a],
      call: (async () => { throw new HelmRpcError("internal", "disk full"); }) as unknown as HelmState["call"],
    });
    await expect(useHelmStore.getState().bulkUpdateThreads([a.id], "mark_read")).rejects.toThrow("disk full");
    expect(useHelmStore.getState().threads[0]?.unreadCount).toBe(1);
  });

  test("unarchiveThread restores the chat; openChatList opens Chat on a rail filter", async () => {
    const archived = chat("Old", { status: "archived", firstQuestion: "Where is it?" });
    useHelmStore.setState({
      roles: [role], defaultRoleId: roleId, threads: [archived], section: "board",
      call: (async () => ({ thread: { ...archived, status: "active", firstQuestion: undefined } })) as unknown as HelmState["call"],
    });
    await useHelmStore.getState().unarchiveThread(archived.id);
    expect(useHelmStore.getState().threads[0]).toMatchObject({ status: "active", firstQuestion: "Where is it?" });
    const nonce = useHelmStore.getState().chatListNonce;
    useHelmStore.getState().openChatList("unread");
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", chatListFilter: "unread", chatListNonce: nonce + 1 });
  });
});

describe("sidebar: recent chats nested under Chat", () => {
  test("Arc-style tree rows with unread dot, live spinner, active highlight and quick actions; +N more unread", () => {
    const main = chat("Main", { kind: "role_main", unreadCount: 1 });
    const unread = Array.from({ length: 7 }, (_, i) => chat(`Unread ${i}`, { unreadCount: 1 }));
    const live = unread[6]!;
    const run = { id: newId("run"), threadId: live.id, agentId: roleId, status: "running" } as unknown as AgentRun;
    renderState({ roles: [role], defaultRoleId: roleId, threads: [main, chat("Read"), ...unread], runs: [run], section: "agents", threadId: unread[5]!.id });
    const html = renderToStaticMarkup(<AgentsNav />);
    expect(html).toContain('class="mt-0.5 mb-1 ml-[15px] flex flex-col gap-px border-l border-line pl-2"');
    expect(html.match(/data-sidebar-chat="/g)).toHaveLength(5);
    expect(html).not.toContain(">Read<");
    expect(html).not.toContain(">Main<");
    expect(html.match(/h-\[26px\]/g)?.length).toBe(5);
    expect(html).toMatch(new RegExp(`data-sidebar-chat="${unread[5]!.id}"[^>]*class="[^"]*bg-active`));
    // The open nested chat carries the highlight, not the Chat row (like Browser tabs).
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(new RegExp(`data-sidebar-chat="${unread[5]!.id}"[^>]*><button type="button" aria-current="page"`));
    expect(html).toMatch(new RegExp(`data-sidebar-chat="${live.id}".*?animate-spin`));
    expect(html.match(/aria-label="Unread"/g)).toHaveLength(5);
    expect(html).toContain(`aria-label="Mark Unread 6 read"`);
    expect(html).toContain("+2 more unread");
    // Chat badge counts unread chats, main included.
    expect(html).toContain('aria-label="8 unread chats"');
    // Alignment rules from the nav-scope suite still hold.
    expect(html).not.toMatch(/\bpr-7\b/);
  });

  test("read chats offer Archive instead of Mark read; no nested list without chats", () => {
    const side = chat("Deploy notes");
    renderState({ roles: [role], defaultRoleId: roleId, threads: [side], section: "board" });
    const html = renderToStaticMarkup(<AgentsNav />);
    expect(html).toContain('aria-label="Archive Deploy notes"');
    expect(html).not.toContain("Mark Deploy notes read");
    expect(html).not.toContain("more unread");
    expect(html).not.toContain('aria-current="page"');
    renderState({ threads: [chat("Main", { kind: "role_main" })] });
    expect(renderToStaticMarkup(<AgentsNav />)).not.toContain("data-sidebar-chats");
  });
});

describe("Chats rail: counts, Mark all read, selection and Archived", () => {
  test("Unread / Archived counts, Select and Mark all read; per-row checkbox and Mark read", () => {
    const main = chat("Main", { kind: "role_main" });
    const threads = [main, chat("One", { unreadCount: 2 }), chat("Two", { unreadCount: 1 }), chat("Three"), chat("Gone", { status: "archived" })];
    renderState({ roles: [role], defaultRoleId: roleId, threads, section: "agents" });
    const html = renderToStaticMarkup(<AgentsView />);
    expect(html).toMatch(/aria-label="2 unread chats"[^>]*>Unread<span[^>]*>2<\/span>/);
    expect(html).toMatch(/aria-label="1 archived chat"[^>]*>Archived<span[^>]*>1<\/span>/);
    expect(html).toContain('data-mark-all-read="true"');
    expect(html).toContain('title="Mark 2 unread chats read"');
    expect(html).toContain("Select</button>");
    expect(html.match(/role="checkbox"/g)).toHaveLength(3);
    expect(html.match(/aria-label="Mark read"/g)).toHaveLength(2);
    expect(html).not.toContain("data-chat-mass-actions");
    expect(html).not.toContain("Unarchive chat");
  });

  test("Archived view rows offer Unarchive; an archived chat's header offers Unarchive beside Fork", () => {
    const main = chat("Main", { kind: "role_main" });
    const gone = chat("Gone", { status: "archived" });
    renderState({ roles: [role], defaultRoleId: roleId, threads: [main, gone], section: "agents", threadId: gone.id, chatListFilter: "archived" });
    const html = renderToStaticMarkup(<AgentsView />);
    expect(html).toContain('aria-label="Unarchive chat"');
    expect(html).not.toContain('aria-label="Archive chat"');
    expect(html).not.toContain("data-mark-all-read");
    expect(html).toMatch(/Fork to new chat<\/button><button[^>]*data-unarchive-thread[^>]*>.*?Unarchive<\/button>/);
  });

  test("selection toolbar and pinned mass action bar", () => {
    const toolbar = renderToStaticMarkup(<ChatListToolbar selecting total={40} selectedCount={3} unread={0} busy={false}
      onSelect={() => {}} onDone={() => {}} onSelectAll={() => {}} onMarkAllRead={() => {}} />);
    expect(toolbar).toContain("3 selected");
    expect(toolbar).toContain("Select all (40)");
    expect(toolbar).toContain('aria-checked="mixed"');
    expect(toolbar).toContain("Done");
    const all = renderToStaticMarkup(<ChatListToolbar selecting total={3} selectedCount={3} unread={0} busy={false}
      onSelect={() => {}} onDone={() => {}} onSelectAll={() => {}} onMarkAllRead={() => {}} />);
    expect(all).not.toContain("Select all (");
    expect(all).toContain('aria-label="Clear selection"');

    const bar = renderToStaticMarkup(<ChatMassActionBar filter="active" count={15} canMarkRead canArchive busy={false} onAction={() => {}} />);
    expect(bar).toContain("15 chats");
    expect(bar).toContain("Mark read");
    expect(bar).toContain("Archive");
    expect(bar).not.toContain("Unarchive");
    const busy = renderToStaticMarkup(<ChatMassActionBar filter="unread" count={2} canMarkRead={false} canArchive busy running="archive" onAction={() => {}} />);
    expect(busy.match(/disabled=""/g)).toHaveLength(2);
    expect(busy).toContain("animate-spin");
    const archived = renderToStaticMarkup(<ChatMassActionBar filter="archived" count={1} canMarkRead={false} canArchive={false} busy={false} onAction={() => {}} />);
    expect(archived).toContain("Unarchive");
    expect(archived).not.toContain("Mark read");
  });
});
