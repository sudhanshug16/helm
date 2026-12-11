import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PodBrowserTab, ThreadMessage, UserActivityInput, UserViewContext } from "@helm/protocol";
import { ActivityTracker, deriveActivityView, type ActivitySnapshot } from "../lib/activity-tracker";
import { formatTalkToAgentMessage, parseTalkToAgentContext } from "../lib/talk-context";
import { MessageRow } from "../components/ThreadMessages";

/* --------------------------------- fixtures -------------------------------- */

const T0 = Date.parse("2026-12-12T10:00:00.000Z");

const tab = (tabId: number, url: string, title: string, appId?: string) =>
  ({ tabId, url, title, ...(appId && { appId }), pinned: false, active: false }) as unknown as PodBrowserTab;

function snapshot(patch: Partial<ActivitySnapshot> = {}): ActivitySnapshot {
  return {
    section: "board",
    browserTabs: [
      tab(3, "https://app.slack.com/client/T1/C1", "#ops | Slack", "app_slack"),
      tab(7, "https://manage.example.com/admin/orders/4821?token=s3cr3t&tab=refunds", "Order #4821", "app_admin"),
      tab(8, "https://manage.example.com/admin/customers", "Customers", "app_admin"),
      tab(9, "https://github.com/acme/helm/pull/12", "PR #12", undefined),
      tab(10, "about:blank", "", undefined),
    ],
    webApps: [{ id: "app_slack", name: "Slack" }, { id: "app_admin", name: "Admin" }],
    activeAppTabs: { app_admin: 7 },
    tasks: [{ id: "task_01" as never, key: "T-12" as never, title: "Fix refund webhook", projectId: "prj_core" as never }],
    projects: [{ id: "prj_core" as never, name: "Core" }],
    activeProjectId: null,
    threads: [
      { id: "thr_01" as never, title: "Deploy plan", kind: "side_chat", roleId: "agt_builder" as never },
      { id: "thr_main" as never, title: "", kind: "role_main", roleId: "agt_builder" as never },
    ],
    roles: [{ id: "agt_builder" as never, name: "Builder", slug: "builder" }],
    settingsTab: "general",
    ...patch,
  };
}

/** Manual timers so debounce / flush windows are deterministic. */
function harness(opts: { enabled?: () => boolean; online?: () => boolean; fail?: boolean } = {}) {
  let now = T0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const sent: { entries: UserActivityInput[]; current?: UserViewContext }[] = [];
  let ids = 0;
  const tracker = new ActivityTracker({
    send: async (batch) => {
      if (opts.fail) throw new Error("offline");
      sent.push(structuredClone(batch));
    },
    isEnabled: opts.enabled,
    isOnline: opts.online,
    now: () => now,
    newId: () => `v${++ids}`,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
    projectName: (id) => (id === "prj_core" ? "Core" : undefined),
  });
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
      await Promise.resolve();
    }
    now = target;
    await new Promise((r) => setTimeout(r, 0));
  };
  const go = async (patch: Partial<ActivitySnapshot>, settleMs = 1000) => {
    tracker.observe(deriveActivityView(snapshot(patch)));
    await advance(settleMs);
  };
  return { tracker, sent, advance, go, now: () => now };
}

/* ------------------------------ derive views ------------------------------- */

