import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import { LATE_MS } from "@helm/protocol";
import { SlackConnector } from "../events/connectors/slack";
import { SyncManager } from "../mesh/sync-manager";
import { SecretStore } from "../secrets";
import { SecretRequestManager } from "../secrets/secret-requests";
import { EventHub } from "../stream/event-hub";
import { Triggers } from "../triggers";
import { TriggerEvents } from "../triggers/events";
import { silentLogger } from "../util/log";
import { cleanupDirs, MESH_TOKEN, OWNER_TOKEN, startDaemon, until } from "./helpers";

/** With a full disk every write to the database fails. helmd, and the agents that run in it, go on. */

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  cleanupDirs();
});

/** The error of a real database that may not grow. */
function diskFull(): Error {
  const db = new Database(":memory:");
  db.run("create table t (x)");
  db.run("pragma max_page_count = 3");
  try {
    for (;;) db.run("insert into t values (randomblob(4000))");
  } catch (e) {
    return e as Error;
  }
}

test("the mesh tick goes on while the disk is full, and says so once", async () => {
  const t = await startDaemon();
  cleanups.push(() => t.stop());
  const said: string[] = [];
  const log = (message: string) => said.push(message);
  const mesh = new SyncManager({
    core: t.daemon.core, selfUrl: () => "http://127.0.0.1:1", podName: "x", version: "test", meshToken: () => MESH_TOKEN, peers: [], tailscale: false, port: 0, intervalMs: 2,
    browserCapabilities: () => [], logger: { debug() {}, info: log, warn: log, error: log },
  });
  mesh.start();
  cleanups.push(() => mesh.stop());
  const { core } = t.daemon;
  const registerPod = core.registerPod;
  let failed = 0;
  core.registerPod = () => { failed++; throw diskFull(); };
  await until(() => failed > 5);
  core.registerPod = registerPod;
  await until(() => said.length > 1);
  expect(said).toEqual(["mesh tick failed", "mesh tick works again"]);
});

/** The database may not grow any more, and not even a word about `runId` fits. Returns what makes room again. */
function fillDisk(core: HelmCore, runId: string): () => void {
  core.db.exec("create table filler (x)");
  core.db.exec("pragma max_page_count = 1"); // It takes what there is now.
  for (const write of [() => core.db.run("insert into filler values (randomblob(4000))"), () => core.updateRunStatus(runId, "running")]) {
    expect(() => { for (;;) write(); }).toThrow("database or disk is full");
  }
  return () => {
    core.db.exec("pragma max_page_count = 1000000");
    core.db.exec("drop table filler");
  };
}

test("a run that ends while the disk is full is over once there is room, and the pod is idle", async () => {
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  let asked = 0;
  const t = await startDaemon({ script: async () => { asked++; await answered; return { text: "Here it is." }; } });
  cleanups.push(() => t.stop());
  const { core, runtime } = t.daemon;
  const { runId } = await t.rpc("run.dispatch", { agent: "helm", content: "Work on it" });
  const internal = runtime.complete({ purpose: "test", system: "x", user: "y" }).then(() => "answered", () => "failed");
  await until(() => asked === 2);
  const open = () => core.listActiveRuns().length;
  expect(open()).toBe(2);
  const makeRoom = fillDisk(core, runId);
  answer();
  expect(await internal).toBe("failed");
  await until(() => !runtime.activeRunIds.length);
  expect(open()).toBe(2); // Nothing can say so yet.
  makeRoom();
  await until(() => !open());
  expect(core.runs.get(runId)).toMatchObject({ status: "failed", error: "database or disk is full" });
  const health = await (await fetch(`${t.url}/health`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } })).json();
  expect(health).toMatchObject({ activeRuns: 0, activeJobs: 0 });
});

test("an agent that waits for a secret gets its answer while the disk is full", async () => {
  const core = new HelmCore();
  const manager = new SecretRequestManager(core, new SecretStore(undefined, {}), new EventHub(), silentLogger);
  cleanups.push(() => manager.stop());
  let status = "running";
  core.runs.get = (() => ({ id: "run_1", status })) as never;
  core.updateRunStatus = ((_: string, next: string) => { status = next; }) as never;
  const waiting = manager.createAndWait({ runId: "run_01J00000000000000000000000" as never, threadId: "thr_01J00000000000000000000000" as never, roleId: "agt_01J00000000000000000000000" as never, title: "x", reason: "y", fields: [{ name: "id", label: "Id", secret: false, required: true }] });
  const [request] = manager.list();
  expect(status).toBe("waiting_input");
  const { updateRunStatus } = core;
  core.updateRunStatus = () => { throw diskFull(); };
  manager.submit(request!.id, { id: "W1" });
  expect(await waiting).toMatchObject({ status: "submitted" });
  core.updateRunStatus = updateRunStatus;
  await until(() => status === "running");
});

