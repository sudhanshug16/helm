// What this plugin asks for, and of whom, is pinned here: one address, one cookie, after the person's click.
import { beforeEach, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXTRACT, isSettings, isSlack, isThisComputer, parseWorkspaces } from "../ardia-plugin/src/slack-parse";

const src = join(import.meta.dir, "../ardia-plugin/src"), read = (name: string) => readFileSync(join(src, name), "utf8");
const BASE = "http://helm.localhost:4242", SETTINGS = `${BASE}/app/?popout=section:settings&bare=1`;
const TOKEN = `xoxc-${"a".repeat(24)}`, COOKIE = `xoxd-${"f".repeat(24)}`;
const config = (teams: object, lastActiveTeamId?: string) => JSON.stringify({ teams, lastActiveTeamId });
const ACME = config({ T0ACME: { id: "T0ACME", name: "Acme", domain: "acme", token: TOKEN } });

type Tab = { id: string; url: string; private: boolean; profile: string; asleep?: boolean };
let tabs: Tab[], onScreen: string, pages: Record<string, string | null>, cookies: object[], sent: [string, string, any][], opened: string[], shown: string[], rpc: [string, any][], fails: boolean;
const helm = { link: { state: "live", base: BASE, rpc: async (method: string, params: unknown) => { rpc.push([method, params]); if (fails) throw new Error(`bad ${JSON.stringify(params)}`); return {}; } } };
let held = new Set<string>();
mock.module("ardia/cdp", () => ({
  attach: async (id: string) => ({ session: id }), detach: async () => {},
  send: async (session: string, method: string, params: any) => { sent.push([session, method, params]); return { result: ({ "Page.getFrameTree": { frameTree: { frame: { id: "top" } } }, "Page.createIsolatedWorld": { executionContextId: 7 }, "Runtime.evaluate": { result: { value: pages[session] ?? null } }, "Network.getCookies": { cookies } } as any)[method] }; },
}));
mock.module("ardia/tabs", () => ({ list: () => tabs, active: () => tabs.find((tab) => tab.id === onScreen) ?? null, navigate: async (id: string) => { delete tabs.find((tab) => tab.id === id)!.asleep; }, open: async (url: string) => { opened.push(url); }, activate: async (id: string) => { shown.push(id); } }));
mock.module(join(src, "agents.ts"), () => ({ agentsHold: (id: string) => held.has(id) }));
mock.module(join(src, "store.ts"), () => ({ helm }));
const { connectSlack } = await import("../ardia-plugin/src/slack");

beforeEach(() => {
  tabs = [{ id: "settings", url: SETTINGS, private: false, profile: "me" }, { id: "slack", url: "https://app.slack.com/client/T0ACME", private: false, profile: "me" }];
  onScreen = "settings"; pages = { slack: ACME }; cookies = [{ name: "b", value: "x" }, { name: "d", value: COOKIE }];
  sent = []; opened = []; shown = []; rpc = []; fails = false; held = new Set(); helm.link.base = BASE; helm.link.state = "live";
});

test("connecting asks the Slack tab for one script and one address's cookies, nothing more, and tells the page names only", async () => {
  const answer = await connectSlack();
  expect(sent).toEqual([["slack", "Page.getFrameTree", {}], ["slack", "Page.createIsolatedWorld", { frameId: "top", worldName: "helm-slack" }], ["slack", "Runtime.evaluate", { expression: EXTRACT, contextId: 7, returnByValue: true }], ["slack", "Network.getCookies", { urls: ["https://app.slack.com/"] }]]);
  expect(rpc).toEqual([["slack.session.sync", { source: "browser", cookieD: COOKIE, workspaces: [{ teamId: "T0ACME", token: TOKEN, name: "Acme", domain: "acme" }] }]]);
  expect(answer).toEqual({ workspaces: [{ teamId: "T0ACME", name: "Acme", domain: "acme" }] });
});

test("nobody signed in: a Slack tab comes up and no cookie is read", async () => {
  pages = {}; expect(await connectSlack()).toEqual({ needSignin: true });
  expect(shown).toEqual(["slack"]); expect(sent.map(([, method]) => method)).not.toContain("Network.getCookies");
  tabs = tabs.slice(0, 1); expect(await connectSlack()).toEqual({ needSignin: true }); expect(opened).toEqual(["https://app.slack.com/"]);
  expect(rpc).toEqual([]);
});

