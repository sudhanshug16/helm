import { afterAll, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import {
  BUILDER_ROLE, DaemonSystemMethods, DEFAULT_AGENT_SETTING_KEY, DEFAULT_CATCH_ALL_RULE_ID,
  DEFAULT_MAIN_AGENT_ID, ORCHESTRATOR_ROLE,
} from "@helm/protocol";
import { AutoCorrector } from "../events/auto-correct";
import { EventBus } from "../events/bus";
import { SecretStore } from "../secrets";
import { silentLogger } from "../util/log";
import { cleanupDirs, openStream, OWNER_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

afterAll(cleanupDirs);

async function tool(t: TestDaemon, name: string, args: Record<string, unknown> = {}) {
  const result = await t.rpc("tools.call", { name: `helm_${name}`, arguments: args });
  if (result.status !== "ok") throw new Error(`${name}: ${result.error ?? result.reason}`);
  return result.output;
}

test("connector tools reject raw credentials, sanitize output, and trigger live reload", async () => {
  const t = await startDaemon();
  try {
    const connector = t.daemon.slack.connector!;
    let reloads = 0;
    const unsubscribe = t.daemon.core.onConnectorChange(() => reloads++);
    for (const token of ["xoxb-secret", "xapp-secret", "ghp_secret", "sk-secret"]) {
      const result = await t.rpc("tools.call", {
        name: "helm_connector_upsert", arguments: { id: connector.id, config: { nested: [{ note: token }] } },
      });
      expect(result).toMatchObject({ status: "error", error: expect.stringContaining("helm_request_secret") });
      expect(JSON.stringify(result)).not.toContain(token);
    }
    expect(reloads).toBe(0);

    const updated = await tool(t, "connector_upsert", {
      id: connector.id, config: { botToken: "secret:slack-bot", sensitiveNote: "legacy-value" },
    });
    expect(updated.connector).toMatchObject({
      id: connector.id, kind: "slack", status: "disconnected",
      config: { botToken: "secret:slack-bot", sensitiveNote: "[redacted]" },
    });
    expect(t.daemon.core.events.getConnector(connector.id)?.config.appToken).toBe("env:SLACK_APP_TOKEN");
    expect(JSON.stringify(await tool(t, "connector_list"))).not.toContain("legacy-value");
    expect(reloads).toBe(1);
    await tool(t, "connector_upsert", { id: connector.id, enabled: false });
    const renamed = await tool(t, "connector_upsert", { kind: "slack", name: "Team Slack" });
    expect(renamed.connector).toMatchObject({ id: connector.id, enabled: false });
    expect(await tool(t, "connector_delete", { id: connector.id })).toEqual({ ok: true });
    expect(t.daemon.slack.connector).toBeUndefined();
    expect(reloads).toBe(4);
    unsubscribe();
  } finally {
    await t.stop();
  }
});

test("disabling or deleting built-in event connectors takes effect without restarting", async () => {
  const t = await startDaemon();
  try {
    const cron = t.daemon.cron.connector!;
    t.daemon.cron.upsert({ name: "every-minute", schedule: "* * * * *" });
    const at = new Date();
    expect(await t.daemon.cron.tick(at)).toEqual(["every-minute"]);
    await tool(t, "connector_delete", { id: cron.id });
    expect(await t.daemon.cron.tick(new Date(at.getTime() + 60_000))).toEqual([]);

    const android = t.daemon.core.events.getConnectorByKind("android", "Android")!;
    await tool(t, "connector_upsert", { id: android.id, enabled: false });
    const response = await fetch(`${t.url}/api/events/android`, {
      method: "POST",
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "notification_received", notificationKey: "notification", packageName: "com.example",
        appName: "Example", title: "Hello", text: "Test", canInlineReply: false, postedAt: at.toISOString(),
      }),
    });
    expect(response.status).toBe(403);
    expect(t.daemon.core.listEvents({ source: "android_notification" }).items).toEqual([]);
  } finally {
    await t.stop();
  }
});

test("routing tools update and list rules, and event tools filter by status and source", async () => {
  const t = await startDaemon();
  try {
    const role = t.daemon.core.upsertRole({ role: BUILDER_ROLE }).role;
    const { rule } = await tool(t, "routing_upsert", {
      name: "Billing", source: "slack", matchPattern: "C123:**", targetRoleId: role.id,
      action: "ignore", priority: 12,
    });
    await tool(t, "routing_upsert", { ...rule, name: "Ignore billing", priority: 35 });
    const { rules } = await tool(t, "routing_list");
    expect(rules[0]).toMatchObject({ id: rule.id, name: "Ignore billing", targetRoleName: role.name, priority: 35 });
    const { event } = t.daemon.bus.ingest({
      source: "slack", connectorId: t.daemon.slack.connector!.id,
      dedupeKey: "routing-test", channelOrRepo: "C123", summary: "Billing note",
    });
    expect((await tool(t, "event_list", { status: "filtered", source: "slack", limit: 1 })).items)
      .toEqual([expect.objectContaining({ id: event.id, summary: "Billing note" })]);
    expect((await tool(t, "event_list", { status: "pending", source: "slack" })).items).toEqual([]);
    await tool(t, "routing_delete", { id: rule.id });
    expect((await tool(t, "routing_list")).rules.map((entry: { id: string }) => entry.id)).not.toContain(rule.id);
  } finally {
    await t.stop();
  }
});

