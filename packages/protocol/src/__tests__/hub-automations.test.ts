import { describe, expect, test } from "bun:test";
import {
  DaemonSystemMethods,
  emptyAutomationRunTelemetry,
  HubConfigSchema,
  HubIdentitySchema,
  HubAutomationRunReportSchema,
  HubQueuedEventSchema,
  HubStatusSchema,
  IssueReportInputSchema,
  IssueReportSchema,
  AutomationManifestSchema,
  AutomationMcpResponseMetaSchema,
  AutomationRunRecordSchema,
  AutomationSourceSchema,
  AutomationTriggerSchema,
  AutomationUiRenderResultSchema,
  AutomationUiSpecSchema,
  mergeHubConfig,
  RpcMethods,
} from "../index";

const identity = {
  userId: "u_1",
  email: "dev@example.com",
  name: "Dev",
  role: "member" as const,
  webhookToken: "tok",
  webhookBaseUrl: "https://hub.example.com/hooks",
  gitUserRepoUrl: "https://hub.example.com/git/u_1.git",
  gitOrgRepoUrl: "https://hub.example.com/git/org.git",
  allowedProviders: ["anthropic"],
};

describe("Hub contracts", () => {
  test("HubConfig defaults to a disabled, unconfigured hub", () => {
    expect(HubConfigSchema.parse({})).toEqual({
      url: "",
      apiKeyRef: "secret:hub_api_key",
      enabled: false,
      proxyLlm: false,
      proxyDictation: false,
      syncIntervalSec: 30,
      eventPollIntervalSec: 10,
      maxEventsPerBatch: 10,
      maxEventsPerMinute: 30,
    });
    expect(() => HubConfigSchema.parse({ syncIntervalSec: 0 })).toThrow();
  });

  test("mergeHubConfig applies patches and clears deviceId with null", () => {
    const base = HubConfigSchema.parse({ url: "https://hub.example.com", deviceId: "dev-1" });
    const merged = mergeHubConfig(base, { enabled: true, proxyLlm: true });
    expect(merged).toMatchObject({ url: "https://hub.example.com", enabled: true, proxyLlm: true, deviceId: "dev-1" });
    expect(mergeHubConfig(merged, { deviceId: null }).deviceId).toBeUndefined();
  });

  test("HubStatus, identity and queued events round-trip", () => {
    const status = HubStatusSchema.parse({
      configured: true,
      connected: true,
      url: "https://hub.example.com",
      identity: { ...identity, monthlyTokenLimit: null },
      lastSyncAt: null,
      lastEventPollAt: null,
      queuedEventsProcessed: 0,
      error: null,
      config: {},
    });
    expect(status.identity?.role).toBe("member");
    expect(status.config.apiKeyRef).toBe("secret:hub_api_key");
    expect(() => HubIdentitySchema.parse({ ...identity, role: "owner" })).toThrow();

    const event = HubQueuedEventSchema.parse({
      seq: 7,
      id: "evt-1",
      topic: "github.pull_request.opened",
      source: "github",
      scope: "shared",
      payload: { number: 1 },
      headers: { "x-github-event": "pull_request" },
      receivedAt: "2026-12-11T00:00:00.000Z",
    });
    expect(event.dedupeKey).toBeUndefined();
    expect(() => HubQueuedEventSchema.parse({ ...event, seq: 1.5 })).toThrow();
  });

  test("HubAutomationRunReport validates trigger kinds and statuses", () => {
    const report = {
      runId: "r1",
      automationId: "triage",
      automationName: "Triage",
      deviceId: "dev-1",
      triggerKind: "webhook",
      status: "budget_exceeded",
      startedAt: "a",
      finishedAt: "b",
      durationMs: 12,
      mcpCalls: 3,
      rowsReturned: 10,
      sqlCount: 40,
      nPlusOneWarnings: [{ serverId: "db", tool: "get_user", count: 25, source: "client_loop", message: "loop" }],
    };
    expect(HubAutomationRunReportSchema.parse(report).nPlusOneWarnings).toHaveLength(1);
    expect(() => HubAutomationRunReportSchema.parse({ ...report, triggerKind: "agent" })).toThrow();
  });

  test("IssueReport input defaults attachments and attachment content type", () => {
    const input = IssueReportInputSchema.parse({
      kind: "backend_n_plus_one",
      severity: "high",
      title: "get_user called per row",
      description: "",
      attachments: [{ name: "trace.txt", content: "..." }],
    });
    expect(input.attachments[0]?.contentType).toBe("text/plain");
    expect(IssueReportInputSchema.parse({ kind: "helm_bug", severity: "low", title: "x", description: "" }).attachments).toEqual([]);
    expect(() => IssueReportInputSchema.parse({ kind: "nope", severity: "low", title: "x", description: "" })).toThrow();
    const report = IssueReportSchema.parse({
      ...input,
      id: "iss_1",
      status: "open",
      syncedToHub: false,
      createdAt: "a",
      updatedAt: "a",
    });
    expect(report.status).toBe("open");
  });
});

