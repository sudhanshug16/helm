/** `threads.changes`: what a phone that was away fetches, from whichever pod answers. */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helmAgentTemplate, type RpcInput, type RpcOutput, type SyncCursor } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { syncPair } from "./helpers";

type Page = RpcOutput<"threads.changes">;
const open: HelmCore[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const core of open.splice(0)) core.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function newCore(path = ":memory:") {
  const core = new HelmCore({ path });
  open.push(core);
  core.upsertRole({ role: helmAgentTemplate() });
  return core;
}
async function changes(core: HelmCore, params: RpcInput<"threads.changes"> = {}): Promise<Page> {
  const reply = await dispatchRpc(createRpcHandlers(core), { id: "1", method: "threads.changes", params });
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.result as Page;
}
/** Every page since `cursor`, as a client asks for them. */
async function catchUp(core: HelmCore, cursor: SyncCursor, limit = 5000) {
  const pages: Page[] = [];
  for (let at = cursor; ; at = pages.at(-1)!.cursor) {
    pages.push(await changes(core, { cursor: at, limit }));
    if (!pages.at(-1)!.more) return pages;
  }
}
const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
const say = (core: HelmCore, threadId: string, content: string) => core.replyToThread(threadId, { content, authorType: "agent", authorId: "agt", authorName: "Helm" });

test("without a cursor: the newest threads and runs, then only what changed", async () => {
  const core = newCore();
  const quiet = core.createThread({ title: "Quiet", kind: "side_chat" });
  const busy = core.createThread({ title: "Busy", kind: "side_chat" });
  say(core, busy.id, "before");
  const first = await changes(core);
  expect(first).toMatchObject({ full: true, more: false, messages: [] });
  expect(ids(first.threads)).toEqual(expect.arrayContaining([quiet.id, busy.id]));

  expect(await changes(core, { cursor: first.cursor })).toMatchObject({ full: false, threads: [], messages: [], runs: [], more: false, behind: {} });

  const message = say(core, busy.id, "after");
  const run = core.startRun({ agentId: core.getDefaultRoleId()!, threadId: busy.id });
  const next = await changes(core, { cursor: first.cursor });
  expect(ids(next.threads)).toEqual([busy.id]);
  expect(next.threads[0]!.unreadCount).toBe(2);
  expect(next.messages.map((m) => [m.id, m.content])).toEqual([[message.id, "after"]]);
  expect(next.runs).toMatchObject([{ id: run.id, status: "queued" }]);
});

test("small pages deliver everything once each has been stored, and end", async () => {
  const core = newCore();
  const { cursor } = await changes(core);
  const sent: string[] = [];
  for (let i = 0; i < 6; i++) {
    const thread = core.createThread({ title: `T${i}`, kind: "side_chat" });
    sent.push(say(core, thread.id, `hi ${i}`).id);
  }
  const pages = await catchUp(core, cursor, 3);
  expect(pages.length).toBeGreaterThan(3);
  expect([...new Set(pages.flatMap((page) => ids(page.messages)))].sort()).toEqual(sent.sort());
  expect(pages.at(-1)!.cursor).toEqual(core.getSyncCursor());
});

test("large messages are split over pages, and one over the page size still arrives", async () => {
  const core = newCore();
  const thread = core.createThread({ title: "Big", kind: "side_chat" });
  const { cursor } = await changes(core);
  const sent = [300_000, 300_000, 900_000, 10].map((size) => say(core, thread.id, "x".repeat(size)).id);
  const pages = await catchUp(core, cursor);
  expect(pages.length).toBeGreaterThan(2);
  expect(pages.flatMap((page) => ids(page.messages))).toEqual(sent);
});

test("a cursor survives a restart, and means the same on another pod of the mesh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-changes-"));
  dirs.push(dir);
  let a = newCore(join(dir, "a.db"));
  const b = newCore();
  const thread = a.createThread({ title: "Shared", kind: "side_chat" });
  say(a, thread.id, "one");
  syncPair(a, b);
  const { cursor } = await changes(a);
  a.close();
  open.splice(open.indexOf(a), 1);
  a = newCore(join(dir, "a.db"));
  expect(await changes(a, { cursor })).toMatchObject({ full: false, messages: [] });

  const two = say(b, thread.id, "two");
  const onB = await changes(b, { cursor });
  expect(onB).toMatchObject({ full: false, behind: {} });
  expect(ids(onB.messages)).toEqual([two.id]);

  // `a` has not heard of "two" yet: it says so, and does not take it out of the client's cursor.
  const onA = await changes(a, { cursor: onB.cursor });
  expect(onA).toMatchObject({ full: false, messages: [] });
  expect(onA.behind).toEqual({ [b.podId]: a.getSyncCursor()[b.podId]! });
  expect(onA.cursor[b.podId]).toBe(onB.cursor[b.podId]!);
  syncPair(a, b);
  expect((await changes(a, { cursor: onB.cursor })).behind).toEqual({});
});

test("a cursor from another mesh starts over", async () => {
  const [mine, other] = [newCore(), newCore()];
  other.createThread({ title: "Elsewhere", kind: "side_chat" });
  const { cursor } = await changes(other);
  expect(await changes(mine, { cursor })).toMatchObject({ full: true });
  expect(await changes(mine, { cursor: {} })).toMatchObject({ full: true });
});

test("hidden threads stay hidden, and tool values are cut as asked", async () => {
  const core = newCore();
  const { cursor } = await changes(core);
  const hidden = core.createThread({ title: "Internal", kind: "system_internal" });
  say(core, hidden.id, "internal");
  const shown = core.createThread({ title: "Tools", kind: "side_chat" });
  core.replyToThread(shown.id, {
    content: "done", authorType: "agent", authorId: "agt",
    toolCalls: [{ id: "c1", tool: "shell", input: { cmd: "ls" }, output: "y".repeat(5000), status: "succeeded" }],
  });
  const page = await changes(core, { cursor, toolPreviewChars: 100 });
  expect(ids(page.threads)).toEqual([shown.id]);
  expect(page.messages.map((m) => m.content)).toEqual(["done"]);
  expect(String(page.messages[0]!.toolCalls[0]!.output)).toHaveLength(100);
});
