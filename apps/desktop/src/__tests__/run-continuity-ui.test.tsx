import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  helmAgentTemplate, NOBODY, nowIso, RunPlacement, type AgentRole, type AgentRun, type HelmStreamEvent, type MessageId, type PodId, type PodNode, type RunId, type RunOn, type Thread, type ThreadId,
  type ThreadMessage, type ToolCall,
} from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { ChatPane } from "../components/ChatPane";
import { LiveSessionRail } from "../components/LiveSessionRail";
import { positionRunOnMenu, RunOnPicker } from "../components/RunOnPicker";
import { groupTranscriptItems, ThreadMessages, ToolCallRow } from "../components/ThreadMessages";
import { applyEvent, mergeRuns, useHelmStore, type HelmState } from "../store/useHelmStore";
import { startDraftChat } from "../views/AgentsView";
import { RunPlacementSettings } from "../views/RunPlacementSettings";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";
import { fakeTransport, storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); });
afterAll(async () => { await dom.restore(); });

const laptop = "pod_01LAPT0P00000000000000000A" as PodId;
const cloud = "pod_01CL0VD000000000000000000B" as PodId;
const desk = "pod_01DESK0000000000000000000C" as PodId;
const threadId = "thr_01C0NT1NV1TY00000000000000" as ThreadId;
const runId = "run_01C0NT1NV1TY00000000000000" as RunId;
const role = { ...helmAgentTemplate(), id: "agt_00000000000000000000000001", createdAt: nowIso(), updatedAt: nowIso() } as AgentRole;

const pod = (id: PodId, name: string, status: PodNode["status"] = "online"): PodNode => ({
  id, name, baseUrl: `http://${name}.test:4242`, status, lastHeartbeatAt: nowIso(), version: "0.1.0",
  capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, harnesses: [], os: "macos", arch: "arm64", labels: [] },
});
const chat = (over: Partial<Thread> = {}) => ({
  id: threadId, roleId: role.id, kind: "side_chat", title: "Trip", status: "active", unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(), ...over,
}) as Thread;
const run = (over: Partial<AgentRun> = {}): AgentRun => ({
  id: runId, agentId: role.id, threadId, podId: laptop, epoch: 1, status: "running", model: "m", inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCostUsd: 0,
  startedAt: "2026-12-31T10:00:00.000Z", ...over,
});
const tool = (id: string, over: Partial<ToolCall> = {}): ToolCall => ({ id, tool: "bash", input: { command: `echo ${id}` }, status: "succeeded", ...over });
const message = (n: number, over: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: `msg_01C0NT1NV1TY000000000000${String(n).padStart(2, "0")}` as MessageId, threadId, runId, authorType: "agent", authorId: role.id, authorName: "Helm",
  content: "", attachments: [], toolCalls: [], createdAt: new Date(Date.UTC(2026, 11, 31, 10, 0, n)).toISOString(), ...over,
});

const inBothThemes = (name: string, tests: () => void) => describe.each(["light", "dark"])(`${name} (%s)`, (theme) => {
  beforeEach(() => { document.documentElement.dataset.theme = theme; });
  tests();
});

const PODS = [pod(laptop, "macbook"), pod(cloud, "cloud-pod"), pod(desk, "desk", "offline")];
const computersOf = (pods: readonly PodNode[]) => pods.map(({ id, status }) => ({ podId: id, online: status === "online" }));

/** This page belongs to the laptop. */
const show = (patch: Partial<HelmState> = {}) => renderState({
  mode: "live", origin: "http://127.0.0.1:4242", connectedPodId: laptop, roles: [role], threads: [chat()], messages: { [threadId]: [] },
  pods: PODS, computers: computersOf(patch.pods ?? PODS), ...patch,
});
const receive = (event: HelmStreamEvent) => act(async () => { useHelmStore.setState((state) => applyEvent(state, event)); });
const text = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent;
const items = (root: ParentNode) => [...root.querySelectorAll('[role="menuitemradio"]')].map((item) => `${item.textContent}${item.getAttribute("aria-checked") === "true" ? " ✓" : ""}`);

