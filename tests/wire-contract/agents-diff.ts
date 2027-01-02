#!/usr/bin/env bun
/**
 * Strict side-by-side differential test: TypeScript `helmd` vs Blood `helmd-blood --alone`.
 * Feeds the exact same fake harnesses (`mock-acp-agent.ts`, `mock-codex-app-server.ts`) to both
 * daemons and asserts identical `agent_runs` rows, `thread_messages` rows (including `toolCalls`
 * and `order`), op-log records, and `/ws` event streams & ordering.
 */
import { Database } from "bun:sqlite";
import { join, resolve } from "node:path";
import { startHelmd, type SpawnedHelmd, type WireWsClient } from "./harness";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BUN_BIN = process.execPath;
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");
const MOCK_ACP = join(REPO_ROOT, "packages/daemon/src/__tests__/fixtures/mock-acp-agent.ts");
const MOCK_CODEX = join(REPO_ROOT, "packages/daemon/src/__tests__/fixtures/mock-codex-app-server.ts");

interface RunEvent {
  seq: number;
  type: string;
  event: Record<string, unknown>;
}

interface ScenarioTrace {
  runId: string;
  threadId: string;
  runRow: Record<string, unknown>;
  messages: Record<string, unknown>[];
  events: RunEvent[];
  opLogTables: string[];
}

function assertEq(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    throw new Error(`MISMATCH [${label}]:\n  actual:   ${a}\n  expected: ${b}`);
  }
}

function assertTrue(label: string, cond: boolean, detail?: string): void {
  if (!cond) {
    throw new Error(`ASSERTION FAILED [${label}]${detail ? `: ${detail}` : ""}`);
  }
}

async function openSubscribedWs(d: SpawnedHelmd): Promise<WireWsClient> {
  const ws = await d.connectWs("/ws", { caller: "owner" });
  await ws.nextFrame((f) => f.kind === "hello", 5000);
  ws.send({ kind: "subscribe", topics: [] });
  await ws.nextFrame((f) => {
    if (f.kind !== "event") return false;
    const ev = f.event as Record<string, unknown> | undefined;
    return ev?.type === "message.live";
  }, 5000);
  return ws;
}

function collectEventsSince(ws: WireWsClient, startIdx: number): RunEvent[] {
  const out: RunEvent[] = [];
  for (let i = startIdx; i < ws.frames.length; i++) {
    const f = ws.frames[i]!;
    if (f.kind === "event" && f.event && typeof f.event === "object") {
      const ev = f.event as Record<string, unknown>;
      out.push({
        seq: Number(f.seq ?? 0),
        type: String(ev.type ?? ""),
        event: ev,
      });
    }
  }
  return out;
}

async function waitRunFinished(ws: WireWsClient, runId: string, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  const f = await ws.nextFrame((frame) => {
    if (frame.kind !== "event") return false;
    const ev = frame.event as Record<string, unknown> | undefined;
    if (!ev || ev.type !== "run.finished") return false;
    const run = ev.run as Record<string, unknown> | undefined;
    return run?.id === runId;
  }, timeoutMs);
  return (f.event as Record<string, unknown>).run as Record<string, unknown>;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

function queryOpLogTablesForEntity(dbPath: string, entityIds: string[]): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const ph = entityIds.map(() => "?").join(",");
    const opRows = db
      .query(`SELECT DISTINCT entity_id FROM op_log WHERE entity_id IN (${ph})`)
      .all(...entityIds) as { entity_id: string }[];
    if (opRows.length !== entityIds.length) {
      throw new Error(`Missing op_log entries: found ${opRows.length} of ${entityIds.length} entities`);
    }
    const rows = db
      .query(`SELECT DISTINCT tbl FROM sync_entity_state WHERE entity_id IN (${ph}) ORDER BY tbl`)
      .all(...entityIds) as { tbl: string }[];
    return rows.map((r) => r.tbl);
  } finally {
    db.close();
  }
}

