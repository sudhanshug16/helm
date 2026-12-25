import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Server } from "bun";
import { cleanupDirs, startDaemon, OWNER_TOKEN, until, type TestDaemon } from "./helpers";

let t: TestDaemon;
beforeAll(async () => { t = await startDaemon(); });
afterAll(async () => { await t.stop(); cleanupDirs(); });

/** The pod's handler with a server that only records how it sets the idle timeout. */
function post(body: ReadableStream<Uint8Array> | string, length: number) {
  const timeouts: number[] = [];
  const server = { timeout: (_req: Request, seconds: number) => { timeouts.push(seconds); }, requestIP: () => ({ address: "127.0.0.1" }) };
  const request = new Request("http://127.0.0.1/api/rpc", {
    method: "POST", body, headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json", "content-length": String(length) },
  });
  const handler = t.daemon as unknown as { fetch(req: Request, server: Server<unknown>): Promise<Response> };
  return { timeouts, response: Promise.resolve(handler.fetch(request, server as unknown as Server<unknown>)) };
}

test("a large request body restarts the idle timeout with every piece that arrives", async () => {
  const text = JSON.stringify({ id: "1", method: "system.health", params: { padding: "é".repeat(50_000) } });
  const bytes = new TextEncoder().encode(text);
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const { timeouts, response } = post(new ReadableStream({ start(controller) { feed = controller; } }), bytes.length);
  const size = Math.ceil(bytes.length / 5) + 1; // Cuts characters in half.
  for (let i = 0; i < 5; i++) {
    feed.enqueue(bytes.slice(i * size, (i + 1) * size));
    await until(() => timeouts.length > i);
  }
  feed.close();
  expect(await (await response).json()).toMatchObject({ id: "1", ok: true });
  expect(new Set(timeouts)).toEqual(new Set([120]));
});

test("a small one leaves it alone, and a broken body is refused", async () => {
  const text = JSON.stringify({ id: "1", method: "system.health", params: {} });
  const small = post(text, text.length);
  expect((await small.response).status).toBe(200);
  expect(small.timeouts).toEqual([]);
  expect((await post("{".padEnd(100_000), 100_000).response).status).toBe(400);
});