inBothThemes("Run on", () => {
  const pane = (over: Partial<Parameters<typeof ChatPane>[0]> = {}) => <ChatPane threadId={threadId} composerKey={threadId} role={role} body={<div />} send={async () => {}} {...over} />;

  test("lists Auto and every computer, marks the ones that are off, toggles Only this computer, and keeps the chat on the one chosen", async () => {
    show({ placement: { order: [cloud, "here"], off: [] } });
    const calls = fakeTransport({
      "threads.setPod": ({ podId, only = true }: { podId: PodId | null; only?: boolean }) => ({
        thread: chat(podId ? (only ? { pinnedPodId: podId, firstPodId: undefined } : { pinnedPodId: undefined, firstPodId: podId }) : { pinnedPodId: undefined, firstPodId: undefined }),
      }),
    });
    const { container } = await dom.mount(pane());
    await click(button(container, "Run on: Auto"));
    expect(items(container)).toEqual(["Autonow cloud-pod ✓", "cloud-pod", "deskOffline", "This machine"]);
    expect(container.textContent).toContain("Another computer goes on when this one sleeps.");

    await click(container.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[2]!);
    expect(calls.filter((call) => call.method === "threads.setPod")).toEqual([{ method: "threads.setPod", params: { threadId, podId: desk, only: true } }]);
    await click(button(container, "Run on: desk (offline)"));
    expect(items(container)[2]).toBe("deskOffline ✓");
    expect(text(container, '[role="menu"]')).toContain("This chat runs only on desk. When that computer sleeps, the chat waits for it.");

    // Toggle "Only this computer" off: runs on desk first, then another computer.
    const onlyToggle = container.querySelector<HTMLInputElement>('[role="menu"] input[type="checkbox"]')!;
    expect(onlyToggle.checked).toBe(true);
    await click(onlyToggle);
    expect(calls.at(-1)!.params).toEqual({ threadId, podId: desk, only: false });
    expect(text(container, '[role="menu"]')).toContain("This chat starts on desk when it is online. When it sleeps, another computer takes over.");

    await click(container.querySelector<HTMLElement>('[role="menuitemradio"]')!);
    expect(calls.at(-1)!.params).toEqual({ threadId, podId: null, only: true });
    button(container, "Run on: Auto");
  });

  test("Escape closes it and restores focus, Arrow keys move between choices, and with one computer there is nothing to choose", async () => {
    show();
    const { container } = await dom.mount(pane());
    const trigger = button(container, "Run on: Auto");
    await press(trigger, "ArrowDown");
    await new Promise((r) => setTimeout(r, 20));
    expect(document.activeElement?.getAttribute("role")).toBe("menuitemradio");
    await press(document.activeElement as HTMLElement, "Escape");
    expect(container.querySelector("[role=menu]")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(document.activeElement).toBe(trigger);
    await act(async () => useHelmStore.setState({ computers: [{ podId: laptop, online: true }] }));
    expect(container.querySelector("[data-run-on]")).toBeNull();
  });

  test("positionRunOnMenu clamps right-edge triggers and flips upward near the bottom of modals or narrow panes", () => {
    // Task right rail at 1360px: trigger near right edge must stay inside the viewport.
    const railPos = positionRunOnMenu({ left: 1185, right: 1320, top: 200, bottom: 228 }, { width: 1360, height: 880 }, 290, "down");
    expect(railPos.left + railPos.width).toBeLessThanOrEqual(1360 - 12);
    expect(railPos.top).toBe(232);

    // Editor modal near bottom: not enough room below, flips above trigger.
    const modalPos = positionRunOnMenu({ left: 498, right: 640, top: 630, bottom: 658 }, { width: 1360, height: 880 }, 310, "down");
    expect(modalPos.bottom).toBeDefined();
    expect(modalPos.top).toBeUndefined();

    // Narrow 420px side panel: never overflows left or right.
    const narrowPos = positionRunOnMenu({ left: 250, right: 400, top: 710, bottom: 738 }, { width: 420, height: 840 }, 300, "down");
    expect(narrowPos.left).toBeGreaterThanOrEqual(12);
    expect(narrowPos.left + narrowPos.width).toBeLessThanOrEqual(420 - 12);
    expect(narrowPos.bottom).toBeDefined();
  });

  test("a new chat starts on the computer chosen before its first message", async () => {
    show({ threads: [] });
    const sent: unknown[] = [];
    const { container } = await dom.mount(pane({ threadId: undefined, composerKey: "draft", centeredWelcome: true, body: undefined, placeholder: "Message", send: async (content, opts) => { sent.push([content, opts.runOn]); } }));
    await click(button(container, "Run on: Auto"));
    await click([...container.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent === "cloud-pod")!);
    await type(field(container, "Message"), "Hi");
    await press(field(container, "Message"), "Enter");
    expect(sent).toEqual([["Hi", { podId: cloud, only: true }]]);

    const calls = fakeTransport({ "threads.create": () => ({ thread: chat() }), "threads.send": () => ({ message: message(1) }) });
    await startDraftChat(useHelmStore.getState().call, "Hi", "Hi", [], undefined, { podId: cloud, only: true });
    await startDraftChat(useHelmStore.getState().call, "Hi", "Hi", [], undefined, { podId: cloud, only: false });
    const creates = calls.filter((c) => c.method === "threads.create");
    expect(creates[0]).toMatchObject({ method: "threads.create", params: { pinnedPodId: cloud } });
    expect(creates[0]!.params).not.toHaveProperty("firstPodId");
    expect(creates[1]).toMatchObject({ method: "threads.create", params: { firstPodId: cloud } });
    expect(creates[1]!.params).not.toHaveProperty("pinnedPodId");
  });

  test("a task without a chat yet offers no choice: its first reply can't carry one", async () => {
    show({ threads: [] });
    const { container } = await dom.mount(pane({ threadId: undefined }));
    expect(container.querySelector("[data-run-on]")).toBeNull();
  });
});

inBothThemes("Settings: the order of computers", () => {
  const order = (root: ParentNode) => [...root.querySelectorAll("[data-computer]")].map((item) => item.getAttribute("data-computer"));
  const elsewhere = "pod_01E1SEWHERE0000000000000AA" as PodId;

  test("moves a computer, saves the whole order, and leaves one it does not know where it was", async () => {
    show({ placement: { order: ["here", elsewhere, cloud], off: [] } });
    const calls = fakeTransport({ "runPlacement.set": (params: { placement: RunPlacement }) => params });
    const { container } = await dom.mount(<RunPlacementSettings />);
    expect(order(container)).toEqual(["here", cloud, desk, laptop]);
    expect(text(container, `[data-computer="${desk}"]`)).toContain("Offline");
    await click(button(container, "Move cloud-pod up"));
    expect(order(container)).toEqual([cloud, "here", desk, laptop]);
    expect(calls).toEqual([{ method: "runPlacement.set", params: { placement: { order: [cloud, "here", elsewhere, desk, laptop], off: [] } } }]);
    // Already first.
    await click(button(container, "Move cloud-pod up"));
    expect(calls).toHaveLength(1);
    await click(button(container, "Move The computer you write on down"));
    expect(order(container)).toEqual([cloud, desk, "here", laptop]);
  });

  test("a computer can be told to run no agents, and is no choice for a chat then", async () => {
    show({ placement: { order: [cloud, "here"], off: [] } });
    const calls = fakeTransport({ "runPlacement.set": (params: { placement: RunPlacement }) => params });
    const { container } = await dom.mount(<><RunPlacementSettings /><RunOnPicker onPick={() => {}} /></>);
    const toggle = container.querySelector<HTMLInputElement>(`[data-computer="${cloud}"] input`)!;
    expect(toggle.checked).toBe(true);
    await click(toggle);
    expect(calls).toEqual([{ method: "runPlacement.set", params: { placement: { order: [cloud, "here"], off: [cloud] } } }]);
    await click(button(container, "Run on: Auto"));
    expect(items(container)).toEqual(["Autonow this machine ✓", "deskOffline", "This machine"]);
    // One that is kept on it can see why nothing happens.
    const kept = await dom.mount(<RunOnPicker value={{ podId: cloud, only: true } as RunOn} onPick={() => {}} />);
    await click(button(kept.container, "Run on: cloud-pod"));
    expect(items(kept.container)).toContain("cloud-podRuns no agents ✓");
  });

  test("a refused change goes back, and an order that did not load is not written over", async () => {
    show();
    const calls = fakeTransport({ "runPlacement.set": () => { throw new Error("no room"); } });
    const { container } = await dom.mount(<RunPlacementSettings />);
    const before = order(container);
    await click(button(container, "Move desk up"));
    expect(order(container)).toEqual(before);
    expect(useHelmStore.getState().notices.at(-1)?.text).toBe("no room");
    await act(async () => useHelmStore.setState({ notLoaded: ["placement"] }));
    await click(button(container, "Move desk up"));
    expect(calls).toHaveLength(1);
  });
});

inBothThemes("What the chat says about computers", () => {
  test("waiting for a computer that is away, and working again when it is back", async () => {
    show({ runs: [run({ podId: desk, status: "queued" })], threads: [chat({ pinnedPodId: desk })] });
    for (const docked of [true, false]) {
      const { container } = await dom.mount(<ActiveRunBar threadId={threadId} docked={docked} />);
      expect(text(container, "[data-run-pause=waiting]")).toBe("Waiting for desk");
      expect(container.querySelector("[data-run-pause]")!.getAttribute("title")).toBe("This chat runs only on desk.");
      expect(container.querySelector("[data-continue-here]")).toBeNull();
    }
    await receive({ type: "run.computers", computers: PODS.map(({ id }) => ({ podId: id, online: true })) });
    expect(document.querySelector("[data-run-pause]")).toBeNull();
    expect(document.body.textContent).toContain("Queued…");
  });

  test("a computer that only the Hub connects is offered and waited for like any other", async () => {
    show({
      pods: [pod(laptop, "macbook")], podNames: { [desk]: "desk" }, computers: [{ podId: laptop, online: true }, { podId: desk, online: false }],
      runs: [run({ podId: desk, status: "queued" })],
    });
    const { container } = await dom.mount(<><ActiveRunBar threadId={threadId} docked /><RunPlacementSettings /><RunOnPicker onPick={() => {}} /></>);
    expect(text(container, "[data-run-pause=waiting]")).toBe("Waiting for desk");
    expect(text(container, `[data-computer="${desk}"]`)).toContain("Offline");
    await click(button(container, "Run on: Auto"));
    expect(items(container)).toContain("deskOffline");
  });

  test("a turn that its agent sent back waits for that computer, and the chat says so once it goes on there", async () => {
    const parts = [message(1, { podId: desk, content: "Sent the letter?" }), message(2, { podId: cloud, content: "We can go on when desk is online again." })];
    const waits = run({ podId: desk, epoch: 3, stays: true, status: "queued" });
    show({ runs: [waits], messages: { [threadId]: parts } });
    const { container } = await dom.mount(<><ThreadMessages threadId={threadId} /><ActiveRunBar threadId={threadId} docked /></>);
    const lines = () => [...container.querySelectorAll("[data-run-moved]")].map((line) => line.textContent);
    expect(text(container, "[data-run-pause=waiting]")).toBe("Waiting for desk");
    expect(container.querySelector("[data-run-pause]")!.getAttribute("title")).toContain("It goes on there by itself when desk is online again.");
    expect(lines()).toEqual(["Went on on cloud-pod after desk went to sleep. Something may be left over on desk."]);
    await receive({ type: "run.computers", computers: PODS.map(({ id }) => ({ podId: id, online: true })) });
    await receive({ type: "run.updated", run: { ...waits, status: "running" } });
    expect(container.querySelector("[data-run-pause]")).toBeNull();
    expect(lines().at(-1)).toBe("Back on desk");
    await receive({ type: "message.created", message: message(3, { podId: desk, content: "It is out." }) });
    expect(lines()).toHaveLength(2);
    expect(lines().at(-1)).toBe("Back on desk");
  });

  test("a turn held by NOBODY says it waits for a computer that can do this", async () => {
    show({ runs: [run({ podId: NOBODY, status: "queued" })] });
    const { container } = await dom.mount(<><ActiveRunBar threadId={threadId} docked /><LiveSessionRail threadId={threadId} /></>);
    expect(text(container, "[data-run-pause=waiting]")).toBe("Waits for a computer that can do this");
    expect(container.querySelector("[data-run-machine]")).toBeNull();
    expect(text(container, `[data-session-run="${runId}"] [data-session-now]`)).toBe("Waits for a computer that can do this");
  });

  test("a missed turn (skipped with error) shows its reason in the chat, while a called-off one does not", async () => {
    show({
      runs: [run({ podId: NOBODY, status: "skipped", error: "Missed: laptop was offline.", finishedAt: "2027-01-01T10:00:00.000Z" })],
    });
    const { container } = await dom.mount(<ThreadMessages threadId={threadId} />);
    expect(container.querySelector("[data-missed-run]")?.textContent).toContain("Missed: laptop was offline.");

    await act(async () => useHelmStore.setState({
      runs: [run({ podId: NOBODY, status: "skipped", summary: "Called off", error: undefined, finishedAt: "2027-01-01T10:05:00.000Z" })],
    }));
    expect(container.querySelector("[data-missed-run]")).toBeNull();
  });

  test("waiting for the Hub after the computer woke up, with a way to go on here, until the pod says it is settled", async () => {
    show({ runs: [run()] });
    const calls = fakeTransport({ "runs.continue_here": () => ({}) });
    const { container } = await dom.mount(<ActiveRunBar threadId={threadId} docked />);
    expect(container.querySelector("[data-run-pause]")).toBeNull();
    await receive({ type: "run.checking", runIds: [runId] });
    expect(text(container, "[data-run-pause=checking]")).toBe("Waiting for Helm Hub…");
    await click(button(container, "Go on here"));
    expect(calls).toEqual([{ method: "runs.continue_here", params: { runId } }]);
    await receive({ type: "run.checking", runIds: [] });
    expect(container.querySelector("[data-run-pause]")).toBeNull();
    expect(container.textContent).toContain("Thinking…");
  });

  test("the Session panel says the same about chats and work handed on", async () => {
    const other = "thr_01C0NT1NV1TY00000000000001" as ThreadId, otherRun = "run_01C0NT1NV1TY00000000000001" as RunId;
    show({
      threads: [chat(), chat({ id: other, title: "Hotels", parentThreadId: threadId, handoff: { originRunId: runId, skill: "general", effort: "low" } })],
      runs: [run({ summary: "Reading" }), run({ id: otherRun, threadId: other, podId: desk })], checkingRuns: [runId],
    });
    const { container } = await dom.mount(<LiveSessionRail threadId={threadId} />);
    const now = () => [text(container, `[data-session-run="${runId}"] [data-session-now]`), text(container, `[data-session-handoff="${other}"] [data-session-now]`)];
    expect(now()).toEqual(["Waiting for Helm Hub…", "Waiting for desk"]);
    await receive({ type: "run.checking", runIds: [] });
    await receive({ type: "run.computers", computers: PODS.map(({ id }) => ({ podId: id, online: true })) });
    expect(now()).toEqual(["Reading", "Thinking…"]);
  });

  test("what the first computer wrote stays as an earlier part, and the line between says where it went on", async () => {
    const first = message(1, { podId: laptop, content: "Looked at flights.", toolCalls: [tool("a")] });
    const cut = message(2, { podId: laptop, toolCalls: [tool("b")] });
    const then = message(3, { podId: cloud, content: "Booked the hotel.", toolCalls: [tool("c")] });
    // The two computers' tool calls would else be one group.
    expect(groupTranscriptItems([first, cut, then]).map((item) => item.kind === "tools" ? item.calls.map((call) => call.id).join() : item.kind))
      .toEqual(["a", "message", "b", "moved", "c", "message"]);

    show({ messages: { [threadId]: [first, cut, then] }, runs: [run({ podId: cloud, epoch: 2, status: "completed" })] });
    for (const hideRoutineTools of [false, true]) {
      const { container, unmount } = await dom.mount(<ThreadMessages threadId={threadId} hideRoutineTools={hideRoutineTools} />);
      const lines = container.querySelectorAll("[data-run-moved]");
      expect([...lines].map((line) => line.textContent)).toEqual(["Went on on cloud-pod after this machine went to sleep. Something may be left over on this machine."]);
      const all = container.textContent!;
      expect(all.indexOf("Looked at flights.")).toBeLessThan(all.indexOf("Went on on"));
      expect(all.indexOf("Went on on")).toBeLessThan(all.indexOf("Booked the hotel."));
      // One reply, so Helm introduces itself once.
      expect(container.querySelectorAll("header[data-citation-exclude]")).toHaveLength(1);
      await unmount();
    }
  });
});

inBothThemes("A run on another computer", () => {
  const reply = message(1).id;

  test("shows its text and tool calls as they come, and Stop stops it", async () => {
    show({ runs: [run({ podId: cloud })] });
    const calls = fakeTransport({ "runs.cancel": () => ({ run: run({ podId: cloud, status: "cancelled" }) }) });
    const { container } = await dom.mount(<><ThreadMessages threadId={threadId} /><ActiveRunBar threadId={threadId} /></>);
    await receive({ type: "message.delta", threadId, runId, messageId: reply, delta: "Checking the logs" });
    await receive({ type: "message.tool_call", threadId, runId, messageId: reply, toolCall: tool("a", { status: "running" }) });
    expect(text(container, "[data-streaming]")).toContain("Checking the logs");
    expect(container.querySelector("[data-live-tool-call=a]")!.getAttribute("data-tool-call")).toBe("running");
    expect(text(container, "[data-run-machine]")).toBe("cloud-pod");
    await click(button(container, "Stop this run"));
    expect(calls).toEqual([{ method: "runs.cancel", params: { runId } }]);
    expect(container.querySelector("[data-run-bar]")).toBeNull();
  });

  test("says that it went on there before it has written anything, and shows the new work", async () => {
    show({ runs: [run()] });
    const { container } = await dom.mount(<ThreadMessages threadId={threadId} />);
    // Written after the last saved step: the laptop lost the run, so this is no part of the reply.
    await receive({ type: "message.delta", threadId, runId, messageId: reply, delta: "Never saved" });
    await receive({ type: "run.updated", run: run({ podId: cloud, epoch: 2, status: "queued" }) });
    expect(container.textContent).not.toContain("Never saved");
    expect(text(container, "[data-run-moved]")).toBe("Went on on cloud-pod after this machine went to sleep. Something may be left over on this machine.");
    await receive({ type: "message.delta", threadId, runId, messageId: message(2).id, delta: "New work" });
    expect(text(container, "[data-streaming]")).toContain("New work");
    // Once: when the new part is in the transcript, the line stands above that part.
    await receive({ type: "message.created", message: message(0, { podId: laptop, content: "Saved" }) });
    await receive({ type: "message.created", message: message(2, { podId: cloud, content: "New work" }) });
    expect(container.querySelectorAll("[data-run-moved]")).toHaveLength(1);
  });

  test("a reload keeps the newer hold, in whichever order the answers come", () => {
    const old = run({ status: "completed" }), moved = run({ podId: cloud, epoch: 2 });
    expect(mergeRuns([run()], [moved])).toEqual([moved]);
    expect(mergeRuns([old], [moved])).toEqual([moved]);
    expect(mergeRuns([moved], [old])).toEqual([moved]);
    const stopped = run({ status: "cancelled" });
    expect(mergeRuns([moved], [stopped])).toEqual([stopped]);
  });

  test("a value cut from a live call does not load for ever", async () => {
    show();
    const { container } = await dom.mount(<ToolCallRow call={tool("a", { input: undefined, omitted: ["input"] })} live defaultOpen />);
    expect(text(container, "[data-tool-details]")).toBe("The details come with the finished reply.");
  });
});
