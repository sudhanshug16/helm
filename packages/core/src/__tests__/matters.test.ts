import { describe, expect, test } from "bun:test";
import { RpcMethods, type HelmStreamEvent } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";

const at = (min: number) => new Date(Date.parse("2026-03-01T00:00:00.000Z") + min * 60_000).toISOString();
const ev = (body: string, minute?: number) => ({ sourceKind: "user_ui" as const, body, ...(minute !== undefined ? { occurredAt: at(minute) } : {}) });

describe("MatterStore CRUD", () => {
  test("create / append / update / archive with immutable evidence and lockVersion", () => {
    const core = new HelmCore();
    try {
      const events: HelmStreamEvent[] = [];
      core.subscribe((e) => events.push(e));
      const m = core.matters.create({ title: "  Vendor payments  ", summary: "Pay vendors via S2B\nportal", evidence: ev("Use S2B for vendors", 5) });
      expect(m).toMatchObject({ title: "Vendor payments", summary: "Pay vendors via S2B portal", lockVersion: 0, eventCount: 1, firstOccurredAt: at(5), lastOccurredAt: at(5) });
      expect(m.events).toMatchObject([{ body: "Use S2B for vendors", sourceKind: "user_ui", decision: "remember", action: "create", role: "primary" }]);

      const a = core.matters.append({ matterId: m.id, expectedLockVersion: 0, evidence: ev("Earlier mention", 1), summary: "Pay vendors in S2B" });
      expect(a).toMatchObject({ lockVersion: 1, searchRevision: 1, summary: "Pay vendors in S2B", firstOccurredAt: at(1), lastOccurredAt: at(5), eventCount: 2 });
      expect(a.events.map((e) => [e.body, e.action])).toEqual([["Earlier mention", "append"], ["Use S2B for vendors", "create"]]);

      // Stale lock → conflict, nothing written.
      expect(() => core.matters.append({ matterId: m.id, expectedLockVersion: 0, evidence: ev("stale") })).toThrow("expected lockVersion 0, current 1");
      expect(() => core.matters.update({ id: m.id, expectedLockVersion: 0, title: "x" })).toThrow(/lockVersion/);
      expect(core.matters.require(m.id).eventCount).toBe(2);

      const u = core.matters.update({ id: m.id, expectedLockVersion: 1, title: "S2B vendor payments" });
      expect(u).toMatchObject({ title: "S2B vendor payments", lockVersion: 2 });
      const noted = core.matters.update({ id: m.id, expectedLockVersion: 2, note: ev("Owner note", 9) });
      expect(noted).toMatchObject({ lockVersion: 3, lastOccurredAt: at(9), eventCount: 3 });

      const archived = core.matters.archive({ id: m.id });
      expect(archived.archivedAt).toBeString();
      expect(core.matters.list().items).toHaveLength(0);
      expect(core.matters.list({ includeArchived: true }).items).toHaveLength(1);
      expect(core.matters.archive({ id: m.id, archived: false }).archivedAt).toBeUndefined();

      // Evidence rows are append-only ops.
      const kinds = core.db.all<{ kind: string }>(
        "SELECT kind FROM op_log WHERE json_extract(payload_json, '$.table') IN ('matter_events', 'matter_event_links')",
      );
      expect(kinds.every((k) => k.kind === "append")).toBe(true);
      expect(events.filter((e) => e.type === "memory.matter.updated").length).toBeGreaterThanOrEqual(6);
      expect(() => core.matters.create({ title: "  ", evidence: ev("x") })).toThrow("title");
      expect(() => core.matters.create({ title: "x", evidence: ev("   ") })).toThrow("body");
    } finally {
      core.close();
    }
  });

  test("associations soft-end and upgrade; links retract; batch is atomic", () => {
    const core = new HelmCore();
    try {
      const a = core.matters.create({ title: "A", evidence: ev("a") });
      const b = core.matters.create({ title: "B", evidence: ev("b") });
      const tentative = core.matters.associate(a.id, { entityType: "person", entityId: "alice", state: "tentative", origin: "model_inference" });
      expect(core.matters.associate(a.id, { entityType: "person", entityId: "alice", state: "tentative" })?.id).toBe(tentative?.id);
      const confirmed = core.matters.associate(a.id, { entityType: "person", entityId: "alice", state: "confirmed" });
      expect(confirmed?.id).not.toBe(tentative?.id);
      expect(core.matters.getMatter(a.id)?.associations).toMatchObject([{ entityType: "person", entityId: "alice", state: "confirmed" }]);
      const history = core.matters.associationHistory(a.id);
      expect(history).toHaveLength(2);
      expect(history[0]).toMatchObject({ state: "tentative", endedReason: "upgraded to confirmed" });
      core.matters.endAssociation(confirmed!.id, "wrong person");
      expect(core.matters.getMatter(a.id)?.associations).toEqual([]);
      expect(core.matters.list({ entityType: "person", entityId: "alice" }).items).toEqual([]);

      const link = core.matters.link({ fromMatterId: a.id, toMatterId: b.id, kind: "related", justification: "same vendor" });
      expect(core.matters.link({ fromMatterId: b.id, toMatterId: a.id, kind: "related" }).id).toBe(link.id);
      expect(core.matters.require(b.id).links).toHaveLength(1);
      core.matters.unlink(link.id);
      expect(core.matters.require(a.id).links).toEqual([]);
      expect(core.matters.links(a.id, true)[0]?.endedAt).toBeString();
      expect(() => core.matters.link({ fromMatterId: a.id, toMatterId: a.id, kind: "related" })).toThrow();

      const rev = core.memory.memoryRev;
      const before = core.oplog.count();
      expect(() =>
        core.matters.batch(() => {
          core.matters.create({ title: "C", evidence: ev("c") });
          core.matters.append({ matterId: b.id, expectedLockVersion: 99, evidence: ev("stale") });
        }),
      ).toThrow("lockVersion");
      expect(core.oplog.count()).toBe(before);
      expect(core.memory.memoryRev).toBe(rev);
      expect(core.matters.list().items.map((m) => m.title).sort()).toEqual(["A", "B"]);

      core.matters.batch(() => {
        core.matters.create({ title: "C", evidence: ev("c") });
        core.matters.create({ title: "D", evidence: ev("d") });
      });
      expect(core.memory.memoryRev).toBe(rev + 1);
    } finally {
      core.close();
    }
  });

  test("recent(): last 20 non-archived by last_occurred_at desc", () => {
    const core = new HelmCore();
    try {
      const made = Array.from({ length: 23 }, (_, i) => core.matters.create({ title: `M${i}`, summary: `s${i}`, evidence: ev(`e${i}`, i) }));
      core.matters.archive({ id: made[22]!.id });
      core.matters.append({ matterId: made[0]!.id, evidence: ev("bump", 100) });
      const recent = core.matters.recent(20);
      expect(recent).toHaveLength(20);
      expect(recent[0]?.title).toBe("M0");
      expect(recent[1]?.title).toBe("M21");
      expect(recent.map((m) => m.title)).not.toContain("M22");
      expect(recent.map((m) => m.title)).not.toContain("M2");
    } finally {
      core.close();
    }
  });
});

