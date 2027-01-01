/**
 * The chat lists the phone builds from events must equal a fresh `threads.list`. Runs the real
 * `PodClient` and `HelmStreamStore` against a real in-process daemon, with random changes.
 */
import { afterEach, expect, test } from "bun:test";
import { resetNative } from "./helpers/native-mocks";
import type { HelmStreamEvent, Thread } from "@helm/protocol";
import { HelmCore } from "../../../../packages/core/src/index";
import { ChatStore } from "../lib/chat-store";
import { HelmStreamStore } from "../lib/stream-store";
import { openSql } from "./helpers/sql";

const { ChatSync } = await import("../lib/chat-sync");
const { PodClient } = await import("../lib/pod-client");

interface TestDaemon {
  url: string;
  stop(): Promise<void>;
  daemon: {
    core: HelmCore;
    hub: { publish(event: HelmStreamEvent): unknown; subscribe(listener: (frame: { seq: number; event: HelmStreamEvent }) => void): () => void };
    mesh: { importOps(ops: unknown[]): unknown };
  };
}
// Loaded by path: this app's older TypeScript cannot check the daemon's sources.
const daemonHelpers: string = "../../../../packages/daemon/src/__tests__/helpers";
const { OWNER_TOKEN, cleanupDirs, startDaemon } = await import(daemonHelpers) as {
  OWNER_TOKEN: string; cleanupDirs(): void; startDaemon(options: object): Promise<TestDaemon>;
};
/** Random steps per seed. Raise it for a longer hunt. */
const STEPS = Number(process.env.THREAD_SYNC_STEPS ?? 12);

const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
  Object.assign(globalThis, real);
  cleanupDirs();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(1);
  }
};

/** Small deterministic generator, so a failing seed can be replayed. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  return { int, pick: <T,>(items: readonly T[]) => items[int(items.length)]! };
}

/** `disk`: the lists come from the phone's own store, kept current by `threads.changes`, as in the app. */
async function phone(seed: number, counts: { active: number; archived: number }, disk = false) {
  resetNative();
  const rng = random(seed);
  // Often the same millisecond twice, so rows tie on `updatedAt` and the id decides.
  let at = Date.parse("2026-12-07T12:00:00.000Z");
  const clock = () => new Date(at += rng.int(3) === 0 ? 1 : 0);
  const daemon: TestDaemon = await startDaemon({ coreOptions: { clock } });
  cleanup.push(() => daemon.stop());
  const { core } = daemon.daemon;
  for (let i = 0; i < counts.active + counts.archived; i++) {
    const thread = core.createThread({ title: `Chat ${i}` } as Parameters<HelmCore["createThread"]>[0]);
    if (i % 7 === 0) core.replyToThread(thread.id, { authorType: "agent", authorId: "agt", content: "Hi" });
    if (i < counts.archived) core.archiveThread(thread.id);
  }

  // The answer is ready before it arrives, so events can overtake it.
  const listed: string[] = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const response = await real.fetch(input, init);
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: { status?: string } };
    if (method === "threads.list" || method === "threads.changes") {
      if (params.status) listed.push(params.status);
      await sleep(rng.int(12));
    }
    return response;
  }) as typeof fetch;
  // The daemon shares this process and reads `WebSocket.OPEN`, so the stub keeps the constants.
  globalThis.WebSocket = Object.assign(function (url: string, _protocols: undefined, options: object) {
    return new (real.WebSocket as unknown as new (url: string, options: object) => WebSocket)(url, options);
  }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }) as unknown as typeof WebSocket;

  const pod = new PodClient();
  const sync = new ChatSync(pod, new ChatStore(openSql()));
  if (disk) {
    sync.start();
    cleanup.push(() => sync.stop());
  }
  const store = new HelmStreamStore(disk ? sync : pod, 4);
  store.start();
  pod.start();
  cleanup.push(() => { store.stop(); pod.stop(); });
  await pod.addPod(daemon.url, OWNER_TOKEN);
  await waitFor(() => pod.getSnapshot().streaming, "the stream");
  cleanup.push(store.watchArchived());

  type Internals = { loads: object; threadsTimer?: unknown; expected: Map<string, unknown>; timer?: unknown };
  const internals = store as unknown as Internals;
  let sentSeq = 0;
  cleanup.push(daemon.daemon.hub.subscribe(({ seq, event }) => {
    if (/^(thread|message|task|mesh)\./.test(event.type)) sentSeq = seq;
  }));
  const seenSeq = () => (pod as unknown as { lastSeq?: number }).lastSeq ?? 0;
  /** Every event is delivered and the store has nothing left to do: what it shows now is its final answer. */
  const settle = () => waitFor(() => pod.getSnapshot().streaming && seenSeq() >= sentSeq
    && !internals.threadsTimer && internals.expected.size === 0 && Object.keys(internals.loads).length === 0, "the store to settle");
  const verify = (context: string) => {
    for (const status of ["active", "archived"] as const) {
      const fresh = core.listThreads({ status, limit: 100 });
      const shown = store.getSnapshot().threads[status]!;
      // Reading a chat that has nothing unread moves only `lastReadAt`; stream events also carry derived `notices` copy.
      const plain = (items: Thread[]) => items.map(({ lastReadAt: _, notices: __, ...thread }) => thread);
      expect({ context, status, items: plain(shown.items) }).toEqual({ context, status, items: plain(fresh.items) });
      if (status === "active") expect(store.getSnapshot().badges.unreadThreads).toBe(fresh.items.filter((t) => t.unreadCount > 0).length);
    }
  };
  await settle();
  return { rng, daemon, core, pod, store, listed, settle, verify, clock };
}

