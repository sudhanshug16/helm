import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, MatterDetail, newId } from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../core";
import { sourceId } from "../util/canonical";
import { replicatedSnapshot, syncPair, testClock } from "./helpers";
import { editBlock, endFact, firstCopy, oldBlock, oldFact } from "./old-memory";

const t = testClock("2026-05-01T00:00:00.000Z");
const dir = mkdtempSync(join(tmpdir(), "helm-old-memory-"));
const open: HelmCore[] = [];
const core = (path?: string) => {
  const c = new HelmCore({ clock: t.clock, path });
  open.push(c);
  return c;
};
afterEach(() => {
  for (const c of open.splice(0)) c.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const shown = (c: HelmCore) => c.matters.list({ limit: 500 }).items.map((m) => `${m.title}: ${m.summary}`).sort();
const find = (c: HelmCore, title: string) => c.matters.list({ includeArchived: true, limit: 500 }).items.find((m) => m.title === title)!;
const oldRows = (c: HelmCore) => ["memory_facts", "memory_episodes", "working_memory_blocks"].map((table) => c.db.all(`SELECT rowid, * FROM ${table} ORDER BY id`));
/** How many Matters have each fact and each text of a block, archived ones too. */
const copies = (c: HelmCore) => new Map(c.db.all<{ k: string; n: number }>(
  `SELECT e.source_key || CASE WHEN e.source_key LIKE 'block:%' THEN ' ' || e.body ELSE '' END AS k, COUNT(DISTINCT l.matter_id) AS n
   FROM matter_events e JOIN matter_event_links l ON l.event_id = e.id WHERE e.source_kind = 'migration' GROUP BY k`).map((r) => [r.k, r.n]));
/** Sync as daemons do: each copies what a sync brought. Returns the rounds until nobody has anything to send. */
function settle(...all: HelmCore[]): number {
  for (let round = 0; round < 10; round++) {
    let applied = 0;
    for (const to of all) for (const from of all) {
      const n = to === from ? 0 : to.pullFrom(from).applied;
      if (n) to.carryOverMemory();
      applied += n;
    }
    if (!applied) return round;
  }
  throw new Error("the computers keep sending each other changes");
}
function expectSame(a: HelmCore, ...others: HelmCore[]) {
  for (const b of others) expect(replicatedSnapshot(b)).toEqual(replicatedSnapshot(a));
}

describe("copying old memory into Matters", () => {
  test("each true fact and block text that no Matter has becomes one, and no Matter that was there changes", () => {
    const c = core();
    const project = c.createProject({ name: "Ops" });
    oldFact(c, "acme", "plan", "enterprise", { scope_project_id: project.id });
    oldFact(c, "acme", "renewal_date", "2027-09-01");
    endFact(c, oldFact(c, "gone", "is", "here"));
    firstCopy(c, "acme");
    const prefs = oldBlock(c, "owner-prefs", "# Prefers terse replies\nAnd tabs.");
    c.carryOverMemory();
    const before = c.matters.list().items.map((m) => c.matters.require(m.id));
    expect(before.map((m) => m.title).sort()).toEqual(["acme", "owner-prefs"]);

    t.advance(60_000);
    const at = t.iso();
    oldFact(c, "acme", "plan", "starter", { scope_project_id: project.id, scope_role_id: DEFAULT_MAIN_AGENT_ID, provenance_json: '["msg_1"]', confidence: 0.5 });
    oldFact(c, "acme", "account_manager", "Pat");
    oldFact(c, "priya", "role", "Head of Support", { fact_type: "rule" });
    editBlock(c, prefs, "# Prefers spaces");
    oldBlock(c, "Brief", "Ops brief", { scope: "project", scope_id: project.id });
    oldBlock(c, "blank", " \n ");
    const rows = oldRows(c);
    t.advance(60_000);
    c.carryOverMemory();
    expect(c.memoryProblem).toBeUndefined();
    expect(oldRows(c)).toEqual(rows);
    for (const m of before) expect(c.matters.require(m.id)).toEqual(m);

    const added = c.matters.list().items.filter((m) => !before.some((x) => x.id === m.id)).map((m) => c.matters.require(m.id));
    expect(added.map((m) => `${m.title}: ${m.summary}`).sort()).toEqual([
      "Brief: Ops brief",
      "acme: account manager: Pat",
      "acme: plan: starter",
      "owner-prefs: Prefers spaces",
      "priya: role: Head of Support",
    ]);
    const plan = added.find((m) => m.summary === "plan: starter")!;
    expect(plan).toMatchObject({ firstOccurredAt: at, lastOccurredAt: at });
    expect(plan.events).toMatchObject([{ sourceKind: "migration", body: "plan: starter", occurredAt: at, metadata: { factType: "entity", messageIds: ["msg_1"], confidence: 0.5 } }]);
    expect(plan.associations.map((a) => [a.entityType, a.entityId, a.state, a.origin]).sort()).toEqual([["project", project.id, "confirmed", "source_fact"], ["role", DEFAULT_MAIN_AGENT_ID, "confirmed", "source_fact"]]);
    expect(added.find((m) => m.title === "Brief")?.associations).toMatchObject([{ entityType: "project", entityId: project.id }]);
    expect([...copies(c).values()].every((n) => n === 1)).toBe(true);

    const ops = c.oplog.count();
    c.carryOverMemory();
    expect(c.oplog.count()).toBe(ops);
  });

  test("a text that comes back after another one is not copied again", () => {
    const c = core();
    const id = oldBlock(c, "prefs", "tabs");
    for (const text of ["spaces", "tabs"]) {
      c.carryOverMemory();
      t.advance(1000);
      editBlock(c, id, text);
    }
    c.carryOverMemory();
    expect(shown(c)).toEqual(["prefs: spaces", "prefs: tabs"]);
  });

  test("what somebody edited or archived is never touched again, also when its fact ends or its text changes", () => {
    const c = core();
    const plan = oldFact(c, "acme", "plan", "enterprise");
    oldFact(c, "bob", "likes", "tea");
    const prefs = oldBlock(c, "prefs", "tabs");
    c.carryOverMemory();
    c.matters.update({ id: find(c, "acme").id, expectedLockVersion: 0, title: "ACME", summary: "My own words" });
    c.matters.archive({ id: find(c, "bob").id });
    c.matters.archive({ id: find(c, "prefs").id });
    const before = ["ACME", "bob", "prefs"].map((title) => c.matters.require(find(c, title).id));
    t.advance(1000);
    endFact(c, plan);
    oldFact(c, "acme", "city", "Pune");
    editBlock(c, prefs, "spaces");
    c.carryOverMemory();
    for (const m of before) expect(c.matters.require(m.id)).toEqual(m);
    expect(shown(c)).toEqual(["ACME: My own words", "acme: city: Pune", "prefs: spaces"]);
  });

  test("guides are skills; only a guide changed after its skill was made becomes a Matter", () => {
    const c = core();
    const id = oldBlock(c, "guide:payments", "# Payments\nStep 1");
    oldFact(c, "guide:payments", "description", "Pay vendors");
    c.carryOverMemory();
    expect(c.skills.getBySlug("payments")).toMatchObject({ title: "Payments", description: "Pay vendors" });
    expect(shown(c)).toEqual([]);
    c.skills.upsert({ slug: "payments", body: "# Payments\nMine" });
    t.advance(1000);
    c.carryOverMemory();
    expect(shown(c)).toEqual([]);
    editBlock(c, id, "# Payments\nStep 1\nStep 2");
    c.carryOverMemory();
    expect(shown(c)).toEqual(["guide:payments: Payments"]);
    expect(c.skills.getBySlug("payments")?.body).toBe("# Payments\nMine");
  });

  test("each guide that is not the text of its skill becomes a Matter", () => {
    const c = core();
    const own = c.skills.upsert({ slug: "deploy", body: "# My own" });
    t.advance(1000);
    oldBlock(c, "guide:pay", "older, for the project", { scope: "project", scope_id: newId("project") });
    oldBlock(c, "guide:भुगतान", "about payments");
    oldBlock(c, "guide:deploy", "from another computer", { updated_at: "2026-01-01T00:00:00.000Z" });
    oldFact(c, "guide:alone", "description", "without a guide");
    t.advance(1000);
    oldBlock(c, "guide:pay", "newer, for all");
    oldBlock(c, "guide:यात्रा", "about travel");
    const said = oldFact(c, "guide:pay", "description", "Pay vendors");
    c.carryOverMemory();
    expect(c.skills.getBySlug("pay")).toMatchObject({ body: "newer, for all", description: "Pay vendors" });
    expect(c.skills.getBySlug("skill")?.body).toBe("about travel");
    expect(c.skills.getBySlug("deploy")).toEqual(own);
    const before = ["guide:alone: description: without a guide", "guide:deploy: from another computer", "guide:pay: older, for the project", "guide:भुगतान: about payments"];
    expect(shown(c)).toEqual(before);

    c.skills.upsert({ slug: "pay", description: "Mine" });
    t.advance(1000);
    endFact(c, said);
    oldFact(c, "guide:pay", "description", "Pay vendors on Friday");
    c.carryOverMemory();
    expect(shown(c)).toEqual([...before, "guide:pay: description: Pay vendors on Friday"].sort());
  });

  test("what was copied is found by search", async () => {
    const c = core();
    oldFact(c, "acme", "plan", "enterprise");
    c.carryOverMemory();
    expect((await c.matters.search({ query: "zebra crossing" })).length).toBe(0);
    t.advance(1000);
    oldFact(c, "acme", "mascot", "a zebra at the crossing");
    c.carryOverMemory();
    expect((await c.matters.search({ query: "acme zebra crossing" }))[0]?.summary).toBe("mascot: a zebra at the crossing");
    expect((await c.matters.search({ query: "zebrra" })).map((m) => m.title)).toEqual(["acme"]);
  });
});

describe("several computers", () => {
  /** Two computers with the same old rows, which neither has copied yet. */
  function pair() {
    const [a, b] = [core(), core()];
    const plan = oldFact(a, "acme", "plan", "enterprise");
    const prefs = oldBlock(a, "prefs", "tabs");
    syncPair(a, b);
    t.advance(1000);
    return { a, b, plan, prefs };
  }

  test("both copy before they sync, each with facts of its own: nothing twice, the same on both, then silence", () => {
    const { a, b } = pair();
    oldFact(a, "acme", "csm", "Pat");
    t.advance(1000);
    oldFact(b, "acme", "city", "Pune");
    a.carryOverMemory();
    t.advance(1000);
    b.carryOverMemory();
    expect(settle(a, b)).toBeLessThanOrEqual(2);
    expectSame(a, b);
    expect(shown(a)).toEqual(["acme: city: Pune", "acme: csm: Pat", "acme: plan: enterprise", "prefs: tabs"]);
    expect([...copies(a).values()]).toEqual([1, 1, 1, 1]);
  });

  test.each(["before", "after"])("what somebody writes or archives on one computer survives a copy on another, made %s it", (order) => {
    const { a, b } = pair();
    a.carryOverMemory();
    const write = () => {
      a.matters.update({ id: find(a, "acme").id, expectedLockVersion: 0, title: "ACME", summary: "My own words" });
      a.matters.archive({ id: find(a, "prefs").id });
    };
    if (order === "after") write();
    t.advance(1000);
    b.carryOverMemory();
    t.advance(1000);
    if (order === "before") write();
    settle(b, a);
    expectSame(a, b);
    expect(shown(b)).toEqual(["ACME: My own words"]);
    expect(find(b, "prefs").archivedAt).toBeString();
  });

  test("a fact that ends on another computer after it was copied stays as it was copied", () => {
    const { a, b, plan } = pair();
    endFact(b, plan);
    a.carryOverMemory();
    b.carryOverMemory();
    expect(shown(b)).toEqual(["prefs: tabs"]);
    settle(a, b);
    expectSame(a, b);
    expect(shown(b)).toEqual(["acme: plan: enterprise", "prefs: tabs"]);
  });

  test("a Matter that an older Helm makes of the same fact later shows beside this one, and neither changes", () => {
    const { a, b } = pair();
    a.carryOverMemory();
    const before = a.matters.require(find(a, "acme").id);
    firstCopy(b, "acme");
    settle(a, b);
    expectSame(a, b);
    expect(shown(a)).toEqual(["acme: plan: enterprise", "acme: plan: enterprise", "prefs: tabs"]);
    expect(a.matters.require(before.id)).toEqual(before);
  });

  test("of two computers' guides for one skill, the one that lost is a Matter", () => {
    const [a, b] = [core(), core()];
    oldBlock(a, "guide:pay", "text of a");
    oldBlock(b, "guide:pay", "text of b");
    b.skills.upsert({ slug: "deploy", body: "made by hand" });
    oldBlock(a, "guide:deploy", "deploy text of a");
    a.carryOverMemory();
    b.carryOverMemory();
    settle(a, b);
    expectSame(a, b);
    const kept = [a.skills.getBySlug("pay")!.body, ...a.matters.list().items.map((m) => m.summary)];
    expect(kept.sort()).toEqual(["deploy text of a", "text of a", "text of b"]);
    expect(a.skills.getBySlug("deploy")?.body).toBe("made by hand");
  });

  test("a guide is not lost when the text that replaces it in the skill comes long after the guides", () => {
    const [a, b] = [core(), core()];
    oldBlock(a, "guide:pay", "text of a");
    oldBlock(b, "guide:pay", "text of b");
    a.carryOverMemory();
    b.carryOverMemory();
    const [ofA, ofB] = [a.exportOpsSince({}), b.exportOpsSince({})];
    for (const [to, ops] of [[a, ofB], [b, ofA]] as const) {
      for (const op of ops) {
        to.applyRemoteOps([op]);
        to.carryOverMemory();
      }
      expect([to.skills.getBySlug("pay")!.body, ...to.matters.list().items.map((m) => m.summary)]).toEqual(expect.arrayContaining(["text of a", "text of b"]));
    }
  });

  test("a sync that stops anywhere leaves nothing twice and loses nothing", () => {
    const first = core();
    oldFact(first, "acme", "plan", "starter", { scope_project_id: newId("project") });
    oldBlock(first, "prefs", "tabs");
    first.carryOverMemory();
    const ops = first.oplog.exportOpsSince({});
    expect(ops.length).toBe(9);
    for (let cut = 0; cut <= ops.length; cut++) {
      const c = core();
      for (const part of [ops.slice(0, cut), ops.slice(cut)]) {
        c.applyRemoteOps(part);
        c.carryOverMemory();
      }
      settle(c, first);
      expectSame(first, c);
      expect([cut, ...shown(c), ...copies(c).values()]).toEqual([cut, "acme: plan: starter", "prefs: tabs", 1, 1]);
    }
  });

  test("three computers in any order: random writes, edits, partial syncs and starts", () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    for (let run = 0; run < 12; run++) {
      const all = [core(), core(), core()];
      const facts = new Map<string, HelmCore>();
      const words = new Map<string, string | null>(); // by Matter: what somebody wrote, or null for archived
      const pull = (to: HelmCore, from: HelmCore, limit?: number) => {
        expect(to.applyRemoteOps(from.exportOpsSince(to.getSyncCursor(), limit)).rejected).toEqual([]);
        if (rnd(3)) to.carryOverMemory();
      };
      for (let step = 0; step < 40; step++) {
        t.advance(rnd(3) * 1000);
        const c = all[rnd(3)]!;
        const k = rnd(12);
        if (k < 3) facts.set(oldFact(c, ["acme", "bob"][rnd(2)]!, ["plan", "city"][rnd(2)]!, `v${run}.${step}`), c);
        else if (k === 3) oldBlock(c, ["prefs", "guide:pay", "guide:ship"][rnd(3)]!, `text ${step}`);
        else if (k === 4) {
          const blocks = c.db.all<{ id: string }>("SELECT id FROM working_memory_blocks");
          if (blocks.length) editBlock(c, blocks[rnd(blocks.length)]!.id, `edit ${step}`, step);
        } else if (k === 5) {
          const [id] = [...facts].filter(([, by]) => by === c).at(-1) ?? [];
          if (id) endFact(c, id);
        } else if (k === 6) {
          const m = c.matters.list({ limit: 100 }).items.find((x) => !words.has(x.id));
          if (!m) continue;
          words.set(m.id, rnd(2) ? `mine ${step}` : null);
          const summary = words.get(m.id);
          if (summary) c.matters.update({ id: m.id, expectedLockVersion: m.lockVersion, summary });
          else c.matters.archive({ id: m.id });
        } else if (k < 9) c.carryOverMemory();
        else pull(c, all[rnd(3)]!, 1 + rnd(20));
      }
      const rows = all.map(oldRows);
      for (const c of all) c.carryOverMemory();
      expect(all.map(oldRows)).toEqual(rows);
      expect(settle(...all)).toBeLessThanOrEqual(3);
      expectSame(...(all as [HelmCore, HelmCore, HelmCore]));

      const c = all[0]!;
      const made = copies(c);
      expect([...made].filter(([, n]) => n !== 1)).toEqual([]);
      for (const { id } of c.db.all<{ id: string }>("SELECT id FROM memory_facts WHERE superseded_by IS NULL AND valid_until IS NULL")) expect(made.has(`fact:${id}`)).toBe(true);
      for (const b of c.db.all<{ id: string; label: string; content: string }>("SELECT * FROM working_memory_blocks")) {
        const skill = b.label.startsWith("guide:") && c.skills.covers(b.label.slice(6), "body", b.content);
        expect(skill || made.has(`block:${b.id} ${b.content}`)).toBe(true);
      }
      for (const [id, summary] of words) expect(c.matters.getMatter(id)).toMatchObject(summary ? { summary } : { archivedAt: expect.any(String) });
      for (const x of all) {
        const ops = x.oplog.count();
        x.carryOverMemory();
        expect(x.oplog.count()).toBe(ops);
        x.close();
        open.splice(open.indexOf(x), 1);
      }
    }
  }, 60_000);
});

describe("odd rows, many rows and failures", () => {
  test("odd rows are copied without spoiling the list", async () => {
    const c = core();
    const long = `${"लंबा 🎉 ".repeat(50_000)}end`;
    oldFact(c, "अनीता 🎉", "भूमिका", "मुख्य सहायक 👩‍💻");
    oldFact(c, "long", "text", long);
    oldFact(c, "🎉".repeat(150), "is", "a long name");
    oldFact(c, "", "is", "without a name");
    oldFact(c, "empty", "value", "");
    oldFact(c, " ", " ", " \n");
    oldFact(c, "broken", "json", "kept", { provenance_json: "{nope" });
    oldFact(c, "odd", "time", "kept", { valid_from: "last week", ingested_at: "2026-01-02 03:04:05" });
    oldFact(c, "odder", "time", "kept", { valid_from: "", ingested_at: "" });
    oldFact(c, "stray", "project", "kept", { scope_project_id: newId("project") });
    oldBlock(c, "odd scope", "kept", { scope: "Some Where", scope_id: "x" });
    oldBlock(c, "odd time", "kept", { updated_at: "soon" });
    c.carryOverMemory();
    expect(c.memoryProblem).toBeUndefined();
    const all = c.matters.list({ limit: 100 }).items.map((m) => MatterDetail.parse(c.matters.require(m.id)));
    expect(all).toHaveLength(11);
    const by = (title: string) => all.find((m) => m.title === title);
    expect(by("अनीता 🎉")?.events[0]?.body).toBe("भूमिका: मुख्य सहायक 👩‍💻");
    expect(by("long")?.events[0]?.body).toBe(`text: ${long}`);
    expect(all.every((m) => !/\p{Surrogate}/u.test(m.title + m.summary))).toBe(true);
    expect(by("Untitled")?.summary).toBe("is: without a name");
    expect(by("odd")?.lastOccurredAt).toBe("2026-01-02T03:04:05.000Z");
    expect(by("odder")?.lastOccurredAt).toBe("1970-01-01T00:00:00.000Z");
    expect(by("stray")?.associations).toHaveLength(1);
    expect(by("odd scope")?.associations).toEqual([]);
    expect((await c.matters.search({ query: "kept" })).every((m) => Number.isFinite(m.score))).toBe(true);
    const ops = c.oplog.count();
    c.carryOverMemory();
    expect(c.oplog.count()).toBe(ops);
  });

  test("a failure in the middle leaves everything as it was, says so, and the next start copies it", () => {
    const path = join(dir, `${newId("pod")}.db`);
    const first = new HelmCore({ path, clock: t.clock });
    for (let i = 0; i < 5; i++) oldFact(first, `e${i}`, "is", `here ${i}`);
    first.db.exec("CREATE TRIGGER broken BEFORE INSERT ON matter_events WHEN NEW.body LIKE '%here 3' BEGIN SELECT RAISE(ABORT, 'disk is odd'); END");
    const ops = first.oplog.count();
    first.close();

    const second = new HelmCore({ path, clock: t.clock });
    expect(second.memoryProblem).toBeString();
    expect(second.oplog.count()).toBe(ops);
    expect(shown(second)).toEqual([]);
    expect(second.createTask({ title: "Helm works" }).key).toBe("T-1");
    second.db.exec("DROP TRIGGER broken");
    second.close();

    const third = core(path);
    expect(third.memoryProblem).toBeUndefined();
    expect(shown(third)).toHaveLength(5);
  });

  test("later starts write nothing, and one that finds a new row among other changes copies it", () => {
    const path = join(dir, `${newId("pod")}.db`);
    const start = (fn: (c: HelmCore) => void = () => {}) => {
      const c = new HelmCore({ path, clock: t.clock });
      const found = { ops: c.oplog.count(), matters: copies(c).size };
      fn(c);
      c.close();
      return found;
    };
    let block = "";
    start((c) => {
      for (let i = 0; i < 50; i++) oldFact(c, `e${i % 7}`, `p${i}`, "x");
      block = oldBlock(c, "prefs", "tabs");
    });
    const first = start();
    expect(first.matters).toBe(51);
    expect(start((c) => void c.createTask({ title: "Something else" }))).toEqual(first);
    const { ops } = start();
    expect(start((c) => {
      editBlock(c, block, "spaces");
      c.createTask({ title: "And something else" });
    })).toEqual({ ops, matters: 51 });
    expect(start().matters).toBe(52);
  });

  test("a hundred thousand rows get ids of their own", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100_000; i++) ids.add(sourceId("matterEvent", `event:migration:fact:mem_${i}:mtr_1`));
    expect(ids.size).toBe(100_000);
  });
});
