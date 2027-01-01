import { describe, expect, test } from "bun:test";
import {
  AndroidCommand,
  canTransitionTask,
  ArdiaMessage,
  compareHlc,
  DaemonSystemMethods,
  decodeHlc,
  DEFAULT_MAIN_AGENT_ID,
  encodeHlc,
  EventRoutingRule,
  formatTaskKey,
  globMatch,
  HelmServerFrame,
  HelmStreamEvent,
  HubEventsDoneRequest,
  isIdOf,
  isPRReadyToShip,
  isQuietTime,
  isTerminalRunStatus,
  matchRoutingRule,
  ModelConfig,
  newId,
  NOBODY,
  parseRpcParams,
  parseTaskKey,
  PodId,
  PROTOCOL_VERSION,
  QuietTimeConfig,
  RpcMethods,
  RpcResponse,
  runOnOf,
  SLACK_MENTIONS_TRIGGER_ID,
  SLACK_TRIGGER_ID,
  Task,
  TaskCreateInput,
  TaskId,
  TaskPRInfo,
  TaskUpdateInput,
  Thread,
  tickHlc,
  TriggerId,
  ulid,
  ulidTime,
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
    expect(canTransitionTask("archived", "shipped")).toBe(false);
    // The two moves agents are told to make from wherever a task is: hand it to the owner, or close it.
    for (const from of ["backlog", "working", "blocked", "in_review", "ready", "parked"] as const) {
      expect(canTransitionTask(from, "needs_decision")).toBe(true);
      expect(canTransitionTask(from, "shipped")).toBe(true);
    }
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

});

describe("policy", () => {
  test("glob matching", () => {
    expect(globMatch("github.*", "github.merge_pr")).toBe(true);
    expect(globMatch("github.*", "slack.post")).toBe(false);
    expect(globMatch("**", "anything/at/all")).toBe(true);
    expect(globMatch("a/*", "a/b/c")).toBe(false);
    expect(globMatch("github.{push,create_pr}*", "github.create_pr")).toBe(true);
    expect(globMatch("x.y", "xzy")).toBe(false);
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

describe("triggers", () => {
  test("a new status ends a run, and a chat names its computer in one of two ways", () => {
    expect(isTerminalRunStatus("skipped")).toBe(true);
    const [pinnedPodId, firstPodId] = [newId("pod"), newId("pod")] as [PodId, PodId];
    expect(runOnOf({ pinnedPodId })).toEqual({ podId: pinnedPodId, only: true });
    expect(runOnOf({ firstPodId })).toEqual({ podId: firstPodId, only: false });
    expect(runOnOf({})).toBeUndefined();
    expect(PodId.safeParse(NOBODY).success).toBe(true);
    // The chat with the tail of a trigger's id is that trigger's own. Helm's main chat is nobody's.
    for (const id of [SLACK_TRIGGER_ID, SLACK_MENTIONS_TRIGGER_ID]) expect(TriggerId.parse(id).slice(4)).not.toBe(DEFAULT_MAIN_AGENT_ID.slice(4));
  });

  test("a change names only what it changes, and a chat is kept on a computer unless said otherwise", () => {
    const id = newId("trigger");
    expect(DaemonSystemMethods["triggers.save"].input.parse({ id, enabled: false })).toEqual({ id, enabled: false });
    expect(DaemonSystemMethods["triggers.save"].input.parse({ when: { kind: "event", topic: "helm.run.failed" }, runOn: null }))
      .toEqual({ when: { kind: "event", topic: "helm.run.failed", about: [] }, runOn: null });
    expect(DaemonSystemMethods["triggers.save"].input.safeParse({ when: { kind: "cron", cron: "0 9 * * *" } }).success).toBe(false);
    expect(parseRpcParams("threads.setPod", { threadId: newId("thread"), podId: null })).toMatchObject({ only: true });
    expect(HubEventsDoneRequest.safeParse({ ids: Array(101).fill("evt") }).success).toBe(false);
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
    expect(matchRoutingRule(rules, { source: "slack", channelOrRepo: "#support", summary: "help" })?.name).toBe("support");
    expect(matchRoutingRule(rules, { source: "slack", channelOrRepo: "#random", summary: "hi" })?.name).toBe("catch-all");
    expect(matchRoutingRule(rules, { source: "cron", channelOrRepo: "daily", summary: "x" })).toBeUndefined();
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

  test("Ardia plugin frames", () => {
    expect(ArdiaMessage.parse({ type: "ping", nonce: "1" }).type).toBe("ping");
    const action = ArdiaMessage.parse({
      type: "action",
      request: { id: newId("browserAction"), tabId: 3, action: { kind: "type", ref: "e12", text: "hello" } },
    });
    expect(action.type === "action" && action.request.action.kind === "type" && action.request.action.submit).toBe(false);
    expect(ArdiaMessage.safeParse({ type: "action", request: { id: newId("browserAction"), tabId: 3, action: { kind: "rm_rf" } } }).success).toBe(false);
    expect(ArdiaMessage.safeParse({ type: "stop_all" }).success).toBe(true);
  });

  test("android commands", () => {
    expect(AndroidCommand.safeParse({ type: "accessibility_tap", commandId: newId("command"), target: { x: 10, y: 20 } }).success).toBe(true);
    expect(AndroidCommand.safeParse({ type: "sms_send", commandId: newId("command"), to: "+15550100", body: "" }).success).toBe(false);
  });
});

describe("rpc & stream", () => {
  test("every method has a dotted name and a description", () => {
    for (const [name, def] of Object.entries(RpcMethods)) {
      expect(name).toMatch(/^[a-zA-Z]+(\.[a-zA-Z_]+)+$/);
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
    expect(RpcResponse.parse({ id: "1", ok: false, error: { code: "forbidden", message: "no" } }).ok).toBe(false);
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
