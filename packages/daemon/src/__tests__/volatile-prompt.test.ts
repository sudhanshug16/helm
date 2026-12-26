import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { ACP_DEFAULT_ALLOWED_TOOLS, DEFAULT_RISK_VERDICTS, type AgentRole, type AgentRoleTemplate, type ModelConfig, type Thread } from "@helm/protocol";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAppServerRunner } from "../acp/codex-app-server";
import { volatileBlock, type VolatileCursor } from "../acp/prompt";
import { AcpRunner, type AcpTurnInput } from "../acp/runner";
import { joinSystemPrompt } from "../agents/runtime";
import { EventHub } from "../stream/event-hub";
import { silentLogger } from "../util/log";
import { cleanupDirs, startDaemon } from "./helpers";

const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const MOCK_ACP = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-volatile-"));
const CODEX_LOG = join(work, "codex.log");
const ACP_LOG = join(work, "acp.log");

type Frame = { dir: string; m: { method?: string; params?: any } };
const inbound = (log: string, method: string): Frame[] =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Frame).filter((f) => f.dir === "in" && f.m.method === method) : [];

afterAll(() => {
  cleanupDirs();
  rmSync(work, { recursive: true, force: true });
});

describe("volatileBlock", () => {
  test("fresh sessions always get it; live sessions only after memoryRev moved and the text changed", () => {
    const cursor: VolatileCursor = {};
    expect(volatileBlock({ volatile: "", memoryRev: 1 }, cursor, true)).toBeUndefined();
    const first = volatileBlock({ volatile: "## Working memory\nA", memoryRev: 1 }, cursor, true);
    expect(first).toContain("<helm-context-volatile>");
    expect(first).toContain("A");
    expect(cursor.lastMemoryRev).toBe(1);
    // Same revision: nothing.
    expect(volatileBlock({ volatile: "## Working memory\nA", memoryRev: 1 }, cursor, false)).toBeUndefined();
    // New revision, same text (e.g. an episode was recorded): nothing, cursor advances.
    expect(volatileBlock({ volatile: "## Working memory\nA", memoryRev: 2 }, cursor, false)).toBeUndefined();
    expect(cursor.lastMemoryRev).toBe(2);
    // New revision, new text: an update block.
    const update = volatileBlock({ volatile: "## Working memory\nB", memoryRev: 3 }, cursor, false);
    expect(update).toContain("<helm-context-update>");
    expect(update).toContain("B");
    expect(cursor.lastMemoryRev).toBe(3);
  });
});

describe("MemoryEngine.memoryRev", () => {
  test("increments on block, fact and episode changes; no-op writes leave it", () => {
    const core = new HelmCore();
    try {
      const m = core.memory;
      let rev = m.memoryRev;
      const step = () => {
        const next = m.memoryRev;
        const moved = next > rev;
        rev = next;
        return moved;
      };
      const { block } = m.createWorkingBlock({ label: "prefs", content: "x" });
      expect(step()).toBe(true);
      m.createWorkingBlock({ label: "prefs" }); // existing → no change
      expect(step()).toBe(false);
      m.updateWorkingBlock({ id: block.id, content: "y", expectedVersion: block.version });
      expect(step()).toBe(true);
      const { fact } = m.upsertFact({ entity: "owner", predicate: "likes", object: "tea" });
      expect(step()).toBe(true);
      m.upsertFact({ entity: "owner", predicate: "likes", object: "tea" }); // same value, same provenance
      expect(step()).toBe(false);
      m.retractFact(fact.id);
      expect(step()).toBe(true);
      m.recordEpisode({ content: "something happened" });
      expect(step()).toBe(true);
    } finally {
      core.close();
    }
  });
});