describe("Automation contracts", () => {
  test("manifest applies defaults and structured uiMode for UI automations", () => {
    const headless = AutomationManifestSchema.parse({ id: "pr-triage", name: "PR triage", kind: "headless" });
    expect(headless).toMatchObject({
      description: "",
      scope: "personal",
      version: "1.0.0",
      enabled: true,
      triggers: [{ kind: "manual" }],
      requiredMcps: [],
      entryFile: "index.ts",
      tags: [],
      budget: { maxMcpCalls: 20, maxCallsPerTool: 5, maxDurationMs: 30_000, maxRowsReturned: 5_000, blockOnNPlusOne: false },
    });
    expect(headless.uiMode).toBeUndefined();

    expect(AutomationManifestSchema.parse({ id: "board", name: "Board", kind: "ui" }).uiMode).toBe("structured");
    expect(AutomationManifestSchema.parse({ id: "board", name: "Board", kind: "ui", uiMode: "sandbox" }).uiMode).toBe("sandbox");
    expect(AutomationManifestSchema.parse({ id: "b2", name: "B", kind: "headless", budget: { maxMcpCalls: 3 } }).budget.maxCallsPerTool).toBe(5);
  });

  test("manifest id must be a lowercase slug", () => {
    for (const id of ["a", "Upper", "-lead", "has space", "x".repeat(65)]) {
      expect(() => AutomationManifestSchema.parse({ id, name: "n", kind: "headless" })).toThrow();
    }
    expect(AutomationManifestSchema.parse({ id: "ok_id-2", name: "n", kind: "headless" }).id).toBe("ok_id-2");
  });

  test("triggers are a discriminated union with webhook dedupe default", () => {
    expect(AutomationTriggerSchema.parse({ kind: "webhook", topicPattern: "github.*" })).toEqual({
      kind: "webhook",
      topicPattern: "github.*",
      dedupe: "per_user",
    });
    expect(AutomationTriggerSchema.parse({ kind: "cron", expression: "0 9 * * 1" })).toEqual({ kind: "cron", expression: "0 9 * * 1" });
    expect(() => AutomationTriggerSchema.parse({ kind: "webhook" })).toThrow();
    expect(() => AutomationTriggerSchema.parse({ kind: "interval" })).toThrow();
  });

  test("AutomationSource wraps a parsed manifest", () => {
    const src = AutomationSourceSchema.parse({ manifest: { id: "ui-board", name: "Board", kind: "ui" }, code: "export default 1" });
    expect(src.manifest.uiMode).toBe("structured");
  });

  test("run record and MCP response meta", () => {
    const run = AutomationRunRecordSchema.parse({
      runId: "r1",
      automationId: "m1",
      automationName: "M",
      triggerKind: "manual",
      status: "ok",
      startedAt: "a",
      finishedAt: "b",
      durationMs: 5,
      logs: [{ ts: "a", level: "info", message: "hi" }],
      telemetry: emptyAutomationRunTelemetry(),
    });
    expect(run.telemetry.callsByTool).toEqual({});
    expect(() => AutomationRunRecordSchema.parse({ ...run, logs: [{ ts: "a", level: "trace", message: "x" }] })).toThrow();
    expect(AutomationMcpResponseMetaSchema.parse({ sqlCount: 40, nPlusOne: { count: 39, message: "per-row" } }).sqlCount).toBe(40);
  });

  test("UI Kit spec validates every block type", () => {
    const spec = AutomationUiSpecSchema.parse({
      title: "Open PRs",
      blocks: [
        { type: "header", title: "PRs", badges: [{ label: "live", tone: "ok" }], actions: [{ id: "r", label: "Refresh", action: "refresh" }] },
        { type: "metrics", items: [{ label: "Open", value: 4 }, { label: "Stale", value: "2", tone: "warn" }] },
        { type: "filters", fields: [{ name: "q", label: "Search", type: "text" }] },
        {
          type: "table",
          columns: [{ key: "title", label: "Title" }, { key: "age", label: "Age", kind: "number" }],
          rows: [{ id: 1, title: "Fix", age: 3 }],
          rowActions: [{ id: "close", label: "Close", action: "close", tone: "danger", confirm: { title: "Close?", message: "Sure?" } }],
        },
        { type: "detail", title: "PR #1", fields: [{ label: "Draft", value: false }, { label: "Reviewer", value: null }] },
        { type: "form", action: "comment", fields: [{ name: "body", label: "Body", type: "textarea", required: true }] },
        { type: "chart", chartType: "bar", data: [{ d: "Mon", n: 2 }], xKey: "d", yKey: "n" },
        { type: "markdown", content: "**hi**" },
        { type: "alert", tone: "danger", message: "Budget exceeded" },
      ],
      toast: { message: "Saved" },
    });
    const table = spec.blocks.find((b) => b.type === "table");
    expect(table?.type === "table" && table.rowIdKey).toBe("id");
    expect(() => AutomationUiSpecSchema.parse({ title: "x", blocks: [{ type: "iframe", src: "x" }] })).toThrow();
    expect(() => AutomationUiSpecSchema.parse({ title: "x", blocks: [{ type: "alert", tone: "pink", message: "m" }] })).toThrow();
  });

  test("render result requires telemetry", () => {
    const ok = AutomationUiRenderResultSchema.parse({ runId: "r", mode: "sandbox", html: "<p>x</p>", telemetry: emptyAutomationRunTelemetry(), durationMs: 1 });
    expect(ok.mode).toBe("sandbox");
    expect(() => AutomationUiRenderResultSchema.parse({ runId: "r", mode: "structured", durationMs: 1 })).toThrow();
  });
});