describe("MatterStore hybrid search", () => {
  test("FTS over title / summary / evidence, fuzzy vector, entity + project filters, event window", async () => {
    const core = new HelmCore();
    try {
      const project = core.createProject({ name: "Billing" });
      const refunds = core.matters.create({
        title: "Refund policy",
        summary: "Refunds within 30 days only",
        evidence: ev("first", 0),
        associations: [{ entityType: "project", entityId: project.id }],
      });
      for (let i = 1; i <= 15; i++) core.matters.append({ matterId: refunds.id, evidence: ev(`event ${i} ${"x".repeat(700)}`, i) });
      core.matters.create({ title: "Office plants", summary: "Water the ficus weekly", evidence: ev("Alice waters the ficus on Mondays", 1) });
      core.matters.create({ title: "Deploys", summary: "Never on Fridays", evidence: ev("The owner said: no deploys on Fridays because of on-call", 2) });

      const [hit] = await core.matters.search({ query: "refund" });
      expect(hit?.id).toBe(refunds.id);
      expect(hit?.events).toHaveLength(12);
      expect(hit?.omittedEvents).toBe(4);
      expect(hit?.events[0]?.body).toBe("first");
      expect(hit?.events[1]?.body).toStartWith("event 1 ");
      expect(hit?.events[2]?.body).toStartWith("event 6 ");
      expect(hit?.events[11]?.body.length).toBe(600);
      expect(hit?.events[11]).toMatchObject({ truncated: true, bodyLength: "event 15 ".length + 700 });
      expect(hit?.score).toBeGreaterThan(0);

      // Evidence-only match.
      expect((await core.matters.search({ query: "on-call" })).map((m) => m.title)).toEqual(["Deploys"]);
      // Fuzzy (typo) match through the embedder's sub-word features.
      expect((await core.matters.search({ query: "ficuss watering" }))[0]?.title).toBe("Office plants");
      // Filters.
      expect((await core.matters.search({ projectId: project.id })).map((m) => m.title)).toEqual(["Refund policy"]);
      expect((await core.matters.search({ query: "fridays", projectId: project.id })).map((m) => m.title)).toEqual([]);
      expect((await core.matters.search({ entityType: "project", entityId: project.id })).map((m) => m.id)).toEqual([refunds.id]);
      // Archived Matters drop out unless asked for.
      core.matters.archive({ id: refunds.id });
      expect(await core.matters.search({ query: "refund" })).toEqual([]);
      expect((await core.matters.search({ query: "refund", includeArchived: true })).map((m) => m.id)).toEqual([refunds.id]);
    } finally {
      core.close();
    }
  });
});

