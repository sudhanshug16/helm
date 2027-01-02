import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, NOBODY, nowIso, type AgentRole, type AgentRun, type PodId, type PodNode, type RunId, type Thread, type ThreadId, type TriggerId, type TriggerView,
} from "@helm/protocol";
import { AppsView } from "../views/AppsView";
import {
  cronFromDaysAndTime, isoFromDateTimeInTimezone, isPastTrigger, parseDaysAndTimeFromCron, ScheduleEditorModal, SchedulesWorkspace, splitIsoInTimezone, triggerRunStatus,
} from "../views/SchedulesView";
import { ConnectorEditor } from "../components/ConnectorForm";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { Transcript } from "../components/chat";
import { triggersApi, type CallSystemFn } from "../lib/helm-client";
import { postMessage } from "../lib/post-message";
import { formatScheduleTime } from "../lib/presentation";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";
import { fakeTransport, storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); });
afterAll(async () => { await dom.restore(); });

const laptop = "pod_01SCHEDV1EW00000000000000A" as PodId;
const server = "pod_01SCHEDV1EW00000000000000B" as PodId;
const role = { ...helmAgentTemplate(), id: "agt_00000000000000000000000001", createdAt: nowIso(), updatedAt: nowIso() } as AgentRole;
const pod = (id: PodId, name: string, status: PodNode["status"] = "online"): PodNode => ({
  id, name, baseUrl: `http://${name}.test:4242`, status, lastHeartbeatAt: nowIso(), version: "0.1.0",
  capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, harnesses: [], os: "macos", arch: "arm64", labels: [] },
});
const PODS = [pod(laptop, "macbook"), pod(server, "studio-server")];
const COMPUTERS = [
  { podId: laptop, online: true },
  { podId: server, online: true, alwaysOn: true as const },
];

const makeTrigger = (over: Partial<TriggerView> = {}): TriggerView => ({
  id: newId("trigger") as TriggerId,
  name: "Morning brief",
  enabled: true,
  when: { kind: "repeat", cron: "0 9 * * 1-5", timezone: "UTC" },
  say: "Summarize my calendar and open tasks.",
  threadId: newId("thread") as ThreadId,
  homePodId: laptop,
  since: "2027-01-01T00:00:00.000Z",
  createdAt: "2027-01-01T00:00:00.000Z",
  updatedAt: "2027-01-01T00:00:00.000Z",
  inWords: "Weekdays at 9:00 (UTC)",
  next: "2027-01-04T09:00:00.000Z",
  ...over,
});

const makeRun = (over: Partial<AgentRun> = {}): AgentRun => ({
  id: newId("run") as RunId,
  agentId: role.id,
  threadId: newId("thread") as ThreadId,
  podId: server,
  epoch: 1,
  status: "completed",
  model: "claude-opus-4-6",
  inputTokens: 100,
  outputTokens: 50,
  cachedTokens: 0,
  estimatedCostUsd: 0,
  startedAt: "2027-01-03T09:00:00.000Z",
  finishedAt: "2027-01-03T09:00:12.000Z",
  ...over,
});

const show = (patch: Partial<HelmState> = {}) => renderState({
  mode: "live",
  origin: "http://127.0.0.1:4242",
  connectedPodId: laptop,
  roles: [role],
  pods: PODS,
  computers: COMPUTERS,
  ...patch,
});

