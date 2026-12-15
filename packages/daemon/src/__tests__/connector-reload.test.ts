import { expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { PodId } from "@helm/protocol";
import { DEFAULT_ROLE_PACKS } from "@helm/protocol/role-fixtures";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

class SlackSocket {
  static instances: SlackSocket[] = [];
  closed = false;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;

  constructor(readonly url: string) {
    SlackSocket.instances.push(this);
  }

  hello() {
    this.onmessage?.({ data: JSON.stringify({ type: "hello" }) });
  }

  close() {
    this.closed = true;
    this.onclose?.();
  }
}

function slackWebhook(daemon: TestDaemon, secret: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const at = String(Math.floor(daemon.daemon.core.clock().getTime() / 1000));
  return fetch(`${daemon.url}/api/webhooks/slack`, {
    method: "POST",
    headers: { "x-slack-request-timestamp": at, "x-slack-signature": `v0=${hmacSha256Hex(secret, `v0:${at}:${body}`)}` },
    body,
  });
}

function githubWebhook(daemon: TestDaemon, secret: string, body = "{}") {
  return fetch(`${daemon.url}/api/webhooks/github`, {
    method: "POST",
    headers: { "x-github-event": "ping", "x-github-delivery": "ping", "x-hub-signature-256": `sha256=${hmacSha256Hex(secret, body)}` },
    body,
  });
}

test("Slack hot-reloads synced config and local secret refs, with Socket Mode owned by the anchor", async () => {
  const calls: { path: string; auth: string | null }[] = [];
  const fetchSlack = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ path, auth });
    if (auth === "Bearer invalid-app") return Response.json({ ok: false, error: "invalid_auth" });
    return Response.json({ ok: true, url: "wss://mock.slack.test", ts: "123" });
  }) as typeof fetch;
  const daemon = await startDaemon({
    background: true,
    fetch: fetchSlack,
    slackWebSocket: SlackSocket as unknown as typeof WebSocket,
    env: { SLACK_SIGNING_SECRET: "env-slack" },
  });
  const core = daemon.daemon.core;
  const other = new HelmCore();
  try {
    const { connector } = daemon.daemon.slack;
    expect(connector?.kind).toBe("slack");
    const id = connector!.id;
    const challenge = { type: "url_verification", challenge: "known" };
    expect((await slackWebhook(daemon, "env-slack", challenge)).status).toBe(200);
    expect(core.events.getConnector(id)?.status).toBe("connected");

    await daemon.rpc("secrets.set", { name: "app", value: "first-app" });
    await daemon.rpc("secrets.set", { name: "bot", value: "db-bot" });
    await daemon.rpc("secrets.set", { name: "signing", value: "db-slack" });
    await daemon.rpc("connectors.upsert", {
      connector: {
        ...connector,
        config: { appToken: "secret:app", botToken: "secret:bot", signingSecret: "secret:signing", ownerUserId: "OWNER" },
      },
    });
    const first = await until(() => SlackSocket.instances[0]);
    first.hello();
    expect(core.events.getConnector(id)?.status).toBe("connected");
    expect(calls).toContainEqual({ path: "/api/apps.connections.open", auth: "Bearer first-app" });
    expect((await slackWebhook(daemon, "env-slack", challenge)).status).toBe(401);
    expect((await slackWebhook(daemon, "db-slack", {
      type: "event_callback", event: { type: "message", user: "OWNER", text: "Owner message", channel: "C1", ts: "1" },
    })).status).toBe(200);
    expect(core.listEvents({ source: "slack" }).items[0]).toMatchObject({ isOwner: true, connectorId: id });
    await daemon.daemon.slack.postMessage({ channel: "C1", text: "reply" });
    expect(calls).toContainEqual({ path: "/api/chat.postMessage", auth: "Bearer db-bot" });

    const lowerPod = PodId.parse("pod_00000000000000000000000001");
    core.registerPod({ ...daemon.daemon.mesh.selfInfo(), id: lowerPod, name: "anchor", baseUrl: "http://127.0.0.1:1" });
    expect(daemon.daemon.mesh.electAnchor()).toBe(lowerPod);
    expect(first.closed).toBe(true);
    expect(core.events.getConnector(id)?.status).toBe("disconnected");
    await daemon.rpc("secrets.set", { name: "app", value: "second-app" });
    expect(SlackSocket.instances).toHaveLength(1);

    core.unregisterPod(lowerPod);
    expect(daemon.daemon.mesh.electAnchor()).toBe(core.podId);
    const second = await until(() => SlackSocket.instances[1]);
    second.hello();
    expect(calls).toContainEqual({ path: "/api/apps.connections.open", auth: "Bearer second-app" });
    expect(other.pullFrom(core).rejected).toEqual([]);
    expect(other.events.getConnector(id)?.status).toBe("disconnected");

    other.upsertConnector({ connector: { ...other.events.getConnector(id)!, enabled: false } });
    expect(core.pullFrom(other).rejected).toEqual([]);
    expect(second.closed).toBe(true);
    expect(core.events.getConnector(id)?.status).toBe("disabled");
    expect((await slackWebhook(daemon, "db-slack", challenge)).status).toBe(503);

    await daemon.rpc("secrets.set", { name: "app", value: "invalid-app" });
    await daemon.rpc("connectors.upsert", { connector: { ...core.events.getConnector(id)!, enabled: true } });
    await until(() => core.events.getConnector(id)?.status === "error");
    expect(await daemon.rpc("connectors.delete", { id })).toEqual({ ok: true });
    expect(daemon.daemon.slack.configured.socketMode).toBe(false);
    expect((await slackWebhook(daemon, "db-slack", challenge)).status).toBe(503);
    expect(core.events.getConnector(id)).toBeUndefined();
  } finally {
    await daemon.stop();
    other.close();
    cleanupDirs();
    SlackSocket.instances = [];
  }
});