test("only Slack's app in the same profile counts; private tabs and other sites are never touched", async () => {
  tabs = [{ id: "bank", url: "https://bank.example/", private: false, profile: "me" }, { id: "p", url: "https://app.slack.com/", private: true, profile: "me" }, { id: "work", url: "https://app.slack.com/", private: false, profile: "work" }, { id: "docs", url: "https://api.slack.com/methods", private: false, profile: "me" }, ...tabs];
  for (const id of ["bank", "p", "work", "docs"]) pages[id] = ACME;
  expect(await connectSlack()).toHaveProperty("workspaces");
  expect(new Set(sent.map(([session]) => session))).toEqual(new Set(["slack"]));
  // Slack's other pages are no place to sign in.
  tabs = tabs.filter((tab) => tab.id !== "slack"); expect(await connectSlack()).toEqual({ needSignin: true }); expect([opened, shown]).toEqual([["https://app.slack.com/"], []]);
});

test("a tab asleep since Ardia started is woken, not taken for signed out", async () => {
  tabs[1]!.asleep = true; expect(await connectSlack()).toHaveProperty("workspaces");
});

test("the workspace used last comes first, since agents get that one when they name none", () => {
  const two = { T1: { id: "T1", token: TOKEN }, T2: { id: "T2", token: TOKEN } };
  expect(parseWorkspaces(config(two, "T2")).map((item) => item.teamId)).toEqual(["T2", "T1"]);
});

test("only the Settings page on screen, never one an agent holds, and only this computer's helmd", async () => {
  held = new Set(["settings"]); expect(await connectSlack()).toHaveProperty("error");
  held = new Set(); onScreen = "slack"; expect(await connectSlack()).toHaveProperty("error");
  onScreen = "settings"; tabs[0]!.url = `${BASE}/app/?popout=section:agents&bare=1`; expect(await connectSlack()).toHaveProperty("error");
  helm.link.base = "https://pod.tail.ts.net"; tabs[0]!.url = SETTINGS.replace(BASE, helm.link.base); expect(await connectSlack()).toHaveProperty("error");
  expect([sent, rpc]).toEqual([[], []]);
});

test("a failure never quotes what was sent", async () => {
  fails = true; const answer = JSON.stringify(await connectSlack());
  expect(answer).toContain("error"); expect(answer).not.toMatch(/xox[cd]-/);
});

test("the script gives nothing outside Slack's app, and addresses can't be dressed up", () => {
  const run = (address: string) => new Function("location", "localStorage", `return ${EXTRACT}`)(new URL(address), { getItem: () => "{}" });
  expect([isSlack("https://app.slack.com/client/T1"), run("https://app.slack.com/")]).toEqual([true, "{}"]);
  for (const url of ["http://app.slack.com/", "https://api.slack.com/", "https://app.slack.com.evil.test/", "https://appxslack.com/"]) { expect(isSlack(url)).toBe(false); expect(run(url)).toBeNull(); }
  for (const url of ["https://app.slack.com@evil.test/", "https://evil.test/https://app.slack.com/", "https://app.slack.com:8443/x"]) expect(isSlack(url)).toBe(false);
  expect(["https://pod.tail.ts.net", "http://127.0.0.1.evil.test:4242", BASE].map(isThisComputer)).toEqual([false, false, true]);
  expect([isSettings("http://localhost:4242/app/?popout=section:settings", BASE), isSettings(SETTINGS, BASE)]).toEqual([false, true]);
});

test("junk from the page is no workspace", () => {
  for (const junk of [null, "x", config({ T1: { id: "T1" } }), config({ T1: { id: "T1", token: "xoxb-aaaaaaaaaaaa" } }), config({ t: { id: "../x", token: TOKEN } })]) expect(parseWorkspaces(junk)).toEqual([]);
});

