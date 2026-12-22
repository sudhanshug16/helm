import { describe, expect, test } from "bun:test";
import {
  allowanceCovers,
  Allowance,
  AndroidCommand,
  canTransitionTask,
  ChromeExtMessage,
  compareHlc,
  DecisionRequest,
  decodeHlc,
  encodeHlc,
  evaluatePolicy,
  EventRoutingRule,
  formatTaskKey,
  globMatch,
  HelmServerFrame,
  HelmStreamEvent,
  isFactCurrent,
  isIdOf,
  isPRReadyToShip,
  isQuietTime,
  MemoryFact,
  ModelConfig,
  newId,
  parseRpcParams,
  parseTaskKey,
  PROTOCOL_VERSION,
  QuietTimeConfig,
  routeEvent,
  RpcMethods,
  RpcResponse,
  Task,
  TaskCreateInput,
  TaskId,
  TaskPRInfo,
  TaskUpdateInput,
  Thread,
  tickHlc,
  ulid,
  ulidTime,
  DEFAULT_RISK_VERDICTS,
  type PolicyProfile,
} from "../index";

const NOW = "2026-12-07T12:00:00.000Z";

describe("ids", () => {
  test("ulid is 26 Crockford chars, monotonic, and time-decodable", () => {
    // Generator is monotonic across calls, so use a time ahead of any id minted so far.
    const t = Date.now() + 60_000;
    const a = ulid(t);
    const b = ulid(t);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(b > a).toBe(true);
    expect(ulidTime(a)).toBe(t);
  });

  test("prefixed ids validate against their own schema only", () => {
    const id = newId("task");
    expect(id.startsWith("task_")).toBe(true);
    expect(TaskId.safeParse(id).success).toBe(true);
    expect(TaskId.safeParse(newId("thread")).success).toBe(false);
    expect(isIdOf("thread", newId("thread"))).toBe(true);
    expect(isIdOf("agent", "agt_nope")).toBe(false);
  });

  test("ids sort by creation time", () => {
    const ids = Array.from({ length: 50 }, () => newId("message"));
    expect([...ids].sort()).toEqual(ids);
  });

  test("task keys round-trip", () => {
    expect(formatTaskKey(42)).toBe("T-42");
    expect(parseTaskKey("T-42")).toBe(42);
    expect(() => parseTaskKey("T-0")).toThrow();
    expect(() => formatTaskKey(0)).toThrow();
  });
});

