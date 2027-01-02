/** The phone's catch-up against real cores: what it stores must end up as the pods have it, whichever pod answers. */
import { afterEach, expect, test } from "bun:test";
import { helmAgentTemplate, newId, type HelmStreamEvent, type RpcInput, type RpcMethod, type RpcOutput } from "@helm/protocol";
import { HelmCore, createRpcHandlers, dispatchRpc } from "../../../../packages/core/src/index";
import { ChatStore, type Sql } from "../lib/chat-store";
import "./helpers/native-mocks";
import { openSql } from "./helpers/sql";

const { ChatSync } = await import("../lib/chat-sync");
const { PodRpcError } = await import("../lib/pod-client");

const open: HelmCore[] = [];
const realNow = Date.now;
afterEach(() => {
  Date.now = realNow;
  for (const core of open.splice(0)) core.close();
});
function newCore() {
  const core = new HelmCore();
  open.push(core);
  core.upsertRole({ role: helmAgentTemplate() });
  return core;
}
const mesh = (a: HelmCore, b: HelmCore) => { while (a.pullFrom(b).applied + b.pullFrom(a).applied > 0); };
const say = (core: HelmCore, threadId: string, content: string) => core.replyToThread(threadId, { content, authorType: "agent", authorId: "agt", authorName: "Helm" });

function phone(core: HelmCore, sql: Sql | undefined = openSql()) {
  let current = core;
  let snapshot = { state: "online", revision: 1, url: "https://a.example", streaming: true };
  const listeners = new Set<() => void>();
  const events = new Set<(event: HelmStreamEvent) => void>();
  const calls: { method: string; params: unknown }[] = [];
  const hooks: { onReply?: (method: string) => void; onPage?: (page: RpcOutput<"threads.changes">) => void } = {};
  const pod = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onEvent: (listener: (event: HelmStreamEvent) => void) => { events.add(listener); return () => { events.delete(listener); }; },
    callSystem: async () => { throw new Error("not used"); },
    rpc: async <M extends RpcMethod>(method: M, params: RpcInput<M>) => {
      calls.push({ method, params });
      const reply = await dispatchRpc(createRpcHandlers(current), { id: "1", method, params });
      hooks.onReply?.(method);
      if (!reply.ok) throw new PodRpcError(reply.error.code, reply.error.message);
      if (method === "threads.changes") hooks.onPage?.(reply.result as RpcOutput<"threads.changes">);
      return reply.result;
    },
  };
  const store = new ChatStore(sql);
  const runs: string[] = [];
  const sync = new ChatSync(pod as never, store, (changed) => runs.push(...changed.map((run) => `${run.id} ${run.status}`)));
  sync.start();
  return {
    store, sync, calls, runs, hooks,
    emit: (event: HelmStreamEvent) => events.forEach((listener) => listener(event)),
    use(next: HelmCore | undefined) {
      if (next) current = next;
      snapshot = { ...snapshot, revision: snapshot.revision + 1, url: next ? `https://${next.podId}.example` : "" };
      listeners.forEach((listener) => listener());
    },
    /** A sync and the downloads it starts. */
    async catchUp() {
      await sync.sync();
      await Bun.sleep(20);
    },
    methods: () => calls.splice(0).map((call) => call.method),
  };
}
const titles = (store: ChatStore) => store.threads("active", 100).map((thread) => thread.title).sort();

test("the first sync takes the newest chats and the messages of unread ones; the next only what changed", async () => {
  const core = newCore();
  const [read, unread] = [core.createThread({ title: "Read", kind: "side_chat" }), core.createThread({ title: "Unread", kind: "side_chat" })];
  say(core, unread.id, "news");
  const t = phone(core);
  await t.catchUp();
  expect(titles(t.store)).toEqual(expect.arrayContaining(["Read", "Unread"]));
  expect(t.store.messages(unread.id).map((m) => m.content)).toEqual(["news"]);
  expect(t.methods().filter((method) => method === "threads.changes")).toHaveLength(1);

  await t.catchUp();
  expect(t.methods()).toEqual(["threads.changes"]);

  // While the phone is away.
  say(core, read.id, "one");
  say(core, read.id, "two");
  const run = core.startRun({ agentId: core.getDefaultRoleId()!, threadId: read.id, status: "running" });
  core.runs.updateStatus(run.id, "failed", { error: "No login" });
  await t.catchUp();
  expect(t.methods()).toEqual(["threads.changes"]);
  expect(t.store.messages(read.id).map((m) => m.content)).toEqual(["two", "one"]);
  expect(t.store.thread(read.id)!.unreadCount).toBe(2);
  expect(t.store.run(read.id)).toMatchObject({ status: "failed", error: "No login" });
  expect(t.runs).toEqual([`${run.id} failed`]);
});

