/** `threads.changes` as a phone reaches it: over HTTP, with a token, compressed. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { helmAgentTemplate, RpcMethods } from "@helm/protocol";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

let t: TestDaemon;
beforeAll(async () => {
  t = await startDaemon();
  t.daemon.core.upsertRole({ role: helmAgentTemplate() });
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

const call = (method: string, params: unknown, token?: string) => fetch(`${t.url}/api/rpc`, {
  method: "POST", body: JSON.stringify({ id: "1", method, params }),
  // Through a proxy, so the pod treats the caller as another device.
  headers: { "content-type": "application/json", "x-forwarded-for": "100.64.0.7", host: "pod.example.ts.net", "accept-encoding": "gzip", ...(token && { authorization: `Bearer ${token}` }) },
});

test("only the owner gets changes, and a cursor brings just what is new", async () => {
  for (const method of ["threads.changes", "mesh.cursor"]) {
    expect((await call(method, {})).status).toBe(401);
    expect((await call(method, {}, "wrong")).status).toBe(401);
  }

  const { core } = t.daemon;
  const thread = core.createThread({ title: "Trip", kind: "side_chat" });
  const changes = async (params: object) => {
    const response = await call("threads.changes", params, OWNER_TOKEN);
    return RpcMethods["threads.changes"].output.parse((await response.json() as { result: unknown }).result);
  };
  const first = await changes({});
  expect(first.full).toBe(true);
  expect(first.threads.map((item) => item.id)).toContain(thread.id);

  const message = core.replyToThread(thread.id, { content: "x".repeat(4000), authorType: "agent", authorId: "agt" });
  const raw = await call("threads.changes", { cursor: first.cursor }, OWNER_TOKEN);
  expect(raw.headers.get("content-encoding")).toBe("gzip");
  const next = await changes({ cursor: first.cursor });
  expect(next).toMatchObject({ full: false, more: false, behind: false });
  expect(next.messages.map((item) => item.id)).toEqual([message.id]);
  const cursor = await call("mesh.cursor", {}, OWNER_TOKEN);
  expect(((await cursor.json()) as { result: unknown }).result).toEqual({ cursor: next.cursor });
});