describe("DaemonSystemMethods hub/issues/automations", () => {
  test("every new method is registered", () => {
    for (const m of [
      "hub.status", "hub.configure", "hub.test", "hub.syncNow",
      "issues.list", "issues.create", "issues.updateStatus",
      "automations.list", "automations.get", "automations.save", "automations.delete", "automations.toggle", "automations.run",
      "automations.renderUi", "automations.runUiAction", "automations.runs", "automations.publish",
    ]) {
      expect(DaemonSystemMethods).toHaveProperty([m]);
    }
  });

  test("inputs apply defaults and reject bad ids", () => {
    expect(DaemonSystemMethods["hub.status"].input.parse(undefined)).toEqual({});
    expect(DaemonSystemMethods["issues.list"].input.parse(undefined)).toEqual({ limit: 100 });
    expect(DaemonSystemMethods["automations.runs"].input.parse(undefined)).toEqual({ limit: 50 });
    expect(DaemonSystemMethods["automations.list"].input.parse(undefined)).toEqual({});
    expect(() => DaemonSystemMethods["automations.get"].input.parse({ id: "Bad Id" })).toThrow();
    expect(DaemonSystemMethods["hub.configure"].input.parse({ config: { enabled: true } })).toEqual({ config: { enabled: true } });
    const saved = DaemonSystemMethods["automations.save"].input.parse({
      manifest: { id: "m1", name: "M", kind: "headless" },
      code: "export default async () => 1",
      repoPath: "/ignored",
    });
    expect(saved).not.toHaveProperty("repoPath");
    expect(saved.manifest.enabled).toBe(true);
  });
});

describe("Apps & Automations naming", () => {
  test("RPCs live under automations.* and nothing in the RPC surface mentions the retired macro naming", () => {
    const methods = { ...DaemonSystemMethods, ...RpcMethods } as Record<string, { description: string }>;
    const names = Object.keys(methods);
    for (const m of ["list", "get", "save", "delete", "toggle", "run", "renderUi", "runUiAction", "runs", "publish"]) {
      expect(names).toContain(`automations.${m}`);
    }
    expect(names.filter((n) => /macro/i.test(n))).toEqual([]);
    expect(Object.entries(methods).filter(([, def]) => /macro/i.test(def.description)).map(([n]) => n)).toEqual([]);
  });
});
