import { afterEach, expect, test } from "bun:test";
import { ARDIA_PROTOCOL_VERSION, ArdiaMessage, HELM_ARDIA_BROWSER, newId, type BrowserTabInfo } from "@helm/protocol";
import { ArdiaHub, type HubSocket } from "../browser/ardia-hub";
import type { CdpBrowserPod } from "../browser/cdp-browser";
import { BrowserRouter } from "../browser/router";
import { createLogger } from "../util/log";
import { until } from "./helpers";

const hubs: ArdiaHub[] = [];
afterEach(() => { for (const hub of hubs.splice(0)) hub.shutdown(); });

/** A hub with Ardia signed in, sharing `tabs`. */
function connect(tabs: BrowserTabInfo[], browser: string = HELM_ARDIA_BROWSER) {
  const hub = new ArdiaHub({ podId: newId("pod"), tokens: () => ["owner-token"], logger: createLogger("silent"), keepaliveMs: 60_000 });
  hubs.push(hub);
  const sent: ArdiaMessage[] = [];
  const closed: (number | undefined)[] = [];
  const socket: HubSocket = { send: (data) => { sent.push(ArdiaMessage.parse(JSON.parse(data))); }, close: (code) => { closed.push(code); } };
  const say = (message: ArdiaMessage) => hub.message(socket, JSON.stringify(message));
  hub.open(socket);
  say({ type: "hello", protocolVersion: ARDIA_PROTOCOL_VERSION, extensionVersion: "1", browser, token: "owner-token" });
  for (const tab of tabs) say({ type: "delegate_tab", tab });
  return { hub, sent, say, closed };
}
const tab = (tabId: number): BrowserTabInfo => ({ tabId, windowId: 1, url: `https://site${tabId}.example/`, title: `Site ${tabId}`, active: tabId === 1, delegated: true });
const snapshot = (tabId: number) => ({ tabId, action: { kind: "snapshot_aria", interestingOnly: true } as const, timeoutMs: 1000 });

test("only Ardia is let in: another browser is refused with a right token, and none of its tabs is taken", async () => {
  const { hub, sent, closed } = connect([tab(3)], "chrome");
  expect(sent).toEqual([{ type: "auth_failed", reason: expect.stringContaining("no longer has a Chrome extension") }]);
  expect(closed[0]).toBe(4004);
  expect(hub.connected).toBe(false);
  expect(hub.tabs()).toEqual([]);
  await expect(hub.openTab({ url: "https://example.com" })).rejects.toMatchObject({ code: "no_session" });
  await expect(hub.closeTab(3)).rejects.toMatchObject({ code: "no_tab" });
  expect(sent).toHaveLength(1);
});

test("a tab the browser refuses to open gives the agent the browser's own reason", async () => {
  const { hub, sent, say } = connect([tab(1)]);
  const opening = hub.openTab({ url: "https://a.example/" });
  const { requestId } = sent.at(-1) as Extract<ArdiaMessage, { type: "open_tab" }>;
  say({ type: "open_tab_result", requestId, ok: false, error: "Only ordinary web pages can be opened." });
  await expect(opening).rejects.toThrow("Only ordinary web pages can be opened.");
  expect(hub.tabs().map(({ tabId }) => tabId)).toEqual([1]);
});

test("Take over ends the step that is running and refuses the next one until the person resumes", async () => {
  const { hub, sent, say } = connect([tab(1), tab(2)]);
  const running = hub.action(snapshot(2));
  hub.requestTakeover(2, "captcha");
  await expect(running).rejects.toMatchObject({ code: "human_takeover" });
  expect(sent.at(-1)).toMatchObject({ type: "human_takeover", tabId: 2, initiatedBy: "agent", active: true });
  await expect(hub.action(snapshot(2))).rejects.toThrow("Human takeover");
  say({ type: "human_takeover", tabId: 2, initiatedBy: "human", reason: "Resumed", active: false });
  const resumed = hub.action(snapshot(2));
  const { request } = sent.at(-1) as Extract<ArdiaMessage, { type: "action" }>;
  say({ type: "action_result", result: { requestId: request.id, ok: true, ariaSnapshot: "- main" } });
  expect(await resumed).toMatchObject({ ok: true, ariaSnapshot: "- main" });
});

test("Stop all ends every step, takes every tab back and tells the browser", async () => {
  const { hub, sent } = connect([tab(1), tab(2)]);
  const running = hub.action(snapshot(1));
  hub.stopAll("Emergency stop from Helm");
  await expect(running).rejects.toThrow("Emergency stop from Helm");
  expect(sent.at(-1)).toMatchObject({ type: "stop_all", reason: "Emergency stop from Helm" });
  expect(hub.tabs()).toHaveLength(0);
  await expect(hub.action(snapshot(1))).rejects.toThrow("tab 1 is not delegated to Helm");
});

for (const [who, stop] of [
  ["Helm", ({ hub }) => hub.stopAll("Stopped")],
  ["the person in Ardia", ({ say }) => say({ type: "stop_all", reason: "Stopped" })],
] as [string, (browser: ReturnType<typeof connect>) => void][]) test(`a step stopped by ${who} is not done in another browser instead`, async () => {
  const browser = connect([tab(1)]);
  const elsewhere: string[] = [];
  const router = new BrowserRouter({
    podId: newId("pod"), hub: browser.hub, logger: createLogger("silent"),
    cdpBrowser: { hasTab: () => false, available: true, detect: async () => { elsewhere.push("managed"); return { available: false }; } } as unknown as CdpBrowserPod,
    peers: () => ({ browserPeers: () => { elsewhere.push("peer"); return []; }, postToPeer: async () => new Response() }),
  });
  const running = router.route({ action: { kind: "snapshot_aria" } });
  await until(() => browser.sent.some(({ type }) => type === "action"));
  stop(browser);
  await expect(running).rejects.toThrow("Stopped");
  expect(elsewhere).toEqual([]);
});

test("a step stopped on another computer is not handed to the next one", async () => {
  const { hub } = connect([]);
  const asked: string[] = [];
  let answer = { error: "Stopped", code: "stopped" };
  const router = new BrowserRouter({
    podId: newId("pod"), hub, logger: createLogger("silent"),
    cdpBrowser: { hasTab: () => false, available: false, detect: async () => ({ available: false }) } as unknown as CdpBrowserPod,
    peers: () => ({
      browserPeers: () => ["b", "c"].map((podId) => ({ podId, baseUrl: `http://${podId}.example`, browsers: ["chrome_extension"] })),
      postToPeer: async (baseUrl) => { asked.push(baseUrl); return Response.json(answer, { status: 503 }); },
    }),
  });
  const step = () => router.route({ action: { kind: "snapshot_aria" } });
  await expect(step()).rejects.toMatchObject({ code: "stopped", message: "Stopped" });
  expect(asked).toEqual(["http://b.example"]);
  answer = { error: "no tab", code: "unavailable" };
  await expect(step()).rejects.toThrow("no browser available");
  expect(asked).toEqual(["http://b.example", "http://b.example", "http://c.example"]);
});
