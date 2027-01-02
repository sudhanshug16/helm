import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { HelmCore } from "@helm/core";
import { DaemonSystemMethods, DEFAULT_MAIN_AGENT_ID, newId, type PodId } from "@helm/protocol";
import { SecretStore } from "../secrets";
import { SecretRequestManager } from "../secrets/secret-requests";
import { EventHub } from "../stream/event-hub";
import { silentLogger } from "../util/log";
import { cleanupDirs, openStream, OWNER_TOKEN, startDaemon } from "./helpers";

afterAll(cleanupDirs);

const card = {
  title: "Connect a workspace",
  reason: "Authenticate to the workspace",
  url: "https://example.com/setup",
  fields: [
    { name: "workspace", label: "Workspace ID", secret: false },
    { name: "key", label: "API key", secretName: "workspace-key" },
    { name: "optional", label: "Optional token", required: false },
  ],
};

test("a private card pauses a live run and returns only refs and declared companion fields", async () => {
  const t = await startDaemon({
    script: [
      { toolCalls: [{ name: "helm_request_secret", input: card }] },
      { text: "Setup received." },
    ],
  });
  const stream = await openStream(t.url);
  stream.send({ kind: "subscribe", topics: [], sinceSeq: 0 });
  const raw = "raw-credential-should-stay-private";
  try {
    const { runId } = await t.rpc("run.dispatch", { agent: "helm", content: "Connect the workspace" });
    const { request } = await stream.waitEvent("secret_request.created");
    expect(request).toMatchObject({ runId, roleId: DEFAULT_MAIN_AGENT_ID, status: "pending" });
    expect(t.daemon.core.runs.get(runId)).toMatchObject({ status: "waiting_input", summary: "Waiting for secret input: Connect a workspace" });
    const listed = await t.rpc("secrets.requests.list", { status: ["pending"], threadId: request.threadId });
    expect(DaemonSystemMethods["secrets.requests.list"].output.parse(listed).items).toEqual([request]);

    const invalid = await t.rpcRaw("secrets.requests.submit", { id: request.id, values: { key: raw, workspace: " " } });
    expect(invalid.body.error.code).toBe("bad_request");
    expect(JSON.stringify(invalid)).not.toContain(raw);
    expect(t.daemon.secrets.names()).toEqual([]);

    const submitted = await t.rpc("secrets.requests.submit", { id: request.id, values: { workspace: "W123", key: raw } });
    expect(DaemonSystemMethods["secrets.requests.submit"].output.parse(submitted).request.status).toBe("submitted");
    const resolved = await stream.waitEvent("secret_request.resolved");
    expect(resolved.request).toEqual(submitted.request);
    const statuses = stream.frames.flatMap((frame) =>
      frame.kind === "event" && frame.event.type === "run.updated" && frame.event.run.id === runId
        ? [frame.event.run.status] : []);
    expect(statuses[statuses.indexOf("waiting_input") + 1]).toBe("running");
    await stream.waitEvent("run.finished", (event) => event.run.id === runId && event.run.status === "completed");
    expect(t.daemon.secrets.resolveRef("secret:workspace-key")).toBe(raw);
    const modelRequests = JSON.stringify(t.llm.requests);
    expect(modelRequests).toContain("secret:workspace-key");
    expect(modelRequests).toContain("W123");
    const { db } = t.daemon.core;
    expect(JSON.stringify([
      listed, submitted, stream.frames, t.llm.requests,
      db.all("SELECT * FROM op_log"), db.all("SELECT * FROM thread_messages"),
    ])).not.toContain(raw);
  } finally {
    stream.close();
    await t.stop();
  }
});

