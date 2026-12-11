import { describe, expect, test } from "bun:test";
import {
  ActivityListInput,
  ActivityRecordInput,
  activityKindMatches,
  activityKindsFor,
  activityLabel,
  activityTargetKey,
  DaemonSystemMethods,
  formatActivityAge,
  isSensitiveParam,
  sanitizeActivityUrl,
  UserActivityInput,
  UserViewContext,
} from "../index";

describe("activity schemas", () => {
  test("entries validate kinds, timestamps, and optional handles", () => {
    const entry = UserActivityInput.parse({
      ts: "2026-12-12T10:00:00.000Z", kind: "web_app", section: "app", title: "Order #4821",
      url: "https://manage.example.com/admin/orders/4821", tabId: 7, appId: "app_admin", appName: "Admin", source: "desktop",
    });
    expect(entry.tabId).toBe(7);
    expect(UserActivityInput.safeParse({ ...entry, kind: "spaceship" }).success).toBe(false);
    expect(UserActivityInput.safeParse({ ...entry, ts: "yesterday" }).success).toBe(false);
    expect(UserActivityInput.safeParse({ ...entry, id: "has spaces" }).success).toBe(false);
    expect(UserActivityInput.safeParse({ ...entry, dwellMs: -1 }).success).toBe(false);
  });

  test("view context and RPC inputs apply defaults and bounds", () => {
    expect(UserViewContext.parse({ capturedAt: "2026-12-12T10:00:00.000Z", helmFocused: false, section: "board", focusedOsApp: "Google Chrome" }))
      .toMatchObject({ helmFocused: false, focusedOsApp: "Google Chrome" });
    expect(ActivityRecordInput.parse({})).toEqual({ entries: [] });
    expect(ActivityListInput.parse({})).toEqual({ limit: 25, kind: "all" });
    expect(ActivityListInput.parse({ kind: "web", limit: 100, sinceMinutes: 5, query: " slack " })).toMatchObject({ kind: "web", query: "slack" });
    expect(ActivityListInput.safeParse({ limit: 101 }).success).toBe(false);
    expect(ActivityListInput.safeParse({ kind: "nope" }).success).toBe(false);
    for (const method of ["activity.record", "activity.list", "activity.clear"] as const) {
      expect(DaemonSystemMethods[method].description.length).toBeGreaterThan(10);
    }
    expect(DaemonSystemMethods["activity.list"].input.parse(undefined)).toEqual({ limit: 25, kind: "all" });
  });
});

describe("sanitizeActivityUrl", () => {
  test("strips credentials but keeps paths and benign params", () => {
    expect(sanitizeActivityUrl("https://manage.example.com/admin/orders/4821?tab=refunds&token=abc&order=4821"))
      .toBe("https://manage.example.com/admin/orders/4821?tab=refunds&order=4821");
    expect(sanitizeActivityUrl("https://x.com/cb?code=123&state=s1&access_token=t&api_key=k&Password=p&auth=a&sig=s&session=q&secret=z&key=v"))
      .toBe("https://x.com/cb?state=s1");
    expect(sanitizeActivityUrl("https://bucket.s3.amazonaws.com/f.png?X-Amz-Signature=abc&X-Amz-Date=1"))
      .toBe("https://bucket.s3.amazonaws.com/f.png?X-Amz-Date=1");
    expect(sanitizeActivityUrl("https://app.slack.com/client/T123/C456")).toBe("https://app.slack.com/client/T123/C456");
  });

  test("removes userinfo and OAuth fragments; drops an emptied query", () => {
    expect(sanitizeActivityUrl("https://user:pw@example.com/a?token=1")).toBe("https://example.com/a");
    expect(sanitizeActivityUrl("https://app.example.com/cb#access_token=abc&token_type=bearer&state=x"))
      .toBe("https://app.example.com/cb#state=x");
    expect(sanitizeActivityUrl("https://app.example.com/#/orders/12")).toBe("https://app.example.com/#/orders/12");
  });

  test("leaves URLs without secrets byte-identical and tolerates non-URLs", () => {
    const encoded = "https://www.google.com/search?q=refund%20webhook";
    expect(sanitizeActivityUrl(encoded)).toBe(encoded);
    expect(sanitizeActivityUrl("about:blank")).toBe("about:blank");
    expect(sanitizeActivityUrl("not a url")).toBe("not a url");
    expect(sanitizeActivityUrl("  ")).toBe("");
  });

  test("sensitive parameter detection is name-based, not substring-happy", () => {
    for (const name of ["token", "id_token", "refresh-token", "client_secret", "apiKey", "X-Amz-Signature", "sessionid", "auth"]) {
      expect(isSensitiveParam(name)).toBe(true);
    }
    for (const name of ["tab", "order", "monkey", "keyword", "q", "state", "page"]) expect(isSensitiveParam(name)).toBe(false);
  });
});

describe("activity helpers", () => {
  test("kind filters expand web / helm / single kinds", () => {
    expect(activityKindsFor("web")).toEqual(["web_app", "browser_tab"]);
    expect(activityKindsFor("helm")).not.toContain("os_app");
    expect(activityKindsFor("helm")).not.toContain("web_app");
    expect(activityKindsFor("all")).toHaveLength(12);
    expect(activityKindMatches("task", "task")).toBe(true);
    expect(activityKindMatches("task", "thread")).toBe(false);
    expect(activityKindMatches("os_app", undefined)).toBe(true);
  });

  test("target keys identify the same place", () => {
    const a = { kind: "web_app" as const, section: "app", appId: "slack", tabId: 3, url: "https://app.slack.com/client/T1/C1" };
    expect(activityTargetKey(a)).toBe(activityTargetKey({ ...a }));
    expect(activityTargetKey(a)).not.toBe(activityTargetKey({ ...a, url: "https://app.slack.com/client/T1/C2" }));
    expect(activityTargetKey({ kind: "task", section: "board", entityId: "task_1" })).not.toBe(activityTargetKey({ kind: "task", section: "board", entityId: "task_2" }));
    expect(activityTargetKey({ kind: "settings", section: "settings", subtitle: "Dictation" }))
      .not.toBe(activityTargetKey({ kind: "settings", section: "settings", subtitle: "General" }));
  });

  test("ages and labels read naturally", () => {
    expect(formatActivityAge(2)).toBe("just now");
    expect(formatActivityAge(15)).toBe("15s ago");
    expect(formatActivityAge(150)).toBe("2m ago");
    expect(formatActivityAge(3 * 3600)).toBe("3h ago");
    expect(formatActivityAge(72 * 3600)).toBe("3d ago");
    expect(activityLabel({ kind: "web_app", appName: "Admin", title: "Order #4821" })).toBe('Admin — "Order #4821"');
    expect(activityLabel({ kind: "task", title: "Fix refund webhook", subtitle: "T-12" })).toBe('Board task "Fix refund webhook" (T-12)');
    expect(activityLabel({ kind: "thread", title: "Deploy plan", subtitle: "@builder" })).toBe('Agent thread "Deploy plan" with @builder');
    expect(activityLabel({ kind: "os_app", appName: "Google Chrome", title: "PR #123" })).toBe('Google Chrome — "PR #123"');
    expect(activityLabel({ kind: "settings", title: "Settings", subtitle: "Dictation" })).toBe("Settings · Dictation");
    expect(activityLabel({ kind: "macro", title: "Macros" })).toBe("Macros");
  });
});