test("an edit of an App whose end can't be stored is over once there is room", async () => {
  const t = await startDaemon({ script: [{ text: "no edit" }] });
  cleanups.push(() => t.stop());
  const { studio } = t.daemon;
  const { draft: { id: appId, revision } } = studio.create({ name: "Home" });
  const { store } = studio;
  const putTurn = store.putTurn.bind(store);
  let failed = 0;
  store.putTurn = (turn) => {
    if (turn.status === "failed" && !failed++) throw diskFull();
    putTurn(turn);
  };
  await t.rpc("studio.ask", { prompt: "Change it", appId, anchor: { kind: "app" }, baseRevision: revision });
  await until(() => failed);
  expect(studio.working).toBe(1);
  await until(() => !studio.working);
  expect(studio.jobs.chat({ appId }).items).toMatchObject([{ status: "failed" }]);
});

test("Slack connects again, and the schedule goes on, after a write that found the disk full", async () => {
  let time = Date.UTC(2026, 0, 1, 0, 0, 0);
  const core = new HelmCore({ clock: () => new Date(time), seedDefaults: true });
  const desk = { hubSetUp: () => false, decides: async () => "home" as const, leads: () => true, sync: async () => true };
  const events = new TriggerEvents({ core, desk, logger: silentLogger });
  const warned: string[] = [];
  const logger = { ...silentLogger, warn: (message: string) => void warned.push(message) };
  const sockets: { onclose?: () => void; onmessage?: (event: { data: string }) => void; close(): void }[] = [];
  class Socket {
    constructor() { sockets.push(this); }
    close() {}
  }
  const slack = new SlackConnector({
    core, events, logger, secrets: new SecretStore(undefined, {}), leads: () => true, appToken: "xapp-test", WebSocketImpl: Socket as never,
    fetch: (async () => Response.json({ ok: true, url: "wss://slack.test" })) as never,
  });
  await slack.startSocketMode();
  sockets[0]!.onmessage!({ data: JSON.stringify({ type: "hello" }) });
  const triggers = new Triggers({ core, desk, logger, lateMs: LATE_MS });
  const saved = triggers.save({ name: "often", when: { kind: "repeat", cron: "*/5 * * * *", timezone: "UTC" }, say: "Check" });
  cleanups.push(() => slack.stop(), () => triggers.stop());

  const { setConnectorStatus, startOnce } = core;
  core.setConnectorStatus = () => { throw diskFull(); };
  core.startOnce = () => { throw diskFull(); };
  sockets[0]!.onclose!();
  time += 5 * 60_000;
  await triggers.tick();
  time += 5 * 60_000;
  await triggers.tick();
  await until(() => sockets.length === 2);
  expect(warned.length).toBeGreaterThanOrEqual(2);
  Object.assign(core, { setConnectorStatus, startOnce });
  sockets[1]!.onmessage!({ data: JSON.stringify({ type: "hello" }) });
  expect(slack.connector?.status).toBe("connected");
  await triggers.tick();
  expect(core.runs.list({ triggerId: saved.id }).items.length).toBeGreaterThan(0);
});

/** Runs `code` in a process with helmd's handlers, after which it says that it is still there. */
async function outlives(code: string) {
  const proc = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    import { installDaemonErrorReporting } from ${JSON.stringify(join(import.meta.dir, "../observability.ts"))};
    installDaemonErrorReporting({ env: {} });
    const db = new Database(":memory:");
    db.run("create table t (x)");
    db.run("pragma max_page_count = 3");
    const write = () => { for (;;) db.run("insert into t values (randomblob(4000))"); };
    ${code}
    setTimeout(() => { console.log("still there"); process.exit(0); }, 50);
  `], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout: stdout.trim(), stderr, exitCode };
}

test("a full disk doesn't end helmd, wherever the write was, and is said once; any other error does", async () => {
  const full = await outlives(`
    setInterval(write, 5);
    void (async () => write())();
    const { EventEmitter } = await import("node:events");
    const lines = new EventEmitter().on("line", write);
    queueMicrotask(() => lines.emit("line"));
  `);
  expect(full).toMatchObject({ stdout: "still there", exitCode: 0 });
  expect(full.stderr.match(/the disk is full/g)).toHaveLength(1);
  const other = await outlives(`setTimeout(() => { throw new Error("a fault of ours"); }, 1);`);
  expect(other).toMatchObject({ stdout: "", exitCode: 1 });
  expect(other.stderr).toContain("a fault of ours");
});
