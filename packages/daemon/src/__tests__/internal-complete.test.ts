import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INTERNAL_MODEL, type HelmStreamEvent } from "@helm/protocol";
import { z } from "zod";
import { InternalCompleteError } from "../agents/internal-model";
import { isSystemInternalEvent } from "../agents/runtime";
import type { LlmRequest } from "../llm/router";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const work = mkdtempSync(join(tmpdir(), "helm-internal-complete-"));
const BIN = join(work, "bin");
const EMPTY_BIN = join(work, "empty-bin");
const LOG = join(work, "codex.log");
mkdirSync(BIN, { recursive: true });
mkdirSync(EMPTY_BIN, { recursive: true });
// A `codex` on PATH that is really the mock app-server.
writeFileSync(join(BIN, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${MOCK_CODEX}" "$@"\n`);
chmodSync(join(BIN, "codex"), 0o755);

type Frame = { dir: string; m: { method?: string; params?: any } };
const inbound = (method: string): Frame[] =>
  existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Frame).filter((f) => f.dir === "in" && f.m.method === method) : [];

const Reply = z.object({ ok: z.boolean(), items: z.array(z.string()).default([]) });

async function expectInternalError(p: Promise<unknown>, reason: InternalCompleteError["reason"]): Promise<InternalCompleteError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(InternalCompleteError);
    expect((e as InternalCompleteError).reason).toBe(reason);
    return e as InternalCompleteError;
  }
  throw new Error(`expected InternalCompleteError(${reason})`);
}