describe("AgentRuntime.systemPrompt split", () => {
  test("stable excludes memory; volatile carries the last 20 Matter summaries in <helm-memory>", async () => {
    const t = await startDaemon();
    try {
      const { core, runtime } = t.daemon;
      core.memory.createWorkingBlock({ label: "owner-prefs", content: "Owner prefers tabs." });
      const role = core.getRole(core.getDefaultRoleId()!)!;
      const thread = core.ensureRoleMainThread(role.id);
      const empty = runtime.systemPrompt(role, thread);
      expect(empty.stable).toContain("## Helm runtime");
      expect(empty.stable).toContain("Memory is past evidence; live records win. Use `memory_search` for full details or older history, and `memory_remember` only when the user explicitly asks you to remember something.");
      // Legacy non-guide working blocks are never injected any more.
      expect(empty.volatile).not.toContain("Owner prefers tabs.");
      expect(empty.volatile).not.toContain("<helm-memory>");

      const base = Date.parse("2026-01-01T00:00:00.000Z");
      const made = Array.from({ length: 25 }, (_, i) => core.matters.create({
        title: `Matter ${i}`,
        summary: `summary ${i}`,
        evidence: { sourceKind: "user_ui", body: `EVIDENCE_${i}_BODY`, occurredAt: new Date(base + i * 60_000).toISOString() },
      }));
      const p = runtime.systemPrompt(role, thread);
      expect(p.stable).toBe(empty.stable);
      expect(joinSystemPrompt(p)).toBe(`${p.stable}\n\n${p.volatile}`);
      const block = p.volatile.slice(p.volatile.indexOf("<helm-memory>"), p.volatile.indexOf("</helm-memory>") + "</helm-memory>".length);
      const lines = block.split("\n").filter((l) => l.startsWith("- ["));
      expect(block).toStartWith("<helm-memory>\n## Recent memories (summaries only)\n");
      expect(lines).toHaveLength(20);
      // Newest first by last_occurred_at; the 5 oldest are left to memory_search.
      expect(lines[0]).toBe(`- [${made[24]!.id}] Matter 24: summary 24`);
      expect(lines[19]).toBe(`- [${made[5]!.id}] Matter 5: summary 5`);
      expect(p.volatile).not.toContain("Matter 4:");
      expect(p.volatile).not.toContain("EVIDENCE_");

      // Archiving drops a Matter from context; appending newer evidence moves one to the top.
      core.matters.archive({ id: made[24]!.id });
      core.matters.append({ matterId: made[0]!.id, evidence: { sourceKind: "user_ui", body: "later", occurredAt: new Date(base + 99 * 60_000).toISOString() } });
      const q = runtime.systemPrompt(role, thread);
      const qLines = q.volatile.split("\n").filter((l) => l.startsWith("- ["));
      expect(qLines[0]).toBe(`- [${made[0]!.id}] Matter 0: summary 0`);
      expect(q.volatile).not.toContain("Matter 24:");
    } finally {
      await t.stop();
    }
  });

  test("memoryRev bumps on every Matter create / append / update / archive (once per batch)", () => {
    const core = new HelmCore();
    try {
      let rev = core.memory.memoryRev;
      const moved = () => {
        const next = core.memory.memoryRev;
        const d = next - rev;
        rev = next;
        return d;
      };
      const m = core.matters.create({ title: "Deploys", summary: "No deploys on Fridays", evidence: { sourceKind: "user_ui", body: "No Friday deploys" } });
      expect(moved()).toBe(1);
      const a = core.matters.append({ matterId: m.id, expectedLockVersion: m.lockVersion, evidence: { sourceKind: "user_ui", body: "Confirmed again" } });
      expect(moved()).toBe(1);
      core.matters.update({ id: m.id, expectedLockVersion: a.lockVersion, summary: "Never deploy on Fridays" });
      expect(moved()).toBe(1);
      core.matters.update({ id: m.id, expectedLockVersion: a.lockVersion + 1, summary: "Never deploy on Fridays" }); // no-op
      expect(moved()).toBe(0);
      core.matters.archive({ id: m.id });
      expect(moved()).toBe(1);
    } finally {
      core.close();
    }
  });

  test("updateProject bumps memoryRev on name/description changes while keeping stable prompt unchanged", async () => {
    const t = await startDaemon();
    try {
      const { core, runtime } = t.daemon;
      const role = core.getRole(core.getDefaultRoleId()!)!;
      const project = core.createProject({ name: "Search", description: "Initial scope" });
      const thread = core.ensureProjectThread(project.id);

      const rev0 = core.memory.memoryRev;
      const prompt0 = runtime.systemPrompt(role, thread);
      expect(prompt0.volatile).toContain("## Active Project: Search");
      expect(prompt0.volatile).toContain("Initial scope");

      core.updateProject({ id: project.id, description: "Expanded semantic search scope" });
      expect(core.memory.memoryRev).toBeGreaterThan(rev0);
      const rev1 = core.memory.memoryRev;
      const prompt1 = runtime.systemPrompt(role, core.getThread(thread.id)!);
      expect(prompt1.stable).toBe(prompt0.stable);
      expect(prompt1.volatile).toContain("Expanded semantic search scope");

      // Color-only edit does not bump memoryRev.
      core.updateProject({ id: project.id, color: "#22c55e" });
      expect(core.memory.memoryRev).toBe(rev1);
    } finally {
      await t.stop();
    }
  });
});

/* ----------------------------- harness sessions ----------------------------- */

const roleTemplate = (slug: string, modelConfig: ModelConfig): AgentRoleTemplate => ({
  slug,
  name: slug,
  description: "",
  kind: "permanent",
  defaultDomain: "engineering",
  systemInstructions: "Be careful.",
  modelConfig,
  allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
  allowedMcpServers: [],
  policyProfile: { name: slug, defaults: { ...DEFAULT_RISK_VERDICTS }, rules: [] },
  autoArchiveSideChats: true,
  isDefaultPack: false,
});

