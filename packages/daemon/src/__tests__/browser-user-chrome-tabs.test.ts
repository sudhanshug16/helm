import { afterAll, beforeAll, expect, test } from "bun:test";
import { CHROME_EXT_PROTOCOL_VERSION, ChromeExtMessage, HELM_DESKTOP_BROWSER, type BrowserTabInfo } from "@helm/protocol";
import { ORCHESTRATOR_ROLE } from "@helm/protocol/role-fixtures";
import { CHROME_TOKEN, cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

let t: TestDaemon;
let role: string;

beforeAll(async () => {
  t = await startDaemon();
  role = t.daemon.core.upsertRole({ role: ORCHESTRATOR_ROLE }).role.slug;
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

const call = (name: string, args: Record<string, unknown> = {}) => t.rpc("tools.call", { name, arguments: args, asRole: role });

/** A fake Helm Desktop pod bridge: one owner Slack tab; opens / closes agent tabs like BrowserManager. */
async function fakeDesktop() {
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
      const tab: BrowserTabInfo = { tabId: nextId++, windowId: 1, url: msg.url ?? "https://app.slack.com/client", title: "", active: msg.activate === true, delegated: true };
      agentTabs.add(tab.tabId);
      send({ type: "delegate_tab", tab });
      send({ type: "open_tab_result", requestId: msg.requestId, ok: true, tab });
    }
    if (msg.type === "close_tab") {
      if (!agentTabs.delete(msg.tabId)) {
        send({ type: "close_tab_result", requestId: msg.requestId, ok: false, error: "Only agent-opened tabs can be closed via user-chrome" });
        return;
      }
      send({ type: "revoke_tab", tabId: msg.tabId, reason: "Tab closed in Helm Desktop" });
      send({ type: "close_tab_result", requestId: msg.requestId, ok: true });
    }
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = reject;
  });
  send({ type: "hello", protocolVersion: CHROME_EXT_PROTOCOL_VERSION, extensionVersion: "1.0.0", browser: HELM_DESKTOP_BROWSER, token: CHROME_TOKEN });
  await until(() => t.daemon.extHub.desktopConnected && t.daemon.extHub.tabs().length === 1);
  return { received, close: () => ws.close() };
}

test("helm_browser_open / helm_browser_close route to Helm Desktop in user-chrome mode, in the background by default", async () => {
  // No desktop yet: user-chrome fails clearly.
  expect(await call("helm_browser_open", { mode: "user-chrome", appId: "slack", newTab: true })).toMatchObject({
    status: "error", error: expect.stringContaining("No Helm Desktop is connected"),
  });

  const desktop = await fakeDesktop();
  try {
    const opened = await call("helm_browser_open", { mode: "user-chrome", appId: "slack", newTab: true });
    expect(opened).toMatchObject({ status: "ok", output: { via: "chrome_extension", mode: "user-chrome", tab: { tabId: 50, active: false, delegated: true } } });
    expect(desktop.received.find((m) => m.type === "open_tab")).toMatchObject({ appId: "slack", newTab: true, activate: false });
    expect(t.daemon.extHub.tabs().map(({ tabId }) => tabId).sort()).toEqual([1, 50]);

    // auto + newTab prefers the owner's logged-in Helm Desktop when it is connected.
    const auto = await call("helm_browser_open", { appId: "slack", newTab: true, activate: true });
    expect(auto).toMatchObject({ status: "ok", output: { mode: "user-chrome", tab: { tabId: 51, active: true } } });

    // The owner's own tab is refused; agent tabs close (auto picks user-chrome for a delegated desktop tab).
    expect(await call("helm_browser_close", { tabId: 1 })).toMatchObject({
      status: "error", error: expect.stringContaining("Only agent-opened tabs can be closed via user-chrome"),
    });
    expect(await call("helm_browser_close", { tabId: 50 })).toMatchObject({ status: "ok", output: { ok: true, tabId: 50, mode: "user-chrome" } });
    expect(await call("helm_browser_close", { tabId: 51, mode: "user-chrome" })).toMatchObject({ status: "ok", output: { ok: true } });
    await until(() => t.daemon.extHub.tabs().length === 1);
    expect(t.daemon.extHub.tabs().map(({ tabId }) => tabId)).toEqual([1]);
  } finally {
    desktop.close();
  }
  await until(() => !t.daemon.extHub.connected);
});