describe("deriveActivityView", () => {
  test("maps every Helm section to a kind with readable titles and handles", () => {
    expect(deriveActivityView(snapshot({ section: "app", activeAppId: "app_admin" }))).toEqual({
      kind: "web_app", section: "app", title: "Order #4821", appId: "app_admin", appName: "Admin", tabId: 7,
      url: "https://manage.example.com/admin/orders/4821?tab=refunds",
    });
    expect(deriveActivityView(snapshot({ section: "browser", activeBrowserTabId: 9 })))
      .toEqual({ kind: "browser_tab", section: "browser", title: "PR #12", tabId: 9, url: "https://github.com/acme/helm/pull/12" });
    expect(deriveActivityView(snapshot({ section: "browser", activeBrowserTabId: 10 }))).toBeUndefined();
    expect(deriveActivityView(snapshot({ section: "board", activeProjectId: "prj_core" as never })))
      .toEqual({ kind: "board", section: "board", title: "Board", subtitle: "Core", projectId: "prj_core" });
    expect(deriveActivityView(snapshot({ section: "board", taskId: "task_01" as never }))).toEqual({
      kind: "task", section: "board", title: "Fix refund webhook", subtitle: "T-12", entityId: "task_01", projectId: "prj_core",
    });
    expect(deriveActivityView(snapshot({ section: "agents", threadId: "thr_01" as never })))
      .toEqual({ kind: "thread", section: "agents", title: "Deploy plan", subtitle: "@builder", entityId: "thr_01" });
    expect(deriveActivityView(snapshot({ section: "agents", threadId: "thr_main" as never }))?.title).toBe("Builder main chat");
    expect(deriveActivityView(snapshot({ section: "agents", agentRoleId: "agt_builder" as never })))
      .toEqual({ kind: "agent", section: "agents", title: "Builder", subtitle: "@builder", entityId: "agt_builder" });
    expect(deriveActivityView(snapshot({ section: "inbox" }))).toEqual({ kind: "inbox", section: "inbox", title: "Inbox" });
    expect(deriveActivityView(snapshot({ section: "macros" }))).toEqual({ kind: "macro", section: "macros", title: "Macros" });
    expect(deriveActivityView(snapshot({ section: "macros", viewDetail: { section: "macros", entityId: "refund-lookup", title: "Refund lookup" } })))
      .toEqual({ kind: "macro", section: "macros", title: "Refund lookup", entityId: "refund-lookup" });
    // A stale selection from another section is ignored.
    expect(deriveActivityView(snapshot({ section: "clips", viewDetail: { section: "macros", entityId: "x" } })))
      .toEqual({ kind: "clip", section: "clips", title: "Clips" });
    expect(deriveActivityView(snapshot({ section: "memory", memoryEntity: "acme" })))
      .toEqual({ kind: "memory", section: "memory", title: "Memory", subtitle: "acme", entityId: "acme" });
    expect(deriveActivityView(snapshot({ section: "settings", settingsTab: "dictation" })))
      .toEqual({ kind: "settings", section: "settings", title: "Settings", subtitle: "Dictation" });
  });
});

/* -------------------------------- tracker ---------------------------------- */

