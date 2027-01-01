/** Opening a tool call whose values the page left out: the real chat component and `PodClient` against a real daemon. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { createElement } from "react";
import { newId, RUN_INTERRUPTED_SUMMARY, type AgentRun, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import type { HelmCore } from "../../../../packages/core/src/index";
import { TOOL_BUDGET_CHARS } from "../lib/tool-preview";

// A real daemon and the real screen: slow on a busy machine, so wait longer than the usual 5 seconds before failing.
setDefaultTimeout(30_000);

const { pod, streamStore } = await import("../lib/helm");
const { HelmCore: Core } = await import("../../../../packages/core/src/index");
const { ThreadConversation } = await import("../components/chat");

interface TestDaemon { url: string; stop(): Promise<void>; daemon: { core: HelmCore; hub: { publish(event: unknown): unknown } } }
// Loaded by path: this app's older TypeScript cannot check the daemon's sources.
const daemonHelpers: string = "../../../../packages/daemon/src/__tests__/helpers";
const { OWNER_TOKEN, cleanupDirs, startDaemon } = await import(daemonHelpers) as {
  OWNER_TOKEN: string; cleanupDirs(): void; startDaemon(): Promise<TestDaemon>;
};

const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
const sockets: WebSocket[] = [];
/** What each test changes about the connection. */
let requests: { method: string; params: Record<string, unknown> }[] = [];
let respond: (method: string, params: Record<string, unknown>, send: () => Promise<Response>) => Promise<Response>;
let daemon: TestDaemon;
let screen: Awaited<ReturnType<typeof openScreen>>;