test("file delivery protects credentials on disk and removes files on stop", async () => {
  const core = new HelmCore();
  const secrets = new SecretStore(undefined, {});
  const hub = new EventHub();
  const manager = new SecretRequestManager(core, secrets, hub, silentLogger);
  try {
    const waiting = manager.createAndWait({ ...card, roleId: DEFAULT_MAIN_AGENT_ID, delivery: "file" });
    const [request] = manager.list();
    manager.submit(request!.id, { key: "file-only-value", workspace: "W123" });
    const result = await waiting;
    expect(result.status).toBe("submitted");
    if (result.status !== "submitted" || result.results.key?.kind !== "file") throw new Error("Expected a file");
    const { path } = result.results.key;
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, "utf8")).toBe("file-only-value");
    expect(JSON.stringify([result, manager.list(), hub.replay(0)])).not.toContain("file-only-value");
    expect(secrets.names()).toEqual([]);
    manager.stop();
    expect(existsSync(dirname(path))).toBe(false);
  } finally {
    manager.stop();
    core.close();
  }
});

test("owner cancellation resolves the tool call and cannot be overwritten", async () => {
  const t = await startDaemon();
  const stream = await openStream(t.url);
  stream.send({ kind: "subscribe", topics: [], sinceSeq: 0 });
  try {
    const waiting = t.rpc("tools.call", { name: "helm_request_secret", arguments: card });
    const { request } = await stream.waitEvent("secret_request.created");
    const cancelled = await t.rpc("secrets.requests.cancel", { id: request.id, reason: "Use a different workspace" });
    expect(DaemonSystemMethods["secrets.requests.cancel"].output.parse(cancelled).request.status).toBe("cancelled");
    expect(await waiting).toMatchObject({ status: "ok", output: { status: "cancelled", reason: "Use a different workspace" } });
    expect(await stream.waitEvent("secret_request.resolved")).toMatchObject({ request: { status: "cancelled" } });
    const late = await t.rpcRaw("secrets.requests.submit", { id: request.id, values: { key: "unused", workspace: "W123" } });
    expect(late.body.error.code).toBe("conflict");
    expect(t.daemon.secrets.names()).toEqual([]);
  } finally {
    stream.close();
    await t.stop();
  }
});

test("abort and expiry resolve pending requests with distinct stream metadata", async () => {
  const core = new HelmCore();
  const manager = new SecretRequestManager(core, new SecretStore(undefined, {}), new EventHub(), silentLogger);
  try {
    const controller = new AbortController();
    const aborted = manager.createAndWait({ ...card, roleId: DEFAULT_MAIN_AGENT_ID }, controller.signal);
    controller.abort();
    expect(await aborted).toMatchObject({ status: "cancelled", reason: "The run was cancelled." });
    const expired = manager.createAndWait({
      ...card, roleId: DEFAULT_MAIN_AGENT_ID, expiresAt: new Date(Date.now() + 20).toISOString(),
    });
    expect(await expired).toMatchObject({ status: "cancelled", reason: "The secret request expired." });
    expect(manager.list().map((request) => request.status)).toEqual(["expired", "cancelled"]);
  } finally {
    manager.stop();
    core.close();
  }
});

test("cancelling a run clears the card and preserves its terminal status", async () => {
  const t = await startDaemon({ script: [{ toolCalls: [{ name: "helm_request_secret", input: card }] }] });
  const stream = await openStream(t.url);
  stream.send({ kind: "subscribe", topics: [], sinceSeq: 0 });
  try {
    const { runId } = await t.rpc("run.dispatch", { agent: "helm", content: "Connect a workspace" });
    const { request } = await stream.waitEvent("secret_request.created");
    t.daemon.core.cancelRun(runId);
    const resolved = await stream.waitEvent("secret_request.resolved");
    expect(resolved.request).toMatchObject({ id: request.id, status: "cancelled" });
    expect(t.daemon.core.runs.get(runId)?.status).toBe("cancelled");
    expect(t.llm.callCount).toBe(1);
  } finally {
    stream.close();
    await t.stop();
  }
});