describe("schedule helpers", () => {
  test("formatScheduleTime renders plain day, date, month and 24-hour time", () => {
    expect(formatScheduleTime("2027-01-04T09:00:00.000Z", "UTC")).toBe("Mon 4 January, 9:00");
    expect(formatScheduleTime("2027-01-04T17:05:00.000Z", "UTC")).toBe("Mon 4 January, 17:05");
  });

  test("days and time round-trip through 5-field cron expressions", () => {
    expect(cronFromDaysAndTime([1, 2, 3, 4, 5], "09:00")).toBe("0 9 * * 1-5");
    expect(cronFromDaysAndTime([0, 6], "18:30")).toBe("30 18 * * 0,6");
    expect(cronFromDaysAndTime([0, 1, 2, 3, 4, 5, 6], "08:15")).toBe("15 8 * * *");
    expect(cronFromDaysAndTime([1, 3, 5], "07:05")).toBe("5 7 * * 1,3,5");

    expect(parseDaysAndTimeFromCron("0 9 * * 1-5")).toEqual({ days: [1, 2, 3, 4, 5], time: "09:00" });
    expect(parseDaysAndTimeFromCron("30 18 * * sun,sat")).toEqual({ days: [0, 6], time: "18:30" });
    expect(parseDaysAndTimeFromCron("*/15 * * * *")).toBeUndefined();
    expect(parseDaysAndTimeFromCron("0 9 1 * *")).toBeUndefined();
  });

  test("isPastTrigger flags finished one-time reminders only", () => {
    const now = Date.parse("2027-01-05T12:00:00.000Z");
    expect(isPastTrigger(makeTrigger({ when: { kind: "once", at: "2027-01-02T09:00:00.000Z", timezone: "UTC" }, next: undefined }), now)).toBe(true);
    expect(isPastTrigger(makeTrigger({ when: { kind: "once", at: "2027-01-06T09:00:00.000Z", timezone: "UTC" }, next: "2027-01-06T09:00:00.000Z" }), now)).toBe(false);
    expect(isPastTrigger(makeTrigger({ enabled: false, next: undefined }), now)).toBe(false);
  });

  test("triggerRunStatus describes NOBODY, missed, called off, failed and completed turns", () => {
    expect(triggerRunStatus(makeRun({ status: "queued", podId: NOBODY }))).toMatchObject({ label: "Waiting", tone: "warn", detail: "Waits for a computer with a signed-in AI" });
    expect(triggerRunStatus(makeRun({ status: "queued", podId: NOBODY }), { provider: "acp", acpPreset: "antigravity-acp" })).toMatchObject({ label: "Waiting", tone: "warn", detail: "Waits for a computer with Antigravity" });
    expect(triggerRunStatus(makeRun({ status: "skipped", error: "Missed: no computer was online." }))).toMatchObject({ label: "Missed", tone: "warn", detail: "Missed: no computer was online." });
    expect(triggerRunStatus(makeRun({ status: "skipped", summary: "Called off", error: undefined }))).toMatchObject({ label: "Called off", tone: "quiet", detail: undefined });
    expect(triggerRunStatus(makeRun({ status: "skipped", summary: "Superseded by newer turn", error: undefined }))).toMatchObject({ label: "Called off", tone: "quiet", detail: "Superseded by newer turn" });
    expect(triggerRunStatus(makeRun({ status: "failed", error: "Auth expired" }))).toMatchObject({ label: "Failed", tone: "bad", detail: "Auth expired" });
    expect(triggerRunStatus(makeRun({ status: "completed" }))).toMatchObject({ label: "Done", tone: "ok" });
  });

  test("splitIsoInTimezone and isoFromDateTimeInTimezone round-trip wall-clock times across timezones", () => {
    expect(splitIsoInTimezone("2027-01-05T14:00:00.000Z", "UTC")).toEqual({ date: "2027-01-05", time: "14:00" });
    expect(splitIsoInTimezone("2027-01-05T14:00:00.000Z", "Asia/Kolkata")).toEqual({ date: "2027-01-05", time: "19:30" });
    expect(isoFromDateTimeInTimezone("2027-01-05", "14:00", "UTC")).toBe("2027-01-05T14:00:00.000Z");
    expect(isoFromDateTimeInTimezone("2027-01-05", "19:30", "Asia/Kolkata")).toBe("2027-01-05T14:00:00.000Z");
    expect(isoFromDateTimeInTimezone("2027-01-05", "09:00", "America/New_York")).toBe("2027-01-05T14:00:00.000Z");
  });
});

