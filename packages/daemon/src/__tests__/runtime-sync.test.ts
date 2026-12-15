import { afterEach, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { type OpLogEntry } from "@helm/protocol";
import { DEFAULT_ROLE_PACKS } from "@helm/protocol/role-fixtures";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MESH_TOKEN_HEADER, SIGNATURE_HEADER, signBody } from "../mesh/sync-manager";
import { cleanupDirs, MESH_TOKEN, openStream, startDaemon, until, type TestDaemon } from "./helpers";

const daemons: TestDaemon[] = [];

async function start(opts?: Parameters<typeof startDaemon>[0]) {
  const daemon = await startDaemon(opts);
  daemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  cleanupDirs();
});

const pull = (into: HelmCore, from: HelmCore): void => {
  expect(into.pullFrom(from).rejected).toEqual([]);
};

const taskTool = { name: "helm_task_get", input: { task: "T-1" } };

test("a run addressed to a remote pod executes there (tools included) and persists a tool-only task message", async () => {
  const owner = await start();
  const execution = await start({
    script: [{ toolCalls: [taskTool] }, {}],
  });
  const a = owner.daemon.core;
  const b = execution.daemon.core;
  const { role } = a.upsertRole({ role: { ...DEFAULT_ROLE_PACKS[0], preferredPodId: b.podId } });
  const task = a.createTask({ title: "Remote task", status: "working", ownerRoleId: role.id });
  const thread = a.createThread({ roleId: role.id, kind: "task_thread", taskId: task.id });
  const sent = await owner.rpc("threads.send", { threadId: thread.id, content: "Look up the task" });
  expect(a.runs.get(sent.runId)).toMatchObject({ podId: b.podId, status: "queued" });
  expect(owner.llm.callCount).toBe(0);
  pull(b, a);
  expect((await execution.daemon.runtime.waitForRun(sent.runId)).status).toBe("completed");
  expect(owner.llm.callCount).toBe(0);
  expect(execution.llm.callCount).toBe(2);
  // Normal-impact reads never open a decision.
  expect(b.listDecisions({}).items).toEqual([]);
  const result = b.listTaskMessages(task.id).find((message) => message.authorType === "agent");
  expect(result).toMatchObject({ content: "", toolCalls: [{ tool: taskTool.name, status: "succeeded" }] });
  expect(await execution.rpc("threads.message", { taskId: task.id, messageId: result?.id })).toMatchObject({
    message: { content: "", toolCalls: [{ tool: taskTool.name, status: "succeeded" }] },
  });
  pull(a, b);
  expect(a.runs.get(sent.runId)?.status).toBe("completed");
  expect(a.listTaskMessages(task.id)).toContainEqual(result!);
  expect(b.applyRemoteOps(a.exportOpsSince()).applied).toBe(0);

  const override = await owner.rpc("threads.send", { threadId: thread.id, content: "Run here", targetPodId: a.podId });
  expect((await owner.daemon.runtime.waitForRun(override.runId)).podId).toBe(a.podId);
  pull(b, a);
  expect(execution.llm.callCount).toBe(2);
});

test("replicated cancellation aborts an in-flight model even when its running update is newer", async () => {
  const owner = await start({ coreOptions: { clock: () => new Date("2026-12-01T00:00:00Z") } });
  let receivedSignal: AbortSignal | undefined;
  const execution = await start({
    coreOptions: { clock: () => new Date("2026-12-02T00:00:00Z") },
    script: async (request) => {
      receivedSignal = request.signal;
      await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { text: "Completion after cancel" };
    },
  });
  const a = owner.daemon.core;
  const b = execution.daemon.core;
  const { role } = a.upsertRole({ role: { ...DEFAULT_ROLE_PACKS[0], preferredPodId: a.podId } });
  const { runId, threadId } = await owner.rpc("run.dispatch", { agent: role.slug, targetPodId: b.podId });
  pull(b, a);
  await until(() => receivedSignal);
  expect(b.runs.get(runId)?.status).toBe("running");
  expect(a.runs.get(runId)?.status).toBe("queued");
  await owner.rpc("runs.cancel", { runId });
  pull(b, a);
  expect(receivedSignal?.aborted).toBe(true);
  expect((await execution.daemon.runtime.waitForRun(runId)).status).toBe("cancelled");
  await until(() => !execution.daemon.runtime.activeRunIds.includes(runId));
  expect(b.threads.transcript(threadId)).toEqual([]);
  expect(b.runs.get(runId)?.inputTokens).toBe(0);
  pull(a, b);
  expect(a.runs.get(runId)?.status).toBe("cancelled");
  expect(owner.llm.callCount).toBe(0);
});

