import { describe, expect, test } from "bun:test";
import type { UserActivityInput } from "@helm/protocol";
import { UserActivityRepository } from "../repositories/activity";
import { HelmCore } from "../core";
import { testClock } from "./helpers";

const T0 = "2026-12-07T12:00:00.000Z";
const at = (sec: number) => new Date(Date.parse(T0) + sec * 1000).toISOString();

function setup() {
  const clock = testClock(T0);
  const core = new HelmCore({ clock: clock.clock });
  return { clock, core };
}

const slack = (sec: number, extra: Partial<UserActivityInput> = {}): UserActivityInput => ({
  ts: at(sec), kind: "web_app", section: "app", title: "#ops", appId: "app_slack", appName: "Slack", tabId: 3,
  url: "https://app.slack.com/client/T1/C1", source: "desktop", ...extra,
});

describe("user_activity storage", () => {
  test("migration creates the pod-local table (never replicated)", () => {
    const { core } = setup();
    const indexes = core.db.all<{ name: string }>("PRAGMA index_list(user_activity)").map((i) => i.name);
    expect(indexes).toContain("idx_user_activity_ts");
    const opsBefore = core.oplog.count();
    core.activity.record([slack(0)]);
    expect(core.oplog.count()).toBe(opsBefore);
  });

  test("records newest first, sanitizes URLs, and stores the current view", () => {
    const { clock, core } = setup();
    clock.advance(60_000);
    core.activity.record(
      [
        slack(0),
        { ts: at(10), kind: "task", section: "board", title: "Fix refund webhook", subtitle: "T-12", entityId: "task_1", projectId: "prj_1" },
        { ts: at(20), kind: "browser_tab", section: "browser", title: "Callback", tabId: 9, url: "https://x.com/cb?code=abc&state=ok&access_token=t" },
      ],
      { capturedAt: at(20), helmFocused: true, section: "browser", tabId: 9, url: "https://x.com/cb?token=zzz&page=2", title: "Callback" },
    );
    const entries = core.activity.list();
    expect(entries.map((e) => e.kind)).toEqual(["browser_tab", "task", "web_app"]);
    expect(entries[0]!.url).toBe("https://x.com/cb?state=ok");
    expect(entries[1]).toMatchObject({ entityId: "task_1", subtitle: "T-12", projectId: "prj_1" });
    expect(entries[2]!.id).toMatch(/^act_/);
    expect(core.activity.current()).toMatchObject({ section: "browser", url: "https://x.com/cb?page=2" });
  });

  test("the same visit re-reported with an id updates its dwell in place", () => {
    const { clock, core } = setup();
    clock.advance(120_000);
    core.activity.record([slack(0, { id: "v1" })]);
    core.activity.record([slack(0, { id: "v1", dwellMs: 42_000, title: "#ops (3)" })]);
    const entries = core.activity.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: "v1", dwellMs: 42_000, title: "#ops (3)" });
  });

  test("consecutive visits to the same target coalesce and sum dwell", () => {
    const { clock, core } = setup();
    clock.advance(600_000);
    core.activity.record([slack(0, { id: "a", dwellMs: 5_000 }), slack(30, { id: "b", dwellMs: 7_000 })]);
    expect(core.activity.list()).toEqual([expect.objectContaining({ id: "a", ts: at(0), dwellMs: 12_000 })]);
    // A different channel is a new visit; returning to #ops afterwards is too.
    core.activity.record([slack(60, { id: "c", url: "https://app.slack.com/client/T1/C2", title: "#eng" }), slack(90, { id: "d" })]);
    expect(core.activity.list().map((e) => e.id)).toEqual(["d", "c", "a"]);
  });

  test("filters by kind group, single kind, recency, query and limit", () => {
    const { clock, core } = setup();
    clock.advance(3600_000);
    core.activity.record([
      slack(0),
      { ts: at(100), kind: "thread", section: "agents", title: "Deploy plan", subtitle: "@builder", entityId: "thr_1" },
      { ts: at(200), kind: "app", section: "apps", title: "Refund lookup", entityId: "refund-lookup" },
      { ts: at(3500), kind: "browser_tab", section: "browser", title: "Stripe dashboard", tabId: 4, url: "https://dashboard.stripe.com/payments" },
      { ts: at(3550), kind: "os_app", section: "os", title: "PR #123", appName: "Google Chrome" },
    ]);
    expect(core.activity.list({ kind: "web" }).map((e) => e.kind)).toEqual(["browser_tab", "web_app"]);
    expect(core.activity.list({ kind: "helm" }).map((e) => e.kind)).toEqual(["app", "thread"]);
    expect(core.activity.list({ kind: "thread" }).map((e) => e.entityId)).toEqual(["thr_1"]);
    expect(core.activity.list({ sinceMinutes: 5 }).map((e) => e.kind)).toEqual(["os_app", "browser_tab"]);
    expect(core.activity.list({ query: "STRIPE" }).map((e) => e.tabId)).toEqual([4]);
    expect(core.activity.list({ query: "refund-lookup" }).map((e) => e.kind)).toEqual(["app"]);
    expect(core.activity.list({ query: "refund_lookup" })).toEqual([]);
    expect(core.activity.list({ limit: 2 })).toHaveLength(2);
    // Work was called the Board: either name finds visits stored under the other.
    core.activity.record([
      { ts: at(3560), kind: "board", section: "board", title: "Board" },
      { ts: at(3570), kind: "settings", section: "settings", title: "Settings" },
      { ts: at(3580), kind: "board", section: "board", title: "Work" },
    ]);
    for (const query of ["board", "Work", "the board"]) expect(core.activity.list({ query }).filter((e) => e.kind === "board").map((e) => e.title)).toEqual(["Work", "Board"]);
    expect(core.activity.list({ query: "the board" })).toHaveLength(2);
  });

  test("retention keeps the newest N entries and drops entries past the age limit", () => {
    const { clock, core } = setup();
    const repo = new UserActivityRepository({ db: core.db, oplog: core.oplog, clock: clock.clock, podId: core.podId }, { maxEntries: 3, maxAgeMs: 3600_000 });
    clock.advance(1800_000);
    // Too old to ever store.
    expect(repo.record([{ ts: new Date(Date.parse(T0) - 7200_000).toISOString(), kind: "inbox", section: "inbox", title: "Inbox" }]).recorded).toBe(0);
    repo.record([0, 1, 2, 3, 4].map((i) => ({ ts: at(i * 10), kind: "task" as const, section: "board", title: `Task ${i}`, entityId: `task_${i}` })));
    expect(repo.list().map((e) => e.entityId)).toEqual(["task_4", "task_3", "task_2"]);
    clock.set(at(3625)); // cutoff = 25s: task_2 (20s) ages out, task_3 (30s) stays
    repo.record([{ ts: clock.iso(), kind: "inbox", section: "inbox", title: "Inbox" }]);
    expect(repo.list().map((e) => e.entityId ?? e.kind)).toEqual(["inbox", "task_4", "task_3"]);
  });

  test("future timestamps clamp to the pod clock", () => {
    const { core } = setup();
    core.activity.record([slack(86_400)]);
    expect(Date.parse(core.activity.list()[0]!.ts)).toBeLessThanOrEqual(Date.parse(T0) + 60_000);
  });

  test("clear removes history and the current snapshot", () => {
    const { clock, core } = setup();
    clock.advance(60_000);
    core.activity.record([slack(0), slack(10, { url: "https://app.slack.com/client/T1/C9" })], { capturedAt: at(10), helmFocused: true, section: "app" });
    expect(core.activity.clear()).toBe(2);
    expect(core.activity.list()).toEqual([]);
    expect(core.activity.current()).toBeUndefined();
  });
});