describe.each(["light", "dark"])("SchedulesView (%s)", (theme) => {
  beforeEach(() => { document.documentElement.dataset.theme = theme; });

  test("shows schedules beside Automations, next time, waits warning, turns with computer and missed reason, and Past section", () => {
    show();
    const active = makeTrigger({
      name: "Daily standup",
      say: "Pull my open PRs and blocked tasks.",
      next: "2027-01-04T09:00:00.000Z",
      runOn: { podId: server, only: false },
      waits: "Waits for Helm Hub, which does not answer.",
    });
    const pastReminder = makeTrigger({
      name: "Call the dentist",
      say: "Remind me to call.",
      enabled: false,
      when: { kind: "once", at: "2026-12-20T09:00:00.000Z", timezone: "UTC" },
      inWords: "Once, Sun 20 December 2026 at 9:00 (UTC)",
      next: undefined,
    });
    const runs = [
      makeRun({ triggerId: active.id, threadId: active.threadId, podId: NOBODY, status: "queued", startedAt: undefined, finishedAt: undefined, dueAt: "2027-01-04T09:00:00.000Z" }),
      makeRun({ triggerId: active.id, threadId: active.threadId, podId: server, status: "completed" }),
      makeRun({ triggerId: active.id, threadId: active.threadId, podId: NOBODY, status: "skipped", error: "Missed 2 times since Fri 1 January, 9:00: no computer was there.", dueAt: "2027-01-02T09:00:00.000Z" }),
    ];
    const api = triggersApi((async () => ({ items: [active, pastReminder] })) as unknown as CallSystemFn);
    const html = renderToStaticMarkup(<AppsView initialMode="schedules" schedulesApi={api} schedulesInitial={{ items: [active, pastReminder], selectedId: active.id, runs }} />);
    expect(html).toContain("Daily standup");
    expect(html).toContain("Mon 4 January, 9:00");
    expect(html).toContain("Waits for Helm Hub, which does not answer.");
    expect(html).toContain("studio-server");
    expect(html).toContain("Missed 2 times since Fri 1 January, 9:00: no computer was there.");
    expect(html).toContain("Waits for a computer with Anthropic");
    expect(html).not.toContain("Waiting for a computer");
    expect(html).toContain("data-past-schedules");
    expect(html).toContain("Past");
  });

  test("empty list shows a single calm empty state without a duplicate sidebar empty state", () => {
    show();
    const api = triggersApi((async () => ({ items: [] })) as unknown as CallSystemFn);
    const html = renderToStaticMarkup(<SchedulesWorkspace api={api} initial={{ items: [] }} />);
    expect(html.match(/No schedules yet/g)).toHaveLength(1);
    expect(html).toContain("New schedule");
  });

  test("quick-draft box turns natural language into a one-press confirmation card and saves it", async () => {
    show();
    const calls: { method: string; params: unknown }[] = [];
    const drafted = {
      name: "Friday task summary",
      when: { kind: "repeat" as const, cron: "0 16 * * 5", timezone: "UTC" },
      say: "Summarize all finished tasks from this week.",
      inWords: "Fridays at 16:00 (UTC)",
    };
    const api = triggersApi((async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "triggers.draft") return { draft: drafted };
      if (method === "triggers.save") return { item: makeTrigger({ name: drafted.name, when: drafted.when, say: drafted.say, inWords: drafted.inWords }) };
      return { items: [] };
    }) as unknown as CallSystemFn);
    fakeTransport({ "runs.list": () => ({ items: [] }) });

    const { container } = await dom.mount(<SchedulesWorkspace api={api} initial={{ items: [] }} />);
    await type(field(container, "What should happen, and when?"), "Every Friday at 4pm summarize finished tasks");
    await click(button(container, "Create"));
    expect(calls[0]?.method).toBe("triggers.draft");
    expect(container.querySelector("[data-schedule-draft-confirm]")?.textContent).toContain("Friday task summary");
    expect(container.querySelector("[data-schedule-draft-confirm]")?.textContent).toContain("Fridays at 16:00 (UTC)");

    await click(button(container, "Confirm"));
    expect(calls[1]).toMatchObject({
      method: "triggers.save",
      params: { name: "Friday task summary", when: drafted.when, say: drafted.say },
    });
    expect(container.querySelector("[data-schedule-draft-confirm]")).toBeNull();
    expect(container.textContent).toContain("Friday task summary");
  });

  test("failed and offline-waiting schedules show plain state words (Failed, Waiting for <computer>, Off, On) and per-turn Open chat, Try again, Run it here instead, Stop", async () => {
    const offlinePod = "pod_01SCHEDV1EW00000000000000C" as PodId;
    show({
      pods: [...PODS, pod(offlinePod, "office-studio", "offline")],
      computers: [...COMPUTERS, { podId: offlinePod, online: false }],
    });
    const failedSchedule = makeTrigger({
      name: "Stripe digest",
      lastRun: makeRun({ status: "failed", error: "API key expired" }),
    });
    const waitingSchedule = makeTrigger({
      name: "Nightly backup",
      runOn: { podId: offlinePod, only: true },
    });
    const waitingRun = makeRun({
      triggerId: waitingSchedule.id,
      threadId: waitingSchedule.threadId,
      podId: offlinePod,
      status: "queued",
      startedAt: undefined,
      finishedAt: undefined,
      dueAt: "2027-01-03T08:15:00.000Z",
    });
    const pastFailedRun = makeRun({
      triggerId: failedSchedule.id,
      threadId: failedSchedule.threadId,
      podId: laptop,
      status: "failed",
      error: "HTTP 429 rate limit exceeded: Anthropic API quota reached",
    });
    const api = triggersApi((async (method: string) => {
      if (method === "triggers.runNow") return { threadId: failedSchedule.threadId, runId: newId("run") };
      return { items: [failedSchedule, waitingSchedule] };
    }) as unknown as CallSystemFn);
    const transportCalls = fakeTransport({
      "runs.list": ({ triggerId }: { triggerId?: string }) => ({ items: triggerId === waitingSchedule.id ? [waitingRun] : [pastFailedRun] }),
      "runs.continue_here": () => ({}),
      "runs.cancel": () => ({ run: { ...waitingRun, status: "cancelled" } }),
    });

    const first = await dom.mount(<SchedulesWorkspace api={api} initial={{ items: [failedSchedule, waitingSchedule], selectedId: failedSchedule.id, runs: [pastFailedRun] }} />);
    expect(first.container.querySelector("[data-schedule-status]")?.textContent).toBe("Failed");
    expect(first.container.querySelector("[data-turn-open-chat]")?.textContent).toContain("Open chat");
    expect(first.container.querySelector("[data-turn-try-again]")?.textContent).toContain("Try again");
    // Single creation button (no duplicate "+ New" alongside "+ By hand"), "This computer" wording, and plain failure text.
    const newButtons = [...first.container.querySelectorAll("button")].filter((b) => b.getAttribute("aria-label") === "New schedule" || b.textContent?.trim() === "New");
    expect(newButtons).toHaveLength(1);
    expect(first.container.textContent).toContain("This computer");
    expect(first.container.textContent).not.toContain("This machine");
    expect(first.container.textContent).not.toContain("HTTP 429");
    await first.unmount();

    const second = await dom.mount(<SchedulesWorkspace api={api} initial={{ items: [failedSchedule, waitingSchedule], selectedId: waitingSchedule.id, runs: [waitingRun] }} />);
    expect(second.container.querySelector("[data-schedule-status]")?.textContent).toBe("Waiting for office-studio");
    expect(second.container.querySelector("[data-schedule-waits]")?.textContent).toContain("Waiting for office-studio");
    expect(second.container.querySelector("[data-schedule-waits]")?.textContent).toContain("since ");
    await click(second.container.querySelector<HTMLElement>("[data-schedule-run-here]")!);
    expect(transportCalls.some((c) => c.method === "runs.continue_here")).toBe(true);
    await click(second.container.querySelector<HTMLElement>("[data-schedule-stop]")!);
    expect(transportCalls.some((c) => c.method === "runs.cancel")).toBe(true);
  });

  test("pause, run now, edit, and delete call triggers.* RPCs", async () => {
    show();
    const calls: { method: string; params: unknown }[] = [];
    const item = makeTrigger({ name: "Morning brief" });
    const api = triggersApi((async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "triggers.save") return { item: { ...item, ...(params as Partial<TriggerView>) } };
      if (method === "triggers.runNow") return { threadId: item.threadId, runId: newId("run") };
      if (method === "triggers.delete") return { ok: true };
      return { items: [item] };
    }) as unknown as CallSystemFn);
    fakeTransport({ "runs.list": () => ({ items: [] }) });

    const { container } = await dom.mount(<SchedulesWorkspace api={api} initial={{ items: [item], selectedId: item.id, runs: [] }} />);

    // Pause toggle
    const pauseToggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(pauseToggle.checked).toBe(true);
    await click(pauseToggle);
    expect(calls[0]).toEqual({ method: "triggers.save", params: { id: item.id, enabled: false } });

    // Run now
    await click(button(container, "Run now"));
    expect(calls[1]).toEqual({ method: "triggers.runNow", params: { id: item.id } });

    // Escape cancels delete confirmation without deleting, then confirming deletes.
    await click(button(container, "Delete Morning brief"));
    await press(button(container, "Delete?"), "Escape");
    expect(calls).toHaveLength(2);
    await click(button(container, "Delete Morning brief"));
    await click(button(container, "Delete?"));
    expect(calls[2]).toEqual({ method: "triggers.delete", params: { id: item.id } });
  });

  test("editor creates a repeat schedule with days, time, RunOnPicker (Only this computer off), and hides cron under More", async () => {
    show();
    const saved: unknown[] = [];
    const api = triggersApi((async (method: string, params: unknown) => {
      if (method === "triggers.save") {
        saved.push(params);
        return { item: makeTrigger({ ...(params as Partial<TriggerView>), name: (params as { name: string }).name }) };
      }
      return { items: [] };
    }) as unknown as CallSystemFn);

    const { container } = await dom.mount(<ScheduleEditorModal api={api} onClose={() => {}} onSaved={() => {}} />);

    // Cron is tucked inside the closed <details> ("More").
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toContain("More");

    await type(field(container, "Name"), "Weekly check");
    await type(field(container, "What should Helm do?"), "Review open blockers.");

    // Toggle off Tue, Wed, Thu, Fri so only Monday remains.
    for (const day of ["Tuesday", "Wednesday", "Thursday", "Friday"]) {
      await click(button(container, day));
    }

    // Choose studio-server and turn "Only this computer" off.
    await click(button(container, "Run on: Auto"));
    await click([...container.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent === "studio-server")!);
    await click(button(container, "Run on: studio-server"));
    await click(container.querySelector<HTMLInputElement>('[role="menu"] input[type="checkbox"]')!);

    await click(button(container, "Create"));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      name: "Weekly check",
      say: "Review open blockers.",
      when: { kind: "repeat", cron: "0 9 * * 1" },
      runOn: { podId: server, only: false },
    });
  });

  test("ConnectorEditor omits cron and webhook connectors", async () => {
    show();
    const { container } = await dom.mount(<ConnectorEditor close={() => {}} />);
    const options = [...container.querySelectorAll("select option")].map((opt) => (opt as HTMLOptionElement).value);
    expect(options).not.toContain("cron");
    expect(options).not.toContain("webhook");
    expect(options).toContain("slack");
  });

  test("TaskDetailDrawer includes RunOnPicker with Only this computer", async () => {
    const taskId = newId("task");
    const taskThreadId = newId("thread");
    const taskThread: Thread = {
      id: taskThreadId, roleId: role.id, taskId, kind: "task_thread", title: "Ship it", status: "active",
      autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
    };
    const task = {
      id: taskId, key: "T-7" as const, title: "Ship it", description: "", status: "working" as const, domain: "hybrid" as const,
      priority: "normal" as const, threadId: taskThreadId, assigneeRoleIds: [], labels: [], createdBy: "owner",
      createdAt: nowIso(), updatedAt: nowIso(),
    };
    show({ tasks: [task], threads: [taskThread] });
    const calls = fakeTransport({
      "tasks.get": () => ({ task, breadcrumbs: [] }),
      "threads.messages": () => ({ items: [] }),
      "runs.list": () => ({ items: [] }),
      "threads.setPod": ({ podId, only }: { podId: PodId | null; only: boolean }) => ({
        thread: { ...taskThread, pinnedPodId: podId && only ? podId : undefined, firstPodId: podId && !only ? podId : undefined },
      }),
    });
    const { container } = await dom.mount(<TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />);
    const propSection = container.querySelector('[data-task-properties="rows"]')!;
    expect(propSection.textContent).toContain("Run on");
    await click(button(propSection, "Run on: Auto"));
    await click([...propSection.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent === "studio-server")!);
    expect(calls.find((c) => c.method === "threads.setPod")?.params).toEqual({ threadId: taskThreadId, podId: server, only: true });
  });

  test("ThreadMessages shows a missed turn banner with its reason and a Run now button, and stays quiet for called-off turns", async () => {
    const trigger = makeTrigger({ name: "Standup summary" });
    const thread: Thread = {
      id: trigger.threadId, roleId: role.id, kind: "side_chat", title: trigger.name, status: "active",
      autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
    };
    const missed = makeRun({
      triggerId: trigger.id, threadId: trigger.threadId, podId: NOBODY, status: "skipped",
      startedAt: undefined, finishedAt: "2027-01-02T11:30:00.000Z", dueAt: "2027-01-02T09:30:00.000Z",
      error: "Missed 2 times since Thu 31 December, 9:30: no computer was there.",
    });
    const systemCalls: { method: string; params: unknown }[] = [];
    show({
      threads: [thread],
      messages: { [thread.id]: [] },
      runs: [missed],
      callSystem: (async (method: string, params: unknown) => {
        systemCalls.push({ method, params });
        return { threadId: thread.id, runId: newId("run") };
      }) as unknown as CallSystemFn,
    });
    const { container } = await dom.mount(<Transcript threadId={thread.id} />);
    expect(container.querySelector("[data-missed-run]")).not.toBeNull();
    expect(container.textContent).toContain("Turn missed");
    expect(container.textContent).toContain("Missed 2 times since Thu 31 December, 9:30: no computer was there.");
    await click(button(container, "Run now"));
    expect(systemCalls).toEqual([{ method: "triggers.runNow", params: { id: trigger.id } }]);

    // Called off (`skipped` with no error) shows no missed banner.
    const calledOff = makeRun({
      triggerId: trigger.id, threadId: trigger.threadId, podId: NOBODY, status: "skipped",
      startedAt: undefined, finishedAt: "2027-01-03T09:30:00.000Z", summary: "Called off", error: undefined,
    });
    show({ threads: [thread], messages: { [thread.id]: [] }, runs: [calledOff] });
    const clean = await dom.mount(<Transcript threadId={thread.id} />);
    expect(clean.container.querySelector("[data-missed-run]")).toBeNull();
  });
});

