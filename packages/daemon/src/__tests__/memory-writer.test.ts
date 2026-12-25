import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import { DEFAULT_MAIN_AGENT_ID, type Thread } from "@helm/protocol";
import type { CompleteInput, CompleteResult } from "../agents/runtime";
import {
  filterNoise,
  isNoise,
  MEMORY_WRITER_MAX_CANDIDATES,
  MEMORY_WRITER_MAX_ITEMS,
  MEMORY_WRITER_MAX_WAIT_MS,
  MemoryWriter,
  MemoryWriterPlanSchema,
  selectCandidates,
  validateMemoryPlan,
  type MemoryWriterPlan,
  type WriterItem,
} from "../memory/writer";
import { silentLogger } from "../util/log";
import { cleanupDirs, startDaemon, until } from "./helpers";

const work = mkdtempSync(join(tmpdir(), "helm-memory-writer-"));
const EMPTY_BIN = join(work, "empty-bin");
mkdirSync(EMPTY_BIN, { recursive: true });
afterAll(() => {
  cleanupDirs();
  rmSync(work, { recursive: true, force: true });
});

type Planner = (input: CompleteInput<unknown>, call: number) => MemoryWriterPlan | Promise<MemoryWriterPlan> | Error;

function harness(
  planner: Planner,
  settleMs = 20,
  maxWaitMs?: number,
  resolveSlackUsers?: (ids: readonly string[], teamId?: string) => Promise<Map<string, string>>,
) {
  const core = new HelmCore({ seedDefaults: true });
  const calls: CompleteInput<unknown>[] = [];
  const complete = async <T,>(input: CompleteInput<T>): Promise<CompleteResult<T>> => {
    calls.push(input as CompleteInput<unknown>);
    const out = await planner(input as CompleteInput<unknown>, calls.length - 1);
    if (out instanceof Error) throw out;
    const json = MemoryWriterPlanSchema.parse(out) as T;
    return { text: JSON.stringify(out), json, runId: "run_x" as never, threadId: "thr_x", backend: "cloud", harness: "test", model: "fast" };
  };
  const writer = new MemoryWriter({ core, complete, logger: silentLogger, settleMs, maxWaitMs, resolveSlackUsers });
  const role = core.roles.list()[0]!;
  const thread = (title = "Chat", extra: Partial<Parameters<HelmCore["createThread"]>[0]> = {}): Thread =>
    core.createThread({ roleId: role.id, title, kind: "side_chat", ...extra });
  const say = (threadId: string, content: string, authorType: "owner" | "agent" = "owner") =>
    core.replyToThread(threadId, { content, authorType, authorId: authorType === "owner" ? "owner" : role.id, authorName: authorType === "owner" ? "Owner" : role.name });
  return { core, writer, calls, thread, say, role, done: () => (writer.stop(), core.close()) };
}

const create = (title: string, summary: string, items = [1], extra: Partial<MemoryWriterPlan["operations"][number]> = {}): MemoryWriterPlan => ({
  decision: "remember",
  reason: "",
  operations: [{ action: "create", title, summary, items, justification: "", associations: [], links: [], ...extra }],
});

describe("noise filter", () => {
  test("drops empty / ack / emoji chatter, keeps substance", () => {
    for (const t of ["", "  ", "ok", "Okay!", "thanks", "Thank you so much!!", "lol", "👍", "k", "got it.", "heartbeat", "[heartbeat] 12:00", "LGTM"]) expect(isNoise(t)).toBe(true);
    for (const t of ["Never deploy on Fridays", "ok, ship it to staging tomorrow", "Thanks — also Alice owns billing now"]) expect(isNoise(t)).toBe(false);
    const items: WriterItem[] = ["ok", "Alice owns billing"].map((text, i) => ({ kind: "thread_message", id: `m${i}`, author: "Owner", text, occurredAt: "2026-01-01T00:00:00.000Z" }));
    expect(filterNoise(items).map((i) => i.text)).toEqual(["Alice owns billing"]);
  });

  test("an all-noise batch makes no model call and advances the cursor", async () => {
    const h = harness(() => create("x", "y"));
    try {
      const th = h.thread();
      h.say(th.id, "ok");
      const last = h.say(th.id, "Thanks!", "agent");
      expect(await h.writer.flushThread(th.id)).toEqual({ status: "noise" });
      expect(h.calls).toHaveLength(0);
      expect(h.writer.cursor(th.id)?.lastMessageId).toBe(last.id);
      expect(await h.writer.flushThread(th.id)).toEqual({ status: "empty" });
    } finally {
      h.done();
    }
  });
});

