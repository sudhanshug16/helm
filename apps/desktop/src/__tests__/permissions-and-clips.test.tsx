import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useHelmApp } from "../lib/helm-app";
import type { OsPermissionStatus } from "../lib/permissions";
import { ClipsView } from "../views/ClipsView";
import { PermissionsSettings } from "../views/PermissionsSettings";
import { installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";
import { installMockElectron, mockShell, mockSystemPreferences } from "./mock-electron";

installMockElectron();
const { renderState } = storeHarness();

test("ClipsView renders local-first Loom workspace cleanly", () => {
  renderState({ mode: "live", section: "clips" });
  const html = renderToStaticMarkup(<ClipsView />);
  expect(html).toContain("data-clips-view");
  expect(html).toContain("data-record-clip");
  // Recording is the app's own panel: nothing here chooses or starts one.
  expect(html).not.toMatch(/Start Recording|data-clip-studio/);
  expect(html).toContain("Clips");
});

describe("Settings → Permissions", () => {
  let dom: TestDom, asked: [string, unknown][];
  const realFetch = globalThis.fetch;
  beforeAll(async () => {
    dom = await installDom();
    window.addEventListener("message", (event) => { if (event.data === "helm-app-key?") window.dispatchEvent(new (window as any).MessageEvent("message", { data: { helmAppKey: "k" }, origin: window.location.origin, source: window })); });
  });
  afterEach(async () => { await dom.cleanup(); useHelmApp.setState({ state: "checking", status: undefined }); });
  afterAll(async () => { globalThis.fetch = realFetch; await dom.restore(); });
  const os = (microphone: OsPermissionStatus) =>
    ({ platform: "darwin", microphone, camera: "denied", screen: "granted", accessibility: false, notifications: "granted", checkedAt: "2026-12-30T10:00:00.000Z" });

  test("shows what macOS lets the app use, and asks through the app", async () => {
    asked = [];
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body);
      asked.push([method, params]);
      return Response.json({ result: method === "permissions.openSettings" ? true : os(method === "permissions.request" ? "granted" : "not-determined") });
    }) as never;
    useHelmApp.setState({ state: "ready", status: { version: "1", platform: "darwin" } });
    const { container } = await dom.mount(<PermissionsSettings />);
    const settle = () => act(async () => { await Bun.sleep(30); });
    await settle();
    const row = (key: string) => container.querySelector(`[data-os-permission="${key}"]`)!;
    const press = async (key: string, text: string) => { [...row(key).querySelectorAll("button")].find((node) => node.textContent?.includes(text))!.click(); await settle(); };
    expect(container.querySelectorAll("[data-os-permission]")).toHaveLength(5);
    expect(row("microphone").textContent).toContain("Not asked yet");
    expect(row("camera").textContent).toContain("Denied by OS");
    expect(row("screen").textContent).toContain("Granted");
    expect(container.textContent).not.toMatch(/Site|Web App|Slack/);
    await press("microphone", "Request access");
    expect(row("microphone").textContent).toContain("Granted");
    await press("camera", "Open Settings");
    expect(asked).toEqual([["permissions.get", {}], ["permissions.request", { kind: "microphone" }], ["permissions.openSettings", { kind: "camera" }]]);
  });

  test("without the app it says so", async () => {
    const { container } = await dom.mount(<PermissionsSettings />);
    expect(container.textContent).toContain("Helm app not connected");
  });
});

describe("PermissionsManager on macOS", () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let opened: string[], status: string, tests: number;
  const make = async () => {
    const { PermissionsManager } = await import("../../electron/permissions-manager");
    return new PermissionsManager({ onSendTestNotification: () => { tests++; } });
  };
  beforeEach(() => {
    opened = []; status = "not-determined"; tests = 0;
    Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
    mockSystemPreferences.getMediaAccessStatus = () => status;
    mockSystemPreferences.isTrustedAccessibilityClient = () => false;
    mockShell.openExternal = async (url) => { opened.push(url); };
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", realPlatform);
    for (const key of Object.keys(mockSystemPreferences)) delete mockSystemPreferences[key];
    delete mockShell.openExternal;
  });

  test("macOS is asked once for the microphone, and a refusal is passed on", async () => {
    let asks = 0;
    mockSystemPreferences.askForMediaAccess = async () => { asks++; await Bun.sleep(5); status = "denied"; return false; };
    const manager = await make();
    const [a, b] = await Promise.all([manager.requestOsPermission("microphone"), manager.requestOsPermission("microphone")]);
    expect([a.microphone, b.microphone]).toEqual(["denied", "denied"]);
    expect(asks).toBe(1);
    expect(opened).toEqual([]);
  });

  test("macOS asks only once ever: after a refusal its settings open instead", async () => {
    status = "denied";
    mockSystemPreferences.askForMediaAccess = async () => { throw new Error("must not ask"); };
    expect((await (await make()).requestOsPermission("camera")).camera).toBe("denied");
    expect(opened).toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_Camera"]);
  });

  test("notifications are tried with a real one", async () => {
    await (await make()).requestOsPermission("notifications");
    expect(tests).toBe(1);
    expect(opened).toEqual([]);
  });
});
