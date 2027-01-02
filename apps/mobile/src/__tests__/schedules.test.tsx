/** Mobile Schedules tab, missed-run banner, and NOBODY/skipped status labels. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import { createElement } from "react";
import { NOBODY, newId, type PodId, type TriggerId, type TriggerView } from "@helm/protocol";
import { FakeSocket, healthFixture, installRpc, runFixture } from "./helpers/fixtures";

setDefaultTimeout(30_000);

const { default: AppsScreen } = await import("../../app/(tabs)/apps");
const { default: ScheduleScreen } = await import("../../app/schedule/[id]");
const { runStatusLabel, RunMissedBanner } = await import("../components/chat");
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

beforeEach(async () => {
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

test("runStatusLabel handles NOBODY and skipped (missed vs called off) runs", () => {
  expect(runStatusLabel(runFixture({ status: "queued", podId: NOBODY }))).toBe("Waits for a computer with a signed-in AI");
  expect(runStatusLabel(runFixture({ status: "queued", podId: NOBODY }), { modelConfig: { provider: "acp", acpPreset: "antigravity-acp" } })).toBe("Waits for a computer with Antigravity");
  expect(runStatusLabel(runFixture({ status: "skipped", error: "Laptop was offline" }))).toBe("Missed");
  expect(runStatusLabel(runFixture({ status: "skipped" }))).toBe("Called off");
});

test("RunMissedBanner shows the missed reason and triggers retry", async () => {
  let retried = 0;
  const run = runFixture({ status: "skipped", error: "Laptop was offline at 9:00" });
  screen = await openScreen(createElement(RunMissedBanner, {
    run,
    onRetry: () => { retried++; },
    onDismiss: () => undefined,
  }));
  await until(() => screen!.text().includes("Missed"));
  expect(screen.text()).toContain("Laptop was offline at 9:00");
  screen.labelled("Run now")[0]!.press!();
  expect(retried).toBe(1);
});

test("Schedules tab renders active schedules, waits notice, missed reason, past reminders, and Run now", async () => {
  const active = triggerFixture({
    name: "Morning briefing",
    runOn: { podId: laptopId, only: true },
    next: "2026-01-05T09:00:00.000Z",
    waits: "Waiting for Laptop to come online",
    lastRun: runFixture({
      status: "skipped",
      error: "Laptop was offline",
      podId: NOBODY,
      startedAt: "2026-01-04T09:00:00.000Z",
    }),
  });
  const pastOnce = triggerFixture({
    name: "Call dentist",
    when: { kind: "once", at: "2025-12-01T10:00:00.000Z", timezone: "UTC" },
    inWords: "Once on 1 Dec at 10:00",
    say: "Remind me to call dentist",
    lastRun: runFixture({
      status: "completed",
      podId: laptopId,
      startedAt: "2025-12-01T10:00:00.000Z",
      finishedAt: "2025-12-01T10:00:10.000Z",
    }),
  });
  let triggers: TriggerView[] = [active, pastOnce];
  const ranNow: string[] = [];

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.list": () => ({ items: [] }),
    "apps.catalogue": () => ({ items: [], role: null }),
    "browser.apps.list": () => ({ apps: [] }),
    "triggers.list": () => ({ items: triggers }),
    "triggers.runNow": (params) => {
      const { id } = params as { id: TriggerId };
      ranNow.push(id);
      return { runId: newId("run") };
    },
    "mesh.pods.list": () => ({
      pods: [{ id: laptopId, name: "Laptop", status: "offline", baseUrl: "http://100.64.0.2:4242", capabilities: { os: "macos", arch: "arm64" }, lastHeartbeatAt: new Date().toISOString(), version: "1" }],
      computers: [{ podId: laptopId, online: false }],
    }),
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  const pressTab = (label: string) => {
    const node = [...document.querySelectorAll<HTMLElement & { press?: () => void }>('[data-view="Pressable"]')]
      .find((el) => el.textContent?.trim() === label);
    expect(node?.press).toBeDefined();
    node!.press!();
  };

  screen = await openScreen(createElement(AppsScreen));
  await until(() => screen!.text().includes("Schedules"));
  pressTab("Schedules");

  await until(() => screen!.text().includes("Morning briefing"));
  expect(screen.text()).toContain("Waiting for Laptop to come online");
  expect(screen.text()).toContain("Missed · Laptop was offline");
  expect(screen.text()).toContain("Past (1)");
  expect(screen.text()).not.toContain("Call dentist");

  // Expand Past section.
  screen.labelled("Past (1)")[0]!.press!();
  await until(() => screen!.text().includes("Call dentist"));

  // Run now lives inside the schedule row menu (keeps titles readable at large text) and calls triggers.runNow.
  screen.labelled("Actions for Morning briefing")[0]!.press!();
  await until(() => screen!.labelled("Run now").length > 0);
  screen.labelled("Run now")[0]!.press!();
  await until(() => ranNow.length === 1);
  expect(ranNow).toEqual([active.id]);

  // Empty state renders cleanly.
  triggers = [];
  pressTab("Sites");
  await until(() => !screen!.text().includes("Morning briefing"));
  pressTab("Schedules");
  await until(() => screen!.text().includes("No schedules yet"));
});

test("New schedule screen hides cron under More and saves a repeating schedule via triggers.save", async () => {
  const saved: unknown[] = [];
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "triggers.save": (params) => {
      saved.push(params);
      const input = params as { name: string; when: TriggerView["when"]; say: string };
      return {
        item: triggerFixture({
          name: input.name,
          when: input.when,
          say: input.say,
        }),
      };
    },
    "mesh.pods.list": () => ({ pods: [], computers: [] }),
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(ScheduleScreen));
  await until(() => screen!.text().includes("New schedule"));
  // Cron field is hidden until More is opened.
  expect(screen.text()).not.toContain("Cron expression");
  screen.labelled("More")[0]!.press!();
  await until(() => screen!.text().includes("Cron expression"));

  // Fill in name and prompt, then save.
  const inputs = [...document.querySelectorAll<HTMLElement & { type?: (v: string) => void }>('[data-view="TextInput"]')];
  expect(inputs.length).toBeGreaterThanOrEqual(2);
  inputs[0]!.type!("Weekly review");
  inputs[1]!.type!("Review open tasks");
  await until(() => inputs[1]!.dataset.value === "Review open tasks");
  screen.labelled("Create schedule")[0]!.press!();
  await until(() => saved.length === 1);
  expect(saved[0]).toMatchObject({
    name: "Weekly review",
    say: "Review open tasks",
    when: { kind: "repeat", cron: "0 9 * * 1-5" },
  });
});

test("Schedules tab does not duplicate Missed prefix when error already starts with Missed", async () => {
  const missed = triggerFixture({
    name: "Standup summary",
    lastRun: runFixture({
      status: "skipped",
      error: "Missed 2 times since Thu 31 December, 9:30: no computer was there.",
      podId: NOBODY,
    }),
  });
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.list": () => ({ items: [] }),
    "apps.catalogue": () => ({ items: [], role: null }),
    "triggers.list": () => ({ items: [missed] }),
    "mesh.pods.list": () => ({ pods: [], computers: [] }),
  });
  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppsScreen));
  await until(() => screen!.text().includes("Schedules"));
  const tab = [...document.querySelectorAll<HTMLElement & { press?: () => void }>('[data-view="Pressable"]')]
    .find((el) => el.textContent?.trim() === "Schedules")!;
  tab.press!();
  await until(() => screen!.text().includes("Standup summary"));
  expect(screen.text()).toContain("Missed 2 times since Thu 31 December");
  expect(screen.text()).not.toContain("Missed · Missed");
});