test("runtime startup fails a run left parked on a retired approval card (asks again in chat)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-offline-run-"));
  const path = join(dir, "helm.db");
  const local = HelmCore.open(path);
  try {
    const { role } = local.upsertRole({ role: DEFAULT_ROLE_PACKS[0] });
    const thread = local.ensureRoleMainThread(role.id);
    const run = local.startRun({ agentId: role.id, threadId: thread.id });
    local.requestDecision({
      roleId: role.id, threadId: thread.id, runId: run.id, requesterType: "owner", requesterName: "Owner",
      actionTool: "review", summary: "Review changes",
    });
    local.updateRunStatus(run.id, "waiting_decision");
    const daemon = await startDaemon({ core: local, script: [{ text: "Recovered" }] });
    try {
      const after = await daemon.daemon.runtime.waitForRun(run.id);
      expect(after.status).toBe("failed");
      expect(after.error).toContain("ask again in chat");
      expect(daemon.llm.callCount).toBe(0);
    } finally {
      await daemon.stop();
    }
  } finally {
    local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a replicated ACP run uses the target pod's command, arguments, and working directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-pod-acp-"));
  const log = join(dir, "agent.log");
  const owner = await start();
  const execution = await start({ env: { MOCK_ACP_LOG: log } });
  const a = owner.daemon.core;
  const b = execution.daemon.core;
  try {
    const overrides = {
      [b.podId]: {
        acpCommand: process.execPath,
        acpArgs: [join(import.meta.dir, "fixtures", "mock-acp-agent.ts")],
        acpCwd: dir,
      },
    };
    const { role } = await owner.rpc("agents.upsert", {
      role: {
        ...DEFAULT_ROLE_PACKS[0],
        preferredPodId: b.podId,
        podOverrides: overrides,
        modelConfig: { provider: "acp", model: "default", acpCommand: "/missing-binary", acpArgs: ["unused.ts"], acpCwd: "/missing-directory" },
        allowedTools: ["acp.*"],
      },
    });
    const { runId } = await owner.rpc("run.dispatch", { agent: role.slug, content: "Hello ACP" });
    expect(a.runs.get(runId)?.podId).toBe(b.podId);
    pull(b, a);
    expect((await execution.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    expect(b.getRole(role.id)?.podOverrides).toEqual(overrides);
    const frames = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(frames.find((frame) => frame.m?.method === "session/new")?.m.params.cwd).toBe(dir);
    expect(a.runs.get(runId)?.status).toBe("queued");

    // A permission the target pod's harness raises is authorized on that pod (normal impact: at once).
    const { runId: permissionRun } = await owner.rpc("run.dispatch", { agent: role.slug, content: "PERMISSION:delete" });
    pull(b, a);
    const resumed = await execution.daemon.runtime.waitForRun(permissionRun);
    expect(resumed.status).toBe("completed");
    expect(b.threads.transcript(resumed.threadId).at(-1)).toMatchObject({
      content: "permission:allow_once", toolCalls: [{ status: "succeeded" }],
    });
    expect(b.listDecisions({}).items).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function push(url: string, ops: OpLogEntry[]) {
  const body = JSON.stringify({ ops });
  const response = await fetch(`${url}/api/mesh/ops`, {
    method: "POST",
    headers: { [MESH_TOKEN_HEADER]: MESH_TOKEN, [SIGNATURE_HEADER]: signBody(MESH_TOKEN, body) },
    body,
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ applied: { applied: number; duplicates: number } }>;
}

test("an inbound mesh push publishes a Desktop refresh edge once and wakes the target run", async () => {
  const source = new HelmCore();
  const destination = await start();
  const stream = await openStream(destination.url);
  try {
    stream.send({ kind: "subscribe", topics: ["mesh", "run"] });
    const { role } = source.upsertRole({ role: DEFAULT_ROLE_PACKS[0] });
    const thread = source.ensureRoleMainThread(role.id);
    const b = destination.daemon.core;
    const run = source.startRun({ agentId: role.id, threadId: thread.id, targetPodId: b.podId });
    const ops = source.exportOpsSince();
    expect((await push(destination.url, ops)).applied.applied).toBe(ops.length);
    const pending = await stream.waitEvent("mesh.sync.progress", (event) => event.progress.phase === "applying");
    const done = await stream.waitEvent("mesh.sync.progress", (event) => event.progress.phase === "idle");
    expect(done.progress).toMatchObject({ peerUrl: pending.progress.peerUrl, appliedOps: ops.length });
    expect(await stream.waitEvent("run.started", (event) => event.run.id === run.id)).toMatchObject({ run });
    expect((await destination.daemon.runtime.waitForRun(run.id)).status).toBe("completed");
    expect((await push(destination.url, ops)).applied).toMatchObject({ applied: 0, duplicates: ops.length });
    const progress = stream.frames.filter((frame) => frame.kind === "event" && frame.event.type === "mesh.sync.progress");
    expect(progress).toHaveLength(2);
  } finally {
    stream.close();
    source.close();
  }
});
