import { describe, expect, test } from "bun:test";
import {
  buildLandingSections,
  canonicalProjectThreadId,
  dedupePaletteItems,
  normalizeUrlKey,
  prIdentityKey,
  type DedupeablePaletteItem,
} from "../palette-dedupe";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const minsAgo = (m: number) => NOW - m * 60_000;

function item(
  key: string,
  overrides: Partial<DedupeablePaletteItem> & Pick<DedupeablePaletteItem, "category" | "group" | "title">,
): DedupeablePaletteItem {
  return {
    key,
    run: () => {},
    ...overrides,
  };
}

describe("palette-dedupe: normalizeUrlKey & prIdentityKey", () => {
  test("normalizeUrlKey lowercases host, strips trailing slashes and #hash, keeps path case and query", () => {
    expect(normalizeUrlKey("https://GitHub.COM/Acme/Web/pull/5307/")).toBe("https://github.com/Acme/Web/pull/5307");
    expect(normalizeUrlKey("https://github.com/Acme/Web/pull/5307#issuecomment-123")).toBe("https://github.com/Acme/Web/pull/5307");
    expect(normalizeUrlKey("https://docs.example.com/")).toBe("https://docs.example.com");
    expect(normalizeUrlKey("https://docs.example.com")).toBe("https://docs.example.com");
    expect(normalizeUrlKey("HTTPS://DOCS.EXAMPLE.COM/guide/?tab=api#intro")).toBe("https://docs.example.com/guide?tab=api");
    expect(normalizeUrlKey("https://example.com:443/foo///")).toBe("https://example.com/foo");
    expect(normalizeUrlKey("   ")).toBe("");
    expect(normalizeUrlKey("not-a-url/path/#frag")).toBe("not-a-url/path");
  });

  test("prIdentityKey extracts canonical PR identity from URLs and TaskPRInfo objects", () => {
    expect(prIdentityKey("https://github.com/acme/web/pull/5307")).toBe("pr:acme/web#5307");
    expect(prIdentityKey("https://GitHub.com/Acme/Web/pull/5307/files")).toBe("pr:acme/web#5307");
    expect(prIdentityKey("https://www.github.com/acme/web/pull/5307/checks?check_run_id=9")).toBe("pr:acme/web#5307");
    expect(prIdentityKey("https://github.com/acme/web/pull/5307/commits/abc123#diff-1")).toBe("pr:acme/web#5307");
    expect(prIdentityKey("https://github.com/acme/web/pull/5307#issuecomment-42")).toBe("pr:acme/web#5307");
    expect(prIdentityKey({ repo: "Acme/Web", number: 5307 })).toBe("pr:acme/web#5307");
    expect(prIdentityKey({ url: "https://github.com/acme/web/pull/5307/files" })).toBe("pr:acme/web#5307");
    expect(prIdentityKey("https://github.com/acme/web/issues/5307")).toBeUndefined();
    expect(prIdentityKey("https://github.com/acme/web/pulls")).toBeUndefined();
    expect(prIdentityKey("https://gitlab.com/acme/web/pull/5307")).toBeUndefined();
    expect(prIdentityKey("")).toBeUndefined();
    expect(prIdentityKey(undefined)).toBeUndefined();
  });

  test("canonicalProjectThreadId maps prj_ ids deterministically to thr_ ids", () => {
    expect(canonicalProjectThreadId("prj_01ABC")).toBe("thr_01ABC");
    expect(canonicalProjectThreadId("custom")).toBe("thr_custom");
  });
});