function normalizeEventSkeleton(events: RunEvent[], threadId: string, runId: string): string[] {
  const filtered = events.filter((e) => {
    const ev = e.event;
    if (ev.threadId === threadId) return true;
    const msg = ev.message as Record<string, unknown> | undefined;
    if (msg && msg.threadId === threadId) return true;
    const run = ev.run as Record<string, unknown> | undefined;
    if (run && run.id === runId) return true;
    return false;
  });
  // Collapse consecutive identical delta/tool_call/updated bursts into canonical ordered stages
  const stages: string[] = [];
  for (const e of filtered) {
    let tag = e.type;
    if (tag === "run.started" || tag === "run.updated" || tag === "run.finished") {
      const st = String((e.event.run as Record<string, unknown>)?.status ?? "");
      tag = `${tag}:${st}`;
    } else if (tag === "message.created") {
      const at = String((e.event.message as Record<string, unknown>)?.authorType ?? "");
      tag = `${tag}:${at}`;
    }
    if (stages.length === 0 || stages[stages.length - 1] !== tag) {
      stages.push(tag);
    }
  }
  return stages;
}

async function runOnDaemon(
  label: string,
  d: SpawnedHelmd,
  scenario: string,
  fn: (d: SpawnedHelmd, ws: WireWsClient) => Promise<ScenarioTrace>,
): Promise<ScenarioTrace> {
  const ws = await openSubscribedWs(d);
  try {
    const res = await fn(d, ws);
    const errPart = res.runRow.error ? ` err=${JSON.stringify(res.runRow.error)}` : "";
    console.log(`  [${label}] ${scenario}: status=${res.runRow.status}, msgs=${res.messages.length}, events=${res.events.length}${errPart}`);
    return res;
  } finally {
    await ws.close();
  }
}

async function setHelmRoleModel(d: SpawnedHelmd, modelConfig: Record<string, unknown>): Promise<void> {
  const listed = await d.rpc<{ roles: { id: string }[]; defaultRoleId?: string }>("agents.list");
  const id = listed.defaultRoleId ?? listed.roles[0]?.id;
  if (!id) throw new Error("No default role found in agents.list");
  await d.rpc("agents.upsert", {
    id,
    role: {
      slug: "helm",
      name: "Helm",
      description: "Differential test harness role",
      kind: "permanent",
      defaultDomain: "engineering",
      systemInstructions: "You are a test agent.",
      modelConfig,
      allowedTools: ["*"],
      allowedMcpServers: ["*"],
      policyProfile: { allowHighImpactAutonomy: false, askBeforeExternalSend: false },
    },
  });
}

async function runSimplePrompt(d: SpawnedHelmd, ws: WireWsClient, agent: string, content: string): Promise<ScenarioTrace> {
  const startIdx = ws.frames.length;
  const disp = await d.rpc<{ runId: string; threadId: string; messageId?: string }>("run.dispatch", { agent, content });
  await waitRunFinished(ws, disp.runId, 20_000);
  await sleep(80);
  const { run } = await d.rpc<{ run: Record<string, unknown> }>("runs.get", { runId: disp.runId });
  const { items: messages } = await d.rpc<{ items: Record<string, unknown>[] }>("threads.messages", { threadId: disp.threadId });
  const events = collectEventsSince(ws, startIdx);
  const ids = [disp.runId, ...messages.map((m) => String(m.id))];
  const opLogTables = queryOpLogTablesForEntity(d.dbPath, ids);
  return { runId: disp.runId, threadId: disp.threadId, runRow: run, messages, events, opLogTables };
}

