import { expect, test } from "bun:test";
import type { AgentRun, SecretRequest, Thread } from "@helm/protocol";
import { Model } from "../../ardia-plugin/src/model";
import { news, questions } from "../lib/attention";
import { chatAsking } from "../lib/question-on-screen";

const AT = "2026-01-10T12:00:00.000Z";
const thread = (id: string, more: object = {}) => ({ id, title: `Chat ${id}`, kind: "side_chat", status: "active", unreadCount: 0, createdAt: AT, updatedAt: AT, ...more }) as unknown as Thread;
const ask = (id: string, more: object = {}) => ({ id, status: "pending", title: "Staging API key", ...more }) as unknown as SecretRequest;
const run = (id: string, status: string, more: object = {}) => ({ id, status, ...more }) as unknown as AgentRun;

test("a page that shows the work a chat handed out shows that chat's question", () => {
  const threads = [thread("a"), thread("w", { handoff: {}, parentThreadId: "a" })];
  const state = { mode: "live", threads, runs: [], secretRequests: [ask("q", { threadId: "w" })], chatDraft: false, chatHistoryOpen: false } as never as Parameters<typeof chatAsking>[0];
  for (const [threadId, id] of [["a", "a"], ["w", "a"], ["b", undefined]]) expect(chatAsking({ ...state, threadId } as never)?.chat).toBe(id as string);
  expect(chatAsking({ ...state, threadId: "a", chatHistoryOpen: true } as never)).toBeUndefined();
  expect(questions({ threads, runs: [run("r1", "waiting_input", { threadId: "a" })], secretRequests: [ask("q", { threadId: "a", runId: "r1" })] } as never)).toHaveLength(1);
});

test("the sidebar's mark, the menu and its number always name the same chats", () => {
  let seed = 7; const pick = <T,>(items: readonly T[]) => items[(seed = (seed * 48271) % 2147483647) % items.length]!;
  for (let round = 0; round < 400; round++) {
    const ids = ["a", "b", "c", "d", "e", "f"], tasks = [undefined, "t1", "t2"];
    const threads = ids.map((id, index) => thread(id, { status: pick(["active", "active", "active", "archived"]), kind: pick(["side_chat", "task_thread", "system_internal"]), taskId: pick(tasks), createdAt: pick(["1", "2"]), ...(index && pick([true, false]) && { handoff: {}, parentThreadId: ids[index - 1] }) }));
    const more = () => ({ threadId: pick([...ids, "gone", undefined]), taskId: pick(tasks) });
    const runs = ["r1", "r2"].map((id) => run(id, pick(["running", "waiting_input", "completed"]), { ...more(), threadId: pick(ids) }));
    const secretRequests = ["q1", "q2"].map((id) => ask(id, { ...more(), runId: pick(["r1", undefined]), status: pick(["pending", "provided"]) }));
    const menu = news({ threads, runs, secretRequests, tasks: [] }).filter((item) => item.kind === "waiting" && item.id).map((item) => item.id!).sort();
    // The plugin loads active chats only.
    const model = new Model(); model.load(threads.filter((item) => item.status === "active") as never, runs as never, secretRequests as never, []);
    expect(threads.filter((item) => model.listed(item as never) && model.mark(item.id) === "waiting").map((item): string => item.id).sort()).toEqual(menu);
  }
});