test("agent tools patch model and role fields and retarget the default catch-all", async () => {
  const t = await startDaemon();
  try {
    const role = t.daemon.core.upsertRole({ role: BUILDER_ROLE }).role;
    const result = await tool(t, "agent_update", { id: role.id, patch: {
      description: "Handles billing", systemInstructions: "Check billing.", allowedTools: ["helm.*"],
      modelConfig: { model: "updated-model", apiKeyEnvOrRef: "secret:agent-key" },
    } });
    expect(result.role).toMatchObject({
      id: role.id, slug: role.slug, description: "Handles billing", systemInstructions: "Check billing.",
      allowedTools: ["helm.*"], modelConfig: { provider: role.modelConfig.provider, model: "updated-model", apiKeyEnvOrRef: "secret:agent-key" },
    });
    const patched = await tool(t, "agent_update", { id: role.id, patch: { description: "Updated only" } });
    expect(patched.role).toMatchObject({ allowedTools: ["helm.*"], modelConfig: result.role.modelConfig });
    expect(await tool(t, "agent_set_default", { id: role.id })).toMatchObject({
      defaultRoleId: role.id, rule: { id: DEFAULT_CATCH_ALL_RULE_ID, targetRoleId: role.id },
    });
  } finally {
    await t.stop();
  }
});

test("MCP configuration tools reuse local registration and keep credentials referenced", async () => {
  const t = await startDaemon();
  try {
    const config = { id: "billing", transport: "http", url: "https://billing.example/mcp", headers: { Authorization: "secret:billing" } };
    expect(await tool(t, "mcp_server_upsert", config)).toMatchObject({ server: config });
    expect(await tool(t, "mcp_server_upsert", { ...config, name: "Billing" })).toMatchObject({ server: { name: "Billing" } });
    expect((await tool(t, "mcp_server_list")).servers).toHaveLength(1);
    expect(await tool(t, "mcp_server_remove", { id: config.id })).toEqual({ ok: true });
    expect((await tool(t, "mcp_server_list")).servers).toEqual([]);
  } finally {
    await t.stop();
  }
});

test("tool and RPC report identical diagnostics for credentials, routing, connector and run failures", async () => {
  const t = await startDaemon({ seedMainAgent: false });
  try {
    const { core, bus } = t.daemon;
    const { role } = core.upsertRole({ role: BUILDER_ROLE });
    const slack = t.daemon.slack.connector!;
    await tool(t, "connector_upsert", { id: slack.id, config: { botToken: "secret:missing-slack" } });
    core.setConnectorStatus(slack.id, "error", "Slack authentication failed");
    await tool(t, "mcp_server_upsert", {
      id: "billing", transport: "http", url: "https://billing.example/mcp", headers: { Authorization: "secret:missing-mcp" },
    });
    t.daemon.decisionGate.setConfig({ apiKeyEnvOrRef: "env:MISSING_DECISION" });
    const { event } = bus.ingest({ source: "slack", connectorId: slack.id, dedupeKey: "pending", channelOrRepo: "C123", summary: "Check billing" });
    const thread = core.ensureRoleMainThread(role.id);
    const run = core.startRun({ agentId: role.id, threadId: thread.id });
    core.updateRunStatus(run.id, "failed", { error: "Unknown model ID" });

    const result = DaemonSystemMethods["system.diagnostics"].output.parse(await t.rpc("system.diagnostics"));
    expect(await tool(t, "diagnostics")).toEqual(result);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "missing_secret", target: "Connector Slack", message: expect.stringContaining("secret:missing-slack") }),
      expect.objectContaining({ kind: "missing_secret", target: `Agent ${role.name}` }),
      expect.objectContaining({ kind: "missing_secret", target: "MCP server billing" }),
      expect.objectContaining({ kind: "missing_secret", target: "Decision Model" }),
      expect.objectContaining({ kind: "connector_unavailable", target: "Connector Slack", cause: expect.stringContaining("secret:missing-slack") }),
      expect.objectContaining({ kind: "pending_event", target: event.id, cause: expect.stringContaining("No enabled rule") }),
      expect.objectContaining({ kind: "failed_run", target: run.id, message: "Unknown model ID", cause: expect.stringContaining("invalid") }),
      expect.objectContaining({ kind: "missing_default_agent" }),
      expect.objectContaining({ kind: "missing_catch_all" }),
    ]));
    const { rule } = await tool(t, "routing_upsert", {
      name: "Billing", source: "slack", matchPattern: "C123:**", action: "wake_role", targetRoleId: role.id,
    });
    expect((await tool(t, "diagnostics")).issues).toContainEqual(expect.objectContaining({
      kind: "pending_event", target: event.id, cause: `The rule "${rule.name}" matches this event now.`,
    }));
  } finally {
    await t.stop();
  }
});