describe("timezone with every send & trigger notices", () => {
  test("postMessage sends the app timezone with threads.send", async () => {
    const sent: unknown[] = [];
    const call = (async (method: string, params: unknown) => {
      sent.push({ method, params });
      return { message: { id: newId("message"), threadId: newId("thread"), authorType: "owner", authorId: "owner", authorName: "Owner", content: "hi", attachments: [], toolCalls: [], createdAt: nowIso() } };
    }) as unknown as HelmState["call"];
    await postMessage(call, { threadId: newId("thread"), content: "hi", wake: true });
    expect(sent[0]).toMatchObject({ method: "threads.send", params: { content: "hi", timezone: expect.any(String) } });
  });

  test("trigger notices: completed, failed, first missed in a row (not second), called off quiet, and once breaks Quiet Time", () => {
    const repeatTrigger = makeTrigger({ name: "Daily check" });
    const onceTrigger = makeTrigger({
      name: "Call Alex",
      when: { kind: "once", at: "2027-01-04T09:00:00.000Z", timezone: "UTC" },
      inWords: "Once, Mon 4 January 2027 at 9:00 (UTC)",
    });
    const makeThread = (id: ThreadId, title: string): Thread => ({
      id, roleId: role.id, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
    });
    const repeatThread = makeThread(repeatTrigger.threadId, repeatTrigger.name);
    const onceThread = makeThread(onceTrigger.threadId, onceTrigger.name);
    const base = useHelmStore.getInitialState();
    const hour = new Date().getUTCHours();
    const quietNow = { ...base.quiet, enabled: true, timezone: "UTC", startHour: hour, endHour: (hour + 2) % 24 };
    const finish = (state: HelmState, finished: AgentRun) => ({ ...state, ...applyEvent(state, { type: "run.finished", run: finished }) });

    // 1. Completed trigger turn notifies like a reply (even though system authored the wake message).
    const runningRepeat = makeRun({ triggerId: repeatTrigger.id, threadId: repeatThread.id, status: "running" });
    const state1: HelmState = { ...base, section: "board", triggers: [repeatTrigger, onceTrigger], threads: [repeatThread, onceThread], runs: [runningRepeat] };
    expect(finish(state1, { ...runningRepeat, status: "completed" }).notices.map((n) => n.text)).toEqual(["Reply ready · Daily check"]);

    // 2. Missed turn (`skipped` with error) notifies once; a second missed turn in a row stays quiet.
    const miss1 = makeRun({ triggerId: repeatTrigger.id, threadId: repeatThread.id, podId: NOBODY, status: "skipped", dueAt: "2027-01-02T09:00:00.000Z", error: "Missed: no computer was there." });
    const miss2 = makeRun({ triggerId: repeatTrigger.id, threadId: repeatThread.id, podId: NOBODY, status: "skipped", dueAt: "2027-01-03T09:00:00.000Z", error: "Missed: no computer was there." });
    const afterMiss1 = finish({ ...state1, runs: [] }, miss1);
    expect(afterMiss1.notices.map((n) => n.text)).toEqual(["Daily check · Missed: no computer was there."]);
    const afterMiss2 = finish({ ...afterMiss1, notices: [] }, miss2);
    expect(afterMiss2.notices).toEqual([]);

    // 3. Called off (`skipped` without error) makes no notice.
    const calledOff = makeRun({ triggerId: repeatTrigger.id, threadId: repeatThread.id, podId: NOBODY, status: "skipped", summary: "Called off", error: undefined });
    expect(finish({ ...state1, runs: [] }, calledOff).notices).toEqual([]);

    // 4. Quiet Time holds repeat trigger notices (completed, failed, missed), but NOT a `once` reminder!
    const quietState: HelmState = { ...state1, quiet: quietNow };
    expect(finish(quietState, { ...runningRepeat, status: "completed" }).notices).toEqual([]);
    expect(finish(quietState, { ...runningRepeat, status: "failed", error: "boom" }).notices).toEqual([]);
    expect(finish({ ...quietState, runs: [] }, miss1).notices).toEqual([]);

    const runningOnce = makeRun({ triggerId: onceTrigger.id, threadId: onceThread.id, status: "running" });
    const quietOnce: HelmState = { ...quietState, runs: [runningOnce] };
    expect(finish(quietOnce, { ...runningOnce, status: "completed" }).notices.map((n) => n.text)).toEqual(["Reply ready · Call Alex"]);
    const missedOnce = makeRun({ triggerId: onceTrigger.id, threadId: onceThread.id, podId: NOBODY, status: "skipped", error: "Missed: computer asleep." });
    expect(finish({ ...quietState, runs: [] }, missedOnce).notices.map((n) => n.text)).toEqual(["Call Alex · Missed: computer asleep."]);
  });
});