describe("AgentRuntime.complete (codex default)", () => {
  let t: TestDaemon;
  const hubEvents: HelmStreamEvent[] = [];
  const finished: string[] = [];

  beforeAll(async () => {
    t = await startDaemon({ internalModel: "real", env: { PATH: BIN, HOME: work, MOCK_CODEX_LOG: LOG } });
    t.daemon.hub.subscribe((f) => hubEvents.push(f.event));
    t.daemon.runtime.onRunFinished((info) => finished.push(info.run.id));
  });
  afterAll(async () => {
    await t?.stop();
    cleanupDirs();
  });
  beforeEach(() => rmSync(LOG, { force: true }));

  test("default internal model is Codex gpt-6-luna, low effort, fast, with fallback", () => {
    expect(DEFAULT_INTERNAL_MODEL).toMatchObject({ mode: "codex", model: "gpt-6-luna", effort: "low", fast: true, fallback: true });
    expect(t.daemon.runtime.getInternalModel()).toEqual(DEFAULT_INTERNAL_MODEL);
    expect(t.daemon.runtime.internalModelStatus().available.codex).toBe(true);
    expect(t.daemon.runtime.internalModelStatus().effective).toBe("codex");
  });

  test("runs a real AgentRun on a hidden system_internal thread through an ephemeral read-only Codex thread", async () => {
    const res = await t.daemon.runtime.complete({
      purpose: "memory_writer",
      system: "You write memory facts as JSON.",
      user: 'PLAIN:```json\n{"ok":true,"items":["a"]}\n```',
      schema: Reply,
    });
    expect(res.backend).toBe("codex");
    expect(res.harness).toBe("codex-app-server");
    expect(res.json).toEqual({ ok: true, items: ["a"] });
    expect(res.repaired).toBeUndefined();

    // Real run with token accounting, completed.
    const run = t.daemon.core.runs.get(res.runId)!;
    expect(run.status).toBe("completed");
    expect(run.model).toBe("gpt-6-luna");
    expect(run.inputTokens + run.cachedTokens).toBeGreaterThan(0);
    expect(run.outputTokens).toBe(3);

    // Hidden thread: listed only by kind, never unread, never in search.
    const thread = t.daemon.core.getThread(res.threadId)!;
    expect(thread.kind).toBe("system_internal");
    expect(thread.title).toBe("internal:memory_writer");
    expect(thread.unreadCount).toBe(0);
    expect(t.daemon.core.listThreads({}).items.some((x) => x.id === thread.id)).toBe(false);
    expect(t.daemon.core.listThreads({ kind: "system_internal" }).items.map((x) => x.id)).toContain(thread.id);
    expect(t.daemon.core.threads.search({ query: "internal:memory_writer" })).toEqual([]);
    const listed = await t.rpc("threads.list", {});
    expect(listed.items.some((x: { id: string }) => x.id === thread.id)).toBe(false);
    // No chat transcript, no client events, no user-run listeners.
    expect(t.daemon.core.threads.transcript(thread.id)).toEqual([]);
    expect(hubEvents.some((e) => isSystemInternalEvent(t.daemon.core, e))).toBe(false);
    expect(hubEvents.some((e) => "run" in e && (e as { run: { id: string } }).run.id === res.runId)).toBe(false);
    expect(finished).not.toContain(res.runId);

    // Codex: fresh thread, empty temp cwd, never-ask, read-only, no MCP servers; system as developer instructions.
    const start = inbound("thread/start").at(-1)!.m.params;
    expect(start.approvalPolicy).toBe("never");
    expect(start.sandbox).toBe("read-only");
    expect(String(start.cwd)).toContain("helm-internal-codex-");
    expect(start.ephemeral).toBe(true);
    // `mcp_servers: {}` is deep-merged by Codex (no-op): user servers are disabled by name, tool features off.
    expect(start.config).toMatchObject({
      "mcp_servers.deepwiki.enabled": false,
      "mcp_servers.node_repl.enabled": false,
      web_search: "disabled",
      agents: { enabled: false },
      features: { shell_tool: false, unified_exec: false, multi_agent: false, apps: false, plugins: false },
    });
    expect(inbound("config/read")).toHaveLength(1);
    expect(start.model).toBe("gpt-6-luna");
    expect(start.developerInstructions).toContain("You write memory facts as JSON.");
    const turn = inbound("turn/start").at(-1)!.m.params;
    expect(turn).toMatchObject({ effort: "low", serviceTier: "priority", model: "gpt-6-luna" });
    expect(turn.input[0].text).not.toContain("Helm runtime");
    await Bun.sleep(20);
    // The ephemeral Codex thread is unloaded afterwards.
    expect(inbound("thread/unsubscribe")).toHaveLength(1);
  });

  test("one hidden thread per purpose, reused across requests", async () => {
    const a = await t.daemon.runtime.complete({ purpose: "memory_writer", system: "s", user: "PLAIN:one" });
    const b = await t.daemon.runtime.complete({ purpose: "memory_writer", system: "s", user: "PLAIN:two" });
    const c = await t.daemon.runtime.complete({ purpose: "chat_title", system: "s", user: "PLAIN:three" });
    expect(a.text).toBe("one");
    expect(b.text).toBe("two");
    expect(a.threadId).toBe(b.threadId);
    expect(c.threadId).not.toBe(a.threadId);
    expect(a.runId).not.toBe(b.runId);
  });

  test("fast off pins the standard tier (never inherits the user's config.toml service_tier)", async () => {
    await t.daemon.runtime.complete({ purpose: "studio_suggest", system: "s", user: "PLAIN:slow", model: { mode: "codex", model: "gpt-6-luna", fast: false } });
    expect(inbound("turn/start").at(-1)!.m.params.serviceTier).toBe("default");
  });

  test("a tool call fails the request (tool_use) and the run", async () => {
    // The mock's default turn runs a shell command before answering.
    const err = await expectInternalError(t.daemon.runtime.complete({ purpose: "memory_writer", system: "s", user: "list files" }), "tool_use");
    expect(t.daemon.core.runs.get(err.runId!)?.status).toBe("failed");
    await until(() => inbound("turn/interrupt").length > 0); // the mock logs it a moment after the run settles
  });

  test("Stop on the run (runs.cancel) cancels the in-flight request", async () => {
    const started = new Promise<string>((resolve) => {
      const off = t.daemon.core.subscribe((e) => {
        if (e.type === "run.started" && t.daemon.core.getThread(e.run.threadId)?.title === "internal:cancel_probe") {
          off();
          resolve(e.run.id);
        }
      });
    });
    const p = t.daemon.runtime.complete({ purpose: "cancel_probe", system: "s", user: "SLOW" });
    const runId = await started;
    await Bun.sleep(50);
    t.daemon.runtime.cancelRun(runId);
    await expectInternalError(p, "cancelled");
    expect(t.daemon.core.runs.get(runId)?.status).toBe("cancelled");
  });

  test("caller signal and timeout end the request", async () => {
    const ctl = new AbortController();
    const p = t.daemon.runtime.complete({ purpose: "abort_probe", system: "s", user: "SLOW", signal: ctl.signal });
    setTimeout(() => ctl.abort(), 50);
    await expectInternalError(p, "cancelled");
    await expectInternalError(t.daemon.runtime.complete({ purpose: "timeout_probe", system: "s", user: "SLOW", timeoutMs: 80 }), "timeout");
  });

  test("agents.internal_model.get / set round-trip over RPC", async () => {
    const got = await t.rpc("agents.internal_model.get", {});
    expect(got.config.mode).toBe("codex");
    expect(got.available.codex).toBe(true);
    const set = await t.rpc("agents.internal_model.set", { config: { mode: "cloud", provider: "anthropic", model: "claude-haiku-5-5" } });
    expect(set.config).toMatchObject({ mode: "cloud", provider: "anthropic", model: "claude-haiku-5-5", effort: "low" });
    const cleared = await t.rpc("agents.internal_model.set", { config: { mode: "codex", model: "gpt-6-luna", provider: null } });
    expect(cleared.config.provider).toBeUndefined();
    expect(t.daemon.core.settings.get("agents.internalModel", null)).toMatchObject({ mode: "codex" });
  });
});

