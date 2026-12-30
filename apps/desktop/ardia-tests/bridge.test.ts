// Which tabs agents may touch, and when: src/agents.ts with a made-up Ardia and a made-up helmd.
import { beforeEach, expect, mock, test } from "bun:test";

type Tab = { id: string; url: string; title: string; favicon: null; active: boolean; private: boolean; loading: boolean };
const HELM = "http://127.0.0.1:4242";
let tabs: Tab[] = [], sent: any[] = [], commands: [string, string][] = [], detached: string[] = [], shown: string[] = [], closedTabs: string[] = [], dialled: [string, any][] = [], opens = "", during: () => void = () => {};
const hear: Record<string, (event: any) => void> = {}, event = (name: string) => ({ on: (listener: any) => { hear[name] = listener; } });
const find = (id: string) => tabs.find((tab) => tab.id === id)!;

mock.module("ardia/cdp", () => ({
  attach: async (id: string) => ({ session: id }), detach: async (id: string) => { detached.push(id); }, detached: event("detached"), event: event("cdp"),
  send: async (session: string, method: string) => {
    commands.push([session, method]);
    if (method !== "Runtime.evaluate") return { result: {} };
    during();
    return { result: { result: { value: { at: find(session).url, value: "- text" } } } };
  },
}));
mock.module("ardia/browser", () => ({
  windows: () => [{ id: "w", focused: true, private: false }],
  call: async (method: string, params: any) => { if (method === "tabs.focus") shown.push(params.tab); return { kind: "normal" }; },
}));
mock.module("ardia/chrome", () => ({ notify: async () => {}, registerSlot: async () => 1, unregister: async () => {} }));
mock.module("ardia/net", () => ({
  message: event("message"), closed: event("closed"), close: () => {}, fetch: async () => ({}),
  websocket: async (url: string, options: any) => { dialled.push([url, options]); return { id: 1 }; },
  send: async (_id: number, data: string) => { sent.push(JSON.parse(data)); },
}));
mock.module("ardia/tabs", () => ({
  list: () => tabs.map((tab) => ({ ...tab })), active: () => tabs.find((tab) => tab.active) ?? null, activate: async () => {}, navigate: async () => {},
  close: async (id: string) => { closedTabs.push(id); tabs = tabs.filter((tab) => tab.id !== id); },
  open: async (url: string) => { const id = `opened-${tabs.length}`; tabs.push(tab(id, opens || url)); return id; },
  activeChanged: event("activeChanged"), closed: event("tabClosed"), updated: event("updated"),
}));
for (const [name, keys] of Object.entries({ fs: ["paths", "readText"], secrets: ["get"] })) mock.module(`ardia/${name}`, () => Object.fromEntries(keys.map((key) => [key, () => {}])));

const tab = (id: string, url: string, more: Partial<Tab> = {}): Tab => ({ id, url, title: id, favicon: null, active: false, private: false, loading: false, ...more });
const { helm } = await import("../ardia-plugin/src/store.ts");
const { agentsHold, handOver, startAgents, stopAgents } = await import("../ardia-plugin/src/agents.ts");
Object.assign(helm.link, { state: "live", rpc: async (method: string) => { if (method !== "browser.pairing") throw new Error(method); return { token: "secret-token" }; }, base: HELM, api: HELM });
startAgents();

const say = async (frame: object) => { hear.message!({ id: 1, data: JSON.stringify(frame) }); await Bun.sleep(5); };
let count = 0;
const ask = async (tabId: number, action: object = { kind: "snapshot_aria" }) => {
  const id = `r${++count}`;
  await say({ type: "action", request: { id, tabId, action } });
  return sent.find((frame) => frame.type === "action_result" && frame.result.requestId === id)?.result;
};
/** Hands the tab over as the person does, and gives helmd's number for it. */
const share = async (id: string): Promise<number> => { for (const one of tabs) one.active = one.id === id; await handOver(); return sent.findLast((frame) => frame.type === "delegate_tab").tab.tabId; };

beforeEach(async () => {
  await stopAgents();
  await say({ type: "auth_ok" });
  tabs = [tab("mine", "https://a.test/"), tab("other", "https://b.test/")];
  sent = []; commands = []; detached = []; shown = []; closedTabs = []; opens = ""; during = () => {};
});

test("the plugin dials the address helmd has for it, as Ardia, with the token helmd gave it", async () => {
  expect(dialled).toEqual([["ws://127.0.0.1:4242/ws/chrome-ext", {}]]);
  hear.closed!({ id: 1 });
  await Bun.sleep(1100); // it waits a second before it dials again
  expect(sent).toEqual([{ type: "hello", protocolVersion: 1, extensionVersion: "ardia-1", browser: "helm-ardia", token: "secret-token" }]);
  // Until helmd took the token, nothing it asks for is done.
  await say({ type: "open_tab", requestId: "early", url: "https://c.test/" });
  expect(tabs).toHaveLength(2);
  expect(sent).toHaveLength(1);
  await say({ type: "auth_ok" });
  await say({ type: "open_tab", requestId: "later", url: "https://c.test/" });
  expect(sent.at(-1)).toMatchObject({ type: "open_tab_result", requestId: "later", ok: true });
});