test("auto-correction repairs a stale default and reconnects eligible Slack only after the age and cooldown windows", async () => {
  let now = Date.now();
  const core = new HelmCore({ clock: () => new Date(now) });
  const bus = new EventBus(core, silentLogger);
  const secrets = new SecretStore(undefined, {});
  const connector = bus.ensureConnector("slack", "Slack", { socketMode: true, appToken: "secret:app", botToken: "secret:bot" });
  let anchor = false;
  let reloads = 0;
  const corrector = new AutoCorrector({
    core, bus, secrets, logger: silentLogger,
    isAnchor: () => anchor,
    slackConnector: () => core.events.getConnector(connector.id),
    reloadSlack: async () => { reloads++; },
  });
  try {
    core.upsertRole({ role: BUILDER_ROLE });
    const orchestrator = core.upsertRole({ role: ORCHESTRATOR_ROLE }).role;
    core.settings.set(DEFAULT_AGENT_SETTING_KEY, DEFAULT_MAIN_AGENT_ID);
    await corrector.runCheck();
    expect(core.getConfiguredDefaultRoleId()).toBeUndefined();
    anchor = true;
    corrector.start();
    const internal = bus.ensureConnector("internal", "Internal");
    bus.ingest({ source: "internal", connectorId: internal.id, dedupeKey: "pod.offline", channelOrRepo: "pod.offline" });
    await until(() => core.getConfiguredDefaultRoleId() === orchestrator.id);

    secrets.set("app", "valid-app");
    now += 120_001;
    await corrector.runCheck();
    expect(reloads).toBe(0);
    secrets.set("bot", "valid-bot");
    core.setConnectorStatus(connector.id, "error");
    now += 119_999;
    await corrector.runCheck();
    expect(reloads).toBe(0);
    now += 1;
    await corrector.runCheck();
    expect(reloads).toBe(1);
    now += 599_999;
    await corrector.runCheck();
    expect(reloads).toBe(1);
    now += 1;
    await corrector.runCheck();
    expect(reloads).toBe(2);
  } finally {
    corrector.stop();
    core.close();
  }
});

test("a live agent configures Slack and routes a channel using only references from the secret card", async () => {
  let openedWith: string | null = null;
  let socket: SlackSocket | undefined;
  class SlackSocket {
    onmessage?: (event: { data: string }) => void;

    constructor() {
      socket = this;
      queueMicrotask(() => this.receive({ type: "hello" }));
    }

    receive(message: unknown): void {
      this.onmessage?.({ data: JSON.stringify(message) });
    }

    close(): void {}
  }

  const t = await startDaemon({
    background: true,
    slackWebSocket: SlackSocket as unknown as typeof WebSocket,
    fetch: (async (_url: string, init: RequestInit) => {
      openedWith = new Headers(init.headers).get("authorization");
      return Response.json({ ok: true, url: "wss://slack.example/socket" });
    }) as typeof fetch,
  });
  const stream = await openStream(t.url);
  stream.send({ kind: "subscribe", topics: [], sinceSeq: 0 });
  const raw = "xapp-private-integration-value";
  try {
    const slack = t.daemon.slack.connector!;
    t.llm.setScript([
      { toolCalls: [{ name: "helm_request_secret", input: {
        title: "Set up Slack", reason: "Connect channel C123",
        fields: [{ name: "app", label: "Slack app token", secretName: "slack-app" }],
      } }] },
      { toolCalls: [{ name: "helm_connector_upsert", input: { id: slack.id, config: { socketMode: true, appToken: "secret:slack-app" } } }] },
      { toolCalls: [{ name: "helm_routing_upsert", input: {
        name: "Ops", source: "slack", matchPattern: "C123:**", targetRoleId: DEFAULT_MAIN_AGENT_ID, action: "create_task",
      } }] },
      { text: "Slack setup saved." },
    ]);
    const { runId } = await t.rpc("run.dispatch", { agent: "main", content: "Hook up Slack #ops" });
    const { request } = await stream.waitEvent("secret_request.created");
    await t.rpc("secrets.requests.submit", { id: request.id, values: { app: raw } });
    await stream.waitEvent("run.finished", (event) => event.run.id === runId && event.run.status === "completed");
    expect(openedWith as string | null).toBe(`Bearer ${raw}`);
    expect(t.daemon.core.events.getConnector(slack.id)).toMatchObject({
      status: "connected", config: { appToken: "secret:slack-app" },
    });
    expect(socket).toBeDefined();
    socket?.receive({
      type: "events_api", payload: {
        type: "event_callback", event: { type: "message", channel: "C123", user: "U123", ts: "123", text: "Create a billing task" },
      },
    });
    expect(t.daemon.core.listEvents({ source: "slack" }).items).toEqual([
      expect.objectContaining({ status: "routed", routedRoleId: DEFAULT_MAIN_AGENT_ID }),
    ]);
    expect(t.daemon.core.listTasks({}).items.some((task) => task.title === "Create a billing task")).toBe(true);
    expect(JSON.stringify(t.llm.requests)).not.toContain(raw);
  } finally {
    stream.close();
    await t.stop();
  }
});