describe("palette-dedupe: entity-first deduplication in All vs explicit category pills", () => {
  function fixture(calls: string[]): DedupeablePaletteItem[] {
    return [
      item("task:tsk_42", {
        category: "tasks",
        group: "Tasks",
        title: "Fix checkout retry",
        subtitle: "Working · Core",
        typeLabel: "Task",
        chips: [{ label: "Task", kind: "type" }, { label: "T-42", kind: "key", mono: true }],
        keywords: ["T-42", "working", "checkout"],
        recencyMs: minsAgo(30),
        boost: 3,
        dedupe: {
          kind: "task",
          canonicalKey: "task:tsk_42",
          taskId: "tsk_42",
          taskKey: "T-42",
          threadId: "thr_task_42",
          prKey: prIdentityKey("https://github.com/acme/web/pull/5307"),
          prNumber: 5307,
          url: "https://github.com/acme/web/pull/5307",
          urlKey: normalizeUrlKey("https://github.com/acme/web/pull/5307"),
          showPrBadge: true,
        },
        run: () => { calls.push("openTask:tsk_42"); },
      }),
      item("thread:thr_task_42", {
        category: "chats",
        group: "Chats",
        title: "T-42: Fix checkout retry",
        subtitle: "Task chat",
        typeLabel: "Chat",
        recencyMs: minsAgo(20),
        unread: true,
        dedupe: {
          kind: "thread",
          canonicalKey: "thread:thr_task_42",
          threadId: "thr_task_42",
          threadKind: "task_thread",
          taskId: "tsk_42",
          unread: true,
        },
        run: () => { calls.push("openTaskThread:tsk_42"); },
      }),
      item("msg:msg_task_1", {
        category: "chats",
        group: "Messages",
        title: "T-42: Fix checkout retry",
        subtitle: "…stripe webhook timed out on retry…",
        remote: true,
        recencyMs: minsAgo(5),
        dedupe: {
          kind: "message",
          canonicalKey: "msg:msg_task_1",
          threadId: "thr_task_42",
          threadKind: "task_thread",
          taskId: "tsk_42",
          messageId: "msg_task_1",
          snippet: "…stripe webhook timed out on retry…",
        },
        run: () => { calls.push("openTaskMsg:msg_task_1"); },
      }),
      item("thread:thr_side_42", {
        category: "chats",
        group: "Chats",
        title: "Stripe retry investigation",
        subtitle: "T-42 · Side chat",
        typeLabel: "Chat",
        recencyMs: minsAgo(10),
        live: true,
        dedupe: {
          kind: "thread",
          canonicalKey: "thread:thr_side_42",
          threadId: "thr_side_42",
          threadKind: "side_chat",
          taskId: "tsk_42",
          live: true,
        },
        run: () => { calls.push("openSideChat:thr_side_42"); },
      }),
      item("msg:msg_side_42", {
        category: "chats",
        group: "Messages",
        title: "Stripe retry investigation",
        subtitle: "…exponential backoff cap 30s…",
        remote: true,
        recencyMs: minsAgo(8),
        dedupe: {
          kind: "message",
          canonicalKey: "msg:msg_side_42",
          threadId: "thr_side_42",
          threadKind: "side_chat",
          taskId: "tsk_42",
          messageId: "msg_side_42",
          snippet: "…exponential backoff cap 30s…",
          jumpToMessage: () => { calls.push("jumpSideMsg:msg_side_42"); },
        },
        run: () => { calls.push("jumpSideMsg:msg_side_42"); },
      }),
      item("tab:77", {
        category: "tabs",
        group: "Open tabs",
        title: "Files · PR #5307 · acme/web",
        subtitle: "github.com",
        typeLabel: "Tab",
        keywords: ["https://github.com/acme/web/pull/5307/files"],
        recencyMs: minsAgo(3),
        dedupe: {
          kind: "tab",
          canonicalKey: "tab:77",
          tabId: 77,
          url: "https://github.com/acme/web/pull/5307/files",
          urlKey: normalizeUrlKey("https://github.com/acme/web/pull/5307/files"),
          prKey: prIdentityKey("https://github.com/acme/web/pull/5307/files"),
        },
        run: () => { calls.push("openTab:77"); },
      }),
      item("bookmark:https://github.com/acme/web/pull/5307", {
        category: "history",
        group: "Bookmarks",
        title: "Checkout PR bookmark",
        subtitle: "github.com/acme/web/pull/5307",
        dedupe: {
          kind: "bookmark",
          canonicalKey: "bookmark:https://github.com/acme/web/pull/5307",
          url: "https://github.com/acme/web/pull/5307",
          urlKey: normalizeUrlKey("https://github.com/acme/web/pull/5307"),
          prKey: prIdentityKey("https://github.com/acme/web/pull/5307"),
        },
        run: () => { calls.push("openBookmark:pr"); },
      }),
      item("history:https://github.com/acme/web/pull/5307/checks", {
        category: "history",
        group: "Browser history",
        title: "Checks · PR #5307",
        subtitle: "github.com/acme/web/pull/5307/checks",
        dedupe: {
          kind: "history",
          canonicalKey: "history:https://github.com/acme/web/pull/5307/checks",
          url: "https://github.com/acme/web/pull/5307/checks",
          urlKey: normalizeUrlKey("https://github.com/acme/web/pull/5307/checks"),
          prKey: prIdentityKey("https://github.com/acme/web/pull/5307/checks"),
        },
        run: () => { calls.push("openHistory:pr"); },
      }),
    ];
  }

  test("in All, Task absorbs task_thread, linked side_chat, remote msg hits, PR tab, PR bookmark, and PR history into ONE row", () => {
    const calls: string[] = [];
    const { items, absorbedInto } = dedupePaletteItems(fixture(calls), {
      category: "all",
      query: "checkout",
      developerMode: true,
      now: NOW,
      secondaryShortcut: "⌥↵",
    });

    expect(items.map((row) => row.key)).toEqual(["task:tsk_42"]);
    const taskRow = items[0]!;
    expect(taskRow.remote).toBe(true);
    expect(taskRow.unread).toBe(true);
    expect(taskRow.live).toBe(true);
    expect(taskRow.recencyMs).toBe(minsAgo(3));
    expect(taskRow.subtitle).toBe("…stripe webhook timed out on retry…");
    expect(taskRow.chips?.map((c) => c.label)).toEqual(["Task", "T-42", "Chat", "PR #5307", "Tab"]);
    expect(taskRow.keywords).toEqual(
      expect.arrayContaining([
        "Stripe retry investigation",
        "…exponential backoff cap 30s…",
        "Files · PR #5307 · acme/web",
        "Checkout PR bookmark",
        "Checks · PR #5307",
      ]),
    );
    expect(taskRow.secondaryAction).toMatchObject({
      label: "Open PR tab",
      shortLabel: "Open tab ↗",
      shortcut: "⌥↵",
    });

    taskRow.run();
    taskRow.secondaryAction!.run();
    expect(calls).toEqual(["openTask:tsk_42", "openTab:77"]);

    expect(absorbedInto.get("thread:thr_task_42")).toBe("task:tsk_42");
    expect(absorbedInto.get("thread:thr_side_42")).toBe("task:tsk_42");
    expect(absorbedInto.get("tab:77")).toBe("task:tsk_42");
  });

  test("omits PR badge on Task row when developerMode is false while still absorbing PR tab", () => {
    const calls: string[] = [];
    const { items } = dedupePaletteItems(fixture(calls), {
      category: "all",
      query: "checkout",
      developerMode: false,
      now: NOW,
    });

    expect(items).toHaveLength(1);
    expect(items[0]!.chips?.map((c) => c.label)).toEqual(["Task", "T-42", "Chat", "Tab"]);
    expect(items[0]!.secondaryAction?.label).toBe("Open tab");
  });

  test("in explicit category pills, native items stay reachable while same-destination duplicates still collapse", () => {
    const calls: string[] = [];

    // `/` Tabs: PR tab stays directly reachable!
    const tabsRes = dedupePaletteItems(fixture(calls), { category: "tabs", query: "5307", developerMode: true, now: NOW });
    expect(tabsRes.items.filter((i) => i.category === "tabs").map((i) => i.key)).toEqual(["tab:77"]);

    // `@` Chats: linked side_chat stays reachable (with its msg: hit absorbed!), while task_thread is absorbed into task.
    const chatsRes = dedupePaletteItems(fixture(calls), { category: "chats", query: "backoff", developerMode: true, now: NOW });
    const chatItems = chatsRes.items.filter((i) => i.category === "chats");
    expect(chatItems.map((i) => i.key)).toEqual(["thread:thr_side_42"]);
    expect(chatItems[0]!.subtitle).toBe("…exponential backoff cap 30s…");
    expect(chatItems[0]!.remote).toBe(true);
    chatItems[0]!.run();
    expect(calls).toEqual(["jumpSideMsg:msg_side_42"]);

    // `History`: bookmark absorbs history with same PR key (single row, no duplicate).
    const historyRes = dedupePaletteItems(fixture(calls), { category: "history", query: "5307", developerMode: true, now: NOW });
    expect(historyRes.items.filter((i) => i.category === "history").map((i) => i.key)).toEqual([
      "bookmark:https://github.com/acme/web/pull/5307",
    ]);
  });

  test("Project absorbs canonical project thread (by projectId OR canonicalProjectThreadId) + remote msg hit", () => {
    const calls: string[] = [];
    const rows: DedupeablePaletteItem[] = [
      item("project-prj_web", {
        category: "chats",
        group: "Projects",
        title: "Website",
        subtitle: "Marketing site",
        typeLabel: "Project",
        chips: [{ label: "Project", kind: "type" }, { label: "2 memories", kind: "memory" }],
        dedupe: { kind: "project", canonicalKey: "project:prj_web", projectId: "prj_web" },
        run: () => { calls.push("openProject:prj_web"); },
      }),
      item("thread:thr_web", {
        category: "chats",
        group: "Chats",
        title: "Website",
        subtitle: "Side chat",
        recencyMs: minsAgo(4),
        unread: true,
        live: true,
        dedupe: {
          kind: "thread",
          canonicalKey: "thread:thr_web",
          threadId: "thr_web",
          threadKind: "side_chat",
          unread: true,
          live: true,
        },
        run: () => { calls.push("openThread:thr_web"); },
      }),
      item("msg:msg_proj", {
        category: "chats",
        group: "Messages",
        title: "Website",
        subtitle: "…hero copy approved…",
        remote: true,
        recencyMs: minsAgo(2),
        dedupe: {
          kind: "message",
          canonicalKey: "msg:msg_proj",
          threadId: "thr_web",
          threadKind: "side_chat",
          messageId: "msg_proj",
          snippet: "…hero copy approved…",
          jumpToMessage: () => { calls.push("jumpProjMsg:msg_proj"); },
        },
        run: () => { calls.push("jumpProjMsg:msg_proj"); },
      }),
      // Project matched via explicit `thread.projectId` even if thread ID differs from thr_<id>.
      item("project-prj_ops", {
        category: "chats",
        group: "Projects",
        title: "Ops",
        typeLabel: "Project",
        chips: [{ label: "Project", kind: "type" }],
        dedupe: { kind: "project", canonicalKey: "project:prj_ops", projectId: "prj_ops" },
        run: () => { calls.push("openProject:prj_ops"); },
      }),
      item("thread:thr_ops_custom", {
        category: "chats",
        group: "Chats",
        title: "Ops context",
        recencyMs: minsAgo(6),
        unread: true,
        dedupe: {
          kind: "thread",
          canonicalKey: "thread:thr_ops_custom",
          threadId: "thr_ops_custom",
          threadKind: "side_chat",
          projectId: "prj_ops",
          unread: true,
        },
        run: () => { calls.push("openThread:thr_ops_custom"); },
      }),
    ];

    const { items } = dedupePaletteItems(rows, { category: "all", query: "hero", now: NOW });
    expect(items.map((r) => r.key)).toEqual(["project-prj_web", "project-prj_ops"]);
    const web = items[0]!;
    expect(web.unread).toBe(true);
    expect(web.live).toBe(true);
    expect(web.remote).toBe(true);
    expect(web.recencyMs).toBe(minsAgo(2));
    expect(web.subtitle).toBe("…hero copy approved…");
    web.run();
    expect(calls).toEqual(["jumpProjMsg:msg_proj"]);

    const ops = items[1]!;
    expect(ops.unread).toBe(true);
    expect(ops.recencyMs).toBe(minsAgo(6));
    ops.run();
    expect(calls).toEqual(["jumpProjMsg:msg_proj", "openProject:prj_ops"]);
  });

  test("Standalone chat absorbs its own remote msg: hit into a single row; multiple hits merge cleanly", () => {
    const calls: string[] = [];
    const rows: DedupeablePaletteItem[] = [
      item("thread:thr_side", {
        category: "chats",
        group: "Chats",
        title: "Slack rollout",
        subtitle: "Side chat",
        recencyMs: minsAgo(20),
        dedupe: { kind: "thread", canonicalKey: "thread:thr_side", threadId: "thr_side", threadKind: "side_chat" },
        run: () => { calls.push("openThread:thr_side"); },
      }),
      item("msg:msg_1", {
        category: "chats",
        group: "Messages",
        title: "Slack rollout",
        subtitle: "…flip flag on Tuesday…",
        remote: true,
        recencyMs: minsAgo(5),
        dedupe: {
          kind: "message",
          canonicalKey: "msg:msg_1",
          threadId: "thr_side",
          threadKind: "side_chat",
          messageId: "msg_1",
          snippet: "…flip flag on Tuesday…",
          jumpToMessage: () => { calls.push("jump:msg_1"); },
        },
        run: () => { calls.push("jump:msg_1"); },
      }),
      item("msg:msg_2", {
        category: "chats",
        group: "Messages",
        title: "Slack rollout",
        subtitle: "…older canary note…",
        remote: true,
        recencyMs: minsAgo(15),
        dedupe: {
          kind: "message",
          canonicalKey: "msg:msg_2",
          threadId: "thr_side",
          threadKind: "side_chat",
          messageId: "msg_2",
          snippet: "…older canary note…",
          jumpToMessage: () => { calls.push("jump:msg_2"); },
        },
        run: () => { calls.push("jump:msg_2"); },
      }),
    ];

    const { items } = dedupePaletteItems(rows, { category: "all", query: "tuesday", now: NOW });
    expect(items.map((r) => r.key)).toEqual(["thread:thr_side"]);
    expect(items[0]!.subtitle).toBe("…flip flag on Tuesday…");
    expect(items[0]!.remote).toBe(true);
    expect(items[0]!.keywords).toContain("…older canary note…");
    items[0]!.run();
    expect(calls).toEqual(["jump:msg_1"]);
  });

  test("Open tab absorbs same-URL/PR bookmarks & history in All; bookmark absorbs history everywhere", () => {
    const rows: DedupeablePaletteItem[] = [
      item("tab:8", {
        category: "tabs",
        group: "Open tabs",
        title: "Docs",
        dedupe: {
          kind: "tab",
          canonicalKey: "tab:8",
          tabId: 8,
          url: "https://docs.example.com/",
          urlKey: normalizeUrlKey("https://docs.example.com/"),
        },
      }),
      item("bookmark:https://docs.example.com", {
        category: "history",
        group: "Bookmarks",
        title: "API Reference Bookmark",
        dedupe: {
          kind: "bookmark",
          canonicalKey: "bookmark:https://docs.example.com",
          url: "https://docs.example.com",
          urlKey: normalizeUrlKey("https://docs.example.com"),
        },
      }),
      item("history:https://DOCS.EXAMPLE.COM/#auth", {
        category: "history",
        group: "Browser history",
        title: "Docs Auth",
        dedupe: {
          kind: "history",
          canonicalKey: "history:https://docs.example.com",
          url: "https://DOCS.EXAMPLE.COM/#auth",
          urlKey: normalizeUrlKey("https://DOCS.EXAMPLE.COM/#auth"),
        },
      }),
      item("bookmark:https://sentry.io/acme/", {
        category: "history",
        group: "Bookmarks",
        title: "Sentry",
        dedupe: {
          kind: "bookmark",
          canonicalKey: "bookmark:https://sentry.io/acme",
          url: "https://sentry.io/acme/",
          urlKey: normalizeUrlKey("https://sentry.io/acme/"),
        },
      }),
      item("history:https://sentry.io/acme#issues", {
        category: "history",
        group: "Browser history",
        title: "Sentry Issues",
        dedupe: {
          kind: "history",
          canonicalKey: "history:https://sentry.io/acme",
          url: "https://sentry.io/acme#issues",
          urlKey: normalizeUrlKey("https://sentry.io/acme#issues"),
        },
      }),
    ];

    const allRes = dedupePaletteItems(rows, { category: "all", query: "docs", now: NOW });
    expect(allRes.items.map((r) => r.key)).toEqual(["tab:8", "bookmark:https://sentry.io/acme/"]);
    expect(allRes.items[0]!.bookmarked).toBe(true);
    expect(allRes.items[0]!.keywords).toEqual(expect.arrayContaining(["API Reference Bookmark", "Docs Auth"]));
    expect(allRes.items[1]!.keywords).toContain("Sentry Issues");

    // In History pill, both bookmarks survive (absorbing their matching history entries).
    const histRes = dedupePaletteItems(rows, { category: "history", query: "docs", now: NOW });
    expect(histRes.items.filter((r) => r.category === "history").map((r) => r.key)).toEqual([
      "bookmark:https://docs.example.com",
      "bookmark:https://sentry.io/acme/",
    ]);
  });

  test("nav: entries are excluded from non-empty search and flow recency onto canonical entities", () => {
    const rows: DedupeablePaletteItem[] = [
      item("task:tsk_old", {
        category: "tasks",
        group: "Tasks",
        title: "Legacy billing cleanup",
        recencyMs: NOW - 30 * 86_400_000,
        dedupe: { kind: "task", canonicalKey: "task:tsk_old", taskId: "tsk_old", taskKey: "T-1" },
      }),
      item("nav:task", {
        category: "history",
        group: "Recently visited",
        title: "Legacy billing cleanup",
        dedupe: { kind: "nav", canonicalKey: "task:tsk_old", navRank: 0, taskId: "tsk_old" },
      }),
    ];

    const { items } = dedupePaletteItems(rows, { category: "all", query: "billing", now: NOW });
    expect(items.map((r) => r.key)).toEqual(["task:tsk_old"]);
    expect(items[0]!.recencyMs).toBeGreaterThan(NOW - 7 * 86_400_000);
  });

  test("buildLandingSections deduplicates Jump back in against open tabs, Recent chats, and Recent tasks by canonical entity key", () => {
    const rows: DedupeablePaletteItem[] = [
      item("nav:slack-tab-1", {
        category: "history",
        group: "Recently visited",
        title: "Slack",
        dedupe: { kind: "nav", canonicalKey: "tab:1", navRank: 0, appId: "app_slack", tabId: 1 },
      }),
      item("nav:task-12", {
        category: "history",
        group: "Recently visited",
        title: "Refund order",
        dedupe: { kind: "nav", canonicalKey: "task:tsk_12", navRank: 1, taskId: "tsk_12" },
      }),
      item("nav:thread-side", {
        category: "history",
        group: "Recently visited",
        title: "Rollout",
        dedupe: { kind: "nav", canonicalKey: "thread:thr_side", navRank: 2, threadId: "thr_side" },
      }),
      // Open tab 1 points to the exact same Slack tab as nav:slack-tab-1 despite a different title ("general - Slack").
      item("tab:1", {
        category: "tabs",
        group: "Open tabs",
        title: "general - Slack",
        boost: 3,
        dedupe: { kind: "tab", canonicalKey: "tab:1", tabId: 1, appId: "app_slack" },
      }),
      item("tab:2", {
        category: "tabs",
        group: "Open tabs",
        title: "rollout - Slack",
        boost: 3,
        dedupe: { kind: "tab", canonicalKey: "tab:2", tabId: 2, appId: "app_slack" },
      }),
      item("thread:thr_side", {
        category: "chats",
        group: "Chats",
        title: "Rollout",
        recencyMs: minsAgo(2),
        dedupe: { kind: "thread", canonicalKey: "thread:thr_side", threadId: "thr_side", threadKind: "side_chat" },
      }),
      item("thread:thr_other", {
        category: "chats",
        group: "Chats",
        title: "Another chat",
        recencyMs: minsAgo(5),
        dedupe: { kind: "thread", canonicalKey: "thread:thr_other", threadId: "thr_other", threadKind: "side_chat" },
      }),
      item("thread:thr_task_12", {
        category: "chats",
        group: "Chats",
        title: "T-12: Refund order",
        recencyMs: minsAgo(1),
        dedupe: { kind: "thread", canonicalKey: "thread:thr_task_12", threadId: "thr_task_12", threadKind: "task_thread", taskId: "tsk_12" },
      }),
      item("task:tsk_12", {
        category: "tasks",
        group: "Tasks",
        title: "Refund order",
        recencyMs: minsAgo(1),
        boost: 3,
        dedupe: { kind: "task", canonicalKey: "task:tsk_12", taskId: "tsk_12", taskKey: "T-12" },
      }),
      item("task:tsk_13", {
        category: "tasks",
        group: "Tasks",
        title: "Invoice export",
        recencyMs: minsAgo(4),
        boost: 2,
        dedupe: { kind: "task", canonicalKey: "task:tsk_13", taskId: "tsk_13", taskKey: "T-13" },
      }),
    ];

    const sections = buildLandingSections(rows, { now: NOW });
    const byTitle = Object.fromEntries(sections.map((s) => [s.title, s.items.map((i) => i.key)]));
    expect(byTitle["Jump back in"]).toEqual(["nav:slack-tab-1", "nav:task-12", "nav:thread-side", "tab:2"]);
    expect(byTitle["Recent chats"]).toEqual(["thread:thr_other"]);
    expect(byTitle["Recent tasks"]).toEqual(["task:tsk_13"]);
  });
});
