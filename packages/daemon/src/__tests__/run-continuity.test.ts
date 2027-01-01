import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_ALLOWED_TOOLS, helmAgentTemplate, type AgentRun, type HelmStreamEvent, type MessageId, type ModelConfig, type PodId, type RunCheckpoint, type ThreadMessage } from "@helm/protocol";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { RunTiming } from "../continuity";
import { goOnNote, UNKNOWN_RESULT } from "../continuity/earlier-part";
import { RunRecorder } from "../continuity/recorder";
import { CheckpointStore } from "../continuity/store";
import type { MockScript } from "../llm/router";
import { handleRpc } from "../rpc/daemon-rpc";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";
import { startHub } from "./hub-helper";

/**
 * A turn that outlives its computer, played with real daemons in this process: "laptop" starts turns, "cloud" may go
 * on with them. A computer that sleeps is cut off from the others; its harness is a real process.
 */

const TIMING: RunTiming = { beatMs: 100, idleBeatMs: 100, silentMs: 900, gapMs: 1_500 };
const API: ModelConfig = { provider: "anthropic", model: "claude-opus-4-8", apiKeyEnvOrRef: "env:HELM_TEST_INTERNAL_LLM" } as ModelConfig;
const ACP = {
  provider: "acp", model: "mock-large", acpPreset: "custom", acpCommand: process.execPath,
  acpArgs: [join(import.meta.dir, "fixtures", "mock-acp-agent.ts")],
} as ModelConfig;

const work = mkdtempSync(join(tmpdir(), "helm-continuity-"));
const running: TestDaemon[] = [];
const closers: (() => Promise<void>)[] = [];
/** Addresses nobody reaches, and that reach nobody. */
const cutOff = new Set<string>();