test("GitHub uses enabled state and rotated DB credentials, and deletion survives daemon recreation", async () => {
  const core = new HelmCore();
  const env = { GITHUB_WEBHOOK_SECRET: "env-github" };
  const first = await startDaemon({ core, env });
  let second: TestDaemon | undefined;
  let stopped = false;
  try {
    const connector = first.daemon.github.connector!;
    expect((await githubWebhook(first, "env-github")).status).toBe(200);
    expect(core.events.getConnector(connector.id)?.status).toBe("connected");
    await first.rpc("secrets.set", { name: "git-hook", value: "stored-github" });
    await first.rpc("connectors.upsert", { connector: { ...connector, config: { webhookSecret: "secret:git-hook" } } });
    expect(core.events.getConnector(connector.id)?.status).toBe("disconnected");
    expect((await githubWebhook(first, "env-github")).status).toBe(401);
    expect((await githubWebhook(first, "stored-github", "{")).status).toBe(400);
    expect(core.events.getConnector(connector.id)?.status).toBe("error");
    expect((await githubWebhook(first, "stored-github")).status).toBe(200);
    expect(core.events.getConnector(connector.id)?.status).toBe("connected");
    await first.rpc("connectors.upsert", { connector: { ...core.events.getConnector(connector.id)!, enabled: false } });
    expect((await githubWebhook(first, "stored-github")).status).toBe(503);
    expect(core.events.getConnector(connector.id)?.status).toBe("disabled");
    await first.rpc("connectors.delete", { id: connector.id });
    await first.stop();
    stopped = true;
    second = await startDaemon({ core, env });
    expect(second.daemon.github.connector).toBeUndefined();
    expect((await githubWebhook(second, "env-github")).status).toBe(503);
  } finally {
    if (!stopped) await first.stop();
    await second?.stop();
    core.close();
    cleanupDirs();
  }
});

test("routing.rules.delete, scoped threads.message, and unfiltered tasks.list counts are available over RPC", async () => {
  const daemon = await startDaemon({ seedMainAgent: false });
  try {
    const core = daemon.daemon.core;
    const { role } = core.upsertRole({ role: DEFAULT_ROLE_PACKS[0] });
    const { rule } = await daemon.rpc("routing.rules.upsert", {
      rule: { name: "Intake", source: "github", matchPattern: "**", targetRoleId: role.id, action: "create_task" },
    });
    expect(await daemon.rpc("routing.rules.delete", { id: rule.id })).toEqual({ ok: true });
    expect(await daemon.rpc("routing.rules.list", {})).toEqual({ rules: [] });

    const task = core.createTask({ title: "Active" });
    const archived = core.createTask({ title: "Archived" });
    core.moveTaskStatus(archived.id, "archived");
    const main = core.ensureRoleMainThread(role.id);
    const mainMessage = core.replyToThread(main.id, { authorType: "owner", authorId: "owner", content: "Main" });
    const taskMessage = core.postTaskMessage(task.id, { authorType: "owner", authorId: "owner", content: "Task" });
    expect(await daemon.rpc("threads.message", { messageId: mainMessage.id, threadId: main.id })).toEqual({ message: mainMessage });
    expect(await daemon.rpc("threads.message", { messageId: taskMessage.id, taskId: task.id })).toEqual({
      message: core.threads.getMessage(taskMessage.id),
    });
    expect((await daemon.rpcRaw("threads.message", { messageId: taskMessage.id, threadId: main.id })).body).toMatchObject({
      ok: false, error: { code: "not_found" },
    });
    expect((await daemon.rpcRaw("threads.message", { messageId: taskMessage.id, taskId: archived.id })).body).toMatchObject({
      ok: false, error: { code: "not_found" },
    });
    expect(await daemon.rpc("tasks.list", { status: ["archived"], limit: 1 })).toEqual({
      items: [core.getTask(archived.id).task],
      counts: { backlog: 1, working: 0, needs_decision: 0, parked: 0, ready: 0, shipped: 0, archived: 1, blocked: 0, in_review: 0 },
    });
  } finally {
    await daemon.stop();
    cleanupDirs();
  }
});

test("built-in connectors use deterministic IDs so two pods converge without duplicates", async () => {
  const first = await startDaemon();
  const second = await startDaemon();
  try {
    first.daemon.core.pullFrom(second.daemon.core);
    second.daemon.core.pullFrom(first.daemon.core);
    const kindsA = first.daemon.core.listConnectors().connectors.map((c) => `${c.kind}:${c.name}`).sort();
    const kindsB = second.daemon.core.listConnectors().connectors.map((c) => `${c.kind}:${c.name}`).sort();
    expect(kindsA).toEqual(["android:Android", "cron:Cron", "github:GitHub", "slack:Slack"]);
    expect(kindsB).toEqual(kindsA);
  } finally {
    await first.stop();
    await second.stop();
    cleanupDirs();
  }
});
