/** Joining a Hub in Settings, what the company set up, and the QR code for a phone. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { HubConfigSchema, HubMasterTemplateSchema, helmJoinUri, type HubStatus } from "@helm/protocol";
import { deepLinkFromArgv, normalizeDeepLink } from "../../electron/deep-links";
import { AddDevicePanel, companyItems, JoinHubPanel } from "../components/HubJoin";
import { useBrowserTab } from "../lib/browser-tab";
import { hubAutomationsApi, type CallSystemFn } from "../lib/helm-client";
import { useHelmStore } from "../store/useHelmStore";
import { button, click, installDom, type, type Field, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

storeHarness();
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); }, 30_000);
afterEach(() => dom.cleanup());
afterAll(() => dom.restore());

const LINK = "https://hub.acme.test/join/inviteToken_0123";
const status = (over: Partial<HubStatus> = {}): HubStatus => ({
  configured: false, connected: false, url: "", identity: null, lastSyncAt: null, lastEventPollAt: null, queuedEventsProcessed: 0, error: null, config: HubConfigSchema.parse({}), ...over,
});
const identity = {
  userId: "usr_1", email: "sam@acme.test", name: "Sam", role: "member" as const, gitUserRepoUrl: "", gitOrgRepoUrl: "", allowedProviders: [],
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
const invite = { hubName: "Acme", name: "Sam", email: "sam@acme.test", expiresAt: "2099-01-01T00:00:00.000Z", hubUrl: "https://hub.acme.test" };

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
    expect(calls.at(-1)).toEqual(["hub.join", { link: LINK }]);
    expect(got).toEqual([joined]);
    expect(useHelmStore.getState().hubJoinLink).toBeUndefined();
  });

  test("on a computer that is on another Hub it says what it leaves, and Cancel keeps everything", async () => {
    const { api, calls } = fakeApi({ "hub.invite": invite });
    const on = status({ configured: true, connected: true, url: "https://old.example", identity: { ...identity, email: "sam@home.example" } });
    useHelmStore.setState({ hubJoinLink: LINK });
    const { container } = await dom.mount(<JoinHubPanel api={api} status={on} onJoined={() => {}} />);
    expect(container.textContent).toContain("This computer leaves old.example, where you are sam@home.example. Everything in this Helm goes to sam@acme.test.");
    await click(button(container, "Cancel"));
    expect(container.textContent).toBe("");
    expect(calls.map(([method]) => method)).toEqual(["hub.invite"]);
  });

  test("of someone else at the same address never looks harmless, and one of the same person says nothing", async () => {
    const http = "http://hub.acme.test";
    const { api } = fakeApi({ "hub.invite": { ...invite, hubUrl: http, email: "bob@acme.test" } });
    const on = status({ configured: true, connected: true, url: invite.hubUrl, identity });
    useHelmStore.setState({ hubJoinLink: LINK });
    const { container } = await dom.mount(<JoinHubPanel api={api} status={on} onJoined={() => {}} />);
    expect(container.textContent).toContain("where you are sam@acme.test. Everything in this Helm goes to bob@acme.test.");
    await dom.cleanup();
    useHelmStore.setState({ hubJoinLink: LINK });
    const own = await dom.mount(<JoinHubPanel api={fakeApi({ "hub.invite": { ...invite, email: "Sam@acme.test" } }).api} status={on} onJoined={() => {}} />);
    expect(own.container.textContent).toContain("Join Acme");
    expect(own.container.textContent).not.toContain("Everything in this Helm goes to");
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

  test("can be pasted, and a dead one says so", async () => {
    const { api } = fakeApi({ "hub.invite": new Error("This link no longer works. Ask for a new one.") });
    const { container } = await dom.mount(<JoinHubPanel api={api} status={status()} onJoined={() => {}} />);
    await type(container.querySelector<Field>('input[name="hubInviteLink"]')!, LINK);
    await click(button(container, "Continue"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("This link no longer works. Ask for a new one.");
  });
});

test("the QR code holds the link and leaves when the link ends", async () => {
  const url = "https://hub.acme.test/join/device/deviceToken_0123";
  const { api, calls } = fakeApi({ "hub.deviceLink": { url, expiresAt: new Date(Date.now() + 400).toISOString() } });
  const { container } = await dom.mount(<AddDevicePanel api={api} />);
  expect(calls).toEqual([]);
  await click(button(container, "Show QR code"));
  const code = container.querySelector('svg[aria-label="QR code"]')!;
  // 25 modules and more, plus four white ones on each side.
  expect(Number(code.getAttribute("viewBox")!.split(" ")[2])).toBeGreaterThanOrEqual(33);
  expect(code.querySelector("path")!.getAttribute("d")).toStartWith("M4 4h1v1h-1z");
  await act(() => Bun.sleep(600));
  expect(container.querySelector('svg[aria-label="QR code"]')).toBeNull();
  expect(button(container, "Show QR code")).toBeDefined();
});

describe("what the company set up", () => {
  const template = HubMasterTemplateSchema.parse({
    habits: [{ id: "a", text: "One" }, { id: "b", text: "Two" }], memory: { workingBlocks: [{ id: "g", title: "guide:release", content: "x" }, { id: "n", title: "Glossary", content: "x" }] },
  });
  const region = { region: "ap-south-1", label: "Mumbai", availableSlots: 3 };

  test("names agents, habits, skills and the container", () => {
    const items = companyItems({ agents: ["Claude Team", "Codex"], template, appliedVersion: "1.0.0", status: status({ identity: { ...identity, cloudPod: null, availableRegions: [region] as never } }) });
    expect(items.map(({ title, done }) => [title, done])).toEqual([["Claude Team, Codex", true], ["2 habits and 1 skill", true], ["Your always-on container", false]]);
    expect(items[2]!.detail).toBe("Starts by itself");
  });

  test("leaves out what the company does not have", () => {
    expect(companyItems({ agents: [], template: null, appliedVersion: null, status: status({ identity: { ...identity, cloudPod: null, availableRegions: [] } }) })).toEqual([]);
  });
});