test("a turn that still waits says at once which computer has it now", async () => {
  const core = newCore();
  const thread = core.createThread({ title: "Moving", kind: "side_chat" });
  const run = core.startRun({ agentId: core.getDefaultRoleId()!, threadId: thread.id });
  const t = phone(core);
  await t.catchUp();
  const podId = newId("pod");
  t.emit({ type: "run.updated", run: core.moveRun(run.id, { podId, epoch: 2 }) });
  expect(t.store.run(thread.id)).toMatchObject({ status: "queued", podId, epoch: 2 });
});

test("the cursor outlives the app and works on another pod of the mesh", async () => {
  const [laptop, cloud] = [newCore(), newCore()];
  const thread = laptop.createThread({ title: "Shared", kind: "side_chat" });
  mesh(laptop, cloud);
  const sql = openSql();
  await phone(laptop, sql).catchUp();
  say(cloud, thread.id, "from the cloud");

  const restarted = phone(cloud, sql);
  await restarted.catchUp();
  expect(restarted.calls[0]).toMatchObject({ method: "threads.changes", params: { cursor: { [laptop.podId]: expect.any(Number) } } });
  expect(restarted.store.messages(thread.id).map((m) => m.content)).toEqual(["from the cloud"]);
});

test("a pod that is behind still brings its news, and once it caught up the chat is complete", async () => {
  const [laptop, cloud] = [newCore(), newCore()];
  const thread = laptop.createThread({ title: "Old title", kind: "side_chat" });
  mesh(laptop, cloud);
  const t = phone(laptop);
  // Only the cloud has the message, only the laptop the title.
  say(cloud, thread.id, "hello");
  laptop.retitleThread(thread.id, "New title");
  await t.catchUp();
  t.use(cloud);
  await t.catchUp();
  await t.catchUp();
  expect(t.store.messages(thread.id).map((m) => m.content)).toEqual(["hello"]);
  // The phone has not claimed the cloud's part of the thread, because that copy had the old title.
  expect(t.store.cursor()![cloud.podId] ?? 0).toBeLessThan(cloud.getSyncCursor()[cloud.podId]!);

  mesh(laptop, cloud);
  await t.catchUp();
  expect(t.store.thread(thread.id)).toMatchObject({ title: "New title", unreadCount: 1 });
  expect(t.store.thread(thread.id)).toEqual(cloud.getThread(thread.id)!);
  expect(t.store.cursor()).toEqual(cloud.getSyncCursor());
});

test("changes no pod has any more: nothing is downloaded twice meanwhile, and after a day the phone goes on without them", async () => {
  const [laptop, cloud] = [newCore(), newCore()];
  const thread = laptop.createThread({ title: "Shared", kind: "side_chat" });
  mesh(laptop, cloud);
  const sql = openSql();
  // Written on the laptop just before it is gone for good.
  const lost = say(laptop, thread.id, "only on the laptop");
  await phone(laptop, sql).catchUp();
  const start = Date.now();
  /** The app starts, after ten more messages. Returns how many it downloads. */
  const launch = async (hours: number) => {
    Date.now = () => start + hours * 3_600_000;
    for (let i = 0; i < 10; i++) say(cloud, thread.id, `${hours} ${i}`);
    const t = phone(cloud, sql);
    let messages = 0;
    t.hooks.onPage = (page) => { messages += page.messages.length; };
    await t.catchUp();
    return messages;
  };
  expect([await launch(1), await launch(2), await launch(3)]).toEqual([10, 10, 10]);
  // Once more everything since then, now as the cloud has it.
  await launch(26);
  const { store } = phone(cloud, sql);
  expect(store.cursor()).toEqual(cloud.getSyncCursor());
  expect(store.thread(thread.id)).toEqual(cloud.getThread(thread.id)!);
  expect(store.messages(thread.id, 100)).toHaveLength(41);
  expect(await launch(27)).toBe(10);
  expect(store.cursor()).toEqual(cloud.getSyncCursor());

  // The laptop was only away: what it had comes again, in the right state.
  mesh(laptop, cloud);
  const back = phone(cloud, sql);
  await back.catchUp();
  expect(back.store.cursor()).toEqual(cloud.getSyncCursor());
  expect(back.store.thread(thread.id)).toEqual(cloud.getThread(thread.id)!);
  expect(back.store.messages(thread.id, 100).map((message) => message.id)).toContain(lost.id);
});

