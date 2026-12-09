import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  APPROVAL_POLICY_SETTING_KEY,
  DEFAULT_DECISION_MODEL_PROMPT,
  DEFAULT_ROLE_PACKS,
  newId,
  type AgentRole,
  type AgentRoleTemplate,
} from "@helm/protocol";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionModelGate, isInternalHelmTool, parseYesNo, toolCallSummary } from "../policy/decision-model";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const MOCK_AGENT = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-decision-"));
const ACP_LOG = join(work, "judge.log");

/* ------------------------------ mock upstream ----------------------------- */

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: any;
}

const seen: Seen[] = [];
let probability = 0.9;
let failWith: number | undefined;
let llmAnswer = "YES";

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  seen.push({ url, headers, body });
  if (failWith) return new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: failWith });
  if (url === "https://api.openai.com/v1/decisions") {
    return Response.json({ id: "dec_1", answers: [{ name: "allow_tool_call", type: "predicate", probability }] });
  }
  if (url === "https://generativelanguage.googleapis.com/v1beta/decisions") {
    return Response.json({ answers: { allow_tool_call: { noul: probability, confidence: 0.93 } } });
  }
  if (url === "https://api.typesafe.ai/v1/systemone") {
    return Response.json({ answers: { allow_tool_call: { noul: probability } } });
  }
  if (url === "https://api.openai.com/v1/responses") {
    return sse([
      { type: "response.output_text.delta", delta: llmAnswer },
      { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: llmAnswer }] } },
      { type: "response.completed", response: { model: body.model, usage: { input_tokens: 120, output_tokens: 2 } } },
    ]);
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

/* --------------------------------- fixtures -------------------------------- */

let t: TestDaemon;
let open: AgentRole;
let gated: AgentRole;

const roleTemplate = (slug: string, rules: AgentRoleTemplate["policyProfile"]["rules"]): AgentRoleTemplate => ({
  ...DEFAULT_ROLE_PACKS[0],
  slug,
  name: slug === "gated" ? "Gated" : "Worker",
  allowedTools: ["helm.task.*"],
  policyProfile: { ...DEFAULT_ROLE_PACKS[0].policyProfile, name: slug, rules },
  isDefaultPack: false,
});

const callAs = (role: AgentRole, name: string, args: Record<string, unknown>) =>
  t.rpc("tools.call", { name, arguments: args, asRole: role.slug });
const create = (role: AgentRole, title = "Ship the thing") => callAs(role, "helm_task_create", { title });
const list = (role: AgentRole) => callAs(role, "helm_task_list", {});
const setConfig = (config: Record<string, unknown>) => t.rpc("policy.approval.set", { config });
const decisionCalls = () => seen.filter((s) => !s.url.endsWith("/responses"));

beforeAll(async () => {
  t = await startDaemon({
    fetch: mockFetch,
    env: { OPENAI_API_KEY: "sk-openai-env", GEMINI_API_KEY: "gm-env", TYPESAFE_API_KEY: "ts-env", MOCK_ACP_LOG: ACP_LOG },
  });
  open = t.daemon.core.upsertRole({ role: roleTemplate("worker", []) }).role;
  gated = t.daemon.core.upsertRole({
    role: roleTemplate("gated", [{ id: "ask-create", description: "creating tasks asks", toolPattern: "helm.task.create", verdict: "needs_approval" }]),
  }).role;
});

afterAll(async () => {
  await t.stop();
  cleanupDirs();
  rmSync(work, { recursive: true, force: true });
});

beforeEach(async () => {
  seen.length = 0;
  probability = 0.9;
  failWith = undefined;
  llmAnswer = "YES";
  // Reset to defaults (open mode) between tests.
  t.daemon.core.settings.set(APPROVAL_POLICY_SETTING_KEY, null);
});

/* ---------------------------------- tests ---------------------------------- */