for (const [seed, counts, disk] of [
  [1, { active: 140, archived: 120 }, false],
  [2, { active: 99, archived: 101 }, false],
  [3, { active: 100, archived: 4 }, false],
  [4, { active: 20, archived: 99 }, false],
  [7, { active: 140, archived: 120 }, true],
  [8, { active: 100, archived: 101 }, true],
] as const) {
  test(`chat lists equal a fresh threads.list after random changes (seed ${seed}${disk ? ", from the phone's disk" : ""})`, async () => {
    const { rng, daemon, core, pod, settle, verify, clock } = await phone(seed, counts, disk);
    const peer = new HelmCore({ clock });
    cleanup.push(() => peer.close());
    const pull = () => { while (peer.pullFrom(core).applied > 0); };
    pull();

    const some = (source: HelmCore, status: "active" | "archived") => rng.pick([
      ...source.listThreads({ status, limit: 8 }).items, ...source.listThreads({ status, limit: 500 }).items,
    ].filter((thread) => thread.kind === "side_chat"));
    const task = (source: HelmCore) => source.createTask({ title: `Task ${rng.int(1e6)}` } as Parameters<HelmCore["createTask"]>[0]);
    const agent = { authorType: "agent", authorId: "agt", content: "Done" } as const;
    const send = (source: HelmCore) => source.replyToThread(some(source, "active").id, rng.int(3) ? agent : { ...agent, authorType: "owner" });
    const push = (writes: number) => {
      pull();
      const cursor = core.getSyncCursor();
      for (let i = 0; i < writes; i++) {
        if (i % 9 === 8) peer.archiveThread(some(peer, "active").id);
        else if (i % 9 === 4) peer.unarchiveThread(some(peer, "archived").id);
        else send(peer);
      }
      daemon.daemon.mesh.importOps(peer.exportOpsSince(cursor));
    };
    const changes: Record<string, () => unknown> = {
      create: () => core.createThread({ title: "New" } as Parameters<HelmCore["createThread"]>[0]),
      send: () => send(core),
      sendAgain: () => send(core),
      read: () => core.markThreadRead(some(core, "active").id),
      archive: () => core.archiveThread(some(core, "active").id),
      unarchive: () => core.unarchiveThread(some(core, "archived").id),
      retitle: () => core.retitleThread(some(core, rng.pick(["active", "archived"])).id, `Renamed ${rng.int(1e6)}`),
      bulk: () => core.bulkUpdateThreads(
        Array.from({ length: 1 + rng.int(6) }, () => some(core, rng.pick(["active", "archived"])).id), rng.pick(["mark_read", "archive", "unarchive"])),
      internal: () => core.replyToThread(core.createThread({ kind: "system_internal", title: "Hidden" } as Parameters<HelmCore["createThread"]>[0]).id, agent),
      taskMessage: () => core.postTaskMessage(task(core).id, agent),
      taskResult: () => core.postTaskResult(task(core).id, agent),
      renameTask: () => { const { id } = task(core); core.postTaskMessage(id, agent); core.updateTask(id, { title: "Renamed task" }); },
      link: () => core.linkThreadToTask(some(core, "active").id, task(core).id),
      landTask: () => {
        const { id } = task(core);
        core.createThread({ title: "Side", taskId: id, autoArchiveOnTaskLand: true } as Parameters<HelmCore["createThread"]>[0]);
        core.updateTask(id, { status: "working" });
        if (rng.int(2)) core.updateTask(id, { status: "archived" });
        else core.moveTaskStatus(id, "archived");
      },
      syncFew: () => push(1 + rng.int(6)),
      syncMany: () => push(40),
      resume: () => { pod.stop(); if (rng.int(2)) send(core); pod.start(); },
    };
    const names = Object.keys(changes);
    // Every kind of change alone first, then random bursts.
    const steps = [...names.map((name) => [name]), ...Array.from({ length: STEPS }, () => Array.from({ length: 1 + rng.int(6) }, () => rng.pick(names)))];
    for (const [index, step] of steps.entries()) {
      for (const name of step) {
        changes[name]!();
        if (rng.int(3) === 0) await sleep(rng.int(8));
      }
      await settle();
      verify(`seed ${seed}, step ${index}: ${step.join(", ")}`);
    }
  }, 60_000);
}

test("messages never download the chat list, and a chat leaving a full page downloads it once", async () => {
  const { core, listed, settle, verify } = await phone(5, { active: 130, archived: 0 });
  listed.length = 0;
  const [first, second] = core.listThreads({ status: "active", limit: 2 }).items;
  const { id: taskId } = core.createTask({ title: "Task" } as Parameters<HelmCore["createTask"]>[0]);
  for (let i = 0; i < 20; i++) {
    core.replyToThread(first!.id, { authorType: "agent", authorId: "agt", content: `Update ${i}` });
    core.postTaskResult(taskId, { authorType: "agent", authorId: "agt", content: `Result ${i}` });
    await sleep(2);
  }
  core.markThreadRead(first!.id);
  await settle();
  verify("messages");
  expect(listed).toEqual([]);

  core.archiveThread(second!.id);
  await settle();
  verify("archive");
  expect(listed.filter((status) => status === "active")).toHaveLength(1);
}, 20_000);

test("a reconnect after the pod's replay buffer overflowed still ends with the right list", async () => {
  const { core, daemon, pod, settle, verify } = await phone(6, { active: 120, archived: 0 });
  pod.stop();
  const quiet = core.listThreads({ status: "active", limit: 50 }).items.at(-1)!;
  core.replyToThread(quiet.id, { authorType: "agent", authorId: "agt", content: "Missed" });
  for (let i = 0; i < 5_001; i++) daemon.daemon.hub.publish({ type: "agent.default_changed", defaultRoleId: null });
  pod.start();
  await settle();
  verify("overflow");
}, 30_000);