afterEach(async () => {
  cutOff.clear();
  await Promise.all(running.splice(0).map((t) => t.stop()));
  for (const close of closers.splice(0)) await close();
  cleanupDirs();
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

let folders = 0;
const newCloudFolder = () => {
  const dir = join(work, `cloud-folder-${++folders}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const cloudFolder = (t: TestDaemon) => t.daemon.hubSync.getCloudFolderPath();

interface PodOptions {
  model?: ModelConfig;
  script?: MockScript;
  dataDir?: string;
  timing?: Partial<RunTiming>;
}

async function pod(name: string, opts: PodOptions = {}): Promise<TestDaemon> {
  let self = "";
  const guarded = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const to = new URL(input instanceof Request ? input.url : String(input)).origin;
    // A computer that sleeps refuses nothing: there is just no answer, until the caller gives up.
    for (let slept = false; ; slept = true) {
      if (!cutOff.has(self) && !cutOff.has(to)) {
        if (slept) throw new Error("connection reset");
        return fetch(input, init);
      }
      init?.signal?.throwIfAborted();
      await Bun.sleep(20);
    }
  }) as typeof fetch;
  const t = await startDaemon({
    script: opts.script,
    mainAgentModel: opts.model ?? API,
    fetch: guarded,
    runTiming: { ...TIMING, ...opts.timing },
    // Never the real Cloud folder of whoever runs this.
    env: { PATH: process.env.PATH, HOME: work, HELM_CLOUD_WORKSPACE_DIR: newCloudFolder() },
    config: { podName: name, ...(opts.dataDir && { dataDir: opts.dataDir, dbPath: join(opts.dataDir, "helm.db") }) },
  });
  self = t.url;
  running.push(t);
  return t;
}

/** Laptop and cloud, directly connected and in sync. */
async function pair(laptop: PodOptions = {}, cloud: PodOptions = {}): Promise<[TestDaemon, TestDaemon]> {
  const [a, b] = [await pod("laptop", laptop), await pod("cloud", { ...cloud, model: cloud.model ?? laptop.model })];
  await connect(a, b);
  return [a, b];
}

/** With a third computer that reaches both: silence proves nothing to who reaches nobody else. */
async function three(laptop: PodOptions, cloud: PodOptions): Promise<[TestDaemon, TestDaemon]> {
  const [a, b] = await pair(laptop, cloud);
  const c = await pod("desk", { model: laptop.model });
  await connect(a, c);
  await connect(b, c);
  a.daemon.core.setRunPlacement({ order: ["here", podId(b), podId(c)] });
  await until(() => [b, c].every((t) => t.daemon.core.getRunPlacement().order.length === 3));
  return [a, b];
}

async function connect(a: TestDaemon, b: TestDaemon): Promise<void> {
  a.daemon.mesh.addPeer(b.url, "manual");
  b.daemon.mesh.addPeer(a.url, "manual");
  await a.daemon.mesh.syncNow();
  await until(() => inSync(a, b));
}

const inSync = (a: TestDaemon, b: TestDaemon) => JSON.stringify(a.daemon.core.getSyncCursor()) === JSON.stringify(b.daemon.core.getSyncCursor());
const runOn = (t: TestDaemon, runId: string): AgentRun | undefined => t.daemon.core.runs.get(runId);
const transcript = (t: TestDaemon, threadId: string): ThreadMessage[] => t.daemon.core.threads.transcript(threadId);
const podId = (t: TestDaemon): PodId => t.daemon.core.podId;
const plain = (t: TestDaemon, threadId: string) =>
  transcript(t, threadId).map((m) => ({ by: m.authorType, pod: m.podId, text: m.content, tools: m.toolCalls.map((c) => [c.id, c.status, c.error]) }));

/** The lid is closed: nothing in or out. In-process work goes on, which a real computer would not do. */
const closeLid = (t: TestDaemon) => cutOff.add(t.url);
/** The lid is open again, and the timer of its helmd comes late. */
function openLid(t: TestDaemon): void {
  cutOff.delete(t.url);
  (t.daemon.continuity as unknown as { lastTick: number }).lastTick -= 60_000;
}

async function say(t: TestDaemon, content: string, thread: { pinnedPodId?: PodId } = {}): Promise<{ threadId: string; runId: string }> {
  const chat = t.daemon.core.createThread({ title: "Chat", ...thread });
  const { runId } = await t.rpc("threads.send", { threadId: chat.id, content });
  return { threadId: chat.id, runId };
}

/** A tool that writes a line, and then takes until `finish` is called. */
function slowTool(t: TestDaemon, log: string[]): { finish: () => void } {
  let finish!: () => void;
  const finished = new Promise<void>((done) => { finish = done; });
  t.daemon.tools.register({
    name: "send_letter", title: "Send a letter", description: "Sends a letter.", input: z.object({ to: z.string() }),
    run: async ({ to }) => {
      log.push(to);
      await finished;
      return { sent: to };
    },
  });
  return { finish };
}

const toolThenText: MockScript = (_req, i) => (i === 0
  ? { text: "Writing to Ada.", toolCalls: [{ id: "call-1", name: "send_letter", input: { to: "Ada" } }] }
  : { text: "laptop's own ending" });

/** Makes the mock agent run a shell that writes a line every 50 ms. */
const ticks = (count: number, file: string) => `SHELL:for i in $(seq ${count}); do echo x >> ${file}; sleep 0.05; done:END`;
const lineCount = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0);

describe("a turn goes on on another computer", () => {
  test("the owner falls silent in the middle of a tool; once awake it learns this, writes nothing and shows the new work", async () => {
    const letters: string[] = [];
    const [laptop, cloud] = await three({ script: toolThenText }, { script: [{ text: "Ada has the letter." }] });
    const tool = slowTool(laptop, letters);
    const { threadId, runId } = await say(laptop, "Write to Ada");
    await until(() => letters.length === 1 && cloud.daemon.continuity.witness.checkpoint(runId)?.steps.some((s) => s.kind === "tool"));
    closeLid(laptop);
    const calls = laptop.llm.callCount;

    const done = await until(() => { const r = runOn(cloud, runId); return r?.status === "completed" && r; });
    expect(done).toMatchObject({ id: runId, podId: podId(cloud), epoch: 2, summary: "Ada has the letter." });
    const expected = [
      { by: "owner", pod: podId(laptop), text: "Write to Ada", tools: [] },
      { by: "agent", pod: podId(laptop), text: "Writing to Ada.", tools: [] },
      { by: "agent", pod: podId(laptop), text: "", tools: [["call-1", "failed", UNKNOWN_RESULT]] },
      { by: "agent", pod: podId(cloud), text: "Ada has the letter.", tools: [] },
    ];
    expect(plain(cloud, threadId)).toEqual(expected as never);
    // The new session knows what happened, and what nobody knows.
    const asked = JSON.stringify(cloud.llm.requests.at(-1)!.messages);
    expect(asked.indexOf("Write to Ada")).toBeLessThan(asked.indexOf("Writing to Ada."));
    for (const part of ['on the computer \\"laptop\\"', "UNKNOWN result", "send_letter to: Ada", "Writing to Ada.", "helm_wait_for_computer"]) expect(asked).toContain(part);

    openLid(laptop);
    tool.finish();
    await until(() => runOn(laptop, runId)?.status === "completed" && inSync(laptop, cloud));
    await Bun.sleep(300);
    expect(plain(laptop, threadId)).toEqual(expected as never);
    expect(plain(cloud, threadId)).toEqual(expected as never);
    expect(laptop.llm.callCount).toBe(calls);
    expect(laptop.daemon.continuity.holds(runId)).toBe(false);
    expect(letters).toEqual(["Ada"]);
  }, 20_000);

  test("the owner says that it sleeps: its harness and the shell in it stop, the other goes on at once, and after waking they are killed", async () => {
    const file = join(work, "ticks");
    const [laptop, cloud] = await pair({ model: ACP, timing: { silentMs: 60_000 } }, { timing: { silentMs: 60_000 } });
    const { threadId, runId } = await say(laptop, ticks(200, file));
    await until(() => lineCount(file) > 3 && cloud.daemon.continuity.witness.checkpoint(runId)?.steps.some((s) => s.kind === "tool"));

    const news: string[] = [];
    cloud.daemon.hub.subscribe(({ event }) => { if (event.type === "pod.status" && event.podId === podId(laptop)) news.push(event.status); });
    await laptop.rpc("power.sleeping");
    closeLid(laptop);
    await Bun.sleep(100);
    const lines = lineCount(file);
    await until(() => runOn(cloud, runId)?.status === "completed");
    // An open chat can say which computer it waits for.
    expect(news.at(-1)).toBe("offline");
    expect(lineCount(file)).toBe(lines);
    expect(plain(cloud, threadId).slice(1)).toEqual([
      { by: "agent", pod: podId(laptop), text: "Running it.", tools: [["sh-1", "failed", UNKNOWN_RESULT]] },
      { by: "agent", pod: podId(cloud), text: "Went on and finished.", tools: [] },
    ] as never);

    cutOff.clear();
    await laptop.rpc("power.woke");
    await until(() => runOn(laptop, runId)?.status === "completed" && !laptop.daemon.runtime.harnessProcesses().length);
    await Bun.sleep(200);
    expect(lineCount(file)).toBe(lines);
    expect(plain(laptop, threadId)).toEqual(plain(cloud, threadId));
  }, 20_000);

  test("a computer that slept while a turn waited for its files asks whose it is before it starts", async () => {
    const [laptop, cloud] = await three({ script: [{ text: "from the laptop" }] }, { script: [{ text: "from the cloud" }] });
    let arrive!: () => void;
    let waiting = false;
    const files = new Promise<void>((done) => { arrive = done; });
    laptop.daemon.hubSync.fetchAttachments = async () => { waiting = true; await files; };
    const { threadId, runId } = await say(laptop, "Read the report");
    await until(() => waiting && runOn(cloud, runId));
    closeLid(laptop);
    await until(() => runOn(cloud, runId)?.status === "completed");
    expect(runOn(laptop, runId)).toMatchObject({ status: "queued", epoch: 1 });
    const started: number[] = [];
    laptop.daemon.core.subscribe((e) => { if (e.type === "run.updated" && e.run.status === "running" && e.run.podId === podId(laptop)) started.push(e.run.epoch); });
    openLid(laptop);
    arrive();
    await until(() => runOn(laptop, runId)?.status === "completed" && inSync(laptop, cloud));
    await Bun.sleep(300);
    expect(started).toEqual([]);
    expect(laptop.llm.callCount).toBe(0);
    expect(plain(laptop, threadId).map((m) => m.text)).toEqual(["Read the report", "from the cloud"]);
  }, 20_000);

  test("a computer that wakes before anybody went on finishes the turn itself", async () => {
    const file = join(work, "early");
    // The cloud pod cannot take it: no such harness there.
    const [laptop, cloud] = await pair({ model: ACP }, { model: API });
    laptop.daemon.core.upsertRole({ role: { ...helmAgentTemplate(), modelConfig: ACP, allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS], podOverrides: { [podId(cloud)]: { acpCommand: "/nowhere/agent" } } } });
    const { threadId, runId } = await say(laptop, ticks(12, file));
    await until(() => lineCount(file) > 2);
    await laptop.rpc("power.sleeping");
    await Bun.sleep(100);
    const lines = lineCount(file);
    await Bun.sleep(1_500);
    expect(lineCount(file)).toBe(lines);
    expect(runOn(cloud, runId)).toMatchObject({ epoch: 1, podId: podId(laptop) });

    await laptop.rpc("power.woke");
    await until(() => runOn(laptop, runId)?.status === "completed");
    expect(lineCount(file)).toBe(12);
    expect(runOn(laptop, runId)).toMatchObject({ epoch: 1, podId: podId(laptop) });
    expect(plain(laptop, threadId).at(-1)).toMatchObject({ text: "Running it.\n\nThe shell is done.", tools: [["sh-1", "succeeded", undefined]] });
  }, 20_000);

  test("sleep leaves no process stopped: the next turn in an idle harness runs, and so does a command outside of any turn", async () => {
    const [laptop] = await pair({ model: ACP });
    const { threadId, runId } = await say(laptop, "Hello");
    await until(() => runOn(laptop, runId)?.status === "completed");
    const [harness] = laptop.daemon.runtime.harnessProcesses();
    laptop.daemon.cli.register({ name: "sleep", path: "/bin/sleep" });
    const sleeper = laptop.daemon.cli.run({ cli: "sleep", args: ["2"] });
    const state = (pid: number) => Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
    await laptop.rpc("power.sleeping");
    await Bun.sleep(200);
    await laptop.rpc("power.woke");
    const next = await laptop.rpc("threads.send", { threadId, content: "And again" });
    await until(() => runOn(laptop, next.runId)?.status === "completed");
    expect(laptop.daemon.runtime.harnessProcesses()[0]?.pid).toBe(harness!.pid);
    expect(state(harness!.pid)).not.toContain("T");
    expect(await sleeper).toMatchObject({ exitCode: 0, timedOut: false });
  }, 20_000);

  test("a pinned chat waits for its computer", async () => {
    const letters: string[] = [];
    const [laptop, cloud] = await pair({ script: toolThenText });
    const tool = slowTool(laptop, letters);
    const { runId } = await say(laptop, "Write to Ada", { pinnedPodId: podId(laptop) });
    await until(() => letters.length === 1 && cloud.daemon.continuity.witness.checkpoint(runId)?.movable === false);
    closeLid(laptop);
    await Bun.sleep(1_800);
    expect(runOn(cloud, runId)).toMatchObject({ epoch: 1, podId: podId(laptop), status: "running" });
    openLid(laptop);
    tool.finish();
    await until(() => runOn(cloud, runId)?.status === "completed");
    expect(runOn(cloud, runId)).toMatchObject({ epoch: 1, podId: podId(laptop), summary: "laptop's own ending" });
  }, 20_000);

  test("a chat kept on one computer runs there, also when its last turn still works on another one", async () => {
    const letters: string[] = [];
    const [laptop, cloud] = await pair({ script: [{ text: "read it on the laptop" }] }, { script: toolThenText });
    const tool = slowTool(cloud, letters);
    const { threadId, runId } = await say(cloud, "Write to Ada");
    await until(() => letters.length === 1 && runOn(laptop, runId)?.status === "running");
    await cloud.rpc("threads.setPod", { threadId, podId: podId(laptop) });
    await until(() => laptop.daemon.core.getThread(threadId)?.pinnedPodId);
    const { runId: next } = await laptop.rpc("threads.send", { threadId, content: "Read my local file" });
    await Bun.sleep(700);
    // It waits for the answer before it, but not on the other computer.
    expect(runOn(laptop, next)).toMatchObject({ podId: podId(laptop), epoch: 1, status: "queued" });
    tool.finish();
    await until(() => runOn(laptop, next)?.status === "completed");
    expect(runOn(laptop, next)).toMatchObject({ podId: podId(laptop), epoch: 1, summary: "read it on the laptop" });
    expect(JSON.stringify(laptop.llm.requests.at(-1)!.messages)).toContain("laptop's own ending");
  }, 20_000);

  test("an agent that cannot know whether a step happened waits for the first computer, and ends the turn there", async () => {
    const letters: string[] = [];
    const wait = { text: "", toolCalls: [{ id: "wait-2", name: "helm_wait_for_computer", input: {} }] };
    const script: MockScript = (req, i) => {
      const asked = JSON.stringify(req.messages);
      if (!asked.includes("You are back on")) return (toolThenText as Extract<MockScript, Function>)(req, i);
      // It waits for nobody any more.
      return asked.includes("no other computer to wait for") ? { text: "Ada has it: I looked." } : wait;
    };
    const [laptop, cloud] = await pair({ script }, { script: [
      { text: "The letter may be out already.", toolCalls: [{ id: "wait-1", name: "helm_wait_for_computer", input: {} }] },
      { text: "We can go on when laptop is online again." },
      { text: "It is sunny." },
    ] });
    slowTool(laptop, letters);
    const { threadId, runId } = await say(laptop, "Write to Ada");
    await until(() => letters.length === 1 && cloud.daemon.continuity.witness.checkpoint(runId)?.steps.some((s) => s.kind === "tool"));
    await laptop.rpc("power.sleeping");
    closeLid(laptop);

    await until(() => runOn(cloud, runId)?.epoch === 3);
    const note = JSON.stringify(cloud.llm.requests[0]!.messages);
    expect(note).toContain("Something may be left over on");
    expect(note).toContain("We can go on when laptop is online again.");
    expect(note).toContain("UNKNOWN");
    const waits = { podId: podId(laptop), epoch: 3, status: "queued", stays: true } as const;
    expect(runOn(cloud, runId)).toMatchObject(waits);
    expect(plain(cloud, threadId).at(-1)).toMatchObject({ pod: podId(cloud), text: "We can go on when laptop is online again." });

    // The chat is not stuck meanwhile, and nobody takes the turn again.
    const other = await cloud.rpc("threads.send", { threadId, content: "And the weather?" });
    await until(() => runOn(cloud, other.runId)?.status === "completed");
    expect(runOn(cloud, other.runId)).toMatchObject({ podId: podId(cloud), summary: "It is sunny." });
    expect(cloud.llm.requests.at(-1)!.system).toContain('waits for the computer "laptop"');
    await Bun.sleep(2 * TIMING.silentMs);
    expect(runOn(cloud, runId)).toMatchObject(waits);

    cutOff.clear();
    await laptop.rpc("power.woke");
    await until(() => runOn(cloud, runId)?.status === "completed");
    expect(runOn(cloud, runId)).toMatchObject({ podId: podId(laptop), epoch: 3, summary: "Ada has it: I looked." });
    await until(() => inSync(laptop, cloud));
    expect(plain(laptop, threadId)).toEqual(plain(cloud, threadId));
    expect(plain(laptop, threadId).filter((m) => m.by === "agent").map((m) => m.text).filter(Boolean))
      .toEqual(["Writing to Ada.", "The letter may be out already.", "We can go on when laptop is online again.", "It is sunny.", "Ada has it: I looked."]);
    expect(letters).toEqual(["Ada"]);
    const back = JSON.stringify(laptop.llm.requests.at(-2)!.messages);
    expect(back).toContain("until it had to wait for what is only here");
    expect(back).not.toContain("helm_wait_for_computer");
  }, 30_000);

  test("a turn that came from nowhere has no computer to wait for", async () => {
    const t = await pod("laptop", { script: [{ text: "", toolCalls: [{ id: "wait-1", name: "helm_wait_for_computer", input: {} }] }, { text: "done" }] });
    const { threadId, runId } = await say(t, "Hi");
    await until(() => runOn(t, runId)?.status === "completed");
    expect(transcript(t, threadId).flatMap((m) => m.toolCalls)).toMatchObject([{ status: "failed", error: expect.stringContaining("no other computer to wait for") }]);
  });

  test("a computer that runs no agents takes no turn: not a new one, not a moved one, and not one kept on it", async () => {
    const letters: string[] = [];
    const [laptop, cloud] = await pair({ script: toolThenText }, { script: [{ text: "from the cloud" }] });
    slowTool(laptop, letters);
    const off = async (...pods: TestDaemon[]) => {
      laptop.daemon.core.setRunPlacement({ order: ["here"], off: pods.map(podId) });
      await until(() => cloud.daemon.core.getRunPlacement().off.length === pods.length);
    };
    await until(() => laptop.daemon.core.settings.get(`run_pod.${podId(cloud)}`, null));
    await off(laptop);
    expect(laptop.daemon.core.listPods().computers.find((c) => c.podId === podId(laptop))).toMatchObject({ online: true, off: true });
    const first = await say(laptop, "Hello");
    await until(() => runOn(laptop, first.runId)?.status === "completed");
    expect(runOn(laptop, first.runId)).toMatchObject({ podId: podId(cloud), summary: "from the cloud" });
    const kept = await say(laptop, "Hello", { pinnedPodId: podId(laptop) });
    await until(() => runOn(laptop, kept.runId)?.status === "failed");
    expect(runOn(laptop, kept.runId)!.error).toContain("runs no agents");
    // Named by whoever started it: it goes on to the next one.
    const named = await laptop.rpc("threads.send", { threadId: laptop.daemon.core.createThread({ title: "Named" }).id, content: "Hi", targetPodId: podId(laptop) });
    await until(() => runOn(laptop, named.runId)?.status === "completed");
    expect(runOn(laptop, named.runId)).toMatchObject({ podId: podId(cloud), epoch: 2 });

    await off(cloud);
    const { runId } = await say(laptop, "Write to Ada");
    await until(() => letters.length === 1 && cloud.daemon.continuity.witness.checkpoint(runId)?.steps.length);
    await laptop.rpc("power.sleeping");
    closeLid(laptop);
    await Bun.sleep(3_000);
    expect(runOn(cloud, runId)).toMatchObject({ podId: podId(laptop), epoch: 1 });
    // A chat started on a computer that runs none waits for one that does.
    const later = await say(cloud, "Anybody?");
    expect(runOn(cloud, later.runId)).toMatchObject({ podId: podId(laptop), status: "queued" });
  }, 30_000);

  test("a turn cancelled while its computer sleeps moves nowhere, and stops there", async () => {
    const file = join(work, "cancelled");
    const [laptop, cloud] = await pair({ model: ACP });
    const { threadId, runId } = await say(laptop, ticks(200, file), { pinnedPodId: podId(laptop) });
    await until(() => lineCount(file) > 2 && runOn(cloud, runId)?.status === "running");
    await laptop.rpc("power.sleeping");
    closeLid(laptop);
    await Bun.sleep(50);
    const lines = lineCount(file);
    await cloud.rpc("runs.cancel", { runId });
    cloud.daemon.core.setThreadPod(threadId, null);
    await Bun.sleep(1_200);
    expect(runOn(cloud, runId)).toMatchObject({ status: "cancelled", epoch: 1 });

    cutOff.clear();
    await laptop.rpc("power.woke");
    await until(() => runOn(laptop, runId)?.status === "cancelled" && inSync(laptop, cloud) && transcript(cloud, threadId).length === 2);
    await Bun.sleep(200);
    expect(lineCount(file)).toBe(lines);
    // Like any stopped turn, it keeps what it had written.
    expect(plain(cloud, threadId).at(-1)).toMatchObject({ pod: podId(laptop), text: "Running it.", tools: [["sh-1", "failed", expect.any(String)]] });
  }, 20_000);

  test("a queued turn of a computer that is gone moves too, and keeps its place behind the one before it", async () => {
    const letters: string[] = [];
    const seen: string[] = [];
    const [laptop, cloud] = await three({ script: toolThenText }, { script: (req) => { const text = JSON.stringify(req.messages); seen.push(text); return { text: `answer ${seen.length}` }; } });
    slowTool(laptop, letters);
    const { threadId, runId } = await say(laptop, "Write to Ada");
    await until(() => letters.length === 1 && cloud.daemon.continuity.witness.checkpoint(runId)?.steps.length && runOn(cloud, runId)?.status === "running");
    // Sent on the cloud pod: it waits on the laptop, where the chat is worked on.
    const second = await cloud.rpc("threads.send", { threadId, content: "And to Bob" });
    expect(runOn(cloud, second.runId)).toMatchObject({ podId: podId(laptop), status: "queued" });
    await until(() => runOn(laptop, second.runId));
    closeLid(laptop);
    await until(() => runOn(cloud, second.runId)?.status === "completed");
    expect(runOn(cloud, runId)).toMatchObject({ status: "completed", podId: podId(cloud), summary: "answer 1" });
    expect(runOn(cloud, second.runId)).toMatchObject({ podId: podId(cloud), epoch: 2, summary: "answer 2" });
    expect(seen[1]).toContain("answer 1");
  }, 20_000);

  test("another computer sees the turn live, also when it comes in the middle", async () => {
    const letters: string[] = [];
    const script: MockScript = async (req, i) => {
      if (i) await Bun.sleep(400);
      return (toolThenText as Extract<MockScript, Function>)(req, i);
    };
    const [laptop, cloud] = await pair({ script });
    const events: HelmStreamEvent[] = [];
    cloud.daemon.hub.subscribe(({ event }) => void events.push(event));
    const tool = slowTool(laptop, letters);
    const { threadId, runId } = await say(laptop, "Write to Ada");
    const call = await until(() => events.find((e) => e.type === "message.tool_call" && e.runId === runId));
    expect(call).toMatchObject({ threadId, toolCall: { id: "call-1", tool: "send_letter", status: "running" } });
    expect(cloud.daemon.continuity.liveMessages()).toMatchObject([{ runId, tools: [{ call: { id: "call-1" } }] }]);
    tool.finish();
    await until(() => events.some((e) => e.type === "message.tool_call" && e.toolCall.status === "succeeded"));
    await until(() => runOn(cloud, runId)?.status === "completed");
    expect(cloud.daemon.continuity.liveMessages()).toEqual([]);
  }, 20_000);
});

describe("nobody can say who has the turn", () => {
  test("it is held after sleep, clients hear so, and the owner can go on here", async () => {
    const file = join(work, "alone");
    const [laptop, cloud] = await pair({ model: ACP, timing: { silentMs: 60_000 } });
    const events: HelmStreamEvent[] = [];
    laptop.daemon.hub.subscribe(({ event }) => void events.push(event));
    const { runId } = await say(laptop, ticks(12, file));
    await until(() => lineCount(file) > 2);
    cutOff.add(cloud.url);
    (laptop.daemon.continuity as unknown as { lastTick: number }).lastTick -= 60_000;
    await until(() => laptop.daemon.continuity.holds(runId));
    await Bun.sleep(100);
    const lines = lineCount(file);
    expect(events.findLast((e) => e.type === "run.checking")).toEqual({ type: "run.checking", runIds: [runId as AgentRun["id"]] });
    await Bun.sleep(500);
    expect(lineCount(file)).toBe(lines);
    expect(lines).toBeLessThan(12);

    await laptop.rpc("runs.continue_here", { runId });
    await until(() => runOn(laptop, runId)?.status === "completed");
    expect(lineCount(file)).toBe(12);
    expect(events.findLast((e) => e.type === "run.checking")).toEqual({ type: "run.checking", runIds: [] });
    await expect(laptop.rpc("runs.continue_here", { runId })).rejects.toThrow("not held still");
  }, 20_000);

  test("going on here continues both turns of one harness process, and a turn that came meanwhile", async () => {
    const files = ["left", "right"].map((name) => join(work, name));
    const [laptop, cloud] = await pair({ model: ACP, timing: { silentMs: 60_000 } });
    const turns = [await say(laptop, ticks(40, files[0]!)), await say(laptop, ticks(40, files[1]!))];
    await until(() => files.every((file) => lineCount(file) > 2));
    expect(laptop.daemon.runtime.harnessProcesses()).toHaveLength(1);
    cutOff.add(cloud.url);
    (laptop.daemon.continuity as unknown as { lastTick: number }).lastTick -= 60_000;
    await until(() => turns.every((t) => laptop.daemon.continuity.holds(t.runId)));
    const third = await say(laptop, "Hello");
    await until(() => laptop.daemon.continuity.holds(third.runId));
    await laptop.rpc("runs.continue_here", { runId: turns[0]!.runId });
    await until(() => [...turns, third].every((t) => runOn(laptop, t.runId)?.status === "completed"), 10_000);
    expect(files.map(lineCount)).toEqual([40, 40]);
  }, 20_000);

  test("only this computer may say that it sleeps", async () => {
    const t = await pod("laptop");
    for (const method of ["power.sleeping", "power.woke", "runs.continue_here"]) {
      const res = await handleRpc(t.daemon, { id: "1", method, params: { runId: "run_01MB6QTA25T4ZCYSVC430ZVR9S" } }, { actorId: "owner", actorType: "owner", actorName: "Owner" });
      expect(res).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
  });
});

test("a secret that the owner gave as a file is no finished step: the file is gone", async () => {
  const { daemon: { core } } = await pod("laptop");
  const role = core.getRole(core.getDefaultRoleId()!)!;
  const thread = core.createThread({ title: "Chat" });
  const run = core.startRun({ agentId: role.id, threadId: thread.id, status: "running" });
  const call = (id: string, output: unknown) => ({ id, tool: "mcp__helm__helm_request_secret", input: { title: id }, status: "succeeded" as const, output });
  core.replyToThread(thread.id, {
    authorType: "agent", authorId: role.id, authorName: "Helm", runId: run.id, content: "",
    toolCalls: [call("as a file", { status: "submitted", delivery: "file", results: { key: { kind: "file", path: "/tmp/helm-secret-1/key" } } }), call("as a name", { status: "submitted", delivery: "secretRef" })],
  });
  const note = goOnNote(core, { ...run, epoch: 2 }, core.threads.recentTranscript(thread.id, 10), { synced: false, behind: [] })!;
  const [finished, lost] = note.split("Secrets that the owner gave as a file.");
  expect(finished).toContain("as a name");
  expect(finished).not.toContain("as a file");
  expect(lost).toContain("as a file");
  expect(note).not.toContain("/tmp/helm-secret-1");
});

test("what a turn did is on disk step by step, also when the last line was cut off by a crash", () => {
  const dir = join(work, "store");
  const store = new CheckpointStore(dir);
  const of = { runId: "run_01MB6QTA25T4ZCYSVC430ZVR9S", threadId: "thr_01MB6QTA25T4ZCYSVC430ZVR9S", podId: "pod_01MB6QTA25T4ZCYSVC430ZVR9S", epoch: 1 } as unknown as RunCheckpoint;
  const record = new RunRecorder(of);
  const event = { type: "message.tool_call" as const, threadId: of.threadId, runId: of.runId, messageId: "msg_01MB6QTA25T4ZCYSVC430ZVR9S" as MessageId };
  let written = 0;
  const file = join(dir, `${of.runId}.jsonl`);
  for (let n = 0; n < 200; n++) {
    record.add({ ...event, toolCall: { id: `c${n}`, tool: "Bash", input: {}, status: "succeeded", output: "x".repeat(1_000) } });
    const before = existsSync(file) ? statSync(file).size : 0;
    store.save(record.snapshot(true));
    written += Math.abs(statSync(file).size - before);
  }
  expect(store.load(of.runId)).toEqual(record.snapshot(true));
  // Not all of it again with every step: that would be 20 MB.
  expect(written).toBeLessThan(2_000_000);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  appendFileSync(file, '{"runId":"run_01');
  expect(new CheckpointStore(dir).load(of.runId)).toEqual(record.snapshot(true));
  writeFileSync(`${file}.tmp`, "half");
  store.sweep(new Set([of.runId]));
  expect([existsSync(file), existsSync(`${file}.tmp`)]).toEqual([true, false]);
  store.sweep(new Set());
  expect(existsSync(file)).toBe(false);
});

describe("a helmd that is started again", () => {
  let dirs = 0;
  const dir = () => join(work, `pod-${++dirs}`);

  test("goes on with its turn from the last step", async () => {
    const dataDir = dir();
    const letters: string[] = [];
    const first = await pod("laptop", { dataDir, script: toolThenText });
    slowTool(first, letters);
    const { threadId, runId } = await say(first, "Write to Ada");
    await until(() => letters.length === 1);
    running.splice(running.indexOf(first), 1);
    await first.daemon.stop({ restarting: true });

    const next = await pod("laptop", { dataDir, script: [{ text: "Ada has it." }] });
    await until(() => runOn(next, runId)?.status === "completed");
    expect(runOn(next, runId)).toMatchObject({ epoch: 2, podId: podId(next), summary: "Ada has it." });
    expect(plain(next, threadId).slice(1).map(({ text, tools }) => [text, tools.length])).toEqual([["Writing to Ada.", 0], ["", 1], ["Ada has it.", 0]]);
    expect(JSON.stringify(next.llm.requests.at(-1)!.messages)).toContain("Helm was restarted in the middle of it");
  }, 20_000);

  test("gives up on a turn that was started too often", async () => {
    const dataDir = dir();
    const first = await pod("laptop", { dataDir, script: toolThenText });
    slowTool(first, []);
    const { runId } = await say(first, "Write to Ada");
    await until(() => runOn(first, runId)?.status === "running");
    const { core } = first.daemon;
    running.splice(running.indexOf(first), 1);
    first.daemon.runtime.stop();
    for (const epoch of [2, 3, 4, 5]) core.moveRun(runId, { podId: core.podId, epoch });
    await first.daemon.stop({ restarting: true });
    // Five starts, and the helmd that was working on the fifth died.
    const db = await pod("laptop", { dataDir, script: toolThenText });
    slowTool(db, []);
    await until(() => runOn(db, runId)?.status === "running");
    running.splice(running.indexOf(db), 1);
    await db.daemon.stop({ restarting: true });
    const last = await pod("laptop", { dataDir });
    await until(() => runOn(last, runId)?.status === "failed");
    expect(runOn(last, runId)).toMatchObject({ epoch: 6, error: "started 5 times without finishing" });
  }, 20_000);

  test("a turn of a pod that shuts down is taken at once", async () => {
    const letters: string[] = [];
    const [laptop, cloud] = await pair({ script: toolThenText, timing: { silentMs: 60_000 } }, { script: [{ text: "Taken." }], timing: { silentMs: 60_000 } });
    slowTool(laptop, letters);
    const { runId } = await say(laptop, "Write to Ada");
    await until(() => letters.length === 1 && cloud.daemon.continuity.witness.checkpoint(runId)?.steps.some((s) => s.kind === "tool"));
    running.splice(running.indexOf(laptop), 1);
    await laptop.stop();
    await until(() => runOn(cloud, runId)?.status === "completed");
    expect(runOn(cloud, runId)).toMatchObject({ podId: podId(cloud), epoch: 2, summary: "Taken." });
  }, 20_000);
});

describe("computers that only the Hub connects", () => {
  async function onHub(hub: Awaited<ReturnType<typeof startHub>>, name: string, { files = false, ...opts }: PodOptions & { files?: boolean } = {}): Promise<TestDaemon> {
    const t = await pod(name, opts);
    t.daemon.secrets.set("hub_key", hub.memberKey);
    await t.daemon.hubClient.configure({ url: hub.hub.ctx.publicUrl, apiKeyRef: "secret:hub_key", enabled: true, syncData: true, cloudFolderEnabled: files });
    return t;
  }

  test("messages arrive within 2 s, one of two takes the turn, and the sleeper learns it from the Hub", async () => {
    const hub = await startHub("continuity@example.com");
    closers.push(hub.stop);
    const letters: string[] = [];
    const laptop = await onHub(hub, "laptop", { script: toolThenText });
    const others = [await onHub(hub, "cloud", { script: [{ text: "from cloud" }] }), await onHub(hub, "desk", { script: [{ text: "from desk" }] })];
    const all = [laptop, ...others];
    await until(() => all.every((t) => all.every((other) => t.daemon.core.settings.get(`run_pod.${podId(other)}`, null))), 8_000);
    const tool = slowTool(laptop, letters);
    const sentAt = Date.now();
    const { threadId, runId } = await say(laptop, "Write to Ada");
    await until(() => others.every((t) => runOn(t, runId) && transcript(t, threadId).length));
    expect(Date.now() - sentAt).toBeLessThan(2_000);
    await until(() => others.every((t) => t.daemon.continuity.witness.checkpoint(runId)?.steps.some((s) => s.kind === "tool")));
    closeLid(laptop);
    await until(() => others.every((t) => runOn(t, runId)?.status === "completed"), 8_000);
    const takers = others.filter((t) => t.llm.requests.some((r) => JSON.stringify(r.messages).includes("helm-go-on")));
    expect(takers).toHaveLength(1);
    expect(runOn(others[0]!, runId)).toMatchObject({ epoch: 2, podId: podId(takers[0]!) });

    openLid(laptop);
    tool.finish();
    await until(() => runOn(laptop, runId)?.status === "completed");
    await until(() => plain(laptop, threadId).length === 4);
    expect(plain(laptop, threadId)).toEqual(plain(others[0]!, threadId));
    expect(letters).toEqual(["Ada"]);
  }, 30_000);

  test("the others hear at once what a computer can run after the agent changed", async () => {
    const [laptop, cloud] = await pair();
    await Bun.sleep(300);
    laptop.daemon.core.upsertRole({ role: { ...helmAgentTemplate(), modelConfig: ACP } });
    await until(() => laptop.daemon.core.settings.get<{ harnesses: string[] }>(`run_pod.${podId(cloud)}`, { harnesses: [] }).harnesses.includes(`command:${process.execPath}`));
  }, 20_000);

  test("a chat kept on the first computer of the owner's order runs there", async () => {
    const hub = await startHub("placement@example.com");
    closers.push(hub.stop);
    const phone = await onHub(hub, "phone");
    const cloud = await onHub(hub, "cloud", { script: [{ text: "from the cloud" }] });
    await until(() => phone.daemon.core.settings.get(`run_pod.${podId(cloud)}`, null) && phone.daemon.continuity.online().includes(podId(cloud)), 8_000);
    phone.daemon.core.setRunPlacement({ order: [podId(cloud), "here"] });
    // It is no pod here, but clients can still offer it, and say so when it sleeps.
    const listed = () => phone.daemon.core.listPods();
    expect(listed().pods.map((p) => p.id)).not.toContain(podId(cloud));
    expect(listed()).toMatchObject({ podNames: { [podId(cloud)]: "cloud" }, computers: [{ podId: podId(phone), online: true }, { podId: podId(cloud), online: true }] });
    const { runId } = await say(phone, "Hello");
    await until(() => runOn(phone, runId)?.status === "completed");
    expect(runOn(phone, runId)).toMatchObject({ podId: podId(cloud), epoch: 1, summary: "from the cloud" });
    const news: HelmStreamEvent[] = [];
    phone.daemon.hub.subscribe(({ event }) => void news.push(event));
    await cloud.rpc("power.sleeping");
    await until(() => news.some((e) => e.type === "run.computers" && e.computers.some((c) => c.podId === podId(cloud) && !c.online)));
    expect(listed().computers).toContainEqual({ podId: podId(cloud), online: false });
  }, 20_000);

  /** Two that know what the other one can run. */
  async function two(laptop: PodOptions & { files?: boolean }, cloud: PodOptions & { files?: boolean }): Promise<[TestDaemon, TestDaemon]> {
    const hub = await startHub(`${crypto.randomUUID()}@example.com`);
    closers.push(hub.stop);
    const pods = [await onHub(hub, "laptop", laptop), await onHub(hub, "cloud", cloud)] as const;
    await until(() => pods.every((t) => pods.every((other) => t.daemon.core.settings.get(`run_pod.${podId(other)}`, null))), 8_000);
    return [...pods];
  }
  const atTool = (t: TestDaemon, runId: string) => () => t.daemon.continuity.witness.checkpoint(runId)?.steps.some((s) => s.kind === "tool");

  test("a file attached on one computer is there when the turn begins on another one, and when it goes on there", async () => {
    const letters: string[] = [];
    const [laptop, cloud] = await two({ script: toolThenText }, { script: [{ text: "read" }] });
    slowTool(laptop, letters);
    const attach = (text: string) => laptop.daemon.attachments.save({ bytes: new TextEncoder().encode(text), name: "note.txt", mimeType: "text/plain" });
    const asked = () => JSON.stringify(cloud.llm.requests.at(-1)!.messages);
    const send = async (note: string, pinnedPodId?: PodId) => {
      const { id: threadId } = laptop.daemon.core.createThread({ title: "Chat", ...(pinnedPodId && { pinnedPodId }) });
      return (await laptop.rpc<{ runId: string }>("threads.send", { threadId, content: "read it", attachments: [attach(note)] })).runId;
    };
    const there = await send("the first note", podId(cloud));
    await until(() => runOn(laptop, there)?.status === "completed", 10_000);
    expect(asked()).toContain("the first note");

    const moved = await send("the second note");
    await until(() => letters.length === 1 && atTool(cloud, moved)(), 8_000);
    await laptop.rpc("power.sleeping");
    closeLid(laptop);
    await until(() => runOn(cloud, moved)?.status === "completed", 10_000);
    expect(asked()).toContain("the second note");
    expect(asked()).not.toContain("not available on this pod");
  }, 40_000);

  test("what a turn wrote into the Cloud folder goes up before its computer leaves; what did not is named", async () => {
    const letters: string[] = [];
    const script: MockScript = (_req, i) => ({ text: "", toolCalls: [{ id: `call-${i}`, name: "send_letter", input: { to: "Ada" } }] });
    const [laptop, cloud] = await two({ script, files: true }, { script: [{ text: "went on" }], files: true });
    slowTool(laptop, letters);
    await laptop.daemon.hubSync.syncNow();
    await cloud.daemon.hubSync.syncNow();
    const [mine, theirs] = [cloudFolder(laptop), cloudFolder(cloud)];
    const inTurn = async (write: () => void, { awakeFor }: { awakeFor: () => unknown }) => {
      const before = letters.length;
      const { runId } = await say(laptop, "Write to Ada");
      await until(() => letters.length > before && atTool(cloud, runId)(), 8_000);
      write();
      await laptop.rpc("power.sleeping");
      // The computer does not wait for helmd: what goes up until then is a matter of time.
      await until(awakeFor);
      closeLid(laptop);
      await until(() => runOn(cloud, runId)?.status === "completed", 15_000);
      expect(runOn(cloud, runId)).toMatchObject({ podId: podId(cloud), epoch: 2 });
      return JSON.stringify(cloud.llm.requests.at(-1)!.messages);
    };
    const sent = await inTurn(() => writeFileSync(join(mine, "report.md"), "the report"), { awakeFor: () => !laptop.daemon.hubSync.getStatus().syncing });
    expect(readFileSync(join(theirs, "report.md"), "utf8")).toBe("the report");
    expect(sent).not.toContain("had not sent these files");

    cutOff.clear();
    await laptop.rpc("power.woke");
    await until(() => inSync(laptop, cloud) && laptop.daemon.continuity.online().includes(podId(cloud)), 8_000);
    // The computer is asleep before the upload is through.
    const { syncNow } = laptop.daemon.hubSync;
    const kept = await inTurn(() => {
      laptop.daemon.hubSync.syncNow = () => new Promise(() => undefined);
      writeFileSync(join(mine, "late.md"), "too late");
    }, { awakeFor: () => true });
    expect(existsSync(join(theirs, "late.md"))).toBe(false);
    expect(kept).toMatch(/had not sent these files[^;]*late\.md/);
    laptop.daemon.hubSync.syncNow = syncNow;
  }, 60_000);

  test("a file that a step wrote goes up while the turn still runs", async () => {
    const script: MockScript = async (_req, i) => {
      if (i === 0) return { text: "", toolCalls: [{ id: "w-1", name: "write_report", input: {} }] };
      await Bun.sleep(4_000);
      return { text: "done" };
    };
    const [laptop, cloud] = await two({ script, files: true }, { files: true });
    await laptop.daemon.hubSync.syncNow();
    laptop.daemon.tools.register({ name: "write_report", title: "Write", description: "Writes.", input: z.object({}), run: async () => { writeFileSync(join(cloudFolder(laptop), "draft.md"), "draft"); return {}; } });
    const { runId } = await say(laptop, "Write it");
    await until(async () => {
      await cloud.daemon.hubSync.syncNow();
      return existsSync(join(cloudFolder(cloud), "draft.md"));
    }, 8_000, 200);
    expect(runOn(laptop, runId)?.status).toBe("running");
  }, 40_000);

  test("what an agent asks for shows on every computer of the owner, and the answer reaches only the one that asks", async () => {
    const ask: MockScript = (_req, i) => (i === 0
      ? { text: "I need a key.", toolCalls: [{ id: "ask-1", name: "helm_request_secret", input: { title: "Key", reason: "To deploy", delivery: "secretRef", fields: [{ name: "key", label: "Key" }] } }] }
      : { text: "Thanks." });
    const [laptop, cloud] = await two({}, { script: ask });
    const events: HelmStreamEvent[] = [];
    laptop.daemon.hub.subscribe(({ event }) => void events.push(event));
    const { runId, threadId } = await say(laptop, "Deploy", { pinnedPodId: podId(cloud) });
    const pending = (t: TestDaemon) => t.daemon.secretRequests.list({ status: ["pending"] });
    const card = await until(() => pending(laptop)[0], 8_000);
    expect(card).toMatchObject({ title: "Key", threadId, runId });
    expect(events).toContainEqual({ type: "secret_request.created", request: card });

    const value = `synthetic-${crypto.randomUUID()}`;
    const passed = JSON.stringify;
    const seen: string[] = [];
    laptop.daemon.hub.subscribe(({ event }) => void seen.push(passed(event)));
    await laptop.rpc("secrets.requests.submit", { id: card.id, values: { key: value } });
    expect(pending(laptop)).toEqual([]);
    expect(passed(laptop.daemon.secretRequests.answers())).not.toContain(value);
    await until(() => runOn(laptop, runId)?.status === "completed", 8_000);
    const { output } = transcript(cloud, threadId).flatMap((m) => m.toolCalls)[0]! as unknown as { output: { results: { key: { ref: string } } } };
    expect(passed(output)).not.toContain(value);
    expect(cloud.daemon.secrets.resolveRef(output.results.key.ref)).toBe(value);
    expect(seen.join()).not.toContain(value);
    // It arrived, so nobody passes it on any more.
    await until(() => !laptop.daemon.secretRequests.answers().length);
    expect(() => laptop.daemon.secretRequests.submit(card.id, { key: value })).toThrow("gone");
  }, 40_000);
});
