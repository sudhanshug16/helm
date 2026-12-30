import { expect, test } from "bun:test";
import { chatsAtWork, quitQuestion } from "../../electron/quit-check";

test("Quit asks only for chats this computer's helmd is working on", async () => {
  const seen: unknown[] = [];
  const run = (podId: string, threadId: string) => ({ podId, threadId });
  const helmd = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (new URL(request.url).pathname === "/health") return Response.json({ service: "helmd", podId: "here" });
    const { method, params } = await request.json() as { method: string; params: { threadId: string } };
    // A title being written runs too, in a thread helmd keeps to itself; a worker belongs to the chat that sent it.
    if (method === "threads.get") return params.threadId === "title" ? Response.json({ ok: false, error: { code: "not_found" } })
      : Response.json({ ok: true, result: { thread: { id: params.threadId, ...(params.threadId === "worker" && { handoff: {}, parentThreadId: "a" }) } } });
    seen.push([request.headers.get("authorization"), params]);
    // Two runs in one chat, one in another, and one on the person's other computer.
    return Response.json({ ok: true, result: { items: [run("here", "a"), run("here", "a"), run("here", "b"), run("here", "worker"), run("here", "title"), run("laptop", "c")] } });
  } });
  try {
    expect(await chatsAtWork(`http://127.0.0.1:${helmd.port}`, "owner")).toBe(2);
    expect(seen).toEqual([["Bearer owner", { status: ["running", "waiting_input"], limit: 100 }]]);
  } finally { await helmd.stop(true); }
  // Gone, or stuck: Quit must work all the same, at once.
  expect(await chatsAtWork(`http://127.0.0.1:${helmd.port}`, "owner")).toBe(0);
  const stuck = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  const began = Date.now();
  try { expect(await chatsAtWork(`http://127.0.0.1:${stuck.port}`, undefined)).toBe(0); } finally { await stuck.stop(true); }
  expect(Date.now() - began).toBeLessThan(3000);
  expect([quitQuestion(1).message, quitQuestion(3).message]).toEqual(["Helm is working in a chat.", "Helm is working in 3 chats."]);
});
