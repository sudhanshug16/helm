import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { DictationConfig } from "@helm/protocol";
import { SlackWorkspacePanel } from "../components/SlackWorkspacePanel";
import { useDeveloperMode } from "../lib/dev-mode";
import { useHelmApp } from "../lib/helm-app";
import { useHelmStore } from "../store/useHelmStore";
import { ClipsView } from "../views/ClipsView";
import { DictationSettings } from "../views/DictationSettings";
import { GeneralSettings } from "../views/SettingsGeneral";
import { SettingsLayout } from "../views/SettingsView";
import { SystemUpdates } from "../views/SystemUpdates";
import { installDom, type TestDom } from "./helpers/dom";

let dom: TestDom, asked: [string, any][], answers: Record<string, unknown>, rpc: [string, any][];
const original = useHelmStore.getState().callSystem, realFetch = globalThis.fetch;
beforeAll(async () => {
  dom = await installDom();
  (window as any).happyDOM.setURL("http://localhost/app/?popout=section:settings&bare=1");
  // The plugin's part: it hands the page the key.
  window.addEventListener("message", (event) => { if (event.data === "helm-app-key?") window.dispatchEvent(new (window as any).MessageEvent("message", { data: { helmAppKey: "k" }, origin: window.location.origin, source: window })); });
});
beforeEach(() => {
  asked = []; rpc = [];
  answers = { "recordings.list": [], "microphone.get": { devices: [], setups: [] }, "dictation.sync": null, "dictation.hotkey": { shortcut: "RightOption", state: "on" }, "hotkeys.pause": null,
    "pointAsk.get": { config: { enabled: true, shortcut: "Command+J" }, registration: null }, "telemetry.get": { configured: true, enabled: true, active: true } };
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body);
    asked.push([method, params]);
    return method in answers ? Response.json({ result: answers[method] }) : Response.json({ error: "Unknown call." }, { status: 400 });
  }) as never;
  useHelmApp.setState({ state: "ready", status: { version: "1", platform: "darwin" } });
  const config = DictationConfig.parse({ enabled: true });
  useHelmStore.setState({ notices: [], callSystem: (async (method: string, params: any) => {
    rpc.push([method, params]);
    if (method === "dictation.get") return { config, status: null, history: [] };
    if (method === "dictation.set") return { config: { ...config, ...params.config }, status: null };
    if (method === "slack.session.status") return { connected: true, source: "browser", cookiePresent: true, workspaces: [{ teamId: "T1", name: "Acme" }] };
    if (method === "clips.list") return { clips: [] };
    return {};
  }) as never });
});
afterEach(async () => { await dom.cleanup(); useHelmApp.setState({ state: "checking", status: undefined }); useDeveloperMode.getState().setDeveloperMode(false); });
afterAll(async () => { useHelmStore.setState({ callSystem: original }); globalThis.fetch = realFetch; await dom.restore(); });

const settle = () => act(async () => { await Bun.sleep(30); });
const names = () => asked.map(([method]) => method);
const button = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].find((node) => node.textContent?.includes(text));
const click = (node: Element | undefined | null) => act(async () => { (node as HTMLElement).click(); await Bun.sleep(30); });

test("dictation: every change reaches the app, a recorded hotkey pauses the live ones, and nothing false is offered", async () => {
  const { container, unmount } = await dom.mount(<DictationSettings />);
  await settle();
  expect(container.textContent).not.toContain("Share navigation context");
  expect(container.textContent).not.toContain("Test Dictation");
  asked = [];
  await click([...container.querySelectorAll("label")].find((node) => node.textContent?.includes("Restore clipboard"))?.querySelector("input") ?? undefined);
  expect(rpc.some(([method]) => method === "dictation.set")).toBe(true);
  expect(names()).toEqual(["dictation.sync", "dictation.hotkey"]);
  asked = [];
  await click(container.querySelector("[data-shortcut-capture]"));
  expect(asked.filter(([method]) => method !== "dictation.hotkey")).toEqual([["hotkeys.pause", { on: true }]]);
  await unmount(); await settle();
  expect(asked.at(-1)).toEqual(["hotkeys.pause", { on: false }]);
});