describe("work graph", () => {
  const pr = TaskPRInfo.parse({
    repo: "acme/api",
    number: 7,
    url: "https://github.com/acme/api/pull/7",
    headSha: "abc1234def",
  });

  test("task parses with defaults applied", () => {
    const task = Task.parse({
      id: newId("task"),
      key: "T-1",
      title: "Ship onboarding",
      status: "backlog",
      domain: "engineering",
      priority: "normal",
      createdBy: "owner",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(task.labels).toEqual([]);
    expect(task.assigneeRoleIds).toEqual([]);
    expect(Task.safeParse({ ...task, key: "TASK-1" }).success).toBe(false);
  });

  test("create input defaults and update input requires a field", () => {
    expect(TaskCreateInput.parse({ title: "x" })).toMatchObject({ domain: "engineering", priority: "normal", status: "backlog" });
    expect(TaskCreateInput.safeParse({ title: "x", status: "shipped" }).success).toBe(false);
    expect(TaskUpdateInput.safeParse({}).success).toBe(false);
    expect(TaskUpdateInput.safeParse({ status: "ready" }).success).toBe(true);
  });

  test("status transitions", () => {
    expect(canTransitionTask("backlog", "working")).toBe(true);
    expect(canTransitionTask("backlog", "shipped")).toBe(false);
    expect(canTransitionTask("archived", "backlog")).toBe(true);
  });

  test("PR readiness requires clean review on head, green CI, and screenshots for UX", () => {
    expect(isPRReadyToShip(pr)).toBe(false);
    const green = { ...pr, ciStatus: "passed" as const, codexClean: true, codexReviewSha: pr.headSha };
    expect(isPRReadyToShip(green)).toBe(true);
    expect(isPRReadyToShip({ ...green, codexReviewSha: "stale000" })).toBe(false);
    expect(isPRReadyToShip({ ...green, hasUxChanges: true })).toBe(false);
    expect(isPRReadyToShip({ ...green, hasUxChanges: true, screenshotsAttached: true })).toBe(true);
  });
});

describe("agents", () => {
  test("model config rejects raw keys and requires baseUrl for openai-compatible", () => {
    expect(ModelConfig.safeParse({ provider: "anthropic", model: "m", apiKeyEnvOrRef: "sk-raw-key" }).success).toBe(false);
    expect(ModelConfig.safeParse({ provider: "openai-compatible", model: "m" }).success).toBe(false);
    expect(ModelConfig.safeParse({ provider: "openai-compatible", model: "m", baseUrl: "http://localhost:11434/v1" }).success).toBe(true);
    // ACP harnesses bring their own login: no apiKeyEnvOrRef, but a command or a known preset.
    expect(ModelConfig.safeParse({ provider: "acp", model: "default" }).success).toBe(false);
    expect(ModelConfig.safeParse({ provider: "acp", model: "default", acpPreset: "custom" }).success).toBe(false);
    expect(ModelConfig.safeParse({ provider: "acp", model: "default", acpPreset: "opencode" }).success).toBe(true);
    expect(ModelConfig.safeParse({ provider: "acp", model: "default", acpCommand: "/opt/bin/codex-acp", acpArgs: [], acpCwd: "/tmp" }).success).toBe(true);
    expect(ModelConfig.safeParse({ provider: "acp", model: "default", acpPreset: "nope" }).success).toBe(false);
  });

  test("thread invariants", () => {
    const base = { id: newId("thread"), roleId: newId("agent"), title: "t", createdAt: NOW, updatedAt: NOW };
    expect(Thread.safeParse({ ...base, kind: "task_thread" }).success).toBe(false);
    expect(Thread.safeParse({ ...base, kind: "task_thread", taskId: newId("task") }).success).toBe(true);
    expect(Thread.safeParse({ ...base, kind: "side_chat", branchFromMessageId: newId("message") }).success).toBe(false);
  });

  test("Helm is one agent: no legacy persona packs are exported", async () => {
    const index = await import("../index");
    for (const name of ["DEFAULT_ROLE_PACKS", "ORCHESTRATOR_ROLE", "BUILDER_ROLE", "instantiateDefaultRolePacks", "instantiateRole", "mainAgentTemplate"]) {
      expect(name in index).toBe(false);
    }
  });
});

describe("policy", () => {
  const builderPolicy: PolicyProfile = {
    name: "builder",
    defaults: { ...DEFAULT_RISK_VERDICTS },
    rules: [
      // Order matters: first match wins, so the protected-branch deny precedes the general allow.
      { id: "build-protected-push", description: "", toolPattern: "github.push*", targetPattern: "**:{main,master,release/**}", verdict: "deny" },
      { id: "build-branches", description: "", toolPattern: "github.{push,create_pr,update_pr,comment}*", verdict: "allow" },
      { id: "build-merge", description: "", toolPattern: "github.merge*", verdict: "needs_approval" },
      { id: "build-secrets", description: "", toolPattern: "**", riskClass: "payments_auth_secrets", verdict: "deny" },
    ],
  };

  test("glob matching", () => {
    expect(globMatch("github.*", "github.merge_pr")).toBe(true);
    expect(globMatch("github.*", "slack.post")).toBe(false);
    expect(globMatch("**", "anything/at/all")).toBe(true);
    expect(globMatch("a/*", "a/b/c")).toBe(false);
    expect(globMatch("github.{push,create_pr}*", "github.create_pr")).toBe(true);
    expect(globMatch("x.y", "xzy")).toBe(false);
  });

  test("first matching rule wins, then risk defaults", () => {
    expect(evaluatePolicy(builderPolicy, { tool: "github.merge_pr", riskClass: "code_merge" })).toEqual({
      verdict: "needs_approval",
      matchedRuleId: "build-merge",
    });
    expect(evaluatePolicy(builderPolicy, { tool: "github.push", target: "acme/api:main", riskClass: "low_write" }).verdict).toBe("deny");
    expect(evaluatePolicy(builderPolicy, { tool: "github.push", target: "acme/api:feat/x", riskClass: "low_write" }).verdict).toBe("allow");
    expect(evaluatePolicy(builderPolicy, { tool: "fs.read", riskClass: "read" })).toEqual({ verdict: "allow" });
    expect(evaluatePolicy(builderPolicy, { tool: "vault.read", riskClass: "payments_auth_secrets" }).verdict).toBe("deny");
  });

  test("decision request defaults", () => {
    const d = DecisionRequest.parse({
      id: newId("decision"),
      roleId: newId("agent"),
      requesterType: "team_member",
      requesterName: "Sam",
      actionTool: "slack.post_message",
      actionTarget: "#general",
      actionDigest: "deadbeefcafe",
      riskClass: "external_comms",
      summary: "Post release note",
      createdAt: NOW,
    });
    expect(d.status).toBe("pending");
    expect(d.urgentBypass).toBe(false);
  });

  test("allowance coverage", () => {
    const roleId = newId("agent");
    const a = Allowance.parse({
      id: newId("allowance"),
      grantedBy: "owner",
      roleId,
      requesterMatch: { requesterType: "team_member" },
      toolPattern: "slack.post_message",
      targetPattern: "#eng-*",
      argConstraints: { threadOnly: true },
      maxUsesPerDay: 2,
      createdAt: NOW,
    });
    const action = { roleId, requesterType: "team_member" as const, requesterId: "U1", tool: "slack.post_message", target: "#eng-alerts", args: { threadOnly: true } };
    expect(allowanceCovers(a, action)).toBe(true);
    expect(allowanceCovers(a, { ...action, target: "#general" })).toBe(false);
    expect(allowanceCovers(a, { ...action, args: { threadOnly: false } })).toBe(false);
    expect(allowanceCovers(a, { ...action, requesterType: "agent" })).toBe(false);
    expect(allowanceCovers({ ...a, usesToday: 2 }, action)).toBe(false);
    expect(allowanceCovers({ ...a, revokedAt: NOW }, action)).toBe(false);
    expect(allowanceCovers({ ...a, expiresAt: NOW }, { ...action, now: new Date(NOW) })).toBe(false);
  });

  test("quiet time wraps midnight in the configured timezone", () => {
    const cfg = QuietTimeConfig.parse({ enabled: true, timezone: "UTC", startHour: 22, endHour: 8 });
    expect(isQuietTime(cfg, new Date("2026-12-07T23:30:00Z"))).toBe(true);
    expect(isQuietTime(cfg, new Date("2026-12-07T03:00:00Z"))).toBe(true);
    expect(isQuietTime(cfg, new Date("2026-12-07T12:00:00Z"))).toBe(false);
    const ny = QuietTimeConfig.parse({ enabled: true, timezone: "America/New_York", startHour: 22, endHour: 8 });
    expect(isQuietTime(ny, new Date("2026-12-07T12:00:00Z"))).toBe(true); // 07:00 in NY
    expect(isQuietTime({ ...cfg, enabled: false }, new Date("2026-12-07T23:30:00Z"))).toBe(false);
    expect(QuietTimeConfig.safeParse({ enabled: true, startHour: 5, endHour: 5 }).success).toBe(false);
  });
});

describe("memory", () => {
  const fact = MemoryFact.parse({
    id: newId("memory"),
    entity: "billing",
    predicate: "source_of_record",
    object: "the finance spreadsheet",
    factType: "source_of_record",
    confidence: 0.9,
    validFrom: "2026-01-01T00:00:00.000Z",
    ingestedAt: NOW,
  });

  test("bi-temporal currency", () => {
    expect(isFactCurrent(fact, new Date(NOW))).toBe(true);
    expect(isFactCurrent(fact, new Date("2025-06-01T00:00:00Z"))).toBe(false);
    expect(isFactCurrent({ ...fact, supersededBy: newId("memory") }, new Date(NOW))).toBe(false);
    expect(isFactCurrent({ ...fact, validUntil: "2026-06-01T00:00:00.000Z" }, new Date(NOW))).toBe(false);
    expect(MemoryFact.safeParse({ ...fact, validUntil: "2025-01-01T00:00:00.000Z" }).success).toBe(false);
  });
});

describe("events", () => {
  test("routing picks highest-priority enabled match for the source", () => {
    const role = newId("agent");
    const mk = (over: Partial<EventRoutingRule>) =>
      EventRoutingRule.parse({ id: newId("rule"), name: "r", source: "slack", matchPattern: "**", targetRoleId: role, action: "wake_role", ...over });
    const catchAll = mk({ name: "catch-all", priority: 0 });
    const support = mk({ name: "support", matchPattern: "#support:**", priority: 10 });
    const disabled = mk({ name: "off", matchPattern: "#support:**", priority: 100, enabled: false });
    const gh = mk({ name: "gh", source: "github", priority: 50 });
    const rules = [catchAll, support, disabled, gh];
    expect(routeEvent(rules, { source: "slack", channelOrRepo: "#support", summary: "help" })?.name).toBe("support");
    expect(routeEvent(rules, { source: "slack", channelOrRepo: "#random", summary: "hi" })?.name).toBe("catch-all");
    expect(routeEvent(rules, { source: "cron", channelOrRepo: "daily", summary: "x" })).toBeUndefined();
  });
});

describe("mesh", () => {
  const podId = newId("pod");

  test("HLC encodes sortably and ticks monotonically", () => {
    const h1 = encodeHlc({ wallMs: 1000, counter: 0, podId });
    const h2 = encodeHlc({ wallMs: 1000, counter: 1, podId });
    const h3 = encodeHlc({ wallMs: 2000, counter: 0, podId });
    expect([h3, h1, h2].sort(compareHlc)).toEqual([h1, h2, h3]);
    expect(decodeHlc(h2)).toEqual({ wallMs: 1000, counter: 1, podId });

    const local = { wallMs: 5000, counter: 3, podId };
    expect(tickHlc(local, 4000)).toEqual({ wallMs: 5000, counter: 4, podId });
    expect(tickHlc(local, 6000)).toEqual({ wallMs: 6000, counter: 0, podId });
    expect(tickHlc(local, 4000, { wallMs: 5000, counter: 9, podId: newId("pod") })).toEqual({ wallMs: 5000, counter: 10, podId });
  });

  test("chrome extension frames", () => {
    expect(ChromeExtMessage.parse({ type: "ping", nonce: "1" }).type).toBe("ping");
    const action = ChromeExtMessage.parse({
      type: "action",
      request: { id: newId("browserAction"), tabId: 3, action: { kind: "type", ref: "e12", text: "hello" } },
    });
    expect(action.type === "action" && action.request.action.kind === "type" && action.request.action.submit).toBe(false);
    expect(ChromeExtMessage.safeParse({ type: "action", request: { id: newId("browserAction"), tabId: 3, action: { kind: "rm_rf" } } }).success).toBe(false);
    expect(ChromeExtMessage.safeParse({ type: "stop_all" }).success).toBe(true);
  });

  test("android commands", () => {
    expect(AndroidCommand.safeParse({ type: "accessibility_tap", commandId: newId("command"), target: { x: 10, y: 20 } }).success).toBe(true);
    expect(AndroidCommand.safeParse({ type: "sms_send", commandId: newId("command"), to: "+15550100", body: "" }).success).toBe(false);
  });
});

describe("rpc & stream", () => {
  test("every method has input/output schemas and a description", () => {
    for (const [name, def] of Object.entries(RpcMethods)) {
      expect(name).toMatch(/^[a-zA-Z]+(\.[a-zA-Z_]+)+$/);
      expect(typeof def.input.parse).toBe("function");
      expect(typeof def.output.parse).toBe("function");
      expect(def.description.length).toBeGreaterThan(0);
    }
    expect(PROTOCOL_VERSION).toBe(1);
  });

  test("params parsing applies defaults and rejects bad input", () => {
    expect(parseRpcParams("tasks.list", {})).toEqual({ limit: 50 });
    expect(parseRpcParams("tasks.get", { key: "T-3" })).toEqual({ key: "T-3" });
    expect(() => parseRpcParams("tasks.get", { key: "nope" })).toThrow();
    expect(parseRpcParams("system.health", undefined)).toEqual({});
    const sent = parseRpcParams("threads.send", { threadId: newId("thread"), content: "hi" });
    expect(sent.wake).toBe(true);
    expect(sent.attachments).toEqual([]);
    expect(sent.delivery).toBeUndefined();
    expect(parseRpcParams("threads.send", { threadId: newId("thread"), content: "hi", delivery: "followup" }).delivery).toBe("followup");
    expect(() => parseRpcParams("threads.send", { threadId: newId("thread"), content: "hi", delivery: "later" })).toThrow();
  });

  test("threads.send takes a message with only attachments, never an empty one", () => {
    const attachment = { id: "att_1", kind: "image", name: "shot.png", mimeType: "image/png", url: "/api/attachments/att_1", sizeBytes: 12 } as const;
    const threadId = newId("thread");
    expect(parseRpcParams("threads.send", { threadId, content: "", attachments: [attachment] })).toMatchObject({ content: "", attachments: [attachment], wake: true });
    expect(parseRpcParams("threads.send", { threadId, content: "look", attachments: [attachment] }).attachments).toHaveLength(1);
    expect(() => parseRpcParams("threads.send", { threadId, content: "" })).toThrow(/attach a file/);
    expect(() => parseRpcParams("threads.send", { threadId, content: "", attachments: [] })).toThrow(/attach a file/);
    expect(() => parseRpcParams("threads.send", { threadId, attachments: [attachment] } as never)).toThrow();
  });

  test("responses and stream frames", () => {
    expect(RpcResponse.parse({ id: "1", ok: false, error: { code: "needs_approval", message: "gated" } }).ok).toBe(false);
    const ev = HelmStreamEvent.parse({
      type: "message.delta",
      threadId: newId("thread"),
      runId: newId("run"),
      messageId: newId("message"),
      delta: "Hel",
    });
    const frame = HelmServerFrame.parse({ kind: "event", seq: 1, at: NOW, event: ev });
    expect(frame.kind).toBe("event");
    expect(HelmStreamEvent.safeParse({ type: "task.exploded" }).success).toBe(false);
  });
});
