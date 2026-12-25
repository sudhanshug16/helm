import { expect, test } from "bun:test";
import { newId, type HelmStreamEvent, type Thread } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";

function setup() {
  const core = new HelmCore({ seedDefaults: true });
  const handlers = createRpcHandlers(core);
  const events: HelmStreamEvent[] = [];
  core.subscribe((event) => events.push(event));
  const rpc = (method: string, params: unknown) => dispatchRpc(handlers, { id: "1", method, params });
  const get = async (threadId: string) => ((await rpc("threads.get", { threadId })) as { result: { thread: Thread } }).result.thread;
  return { core, events, rpc, get, roleId: core.getRole("helm")!.id };
}

test("threads.get returns what threads.list shows, active or archived", async () => {
  const { core, rpc, get, roleId } = setup();
  const thread = core.createThread({ roleId, title: "Spike" });
  for (const status of ["active", "archived"]) {
    if (status === "archived") core.archiveThread(thread.id);
    const listed = (await rpc("threads.list", { status })) as { result: { items: Thread[] } };
    expect(await get(thread.id)).toEqual(listed.result.items.find((item) => item.id === thread.id)!);
    expect((await get(thread.id)).status).toBe(status as Thread["status"]);
  }
  core.close();
});

test("threads.get finds a thread older than the newest 500", async () => {
  const { core, rpc, get, roleId } = setup();
  const oldest = core.createThread({ roleId, title: "Oldest" });
  core.db.tx(() => { for (let i = 0; i < 500; i++) core.createThread({ roleId, title: `Chat ${i}` }); });
  core.db.run("UPDATE threads SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", oldest.id);
  const listed = (await rpc("threads.list", { status: "active", limit: 500 })) as { result: { items: Thread[] } };
  expect(listed.result.items.some((item) => item.id === oldest.id)).toBe(false);
  expect((await get(oldest.id)).title).toBe("Oldest");
  core.close();
});

test("unknown ids and hidden internal threads answer the same not_found; it never reads as a missing method", async () => {
  const { core, rpc, roleId } = setup();
  const hidden = core.createThread({ roleId, title: "internal:probe", kind: "system_internal" });
  for (const threadId of [newId("thread"), hidden.id]) {
    expect(await rpc("threads.get", { threadId })).toMatchObject({ ok: false, error: { code: "not_found", message: `thread not found: ${threadId}` } });
  }
  expect(await rpc("threads.get", { threadId: "nope" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
  // What a pod that predates a method answers; mobile falls back on exactly this.
  expect(await rpc("threads.future", {})).toMatchObject({ ok: false, error: { code: "not_found", message: "unknown method threads.future" } });
  core.close();
});

test("rename, archive and task link each emit the thread that threads.get then returns", async () => {
  const { core, events, get, roleId } = setup();
  const thread = core.createThread({ roleId, title: "Spike" });
  const task = core.createTask({ title: "Ship it" });
  for (const change of [
    () => core.retitleThread(thread.id, "Renamed"),
    () => core.linkThreadToTask(thread.id, task.id),
    () => core.archiveThread(thread.id),
  ]) {
    events.length = 0;
    change();
    const updated = events.find((event) => event.type === "thread.updated");
    expect(updated).toEqual({ type: "thread.updated", thread: await get(thread.id) });
  }
  core.close();
});