test("the hotkey shown is the app's own, not this browser's, and says what it needs until it works", async () => {
  answers["dictation.hotkey"] = { shortcut: "RightOption", state: "permission", error: "macOS doesn't let Helm hear this key yet." };
  const { container } = await dom.mount(<DictationSettings />);
  await settle();
  // The app runs on a Mac; nothing was chosen, and helmd and this page may be anywhere.
  expect(container.querySelector("[data-shortcut-recorder]")?.textContent).toContain("Right Option");
  expect(container.querySelector("[data-shortcut-error]")?.textContent).toContain("doesn't let Helm hear this key yet");
  expect(button(container, "Permissions")).toBeTruthy();
  // Pressing a new one and giving up: the key still doesn't work, and that still shows.
  await click(container.querySelector("[data-shortcut-capture]"));
  await act(async () => { container.querySelector("[data-shortcut-capture]")!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })); await Bun.sleep(30); });
  expect(container.querySelector("[data-shortcut-error]")?.textContent).toContain("doesn't let Helm hear this key yet");
  answers["dictation.hotkey"] = { shortcut: "RightOption", state: "on" };
  await act(async () => { await Bun.sleep(2100); });
  expect(container.querySelector("[data-shortcut-error]")).toBeNull();
});

test("failed recordings and the microphone come from the app", async () => {
  answers["recordings.list"] = [{ id: "r1", createdAt: new Date().toISOString(), durationMs: 4000, status: "failed", error: "No network" }];
  answers["microphone.get"] = { devices: [{ deviceId: "a", label: "Desk Mic" }], setups: [], chosen: { label: "Headset" } };
  answers["microphone.set"] = { devices: [{ deviceId: "a", label: "Desk Mic" }], setups: [], chosen: { label: "Desk Mic", deviceId: "a" } };
  answers["recordings.retry"] = { ok: true };
  const { container } = await dom.mount(<DictationSettings />);
  await settle();
  expect(container.textContent).toContain("No network");
  const select = container.querySelector<HTMLSelectElement>('[aria-label="Microphone for dictation"]')!;
  expect(select.textContent).toContain("Headset (not connected)");
  answers["recordings.list"] = [{ ...(answers["recordings.list"] as object[])[0], busy: true }];
  await click(button(container, "Retry"));
  expect(asked).toContainEqual(["recordings.retry", { id: "r1" }]);
  expect(container.textContent).toContain("Transcribing…");
});

