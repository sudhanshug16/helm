import { describe, expect, test } from "bun:test";
import { resetNative } from "./helpers/native-mocks";
import { messageFixture, runFixture, secretFixture, threadFixture } from "./helpers/fixtures";
import type { AgentRole, Thread } from "@helm/protocol";
import {
  buildChatListItems,
  buildChatListSlots,
  buildSingleRowModel,
  chatListItemsAreEqual,
  chatListSlotsAreEqual,
  formatRowTime,
  mergeSearchResults,
  searchLocalChats,
  stabilizeChatListItems,
  withSpeakerPrefix,
  type ChatRowModel,
} from "../lib/chat-list-model";
import { emitTabScrollToTop, onTabScrollToTop } from "../lib/tab-scroll";

const NOW = Date.parse("2026-12-07T15:00:00.000Z");
const role: AgentRole = {
  id: "agt_00000000000000000000000001" as AgentRole["id"],
  slug: "helm",
  name: "Helm",
  description: "",
  kind: "permanent",
  defaultDomain: "hybrid",
  systemInstructions: "You are Helm",
  modelConfig: { provider: "anthropic", model: "claude-opus-5-5" },
  allowedTools: [],
  allowedMcpServers: [],
  autoArchiveSideChats: true,
  isDefaultPack: true,
  createdAt: new Date(NOW).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
};