test("addresses are read without URL, which the plugin runtime does not have in full", () => { expect(read("slack.ts") + read("slack-parse.ts")).not.toMatch(/new URL\(/); });

test("no other DevTools call reads cookies or storage, and no step can name a method of its own", () => {
  const files = readdirSync(src, { recursive: true }).map(String).filter((name) => /\.tsx?$/.test(name));
  expect(files.filter((name) => /["']ardia\/cdp["']/.test(read(name))).sort()).toEqual(["agents.ts", "search.ts", "silent.ts", "slack.ts"]);
  // Search asks a page to print, and nothing else.
  expect(read("search.ts").match(/\bsend\(.*/g)).toEqual(['send(session, "Runtime.evaluate", { expression: "setTimeout(() => print())" }).catch(() => {}).then(() => detach(session)).catch(() => {});']);
  // Silent notifications run one of two fixed scripts in a page, and take nothing back.
  expect(read("silent.ts").match(/\bsend\(.*/g)).toEqual(['send(session, "Runtime.evaluate", { expression: isSilent(siteOf(tab.url)) ? SILENT_PAGE : LOUD_PAGE }, null); } finally { await detach(session); }']);
  const secret = /["'`](Network|Storage|DOMStorage|IndexedDB|CacheStorage|Fetch|Target)\.\w+/;
  expect(files.filter((name) => secret.test(read(name)))).toEqual(["slack.ts"]);
  // Every method is written out where it is used.
  const methods = (name: string) => [...read(name).matchAll(/\b(?:cdp|undo)(?:<[^>]*>)?\(([^,)]*)/g)].map((found) => found[1]!.trim());
  expect(methods("slack.ts")).toEqual(['"Page.getFrameTree"', '"Page.createIsolatedWorld"', '"Runtime.evaluate"', '"Network.getCookies"']);
  const steps = methods("agent-actions.ts"); expect(steps.length).toBeGreaterThan(8);
  expect([...new Set(steps)].sort()).toEqual(["Emulation.clearDeviceMetricsOverride", "Emulation.setDeviceMetricsOverride", "Input.dispatchKeyEvent", "Input.dispatchMouseEvent", "Input.insertText", "Page.getLayoutMetrics", "Page.getNavigationHistory", "Page.handleJavaScriptDialog", "Page.navigate", "Page.navigateToHistoryEntry", "Page.reload", "Runtime.evaluate"].map((name) => `"${name}"`));
  expect([...read("agents.ts").matchAll(/cdpSend\([^,]*,\s*([^,]*)/g)].map((found) => found[1])).toEqual(['"Page.enable"', "method", "method"]);
  expect(read("agent-actions.ts")).not.toMatch(/document\.cookie|localStorage|sessionStorage|indexedDB/);
});

test("every signed-in workspace with its address; malformed, foreign and double ones are left out", () => {
  const acme = { id: "T0ACME", name: "Acme", domain: "acme", url: "https://acme.slack.com/", token: TOKEN, user_id: "U1" }, other = `xoxc-${"b".repeat(24)}`;
  expect(parseWorkspaces(config({ T0ACME: acme, T0BETA: { id: "T0BETA", name: "Beta", token: other } }, "T0BETA"))).toEqual([
    { teamId: "T0BETA", name: "Beta", token: other }, { teamId: "T0ACME", name: "Acme", domain: "acme", url: "https://acme.slack.com/", token: TOKEN },
  ]);
  expect(parseWorkspaces(config({
    T0ACME: { id: "T0ACME", name: "Acme", token: TOKEN }, T0DUPE: { id: "T0ACME", name: "Duplicate", token: other }, T0BOT: { id: "T0BOT", token: "xoxb-123-456-bot" },
    T0NONE: { id: "T0NONE", name: "Signed out" }, T0SHORT: { id: "T0SHORT", token: "xoxc-1" }, "bad id": { token: other }, T0JUNK: "not an object",
  }))).toEqual([{ teamId: "T0ACME", name: "Acme", token: TOKEN }]);
  for (const nothing of [null, undefined, "", "{", "[]", "{\"teams\":[]}", "{\"teams\":null}", "42"]) expect(parseWorkspaces(nothing)).toEqual([]);
  expect(isSlack(undefined)).toBe(false);
  expect(/^[\x00-\x7f]*$/.test(EXTRACT)).toBe(true);
  expect(EXTRACT).toContain('localStorage.getItem("localConfig_v2")');
});
