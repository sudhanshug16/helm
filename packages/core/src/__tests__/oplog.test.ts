import { describe, expect, test } from "bun:test";
import { GENESIS_HASH, HLC_REGEX, compareHlc, newId, type OpLogEntry } from "@helm/protocol";
import { HelmCore } from "../core";
import { hashOpEntry } from "../oplog/sync";
import { replicatedSnapshot, syncPair, testClock } from "./helpers";
import { DEFAULT_ROLE_PACKS } from "@helm/protocol/role-fixtures";

describe("op log hash chain", () => {
  test("every mutation is an HLC-stamped, hash-chained entry", () => {
    const core = new HelmCore();
    core.createTask({ title: "Chain me" });
    const ops = core.exportOpsSince();
    expect(ops).toHaveLength(2); // task + breadcrumb

    let prev = GENESIS_HASH;
    ops.forEach((op, i) => {
      expect(op.podId).toBe(core.podId);
      expect(op.seq).toBe(i + 1);
      expect(op.prevHash).toBe(prev);
      expect(op.hlc).toMatch(HLC_REGEX);
      expect(hashOpEntry(op)).toBe(op.hash);
      if (i > 0) expect(compareHlc((ops[i - 1] as OpLogEntry).hlc, op.hlc)).toBe(-1);
      prev = op.hash;
    });
    expect(core.oplog.verifyChain()).toEqual({ ok: true, broken: [] });
    core.close();
  });

  test("HLC stays monotonic when the wall clock goes backwards", () => {
    const t = testClock();
    const core = new HelmCore({ clock: t.clock, seedDefaults: false });
    core.settings.set("a", 1);
    t.advance(-60_000);
    core.settings.set("b", 2);
    const [x, y] = core.exportOpsSince();
    expect(compareHlc((x as OpLogEntry).hlc, (y as OpLogEntry).hlc)).toBe(-1);
    core.close();
  });

  test("tampered, gapped, and forged ops are rejected without partial application", () => {
    const a = new HelmCore({ seedRoles: DEFAULT_ROLE_PACKS });
    a.createTask({ title: "Original" });
    const ops = a.exportOpsSince();

    // Tamper with a payload: hash no longer matches, and every later op from that pod is refused.
    const tampered = structuredClone(ops);
    const victim = tampered[2] as OpLogEntry;
    (victim.payload as { fields: Record<string, unknown> }).fields.name = "Evil";
    const b = new HelmCore({ seedDefaults: false });
    const r1 = b.applyRemoteOps(tampered);
    expect(r1.applied).toBe(2);
    expect(r1.rejected[0]?.reason).toBe("hash mismatch");
    expect(r1.rejected.length).toBe(ops.length - 2);
    expect(b.listRoles()).toHaveLength(2);

    // A gap (missing seq) is refused.
    const c = new HelmCore({ seedDefaults: false });
    const gap = c.applyRemoteOps(ops.slice(1));
    expect(gap.applied).toBe(0);
    expect(gap.rejected[0]?.reason).toContain("gap");

    // A forged op re-signed by an attacker still breaks the chain link.
    const forged = structuredClone(ops[0] as OpLogEntry);
    forged.opId = newId("op");
    forged.prevHash = "f".repeat(64);
    forged.hash = hashOpEntry(forged);
    const d = new HelmCore({ seedDefaults: false });
    expect(d.applyRemoteOps([forged]).rejected[0]?.reason).toContain("chain break");

    // Unknown tables / columns never reach SQL.
    const evil = { ...(ops[0] as OpLogEntry), payload: { table: "sqlite_master", fields: {} } } as OpLogEntry;
    evil.hash = hashOpEntry(evil);
    expect(new HelmCore({ seedDefaults: false }).applyRemoteOps([evil]).rejected[0]?.reason).toContain("unknown table");
    for (const x of [a, b, c, d]) x.close();
  });
});