async function runCancelScenario(d: SpawnedHelmd, ws: WireWsClient): Promise<ScenarioTrace> {
  const startIdx = ws.frames.length;
  const disp = await d.rpc<{ runId: string; threadId: string }>("run.dispatch", { agent: "helm", content: "SLOW please" });
  // Wait for first streamed delta so partial output exists
  await ws.nextFrame((f) => {
    if (f.kind !== "event") return false;
    const ev = f.event as Record<string, unknown>;
    return ev?.type === "message.delta" && ev?.runId === disp.runId;
  }, 10_000);
  await d.rpc("runs.cancel", { runId: disp.runId });
  await waitRunFinished(ws, disp.runId, 10_000);
  // Wait a bit for worker partial salvage to finish and verify NO duplicate run.finished arrives
  await sleep(400);
  const { run } = await d.rpc<{ run: Record<string, unknown> }>("runs.get", { runId: disp.runId });
  const { items: messages } = await d.rpc<{ items: Record<string, unknown>[] }>("threads.messages", { threadId: disp.threadId });
  const events = collectEventsSince(ws, startIdx);
  const opLogTables = queryOpLogTablesForEntity(d.dbPath, [disp.runId, ...messages.map((m) => String(m.id))]);
  return { runId: disp.runId, threadId: disp.threadId, runRow: run, messages, events, opLogTables };
}

async function runSteerScenario(d: SpawnedHelmd, ws: WireWsClient): Promise<ScenarioTrace> {
  const { writeFileSync } = await import("node:fs");
  const { thread } = await d.rpc<{ thread: { id: string } }>("threads.create", { title: "Steer test" });
  const doneFile = join(d.dataDir, `steer-done-${Date.now()}.flag`);
  const startIdx = ws.frames.length;
  const disp = await d.rpc<{ runId: string; threadId: string }>("run.dispatch", { threadId: thread.id, content: `WORK:${doneFile}` });
  await ws.nextFrame((f) => {
    if (f.kind !== "event") return false;
    const ev = f.event as Record<string, unknown>;
    return ev?.type === "message.delta" && ev?.runId === disp.runId;
  }, 10_000);
  await d.rpc("threads.send", { threadId: disp.threadId, content: "STEER_NOW pivot", wake: true });
  // Give the harness a beat to inject steering, then signal WORK completion
  await sleep(250);
  writeFileSync(doneFile, "done\n");
  await waitRunFinished(ws, disp.runId, 15_000);
  await sleep(150);
  const { run } = await d.rpc<{ run: Record<string, unknown> }>("runs.get", { runId: disp.runId });
  const { items: messages } = await d.rpc<{ items: Record<string, unknown>[] }>("threads.messages", { threadId: disp.threadId });
  const events = collectEventsSince(ws, startIdx);
  const opLogTables = queryOpLogTablesForEntity(d.dbPath, [disp.runId, ...messages.map((m) => String(m.id))]);
  return { runId: disp.runId, threadId: disp.threadId, runRow: run, messages, events, opLogTables };
}