const waitFor = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}. Screen: ${screen?.text().slice(-600)}`);
    await Bun.sleep(2);
  }
};
const shows = (text: string) => waitFor(() => screen.text().includes(text), `“${text}”`);
const sentOf = (method: string) => requests.filter((request) => request.method === method);

beforeAll(async () => {
  daemon = await startDaemon();
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    const { method, params } = JSON.parse(String(init.body)) as { method: string; params: Record<string, unknown> };
    requests.push({ method, params });
    return respond(method, params, () => real.fetch(input, init));
  }) as typeof fetch;
  // The daemon shares this process and reads `WebSocket.OPEN`, so the stub keeps the constants.
  globalThis.WebSocket = Object.assign(function (url: string, _protocols: undefined, options: object) {
    const socket = new (real.WebSocket as unknown as new (url: string, options: object) => WebSocket)(url, options);
    sockets.push(socket);
    return socket;
  }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }) as unknown as typeof WebSocket;
  pod.start();
});
afterAll(async () => {
  pod.stop();
  Object.assign(globalThis, real);
  await daemon.stop();
  cleanupDirs();
});
beforeEach(async () => {
  requests = [];
  respond = (_method, _params, send) => send();
  await pod.addPod(daemon.url, OWNER_TOKEN);
  await waitFor(() => pod.getSnapshot().streaming, "the stream");
});
afterEach(async () => {
  await screen.close();
  await pod.forget();
});

const calls = (reply: string): ToolCall[] => [
  { id: `${reply}-a`, tool: `${reply}.first`, input: { command: `${reply} input A` }, output: `${reply} output A`, status: "succeeded" },
  { id: `${reply}-b`, tool: `${reply}.second`, input: { command: `${reply} input B` }, output: "partial", error: `${reply} error B`, status: "failed" },
];
/** A chat whose newest reply uses up the page's budget, so `old` comes without its values. */
async function openChat(kind: "side_chat" | "task_thread" = "side_chat") {
  const { core } = daemon.daemon;
  const thread = core.createThread({ title: "Chat", kind, ...(kind === "task_thread" && { taskId: core.createTask({ title: "Task" } as never).id }) } as never);
  const post = (toolCalls: ToolCall[]) => core.replyToThread(thread.id, { content: "done", authorType: "agent", authorId: "agt", toolCalls } as never) as ThreadMessage;
  const old = post(calls("old"));
  await Bun.sleep(2); // A later timestamp, so the order is certain.
  const each = 1_000 + "null".length; // The input counts as well.
  const filler = Array.from({ length: Math.floor(TOOL_BUDGET_CHARS / each) }, (_, i): ToolCall => ({ id: `new-${i}`, tool: "new", input: null, output: "x".repeat(1_000), status: "succeeded" }));
  post([...filler, { id: "rest", tool: "rest", input: "y".repeat(TOOL_BUDGET_CHARS % each), status: "succeeded" }]);
  screen = await openScreen(createElement(ThreadConversation, { threadId: thread.id as ThreadId }));
  await shows("2 steps · 1 failed");
  return { old };
}
/** Expands a folded step group by its summary prefix and waits for `waitForRow` to mount. */
const expandGroup = async (prefix: string, waitForRow?: () => unknown) => {
  const button = screen.labelled(prefix, "")[0] ?? [...document.querySelectorAll<HTMLElement & { press?: () => void }>('[aria-label]')].find((el) => el.getAttribute("aria-label")?.startsWith(prefix));
  expect(button?.press).toBeDefined();
  button!.press!();
  if (waitForRow) await waitFor(() => Boolean(waitForRow()), `${prefix} expanded`);
};
/** A row is named after the call in words, with its arguments once they are loaded. */
const row = (words: string, status = "Done") => screen.labelled(words, `, ${status}`)[0]!;

test("a closed row needs no values; opening one loads its whole message once", async () => {
  await openChat();
  await expandGroup("2 steps · 1 failed", () => row("Old first"));
  expect(row("Old first").textContent).toBe("Old first  old input A▸");
  expect(row("Old second", "Failed").textContent).toBe("Old second  old input BFailed▸");
  expect(sentOf("threads.message")).toEqual([]);
  let release!: () => void;
  respond = async (method, _params, send) => {
    if (method === "threads.message") await new Promise<void>((done) => { release = done; });
    return send();
  };
  row("Old first").press!();
  row("Old second", "Failed").press!();
  await waitFor(() => screen.text().split("Loading details…").length === 3 && Boolean(release), "both rows to load");
  // Nothing of the failed call may pass for its result before the error is there.
  expect(row("Old second", "Failed").textContent).not.toContain("partial");
  release();
  await shows("old output A");
  await shows("old error B");
  row("Old first").press!();
  await waitFor(() => !screen.text().includes("old output A"), "the row to close");
  row("Old first").press!();
  await shows("old output A");
  expect(screen.text()).not.toContain("Loading details…");
  expect(sentOf("threads.message")).toHaveLength(1);
});

test("rows within the budget open without a request, and task chats load theirs too", async () => {
  await openChat("task_thread");
  await expandGroup("100 steps", () => screen.labelled("New, 99 times, Done")[0]);
  await shows("×99");
  screen.labelled("New, 99 times, Done")[0]!.press!();
  await shows("xxx");
  expect(sentOf("threads.message")).toEqual([]);
  await expandGroup("2 steps · 1 failed", () => row("Old first"));
  row("Old first").press!();
  await shows("old output A");
});

test("a failed load says so and can be retried", async () => {
  await openChat();
  await expandGroup("2 steps · 1 failed", () => row("Old first"));
  respond = (method, _params, send) => method === "threads.message" ? Promise.reject(new Error("Network request failed")) : send();
  row("Old first").press!();
  await shows("Could not load details: Network request failed");
  respond = (_method, _params, send) => send();
  screen.labelled("Retry")[0]!.press!();
  await shows("old output A");
  expect(screen.text()).not.toContain("Could not load details");
});

test("a load cut off by a dropped connection finishes by itself once the pod is back", async () => {
  await openChat();
  await expandGroup("2 steps · 1 failed", () => row("Old first"));
  let down = true;
  respond = (_method, _params, send) => down ? Promise.reject(new Error("Network request failed")) : send();
  row("Old first").press!();
  await shows("Could not load details");
  await pod.refreshHealth();
  await shows("Offline. Details load when the pod reconnects.");
  down = false;
  await pod.refreshHealth();
  await shows("old output A");
});

test("an open row keeps its values when the page is loaded again and when an event replaces the message", async () => {
  const { old } = await openChat();
  await expandGroup("2 steps · 1 failed", () => row("Old first"));
  row("Old first").press!();
  await shows("old output A");
  const pages = sentOf("threads.messages").length;
  sockets.at(-1)!.close(); // The chat loads its page again whenever the event stream comes or goes.
  await waitFor(() => sentOf("threads.messages").length > pages, "the page to load again");
  await Bun.sleep(100);
  expect(row("Old first").textContent).toContain("old output A");
  expect(sentOf("threads.message")).toHaveLength(1);
  const [first, second] = calls("old");
  (pod as unknown as { emit(event: unknown): void }).emit({ type: "message.created", message: { ...old, toolCalls: [first!, { ...second!, input: null, error: undefined, output: undefined, omitted: ["input", "error"] }] } });
  await Bun.sleep(20);
  expect(row("Old first").textContent).toContain("old output A");
  row("Old second", "Failed").press!();
  await shows("old error B");
  expect(sentOf("threads.message")).toHaveLength(1);
});

test("a pod that predates the budget sends every value, and no row needs a request", async () => {
  respond = (method, params, send) => {
    if (method !== "threads.messages") return send();
    const { toolBudgetChars: _, ...known } = params;
    return real.fetch(`${daemon.url}/api/rpc`, {
      method: "POST", headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ id: "old", method, params: known }),
    }).then(async (response) => Response.json({ ...await response.json() as object, id: lastId }));
  };
  const outer = globalThis.fetch;
  let lastId = "";
  globalThis.fetch = ((input: string, init: RequestInit) => { const body = JSON.parse(String(init.body)); if (body.method === "threads.messages") lastId = body.id; return outer(input, init); }) as typeof fetch;
  try {
    await openChat();
    await expandGroup("2 steps · 1 failed", () => row("Old first"));
    row("Old first").press!();
    await shows("old output A");
    expect(sentOf("threads.message")).toEqual([]);
  } finally { globalThis.fetch = outer; }
});

test("a reply that reached the pod in one large pull shows in the open chat", async () => {
  await openChat();
  streamStore.start();
  const { core } = daemon.daemon;
  const cloud = new Core();
  try {
    const threadId = core.listThreads({ limit: 1 }).items[0]!.id;
    cloud.pullFrom(core);
    // The run's progress, and then its answer: over the number of ops that come with events.
    for (let i = 0; i < 60; i++) cloud.retitleThread(threadId, `Title ${i}`);
    cloud.replyToThread(threadId, { content: "answer from the other machine", authorType: "agent", authorId: "agt" });
    core.applyRemoteOps(cloud.exportOpsPage(core.getSyncCursor(), 500).ops);
    await shows("answer from the other machine");
    // The first sync downloads whole chats, a later one only what changed.
    for (let i = 0; i < 60; i++) cloud.retitleThread(threadId, `Again ${i}`);
    cloud.replyToThread(threadId, { content: "and one more", authorType: "agent", authorId: "agt" });
    core.applyRemoteOps(cloud.exportOpsPage(core.getSyncCursor(), 500).ops);
    await shows("and one more");
  } finally {
    streamStore.stop();
    cloud.close();
  }
});

test("an interrupted reply names what was stopped; a waiting message stands below the reply that goes on, and can go first", async () => {
  const { core } = daemon.daemon;
  const threadId = core.createThread({ title: "Chat" }).id as ThreadId;
  const command = (id: string, toolSummary: string, status: ToolCall["status"]): ToolCall => ({ id, tool: "acp.execute", status, input: { title: `/opt/bin/${id} --all`, input: { CommandLine: `/opt/bin/${id} --all`, toolSummary } } });
  const say = (content: string) => core.replyToThread(threadId, { content, authorType: "owner", authorId: "owner" });
  say("set it up");
  await Bun.sleep(2);
  core.replyToThread(threadId, { content: "Downloading.", authorType: "agent", authorId: "agt", toolCalls: [command("fetch", "Download model", "stopped")] });
  await Bun.sleep(2);
  say("go on");
  await Bun.sleep(2);
  const base = { agentId: newId("agent"), threadId, podId: newId("pod"), epoch: 1, model: "x", inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCostUsd: 0 };
  const going: AgentRun = { ...base, id: newId("run"), status: "running", startedAt: new Date().toISOString() };
  await Bun.sleep(2);
  const waits = say("how long will it take?");
  await Bun.sleep(2);
  // The running turn took this one up.
  say("and how big?");
  await Bun.sleep(2);
  screen = await openScreen(createElement(ThreadConversation, { threadId }));
  await shows("how long will it take?");
  const messageId = newId("message");
  streamStore.handle({ type: "run.started", run: going });
  streamStore.handle({ type: "run.started", run: { ...base, id: newId("run"), status: "queued", waiting: [waits.id] } });
  streamStore.handle({ type: "message.delta", threadId, runId: going.id, messageId, delta: "All started." });
  for (const call of [command("fetch", "Download model", "running"), command("setup", "Install runtime", "running")]) streamStore.handle({ type: "message.tool_call", threadId, runId: going.id, messageId, toolCall: call });
  await shows("2 commands running · Download model");
  const text = screen.text();
  expect(text).toContain("Stopped before it was finished. Stopped with it: Download model.");
  expect(text).toContain("Waits while commands run");
  expect(text).toContain("Your message waits for: Download model, Install runtime");
  // Chronological order (oldest first, nothing upside down): waiting message stands below the live reply.
  expect(text.indexOf("go on")).toBeLessThan(text.indexOf("and how big?"));
  expect(text.indexOf("and how big?")).toBeLessThan(text.indexOf("All started."));
  expect(text.indexOf("All started.")).toBeLessThan(text.indexOf("how long will it take?"));
  expect(text.indexOf("how long will it take?")).toBeLessThan(text.indexOf("Waits while commands run"));
  expect(screen.labelled("Stop and send now")).toHaveLength(1);
  screen.labelled("Stop and send now")[0]!.press!();
  await waitFor(() => sentOf("runs.cancel").length === 1, "the run to be stopped");
  expect(sentOf("runs.cancel")[0]!.params).toEqual({ runId: going.id });
  // The pod does not know this run. Its answer has to arrive before the screen closes.
  await shows("run not found");
});

test("no waits-for row when a background command does not hold the message up; Claude's receipt is replaced by the command", async () => {
  const { core } = daemon.daemon;
  const threadId = core.createThread({ title: "Chat" }).id as ThreadId;
  const say = (authorType: "owner" | "system", content: string) => core.replyToThread(threadId, { content, authorType, authorId: authorType });
  say("owner", "download it");
  await Bun.sleep(2);
  const ownerWaits = say("owner", "how much is left?");
  await Bun.sleep(2);
  const systemWaits = say("system", "background note");
  const base = { agentId: newId("agent"), threadId, podId: newId("pod"), epoch: 1, model: "x", inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCostUsd: 0 };
  const going: AgentRun = { ...base, id: newId("run"), status: "running", startedAt: new Date().toISOString() };
  const queued: AgentRun = { ...base, id: newId("run"), status: "queued", waiting: [ownerWaits.id] };
  const claudeBg: ToolCall = {
    id: "toolu_bg", tool: "acp.execute", status: "running", background: true,
    input: { title: "Bash", input: { command: "fetch-model big", description: "Download model", run_in_background: true } },
    output: "Command running in background with ID: b1. Output is being written to: /tmp/b1.output",
  };
  screen = await openScreen(createElement(ThreadConversation, { threadId }));
  await shows("how much is left?");
  const messageId = newId("message");
  streamStore.handle({ type: "run.started", run: going });
  streamStore.handle({ type: "run.started", run: queued });
  streamStore.handle({ type: "message.delta", threadId, runId: going.id, messageId, delta: "Downloading." });
  streamStore.handle({ type: "message.tool_call", threadId, runId: going.id, messageId, toolCall: claudeBg });
  await shows("1 command running");
  // Claude's background receipt is not shown; the command itself is, and `background: true` holds nothing up.
  expect(screen.text()).toContain("fetch-model big");
  expect(screen.text()).not.toContain("Command running in background");
  expect(screen.text()).not.toContain("Your message waits for:");
  // Once the command holds the message up (e.g. another agent was chosen: `background: false`), the row appears.
  streamStore.handle({ type: "message.tool_call", threadId, runId: going.id, messageId, toolCall: { ...claudeBg, background: false } });
  await shows("Your message waits for: Download model");
  expect(screen.text()).toContain("fetch-model big");
  expect(screen.text()).not.toContain("Command running in background");
  // A system message waiting, or a finished call, shows no waits-for row.
  streamStore.handle({ type: "run.updated", run: { ...queued, waiting: [systemWaits.id] } });
  await waitFor(() => !screen.text().includes("Your message waits for:"), "system-only wait to hide row");
  streamStore.handle({ type: "run.updated", run: { ...queued, waiting: [ownerWaits.id] } });
  await shows("Your message waits for: Download model");
  streamStore.handle({ type: "message.tool_call", threadId, runId: going.id, messageId, toolCall: { ...claudeBg, background: false, status: "succeeded" } });
  await waitFor(() => !screen.text().includes("Your message waits for:"), "finished call to hide row");
});

test("a reply in two parts, with a question between them, says only under the last part that it was stopped", async () => {
  const { core } = daemon.daemon;
  const threadId = core.createThread({ title: "Chat" }).id as ThreadId;
  const run: AgentRun = { id: newId("run"), agentId: newId("agent"), threadId, podId: newId("pod"), epoch: 1, model: "x", inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCostUsd: 0, status: "cancelled" };
  for (const [authorType, content] of [["owner", "download it"], ["agent", "Download started."], ["owner", "how much is left?"], ["agent", "Half of it."]] as const) {
    await Bun.sleep(2);
    core.replyToThread(threadId, { content, authorType, authorId: authorType, ...(authorType === "agent" && { runId: run.id }) });
  }
  screen = await openScreen(createElement(ThreadConversation, { threadId }));
  await shows("Half of it.");
  streamStore.handle({ type: "run.finished", run });
  await shows("Stopped before it was finished.");
  expect(screen.text().split("Stopped before it was finished.")).toHaveLength(2);
});

test("an older reply cut short by the owner's next message says so, even after later runs finished", async () => {
  const { core } = daemon.daemon;
  const agentId = core.getDefaultRoleId()!;
  const threadId = core.createThread({ title: "Chat" }).id as ThreadId;
  const command = (id: string, toolSummary: string, status: ToolCall["status"]): ToolCall => ({
    id, tool: "acp.execute", status, input: { title: `/opt/bin/${id} --all`, input: { CommandLine: `/opt/bin/${id} --all`, toolSummary } },
  });
  core.replyToThread(threadId, { content: "set it up", authorType: "owner", authorId: "owner" });
  await Bun.sleep(2);
  const interrupted = core.startRun({ agentId, threadId, status: "running" });
  core.replyToThread(threadId, {
    content: "Downloading.", authorType: "agent", authorId: agentId, runId: interrupted.id,
    toolCalls: [command("fetch", "Download model", "stopped")],
  });
  core.updateRunStatus(interrupted.id, "cancelled", { summary: RUN_INTERRUPTED_SUMMARY });
  await Bun.sleep(2);
  core.replyToThread(threadId, { content: "how big is it?", authorType: "owner", authorId: "owner" });
  await Bun.sleep(2);
  const textOnly = core.startRun({ agentId, threadId, status: "running" });
  core.replyToThread(threadId, { content: "Let me check.", authorType: "agent", authorId: agentId, runId: textOnly.id });
  core.updateRunStatus(textOnly.id, "cancelled", { summary: RUN_INTERRUPTED_SUMMARY });
  await Bun.sleep(2);
  core.replyToThread(threadId, { content: "just the size", authorType: "owner", authorId: "owner" });
  await Bun.sleep(2);
  const latest = core.startRun({ agentId, threadId, status: "running" });
  core.replyToThread(threadId, { content: "It is 7 GB.", authorType: "agent", authorId: agentId, runId: latest.id });
  core.updateRunStatus(latest.id, "completed");

  screen = await openScreen(createElement(ThreadConversation, { threadId }));
  await shows("Interrupted by your next message. Stopped with it: Download model.");
  expect(screen.text()).toContain("Interrupted by your next message.");
  expect(screen.text()).not.toContain("Stopped before it was finished.");
});
