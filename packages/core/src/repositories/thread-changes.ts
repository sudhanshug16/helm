import type { AgentRun, SyncCursor, Thread, ThreadMessage } from "@helm/protocol";
import type { HelmCore } from "../core";

export interface ThreadChanges {
  full: boolean;
  threads: Thread[];
  /** Oldest change first. */
  messages: ThreadMessage[];
  runs: AgentRun[];
  cursor: SyncCursor;
  more: boolean;
  behind: SyncCursor;
}

/** Threads of each status in an answer without a usable cursor. Older ones come when they change. */
const NEWEST_THREADS = 200;
/** Text a page may carry. One message can be larger and then has a page of its own. */
const PAGE_CHARS = 512 * 1024;

/**
 * What changed since `q.cursor`, read from the op log. Every row is the current one, so a page can hold a change that a
 * later page covers too: storing it twice does no harm.
 */
export function threadChanges(core: HelmCore, q: { cursor?: SyncCursor; limit: number }): ThreadChanges {
  const own = core.getSyncCursor();
  const cursor = q.cursor ?? {};
  // No pod in common: the client last talked to another mesh, or never to any.
  if (!Object.keys(cursor).some((podId) => cursor[podId]! > 0 && own[podId])) return newest(core, own);

  const threads = new Map<string, Thread>();
  const messages = new Map<string, ThreadMessage>();
  const runs = new Map<string, AgentRun>();
  const hidden = (threadId: string) => core.threads.get(threadId)?.kind === "system_internal";
  let chars = 0;
  const walked = core.oplog.walkSince(cursor, q.limit, (id) => {
    if (id.startsWith("thr_") && !threads.has(id)) {
      const thread = core.threads.get(id);
      if (thread && thread.kind !== "system_internal") threads.set(id, thread);
    } else if (id.startsWith("msg_") && !messages.has(id)) {
      const message = core.threads.getMessage(id);
      if (!message || hidden(message.threadId)) return true;
      const size = message.content.length + JSON.stringify(message.toolCalls).length;
      if (messages.size && chars + size > PAGE_CHARS) return false;
      chars += size;
      messages.set(id, message);
    } else if (id.startsWith("run_") && !runs.has(id)) {
      const run = core.runs.get(id);
      if (run && !hidden(run.threadId)) runs.set(id, run);
    }
    return true;
  });
  return {
    full: false,
    threads: [...threads.values()], messages: [...messages.values()], runs: [...runs.values()],
    ...walked,
    behind: Object.fromEntries(Object.entries(cursor).filter(([podId, seq]) => seq > (own[podId] ?? 0)).map(([podId]) => [podId, own[podId] ?? 0])),
  };
}

function newest(core: HelmCore, cursor: SyncCursor): ThreadChanges {
  const threads = (["active", "archived"] as const).flatMap((status) => core.threads.list({ status, limit: NEWEST_THREADS }).items);
  const runs = new Map([...core.runs.listActive(), ...core.runs.list({ limit: NEWEST_THREADS }).items].map((run) => [run.id, run]));
  const listed = new Set(threads.map((thread) => thread.id));
  return {
    full: true, threads, messages: [], runs: [...runs.values()].filter((run) => listed.has(run.threadId)),
    cursor, more: false, behind: {},
  };
}