describe("planner call + apply", () => {
  test("calls AgentRuntime.complete({ purpose: memory_writer, model: fast, schema }) and applies a create atomically", async () => {
    const h = harness(() => create("Friday deploys", "Never deploy on Fridays (thin on-call)", [1], { associations: [{ entityType: "person", entityId: "owner", state: "confirmed" }] }));
    try {
      const project = h.core.createProject({ name: "Platform" });
      const task = h.core.createTask({ title: "Deploy policy", projectId: project.id });
      const th = h.thread("Deploy chat", { taskId: task.id });
      const m1 = h.say(th.id, "Never deploy on Fridays, the on-call team is thin.");
      h.say(th.id, "Noted.", "agent");
      const rev = h.core.memory.memoryRev;
      const out = await h.writer.flushThread(th.id);
      expect(out.status).toBe("applied");
      expect(h.calls).toHaveLength(1);
      const call = h.calls[0]!;
      expect(call).toMatchObject({ purpose: "memory_writer", model: "fast" });
      expect(call.schema).toBe(MemoryWriterPlanSchema);
      expect(call.user).toContain("[1]");
      expect(call.user).toContain("Never deploy on Fridays");
      expect(call.user).not.toContain("Noted."); // noise dropped before the model sees it
      const [matter] = h.core.matters.list().items;
      expect(matter).toMatchObject({ title: "Friday deploys", summary: "Never deploy on Fridays (thin on-call)" });
      const assoc = matter!.associations.map((a) => `${a.entityType}:${a.entityId}:${a.state}:${a.origin}`).sort();
      expect(assoc).toEqual([
        `person:owner:confirmed:model_inference`,
        `project:${project.id}:confirmed:source_fact`,
        `task:${task.id}:confirmed:source_fact`,
        `thread:${th.id}:confirmed:source_fact`,
      ].sort());
      const detail = h.core.matters.require(matter!.id);
      expect(detail.events[0]).toMatchObject({ sourceKind: "thread_message", sourceKey: m1.id });
      expect(detail.events[0]?.body).toContain("Never deploy on Fridays");
      expect(h.core.memory.memoryRev).toBe(rev + 1);
      // Cursor moved past the whole batch (noise included).
      expect(await h.writer.flushThread(th.id)).toEqual({ status: "empty" });
    } finally {
      h.done();
    }
  });

  test("ignore decisions write nothing; unavailable backends keep the cursor for a retry", async () => {
    let mode: "ignore" | "unavailable" = "unavailable";
    const h = harness(() =>
      mode === "ignore" ? { decision: "ignore", reason: "small talk", operations: [] } : Object.assign(new Error("no backend"), { reason: "unavailable" }),
    );
    try {
      const th = h.thread();
      h.say(th.id, "The weather in Lisbon was lovely today");
      expect((await h.writer.flushThread(th.id)).status).toBe("unavailable");
      expect(h.writer.cursor(th.id)).toBeUndefined();
      mode = "ignore";
      expect(await h.writer.flushThread(th.id)).toEqual({ status: "ignored", detail: "small talk" });
      expect(h.writer.cursor(th.id)).toBeDefined();
      expect(h.core.matters.list().items).toEqual([]);
    } finally {
      h.done();
    }
  });
});

