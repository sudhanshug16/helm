import { afterAll, beforeAll, expect, test } from "bun:test";
import { CHROME_EXT_PROTOCOL_VERSION, ChromeExtMessage, HELM_ARDIA_BROWSER, type BrowserTabInfo, helmAgentTemplate } from "@helm/protocol";
import { CHROME_TOKEN, cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

let t: TestDaemon;
let role: string;

beforeAll(async () => {
  t = await startDaemon();
  role = t.daemon.core.upsertRole({ role: HELM_ROLE }).role.slug;
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

const call = (name: string, args: Record<string, unknown> = {}) => t.rpc("tools.call", { name, arguments: args, asRole: role });

/** A fake Helm plugin in Ardia: one owner Slack tab; opens / closes agent tabs. */
async function fakeArdia() {
  const received: ChromeExtMessage[] = [];
  const ws = new WebSocket(`${t.url.replace(/^http/, "ws")}/ws/chrome-ext`);
  const send = (m: ChromeExtMessage) => ws.send(JSON.stringify(ChromeExtMessage.parse(m)));
  const ownerTab: BrowserTabInfo = { tabId: 1, windowId: 1, url: "https://app.slack.com/client", title: "Slack", active: true, delegated: true };
  const agentTabs = new Set<number>();
  let nextId = 50;
  ws.onmessage = (ev) => {
    const msg = ChromeExtMessage.parse(JSON.parse(String(ev.data)));
    received.push(msg);
    if (msg.type === "ping") send({ type: "pong", nonce: msg.nonce });
    if (msg.type === "auth_ok") send({ type: "delegate_tab", tab: ownerTab });
    if (msg.type === "open_tab") {
      const tab: BrowserTabInfo = { tabId: nextId++, windowId: 1, url: msg.url ?? "about:blank", title: "", active: msg.activate === true, delegated: true };
      agentTabs.add(tab.tabId);
      send({ type: "delegate_tab", tab });
      send({ type: "open_tab_result", requestId: msg.requestId, ok: true, tab });
    }
    if (msg.type === "close_tab") {
      if (!agentTabs.delete(msg.tabId)) {
        send({ type: "close_tab_result", requestId: msg.requestId, ok: false, error: "Only agent-opened tabs can be closed via user-chrome" });
        return;
      }
      send({ type: "revoke_tab", tabId: msg.tabId, reason: "Tab was closed" });
      send({ type: "close_tab_result", requestId: msg.requestId, ok: true });
    }
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = reject;
  });
  send({ type: "hello", protocolVersion: CHROME_EXT_PROTOCOL_VERSION, extensionVersion: "1.0.0", browser: HELM_ARDIA_BROWSER, token: CHROME_TOKEN });
  await until(() => t.daemon.extHub.ardiaConnected && t.daemon.extHub.tabs().some(({ tabId }) => tabId === ownerTab.tabId));
  return { received, close: () => ws.close() };
}

/** The owner's Chrome with Helm's extension: it shares tabs, and opens none. */
async function fakeChrome(tab: BrowserTabInfo) {
  const ws = new WebSocket(`${t.url.replace(/^http/, "ws")}/ws/chrome-ext`);
  const received: ChromeExtMessage[] = [];
  const send = (m: ChromeExtMessage) => ws.send(JSON.stringify(ChromeExtMessage.parse(m)));
  ws.onmessage = (ev) => received.push(ChromeExtMessage.parse(JSON.parse(String(ev.data))));
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject; });
  send({ type: "hello", protocolVersion: CHROME_EXT_PROTOCOL_VERSION, extensionVersion: "1.0.0", browser: "chrome", token: CHROME_TOKEN });
  send({ type: "delegate_tab", tab });
  await until(() => t.daemon.extHub.tabs().some(({ tabId }) => tabId === tab.tabId));
  return { received, close: () => ws.close() };
}