describe("chat-list-model", () => {
  test("groups chats into Needs you, Working, Today, Yesterday, This week, Older", () => {
    resetNative();
    const hour = 3_600_000;
    const day = 86_400_000;
    const tNeeds = threadFixture({ title: "Secret needed", updatedAt: new Date(NOW - 5 * day).toISOString() });
    const tWorking = threadFixture({ title: "Building report", updatedAt: new Date(NOW - 2 * day).toISOString() });
    const tToday = threadFixture({ title: "Today chat", updatedAt: new Date(NOW - 1 * hour).toISOString(), unreadCount: 2 });
    const tYesterday = threadFixture({ title: "Yesterday chat", updatedAt: new Date(NOW - 1 * day).toISOString() });
    const tWeek = threadFixture({ title: "Earlier this week", updatedAt: new Date(NOW - 3 * day).toISOString() });
    const tOlder = threadFixture({ title: "Last month", updatedAt: new Date(NOW - 20 * day).toISOString() });

    const run = runFixture({ threadId: tWorking.id, status: "running" });
    const secret = secretFixture({ threadId: tNeeds.id });

    const items = buildChatListItems({
      threads: [tToday, tYesterday, tWorking, tWeek, tNeeds, tOlder],
      filter: "active",
      activeRuns: { [tWorking.id]: run },
      lastRuns: {},
      pendingSecrets: [secret],
      outbox: [],
      roles: [role],
      pauseFor: () => undefined,
      nowMs: NOW,
    });

    const groups = items.filter((item) => item.kind === "group").map((item) => item.label);
    expect(groups).toEqual(["Needs you", "Working", "Today", "Yesterday", "This week", "Older"]);

    const rows = items.filter((item): item is ChatRowModel => item.kind === "thread");
    expect(rows.map((r) => [r.title, r.group, r.stateKind])).toEqual([
      ["Secret needed", "needs_you", "needs_you"],
      ["Building report", "working", "working"],
      ["Today chat", "today", "unread"],
      ["Yesterday chat", "yesterday", "idle"],
      ["Earlier this week", "this_week", "idle"],
      ["Last month", "older", "idle"],
    ]);
  });

  test("prefixes last words with speaker only when not written by the owner", () => {
    expect(withSpeakerPrefix("Where is parcel 42?", "owner", "Owner", "Helm")).toBe("Where is parcel 42?");
    expect(withSpeakerPrefix("It left Lisbon today.", "agent", "Helm", "Helm")).toBe("Helm: It left Lisbon today.");
    expect(withSpeakerPrefix("It left Lisbon today.", "agent", undefined, "Helm")).toBe("Helm: It left Lisbon today.");
    expect(withSpeakerPrefix("Automated note", "system", "System", "Helm")).toBe("Automated note");
  });

  test("order lock freezes row order and group placement while finger is down or scrolled", () => {
    const t1 = threadFixture({ title: "Chat A", updatedAt: new Date(NOW - 10_000).toISOString() });
    const t2 = threadFixture({ title: "Chat B", updatedAt: new Date(NOW - 20_000).toISOString() });
    const t3 = threadFixture({ title: "Chat C", updatedAt: new Date(NOW - 30_000).toISOString() });

    const base = buildChatListItems({
      threads: [t1, t2, t3],
      filter: "active",
      activeRuns: {},
      lastRuns: {},
      pendingSecrets: [],
      outbox: [],
      roles: [role],
      pauseFor: () => undefined,
      nowMs: NOW,
    });
    const unlocked = stabilizeChatListItems(base, "active", false, null);
    expect(unlocked.items.filter((i) => i.kind === "thread").map((i) => i.thread.id)).toEqual([t1.id, t2.id, t3.id]);

    // Now t3 starts working and gets a newer timestamp, AND t4 arrives brand new, while locked!
    const t3Updated: Thread = { ...t3, updatedAt: new Date(NOW).toISOString(), lastMessage: { text: "Streaming...", authorType: "agent", authorName: "Helm" } };
    const t4 = threadFixture({ title: "Brand new", updatedAt: new Date(NOW + 1000).toISOString() });
    const liveNext = buildChatListItems({
      threads: [t4, t3Updated, t1, t2],
      filter: "active",
      activeRuns: { [t3.id]: runFixture({ threadId: t3.id, status: "running" }) },
      lastRuns: {},
      pendingSecrets: [],
      outbox: [],
      roles: [role],
      pauseFor: () => undefined,
      nowMs: NOW + 1000,
    });

    const locked = stabilizeChatListItems(liveNext, "active", true, unlocked.snapshot);
    const lockedRows = locked.items.filter((i): i is ChatRowModel => i.kind === "thread");
    // Exact same order as before lock: t1, t2, t3! No row moved, and t4 is held in pendingNewCount.
    expect(lockedRows.map((r) => r.thread.id)).toEqual([t1.id, t2.id, t3.id]);
    // Content of t3 updated in place without moving it!
    expect(lockedRows[2]?.stateKind).toBe("working");
    expect(lockedRows[2]?.snippet).toBe("Helm: Streaming...");
    expect(locked.pendingNewCount).toBe(1);

    // Once unlocked, t3 moves to Working and t4 appears!
    const afterUnlock = stabilizeChatListItems(liveNext, "active", false, locked.snapshot);
    expect(afterUnlock.items.filter((i) => i.kind === "thread").map((i) => i.thread.id)).toEqual([t3.id, t4.id, t1.id, t2.id]);
    expect(afterUnlock.pendingNewCount).toBe(0);
  });

  test("older thread paging in at the bottom after an archive never triggers pendingNewCount", () => {
    const t1 = threadFixture({ title: "Top", updatedAt: new Date(NOW - 10_000).toISOString() });
    const t2 = threadFixture({ title: "Mid", updatedAt: new Date(NOW - 20_000).toISOString() });
    const tOld = threadFixture({ title: "Old paged in", updatedAt: new Date(NOW - 5 * 86_400_000).toISOString() });

    const byId = new Map([[t1.id, t1], [t2.id, t2], [tOld.id, tOld]]);
    const initialSlots = buildChatListSlots({
      ids: [t1.id, t2.id],
      getThread: (id) => byId.get(id),
      filter: "active",
      activeRuns: {},
      pendingSecrets: [],
      outbox: [],
      nowMs: NOW,
    });
    const base = stabilizeChatListItems(initialSlots, "active", false, null);

    // Simulate archiving t2 while locked -> tOld slides onto the bottom of the page.
    const nextSlots = buildChatListSlots({
      ids: [t1.id, tOld.id],
      getThread: (id) => byId.get(id),
      filter: "active",
      activeRuns: {},
      pendingSecrets: [],
      outbox: [],
      nowMs: NOW,
    });
    const locked = stabilizeChatListItems(nextSlots, "active", true, base.snapshot);
    expect(locked.pendingNewCount).toBe(0);
    expect(locked.items.filter((i) => i.kind === "thread").map((i) => i.threadId)).toEqual([t1.id]);

    // Slot equality and per-row buildSingleRowModel work consistently.
    expect(chatListSlotsAreEqual(initialSlots[0]!, initialSlots[0]!)).toBe(true);
    const single = buildSingleRowModel({
      thread: t1,
      group: "today",
      pendingSecrets: [],
      roleName: "Helm",
      nowMs: NOW,
    });
    expect(single.title).toBe("Top");
    expect(single.timeLabel).toBe("now");
  });

  test("local search finds titles, lastMessage previews, and cached messages immediately, then merges remote hits", () => {
    const t1 = threadFixture({ title: "Porto trip", updatedAt: new Date(NOW).toISOString() });
    const t2 = threadFixture({
      title: "Warehouse",
      updatedAt: new Date(NOW - 5000).toISOString(),
      lastMessage: { text: "Lisbon courier picked up", authorType: "agent", authorName: "Helm" },
    });
    const t3 = threadFixture({ title: "Invoices", updatedAt: new Date(NOW - 10_000).toISOString() });
    const tRemoteOnly = threadFixture({ title: "Old Lisbon note", updatedAt: new Date(NOW - 50_000).toISOString() });
    const msg = messageFixture({ threadId: t3.id, content: "Receipt from Lisbon hotel" });

    const local = searchLocalChats([t1, t2, t3], "lisbon", (id) => (id === t3.id ? [msg] : []));
    expect(local.map((r) => r.threadId)).toEqual([t2.id, t3.id]);
    expect(local.every((r) => r.source === "local")).toBe(true);

    const merged = mergeSearchResults(
      local,
      [
        { threadId: t2.id, title: t2.title, kind: "side_chat", roleId: role.id, snippet: "Server snippet Lisbon", updatedAt: t2.updatedAt },
        { threadId: tRemoteOnly.id, title: tRemoteOnly.title, kind: "side_chat", roleId: role.id, snippet: "Older Lisbon match", updatedAt: tRemoteOnly.updatedAt },
      ],
      "lisbon",
    );
    expect(merged.map((r) => r.threadId)).toEqual([t2.id, t3.id, tRemoteOnly.id]);
    expect(merged[0]?.snippet).toContain("Server snippet");
    expect(merged[2]?.source).toBe("remote");
  });

  test("formatRowTime, chatListItemsAreEqual, and tab scroll-to-top bus", () => {
    expect(formatRowTime(new Date(NOW - 20_000).toISOString(), NOW)).toBe("now");
    expect(formatRowTime(new Date(NOW - 5 * 60_000).toISOString(), NOW)).toBe("5m");
    expect(formatRowTime(new Date(NOW - 2 * 3_600_000).toISOString(), NOW)).toBe("2h");

    const t = threadFixture({ title: "Same", updatedAt: new Date(NOW).toISOString() });
    const [g1, r1] = buildChatListItems({
      threads: [t], filter: "active", activeRuns: {}, lastRuns: {}, pendingSecrets: [], outbox: [], roles: [role], pauseFor: () => undefined, nowMs: NOW,
    });
    const [g2, r2] = buildChatListItems({
      threads: [t], filter: "active", activeRuns: {}, lastRuns: {}, pendingSecrets: [], outbox: [], roles: [role], pauseFor: () => undefined, nowMs: NOW,
    });
    expect(chatListItemsAreEqual(g1!, g2!)).toBe(true);
    expect(chatListItemsAreEqual(r1!, r2!)).toBe(true);

    let fired = 0;
    const off = onTabScrollToTop("chat", () => { fired++; });
    emitTabScrollToTop("board");
    expect(fired).toBe(0);
    emitTabScrollToTop("chat");
    expect(fired).toBe(1);
    off();
    emitTabScrollToTop("chat");
    expect(fired).toBe(1);
  });
});
