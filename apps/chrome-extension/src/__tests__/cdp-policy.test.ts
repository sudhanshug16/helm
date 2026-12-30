import { describe, expect, test } from "bun:test";
import { newId } from "@helm/protocol/ids";
import { assertCdpMethod, assertDelegatedTab, readPodMessage } from "../background/cdp-policy";
import { podEndpoint } from "../background/messages";

describe("CDP policy", () => {
  test.each([
    "Network.getCookies", "Network.getAllCookies", "Storage.getCookies", "DOMStorage.getDOMStorageItems",
    "Browser.setDownloadBehavior", "Page.setDownloadBehavior", "DOM.setFileInputFiles", "Runtime.evaluate",
    "Target.attachToTarget", "Fetch.enable",
  ])("blocks %s", (method) => {
    expect(() => assertCdpMethod(method)).toThrow("blocked");
  });

  test("permits the built-in methods for allowed pages and blocks local navigation", () => {
    expect(() => assertCdpMethod("Accessibility.getFullAXTree")).not.toThrow();
    expect(() => assertCdpMethod("Page.navigate", { url: "https://example.com/" })).not.toThrow();
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "https://a:b@example.com"]) {
      expect(() => assertCdpMethod("Page.navigate", { url })).toThrow();
    }
  });

  test("requires a grant for the exact tab and a matching managed group", () => {
    const tab = { id: 4, groupId: 12, incognito: false, url: "https://example.com/" };
    const grant = { delegatedAt: new Date().toISOString() };
    expect(() => assertDelegatedTab(tab, undefined, false)).toThrow("delegation");
    expect(() => assertDelegatedTab(tab, grant, false)).not.toThrow();
    expect(() => assertDelegatedTab(tab, grant, true)).toThrow("takeover");
    expect(() => assertDelegatedTab(tab, { ...grant, managedGroupId: 12 }, false)).not.toThrow();
    expect(() => assertDelegatedTab(tab, { ...grant, managedGroupId: 21 }, false)).toThrow("delegation");
    expect(() => assertDelegatedTab({ ...tab, incognito: true }, grant, false)).toThrow();
    expect(() => assertDelegatedTab({ ...tab, pendingUrl: "file:///tmp/example" }, grant, false)).toThrow();
    expect(() => assertDelegatedTab({ ...tab, url: "about:blank", pendingUrl: tab.url }, grant, false)).toThrow();
  });
});

describe("pod message routing", () => {
  const action = JSON.stringify({
    type: "action", request: { id: newId("browserAction"), tabId: 4, action: { kind: "snapshot_aria" } },
  });

  test("only routes authentication frames until paired", () => {
    const hello = JSON.stringify({ type: "auth_ok", podId: newId("pod"), sessionId: "s" });
    expect(readPodMessage(hello, false)?.type).toBe("auth_ok");
    expect(readPodMessage(hello, true)).toBeUndefined();
    expect(readPodMessage(action, false)).toBeUndefined();
    expect(readPodMessage(action, true)).toMatchObject({
      request: { action: { interestingOnly: true }, timeoutMs: 15_000 },
    });
  });

  test("blocks remote delegation, raw CDP and invalid frames", () => {
    for (const value of [
      "not-json",
      JSON.stringify({ type: "delegate_tab", tab: { tabId: 4, windowId: 1, url: "", title: "", active: true, delegated: true } }),
      JSON.stringify({ type: "action", request: { id: newId("browserAction"), tabId: 4, action: { kind: "cdp", method: "Network.getCookies" } } }),
      JSON.stringify({ type: "human_takeover", tabId: "4", initiatedBy: "agent", reason: "Sign in", active: true }),
    ]) expect(readPodMessage(value, true)).toBeUndefined();
    expect(readPodMessage('{"type":"stop_all"}', true)?.type).toBe("stop_all");
  });

  test("validates pairing endpoints", () => {
    expect(podEndpoint("http://127.0.0.1:4242")).toBe("ws://127.0.0.1:4242/ws/chrome-ext");
    expect(podEndpoint("https://pod.example")).toBe("wss://pod.example/ws/chrome-ext");
    expect(() => podEndpoint("ws://pod.example")).toThrow();
  });
});