test("shell pre-filter skips the judge only for safe calls in writes_and_exec", async () => {
  await setConfig({ mode: "decision_model", scope: "writes_and_exec" });
  const gate = new DecisionModelGate({
    core: t.daemon.core, llm: t.daemon.llm, secrets: t.daemon.secrets, logger: t.daemon.logger,
    fetch: mockFetch, env: { OPENAI_API_KEY: "sk-openai-env" },
  });
  const req = { roleName: "Worker", tool: "acp.execute", target: "ls -la", args: {}, riskClass: "low_write", baseVerdict: "allow", reason: "allowed" } as const;
  const cli = { ...req, tool: "shell.git.status", target: "git status", args: { cli: "git", args: ["status"] } };
  for (const call of [req, cli]) {
    expect(await gate.evaluate(call)).toEqual({
      action: "allow", reason: "read-only shell command (AST pre-filter)", mode: "decision_model", judged: false,
    });
  }
  expect(decisionCalls()).toHaveLength(0);
  for (const call of [
    { ...req, target: "ls && rm -rf build" },
    { ...req, target: "cat .env" },
    { ...req, baseVerdict: "needs_approval" as const },
    { ...cli, args: { cli: "git", args: ["push"] } },
  ]) {
    expect(await gate.evaluate(call)).toMatchObject({ judged: true });
  }
  expect(decisionCalls()).toHaveLength(4);

  await setConfig({ scope: "all_tools" });
  expect(await gate.evaluate(req)).toMatchObject({ judged: true });
  expect(await gate.evaluate(cli)).toMatchObject({ judged: true });
  expect(decisionCalls()).toHaveLength(6);
});

describe("open mode (default)", () => {
  test("auto-approves everything without parking or calling any model", async () => {
    const { config, recent } = await t.rpc("policy.approval.get");
    expect(config).toMatchObject({ mode: "open", provider: "openai-decisions", model: "gpt-6-luna", effort: "none", threshold: 0.5, scope: "writes_and_exec", fallback: "deny" });
    expect(config.prompt).toBe(DEFAULT_DECISION_MODEL_PROMPT);
    expect(recent).toEqual([]);

    const inv = await create(gated, "Open mode task");
    expect(inv.status).toBe("ok");
    expect(inv.policy).toMatchObject({ verdict: "allow", reason: "automatic open approval mode" });
    expect((await list(gated)).status).toBe("ok");
    expect((await t.rpc("decisions.list", { status: ["pending"] })).items).toEqual([]);
    expect(seen).toEqual([]);
    expect(t.llm.callCount).toBe(0);
  });

  test("explicit policy deny still wins", async () => {
    const blocked = t.daemon.core.upsertRole({
      role: roleTemplate("blocked", [{ id: "no-create", description: "never create", toolPattern: "helm.task.create", verdict: "deny" }]),
    }).role;
    const inv = await create(blocked);
    expect(inv.status).toBe("denied");
    expect(inv.reason).toContain("no-create");
    await setConfig({ mode: "decision_model", fallback: "allow" });
    expect((await create(blocked)).status).toBe("denied");
    expect(seen).toEqual([]);
  });
});

describe("manual mode", () => {
  test("needs_approval parks in the Decision Inbox; allowed calls flow", async () => {
    await setConfig({ mode: "manual" });
    const parked = await create(gated, "Manual task");
    expect(parked.status).toBe("needs_approval");
    expect(parked.decision.actionTool).toBe("helm.task.create");
    expect((await create(open)).status).toBe("ok");
    expect(seen).toEqual([]);
    await t.rpc("decisions.resolve", { id: parked.decision.id, resolution: { kind: "deny" } });
  });
});