test("a pod of another mesh replaces every chat", async () => {
  const [mine, other] = [newCore(), newCore()];
  mine.createThread({ title: "Mine", kind: "side_chat" });
  other.createThread({ title: "Other", kind: "side_chat" });
  const t = phone(mine);
  await t.catchUp();
  t.use(other);
  await t.catchUp();
  expect(titles(t.store)).toContain("Other");
  expect(titles(t.store)).not.toContain("Mine");
});

test("messages that came to the pod without events are handed on with the sync that brings them, and live ones at once", async () => {
  const [laptop, cloud] = [newCore(), newCore()];
  const thread = laptop.createThread({ title: "Shared", kind: "side_chat" });
  mesh(laptop, cloud);
  const t = phone(laptop);
  await t.catchUp();
  const arrived: string[] = [];
  const off = t.sync.onMessages((messages) => arrived.push(...messages.map((message) => message.content)));
  say(cloud, thread.id, "the reply");
  mesh(laptop, cloud);
  await t.catchUp();
  await t.catchUp();
  expect(arrived).toEqual(["the reply"]);
  t.emit({ type: "message.created", message: say(laptop, thread.id, "live") });
  expect(arrived).toEqual(["the reply", "live"]);
  off();
  t.emit({ type: "message.created", message: say(laptop, thread.id, "after leaving") });
  expect(arrived).toHaveLength(2);
});

test("a file that turns out to be damaged during a sync: the chats come from the pod, and it doesn't ask for ever", async () => {
  const core = newCore();
  for (let i = 0; i < 3; i++) core.createThread({ title: `T${i}`, kind: "side_chat" });
  const sql = openSql();
  const t = phone(core, sql);
  t.hooks.onPage = (page) => {
    page.more = true;
    sql.tx = () => { throw new Error("database disk image is malformed"); };
  };
  const page = await t.sync.rpc("threads.list", { status: "active", limit: 10 });
  expect(page.items.map((thread) => thread.title).sort()).toEqual(expect.arrayContaining(["T0", "T1", "T2"]));
  expect(t.methods()).toEqual(["threads.changes", "threads.list"]);
});

test("a file that turns out to be damaged while chats sync is replaced, and the new one has every chat", async () => {
  for (const damagedAt of ["before the page", "while it is stored"]) {
    const core = newCore();
    const threads = Array.from({ length: 3 }, (_, i) => core.createThread({ title: `T${i}`, kind: "side_chat" }));
    const sql: Sql = openSql();
    sql.startOver = (fill) => { const fresh = openSql(); fill(fresh); return fresh; };
    const t = phone(core, sql);
    await t.catchUp();
    // Only this one is new, so a page that follows the old cursor has nothing else.
    say(core, threads[0]!.id, "news");
    const fail = () => { throw new Error("database disk image is malformed"); };
    t.hooks.onPage = () => {
      t.hooks.onPage = undefined;
      sql.tx = fail;
      if (damagedAt === "before the page") t.emit({ type: "thread.updated", thread: threads[1]! } as HelmStreamEvent);
    };
    const page = await t.sync.rpc("threads.list", { status: "active", limit: 10 });
    await Bun.sleep(20);
    expect([damagedAt, t.store.replaced, t.store.durable]).toEqual([damagedAt, true, true]);
    expect(page.items.map((thread) => thread.title)).toEqual(expect.arrayContaining(["T0", "T1", "T2"]));
    expect(t.store.messages(threads[0]!.id).map((message) => message.content)).toEqual(["news"]);
    expect(t.store.cursor()).toEqual(core.getSyncCursor());
  }
});

