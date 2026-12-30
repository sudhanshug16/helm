/**
 * Before Quit in the menu: chats Helm is working on would be cut off, as the app takes its helmd with it. Nothing else is
 * lost by quitting (a clip is saved first, a dictation is kept, waiting chats start again), so nothing else asks.
 */
import type { AgentRun, Thread } from "@helm/protocol";

async function ask<T>(origin: string, token: string | undefined, method: string, params: unknown): Promise<T | undefined> {
  const answer = await fetch(`${origin}/api/rpc`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(1000),
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify({ id: "quit", method, params }),
  });
  return (await answer.json() as { result?: T }).result;
}

/** How many chats this computer's helmd is working on. A helmd that doesn't answer has none to lose. */
export async function chatsAtWork(origin: string, token: string | undefined): Promise<number> {
  try {
    const [health, runs] = await Promise.all([
      fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) }).then((answer) => answer.json()) as Promise<{ podId?: string }>,
      ask<{ items: AgentRun[] }>(origin, token, "runs.list", { status: ["running", "waiting_input"], limit: 100 }),
    ]);
    // Runs of the person's other computers are in the list too, and go on there.
    const here = new Set((runs?.items ?? []).filter((run) => run.podId === health.podId).map((run) => run.threadId));
    const chats = await Promise.all([...here].map((threadId) => ask<{ thread: Thread }>(origin, token, "threads.get", { threadId })));
    // helmd doesn't give out threads of its own, such as one that writes a title. Work handed on belongs to the chat it came from.
    return new Set(chats.flatMap((found) => found ? [(found.thread.handoff && found.thread.parentThreadId) || found.thread.id] : [])).size;
  } catch { return 0; }
}

export const quitQuestion = (chats: number) => ({
  message: chats === 1 ? "Helm is working in a chat." : `Helm is working in ${chats} chats.`,
  detail: "If you quit now, that work stops.",
});
