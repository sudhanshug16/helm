import { expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { PodId, SLACK_TRIGGER_ID, helmAgentTemplate } from "@helm/protocol";
import { cleanupDirs, startDaemon, until } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

class SlackSocket {
  static instances: SlackSocket[] = [];
  closed = false;
  sent: string[] = [];
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;

  constructor(readonly url: string) {
    SlackSocket.instances.push(this);
  }

  hello() {
    this.onmessage?.({ data: JSON.stringify({ type: "hello" }) });
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.onclose?.();
  }
}

test("Slack hot-reloads synced config and local secret refs, with Socket Mode owned by the pod that leads", async () => {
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
  });
  const core = daemon.daemon.core;
  const other = new HelmCore();
  try {
    const { connector } = daemon.daemon.slack;
    expect(connector?.kind).toBe("slack");
    const id = connector!.id;

    await daemon.rpc("secrets.set", { name: "app", value: "first-app" });
    await daemon.rpc("secrets.set", { name: "bot", value: "db-bot" });
    await daemon.rpc("connectors.upsert", {
      connector: {
        ...connector,
        config: { appToken: "secret:app", botToken: "secret:bot", ownerUserId: "OWNER" },
      },
    });
    const first = await until(() => SlackSocket.instances[0]);
    first.hello();
    expect(core.events.getConnector(id)?.status).toBe("connected");
    expect(calls).toContainEqual({ path: "/api/apps.connections.open", auth: "Bearer first-app" });
    first.onmessage?.({ data: JSON.stringify({
      envelope_id: "e1", type: "events_api", payload: { type: "event_callback", event: { type: "message", user: "OWNER", text: "Owner message", channel: "C1", ts: "1" } },
    }) });
    expect(first.sent).toEqual([JSON.stringify({ envelope_id: "e1" })]);
    expect(core.runs.list({ triggerId: SLACK_TRIGGER_ID }).items).toHaveLength(1);
    expect(core.threads.transcript(core.ensureRoleMainThread().id)[0]).toMatchObject({ authorType: "owner", authorId: "OWNER" });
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

    await daemon.rpc("secrets.set", { name: "app", value: "invalid-app" });
    await daemon.rpc("connectors.upsert", { connector: { ...core.events.getConnector(id)!, enabled: true } });
    await until(() => core.events.getConnector(id)?.status === "error");
    expect(await daemon.rpc("connectors.delete", { id })).toEqual({ ok: true });
    expect(daemon.daemon.slack.configured.socketMode).toBe(false);
    expect(core.events.getConnector(id)).toBeUndefined();
  } finally {
    await daemon.stop();
    other.close();
    cleanupDirs();
    SlackSocket.instances = [];
  }
});

test("a deleted connector stays deleted when helmd starts again", async () => {
  const core = new HelmCore();
  try {
    const first = await startDaemon({ core });
    const { connector } = first.daemon.github;
    await first.rpc("connectors.delete", { id: connector!.id });
    await first.stop();
    const second = await startDaemon({ core });
    expect(second.daemon.github.connector).toBeUndefined();
    await second.stop();
  } finally {
    core.close();
    cleanupDirs();
  }
});

test("routing.rules.delete, scoped threads.message, and unfiltered tasks.list counts are available over RPC", async () => {
  const daemon = await startDaemon({ seedMainAgent: false });
  try {
    const core = daemon.daemon.core;
    const { role } = core.upsertRole({ role: HELM_ROLE });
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
    expect(kindsA).toEqual(["android:Android", "github:GitHub", "slack:Slack"]);
    expect(kindsB).toEqual(kindsA);
  } finally {
    await first.stop();
    await second.stop();
    cleanupDirs();
  }
});