describe("AgentRuntime.complete (cloud, schema, fallback)", () => {
  let t: TestDaemon;

  beforeAll(async () => {
    // No `codex` anywhere: PATH and HOME are empty.
    t = await startDaemon({ internalModel: "real", env: { PATH: EMPTY_BIN, HOME: join(work, "nohome"), ANTHROPIC_API_KEY: "test-key" } });
  });
  afterAll(async () => {
    await t?.stop();
    cleanupDirs();
    rmSync(work, { recursive: true, force: true });
  });
  beforeEach(() => {
    t.daemon.runtime.setInternalModel({ ...DEFAULT_INTERNAL_MODEL, provider: null });
    t.llm.requests.length = 0;
  });

  test("codex not on PATH → falls back to a cloud provider with a credential, tools: []", async () => {
    expect(t.daemon.runtime.internalModelStatus()).toMatchObject({ available: { codex: false, cloud: true }, effective: "cloud" });
    t.llm.setScript([{ text: '{"ok":true}' }]);
    const res = await t.daemon.runtime.complete({ purpose: "memory_writer", system: "SYS", user: "USER", schema: Reply });
    expect(res.backend).toBe("cloud");
    expect(res.harness).toBe("direct-api:anthropic");
    expect(res.model).toBe("claude-haiku-5-5");
    expect(res.json).toEqual({ ok: true, items: [] });
    const req = t.llm.requests[0] as LlmRequest;
    expect(req.tools).toEqual([]);
    expect(req.system).toBe("SYS");
    expect(req.messages).toEqual([{ role: "user", content: [{ type: "text", text: "USER" }] }]);
    expect(req.config).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5", apiKeyEnvOrRef: "env:ANTHROPIC_API_KEY" });
    expect(req.responseFormat?.name).toBe("memory_writer");
    expect(req.responseFormat?.schema).toMatchObject({ type: "object" });
  });

  test("fallback off → unavailable, with a clear error and a failed run", async () => {
    t.daemon.runtime.setInternalModel({ fallback: false });
    const err = await expectInternalError(t.daemon.runtime.complete({ purpose: "memory_writer", system: "s", user: "u" }), "unavailable");
    expect(err.message).toContain("codex");
    expect(t.daemon.core.runs.get(err.runId!)?.status).toBe("failed");
  });

  test("schema: one repair turn on invalid JSON, then success", async () => {
    t.daemon.runtime.setInternalModel({ mode: "cloud", provider: "anthropic", model: "claude-haiku-5-5" });
    t.llm.setScript([{ text: "Sure! Here you go: not json" }, { text: '```json\n{"ok":false,"items":["x"]}\n```' }]);
    const res = await t.daemon.runtime.complete({ purpose: "memory_writer", system: "s", user: "u", schema: Reply });
    expect(res.json).toEqual({ ok: false, items: ["x"] });
    expect(res.repaired).toBe(true);
    expect(t.llm.requests).toHaveLength(2);
    const repair = t.llm.requests[1] as LlmRequest;
    expect(JSON.stringify(repair.messages)).toContain("could not be used");
    expect(repair.tools).toEqual([]);
    expect(t.daemon.core.runs.get(res.runId)?.summary).toContain("repaired");
  });

  test("schema: validation failure after the single repair → malformed", async () => {
    t.daemon.runtime.setInternalModel({ mode: "cloud", provider: "anthropic", model: "claude-haiku-5-5" });
    t.llm.setScript([{ text: '{"ok":"yes"}' }, { text: '{"ok":"still a string"}' }, { text: '{"ok":true}' }]);
    const err = await expectInternalError(t.daemon.runtime.complete({ purpose: "memory_writer", system: "s", user: "u", schema: Reply }), "malformed");
    expect(t.llm.requests).toHaveLength(2);
    expect(err.message).toContain("ok");
    expect(t.daemon.core.runs.get(err.runId!)?.status).toBe("failed");
  });

  test("explicit model config skips the setting and never falls back", async () => {
    t.llm.setScript([{ text: "hi" }]);
    const res = await t.daemon.runtime.complete({ purpose: "studio_suggest", system: "s", user: "u", model: { mode: "cloud", provider: "anthropic", model: "claude-opus-5-5", effort: "high" } });
    expect(res.text).toBe("hi");
    expect((t.llm.requests[0] as LlmRequest).config).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", effort: "high" });
    await expectInternalError(t.daemon.runtime.complete({ purpose: "studio_suggest", system: "s", user: "u", model: { mode: "codex" } }), "unavailable");
  });

  test("usage and cost land on the run", async () => {
    t.daemon.runtime.setInternalModel({ mode: "cloud", provider: "anthropic", model: "claude-haiku-5-5" });
    t.llm.setScript([{ text: "ok", usage: { inputTokens: 100, outputTokens: 7 } }]);
    const res = await t.daemon.runtime.complete({ purpose: "memory_writer", system: "s", user: "u" });
    const run = t.daemon.core.runs.get(res.runId)!;
    expect(run.outputTokens).toBeGreaterThan(0);
    expect(res.usage?.outputTokens).toBe(run.outputTokens);
  });
});