test("the card goes away when another computer went on with the run, which stays as that one left it", async () => {
  const core = new HelmCore();
  const manager = new SecretRequestManager(core, new SecretStore(undefined, {}), new EventHub(), silentLogger);
  try {
    core.ensureDefaultMainAgent();
    const run = core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: core.ensureRoleMainThread(DEFAULT_MAIN_AGENT_ID).id });
    core.updateRunStatus(run.id, "running");
    const waiting = manager.createAndWait({ ...card, runId: run.id, roleId: DEFAULT_MAIN_AGENT_ID, delivery: "secretRef" });
    const elsewhere = newId("pod") as PodId;
    core.moveRun(run.id, { podId: elsewhere, epoch: 2 });
    expect(await Promise.race([waiting, Bun.sleep(500)])).toMatchObject({ status: "cancelled" });
    expect(manager.list()).toMatchObject([{ status: "cancelled" }]);
    expect(core.runs.get(run.id)).toMatchObject({ podId: elsewhere, status: "queued" });
  } finally {
    manager.stop();
    core.close();
  }
});

test("the role-scoped MCP transport returns only the reference from a submitted card", async () => {
  const t = await startDaemon();
  const stream = await openStream(t.url);
  stream.send({ kind: "subscribe", topics: ["secret_request"], sinceSeq: 0 });
  try {
    const waiting = fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}`, "x-helm-role": "helm" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "helm_request_secret", arguments: card },
      }),
    });
    const { request } = await stream.waitEvent("secret_request.created");
    expect(request.roleId).toBe(DEFAULT_MAIN_AGENT_ID);
    const raw = "secret-from-mcp-card";
    await t.rpc("secrets.requests.submit", { id: request.id, values: { key: raw, workspace: "workspace" } });
    const response = await waiting;
    const output = await response.text();
    expect(response.status).toBe(200);
    expect(output).toContain("secret:workspace-key");
    expect(output).not.toContain(raw);
  } finally {
    stream.close();
    await t.stop();
  }
});

test("a form can be answered on another computer, and only the one that asks can read the answer", async () => {
  const pods = [0, 1].map(() => {
    const core = new HelmCore();
    const secrets = new SecretStore(undefined, {});
    return { core, secrets, manager: new SecretRequestManager(core, secrets, new EventHub(), silentLogger) };
  });
  const [asks, answers] = pods as [typeof pods[0], typeof pods[0]];
  try {
    const waiting = asks.manager.createAndWait({ ...card, roleId: DEFAULT_MAIN_AGENT_ID, delivery: "secretRef" });
    const show = () => answers.manager.setForeign(asks.manager.asks().map((ask) => ({ podId: asks.core.podId, ask })), new Set([asks.core.podId]));
    show();
    const [request] = answers.manager.list();
    const values = Object.fromEntries(request!.fields.map((field) => [field.name, "synthetic-value"]));
    expect(() => answers.manager.submit(request!.id, {})).toThrow("Missing required field");
    answers.manager.submit(request!.id, values);
    expect(() => answers.manager.submit(request!.id, values)).toThrow("already resolved");
    const [sealed] = answers.manager.answers();
    expect(JSON.stringify(sealed)).not.toContain("synthetic-value");

    // For another form, or changed on the way: it asks on.
    const parts = sealed!.sealed.split(".");
    asks.manager.receive({ ...sealed!, sealed: [...parts.slice(0, 3), Buffer.from("changed").toString("base64")].join(".") });
    answers.manager.receive(sealed!);
    expect(asks.manager.list()[0]!.status).toBe("pending");
    asks.manager.receive(sealed!);
    asks.manager.receive(sealed!);
    expect(await waiting).toMatchObject({ status: "submitted" });
    show();
    expect(answers.manager.answers()).toEqual([]);

    // Cancelled from there, too.
    const second = asks.manager.createAndWait({ ...card, roleId: DEFAULT_MAIN_AGENT_ID });
    show();
    answers.manager.cancel(answers.manager.list()[0]!.id);
    asks.manager.receive(answers.manager.answers()[0]!);
    expect(await second).toMatchObject({ status: "cancelled" });
  } finally {
    for (const { manager, core } of pods) { manager.stop(); core.close(); }
  }
});
