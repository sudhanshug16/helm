import { afterEach, describe, expect, test } from "bun:test";
import { REPLICATION_EVENT_LIMIT, SYNCED_TABLE_REFRESH, SYNCED_TABLES } from "@helm/core";
import { DICTATION_HISTORY_SETTING_KEY, DICTATION_SETTING_KEY, MESH_TABS_SETTING_PREFIX, newId, type HelmStreamEvent, type PeerSyncProgress } from "@helm/protocol";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterEach(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

async function pod(name: string) {
  const d = await startDaemon({ config: { podName: name }, addPeerWaitMs: 30_000 });
  started.push(d);
  return d;
}

const tick = (d: TestDaemon) => d.daemon.mesh.tick();
const cursor = (d: TestDaemon) => d.daemon.core.getSyncCursor();
const converged = (a: TestDaemon, b: TestDaemon) => Bun.deepEquals(cursor(a), cursor(b));

/** Stream events on `d`, and how many full reloads Helm Desktop would answer them with (see `accept` in useHelmStore). */
function watch(d: TestDaemon) {
  const seen = { events: [] as HelmStreamEvent[], reloads: 0 };
  const last = new Map<string, PeerSyncProgress["phase"]>();
  d.daemon.hub.subscribe(({ event }) => {
    seen.events.push(event);
    if (event.type !== "mesh.sync.progress") return;
    const { peerUrl, phase, appliedOps } = event.progress;
    const before = last.get(peerUrl);
    last.set(peerUrl, phase);
    if (phase === "idle" && appliedOps > 0 && before && before !== "idle" && before !== "error") seen.reloads++;
  });
  return seen;
}

/** `target` holds everything `source` has, and both already finished a sync with each other. */
async function pair(seed: (source: TestDaemon) => void = () => {}) {
  const source = await pod("source");
  const target = await pod("target");
  seed(source);
  await target.rpc("mesh.add_peer", { url: source.url });
  await until(async () => {
    await tick(target);
    await tick(source);
    return converged(source, target);
  });
  return { source, target };
}

/** The two ways a batch reaches `target`: it pulls, or `source` pushes. */
const PATHS = { pull: "target", push: "source" } as const;

function fixture(source: TestDaemon) {
  const { core } = source.daemon;
  const role = core.listRoles()[0]!;
  const thread = core.createThread({ roleId: role.id, title: "Synthetic chat", kind: "side_chat" });
  const untitled = core.createThread({ roleId: role.id, title: "Point & Ask · Example", kind: "side_chat" });
  const internal = core.createThread({ roleId: role.id, title: "internal", kind: "system_internal" });
  const task = core.createTask({ title: "Synthetic task", status: "working" });
  core.tasks.postMessage(task.id, { content: "first", authorType: "agent", authorId: role.id });
  // No such pod, so neither daemon executes these runs.
  const start = (threadId: string) => core.startRun({ agentId: role.id, threadId, targetPodId: newId("pod") });
  return {
    core, role, thread, untitled, internal, task, start,
    run: start(thread.id), hiddenRun: start(internal.id),
    project: core.createProject({ name: "Synthetic project" }),
    commit: core.oplog.commit.bind(core.oplog),
  };
}
type Fixture = ReturnType<typeof fixture>;
const reply = (f: Fixture, threadId: string, authorType: "agent" | "owner") =>
  f.core.replyToThread(threadId, { content: "hello", authorType, authorId: "synthetic" });

/** Batches whose events cover the change, with an event that must reach clients. */
const QUIET: Record<string, { write: (f: Fixture) => void; event?: HelmStreamEvent["type"] }> = {
  "shared tabs": { write: (f) => f.core.settings.set(`${MESH_TABS_SETTING_PREFIX}${f.core.podId}`, { tabs: [] }) },
  "dictation history": { write: (f) => f.core.settings.set(DICTATION_HISTORY_SETTING_KEY, [{ text: "synthetic" }]) },
  "one saved dictation": { write: (f) => f.core.settings.set(`${DICTATION_HISTORY_SETTING_KEY}.${f.core.podId}.0`, { text: "synthetic" }) },
  "task patch": { write: (f) => f.commit("tasks", f.task.id, "patch", { title: "Renamed" }), event: "task.updated" },
  "task status": { write: (f) => f.commit("tasks", f.task.id, "patch", { status: "shipped" }), event: "task.updated" },
  "new thread": { write: (f) => void f.core.createThread({ roleId: f.role.id, title: "Another chat", kind: "side_chat" }), event: "thread.created" },
  "thread patch": { write: (f) => f.commit("threads", f.thread.id, "patch", { title: "Renamed chat" }), event: "thread.updated" },
  "chat message": { write: (f) => void reply(f, f.thread.id, "agent"), event: "message.created" },
  "owner message in a titled chat": { write: (f) => void reply(f, f.thread.id, "owner"), event: "message.created" },
  "task message": { write: (f) => void f.core.tasks.postMessage(f.task.id, { content: "more", authorType: "agent", authorId: f.role.id }), event: "message.created" },
  "new run": { write: (f) => void f.start(f.thread.id), event: "run.started" },
  "run patch": { write: (f) => void f.core.updateRunStatus(f.run.id, "running"), event: "run.updated" },
  "run end": { write: (f) => void f.core.updateRunStatus(f.run.id, "completed"), event: "run.finished" },
  decision: {
    write: (f) => void f.core.requestDecision({ roleId: f.role.id, requesterType: "owner", requesterName: "Owner", actionTool: "test", summary: "Test" }),
    event: "decision.requested",
  },
  "new project": { write: (f) => void f.core.createProject({ name: "Second project" }), event: "project.created" },
  "project patch": { write: (f) => void f.core.updateProject({ id: f.project.id, name: "Renamed project" }), event: "project.updated" },
  skill: { write: (f) => f.commit("skills", f.core.skills.list()[0]!.id, "patch", { title: "Renamed skill" }), event: "skill.updated" },
};

const RELOAD: Record<string, (f: Fixture) => void> = {
  "another setting": (f) => f.core.settings.set("synthetic.setting", 1),
  "the dictation config": (f) => f.core.settings.set(DICTATION_SETTING_KEY, { enabled: true }),
  "a key that only starts like dictation history": (f) => f.core.settings.set(`${DICTATION_HISTORY_SETTING_KEY}Other`, []),
  "agent role": (f) => f.commit("agent_roles", f.role.id, "patch", { updated_at: "2026-12-02T00:00:00.000Z" }),
  breadcrumb: (f) => void f.core.tasks.comment(f.task.id, "note"),
  memory: (f) => void f.core.memory.recordEpisode({ content: "note", kind: "note" }),
  "a new task (it brings a breadcrumb)": (f) => void f.core.createTask({ title: "Another task" }),
  "a task that arrives finished": (f) => void f.core.tasks.insertRaw({
    title: "Finished elsewhere", status: "shipped", domain: "engineering", priority: "normal", createdBy: "owner",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  }),
  "an owner message in a chat titled by its first question": (f) => void reply(f, f.untitled.id, "owner"),
  "a run on a hidden internal thread": (f) => void f.core.updateRunStatus(f.hiddenRun.id, "running"),
  "a soft-deleted project": (f) => f.commit("projects", f.project.id, "patch", { deleted_at: "2026-12-02T00:00:00.000Z" }),
  "a delete": (f) => f.commit("threads", f.untitled.id, "delete"),
  "a delete of a quiet setting": (f) => f.commit("settings", `setting:${DICTATION_HISTORY_SETTING_KEY}`, "delete"),
  "a mixed batch with one uncovered op": (f) => {
    reply(f, f.thread.id, "agent");
    f.core.settings.set("synthetic.setting", 2);
    reply(f, f.thread.id, "agent");
  },
};

describe.each(Object.entries(PATHS))("small synced batches (%s)", (_path, mover) => {
  test("covered changes stream as events without a reload; anything else still reloads", async () => {
    let f!: Fixture;
    const pods = await pair((source) => { f = fixture(source); });
    const seen = watch(pods.target);
    const deliver = async (write: () => void) => {
      seen.events.length = seen.reloads = 0;
      write();
      await tick(pods[mover]);
      expect(converged(pods.source, pods.target)).toBe(true);
      return { reloads: seen.reloads, types: seen.events.map((event) => event.type) };
    };
    for (const [name, { write, event }] of Object.entries(QUIET)) {
      const { reloads, types } = await deliver(() => write(f));
      expect({ name, reloads, event: !event || types.includes(event), progress: types.includes("mesh.sync.progress") })
        .toEqual({ name, reloads: 0, event: true, progress: false });
    }
    // Nothing is left looking in flight, and the quiet pulls are still on record.
    const status = pods.target.daemon.mesh.syncStatus();
    expect(status.active).toBe(false);
    if (mover === "target") expect(status.peers[0]).toMatchObject({ phase: "idle", pulledOps: expect.any(Number), percent: 100 });
    for (const [name, write] of Object.entries(RELOAD)) {
      expect({ name, reloads: (await deliver(() => write(f))).reloads }).toEqual({ name, reloads: 1 });
    }
    // `message.created` only covers new messages, not a patch to one that is already here.
    const { id } = reply(f, f.thread.id, "agent");
    expect((await deliver(() => {})).reloads).toBe(0);
    expect((await deliver(() => f.commit("thread_messages", id, "patch", { content: "edited" }))).reloads).toBe(1);
  }, 30_000);

  test("a batch at the event limit is quiet, and one over it reloads", async () => {
    const pods = await pair();
    const seen = watch(pods.target);
    const writes = (n: number) => {
      for (let i = 0; i < n; i++) pods.source.daemon.core.settings.set(DICTATION_HISTORY_SETTING_KEY, [n, i]);
    };
    writes(REPLICATION_EVENT_LIMIT);
    await tick(pods[mover]);
    expect(seen.reloads).toBe(0);
    writes(REPLICATION_EVENT_LIMIT + 1);
    await tick(pods[mover]);
    expect(seen.reloads).toBe(1);
    expect(converged(pods.source, pods.target)).toBe(true);
  }, 30_000);

  test("the first ops from a pod reload, whatever they are", async () => {
    const pods = await pair();
    const newcomer = await pod("newcomer");
    const { core } = newcomer.daemon;
    // The start of a chain the target has never seen, relayed by the source.
    const op = core.exportOpsSince().find((entry) => entry.seq === 1)!;
    pods.source.daemon.core.applyRemoteOps([op]);
    const seen = watch(pods.target);
    await tick(pods[mover]);
    expect(cursor(pods.target)[core.podId]).toBe(1);
    expect(seen.reloads).toBe(1);
  }, 30_000);
});

const writeQuiet = (d: TestDaemon, n: number) => d.daemon.core.settings.set(DICTATION_HISTORY_SETTING_KEY, [n]);

test("an owner-started sync and a peer's first sync always publish, even for covered changes", async () => {
  const { source, target } = await pair();
  const seen = watch(target);
  writeQuiet(source, 1);
  await target.rpc("mesh.sync");
  expect(seen.reloads).toBe(1);

  // A restarted pod has not synced with this peer yet.
  target.daemon.mesh.removePeer(source.url);
  target.daemon.mesh.addPeer(source.url);
  writeQuiet(source, 2);
  await tick(target);
  expect(seen.reloads).toBe(2);
  writeQuiet(source, 3);
  await tick(target);
  expect(seen.reloads).toBe(2);
}, 30_000);

test("a failed round still publishes the ops it applied, and the next quiet round clears the error", async () => {
  const { source, target } = await pair();
  const seen = watch(target);
  const { mesh } = target.daemon;
  const post = mesh.postToPeer.bind(mesh);
  mesh.postToPeer = (url, path, ...rest) => path === "/api/mesh/ops" ? Promise.reject(new Error("synthetic")) : post(url, path, ...rest);
  writeQuiet(source, 1);
  target.daemon.core.settings.set("synthetic.setting", 1);
  await tick(target);
  expect(seen.reloads).toBe(1);
  expect(mesh.syncStatus().peers[0]).toMatchObject({ phase: "error" });

  mesh.postToPeer = post;
  writeQuiet(source, 2);
  await tick(target);
  expect(seen.events.findLast((event) => event.type === "mesh.sync.progress")).toMatchObject({ progress: { peerUrl: source.url, phase: "idle" } });
  expect(seen.reloads).toBe(1);
}, 30_000);

test("pulling a covered batch and pushing in the same round stays quiet", async () => {
  const { source, target } = await pair();
  const seen = watch(target);
  writeQuiet(source, 1);
  target.daemon.core.settings.set("synthetic.setting", 1);
  await tick(target);
  expect(seen.reloads).toBe(0);
  expect(converged(source, target)).toBe(true);
}, 30_000);

test("an uncovered row that was waiting for this batch reloads", async () => {
  const { source, target } = await pair();
  const task = source.daemon.core.tasks.insertRaw({
    title: "Late parent", status: "working", domain: "engineering", priority: "normal", createdBy: "owner",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const relay = await pod("relay");
  relay.daemon.core.applyRemoteOps(source.daemon.core.exportOpsSince());
  const before = cursor(relay);
  relay.daemon.core.tasks.comment(task.id, "arrives before its task");
  const own = relay.daemon.core.exportOpsSince({ ...before, [relay.daemon.core.podId]: 0 });
  target.daemon.core.applyRemoteOps(own);
  const crumbs = () => target.daemon.core.tasks.breadcrumbs(task.id).length;
  expect(crumbs()).toBe(0);
  const seen = watch(target);
  await tick(target);
  expect(crumbs()).toBe(1);
  expect(seen.reloads).toBe(1);
}, 30_000);

test("every synced table has a refresh decision", () => {
  // A new table must be listed as "events" or "reload" on purpose: a wrong guess is a stale screen.
  expect(Object.keys(SYNCED_TABLE_REFRESH).sort()).toEqual(Object.keys(SYNCED_TABLES).sort());
});