test("agents get only the tab that was handed over, until it is taken back", async () => {
  expect((await ask(1)).error).toBe("This tab is not shared with Helm.");
  const number = await share("mine");
  expect([agentsHold("mine"), agentsHold("other")]).toEqual([true, false]);
  expect(await ask(number)).toMatchObject({ ok: true, ariaSnapshot: "- text", url: "https://a.test/" });
  expect((await ask(number + 1)).error).toBe("This tab is not shared with Helm.");
  expect((await ask(String(number) as any)).error).toBe("This tab is not shared with Helm.");
  expect(new Set(commands.map(([id]) => id))).toEqual(new Set(["mine"]));
  await handOver();
  expect(sent.at(-1)).toMatchObject({ type: "revoke_tab", tabId: number });
  expect((await ask(number)).error).toBe("This tab is not shared with Helm.");
});

test("a private tab is never shared, and one that became private or left for a forbidden page is not touched", async () => {
  find("mine").private = true;
  await expect(share("mine")).rejects.toThrow("Private tabs");
  find("mine").private = false;
  const number = await share("mine");
  commands = [];
  find("mine").private = true;
  expect((await ask(number)).error).toContain("Private tabs");
  find("mine").private = false;
  for (const url of [`${HELM}/app/`, "file:///etc/passwd", "ardia://settings", "https://user:pw@a.test/"]) {
    find("mine").url = url;
    expect((await ask(number)).ok).toBe(false);
    // Neither the address nor the title leaves Ardia.
    hear.updated!(find("mine")); await Bun.sleep(1);
    expect(sent.findLast((frame) => frame.type === "delegate_tab").tab).toMatchObject({ url: "about:blank", title: "" });
  }
  expect(commands).toEqual([]);
});

test("a step stops at the next command when the page moves to Helm, or the person takes the tab back", async () => {
  const number = await share("mine");
  during = () => { find("mine").url = `${HELM}/app/`; };
  expect(await ask(number, { kind: "click", ref: "e1" })).toMatchObject({ ok: false, error: "Helm's own pages can't be used by an agent." });
  expect(commands.map(([, method]) => method)).toEqual(["Page.enable", "Runtime.evaluate"]);
  find("mine").url = "https://a.test/"; commands = [];
  during = () => { during = () => {}; void handOver(); };
  expect(await ask(number, { kind: "click", ref: "e1" })).toMatchObject({ ok: false, error: "This tab is not shared with Helm." });
  expect(commands.map(([, method]) => method)).toEqual(["Runtime.evaluate"]);
});

test("after Take over nothing touches the tab until the person lets agents go on", async () => {
  const number = await share("mine");
  await ask(number); commands = [];
  await say({ type: "human_takeover", tabId: number, initiatedBy: "agent", reason: "Sign in", active: true });
  expect(detached).toEqual(["mine"]);
  expect(shown).toEqual(["mine"]);
  expect((await ask(number)).error).toBe("Human takeover is active");
  // Only the person ends it, not helmd.
  await say({ type: "human_takeover", tabId: number, initiatedBy: "agent", reason: "Done", active: false });
  expect((await ask(number)).error).toBe("Human takeover is active");
  expect(commands).toEqual([]);
  await handOver();
  expect(sent.at(-1)).toMatchObject({ type: "human_takeover", tabId: number, initiatedBy: "human", active: false });
  expect((await ask(number)).ok).toBe(true);
});

test("Stop all takes every tab back and ends the DevTools sessions", async () => {
  const first = await share("mine"), second = await share("other");
  await ask(first); await ask(second);
  await say({ type: "stop_all" });
  expect(detached.sort()).toEqual(["mine", "other"]);
  for (const number of [first, second]) expect((await ask(number)).error).toBe("This tab is not shared with Helm.");
});

test("agents close only tabs they opened, and open only pages they may see", async () => {
  const mine = await share("mine");
  await say({ type: "close_tab", requestId: "a", tabId: mine });
  expect(sent.at(-1)).toMatchObject({ requestId: "a", ok: false, error: "Only tabs agents opened can be closed." });
  await say({ type: "open_tab", requestId: "b", url: "https://c.test/" });
  await say({ type: "close_tab", requestId: "c", tabId: sent.at(-1).tab.tabId });
  expect(sent.at(-1)).toMatchObject({ requestId: "c", ok: true });
  expect(closedTabs).toHaveLength(1);
  for (const url of [`${HELM}/app/`, "file:///etc/passwd", "javascript:alert(1)"]) {
    await say({ type: "open_tab", requestId: "d", url });
    expect(sent.at(-1)).toMatchObject({ requestId: "d", ok: false });
  }
  expect(tabs.map(({ id }) => id)).toEqual(["mine", "other"]);
  // One that ends up on Helm's page is closed again.
  opens = `${HELM}/app/`;
  await say({ type: "open_tab", requestId: "e", url: "https://redirects.test/" });
  expect(sent.at(-1)).toMatchObject({ requestId: "e", ok: false, error: "Helm's own pages can't be used by an agent." });
  expect(tabs.map(({ id }) => id)).toEqual(["mine", "other"]);
});