describe("candidate selector", () => {
  test("at most 10, thread / project associations first, then search hits, then recency", async () => {
    const h = harness(() => create("x", "y"));
    try {
      const th = h.thread();
      const other = h.thread("Other");
      // 12 Matters tied to this thread (older) and 12 unrelated newer ones.
      const tied = Array.from({ length: 12 }, (_, i) =>
        h.core.matters.create({ title: `Tied ${i}`, evidence: { sourceKind: "user_ui", body: `t${i}`, occurredAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z` }, associations: [{ entityType: "thread", entityId: th.id }] }),
      );
      for (let i = 0; i < 12; i++) h.core.matters.create({ title: `Fresh ${i}`, evidence: { sourceKind: "user_ui", body: `f${i}`, occurredAt: `2026-06-01T00:00:${String(i).padStart(2, "0")}.000Z` }, associations: [{ entityType: "thread", entityId: other.id }] });
      const set = await selectCandidates(h.core, { items: [{ kind: "thread_message", id: "m", author: "o", text: "anything", occurredAt: "2026-06-02T00:00:00.000Z" }], thread: th, sourceFacts: [{ entityType: "thread", entityId: th.id }] });
      expect(set.size).toBe(MEMORY_WRITER_MAX_CANDIDATES);
      expect([...set.values()].every((c) => c.matter.title.startsWith("Tied"))).toBe(true);
      // Newest tied ones first, lockVersion frozen.
      expect([...set.keys()][0]).toBe(tied[11]!.id);
      expect([...set.values()][0]!.lockVersion).toBe(0);

      // A search hit outranks plain recency when there are free slots.
      const lone = h.thread("Lone");
      const vendor = h.core.matters.create({ title: "S2B vendor portal", summary: "Vendors are paid in S2B", evidence: { sourceKind: "user_ui", body: "s2b", occurredAt: "2025-01-01T00:00:00.000Z" } });
      const hits = await selectCandidates(h.core, { items: [{ kind: "thread_message", id: "m", author: "o", text: "pay the vendor in S2B", occurredAt: "2026-06-02T00:00:00.000Z" }], thread: lone, sourceFacts: [{ entityType: "thread", entityId: lone.id }] });
      expect([...hits.keys()][0]).toBe(vendor.id);
      expect(hits.size).toBeLessThanOrEqual(MEMORY_WRITER_MAX_CANDIDATES);
    } finally {
      h.done();
    }
  });
});

describe("PlanValidator", () => {
  test("rejects hallucinated ids and illegal operations", () => {
    const core = new HelmCore();
    try {
      const real = core.matters.create({ title: "Real", evidence: { sourceKind: "user_ui", body: "r" } });
      const readSet = new Map([[real.id as string, { lockVersion: real.lockVersion, matter: real }]]);
      const op = (o: Partial<MemoryWriterPlan["operations"][number]>) => ({ action: "append" as const, items: [1], justification: "", associations: [], links: [], ...o });
      const errors = (plan: MemoryWriterPlan, n = 2) => {
        const r = validateMemoryPlan(core, plan, readSet, n);
        return r.ok ? [] : r.errors;
      };
      expect(errors({ decision: "remember", reason: "", operations: [op({ matterId: real.id })] })).toEqual([]);
      expect(errors({ decision: "remember", reason: "", operations: [op({ matterId: "mtr_01J0000000000000000000HALL" })] })[0]).toContain("unknown candidate");
      expect(errors({ decision: "remember", reason: "", operations: [op({ matterId: real.id }), op({ matterId: real.id })] })[0]).toContain("appended twice");
      expect(errors({ decision: "remember", reason: "", operations: [op({ action: "create", title: "t" })] })[0]).toContain("summary");
      expect(errors({ decision: "remember", reason: "", operations: [op({ action: "create", title: "t", summary: "s", matterId: real.id })] })[0]).toContain("must not name");
      expect(errors({ decision: "remember", reason: "", operations: [op({ matterId: real.id, items: [3] })] })[0]).toContain("out of range");
      expect(errors({ decision: "remember", reason: "", operations: [op({ matterId: real.id, links: [{ matterId: "mtr_nope", kind: "related", justification: "" }] })] })[0]).toContain("link to unknown");
      expect(errors({ decision: "remember", reason: "", operations: [op({ matterId: real.id, associations: [{ entityType: "project", entityId: "prj_01J00000000000000000000000", state: "confirmed" }] })] })[0]).toContain("unknown project");
      expect(errors({ decision: "remember", reason: "", operations: [op({ matterId: real.id, associations: [{ entityType: "Bad Type", entityId: "x", state: "tentative" }] })] })[0]).toContain("bad entityType");
      expect(errors({ decision: "remember", reason: "", operations: [] })[0]).toContain("at least one");
      expect(errors({ decision: "ignore", reason: "", operations: [op({ matterId: real.id })] })[0]).toContain("must not carry");
    } finally {
      core.close();
    }
  });

  test("an invalid plan writes nothing and advances the cursor (never nags)", async () => {
    const h = harness(() => ({ decision: "remember", reason: "", operations: [{ action: "append", matterId: "mtr_01J0000000000000000000HALL", items: [1], justification: "", associations: [], links: [] }] }));
    try {
      const th = h.thread();
      h.say(th.id, "Alice now owns the billing service");
      const ops = h.core.oplog.count();
      const out = await h.writer.flushThread(th.id);
      expect(out.status).toBe("invalid");
      expect(h.core.oplog.count()).toBe(ops);
      expect(h.writer.cursor(th.id)).toBeDefined();
      expect(h.core.listThreadMessages(th.id).items).toHaveLength(1);
    } finally {
      h.done();
    }
  });
});

describe("atomic applier", () => {
  test("a stale lockVersion rolls back the whole plan and keeps the cursor for a retry", async () => {
    let target = "";
    let first = true;
    const h = harness(async (input) => {
      if (first) {
        first = false;
        // The Matter changes while the planner is thinking (e.g. the owner edits it).
        const m = h.core.matters.getMatter(target)!;
        h.core.matters.update({ id: target, expectedLockVersion: m.lockVersion, summary: "edited meanwhile" });
      }
      expect(input.user).toContain(target);
      return {
        decision: "remember",
        reason: "",
        operations: [
          { action: "create", title: "New thing", summary: "Brand new", items: [1], justification: "", associations: [], links: [] },
          { action: "append", matterId: target, items: [1], justification: "", associations: [], links: [] },
        ],
      };
    });
    try {
      const th = h.thread();
      target = h.core.matters.create({ title: "Billing owner", summary: "Bob owns billing", evidence: { sourceKind: "user_ui", body: "Bob" }, associations: [{ entityType: "thread", entityId: th.id }] }).id;
      h.say(th.id, "Alice now owns the billing service");
      const ops = h.core.oplog.count();
      const out = await h.writer.flushThread(th.id);
      expect(out.status).toBe("stale");
      // Only the concurrent edit's op landed; the plan's create was rolled back.
      expect(h.core.oplog.count()).toBe(ops + 1);
      expect(h.core.matters.list().items.map((m) => m.title)).toEqual(["Billing owner"]);
      expect(h.writer.cursor(th.id)).toBeUndefined();
      // Retry with fresh candidates succeeds.
      const again = await h.writer.flushThread(th.id);
      expect(again.status).toBe("applied");
      expect(h.core.matters.require(target).eventCount).toBe(2);
      expect(h.core.matters.list().items.map((m) => m.title).sort()).toEqual(["Billing owner", "New thing"]);
    } finally {
      h.done();
    }
  });
});

describe("debounce, cursor, events", () => {
  test("per-thread settle timer coalesces bursts; cursor makes later passes incremental", async () => {
    const h = harness(() => create("Standup time", "Standup moved to 10:30"), 40);
    try {
      h.writer.start();
      const th = h.thread();
      h.say(th.id, "Standup moves to 10:30 from next week");
      h.writer.schedule(th.id);
      h.writer.schedule(th.id);
      h.writer.schedule(th.id);
      expect(h.writer.pending()).toEqual([th.id]);
      await until(() => h.core.matters.list().items.length === 1, 2000);
      expect(h.calls).toHaveLength(1);
      expect(h.writer.pending()).toEqual([]);

      h.say(th.id, "Also: retro is on Fridays at 4pm");
      await h.writer.flushThread(th.id);
      expect(h.calls).toHaveLength(2);
      expect(h.calls[1]!.user).toContain("retro is on Fridays");
      expect(h.calls[1]!.user).not.toContain("Standup moves");
    } finally {
      h.done();
    }
  });

  test("a pass never loads the full transcript; exactly one chunk does not reschedule, one message more does", async () => {
    const h = harness(() => create("Rollout", "Rollout details", [1]), 60_000);
    try {
      h.core.threads.transcript = () => {
        throw new Error("loaded the full transcript");
      };
      for (const extra of [0, 1]) {
        const th = h.thread();
        for (let i = 1; i <= MEMORY_WRITER_MAX_ITEMS + extra; i++) h.say(th.id, `Important detail number ${i} about the rollout.`);
        expect((await h.writer.flushThread(th.id)).status).toBe("applied");
        expect(h.writer.pending()).toEqual(extra ? [th.id] : []);
      }
    } finally {
      h.done();
    }
  });

  test("a cursor whose message is gone continues with greater ids", async () => {
    const h = harness(() => create("Rollout", "Rollout details", [1]), 60_000);
    try {
      const th = h.thread();
      h.say(th.id, "The first detail about the rollout.");
      const gone = h.say(th.id, "The second detail about the rollout.");
      await h.writer.flushThread(th.id);
      expect(h.writer.cursor(th.id)?.lastMessageId).toBe(gone.id);
      h.core.db.run("DELETE FROM thread_messages WHERE id = ?", gone.id);
      h.say(th.id, "The third detail about the rollout.");
      await h.writer.flushThread(th.id);
      expect(h.calls[1]!.user).toContain("third detail");
      expect(h.calls[1]!.user).not.toContain("first detail");
    } finally {
      h.done();
    }
  });

  test("inbound events become event evidence; system_internal threads are ignored", async () => {
    const h = harness(() => create("Acme escalation", "Acme reported checkout failures", [1]));
    try {
      h.writer.start();
      const r = h.core.ingestEvent({ source: "slack", connectorId: "conn_01J00000000000000000000000" as never, dedupeKey: "e1", actorName: "Dana", channelOrRepo: "#support", summary: "Acme says checkout fails for EU cards" });
      expect(h.writer.pending()).toContain("events");
      const out = await h.writer.flushEvents();
      expect(out.status).toBe("applied");
      const [m] = h.core.matters.list().items;
      const ev = h.core.matters.require(m!.id).events[0]!;
      expect(ev).toMatchObject({ sourceKind: "event", sourceKey: r.event.id });
      expect(h.core.matters.hasEvidence("event", r.event.id)).toBe(true);

      const hidden = h.core.createThread({ roleId: h.role.id, kind: "system_internal", title: "internal:memory_writer" });
      h.say(hidden.id, "Never deploy on Fridays");
      expect(await h.writer.flushThread(hidden.id)).toEqual({ status: "empty" });
      expect(h.calls).toHaveLength(1);
    } finally {
      h.done();
    }
  });

  test("5-minute max-wait throttle flushes continuous chats even when the 30s settle timer keeps resetting", async () => {
    expect(MEMORY_WRITER_MAX_WAIT_MS).toBe(5 * 60_000);
    const h = harness(() => create("Ongoing project", "Active chat flushed by max-wait throttle", [1]), 80, 120);
    try {
      const th = h.thread();
      h.say(th.id, "We are migrating billing to Stripe v2 next week.");
      // Keep resetting the 80ms settle timer every 30ms; max-wait (120ms) must still flush.
      const keepBusy = setInterval(() => h.writer.schedule(th.id), 30);
      try {
        h.writer.schedule(th.id);
        await until(() => h.calls.length === 1, 1000);
        expect(h.core.matters.list().items).toHaveLength(1);
      } finally {
        clearInterval(keepBusy);
      }
    } finally {
      h.done();
    }
  });

  test("owner messages arm the max-wait throttle and batches >40 messages chunk without dropping any", async () => {
    const h = harness((_req, call) => create(`Chunk ${call + 1}`, `Processed chunk ${call + 1}`, [1]), 500, 60);
    try {
      h.writer.start();
      const th = h.thread();
      for (let i = 1; i <= MEMORY_WRITER_MAX_ITEMS + 5; i++) {
        h.say(th.id, `Important detail number ${i} about the rollout.`);
      }
      expect(h.writer.pending()).toContain(th.id);
      await until(() => h.calls.length === 1, 1000);
      // Chunk 1 processed the first 40 items and rescheduled the remaining 5.
      expect(h.calls[0]!.user).toContain("Important detail number 1 ");
      expect(h.calls[0]!.user).toContain(`Important detail number ${MEMORY_WRITER_MAX_ITEMS} `);
      expect(h.calls[0]!.user).not.toContain(`Important detail number ${MEMORY_WRITER_MAX_ITEMS + 1} `);
      const out2 = await h.writer.flushThread(th.id);
      expect(out2.status).toBe("applied");
      expect(h.calls[1]!.user).toContain(`Important detail number ${MEMORY_WRITER_MAX_ITEMS + 5} `);
      expect(await h.writer.flushThread(th.id)).toEqual({ status: "empty" });
    } finally {
      h.done();
    }
  });

  test("inbound Slack events label teammate vs owner, resolve Slack user IDs, and strip hallucinated person:owner on non-owner events", async () => {
    const h = harness(
      () => create("Teammate knee injections", "Daniel will miss morning meeting", [1], {
        associations: [
          { entityType: "person", entityId: "owner", state: "confirmed" },
          { entityType: "person", entityId: "daniel", state: "confirmed" },
        ],
      }),
      20,
      undefined,
      async (ids) => new Map(ids.map((id) => [id, id === "U09E7BBFRRD" ? "Daniel" : id === "U07MYV0TB0V" ? "Sudhanshu" : id])),
    );
    try {
      h.writer.start();
      const { connector: conn } = h.core.events.upsertConnector({ connector: { kind: "slack", name: "Slack", enabled: true, config: {} } });
      h.core.ingestEvent({
        source: "slack",
        connectorId: conn.id,
        dedupeKey: "C07URNKP9GW:1797519000.1",
        actorId: "U09E7BBFRRD",
        actorName: "U09E7BBFRRD",
        isOwner: false,
        channelOrRepo: "C07URNKP9GW",
        summary: "<@U07MYV0TB0V> I'm getting 2/3 round of knee injections right now will likely miss morning meeting today.",
        payload: { team: "T01DZ9UR2KW" },
      });
      const out = await h.writer.flushEvents();
      expect(out.status).toBe("applied");
      expect(h.calls[0]!.system).toContain("NEVER attribute their words");
      expect(h.calls[0]!.user).toContain("Daniel (teammate, NOT owner, slack C07URNKP9GW): @Sudhanshu I'm getting 2/3 round of knee injections");
      const [matter] = h.core.matters.list().items;
      expect(matter!.associations.some((a) => a.entityType === "person" && a.entityId === "owner")).toBe(false);
      expect(matter!.associations.some((a) => a.entityType === "person" && a.entityId === "daniel")).toBe(true);
    } finally {
      h.done();
    }
  });
});

describe("daemon wiring", () => {
  test("a finished foreground run is distilled by the writer through AgentRuntime.complete on a hidden thread", async () => {
    const t = await startDaemon({
      env: { PATH: EMPTY_BIN, HOME: join(work, "nohome"), ANTHROPIC_API_KEY: "test-key" },
      memoryWriterSettleMs: 30,
      script: (req) =>
        req.system.includes("background memory writer")
          ? { text: JSON.stringify(create("Friday deploys", "Never deploy on Fridays")) }
          : { text: "Noted." },
    });
    try {
      const { runId, threadId } = t.daemon.runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "Never deploy on Fridays, on-call is thin." });
      await t.daemon.runtime.waitForRun(runId);
      await until(() => t.daemon.core.matters.list().items.length === 1, 3000);
      const [m] = t.daemon.core.matters.list().items;
      expect(m).toMatchObject({ title: "Friday deploys" });
      expect(m!.associations.some((a) => a.entityType === "thread" && a.entityId === threadId)).toBe(true);
      // The planner ran as a real AgentRun on a hidden system_internal thread, tool-less.
      const writerReq = t.llm.requests.find((r) => r.system.includes("background memory writer"))!;
      expect(writerReq.tools).toEqual([]);
      expect(writerReq.responseFormat?.name).toBe("memory_writer");
      const hidden = t.daemon.core.listThreads({ kind: "system_internal" }).items.find((x) => x.title === "internal:memory_writer");
      expect(hidden).toBeDefined();
      expect(t.daemon.core.listRuns({ threadId: hidden!.id }).items[0]?.status).toBe("completed");
      // The hidden run did not re-trigger the writer.
      expect(t.daemon.memoryWriter.pending()).toEqual([]);
    } finally {
      await t.stop();
    }
  });
});

describe("memory_search / memory_remember tools", () => {
  test("remember writes explicit_remember evidence immediately (bumping memoryRev); search returns hits with capped event windows", async () => {
    const t = await startDaemon();
    try {
      const call = (name: string, args: Record<string, unknown>) => t.rpc("tools.call", { name, arguments: args, asRole: DEFAULT_MAIN_AGENT_ID });
      const rev = t.daemon.core.memory.memoryRev;
      const made = await call("memory_remember", { text: "I prefer window seats on flights", title: "Seat preference", summary: "Prefers window seats" });
      expect(made.error ?? made.status).toBe("ok");
      expect(made.output.matter).toMatchObject({ title: "Seat preference", summary: "Prefers window seats", created: true });
      expect(t.daemon.core.memory.memoryRev).toBeGreaterThan(rev);
      const id = made.output.matter.id;
      const appended = await call("memory_remember", { text: "Except on overnight flights: aisle", matterId: id });
      expect(appended.output.matter).toMatchObject({ id, created: false, lockVersion: 1 });
      const detail = t.daemon.core.matters.require(id);
      expect(detail.events.map((e) => e.sourceKind)).toEqual(["explicit_remember", "explicit_remember"]);
      // No decision parked: remembering is a low-risk write.
      expect(t.daemon.core.listDecisions({}).items).toHaveLength(0);

      for (let i = 0; i < 14; i++) t.daemon.core.matters.append({ matterId: id, evidence: { sourceKind: "user_ui", body: `note ${i} ${"y".repeat(900)}` } });
      const found = await call("memory_search", { query: "window seat" });
      expect(found.status).toBe("ok");
      const [hit] = found.output.matters;
      expect(hit).toMatchObject({ id, title: "Seat preference", summary: "Prefers window seats", omittedEvents: 4 });
      expect(hit.events).toHaveLength(12);
      expect(Math.max(...hit.events.map((e: { body: string }) => e.body.length))).toBeLessThanOrEqual(600);
      expect((await call("memory_remember", { text: "x", matterId: "mtr_01J0000000000000000000HALL" })).status).toBe("error");
    } finally {
      await t.stop();
    }
  });
});