describe("two-pod sync", () => {
  test("concurrent edits converge (per-field last-writer-wins by HLC)", () => {
    const ta = testClock("2026-12-07T12:00:00.000Z");
    const tb = testClock("2026-12-07T12:00:00.000Z");
    const a = new HelmCore({ clock: ta.clock, seedRoles: DEFAULT_ROLE_PACKS });
    const b = new HelmCore({ clock: tb.clock, seedDefaults: false });

    const task = a.createTask({ title: "Shared task", priority: "normal" });
    syncPair(a, b);
    expect(b.getTask(task.key).task.title).toBe("Shared task");
    expect(b.listRoles().map((r) => r.slug).sort()).toEqual(["bizops", "builder", "growth", "orchestrator", "support"]);

    // Partitioned: both edit the same task.
    ta.advance(1_000);
    a.updateTask(task.id, { title: "Title from A", labels: ["a"] });
    tb.advance(2_000);
    b.updateTask(task.id, { title: "Title from B", priority: "urgent" });
    b.moveTaskStatus(task.id, "working", "builder");

    syncPair(a, b);
    for (const core of [a, b]) {
      const t = core.getTask(task.id).task;
      expect(t.title).toBe("Title from B"); // later HLC wins the title register
      expect(t.labels).toEqual(["a"]); // A's untouched-by-B field survives
      expect(t.priority).toBe("urgent");
      expect(t.status).toBe("working");
    }
    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    expect(a.getSyncCursor()).toEqual(b.getSyncCursor());
    expect(a.oplog.verifyChain().ok).toBe(true);
    expect(b.oplog.verifyChain().ok).toBe(true);

    // New keys continue after everything seen.
    expect(b.createTask({ title: "Next" }).key).toBe("T-2");
    a.close();
    b.close();
  });

  test("applyRemoteOps is idempotent and ops relay transitively (A → B → C)", () => {
    const a = new HelmCore();
    const b = new HelmCore({ seedDefaults: false });
    const c = new HelmCore({ seedDefaults: false });
    a.createTask({ title: "From A" });
    const first = b.pullFrom(a);
    expect(first.applied).toBeGreaterThan(0);
    const again = b.applyRemoteOps(a.exportOpsSince());
    expect(again).toEqual({ applied: 0, duplicates: first.applied, rejected: [] });

    b.createTask({ title: "From B" });
    c.pullFrom(b); // C never talks to A
    expect(c.listTasks().items.map((t) => t.title).sort()).toEqual(["From A", "From B"]);
    expect(Object.keys(c.getSyncCursor()).sort()).toEqual([a.podId, b.podId].sort());
    expect(replicatedSnapshot(c)).toEqual(replicatedSnapshot(b));
    for (const x of [a, b, c]) x.close();
  });

  test("shuffled batches are re-ordered per pod chain and converge", () => {
    const a = new HelmCore({ seedRoles: DEFAULT_ROLE_PACKS });
    const task = a.createTask({ title: "Parent" });
    a.postTaskMessage(task.id, { content: "hello", authorType: "agent", authorId: "builder", authorName: "Builder" });
    const ops = a.exportOpsSince();
    const b = new HelmCore({ seedDefaults: false });
    // Deliver in two batches where a single batch only contains later ops is impossible (gap),
    // so instead shuffle within one batch: the engine sorts per pod and still converges.
    const shuffled = [...ops].reverse();
    const r = b.applyRemoteOps(shuffled);
    expect(r.rejected).toEqual([]);
    expect(b.listTaskMessages(task.id).map((m) => m.content)).toEqual(["hello"]);
    expect(replicatedSnapshot(b)).toEqual(replicatedSnapshot(a));
    a.close();
    b.close();
  });

  test("standalone pod persists its identity and op log across restarts", () => {
    const path = `/tmp/helm-core-test-${crypto.randomUUID()}.sqlite`;
    const first = HelmCore.open(path, { seedRoles: DEFAULT_ROLE_PACKS });
    const podId = first.podId;
    first.createTask({ title: "Durable" });
    const count = first.oplog.count();
    first.close();

    const second = HelmCore.open(path);
    expect(second.podId).toBe(podId);
    expect(second.listRoles()).toHaveLength(5); // not re-seeded
    expect(second.oplog.count()).toBe(count);
    expect(second.createTask({ title: "After restart" }).key).toBe("T-2");
    expect(second.oplog.verifyChain().ok).toBe(true);
    second.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        require("node:fs").unlinkSync(path + suffix);
      } catch {}
    }
  });
});