test("a full phone still shows what a sync brought, and lists the chats as the pod has them", async () => {
  const core = newCore();
  const thread = core.createThread({ title: "Shared", kind: "side_chat" });
  const sql = openSql();
  const t = phone(core, sql);
  await t.catchUp();
  const arrived: string[] = [];
  t.sync.onMessages((messages) => arrived.push(...messages.map((message) => message.content)));
  const { run } = sql;
  sql.run = (statement, params) => { if (/^INSERT/.test(statement)) throw new Error("database or disk is full"); run(statement, params); };
  say(core, thread.id, "the reply");
  const newer = core.createThread({ title: "Made meanwhile", kind: "side_chat" });
  const page = await t.sync.rpc("threads.list", { status: "active", limit: 10 });
  expect(arrived).toEqual(["the reply"]);
  expect(page.items.map(({ id }) => id)).toContain(newer.id);
  // With room again nothing is missing.
  sql.run = run;
  await t.catchUp();
  expect(t.store.messages(thread.id).map((message) => message.content)).toEqual(["the reply"]);
  expect(t.store.cursor()).toEqual(core.getSyncCursor());
});

test("live events are stored at once; clearing the active url alone never deletes cached chats", async () => {
  const core = newCore();
  const t = phone(core);
  await t.catchUp();
  const thread = core.createThread({ title: "Live", kind: "side_chat" });
  const message = say(core, thread.id, "now");
  t.emit({ type: "thread.updated", thread: core.getThread(thread.id)! });
  t.emit({ type: "message.created", message });
  expect(t.store.messages(thread.id)).toEqual([message]);
  expect(titles(t.store)).toContain("Live");
  // Deletion is solely the job of the purge list, never ChatSync noticing an empty active url.
  t.use(undefined);
  expect(titles(t.store)).toContain("Live");
  expect(t.store.messages(thread.id)).toEqual([message]);
});

test("the answer of a pod the phone has left is not stored", async () => {
  const [mine, other] = [newCore(), newCore()];
  mine.createThread({ title: "Mine", kind: "side_chat" });
  const t = phone(mine);
  t.hooks.onReply = () => { t.hooks.onReply = undefined; t.use(other); };
  await t.catchUp();
  expect(titles(t.store)).not.toContain("Mine");
});

test("chat lists come from the phone after a sync, and from the pod when nothing can be kept", async () => {
  const core = newCore();
  for (let i = 0; i < 3; i++) core.createThread({ title: `T${i}`, kind: "side_chat" });
  const t = phone(core);
  const page = await t.sync.rpc("threads.list", { status: "active", limit: 2 });
  expect(page.items).toEqual(core.listThreads({ status: "active", limit: 2 }).items);
  expect(page.nextCursor).toBeDefined();
  expect(t.calls.map((call) => call.method)).not.toContain("threads.list");

  const web = new ChatSync({ ...t.sync, rpc: async (method: string) => ({ items: [], nextCursor: method }) } as never, new ChatStore(undefined));
  expect(await web.rpc("threads.list", {})).toEqual({ items: [], nextCursor: "threads.list" });
});

test("one chat that the pod doesn't have yet doesn't keep the others from being downloaded", async () => {
  const [laptop, cloud] = [newCore(), newCore()];
  const shared = laptop.createThread({ title: "Shared", kind: "side_chat" });
  say(laptop, shared.id, "hello");
  mesh(laptop, cloud);
  const newer = laptop.createThread({ title: "Only on the laptop", kind: "side_chat" });
  say(laptop, newer.id, "news");
  const t = phone(laptop);
  t.hooks.onReply = (method) => { if (method === "threads.messages") throw new Error("Network request failed"); };
  await t.catchUp();
  t.hooks.onReply = undefined;
  t.use(cloud);
  await t.catchUp();
  expect(t.store.messages(shared.id).map((m) => m.content)).toEqual(["hello"]);
});

test("what the phone holds includes what came as live events, also from a pod that is behind", async () => {
  const [laptop, cloud] = [newCore(), newCore()];
  const thread = laptop.createThread({ title: "Shared", kind: "side_chat" });
  mesh(laptop, cloud);
  say(laptop, thread.id, "not on the cloud yet");
  const t = phone(laptop);
  await t.catchUp();
  t.use(cloud);
  await t.catchUp();
  t.emit({ type: "message.created", message: say(cloud, thread.id, "live") });
  const held = (await t.sync.known())!;
  expect([held[laptop.podId], held[cloud.podId]]).toEqual([laptop.getSyncCursor()[laptop.podId], cloud.getSyncCursor()[cloud.podId]]);
});

test("a full disk doesn't keep an event from the chat on screen", () => {
  const sql = openSql();
  const t = phone(newCore(), sql);
  sql.close();
  expect(() => t.emit({ type: "thread.updated", thread: newCore().createThread({ title: "x" }), changed: [] } as unknown as HelmStreamEvent)).not.toThrow();
});