describe("ActivityTracker", () => {
  test("records visits across Web Apps, Browser, Board/Task, threads, Macros, Clips and Settings with dwell times", async () => {
    const h = harness();
    await h.go({ section: "app", activeAppId: "app_slack" }, 5_000);
    await h.go({ section: "app", activeAppId: "app_admin" }, 10_000);
    await h.go({ section: "browser", activeBrowserTabId: 9 }, 2_000);
    await h.go({ section: "board", taskId: "task_01" as never }, 3_000);
    await h.go({ section: "agents", threadId: "thr_01" as never }, 4_000);
    await h.go({ section: "macros", viewDetail: { section: "macros", entityId: "refund-lookup", title: "Refund lookup" } }, 1_000);
    await h.go({ section: "clips" }, 1_000);
    await h.go({ section: "settings", settingsTab: "dictation" }, 1_000);

    const recent = h.tracker.getRecentActivity(20);
    expect(recent.map((e) => e.kind)).toEqual(["settings", "clip", "macro", "thread", "task", "browser_tab", "web_app", "web_app"]);
    expect(recent.map((e) => e.dwellMs)).toEqual([undefined, 1_000, 1_000, 4_000, 3_000, 2_000, 10_000, 5_000]);
    expect(recent.at(-1)).toMatchObject({ appName: "Slack", tabId: 3, ts: new Date(T0).toISOString(), source: "desktop" });

    // Batched: one flush per 1.5s window carries the new visits and the dwell updates of closed ones (same ids).
    const all = h.sent.flatMap((b) => b.entries);
    expect(h.sent.length).toBeGreaterThan(1);
    const slack = all.filter((e) => e.id === recent.at(-1)!.id);
    expect(slack.map((e) => e.dwellMs)).toEqual([undefined, 5_000]);
    expect(h.sent.at(-1)!.current).toMatchObject({ section: "settings", helmFocused: true });
  });

  test("debounces SPA redirects / flicker and refreshes titles of the open visit in place", async () => {
    const h = harness();
    const app = (url: string, title: string) =>
      snapshot({ section: "app", activeAppId: "app_admin", browserTabs: [tab(7, url, title, "app_admin")] });
    h.tracker.observe(deriveActivityView(app("https://manage.example.com/login?next=/orders", "Redirecting…")));
    await h.advance(200);
    h.tracker.observe(deriveActivityView(app("https://manage.example.com/sso/callback?code=abc", "")));
    await h.advance(300);
    h.tracker.observe(deriveActivityView(app("https://manage.example.com/admin/orders/4821", "Loading…")));
    await h.advance(1_000);
    let recent = h.tracker.getRecentActivity();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ url: "https://manage.example.com/admin/orders/4821", title: "Loading…" });

    // Same URL, real title arrives: same visit, title updated.
    h.tracker.observe(deriveActivityView(app("https://manage.example.com/admin/orders/4821", "Order #4821")));
    await h.advance(2_000);
    recent = h.tracker.getRecentActivity();
    expect(recent).toHaveLength(1);
    expect(recent[0]!.title).toBe("Order #4821");
    expect(h.sent.flatMap((b) => b.entries).filter((e) => e.id === recent[0]!.id).at(-1)!.title).toBe("Order #4821");

    // A quick A → B → A within the debounce never records B.
    h.tracker.observe(deriveActivityView(snapshot({ section: "inbox" })));
    await h.advance(300);
    h.tracker.observe(deriveActivityView(app("https://manage.example.com/admin/orders/4821", "Order #4821")));
    await h.advance(2_000);
    expect(h.tracker.getRecentActivity().map((e) => e.kind)).toEqual(["web_app"]);
    // Blank tabs are skipped entirely.
    h.tracker.observe(deriveActivityView(snapshot({ section: "browser", activeBrowserTabId: 10 })));
    await h.advance(2_000);
    expect(h.tracker.getRecentActivity()).toHaveLength(1);
  });

  test("current view is available instantly, even while still settling, and carries OS focus", async () => {
    const h = harness();
    await h.go({ section: "board", taskId: "task_01" as never });
    h.tracker.observe(deriveActivityView(snapshot({ section: "app", activeAppId: "app_admin" })));
    await h.advance(100);
    expect(h.tracker.getCurrentViewContext()).toMatchObject({
      helmFocused: true, section: "app", appName: "Admin", tabId: 7, title: "Order #4821", url: "https://manage.example.com/admin/orders/4821?tab=refunds",
    });
    expect(h.tracker.getCurrentViewContext({ helmFocused: false, focusedOsApp: "Google Chrome", focusedOsWindowTitle: "PR #123" }))
      .toMatchObject({ helmFocused: false, focusedOsApp: "Google Chrome", focusedOsWindowTitle: "PR #123", section: "app" });
    await h.go({ section: "board", taskId: "task_01" as never });
    expect(h.tracker.getCurrentViewContext()).toMatchObject({ entityId: "task_01", entityTitle: "Fix refund webhook", projectId: "prj_core", projectName: "Core" });
  });

  test("opt-out stops recording, drops queued batches and hides context; re-enabling resumes", async () => {
    let enabled = true;
    const h = harness({ enabled: () => enabled });
    await h.go({ section: "inbox" }, 500);
    await h.go({ section: "memory" }, 500);
    enabled = false;
    await h.advance(2_000);
    expect(h.sent).toHaveLength(0);
    await h.go({ section: "app", activeAppId: "app_slack" }, 5_000);
    expect(h.tracker.getRecentActivity()).toEqual([]);
    expect(h.tracker.getCurrentViewContext()).toBeUndefined();
    expect(h.sent).toHaveLength(0);

    enabled = true;
    await h.go({ section: "app", activeAppId: "app_slack" }, 3_000);
    // Nothing from before the opt-out comes back.
    expect(h.tracker.getRecentActivity().map((e) => e.kind)).toEqual(["web_app"]);
    expect(h.sent.flatMap((b) => b.entries).map((e) => e.kind)).toEqual(["web_app"]);
  });

  test("skips flushing offline and retries the batch later; clear() forgets everything", async () => {
    let online = false;
    const h = harness({ online: () => online });
    await h.go({ section: "inbox" }, 2_000);
    expect(h.sent).toHaveLength(0);
    online = true;
    await h.go({ section: "memory" }, 3_000);
    expect(h.sent.flatMap((b) => b.entries).map((e) => e.kind)).toEqual(expect.arrayContaining(["inbox", "memory"]));

    const failing = harness({ fail: true });
    await failing.go({ section: "inbox" }, 2_000);
    await failing.tracker.flush();
    expect(failing.sent).toHaveLength(0);

    h.tracker.clear();
    expect(h.tracker.getRecentActivity()).toEqual([]);
    expect(h.tracker.getCurrentViewContext()).toBeUndefined();
  });

  test("keeps a bounded ring buffer and records external OS apps", async () => {
    const h = harness();
    for (let i = 0; i < 60; i++) await h.go({ section: "memory", memoryEntity: `entity-${i}` }, 900);
    expect(h.tracker.getRecentActivity(100)).toHaveLength(50);
    h.tracker.recordExternal({ kind: "os_app", section: "os", title: "PR #123", appName: "Google Chrome" });
    expect(h.tracker.getRecentActivity(1)[0]).toMatchObject({ kind: "os_app", appName: "Google Chrome" });
  });
});

