import { afterEach, expect, test } from "bun:test";
import { CHROME_EXT_PROTOCOL_VERSION, ChromeExtMessage, HELM_ARDIA_BROWSER, newId, type BrowserTabInfo } from "@helm/protocol";
import { ExtensionHub, type HubSocket } from "../browser/extension-hub";
import { createLogger } from "../util/log";

const hubs: ExtensionHub[] = [];
afterEach(() => { for (const hub of hubs.splice(0)) hub.shutdown(); });

/** A hub with one browser signed in, sharing `tabs`. */
function connect(browser: string, tabs: BrowserTabInfo[]) {
  const hub = new ExtensionHub({ podId: newId("pod"), tokens: () => ["owner-token"], logger: createLogger("silent"), keepaliveMs: 60_000 });
  hubs.push(hub);
  const sent: ChromeExtMessage[] = [];
  const socket: HubSocket = { send: (data) => { sent.push(ChromeExtMessage.parse(JSON.parse(data))); }, close: () => {} };
  const say = (message: ChromeExtMessage) => hub.message(socket, JSON.stringify(message));
  hub.open(socket);
  say({ type: "hello", protocolVersion: CHROME_EXT_PROTOCOL_VERSION, extensionVersion: "1", browser, token: "owner-token" });
  for (const tab of tabs) say({ type: "delegate_tab", tab });
  return { hub, sent, say };
}
const tab = (tabId: number): BrowserTabInfo => ({ tabId, windowId: 1, url: `https://site${tabId}.example/`, title: `Site ${tabId}`, active: tabId === 1, delegated: true });
const snapshot = (tabId: number) => ({ tabId, action: { kind: "snapshot_aria", interestingOnly: true } as const, timeoutMs: 1000 });

test("the hub never asks a plain Chrome extension to open tabs", async () => {
  const { hub, sent } = connect("chrome", [tab(3)]);
  expect(hub.connected).toBe(true);
  expect(hub.desktopConnected).toBe(false);
  await expect(hub.openTab({ url: "https://example.com" })).rejects.toMatchObject({ code: "no_session" });
  await expect(hub.closeTab(3)).rejects.toThrow("Only tabs agents opened in Ardia");
  expect(sent.map(({ type }) => type)).toEqual(["auth_ok"]);
});

test("a tab the browser refuses to open gives the agent the browser's own reason", async () => {
  const { hub, sent, say } = connect(HELM_ARDIA_BROWSER, [tab(1)]);
  const opening = hub.openTab({ url: "https://a.example/" });
  const { requestId } = sent.at(-1) as Extract<ChromeExtMessage, { type: "open_tab" }>;
  say({ type: "open_tab_result", requestId, ok: false, error: "Only ordinary web pages can be opened." });
  await expect(opening).rejects.toThrow("Only ordinary web pages can be opened.");
  expect(hub.tabs().map(({ tabId }) => tabId)).toEqual([1]);
});

test("Take over ends the step that is running and refuses the next one until the person resumes", async () => {
  const { hub, sent, say } = connect(HELM_ARDIA_BROWSER, [tab(1), tab(2)]);
  const running = hub.action(snapshot(2));
  hub.requestTakeover(2, "captcha");
  await expect(running).rejects.toMatchObject({ code: "human_takeover" });
  expect(sent.at(-1)).toMatchObject({ type: "human_takeover", tabId: 2, initiatedBy: "agent", active: true });
  await expect(hub.action(snapshot(2))).rejects.toThrow("Human takeover");
  say({ type: "human_takeover", tabId: 2, initiatedBy: "human", reason: "Resumed", active: false });
  const resumed = hub.action(snapshot(2));
  const { request } = sent.at(-1) as Extract<ChromeExtMessage, { type: "action" }>;
  say({ type: "action_result", result: { requestId: request.id, ok: true, ariaSnapshot: "- main" } });
  expect(await resumed).toMatchObject({ ok: true, ariaSnapshot: "- main" });
});

test("Stop all ends every step, takes every tab back and tells the browser", async () => {
  const { hub, sent } = connect(HELM_ARDIA_BROWSER, [tab(1), tab(2)]);
  const running = hub.action(snapshot(1));
  hub.stopAll("Emergency stop from Helm");
  await expect(running).rejects.toThrow("Emergency stop from Helm");
  expect(sent.at(-1)).toMatchObject({ type: "stop_all", reason: "Emergency stop from Helm" });
  expect(hub.tabs()).toHaveLength(0);
  await expect(hub.action(snapshot(1))).rejects.toThrow("tab 1 is not delegated to Helm");
});