describe("legacy migration", () => {
  test("facts (by entity) and non-guide blocks become Matters; guide blocks + guide facts stay put", () => {
    const seed = new HelmCore();
    const project = seed.createProject({ name: "Ops" });
    seed.memory.upsertFact({ entity: "acme", predicate: "plan", object: "enterprise", scopeProjectId: project.id });
    seed.memory.upsertFact({ entity: "acme", predicate: "renewal_date", object: "2026-09-01" });
    seed.memory.upsertFact({ entity: "acme", predicate: "plan", object: "starter-old" }); // global, different scope: separate current fact
    const retired = seed.memory.upsertFact({ entity: "gone", predicate: "x", object: "y" });
    seed.memory.retractFact(retired.fact.id);
    seed.memory.upsertFact({ entity: "guide:payments", predicate: "description", object: "Pay vendors" });
    seed.memory.createWorkingBlock({ label: "owner-prefs", content: "# Prefers terse replies\nAnd tabs." });
    seed.memory.createWorkingBlock({ label: "Brief", content: "Ops brief", projectId: project.id });
    seed.memory.createWorkingBlock({ label: "guide:payments", content: "# Payments\nStep 1" });
    seed.memory.createWorkingBlock({ label: "empty", content: "  " });

    const first = seed.matters.migrateLegacy();
    expect(first.matters).toBe(3);
    const titles = seed.matters.list().items.map((m) => m.title).sort();
    expect(titles).toEqual(["Brief", "acme", "owner-prefs"]);
    const acme = seed.matters.list().items.find((m) => m.title === "acme")!;
    const detail = seed.matters.require(acme.id);
    expect(detail.events).toHaveLength(3);
    expect(detail.events.every((e) => e.sourceKind === "migration" && e.sourceKey.startsWith("fact:"))).toBe(true);
    expect(detail.summary).toContain("plan: enterprise");
    expect(detail.summary).toContain("renewal date: 2026-09-01");
    expect(detail.associations).toMatchObject([{ entityType: "project", entityId: project.id, state: "confirmed", origin: "source_fact" }]);
    const prefs = seed.matters.list().items.find((m) => m.title === "owner-prefs")!;
    expect(prefs.summary).toBe("Prefers terse replies");
    expect(seed.matters.require(prefs.id).events[0]?.body).toBe("# Prefers terse replies\nAnd tabs.");
    expect(seed.matters.list().items.find((m) => m.title === "Brief")?.associations).toMatchObject([{ entityType: "project", entityId: project.id }]);

    // Guides are untouched and still readable as working-memory blocks.
    expect(seed.memory.getWorkingBlock({ scope: "global", scopeId: "global", label: "guide:payments" })?.content).toContain("Step 1");
    expect(seed.memory.getCurrentFacts({ entity: "guide:payments" })).toHaveLength(1);
    expect(titles.some((t) => t.startsWith("guide:"))).toBe(false);

    // Idempotent; deterministic ids so a second pod migrating the same rows converges.
    const ops = seed.oplog.count();
    expect(seed.matters.migrateLegacy().matters).toBe(0);
    expect(seed.oplog.count()).toBe(ops);

    const peer = new HelmCore();
    try {
      peer.applyRemoteOps(seed.exportOpsSince({}));
      expect(peer.matters.list().items.map((m) => m.id).sort()).toEqual(seed.matters.list().items.map((m) => m.id).sort());
      const peerOps = peer.oplog.count();
      expect(peer.matters.migrateLegacy().matters).toBe(0);
      expect(peer.oplog.count()).toBe(peerOps);
      // A live edit beats the seed ops on replication.
      const edited = peer.matters.update({ id: acme.id, expectedLockVersion: acme.lockVersion, title: "ACME Corp" });
      seed.applyRemoteOps(peer.exportOpsSince(seed.oplog.getCursor()));
      expect(seed.matters.getMatter(acme.id)?.title).toBe(edited.title);
    } finally {
      peer.close();
      seed.close();
    }
  });
});