test("a microphone gets a name in the same place, and can be chosen and removed by it", async () => {
  const devices = [{ deviceId: "a", label: "Desk Mic" }], home = { devices, setups: [{ id: "h", name: "Home", label: "Desk Mic" }], chosen: { label: "Desk Mic", deviceId: "a", setup: "h" } };
  answers["microphone.get"] = { devices, setups: [], chosen: { label: "Desk Mic", deviceId: "a" } };
  answers["microphone.name"] = home;
  answers["microphone.forget"] = answers["microphone.get"];
  const { container } = await dom.mount(<DictationSettings />);
  await settle();
  await click(button(container, "Give it a name…"));
  const input = container.querySelector<HTMLInputElement>('[aria-label="Name for this microphone"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor((window as any).HTMLInputElement.prototype, "value")!.set!.call(input, "Home"); input.dispatchEvent(new (window as any).Event("input", { bubbles: true })); await Bun.sleep(10); });
  await act(async () => { input.form!.dispatchEvent(new (window as any).Event("submit", { bubbles: true, cancelable: true })); await Bun.sleep(30); });
  expect(asked).toContainEqual(["microphone.name", { name: "Home", deviceId: "a" }]);
  expect(container.querySelector<HTMLSelectElement>('[aria-label="Microphone for dictation"]')!.value).toBe("setup:h");
  await click(button(container, "Remove “Home”"));
  expect(asked).toContainEqual(["microphone.forget", { setup: "h" }]);
});

test("general: no window switch; crash reporting and diagnostics work through the app", async () => {
  useDeveloperMode.getState().setDeveloperMode(true);
  answers["telemetry.set"] = { configured: true, enabled: false, active: false };
  const { container } = await dom.mount(<GeneralSettings />);
  await settle();
  expect(container.textContent).not.toMatch(/Helm's window|instead of/);
  expect(container.textContent).toContain("Copy diagnostics");
  expect(container.textContent).not.toContain("Open logs folder");
  await click(container.querySelector('input[name="crash-reporting"]'));
  expect(asked).toContainEqual(["telemetry.set", { enabled: false }]);
});

test("general: the helm command is set up by the app, unless every shell already finds it", async () => {
  answers["cli.status"] = { supported: true, installed: true, inSystemPath: true, installedPath: "/usr/local/bin/helm", linkedPaths: [] };
  const { container } = await dom.mount(<GeneralSettings />);
  await settle();
  await click(button(container, "Set up the helm command"));
  expect(container.textContent).toContain("Ready at /usr/local/bin/helm");
  expect(names()).not.toContain("cli.install");
  answers["cli.status"] = { supported: true, installed: false, inSystemPath: false, linkedPaths: [] };
  answers["cli.install"] = { supported: true, installed: true, inSystemPath: false, linkedPaths: [], detail: "Linked at ~/.local/bin/helm." };
  await click(button(container, "Set up the helm command"));
  expect(names()).toContain("cli.install");
  expect(container.textContent).toContain("Linked at ~/.local/bin/helm.");
  // The app links ~/.local/bin by itself at every launch; the button is for /usr/local/bin.
  asked.length = 0;
  answers["cli.status"] = answers["cli.install"];
  answers["cli.install"] = { supported: true, installed: true, inSystemPath: true, installedPath: "/usr/local/bin/helm", linkedPaths: [] };
  await click(button(container, "Set up the helm command"));
  expect(names()).toContain("cli.install");
  expect(container.textContent).toContain("Ready at /usr/local/bin/helm");
});

test("Slack: the page only waits for the plugin's answer, and Disconnect needs no warning", async () => {
  const posted: unknown[] = [], real = window.postMessage;
  window.postMessage = ((data: unknown) => { posted.push(data); }) as typeof window.postMessage;
  try {
    const { container } = await dom.mount(<SlackWorkspacePanel />);
    await settle();
    expect(container.textContent).not.toMatch(/can't sign in|can't be undone/);
    const connect = container.querySelector("[data-helm-slack-connect]");
    expect(connect?.textContent).toContain("Reconnect Slack");
    // Only the read-only Ardia host probe may have been sent on mount; clicking Connect must post nothing.
    expect(posted.filter((m) => m !== "helm-browse?")).toEqual([]);
    posted.length = 0;
    await click(connect);
    // A page that could start it by itself could be made to.
    expect(posted).toEqual([]);
    await act(async () => { window.dispatchEvent(new (window as any).MessageEvent("message", { data: { helmSlack: { workspaces: [{ teamId: "T1", name: "Acme" }] } }, origin: window.location.origin, source: window })); await Bun.sleep(20); });
    expect(useHelmStore.getState().notices.at(-1)?.text).toBe("Connected to Acme.");
    await click(button(container, "Disconnect"));
    expect(rpc.map(([method]) => method)).toContain("slack.session.clear");
  } finally { window.postMessage = real; }
});

test("Clips: Record only opens the app's panel, and says so when the app isn't there", async () => {
  answers["recorder.open"] = { recording: false };
  const { container } = await dom.mount(<ClipsView />);
  await settle();
  expect(asked).toEqual([]);
  await click(container.querySelector("[data-record-clip]"));
  expect(asked).toEqual([["recorder.open", {}]]);
  expect(useHelmStore.getState().notices).toEqual([]);
  answers["recorder.open"] = { recording: true };
  await click(container.querySelector("[data-record-clip]"));
  expect(useHelmStore.getState().notices.at(-1)?.text).toBe("A clip is already being recorded.");
  globalThis.fetch = (async () => Response.json({ error: "The Helm app is not running." }, { status: 503 })) as never;
  await click(container.querySelector("[data-record-clip]"));
  expect(useHelmStore.getState().notices.at(-1)?.text).toBe("The Helm app is not running.");
});

test("Clips: a clip that opens as soon as it is recorded shows up, and so does its transcript; files are saved by the app with the trim", async () => {
  const clip = (patch: object) => ({ id: "clp_1", title: "Demo", createdAt: new Date().toISOString(), updatedAt: "", durationMs: 8000, mimeType: "video/webm", sizeBytes: 9, hasAudio: true, hasCamera: false, hasThumbnail: false, trimStartMs: 1000, trimEndMs: 5000, transcriptStatus: "transcribing", actionItems: [], chapters: [], ...patch });
  let clips: object[] = [];
  useHelmStore.setState({ callSystem: (async (method: string) => method === "clips.list" ? { clips } : {}) as never });
  answers["clips.export"] = { ok: true };
  const { container } = await dom.mount(<ClipsView />);
  await settle();
  clips = [clip({})];
  await act(async () => { useHelmStore.setState({ entityLink: { kind: "clip", id: "clp_1", nonce: 1 } }); await Bun.sleep(30); });
  expect(container.querySelector("[data-clip-detail=clp_1]")).not.toBeNull();
  expect(container.textContent).toContain("Transcribing audio…");
  clips = [clip({ transcriptStatus: "ready", transcript: "Here is the bug." })];
  await act(async () => { await Bun.sleep(2100); });
  expect(container.textContent).toContain("Here is the bug.");
  // A trim being set stays when the list is read again, as on coming back to the tab.
  await click(button(container, "Trim"));
  const start = container.querySelector<HTMLInputElement>("[data-trim-panel] input[type=range], input[type=range]")!;
  await act(async () => { Object.getOwnPropertyDescriptor((window as any).HTMLInputElement.prototype, "value")!.set!.call(start, "2000"); start.dispatchEvent(new (window as any).Event("input", { bubbles: true })); await Bun.sleep(10); });
  clips = [clip({ transcriptStatus: "ready", transcript: "Here is the bug." })];
  await act(async () => { document.dispatchEvent(new (window as any).Event("visibilitychange")); await Bun.sleep(30); });
  await click(button(container, "MP4"));
  expect(asked).toEqual([["clips.export", { id: "clp_1", format: "mp4", trimStartMs: 2000, trimEndMs: 5000 }]]);
});

test("the browser's own settings: one entry, only with the Helm app there, and nothing in the request", async () => {
  const entry = (root: ParentNode) => root.querySelector<HTMLButtonElement>('nav button[aria-label="Browser settings, in Ardia"]'), selected: string[] = [];
  answers = { "app.status": { version: "1", platform: "darwin" }, "browserSettings.open": { ok: true } };
  const { container } = await dom.mount(<SettingsLayout tab="general" onSelect={(tab) => selected.push(tab)} />);
  await settle(); asked = [];
  expect(entry(container)?.textContent).toBe("Browser"); expect(entry(container)?.title).toBe("Tabs, passwords, privacy, shortcuts");
  await click(entry(container)); await settle();
  expect(asked.filter(([method]) => method !== "app.status")).toEqual([["browserSettings.open", {}]]); expect(selected).toEqual([]);
  await act(async () => { useHelmApp.setState({ state: "offline" }); }); expect(entry(container)).toBeNull();
});

test("Settings › Updates refreshes quietly when stale, never pins the remembered version on Update, and names the returned version", async () => {
  const before = useHelmStore.getState();
  const makeStatus = (version: string, checkedAt: string) => ({
    repo: "sudhanshug16/helm", autoUpdate: false, latestVersion: version, releaseTag: `v${version}`,
    releaseUrl: `https://github.com/sudhanshug16/helm/releases/tag/v${version}`, checkedAt,
    desktopPlatforms: ["darwin-arm64"],
    pods: [{ podId: "pod_1", podName: "Mac", baseUrl: "http://127.0.0.1:4242", daemonVersion: "0.2.23", desktopInstalled: true, desktopVersion: "0.2.23", latestVersion: version, updateAvailable: true, phase: "available", availableComponents: ["daemon", "desktop"] }],
    clients: [{ clientId: "c1", clientKind: "desktop", version: "0.2.23", platform: "darwin-arm64", canSelfUpdate: true, connectedPodId: "pod_1", connectedAt: checkedAt }],
  });
  try {
    const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const freshAt = new Date().toISOString();
    useHelmStore.setState({
      streamOnline: true,
      updateClient: { clientId: "c1", clientKind: "desktop", version: "0.2.23", platform: "darwin-arm64", canSelfUpdate: true } as never,
      updateStatus: makeStatus("0.2.24", staleAt) as never,
      clientUpdating: undefined,
      notices: [],
      callSystem: (async (method: string, params: any) => {
        rpc.push([method, params]);
        if (method === "system.update_check") return makeStatus("0.2.25", freshAt);
        if (method === "system.update_apply") return { started: true, targetVersion: "0.2.26", targets: [], clientCommandsSent: 1 };
        return {};
      }) as never,
    });
    const staleView = await dom.mount(<SystemUpdates />);
    await settle();
    expect(rpc).toContainEqual(["system.update_check", {}]);
    expect(staleView.container.textContent).toContain("v0.2.25");
    rpc.length = 0;
    await click(button(staleView.container, "Update this app"));
    expect(rpc).toEqual([["system.update_apply", { scope: "client" }]]);
    expect(useHelmStore.getState().notices.at(-1)?.text).toBe("Update to v0.2.26 started.");
    await act(async () => { useHelmStore.setState({ clientUpdating: "0.2.26" }); });
    expect(staleView.container.textContent).toContain("Updating to 0.2.26…");
    await staleView.unmount();

    // Opening Settings › Updates when the last check is fresh (< 5 min) does not re-check.
    rpc.length = 0;
    useHelmStore.setState({ updateStatus: makeStatus("0.2.25", freshAt) as never, clientUpdating: undefined });
    const freshView = await dom.mount(<SystemUpdates />);
    await settle();
    expect(rpc).toEqual([]);
    await freshView.unmount();
  } finally {
    useHelmStore.setState({
      streamOnline: before.streamOnline, updateClient: before.updateClient, updateStatus: before.updateStatus,
      clientUpdating: before.clientUpdating, notices: before.notices,
    });
  }
});
