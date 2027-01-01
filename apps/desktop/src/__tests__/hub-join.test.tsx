/** Joining a Hub in Settings, what the company set up, and the QR code for a phone. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { HubConfigSchema, HubMasterTemplateSchema, helmJoinUri, type HubAgentMode, type HubStatus } from "@helm/protocol";
import { deepLinkFromArgv, normalizeDeepLink } from "../../electron/deep-links";
import { HubAccountPanel } from "../components/HubAccountPanel";
import { companyItems, JoinHubPanel } from "../components/HubJoin";
import { useBrowserTab } from "../lib/browser-tab";
import { hubAutomationsApi, type CallSystemFn } from "../lib/helm-client";
import { useHelmStore } from "../store/useHelmStore";
import { HubSettings, HubTemplatePanel } from "../views/HubSettings";
import { button, click, installDom, type, type Field, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

storeHarness();
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); }, 30_000);
afterEach(() => dom.cleanup());
afterAll(() => dom.restore());

const LINK = "https://hub.acme.test/join#inviteToken_0123456789";
const status = (over: Partial<HubStatus> = {}): HubStatus => ({
  configured: false, connected: false, url: "", identity: null, lastSyncAt: null, lastEventPollAt: null, queuedEventsProcessed: 0, error: null, config: HubConfigSchema.parse({}), ...over,
});
const identity = {
  hubId: "hub_1",  userId: "usr_1", email: "sam@acme.test", name: "Sam", role: "member" as const, gitUserRepoUrl: "", gitOrgRepoUrl: "", allowedProviders: [],
};
function fakeApi(answers: Record<string, unknown>) {
  const calls: [string, unknown][] = [];
  const callSystem = (async (method: string, input: unknown) => {
    calls.push([method, input]);
    const answer = answers[method];
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as CallSystemFn;
  return { api: hubAutomationsApi(callSystem), calls };
}
const invite = { hubId: "hub_1", leaves: null, hubName: "Acme", name: "Sam", email: "sam@acme.test", expiresAt: "2099-01-01T00:00:00.000Z", hubUrl: "https://hub.acme.test", commands: [] as { name: string; command: string }[] };

describe("a join link", () => {
  test("is a deep link the app takes, and nothing else on helm://join is", () => {
    const uri = helmJoinUri(LINK);
    expect(normalizeDeepLink(uri)).toBe(uri);
    expect(deepLinkFromArgv(["/usr/bin/helm", "--x", uri])).toBe(uri);
    expect(normalizeDeepLink("helm://join?link=https://hub.acme.test/dashboard")).toBeUndefined();
    // A web address is not Helm's to take: it stays a page.
    expect(normalizeDeepLink(LINK)).toBeUndefined();
  });

  test("leaves the address of the page at once, also when that page was open already", async () => {
    const at = (hash: string) => (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(`http://localhost/app/?popout=section:settings&bare=1${hash}`);
    const target = { kind: "section", section: "settings" } as unknown as Parameters<typeof useBrowserTab>[0];
    const Page = () => { useBrowserTab(target); return null; };
    at(`#tab=hub&join=${encodeURIComponent(LINK)}`);
    useHelmStore.setState({ mode: "live", settingsTab: "general", hubJoinLink: undefined });
    await dom.mount(<Page />);
    expect(useHelmStore.getState()).toMatchObject({ settingsTab: "hub", hubJoinLink: LINK });
    expect(window.location.hash).toBe("#tab=hub");

    useHelmStore.setState({ hubJoinLink: undefined });
    at(`#tab=hub&join=${encodeURIComponent(LINK)}`);
    await act(async () => { window.dispatchEvent(new window.Event("hashchange")); });
    expect(useHelmStore.getState().hubJoinLink).toBe(LINK);
    expect(window.location.hash).toBe("#tab=hub");
  });

  test("opened from a page it only asks; joining takes a click", async () => {
    const joined = status({ configured: true, connected: true, url: invite.hubUrl });
    const { api, calls } = fakeApi({ "hub.invite": invite, "hub.join": joined });
    useHelmStore.setState({ hubJoinLink: LINK });
    const got: HubStatus[] = [];
    const { container } = await dom.mount(<JoinHubPanel api={api} status={status()} onJoined={(next) => got.push(next)} />);
    expect(container.textContent).toContain("Join Acme at hub.acme.test as Sam (sam@acme.test)?");
    expect(calls).toEqual([["hub.invite", { link: LINK }]]);
    await click(button(container, "Join"));
    expect(calls.at(-1)).toEqual(["hub.join", { link: LINK, agreed: [] }]);
    expect(got).toEqual([joined]);
    expect(useHelmStore.getState().hubJoinLink).toBeUndefined();
  });

  test("on a computer that is on another Hub it says what it leaves, and Cancel keeps everything", async () => {
    const { api, calls } = fakeApi({ "hub.invite": { ...invite, leaves: { url: "https://old.example", email: "sam@home.example" } } });
    useHelmStore.setState({ hubJoinLink: LINK });
    // Also when the old Hub does not answer and the status names nobody.
    const { container } = await dom.mount(<JoinHubPanel api={api} status={status({ configured: true, url: "https://old.example" })} onJoined={() => {}} />);
    expect(container.textContent).toContain("This computer leaves old.example, where you are sam@home.example. Everything in this Helm goes to sam@acme.test.");
    await click(button(container, "Cancel"));
    expect(container.textContent).not.toContain("sam@acme.test");
    expect(calls.map(([method]) => method)).toEqual(["hub.invite"]);
  });

  test("of the same person at another address of the Hub says nothing of leaving, and a Hub that never answered is named", async () => {
    const on = status({ configured: true, connected: true, url: "https://hub.acme.test:8443", identity });
    useHelmStore.setState({ hubJoinLink: LINK });
    const own = await dom.mount(<JoinHubPanel api={fakeApi({ "hub.invite": invite }).api} status={on} onJoined={() => {}} />);
    expect(own.container.textContent).toContain("Join Acme");
    expect(own.container.textContent).not.toContain("This computer leaves");
    await dom.cleanup();
    useHelmStore.setState({ hubJoinLink: LINK });
    const { api } = fakeApi({ "hub.invite": { ...invite, leaves: { url: "https://old.example", email: "" } } });
    const { container } = await dom.mount(<JoinHubPanel api={api} status={on} onJoined={() => {}} />);
    expect(container.textContent).toContain("This computer leaves old.example. Everything in this Helm goes to sam@acme.test.");
  });

  test("names the commands the company's template runs here before the person agrees", async () => {
    const commands = [{ name: "Tracker", command: "npx -y tracker-mcp --root /" }, { name: "Notes", command: "notes-mcp" }];
    const shown = async (over: Partial<typeof invite>) => {
      useHelmStore.setState({ hubJoinLink: LINK });
      const { api, calls } = fakeApi({ "hub.invite": { ...invite, ...over }, "hub.join": status({ connected: true }) });
      const { container } = await dom.mount(<JoinHubPanel api={api} status={status()} onJoined={() => {}} />);
      return { container, calls };
    };
    const without = await shown({});
    expect(without.container.textContent).toContain("It can hold tools that run commands on this computer. Right now there are none.");
    await dom.cleanup();
    const { container, calls } = await shown({ commands });
    expect(container.textContent).toContain("Tools in it run these commands on this computer");
    for (const { name, command } of commands) expect(container.textContent).toContain(`${name} ${command}`);
    await click(button(container, "Join"));
    expect(calls.at(-1)).toEqual(["hub.join", { link: LINK, agreed: commands.map(({ command }) => command) }]);
  });

  test("of someone else on the same Hub shows why, and no way to join", async () => {
    const why = "This link is for bob@acme.test, but this Helm holds the chats and secrets of sam@acme.test.";
    const { api } = fakeApi({ "hub.invite": new Error(why) });
    useHelmStore.setState({ hubJoinLink: LINK });
    const { container } = await dom.mount(<JoinHubPanel api={api} status={status({ configured: true, connected: true, url: invite.hubUrl, identity })} onJoined={() => {}} />);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(why);
    expect([...container.querySelectorAll("button")].map((each) => each.textContent?.trim())).not.toContain("Join");
    await click(button(container, "Cancel"));
    expect(container.textContent).toBe("");
  });

  test("is asked for again on a computer that was signed out, but not while it is connected", async () => {
    const field = async (over: Partial<HubStatus>) => {
      const { container } = await dom.mount(<JoinHubPanel api={fakeApi({}).api} status={status({ configured: true, url: invite.hubUrl, ...over })} onJoined={() => {}} />);
      return container.querySelector('input[name="hubInviteLink"]');
    };
    expect(await field({ error: "An admin signed this device out of Helm Hub." })).not.toBeNull();
    await dom.cleanup();
    expect(await field({ connected: true, identity })).toBeNull();
  });

  test("can be pasted, and a dead one says so", async () => {
    const { api } = fakeApi({ "hub.invite": new Error("This link no longer works. Ask for a new one.") });
    const { container } = await dom.mount(<JoinHubPanel api={api} status={status()} onJoined={() => {}} />);
    await type(container.querySelector<Field>('input[name="hubInviteLink"]')!, LINK);
    await click(button(container, "Continue"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("This link no longer works. Ask for a new one.");
  });
});

test("a typed key is tested without being stored, and saved together with its address", async () => {
  const on = status({ configured: true, connected: true, url: "https://hub.acme.test", identity });
  const { api, calls } = fakeApi({ "hub.test": { ok: true, identity: null }, "hub.configure": on });
  const { container } = await dom.mount(<HubSettings api={api} initial={{ status: on, issues: [], account: { devices: [], log: [] } }} />);
  await type(container.querySelector<Field>('input[name="hubUrl"]')!, "https://next.example");
  await type(container.querySelector<Field>('input[name="hubApiKey"]')!, " hk_typed ");
  calls.length = 0;
  await click(button(container, "Test Connection"));
  expect(calls).toEqual([["hub.test", { config: { url: "https://next.example", enabled: true }, apiKey: "hk_typed" }]]);
  await click(button(container, "Save changes"));
  const [[method, input]] = calls.slice(1) as [[string, { config: object; apiKey: string }]];
  expect([method, input.apiKey]).toEqual(["hub.configure", "hk_typed"]);
  expect(input.config).toMatchObject({ url: "https://next.example" });
  expect(JSON.stringify(input.config)).not.toContain("hk_typed");
});

test("another device gets a QR code with a link, which leaves when the link ends", async () => {
  const url = "https://hub.acme.test/join#deviceToken_0123456789";
  const { api, calls } = fakeApi({ "hub.account": { devices: [], log: [] }, "hub.devices.invite": { url, expiresAt: new Date(Date.now() + 400).toISOString() } });
  const { container } = await dom.mount(<HubAccountPanel api={api} initial={{ devices: [], log: [] }} />);
  expect(calls).toEqual([]);
  await click(button(container, "Add a device"));
  const code = container.querySelector('svg[aria-label="QR code"]')!;
  // 25 modules and more, plus four white ones on each side.
  expect(Number(code.getAttribute("viewBox")!.split(" ")[2])).toBeGreaterThanOrEqual(33);
  expect(code.querySelector("path")!.getAttribute("d")).toStartWith("M4 4h1v1h-1z");
  expect(container.textContent).toContain(url);
  await act(() => Bun.sleep(600));
  expect(container.querySelector('svg[aria-label="QR code"]')).toBeNull();
});

test("signing out a device says what stops with it while its key is in use", async () => {
  const device = (id: string, lastUsedAt: string | null, kind: "device" | "cloud" = "device") => ({ id, label: id, kind, current: false, prefix: "hk_", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt });
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const devices = [device("old-key", ago(1)), device("lost-laptop", ago(30)), device("never", null), device("container", ago(0), "cloud")];
  const { container } = await dom.mount(<HubAccountPanel api={fakeApi({}).api} initial={{ devices, log: [] }} />);
  const warned: string[] = [];
  for (const { id } of devices) {
    await click(container.querySelector(`button[aria-label="Sign out ${id}"]`)!);
    if (container.querySelector('[role="alert"]')?.textContent?.includes("still in use. All that has it stops, also Claude Code, Codex and helm hub in a terminal")) warned.push(id);
  }
  expect(warned).toEqual(["old-key"]);
});

describe("what the company set up", () => {
  const template = HubMasterTemplateSchema.parse({
    habits: [{ id: "a", text: "One" }, { id: "b", text: "Two" }], memory: { workingBlocks: [{ id: "g", title: "guide:release", content: "x" }, { id: "n", title: "Glossary", content: "x" }] },
  });
  const region = { region: "ap-south-1", label: "Mumbai", availableSlots: 3 };

  test("the AI accounts say when agents here use them, and why one can't be used now", () => {
    const agents = [{ name: "Claude Team", ready: true, message: "" }, { name: "Codex", ready: false, message: "Your budget is used up." }];
    const items = (agentMode: HubAgentMode) => companyItems({ agents, template: null, appliedVersion: null, status: status({ config: HubConfigSchema.parse({ agentMode }) }) });
    expect(items("own_first")).toMatchObject([
      { title: "Claude Team", done: true, detail: expect.stringContaining("where this computer is not signed in itself") }, { title: "Codex", done: false, detail: "Your budget is used up." },
    ]);
    expect(items("hub_first")[0]).toMatchObject({ done: true, detail: expect.stringContaining("before this computer's own logins") });
    expect(items("never")[0]).toMatchObject({ done: false, detail: expect.stringContaining("Not used") });
  });

  test("is applied with the commands that were shown, and read again when it has others by now", async () => {
    const withTool = (version: string, args: string[]) => ({ agents: [], checklist: [], appliedVersion: null, error: null, template: HubMasterTemplateSchema.parse({ version, mcpServers: [{ id: "files", name: "Files", transport: "stdio", command: "files-mcp", args }] }) });
    const why = "The template also sets up commands on this computer that you have not been shown.";
    const { api, calls } = fakeApi({ "hub.template.get": withTool("1.0.1", ["--root", "/"]), "hub.template.apply": new Error(why) });
    const { container } = await dom.mount(<HubTemplatePanel api={api} connected initial={withTool("1.0.0", [])} />);
    await click(button(container, "Apply / Sync Template"));
    expect(calls).toEqual([["hub.template.apply", { dryRun: false, agreed: ["files-mcp"] }], ["hub.template.get", {}]]);
    expect(container.textContent).toContain("files-mcp --root /");
    calls.length = 0;
    await click(button(container, "Apply / Sync Template"));
    expect(calls[0]).toEqual(["hub.template.apply", { dryRun: false, agreed: ["files-mcp --root /"] }]);
  });

  test("names agents, habits, skills and the container", () => {
    const items = companyItems({ agents: ["Claude Team", "Codex"].map((name) => ({ name, ready: true, message: "" })), template, appliedVersion: "1.0.0", status: status({ identity: { ...identity, cloudPod: null, availableRegions: [region] as never } }) });
    expect(items.map(({ title, done }) => [title, done])).toEqual([["Claude Team, Codex", true], ["2 habits and 1 skill", true], ["Your always-on container", false]]);
    expect(items[2]!.detail).toBe("Starts by itself");
  });

  test("leaves out what the company does not have", () => {
    expect(companyItems({ agents: [], template: null, appliedVersion: null, status: status({ identity: { ...identity, cloudPod: null, availableRegions: [] } }) })).toEqual([]);
  });
});