/* ------------------------- Talk to Agent formatting ------------------------- */

const iso = (secAgo: number, nowMs = T0) => new Date(nowMs - secAgo * 1000).toISOString();
const recentFixture: UserActivityInput[] = [
  { id: "a", ts: iso(5), kind: "web_app", section: "app", title: "Order #4821", appId: "app_admin", appName: "Admin", tabId: 7, url: "https://manage.example.com/admin/orders/4821" },
  { id: "b", ts: iso(15), kind: "web_app", section: "app", title: "#ops", appId: "app_slack", appName: "Slack", tabId: 3, url: "https://app.slack.com/client/T1/C1" },
  { id: "c", ts: iso(130), kind: "task", section: "board", title: "Fix refund webhook", subtitle: "T-12", entityId: "task_01" },
  { id: "d", ts: iso(200), kind: "web_app", section: "app", title: "#ops", appId: "app_slack", appName: "Slack", tabId: 3, url: "https://app.slack.com/client/T1/C1" },
  { id: "e", ts: iso(300), kind: "thread", section: "agents", title: "Deploy plan", subtitle: "@builder", entityId: "thr_01" },
  { id: "f", ts: iso(400), kind: "macro", section: "macros", title: "Refund lookup", entityId: "refund-lookup" },
];

describe("formatTalkToAgentMessage", () => {
  test("Helm-focused Web App: request first, active view with tabId + URL, distinct recent views with ages", () => {
    const view: UserViewContext = {
      capturedAt: iso(0), helmFocused: true, section: "app", appId: "app_admin", appName: "Admin", tabId: 7,
      title: "Order #4821", url: "https://manage.example.com/admin/orders/4821",
    };
    const message = formatTalkToAgentMessage("  Refund this order please  ", view, recentFixture, T0);
    expect(message).toBe([
      "Refund this order please",
      "",
      "<helm_view_context>",
      'Viewing in Helm: Admin — "Order #4821" (tabId=7) · https://manage.example.com/admin/orders/4821',
      "Recently:",
      '- 15s ago: Slack — "#ops" (tabId=3)',
      '- 2m ago: Board task "Fix refund webhook" (T-12, taskId=task_01)',
      '- 5m ago: Agent thread "Deploy plan" with @builder (threadId=thr_01)',
      '- 6m ago: Macro "Refund lookup" (macroId=refund-lookup)',
      "(Captured when I started talking. Fuller history: helm_user_activity.)",
      "</helm_view_context>",
    ].join("\n"));
  });

  test("Helm-focused Board task", () => {
    const view: UserViewContext = {
      capturedAt: iso(0), helmFocused: true, section: "board", entityId: "task_01", entityTitle: "Fix refund webhook", title: "Fix refund webhook",
      projectId: "prj_core", projectName: "Core",
    };
    const message = formatTalkToAgentMessage("Can you pick this up?", view, recentFixture.slice(2), T0);
    expect(message).toContain('Viewing in Helm: Board task "Fix refund webhook" (T-12, taskId=task_01)');
    expect(message).not.toContain('2m ago: Board task');
    expect(message).toContain('- 3m ago: Slack — "#ops" (tabId=3)');
  });

  test("external OS app focused: names the app + window, then the last Helm view", () => {
    const view: UserViewContext = {
      capturedAt: iso(0), helmFocused: false, focusedOsApp: "Google Chrome", focusedOsWindowTitle: "PR #123 · acme/helm",
      section: "app", appId: "app_admin", appName: "Admin", tabId: 7, title: "Order #4821", url: "https://manage.example.com/admin/orders/4821",
    };
    const lines = formatTalkToAgentMessage("Review this PR", view, recentFixture, T0).split("\n");
    expect(lines[0]).toBe("Review this PR");
    expect(lines[3]).toBe('Viewing outside Helm: Google Chrome — "PR #123 · acme/helm"');
    expect(lines[4]).toBe('Last Helm view: Admin — "Order #4821" (tabId=7) · https://manage.example.com/admin/orders/4821');
  });

  test("sharing disabled: the transcript is sent untouched", () => {
    expect(formatTalkToAgentMessage("  just this  ", undefined, recentFixture, T0)).toBe("just this");
  });

  test("parse round-trips and the chat renders a compact chip instead of a wall of text", () => {
    const view: UserViewContext = {
      capturedAt: iso(0), helmFocused: true, section: "app", appId: "app_admin", appName: "Admin", tabId: 7,
      title: "Order #4821", url: "https://manage.example.com/admin/orders/4821",
    };
    const content = formatTalkToAgentMessage("Refund this order", view, recentFixture, T0);
    const parsed = parseTalkToAgentContext(content);
    expect(parsed.body).toBe("Refund this order");
    expect(parsed.summary).toBe('Admin — "Order #4821"');
    expect(parsed.context?.[0]).toStartWith("Viewing in Helm:");
    expect(parseTalkToAgentContext("plain message")).toEqual({ body: "plain message" });

    const message = {
      id: "msg_1", threadId: "thr_main", authorType: "owner", authorId: "owner", authorName: "Owner", content,
      attachments: [], toolCalls: [], createdAt: iso(0),
    } as unknown as ThreadMessage;
    const html = renderToStaticMarkup(<MessageRow message={message} focused={false} chat />);
    expect(html).toContain("Refund this order");
    expect(html).toContain("data-view-context");
    expect(html).toContain("Order #4821");
    expect(html).not.toContain("helm_view_context");
    expect(html).not.toContain("Recently:");
  });
});