function turnFor(core: HelmCore, role: AgentRole, thread: Thread, content: string, volatile: string, memoryRev: number): AcpTurnInput {
  core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content, wake: false });
  const run = core.startRun({ agentId: role.id, threadId: thread.id, targetPodId: core.podId });
  return { run, role, thread, history: core.threads.transcript(thread.id), system: "STABLE SYSTEM", volatile, memoryRev, requester: { type: "owner", id: "owner", name: "Owner" } };
}

describe("memoryRev injection across multi-turn harness sessions (no session reset)", () => {
  const core = new HelmCore();
  const hub = new EventHub();
  let codex: CodexAppServerRunner;
  let acpRunner: AcpRunner;

  beforeAll(() => {
    codex = new CodexAppServerRunner({
      core, hub, logger: silentLogger, mcpUrl: () => "http://127.0.0.1:9/mcp", ownerToken: "t", clientVersion: "test",
      env: { PATH: process.env.PATH, HOME: work, MOCK_CODEX_LOG: CODEX_LOG }, command: process.execPath, args: [MOCK_CODEX],
    });
    codex.start();
    acpRunner = new AcpRunner({
      core, hub, logger: silentLogger, mcpUrl: () => "http://127.0.0.1:9/mcp", ownerToken: "t", clientVersion: "test",
      env: { PATH: process.env.PATH, HOME: work, MOCK_ACP_LOG: ACP_LOG },
    });
    acpRunner.start();
  });
  afterAll(() => {
    codex.stop();
    acpRunner.stop();
    core.close();
  });

  test("codex app-server: volatile rides on the first turn, then only when memoryRev changes", async () => {
    const role = core.upsertRole({ role: roleTemplate("codex-vol", { provider: "acp", model: "mock-large", acpPreset: "codex-acp", acpCwd: work }) }).role;
    const thread = core.createThread({ roleId: role.id, title: "vol" });
    const text = () => (inbound(CODEX_LOG, "turn/start").at(-1)?.m.params.input ?? []).map((i: { text: string }) => i.text).join("\n");

    await codex.runTurn(turnFor(core, role, thread, "PLAIN:one", "## Working memory\nV1", 1));
    expect(inbound(CODEX_LOG, "thread/start")).toHaveLength(1);
    expect(inbound(CODEX_LOG, "thread/start")[0]!.m.params.developerInstructions).toContain("STABLE SYSTEM");
    expect(inbound(CODEX_LOG, "thread/start")[0]!.m.params.developerInstructions).not.toContain("V1");
    expect(text()).toContain("<helm-context-volatile>");
    expect(text()).toContain("V1");

    await codex.runTurn(turnFor(core, role, thread, "PLAIN:two", "## Working memory\nV1", 1));
    expect(text()).not.toContain("helm-context");

    await codex.runTurn(turnFor(core, role, thread, "PLAIN:three", "## Working memory\nV2", 2));
    expect(text()).toContain("<helm-context-update>");
    expect(text()).toContain("V2");
    // Same Codex thread throughout: no reset.
    expect(inbound(CODEX_LOG, "thread/start")).toHaveLength(1);
    expect(new Set(inbound(CODEX_LOG, "turn/start").map((f) => f.m.params.threadId)).size).toBe(1);

    // A different stable prompt is a different session key (fresh thread).
    const changed = turnFor(core, role, thread, "PLAIN:four", "## Working memory\nV2", 2);
    await codex.runTurn({ ...changed, system: "ANOTHER STABLE SYSTEM" });
    expect(inbound(CODEX_LOG, "thread/start")).toHaveLength(2);
  });

  test("generic ACP: same session, volatile re-sent only after memoryRev moved", async () => {
    const role = core.upsertRole({ role: roleTemplate("acp-vol", { provider: "acp", model: "default", acpCommand: process.execPath, acpArgs: [MOCK_ACP], acpCwd: work }) }).role;
    const thread = core.createThread({ roleId: role.id, title: "vol-acp" });
    const promptText = () => (inbound(ACP_LOG, "session/prompt").at(-1)?.m.params.prompt ?? []).map((b: { text: string }) => b.text).join("\n");

    await acpRunner.runTurn(turnFor(core, role, thread, "hello", "## Working memory\nA1", 5));
    expect(promptText()).toContain("STABLE SYSTEM");
    expect(promptText()).toContain("<helm-context-volatile>");
    expect(promptText()).toContain("A1");

    await acpRunner.runTurn(turnFor(core, role, thread, "again", "## Working memory\nA1", 5));
    expect(promptText()).not.toContain("helm-context");

    await acpRunner.runTurn(turnFor(core, role, thread, "and again", "## Working memory\nA2", 6));
    expect(promptText()).toContain("<helm-context-update>");
    expect(promptText()).toContain("A2");
    expect(promptText()).not.toContain("STABLE SYSTEM");
    expect(inbound(ACP_LOG, "session/new")).toHaveLength(1);
  });
});
