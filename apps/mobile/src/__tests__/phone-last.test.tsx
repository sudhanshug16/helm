/** Round 4 checks: Look default & persistence, deferred sheet focus, single offline message, schedule status dots, and dead-code removal. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { resetNative } from "./helpers/native-mocks";
import { newId, type PodId, type TriggerId, type TriggerView } from "@helm/protocol";
import { FakeSocket, healthFixture, installRpc, runFixture } from "./helpers/fixtures";

setDefaultTimeout(30_000);

const { Text } = await import("react-native");
const { default: AsyncStorage } = await import("@react-native-async-storage/async-storage");
const { openScreen } = await import("./helpers/screen");
const { ThemeProvider, THEME_MODE_KEY, useTheme } = await import("../lib/theme");
const { default: AppsScreen } = await import("../../app/(tabs)/apps");
const { pod } = await import("../lib/helm");

const originalSocket = globalThis.WebSocket;
const laptopId = newId("pod") as PodId;
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let rpc: ReturnType<typeof installRpc> | undefined;

function triggerFixture(overrides: Partial<TriggerView> = {}): TriggerView {
  return {
    id: newId("trigger") as TriggerId,
    threadId: newId("thread"),
    homePodId: laptopId,
    name: "Morning briefing",
    enabled: true,
    when: { kind: "repeat", cron: "0 9 * * 1-5", timezone: "UTC" },
    inWords: "Weekdays at 9:00",
    say: "Summarize open priorities",
    since: "2026-01-01T08:00:00.000Z",
    createdAt: "2026-01-01T08:00:00.000Z",
    updatedAt: "2026-01-01T08:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  resetNative();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  await screen?.close();
  screen = undefined;
  await pod.forget();
  pod.stop();
  rpc?.restore();
  rpc = undefined;
  globalThis.WebSocket = originalSocket;
});

async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("new installs default Look to 'system' (Like the phone), while an existing saved choice stays", async () => {
  let latestMode = "";
  let setter: ((next: "dark" | "light" | "system") => void) | undefined;
  function Probe() {
    const theme = useTheme();
    latestMode = theme.mode;
    setter = theme.setMode;
    return createElement(Text, null, `mode:${theme.mode}`);
  }

  // Fresh install: no saved key -> defaults to "system"
  screen = await openScreen(createElement(ThemeProvider, null, createElement(Probe)));
  await until(() => latestMode === "system");
  expect(screen.text()).toContain("mode:system");

  // Choosing "light" persists in AsyncStorage
  setter?.("light");
  await until(() => latestMode === "light");
  expect(await AsyncStorage.getItem(THEME_MODE_KEY)).toBe("light");
  await screen.close();

  // Re-opening restores the saved choice instead of overwriting it with "system"
  latestMode = "";
  screen = await openScreen(createElement(ThemeProvider, null, createElement(Probe)));
  await until(() => latestMode === "light");
  expect(screen.text()).toContain("mode:light");
});

test("Settings Look menu offers Like the phone, Dark, and Light in order", () => {
  const src = readFileSync(join(import.meta.dir, "..", "..", "app", "settings.tsx"), "utf8");
  const likePhoneIdx = src.indexOf('system: "Like the phone"');
  const darkIdx = src.indexOf('dark: "Dark"');
  const lightIdx = src.indexOf('light: "Light"');
  expect(likePhoneIdx).toBeGreaterThan(-1);
  expect(darkIdx).toBeGreaterThan(likePhoneIdx);
  expect(lightIdx).toBeGreaterThan(darkIdx);
  expect(src).toContain('(["system", "dark", "light"] as const)');
});

test("Field inside a native Sheet defers autoFocus until the sheet entrance finishes", () => {
  const src = readFileSync(join(import.meta.dir, "..", "components", "kit", "Field.tsx"), "utf8");
  expect(src).toContain("deferSheetFocus");
  expect(src).toContain("motion.fast + 40");
  expect(src).toContain("autoFocus={deferSheetFocus ? false : autoFocus}");
});

test("Schedules list shows a status dot only for running or failed schedules, never idle ones", async () => {
  const idle = triggerFixture({ name: "Idle schedule", enabled: true });
  const running = triggerFixture({ name: "Running schedule", lastRun: runFixture({ status: "running" }) });
  const failed = triggerFixture({ name: "Failed schedule", lastRun: runFixture({ status: "failed", error: "Timed out" }) });

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.list": () => ({ items: [] }),
    "apps.catalogue": () => ({ items: [], role: null }),
    "browser.apps.list": () => ({ apps: [] }),
    "triggers.list": () => ({ items: [idle, running, failed] }),
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppsScreen));
  await until(() => screen!.text().includes("Schedules"));
  const schedTab = [...document.querySelectorAll<HTMLElement & { press?: () => void }>('[data-view="Pressable"]')]
    .find((el) => el.textContent?.trim() === "Schedules");
  schedTab!.press!();
  await until(() => screen!.text().includes("Idle schedule"));

  const viewCount = (label: string) => screen!.labelled(label)[0]!.querySelectorAll('[data-view="View"]').length;
  // Running and failed rows include the leading wrapper + StatusDot (+2 Views compared to an idle row).
  expect(viewCount("Running schedule")).toBe(viewCount("Idle schedule") + 2);
  expect(viewCount("Failed schedule")).toBe(viewCount("Idle schedule") + 2);
});

test("offline screens suppress duplicate ErrorLine while OfflineBanner is shown", () => {
  const appsSrc = readFileSync(join(import.meta.dir, "..", "..", "app", "(tabs)", "apps.tsx"), "utf8");
  const boardSrc = readFileSync(join(import.meta.dir, "..", "..", "app", "(tabs)", "board.tsx"), "utf8");
  const filesSrc = readFileSync(join(import.meta.dir, "..", "..", "app", "files.tsx"), "utf8");
  const companySrc = readFileSync(join(import.meta.dir, "..", "..", "app", "company.tsx"), "utf8");
  expect(appsSrc).toContain("{online && error ?");
  expect(boardSrc).toContain("{live && loadError ?");
  expect(filesSrc).toContain("{online && error ?");
  expect(companySrc).toContain("{online && error ?");
});

test("legacy ui.tsx and Icons.tsx are deleted", () => {
  expect(existsSync(join(import.meta.dir, "..", "components", "ui.tsx"))).toBe(false);
  expect(existsSync(join(import.meta.dir, "..", "components", "Icons.tsx"))).toBe(false);
});
