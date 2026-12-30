import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type AgentId, type AgentRole, type AgentRun, type Thread, type ThreadId } from "@helm/protocol";
import { HelmRpcError } from "../lib/helm-client";
import {
  activeChatIdsByRecency, applyThreadBulk, bulkSummary, emptyChatSelection, pruneChatSelection, selectAllChats, toggleChatSelection,
} from "../lib/chat-list";
import { AgentsView, ChatListToolbar, ChatMassActionBar } from "../views/AgentsView";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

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

describe("activeChatIdsByRecency", () => {
  test("newest first, without archived chats and background handoffs", () => {
    const main = chat("Main", { kind: "role_main" });
    const archived = chat("Archived", { status: "archived" });
    const handoff = chat("Handoff", { handoff: { originRunId: newId("run") as AgentRun["id"], skill: "general", effort: "high" } });
    const internal = chat("Internal", { kind: "system_internal" });
    const task = chat("Task chat", { kind: "task_thread", taskId: newId("task") as Thread["taskId"] });
    const side = chat("Side");
    expect(activeChatIdsByRecency([main, archived, handoff, internal, task, side])).toEqual([side.id, task.id, main.id]);
    expect(activeChatIdsByRecency([])).toEqual([]);
  });

  test("one sort per list, and a changed list is sorted again", () => {
    let reads = 0;
    const counted = (thread: Thread) => Object.defineProperty({ ...thread }, "status", { enumerable: true, get: () => { reads++; return thread.status; } });
    const threads = [counted(chat("Old")), counted(chat("New"))];
    for (let write = 0; write < 5; write++) expect(activeChatIdsByRecency(threads)).toEqual([threads[1]!.id, threads[0]!.id]);
    expect(reads).toBe(threads.length);
    expect(activeChatIdsByRecency(applyThreadBulk(threads, [threads[1]!.id], "archive", ""))).toEqual([threads[0]!.id]);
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

  test("unarchiveThread restores the chat", async () => {
    const archived = chat("Old", { status: "archived", firstQuestion: "Where is it?" });
    useHelmStore.setState({
      roles: [role], defaultRoleId: roleId, threads: [archived], section: "board",
      call: (async () => ({ thread: { ...archived, status: "active", firstQuestion: undefined } })) as unknown as HelmState["call"],
    });
    await useHelmStore.getState().unarchiveThread(archived.id);
    expect(useHelmStore.getState().threads[0]).toMatchObject({ status: "active", firstQuestion: "Where is it?" });
  });
});

describe("All chats page: counts, Mark all read, selection and Archived", () => {
  test("Unread / Archived counts, Select and Mark all read; per-row checkbox and Mark read", () => {
    const main = chat("Main", { kind: "role_main" });
    const threads = [main, chat("One", { unreadCount: 2 }), chat("Two", { unreadCount: 1 }), chat("Three"), chat("Gone", { status: "archived" })];
    renderState({ roles: [role], defaultRoleId: roleId, threads, section: "agents", chatHistoryOpen: true });
    const html = renderToStaticMarkup(<AgentsView />);
    expect(html).toContain("data-all-chats-page");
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

  test("Archived view rows offer Unarchive; an archived chat's footer offers Unarchive beside Fork", () => {
    const main = chat("Main", { kind: "role_main" });
    const gone = chat("Gone", { status: "archived" });
    renderState({ roles: [role], defaultRoleId: roleId, threads: [main, gone], section: "agents", threadId: gone.id, chatListFilter: "archived", chatHistoryOpen: true });
    const html = renderToStaticMarkup(<AgentsView />);
    expect(html).toContain('aria-label="Unarchive chat"');
    expect(html).not.toContain('aria-label="Archive chat"');
    expect(html).not.toContain("data-mark-all-read");
    renderState({ chatHistoryOpen: false });
    expect(renderToStaticMarkup(<AgentsView />)).toMatch(/Fork to new chat<\/button><button[^>]*data-unarchive-thread[^>]*>.*?Unarchive<\/button>/);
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