test("helm_browser_open / helm_browser_close route to Ardia in user-chrome mode, in the background by default", async () => {
  t.daemon.webApps.upsertApp({ id: "slack", name: "Slack", url: "https://app.slack.com/client" });
  // No Ardia yet: user-chrome fails clearly.
  expect(await call("helm_browser_open", { mode: "user-chrome", appId: "slack", newTab: true })).toMatchObject({
    status: "error", error: expect.stringContaining("Ardia is not connected"),
  });

  const ardia = await fakeArdia();
  try {
    const opened = await call("helm_browser_open", { mode: "user-chrome", appId: "slack", newTab: true });
    expect(opened).toMatchObject({ status: "ok", output: { via: "chrome_extension", mode: "user-chrome", tab: { tabId: 50, active: false, delegated: true } } });
    expect(ardia.received.find((m) => m.type === "open_tab")).toMatchObject({ url: "https://app.slack.com/client", activate: false });
    expect(t.daemon.extHub.tabs().map(({ tabId }) => tabId).sort()).toEqual([1, 50]);

    // auto + newTab prefers the owner's logged-in browser when it is connected.
    const auto = await call("helm_browser_open", { appId: "slack", newTab: true, activate: true });
    expect(auto).toMatchObject({ status: "ok", output: { mode: "user-chrome", tab: { tabId: 51, active: true } } });

    // The owner's own tab is refused; agent tabs close (auto picks user-chrome for a delegated tab).
    expect(await call("helm_browser_close", { tabId: 1 })).toMatchObject({
      status: "error", error: expect.stringContaining("Only agent-opened tabs can be closed via user-chrome"),
    });
    expect(await call("helm_browser_close", { tabId: 50 })).toMatchObject({ status: "ok", output: { ok: true, tabId: 50, mode: "user-chrome" } });
    expect(await call("helm_browser_close", { tabId: 51, mode: "user-chrome" })).toMatchObject({ status: "ok", output: { ok: true } });
    await until(() => t.daemon.extHub.tabs().length === 1);
    expect(t.daemon.extHub.tabs().map(({ tabId }) => tabId)).toEqual([1]);

    // Asking for help works here: the person sees this browser.
    expect(await call("helm_browser_takeover", { tabId: 1, reason: "Sign in" })).toMatchObject({ status: "ok", output: { paused: true } });
    expect(await until(() => ardia.received.find((m) => m.type === "human_takeover"))).toMatchObject({ tabId: 1, reason: "Sign in", active: true });
    expect(await call("helm_browser_action", { tabId: 1, action: { kind: "snapshot_aria" } })).toMatchObject({ output: { ok: false, humanTakeover: true } });
  } finally {
    ardia.close();
  }
  await until(() => !t.daemon.extHub.connected);
});

test("with Ardia connected agents' tabs open there, and Web Apps open by their address", async () => {
  const chrome = await fakeChrome({ tabId: 7, windowId: 1, url: "https://example.test/", title: "Shared", active: true, delegated: true });
  try {
    const ardia = await fakeArdia();
    try {
      const { app } = t.daemon.webApps.upsertApp({ name: "Notes", url: "https://notes.example.test/home" });
      expect(await call("helm_browser_open", { mode: "user-chrome", appId: app.id, newTab: true })).toMatchObject({ status: "ok", output: { tab: { tabId: 50 } } });
      const asked = ardia.received.find((m) => m.type === "open_tab")!;
      expect(asked).toMatchObject({ url: app.url, activate: false });
      expect(asked).not.toHaveProperty("appId");
      // Chrome's shared tab came first, but a step without a tab id goes where the agent just was.
      expect(t.daemon.extHub.pickTab()?.tabId).toBe(1);
      expect(t.daemon.extHub.pickTab(7)?.tabId).toBe(7);
      for (const [url, sent] of [["github.com/a", "https://github.com/a"], ["localhost:3000", "http://localhost:3000"], ["http://a.test", "http://a.test"]]) {
        await call("helm_browser_open", { mode: "user-chrome", url });
        expect(ardia.received.findLast((m) => m.type === "open_tab")).toMatchObject({ url: sent });
      }
      expect(await call("helm_browser_open", { mode: "user-chrome", appId: "no-such-app" })).toMatchObject({ status: "error", error: expect.stringContaining("Unknown Web App") });
      expect(await call("helm_browser_close", { tabId: 50 })).toMatchObject({ status: "ok", output: { mode: "user-chrome" } });
    } finally { ardia.close(); }
    await until(() => t.daemon.extHub.status().sessions.length === 1);
    // Ardia gone: Chrome's shared tab is still usable, but no tab opens there.
    expect(t.daemon.extHub.pickTab()?.tabId).toBe(7);
    expect(await call("helm_browser_open", { mode: "user-chrome", url: "https://a.test" })).toMatchObject({ status: "error", error: expect.stringContaining("Ardia is not connected") });
    expect(chrome.received.some((m) => m.type === "open_tab")).toBe(false);
  } finally { chrome.close(); }
  await until(() => !t.daemon.extHub.connected);
});