/* ------------------------------ store wiring ------------------------------- */

describe("activity sharing wiring", () => {
  test("captureTalkContext follows the store, records the frontmost OS app, and respects the opt-out", async () => {
    if (!globalThis.localStorage) {
      const memory = new Map<string, string>();
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) },
      });
    }
    const { useHelmStore } = await import("../store/useHelmStore");
    const sharing = await import("../lib/activity-sharing");
    const original = useHelmStore.getState();
    const stop = sharing.startActivityTracking();
    try {
      sharing.setActivitySharingEnabled(true);
      useHelmStore.setState({ ...snapshot({ section: "board", taskId: "task_01" as never }) } as never);
      const inHelm = sharing.captureTalkContext();
      expect(inHelm?.view).toMatchObject({ helmFocused: true, section: "board", entityId: "task_01", entityTitle: "Fix refund webhook" });

      const outside = sharing.captureTalkContext({ helmFocused: false, focusedOsApp: "Visual Studio Code", focusedOsWindowTitle: "tools.ts — helm" });
      expect(outside?.view).toMatchObject({ helmFocused: false, focusedOsApp: "Visual Studio Code", section: "board" });
      expect(sharing.tracker.getRecentActivity(1)[0]).toMatchObject({ kind: "os_app", appName: "Visual Studio Code", title: "tools.ts — helm" });

      sharing.setActivitySharingEnabled(false);
      expect(sharing.isActivitySharingEnabled()).toBe(false);
      expect(sharing.captureTalkContext()).toBeUndefined();
      expect(sharing.tracker.getRecentActivity()).toEqual([]);
    } finally {
      sharing.setActivitySharingEnabled(true);
      stop();
      sharing.tracker.clear();
      useHelmStore.setState({
        section: original.section, taskId: original.taskId, tasks: original.tasks, threads: original.threads, roles: original.roles,
        projects: original.projects, browserTabs: original.browserTabs, webApps: original.webApps, activeAppTabs: original.activeAppTabs,
        activeProjectId: original.activeProjectId, settingsTab: original.settingsTab,
      });
    }
  });
});
