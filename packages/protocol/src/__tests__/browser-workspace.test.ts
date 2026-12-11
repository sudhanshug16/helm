import { describe, expect, test } from "bun:test";
import {
  BrowserAction,
  BrowserActionResult,
  BrowserStreamClientMessage,
  BrowserStreamServerMessage,
  DaemonSystemMethods,
  PodBrowserTab,
  WEB_APPS_SETTING_KEY,
  WebApp,
  WebAppUpsertInput,
} from "../index";

describe("browser workspace protocol contract", () => {
  test("validates WebApp and PodBrowserTab defaults", () => {
    expect(WEB_APPS_SETTING_KEY).toBe("workspace.web_apps");
    const app = WebApp.parse({
      id: "slack",
      name: "Slack",
      url: "https://app.slack.com",
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    expect(app.order).toBe(0);
    const tab = PodBrowserTab.parse({ tabId: 1, url: "https://app.slack.com", title: "Slack", appId: "slack" });
    expect(tab.pinned).toBe(false);
    expect(tab.paused).toBe(false);
    expect(tab.agentActive).toBe(false);
  });

  test("WebApp silentNotifications is optional (backwards-compatible) and round-trips when set", () => {
    const base = { id: "slack", name: "Slack", url: "https://app.slack.com", createdAt: "2026-12-09T00:00:00.000Z" };
    const legacy = WebApp.parse(base);
    expect(legacy.silentNotifications).toBeUndefined();
    expect(!!legacy.silentNotifications).toBe(false);
    expect(WebApp.parse({ ...base, silentNotifications: true }).silentNotifications).toBe(true);
    expect(WebApp.parse({ ...base, silentNotifications: false }).silentNotifications).toBe(false);
    expect(() => WebApp.parse({ ...base, silentNotifications: "yes" })).toThrow();
    expect(WebAppUpsertInput.parse({ name: "Slack", url: "https://app.slack.com", silentNotifications: true }).silentNotifications).toBe(true);
    expect(WebAppUpsertInput.parse({ name: "Slack", url: "https://app.slack.com" }).silentNotifications).toBeUndefined();
    expect(DaemonSystemMethods["browser.apps.upsert"].input.parse({
      app: { name: "Slack", url: "https://app.slack.com", silentNotifications: true },
    }).app.silentNotifications).toBe(true);
  });

  test("validates extended BrowserAction kinds", () => {
    expect(BrowserAction.parse({ kind: "press", key: "Enter" })).toEqual({ kind: "press", key: "Enter" });
    expect(BrowserAction.parse({ kind: "press", key: "Enter", ref: "e12" })).toEqual({ kind: "press", key: "Enter", ref: "e12" });
    expect(BrowserAction.safeParse({ kind: "press", key: "Enter", ref: "" }).success).toBe(false);
    expect(BrowserAction.parse({ kind: "scroll", direction: "down" })).toEqual({ kind: "scroll", direction: "down", amount: 500 });
    expect(BrowserAction.parse({ kind: "wait", ms: 500 })).toEqual({ kind: "wait", ms: 500 });
    expect(BrowserAction.parse({ kind: "go_back" })).toEqual({ kind: "go_back" });
    expect(BrowserAction.parse({ kind: "go_forward" })).toEqual({ kind: "go_forward" });
    expect(BrowserAction.parse({ kind: "reload" })).toEqual({ kind: "reload" });
    expect(BrowserAction.parse({ kind: "select", ref: "e1", value: "Canceled" })).toEqual({ kind: "select", ref: "e1", value: "Canceled" });
    expect(BrowserAction.safeParse({ kind: "select", ref: "", value: "Canceled" }).success).toBe(false);
    expect(BrowserAction.safeParse({ kind: "select", ref: "e1" }).success).toBe(false);
    expect(BrowserAction.parse({ kind: "hover", ref: "e4" })).toEqual({ kind: "hover", ref: "e4" });
    expect(BrowserAction.safeParse({ kind: "hover", ref: "" }).success).toBe(false);
    expect(BrowserAction.parse({ kind: "dialog", accept: true })).toEqual({ kind: "dialog", accept: true });
    expect(BrowserAction.parse({ kind: "dialog", accept: false, promptText: "Ada" })).toEqual({ kind: "dialog", accept: false, promptText: "Ada" });
    expect(BrowserAction.safeParse({ kind: "dialog" }).success).toBe(false);
  });

  test("action results can report an open JavaScript dialog", () => {
    const result = BrowserActionResult.parse({ requestId: "brw_01M9HA7M0PKJ2VJKVFGHVDCXJK", ok: true, dialog: { type: "prompt", message: "Name?", defaultValue: "Ada" } });
    expect(result.dialog).toEqual({ type: "prompt", message: "Name?", defaultValue: "Ada" });
    expect(BrowserActionResult.safeParse({ requestId: "brw_01M9HA7M0PKJ2VJKVFGHVDCXJK", ok: true, dialog: { type: "alert" } }).success).toBe(false);
  });

  test("validates browser stream client and server frames", () => {
    const sub = BrowserStreamClientMessage.parse({ type: "subscribe", tabId: 1, width: 1280, height: 800 });
    expect(sub.type).toBe("subscribe");
    if (sub.type === "subscribe") {
      expect(sub.dpr).toBe(1);
      expect(sub.quality).toBe(78);
    }
    const meta = BrowserStreamServerMessage.parse({
      type: "meta",
      tab: { tabId: 1, url: "https://example.com", title: "Example" },
    });
    expect(meta.type).toBe("meta");
  });

  test("DaemonSystemMethods includes browser.apps.* and browser.tabs.*", () => {
    expect(DaemonSystemMethods["browser.apps.list"].input.parse(undefined)).toEqual({});
    expect(DaemonSystemMethods["browser.apps.upsert"].input.parse({ app: { name: "Admin", url: "https://admin.example.com" } }).app.name).toBe("Admin");
    expect(DaemonSystemMethods["browser.tabs.open"].input.parse(undefined)).toEqual({ activate: true });
    expect(DaemonSystemMethods["browser.tabs.update"].input.parse({ tabId: 2, pinned: true }).pinned).toBe(true);
    expect(DaemonSystemMethods["browser.tabs.navigate"].input.parse({ tabId: 2, action: "reload" }).action).toBe("reload");
  });
});