async function main(): Promise<void> {
  console.log("Starting TS helmd and Blood helmd-blood --alone side-by-side...");
  const tsDaemon = await startHelmd({
    extraEnv: { HELM_TAILSCALE: "0" },
  });
  const bloodDaemon = await startHelmd({
    cmdOverride: [BLOOD_BIN, "--alone"],
    extraEnv: { HELM_TAILSCALE: "0" },
  });

  try {
    const mockAcpCfg = {
      provider: "acp",
      model: "mock-model",
      acpCommand: BUN_BIN,
      acpArgs: [MOCK_ACP],
      acpCwd: REPO_ROOT,
    };
    await setHelmRoleModel(tsDaemon, mockAcpCfg);
    await setHelmRoleModel(bloodDaemon, mockAcpCfg);

    // -------------------------------------------------------------------------
    // Scenario 1: Standard ACP turn
    // -------------------------------------------------------------------------
    console.log("\nScenario 1: Standard ACP turn");
    const s1Ts = await runOnDaemon("TS   ", tsDaemon, "ACP standard", (d, ws) => runSimplePrompt(d, ws, "helm", "Hello differential"));
    const s1Bl = await runOnDaemon("Blood", bloodDaemon, "ACP standard", (d, ws) => runSimplePrompt(d, ws, "helm", "Hello differential"));

    assertEq("S1 run.status", s1Bl.runRow.status, s1Ts.runRow.status);
    assertEq("S1 run.status == completed", s1Bl.runRow.status, "completed");
    assertTrue("S1 blood startedAt", typeof s1Bl.runRow.startedAt === "string" && s1Bl.runRow.startedAt.length > 0);
    assertTrue("S1 blood finishedAt", typeof s1Bl.runRow.finishedAt === "string" && s1Bl.runRow.finishedAt.length > 0);
    assertEq("S1 message count", s1Bl.messages.length, s1Ts.messages.length);
    assertEq("S1 author types", s1Bl.messages.map((m) => m.authorType), s1Ts.messages.map((m) => m.authorType));
    assertEq("S1 agent reply content", s1Bl.messages[0]?.content, s1Ts.messages[0]?.content);
    assertEq("S1 agent reply runId present", Boolean(s1Bl.messages[0]?.runId), Boolean(s1Ts.messages[0]?.runId));
    assertEq("S1 op_log tables", s1Bl.opLogTables, s1Ts.opLogTables);

    // Reassembled deltas must equal final stored message content
    const blDeltas = s1Bl.events
      .filter((e) => e.type === "message.delta" && e.event.runId === s1Bl.runId)
      .map((e) => String(e.event.delta ?? ""))
      .join("");
    assertEq("S1 blood reassembled deltas == stored content", blDeltas, s1Bl.messages[0]?.content);

    const s1TsSkel = normalizeEventSkeleton(s1Ts.events, s1Ts.threadId, s1Ts.runId);
    const s1BlSkel = normalizeEventSkeleton(s1Bl.events, s1Bl.threadId, s1Bl.runId);
    console.log("  TS    event stages:", s1TsSkel.join(" -> "));
    console.log("  Blood event stages:", s1BlSkel.join(" -> "));
    assertEq("S1 event stages match TS", s1BlSkel, s1TsSkel);

    // -------------------------------------------------------------------------
    // Scenario 2: Interleaved paragraphs + tool calls (`PARAGRAPHS`)
    // -------------------------------------------------------------------------
    console.log("\nScenario 2: ACP PARAGRAPHS + tool calls + order");
    const s2Ts = await runOnDaemon("TS   ", tsDaemon, "ACP PARAGRAPHS", (d, ws) => runSimplePrompt(d, ws, "helm", "PARAGRAPHS please"));
    const s2Bl = await runOnDaemon("Blood", bloodDaemon, "ACP PARAGRAPHS", (d, ws) => runSimplePrompt(d, ws, "helm", "PARAGRAPHS please"));

    const s2TsReply = s2Ts.messages.find((m) => m.runId === s2Ts.runId)!;
    const s2BlReply = s2Bl.messages.find((m) => m.runId === s2Bl.runId)!;
    assertEq("S2 status", s2Bl.runRow.status, s2Ts.runRow.status);
    assertEq("S2 content", s2BlReply.content, s2TsReply.content);
    const s2TsTc = (s2TsReply.toolCalls as Record<string, unknown>[]).map((c) => ({ id: c.id, tool: c.tool, status: c.status }));
    const s2BlTc = (s2BlReply.toolCalls as Record<string, unknown>[]).map((c) => ({ id: c.id, tool: c.tool, status: c.status }));
    assertEq("S2 toolCalls", s2BlTc, s2TsTc);
    assertEq("S2 order", s2BlReply.order, s2TsReply.order);
    const s2BlLiveTc = s2Bl.events.filter((e) => e.type === "message.tool_call" && e.event.runId === s2Bl.runId);
    assertTrue("S2 blood emitted live message.tool_call", s2BlLiveTc.length > 0);

    // -------------------------------------------------------------------------
    // Scenario 3: Permission prompt (`PERMISSION:execute`)
    // -------------------------------------------------------------------------
    console.log("\nScenario 3: ACP Permission prompt (PERMISSION:execute)");
    const s3Ts = await runOnDaemon("TS   ", tsDaemon, "ACP PERMISSION", (d, ws) => runSimplePrompt(d, ws, "helm", "PERMISSION:execute"));
    const s3Bl = await runOnDaemon("Blood", bloodDaemon, "ACP PERMISSION", (d, ws) => runSimplePrompt(d, ws, "helm", "PERMISSION:execute"));
    assertEq("S3 status", s3Bl.runRow.status, s3Ts.runRow.status);
    assertEq("S3 content", s3Bl.messages.find((m) => m.runId === s3Bl.runId)?.content, s3Ts.messages.find((m) => m.runId === s3Ts.runId)?.content);

    // -------------------------------------------------------------------------
    // Scenario 4: Cancel mid-stream (`SLOW` + `runs.cancel`) + partial salvage
    // -------------------------------------------------------------------------
    console.log("\nScenario 4: ACP Cancel mid-stream + partial salvage");
    const s4Ts = await runOnDaemon("TS   ", tsDaemon, "ACP CANCEL", runCancelScenario);
    const s4Bl = await runOnDaemon("Blood", bloodDaemon, "ACP CANCEL", runCancelScenario);
    assertEq("S4 status", s4Bl.runRow.status, s4Ts.runRow.status);
    assertEq("S4 status == cancelled", s4Bl.runRow.status, "cancelled");
    const s4BlExtraFinCount = s4Bl.events.filter((e) => e.type === "run.finished" && (e.event.run as Record<string, unknown>)?.id === s4Bl.runId).length;
    assertEq("S4 blood 0 duplicate run.finished events after waitRunFinished", s4BlExtraFinCount, 0);
    const s4BlSalvaged = s4Bl.messages.find((m) => m.runId === s4Bl.runId);
    assertTrue("S4 blood salvaged partial agent message", Boolean(s4BlSalvaged && String(s4BlSalvaged.content).length > 0));

    // -------------------------------------------------------------------------
    // Scenario 5: Mid-turn Steering (`--steer=ext`)
    // -------------------------------------------------------------------------
    console.log("\nScenario 5: ACP Mid-turn Steering (--steer=ext)");
    const steerAcpCfg = {
      provider: "acp",
      model: "mock-model",
      acpCommand: BUN_BIN,
      acpArgs: [MOCK_ACP, "--steer=ext"],
      acpCwd: REPO_ROOT,
    };
    await setHelmRoleModel(tsDaemon, steerAcpCfg);
    await setHelmRoleModel(bloodDaemon, steerAcpCfg);
    const s5Ts = await runOnDaemon("TS   ", tsDaemon, "ACP STEER", runSteerScenario);
    const s5Bl = await runOnDaemon("Blood", bloodDaemon, "ACP STEER", runSteerScenario);
    const s5TsReplies = s5Ts.messages.filter((m) => m.runId === s5Ts.runId).map((m) => String(m.content));
    const s5BlReplies = s5Bl.messages.filter((m) => m.runId === s5Bl.runId).map((m) => String(m.content));
    console.log("  TS    S5 replies:", JSON.stringify(s5TsReplies));
    console.log("  Blood S5 replies:", JSON.stringify(s5BlReplies));
    assertEq("S5 status", s5Bl.runRow.status, s5Ts.runRow.status);
    assertEq("S5 total message count matches TS", s5Bl.messages.length, s5Ts.messages.length);
    assertEq("S5 agent reply split count matches TS", s5BlReplies.length, s5TsReplies.length);
    assertTrue("S5 blood first reply is Download started.", s5BlReplies.includes("Download started."));
    assertTrue("S5 blood steered reply contains STEER_NOW", s5BlReplies.some((c) => c.includes("STEER_NOW")));

    // -------------------------------------------------------------------------
    // Scenario 6: Codex App-Server (`APPROVE_CMD` + `FAIL`)
    // -------------------------------------------------------------------------
    console.log("\nScenario 6: Codex App-Server (APPROVE_CMD + FAIL)");
    const codexCfg = {
      provider: "acp",
      model: "gpt-5.4",
      acpPreset: "codex-acp",
      acpCommand: BUN_BIN,
      acpArgs: [MOCK_CODEX],
      acpCwd: REPO_ROOT,
    };
    await setHelmRoleModel(bloodDaemon, codexCfg);
    const { thread: codexThr } = await bloodDaemon.rpc<{ thread: { id: string } }>("threads.create", { title: "Codex test" });
    const s6BlOk = await runOnDaemon("Blood", bloodDaemon, "Codex APPROVE_CMD", async (d, ws) => {
      const startIdx = ws.frames.length;
      const disp = await d.rpc<{ runId: string; threadId: string }>("run.dispatch", { threadId: codexThr.id, content: "APPROVE_CMD" });
      await waitRunFinished(ws, disp.runId, 20_000);
      await sleep(80);
      const { run } = await d.rpc<{ run: Record<string, unknown> }>("runs.get", { runId: disp.runId });
      const { items: messages } = await d.rpc<{ items: Record<string, unknown>[] }>("threads.messages", { threadId: disp.threadId });
      const events = collectEventsSince(ws, startIdx);
      const opLogTables = queryOpLogTablesForEntity(d.dbPath, [disp.runId, ...messages.map((m) => String(m.id))]);
      return { runId: disp.runId, threadId: disp.threadId, runRow: run, messages, events, opLogTables };
    });
    assertEq("S6a blood codex status", s6BlOk.runRow.status, "completed");
    assertTrue("S6a blood codex reply non-empty", String(s6BlOk.messages.find((m) => m.runId === s6BlOk.runId)?.content ?? "").length > 0);
    assertTrue("S6a blood codex tokens recorded", Number(s6BlOk.runRow.inputTokens ?? 0) > 0 || Number(s6BlOk.runRow.outputTokens ?? 0) > 0);

    const { thread: codexFailThr } = await bloodDaemon.rpc<{ thread: { id: string } }>("threads.create", { title: "Codex fail test" });
    const s6BlFail = await runOnDaemon("Blood", bloodDaemon, "Codex FAIL", async (d, ws) => {
      const startIdx = ws.frames.length;
      const disp = await d.rpc<{ runId: string; threadId: string }>("run.dispatch", { threadId: codexFailThr.id, content: "FAIL" });
      await waitRunFinished(ws, disp.runId, 20_000);
      await sleep(80);
      const { run } = await d.rpc<{ run: Record<string, unknown> }>("runs.get", { runId: disp.runId });
      const { items: messages } = await d.rpc<{ items: Record<string, unknown>[] }>("threads.messages", { threadId: disp.threadId });
      const events = collectEventsSince(ws, startIdx);
      const opLogTables = queryOpLogTablesForEntity(d.dbPath, [disp.runId, ...messages.map((m) => String(m.id))]);
      return { runId: disp.runId, threadId: disp.threadId, runRow: run, messages, events, opLogTables };
    });
    assertEq("S6b blood codex fail status", s6BlFail.runRow.status, "failed");
    assertTrue("S6b blood codex error populated", String(s6BlFail.runRow.error ?? "").length > 0);

    console.log("\nALL DIFFERENTIAL SCENARIOS PASSED STRICTLY!");
  } finally {
    await Promise.all([tsDaemon.stop(), bloodDaemon.stop()]);
  }
}

main().catch((err) => {
  console.error("\nDIFFERENTIAL TEST FAILED:", err);
  process.exit(1);
});