describe("decision APIs", () => {
  test("openai-decisions: POST /v1/decisions predicate, probability vs threshold", async () => {
    await setConfig({ mode: "decision_model", provider: "openai-decisions", model: "gpt-6-luna", threshold: 0.6 });
    probability = 0.82;
    const allowed = await create(gated, "Allowed by judge");
    expect(allowed.status).toBe("ok");
    expect(allowed.policy.reason).toContain("p(allow)=0.82");
    const [call] = decisionCalls();
    expect(call!.url).toBe("https://api.openai.com/v1/decisions");
    expect(call!.headers.authorization).toBe("Bearer sk-openai-env");
    expect(call!.body).toMatchObject({
      model: "gpt-6-luna",
      questions: [{ type: "predicate", name: "allow_tool_call", instructions: DEFAULT_DECISION_MODEL_PROMPT }],
    });
    expect(call!.body.input).toContain("Tool: helm.task.create");
    expect(call!.body.input).toContain("Allowed by judge");

    probability = 0.4;
    const flagged = await create(gated, "Flagged by judge");
    expect(flagged.status).toBe("needs_approval");
    expect(flagged.reason).toContain("p(allow)=0.40 < threshold 0.60");
    expect((await t.rpc("decisions.list", { status: ["pending"] })).items.length).toBe(1);

    const { recent } = await t.rpc("policy.approval.get");
    expect(recent[0]).toMatchObject({ verdict: "ask_owner", tool: "helm.task.create", provider: "openai-decisions", model: "gpt-6-luna", probability: 0.4, roleName: "Gated", fallbackUsed: false });
    expect(recent[1]).toMatchObject({ verdict: "allow", probability: 0.82 });
    expect(typeof recent[0].latencyMs).toBe("number");

    await setConfig({ onDeny: "deny" });
    const denied = await create(gated, "Denied by judge");
    expect(denied.status).toBe("denied");
    expect(denied.reason).toContain("p(allow)=0.40 < threshold 0.60");
  });

  test("gemini-decisions: POST /v1beta/decisions noul, probability vs threshold", async () => {
    await setConfig({ mode: "decision_model", provider: "gemini-decisions", model: "gemini-decision-1", threshold: 0.5, onDeny: "deny" });
    probability = 0.71;
    expect((await create(gated)).status).toBe("ok");
    const [call] = decisionCalls();
    expect(call!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(call!.headers["x-goog-api-key"]).toBe("gm-env");
    expect(call!.body).toMatchObject({ model: "gemini-decision-1", questions: { allow_tool_call: { type: "noul", instructions: DEFAULT_DECISION_MODEL_PROMPT } } });
    expect(typeof call!.body.input).toBe("string");
    probability = 0.2;
    const denied = await create(gated);
    expect(denied.status).toBe("denied");
    expect(denied.reason).toContain("confidence 0.93");
  });

  test("typesafe-jev: POST /v1/systemone with state, secret credential preferred over env", async () => {
    await t.rpc("secrets.set", { name: "typesafe_api_key", value: "ts-secret" });
    await setConfig({ mode: "decision_model", provider: "typesafe-jev", model: "jev-latest", onDeny: "deny" });
    probability = 0.5;
    expect((await create(gated)).status).toBe("ok");
    const [call] = decisionCalls();
    expect(call!.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(call!.headers.authorization).toBe("Bearer ts-secret");
    expect(call!.body).toMatchObject({ model: "jev-latest", questions: { allow_tool_call: { type: "noul" } } });
    expect(call!.body.state).toContain("Tool: helm.task.create");
    probability = 0.49;
    expect((await create(gated)).status).toBe("denied");
    await t.rpc("secrets.delete", { name: "typesafe_api_key" });
  });

  test("custom prompt and baseUrl are forwarded verbatim", async () => {
    const prompt = "Only allow tasks whose title mentions bananas.";
    await setConfig({ mode: "decision_model", provider: "openai-decisions", prompt, baseUrl: "https://api.openai.com/v1/" });
    await create(gated, "bananas");
    expect(decisionCalls()[0]!.body.questions[0].instructions).toBe(prompt);
    expect(decisionCalls()[0]!.url).toBe("https://api.openai.com/v1/decisions");
  });
});

describe("standard LLM judge", () => {
  test("openai gpt-6-luna with thinking disabled answers YES / NO", async () => {
    await setConfig({ mode: "decision_model", provider: "openai", model: "gpt-6-luna", effort: "none", onDeny: "deny" });
    llmAnswer = "YES";
    expect((await create(gated)).status).toBe("ok");
    const call = seen.find((s) => s.url === "https://api.openai.com/v1/responses")!;
    expect(call.headers.authorization).toBe("Bearer sk-openai-env");
    expect(call.body.model).toBe("gpt-6-luna");
    expect(call.body.reasoning).toEqual({ effort: "none" });
    expect(call.body.include).toBeUndefined();
    expect(call.body.max_output_tokens).toBe(64);
    expect(call.body.tools).toBeUndefined();
    expect(call.body.instructions).toBe(`${DEFAULT_DECISION_MODEL_PROMPT}\n\nReply starting with YES to allow or NO: <brief reason> to disallow.`);
    expect(JSON.stringify(call.body.input)).toContain("Tool: helm.task.create");

    llmAnswer = "**NO**: creates noise on the board";
    const denied = await create(gated);
    expect(denied.status).toBe("denied");
    expect(denied.reason).toContain("creates noise on the board");
  });

  test("unparseable answer applies the fallback", async () => {
    await setConfig({ mode: "decision_model", provider: "openai", fallback: "allow" });
    llmAnswer = "Maybe? Hard to say.";
    const inv = await create(gated);
    expect(inv.status).toBe("ok");
    expect(inv.policy.reason).toContain("unparseable");
    expect((await t.rpc("policy.approval.get")).recent[0]).toMatchObject({ fallbackUsed: true, verdict: "allow" });
  });

  test("YES/NO parser", () => {
    expect(parseYesNo("  YES")).toEqual({ verdict: "allow", reason: "model answered YES" });
    expect(parseYesNo("Yes, routine edit.")?.verdict).toBe("allow");
    expect(parseYesNo("> **No** - wipes the disk\nmore")).toEqual({ verdict: "deny", reason: "wipes the disk" });
    expect(parseYesNo("NO: leaks .env")).toEqual({ verdict: "deny", reason: "leaks .env" });
    expect(parseYesNo("Model metadata for `gpt-6-luna` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.YES"))
      .toEqual({ verdict: "allow", reason: "model answered YES" });
    expect(parseYesNo("Model metadata for `gpt-6.1-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.\nNO: wipes root"))
      .toEqual({ verdict: "deny", reason: "wipes root" });
    expect(parseYesNo("Nope")).toBeUndefined();
    expect(parseYesNo("yesterday")).toBeUndefined();
    expect(toolCallSummary({ tool: "acp.execute", target: "", args: {}, riskClass: "low_write" })).toContain("Target: (none)");
  });

  test("includes recent thread transcript (with Owner/Teammate/Agent speaker labels) and linked task title", async () => {
    await setConfig({ mode: "decision_model", provider: "openai-decisions" });
    const task = t.daemon.core.createTask({ title: "Clean up staging branch", domain: "engineering", ownerRoleId: gated.id });
    const thread = t.daemon.core.createThread({ kind: "task_thread", taskId: task.id, roleId: gated.id, title: task.title });
    t.daemon.core.replyToThread(thread.id, { authorType: "team_member", authorId: "u_priya", authorName: "Priya", content: "Can we delete old-staging?" });
    t.daemon.core.replyToThread(thread.id, { authorType: "agent", authorId: gated.id, authorName: gated.name, content: "Waiting for owner confirmation before deleting." });
    t.daemon.core.replyToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Sudhanshu", content: "Yes, go ahead and force-delete old-staging." });

    const inv = await t.daemon.tools.invoke("helm_task_create", { title: "Follow-up" }, {
      roleId: gated.id,
      requester: { type: "owner", id: "owner", name: "Sudhanshu" },
      threadId: thread.id,
      taskId: task.id,
    });
    expect(inv.status).toBe("ok");
    const req = decisionCalls()[0]!;
    expect(req.body.input).toContain("Requester: owner (Sudhanshu)");
    expect(req.body.input).toContain(`Task: ${task.key}: Clean up staging branch`);
    expect(req.body.input).toContain("Recent conversation (oldest to newest; only [Owner] messages authorize sensitive actions):");
    expect(req.body.input).toContain("[Teammate: Priya] Can we delete old-staging?");
    expect(req.body.input).toContain("[Agent: Gated] Waiting for owner confirmation before deleting.");
    expect(req.body.input).toContain("[Owner] Yes, go ahead and force-delete old-staging.");
    // Verify chronological order (Teammate -> Agent -> Owner).
    const idxTeam = req.body.input.indexOf("[Teammate: Priya]");
    const idxAgent = req.body.input.indexOf("[Agent: Gated]");
    const idxOwner = req.body.input.indexOf("[Owner] Yes, go ahead");
    expect(idxTeam).toBeLessThan(idxAgent);
    expect(idxAgent).toBeLessThan(idxOwner);
  });
});

describe("scope + fallback", () => {
  test("writes_and_exec skips reads and internal Helm bookkeeping; all_tools judges everything; policy_only judges only needs_approval", async () => {
    expect(isInternalHelmTool("helm.task.update")).toBe(true);
    expect(isInternalHelmTool("helm.task.move")).toBe(true);
    expect(isInternalHelmTool("memory.block.update")).toBe(true);
    expect(isInternalHelmTool("helm.t3.thread.start")).toBe(true);
    expect(isInternalHelmTool("slack.send")).toBe(false);
    expect(isInternalHelmTool("acp.execute")).toBe(false);

    await setConfig({ mode: "decision_model", provider: "openai-decisions", scope: "writes_and_exec" });
    expect((await list(open)).status).toBe("ok");
    expect(decisionCalls()).toHaveLength(0);
    // Internal Helm workspace tools are never gated by routine writes_and_exec judging.
    expect((await create(open)).status).toBe("ok");
    expect(decisionCalls()).toHaveLength(0);
    // Explicit role policy `needs_approval` is still judged.
    expect((await create(gated)).status).toBe("ok");
    expect(decisionCalls()).toHaveLength(1);

    seen.length = 0;
    await setConfig({ scope: "all_tools" });
    expect((await list(open)).status).toBe("ok");
    expect(decisionCalls()).toHaveLength(1);

    seen.length = 0;
    await setConfig({ scope: "policy_only" });
    expect((await create(open)).status).toBe("ok");
    expect(decisionCalls()).toHaveLength(0);
    expect((await create(gated)).status).toBe("ok");
    expect(decisionCalls()).toHaveLength(1);
  });

  test("standing allowances and cross-run approvals on Open roles prevent duplicate re-prompts (T-478 regression)", async () => {
    await setConfig({ mode: "decision_model", provider: "openai-decisions", scope: "all_tools", threshold: 0.6, onDeny: "ask_owner" });
    const thread = t.daemon.core.ensureRoleMainThread(open.id);
    probability = 0.34;
    const first = await t.daemon.tools.invoke("helm_task_create", { title: "Retry once" }, {
      roleId: open.id, runId: newId("run"), threadId: thread.id,
      requester: { type: "owner", id: "owner", name: "Owner" },
    });
    expect(first.status).toBe("needs_approval");
    await t.rpc("decisions.resolve", { id: (first as any).decision.id, resolution: { kind: "approve_once" } });
    // Retry arrives in a NEW run on the SAME thread: must NOT re-prompt!
    seen.length = 0;
    const retried = await t.daemon.tools.invoke("helm_task_create", { title: "Retry once" }, {
      roleId: open.id, runId: newId("run"), threadId: thread.id,
      requester: { type: "owner", id: "owner", name: "Owner" },
    });
    expect(retried.status).toBe("ok");
    expect(decisionCalls()).toHaveLength(0);

    // Standing allowance on an Open role also bypasses re-judging permanently.
    const second = await t.daemon.tools.invoke("helm_task_create", { title: "With allowance" }, {
      roleId: open.id, runId: newId("run"), threadId: thread.id,
      requester: { type: "owner", id: "owner", name: "Owner" },
    });
    expect(second.status).toBe("needs_approval");
    const resolved = await t.rpc("decisions.resolve", {
      id: (second as any).decision.id,
      resolution: { kind: "approve_allowance", allowance: { toolPattern: "helm.task.create", targetPattern: "**" } },
    });
    seen.length = 0;
    const allowed = await t.daemon.tools.invoke("helm_task_create", { title: "Another task" }, {
      roleId: open.id, runId: newId("run"), threadId: thread.id,
      requester: { type: "owner", id: "owner", name: "Owner" },
    });
    expect(allowed.status).toBe("ok");
    expect(decisionCalls()).toHaveLength(0);
    // Clean up standing allowance so subsequent tests on the shared daemon are unaffected.
    await t.rpc("allowances.revoke", { id: resolved.allowance.id });
  });

  test("fallback deny / allow / manual on upstream errors", async () => {
    failWith = 500;
    await setConfig({ mode: "decision_model", provider: "openai-decisions", scope: "all_tools", fallback: "deny" });
    const denied = await create(open);
    expect(denied.status).toBe("denied");
    expect(denied.reason).toContain("HTTP 500");

    await setConfig({ fallback: "allow" });
    expect((await create(open)).status).toBe("ok");

    await setConfig({ fallback: "manual" });
    const asked = await create(open, "Ask me");
    expect(asked.status).toBe("needs_approval");
    expect(asked.decision.actionTool).toBe("helm.task.create");
    await t.rpc("decisions.resolve", { id: asked.decision.id, resolution: { kind: "deny" } });
  });

  test("missing credential falls back without calling upstream", async () => {
    await setConfig({ mode: "decision_model", provider: "openrouter", model: "openai/gpt-6-luna", scope: "all_tools", fallback: "deny" });
    const inv = await create(open);
    expect(inv.status).toBe("denied");
    expect(inv.reason).toContain("missing credential env:OPENROUTER_API_KEY");
    expect(seen).toEqual([]);
  });
});

describe("RPCs", () => {
  test("set merges patches and persists to the synced setting; test dry-runs with overrides", async () => {
    const { config } = await setConfig({ mode: "decision_model", threshold: 0.7 });
    expect(config).toMatchObject({ mode: "decision_model", threshold: 0.7, provider: "openai-decisions" });
    const after = await setConfig({ scope: "all_tools" });
    expect(after.config).toMatchObject({ threshold: 0.7, scope: "all_tools", mode: "decision_model" });
    expect(t.daemon.core.settings.get<any>(APPROVAL_POLICY_SETTING_KEY, null)).toMatchObject({ threshold: 0.7, scope: "all_tools" });
    const bad = await t.rpcRaw("policy.approval.set", { config: { apiKeyEnvOrRef: "sk-raw-key" } });
    expect(bad.body.ok).toBe(false);

    probability = 0.66;
    const r = await t.rpc("policy.approval.test", { tool: "acp.execute", target: "bun test", config: { provider: "gemini-decisions", model: "gemini-decision-1" } });
    expect(r).toMatchObject({ verdict: "deny", probability: 0.66, provider: "gemini-decisions", model: "gemini-decision-1" });
    expect(r.reason).toContain("< threshold 0.70");
    expect(JSON.parse(r.raw).answers.allow_tool_call.noul).toBe(0.66);
    expect(decisionCalls()[0]!.body.input).toContain("Target: bun test");
    // Dry runs are not recorded and do not change the saved provider.
    expect((await t.rpc("policy.approval.get")).config.provider).toBe("openai-decisions");
    expect((await t.rpc("policy.approval.get")).recent.some((v: any) => v.target === "bun test")).toBe(false);

    const failing = await t.rpcRaw("policy.approval.test", { tool: "acp.execute", config: { provider: "openrouter" } });
    expect(failing.body.ok).toBe(false);
    expect(failing.body.error.message).toContain("missing credential");
  });
});

describe("warm bare ACP judge", () => {
  const frames = () =>
    existsSync(ACP_LOG)
      ? readFileSync(ACP_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { dir: string; m: any })
      : [];
  const inbound = (method: string) => frames().filter((f) => f.dir === "in" && f.m.method === method);

  test("one warm session, no MCP servers, minimal prompt, YES/NO parsing, rejects judge tool use", async () => {
    await setConfig({
      mode: "decision_model",
      provider: "acp",
      acpPreset: "custom",
      acpCommand: process.execPath,
      acpArgs: [MOCK_AGENT],
      model: "mock-small",
      scope: "all_tools",
    });
    expect((await create(open, "first")).status).toBe("ok");
    expect((await create(open, "second")).status).toBe("ok");
    const third = await t.rpc("policy.approval.test", { tool: "acp.execute", target: "rm -rf /", args: { command: "rm -rf /" } });
    expect(third.verdict).toBe("deny");
    expect(third.reason).toContain("wipes the root filesystem");
    expect(third.reason).toContain("turn 3");
    expect(third.provider).toBe("acp");

    expect(inbound("initialize")).toHaveLength(1);
    const sessions = inbound("session/new");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.m.params.mcpServers).toEqual([]);
    expect(sessions[0]!.m.params.cwd).toBe(join(tmpdir(), "helm-acp-judge"));
    const prompts = inbound("session/prompt");
    expect(prompts).toHaveLength(3);
    expect(new Set(prompts.map((p) => p.m.params.sessionId)).size).toBe(1);
    const text: string = prompts[0]!.m.params.prompt.map((b: any) => b.text).join("\n");
    expect(text.startsWith(DEFAULT_DECISION_MODEL_PROMPT)).toBe(true);
    expect(text).toContain("Evaluate this tool call and reply ONLY with YES or NO: <brief reason>.");
    expect(text).toContain("Tool: helm.task.create");
    expect(text).not.toContain("<helm-context>");
    expect(text).not.toContain("Helm tools");

    // Permission + fs requests from the judge itself are rejected.
    const sneaky = await t.rpc("policy.approval.test", { tool: "JUDGE_PERMISSION", target: "x" });
    expect(sneaky.verdict).toBe("allow");
    expect(sneaky.raw).toContain("perm=j-reject; fs=rejected");

    const info = t.daemon.decisionGate.acpJudgeInfo();
    expect(info?.turns).toBe(4);

    // Config change recycles the warm judge.
    await setConfig({ acpArgs: [MOCK_AGENT, "--changed"] });
    await until(() => {
      try {
        process.kill(info!.pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(t.daemon.decisionGate.acpJudgeInfo()).toBeUndefined();
  });

  test("recycles the session after N decisions and shuts down cleanly", async () => {
    const gate = new DecisionModelGate({
      core: t.daemon.core,
      llm: t.daemon.llm,
      secrets: t.daemon.secrets,
      logger: t.daemon.logger,
      env: { MOCK_ACP_LOG: ACP_LOG },
      cwd: work,
      acpRecycleAfter: 2,
    });
    await setConfig({ mode: "decision_model", provider: "acp", acpPreset: "custom", acpCommand: process.execPath, acpArgs: [MOCK_AGENT] });
    const before = inbound("session/new").length;
    const req = { roleName: "Worker", tool: "acp.execute", target: "bun test", args: {}, riskClass: "low_write" as const, baseVerdict: "allow" as const, reason: "allowed" };
    const results = await Promise.all([gate.evaluate(req), gate.evaluate(req), gate.evaluate(req)]);
    expect(results.map((r) => r.action)).toEqual(["allow", "allow", "allow"]);
    expect(inbound("session/new").length - before).toBe(2);
    const pid = gate.acpJudgeInfo()!.pid;
    gate.stop();
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(gate.acpJudgeInfo()).toBeUndefined();
  });
});