describe("memory.matters.* RPCs", () => {
  test("list / get / search / create / update / archive", async () => {
    const core = new HelmCore();
    try {
      const handlers = createRpcHandlers(core);
      const rpc = async <M extends keyof typeof RpcMethods>(method: M, params: unknown) => {
        const res = await dispatchRpc(handlers, { id: "1", method, params }, { actor: "owner" } as never);
        if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
        return RpcMethods[method].output.parse(res.result) as never as Record<string, any>;
      };
      const { matter } = await rpc("memory.matters.create", { title: "Tea", summary: "Owner drinks green tea", associations: [{ entityType: "person", entityId: "owner" }] });
      expect(matter).toMatchObject({ title: "Tea", lockVersion: 0, associations: [{ entityType: "person", entityId: "owner", state: "confirmed", origin: "explicit" }] });
      expect(matter.events[0]).toMatchObject({ sourceKind: "user_ui", body: "Owner drinks green tea" });
      const listed = await rpc("memory.matters.list", {});
      expect(listed.items.map((m: { id: string }) => m.id)).toEqual([matter.id]);
      expect((await rpc("memory.matters.search", { query: "green tea" })).matters[0].id).toBe(matter.id);
      const updated = await rpc("memory.matters.update", { id: matter.id, expectedLockVersion: 0, summary: "Green tea, no sugar", note: "Said so on Monday" });
      expect(updated.matter).toMatchObject({ summary: "Green tea, no sugar", lockVersion: 1, eventCount: 2 });
      await expect(rpc("memory.matters.update", { id: matter.id, expectedLockVersion: 0, title: "x" })).rejects.toThrow("conflict");
      expect((await rpc("memory.matters.archive", { id: matter.id })).matter.archivedAt).toBeString();
      expect((await rpc("memory.matters.get", { id: matter.id })).matter.events).toHaveLength(2);
      expect((await rpc("memory.matters.list", {})).items).toEqual([]);
    } finally {
      core.close();
    }
  });
});
