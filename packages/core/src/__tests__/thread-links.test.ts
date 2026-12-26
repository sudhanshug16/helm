import { afterEach, describe, expect, test } from "bun:test";
import { newId, type HelmStreamEvent, type ThreadLink } from "@helm/protocol";
import { HelmCore } from "../core";
import { MAX_THREAD_LINK_SEEN_IDS } from "../repositories/thread-links";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { replicatedSnapshot, syncPair, testClock } from "./helpers";

const cores: HelmCore[] = [];
const makeCore = (opts: ConstructorParameters<typeof HelmCore>[0] = {}) => {
  const c = new HelmCore(opts);
  cores.push(c);
  return c;
};
afterEach(() => {
  for (const c of cores.splice(0)) {
    try { c.close(); } catch { /* already closed */ }
  }
});

describe("ThreadLinkRepository & RPCs", () => {
  test("attach upserts idempotently, restores soft-deleted rows, and supports arbitrary custom kinds", async () => {
    const clock = testClock();
    const c = makeCore({ seedDefaults: true, clock: clock.clock });
    const events: HelmStreamEvent[] = [];
    c.subscribe((e) => events.push(e));
    const handlers = createRpcHandlers(c);

    const thread = c.createThread({ title: "PR review chat" });
    const first = await dispatchRpc(handlers, {
      id: "1",
      method: "threads.links.attach",
      params: {
        threadId: thread.id,
        kind: "github_pr",
        externalId: "Acme/Api#5307",
        url: "https://github.com/Acme/Api/pull/5307",
        title: "Add webhooks",
        status: "open",
        meta: { repo: "Acme/Api", number: 5307 },
      },
    });
    expect(first.ok).toBe(true);
    const { link, created } = (first as { result: { link: ThreadLink; created: boolean } }).result;
    expect(created).toBe(true);
    expect(link).toMatchObject({
      threadId: thread.id,
      kind: "github_pr",
      externalId: "Acme/Api#5307",
      status: "open",
      watchEnabled: true,
      createdBy: "owner",
    });
    expect(events.at(-1)).toEqual({ type: "thread.link.updated", link });

    // Re-attaching with same PR (even different casing) updates in place without duplicating.
    clock.advance(1000);
    const second = c.attachThreadLink({
      threadId: thread.id,
      kind: "github_pr",
      externalId: "acme/api#5307",
      meta: { ciStatus: "passed" },
    });
    expect(second.created).toBe(false);
    expect(second.link.id).toBe(link.id);
    expect(second.link.meta).toEqual({ repo: "Acme/Api", number: 5307, ciStatus: "passed" });

    // Arbitrary custom snake_case / colon / dash kinds work identically at the data level.
    const custom = c.attachThreadLink({
      threadId: thread.id,
      kind: "pagerduty:incident",
      externalId: "INC-902",
      title: "High error rate",
      status: "triggered",
      meta: { service: "checkout" },
    });
    expect(custom.created).toBe(true);
    expect(c.listThreadLinks({ threadId: thread.id })).toHaveLength(2);

    // Update merges meta by default, replaces with mergeMeta: false, and clears nullable fields with null.
    const updated = await dispatchRpc(handlers, {
      id: "2",
      method: "threads.links.update",
      params: { id: link.id, status: "merged", watchEnabled: false, meta: { merged: true } },
    });
    expect(updated.ok).toBe(true);
    expect((updated as { result: { link: ThreadLink } }).result.link).toMatchObject({
      status: "merged",
      watchEnabled: false,
      meta: { repo: "Acme/Api", number: 5307, ciStatus: "passed", merged: true },
    });
    const replaced = c.updateThreadLink(link.id, { status: null, url: null, meta: { fresh: 1 }, mergeMeta: false });
    expect(replaced.status).toBeUndefined();
    expect(replaced.url).toBeUndefined();
    expect(replaced.meta).toEqual({ fresh: 1 });

    // Soft-remove hides from default list/get, emits thread.link.removed, and stays visible with includeRemoved.
    events.length = 0;
    const removed = await dispatchRpc(handlers, { id: "3", method: "threads.links.remove", params: { id: link.id } });
    expect(removed.ok).toBe(true);
    expect(c.getThreadLink(link.id)).toBeUndefined();
    expect(c.getThreadLink(link.id, { includeRemoved: true })?.removedAt).toBeDefined();
    expect(c.listThreadLinks({ threadId: thread.id }).map((l) => l.id)).toEqual([custom.link.id]);
    expect(c.listThreadLinks({ threadId: thread.id, includeRemoved: true })).toHaveLength(2);
    expect(events).toEqual([{ type: "thread.link.removed", linkId: link.id, threadId: thread.id }]);

    // Re-attaching the soft-deleted link restores the same id and re-enables watching by default.
    clock.advance(1000);
    const restored = c.attachThreadLink({
      threadId: thread.id,
      kind: "github_pr",
      externalId: "Acme/Api#5307",
      status: "open",
    });
    expect(restored.created).toBe(true);
    expect(restored.link.id).toBe(link.id);
    expect(restored.link.removedAt).toBeUndefined();
    expect(restored.link.watchEnabled).toBe(true);
    expect(restored.link.status).toBe("open");

    // Attaching to unknown thread fails with not_found.
    const bad = await dispatchRpc(handlers, {
      id: "4",
      method: "threads.links.attach",
      params: { threadId: newId("thread"), kind: "url", externalId: "https://example.com" },
    });
    expect(bad).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  test("list({ taskId }) returns union across a task's threads, and findWatchedByKind filters inactive / archived", () => {
    const c = makeCore({ seedDefaults: true });
    const task = c.createTask({ title: "Ship PR" });
    const taskThread = c.threads.ensureTaskThread(task.id);
    const side = c.createThread({ title: "Side chat", taskId: task.id });
    const archivedThread = c.createThread({ title: "Old chat" });

    const pr1 = c.attachThreadLink({ threadId: taskThread.id, kind: "github_pr", externalId: "acme/api#10" }).link;
    const pr2 = c.attachThreadLink({ threadId: side.id, kind: "slack_thread", externalId: "C123:1700.1" }).link;
    const muted = c.attachThreadLink({ threadId: side.id, kind: "github_pr", externalId: "acme/api#11", watchEnabled: false }).link;
    c.attachThreadLink({ threadId: archivedThread.id, kind: "github_pr", externalId: "acme/api#10" });
    c.archiveThread(archivedThread.id);

    expect(c.listThreadLinks({ taskId: task.id }).map((l) => l.id).sort()).toEqual([pr1.id, pr2.id, muted.id].sort());
    expect(c.listThreadLinks({ taskId: task.id, watchEnabled: true }).map((l) => l.id).sort()).toEqual([pr1.id, pr2.id].sort());

    // findWatchedByKind skips watchEnabled=false and archived threads, and matches github_pr case-insensitively.
    expect(c.threadLinks.findWatchedByKind("github_pr").map((l) => l.id)).toEqual([pr1.id]);
    expect(c.threadLinks.findWatchedByKind("github_pr", "ACME/API#10").map((l) => l.id)).toEqual([pr1.id]);
    expect(c.threadLinks.findWatchedByKind("slack_thread", "C123:1700.1").map((l) => l.id)).toEqual([pr2.id]);
    expect(c.threadLinks.findWatchedByKind("slack_thread", "c123:1700.1")).toEqual([]);
  });

  test("pod-local watch state bounds seen_ids_json to 200, hydrates ThreadLink, and writes zero op_log rows", () => {
    const clock = testClock();
    const c = makeCore({ seedDefaults: true, clock: clock.clock });
    const thread = c.createThread({ title: "PR chat" });
    const { link } = c.attachThreadLink({ threadId: thread.id, kind: "github_pr", externalId: "acme/api#99" });

    expect(c.threadLinks.getWatchState(link.id)).toEqual({ linkId: link.id, seenIds: [] });
    expect(c.threadLinks.hasSeen(link.id, "ic:1")).toBe(false);

    const opsBefore = c.oplog.count();
    const keys = Array.from({ length: 230 }, (_, i) => `ic:${i + 1}`);
    const state = c.threadLinks.markSeen(link.id, keys, { cursor: "2026-12-26T12:05:00.000Z", lastError: "rate limited" });
    expect(c.oplog.count()).toBe(opsBefore);
    expect(state.seenIds).toHaveLength(MAX_THREAD_LINK_SEEN_IDS);
    expect(state.seenIds[0]).toBe("ic:31");
    expect(state.seenIds.at(-1)).toBe("ic:230");
    expect(c.threadLinks.hasSeen(link.id, "ic:1")).toBe(false);
    expect(c.threadLinks.hasSeen(link.id, "ic:230")).toBe(true);

    // Hydrated onto ThreadLink reads.
    const hydrated = c.getThreadLink(link.id)!;
    expect(hydrated.cursor).toBe("2026-12-26T12:05:00.000Z");
    expect(hydrated.lastError).toBe("rate limited");
    expect(hydrated.lastCheckedAt).toBe(clock.iso());

    // Clearing error with null preserves seenIds and cursor.
    clock.advance(5000);
    const cleared = c.threadLinks.markSeen(link.id, ["ic:230", "rv:1"], { lastError: null });
    expect(cleared.lastError).toBeUndefined();
    expect(cleared.cursor).toBe("2026-12-26T12:05:00.000Z");
    expect(cleared.seenIds).toHaveLength(MAX_THREAD_LINK_SEEN_IDS);
    expect(cleared.seenIds.at(-1)).toBe("rv:1");
    expect(c.oplog.count()).toBe(opsBefore);
  });

  test("thread_links replicates via op-log with live events (no needsReload), while watch state stays pod-local", () => {
    const a = makeCore({ seedDefaults: true });
    const b = makeCore({ seedDefaults: true });
    const thread = a.createThread({ title: "Shared PR chat" });
    syncPair(a, b);

    const eventsOnB: HelmStreamEvent[] = [];
    b.subscribe((e) => eventsOnB.push(e));

    const { link } = a.attachThreadLink({
      threadId: thread.id,
      kind: "github_pr",
      externalId: "acme/api#7",
      url: "https://github.com/acme/api/pull/7",
      title: "Initial",
      status: "open",
    });
    a.threadLinks.markSeen(link.id, ["ic:100"], { cursor: "2026-12-26T10:00:00.000Z" });

    const r1 = b.applyRemoteOps(a.exportOpsSince(b.getSyncCursor()));
    expect(r1.rejected).toEqual([]);
    expect(r1.needsReload).toBeUndefined();
    expect(eventsOnB).toEqual([{ type: "thread.link.updated", link: b.getThreadLink(link.id)! }]);
    // Watch state is pod-local: B did not receive A's cursor or seenIds.
    expect(b.threadLinks.getWatchState(link.id)).toEqual({ linkId: link.id, seenIds: [] });

    // Soft-delete replicates and emits thread.link.removed without forcing reload.
    eventsOnB.length = 0;
    a.removeThreadLink(link.id);
    const r2 = b.applyRemoteOps(a.exportOpsSince(b.getSyncCursor()));
    expect(r2.rejected).toEqual([]);
    expect(r2.needsReload).toBeUndefined();
    expect(eventsOnB).toEqual([{ type: "thread.link.removed", linkId: link.id, threadId: thread.id }]);
    expect(b.getThreadLink(link.id)).toBeUndefined();
    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));

    // Read-only SQL allowlist includes thread_links.
    const sqlRes = a.memory.queryReadOnlySql("SELECT id, kind, external_id FROM thread_links");
    expect(sqlRes.rows).toEqual([{ id: link.id, kind: "github_pr", external_id: "acme/api#7" }]);
  });
});
