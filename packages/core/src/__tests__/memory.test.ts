import { describe, expect, test } from "bun:test";
import { isFactCurrent, MemoryFact } from "@helm/protocol";
import { HelmCore } from "../core";
import { HashEmbedder, cosineSimilarity, type Embedder } from "../memory/embedder";
import { validateReadOnlySql } from "../memory/memory-engine";
import { HelmError } from "../util/errors";
import { testClock } from "./helpers";

describe("tier 2: bi-temporal facts", () => {
  test("changing a fact supersedes instead of overwriting", () => {
    const t = testClock("2026-01-01T00:00:00.000Z");
    const core = new HelmCore({ clock: t.clock });
    const m = core.memory;

    const v1 = m.upsertFact({ entity: "Acme", predicate: "billing_contact", object: "alice@acme.test" });
    expect(v1.created).toBe(true);
    // Same value again: no new version.
    expect(m.upsertFact({ entity: "Acme", predicate: "billing_contact", object: "alice@acme.test" }).created).toBe(false);

    t.set("2026-03-01T00:00:00.000Z");
    const v2 = m.upsertFact({ entity: "Acme", predicate: "billing_contact", object: "bob@acme.test" });
    expect(v2.created).toBe(true);
    expect(v2.superseded?.id).toBe(v1.fact.id);
    expect(v2.superseded?.validUntil).toBe("2026-03-01T00:00:00.000Z");
    expect(v2.superseded?.supersededBy).toBe(v2.fact.id);
    expect(MemoryFact.safeParse(v2.superseded).success).toBe(true);
    expect(isFactCurrent(v2.superseded as MemoryFact, t.clock())).toBe(false);

    expect(m.getCurrentFacts({ entity: "Acme" }).map((f) => f.object)).toEqual(["bob@acme.test"]);
    // Valid-time travel.
    expect(m.getCurrentFacts({ entity: "Acme", asOf: "2026-02-01T00:00:00.000Z" }).map((f) => f.object)).toEqual([
      "alice@acme.test",
    ]);
    const history = m.getFactHistory({ entity: "Acme" }).facts;
    expect(history.map((f) => f.object)).toEqual(["alice@acme.test", "bob@acme.test"]);
    core.close();
  });

  test("role-scoped facts stay private to the role; multi-valued predicates accumulate", () => {
    const core = new HelmCore({ seedDefaults: true });
    const builder = core.getRole("builder");
    if (!builder) throw new Error("seed");
    core.memory.upsertFact({ entity: "repo", predicate: "deploy_cmd", object: "make ship", scopeRoleId: builder.id });
    expect(core.memory.getCurrentFacts({ entity: "repo" })).toHaveLength(0);
    expect(core.memory.getCurrentFacts({ entity: "repo", scopeRoleId: builder.id })).toHaveLength(1);

    core.memory.upsertFact({ entity: "Dana", predicate: "works_with", object: "Eli", multiValued: true });
    core.memory.upsertFact({ entity: "Dana", predicate: "works_with", object: "Fay", multiValued: true });
    expect(core.memory.getCurrentFacts({ entity: "Dana" }).map((f) => f.object).sort()).toEqual(["Eli", "Fay"]);
    core.close();
  });

  test("neighborhood traversal and source of record", () => {
    const core = new HelmCore();
    const m = core.memory;
    m.upsertFact({ entity: "Dana", predicate: "manages", object: "Platform Team" });
    m.upsertFact({ entity: "Platform Team", predicate: "owns", object: "billing-service" });
    m.upsertFact({ entity: "billing-service", predicate: "language", object: "Go" });
    m.upsertFact({ entity: "Unrelated", predicate: "is", object: "noise" });
    m.upsertFact({ entity: "invoices", predicate: "lives_in", object: "Finance Drive / Invoices 2026", factType: "source_of_record", confidence: 0.9 });

    const one = m.getNeighborhood("Dana", { depth: 1 });
    expect(one.edges.map((e) => e.predicate)).toEqual(["manages"]);
    const three = m.getNeighborhood("Dana", { depth: 3 });
    expect(three.nodes).toEqual(expect.arrayContaining(["Dana", "Platform Team", "billing-service"]));
    expect(three.edges.map((e) => e.predicate).sort()).toEqual(["language", "manages", "owns"]);
    expect(three.nodes).not.toContain("Unrelated");

    expect(m.getSourceOfRecord("Invoices")?.object).toBe("Finance Drive / Invoices 2026");
    expect(m.getSourceOfRecord("unknown")).toBeUndefined();
    core.close();
  });
});

describe("tier 1: hybrid FTS5 + vector search", () => {
  test("FTS5 index is maintained by triggers", () => {
    const core = new HelmCore();
    core.memory.recordEpisode({ content: "Customer reported checkout timeout on mobile", actor: "support" });
    const rows = core.db.all<{ id: string }>(
      "SELECT e.id FROM memory_episodes_fts f JOIN memory_episodes e ON e.rowid = f.rowid WHERE memory_episodes_fts MATCH 'checkout'",
    );
    expect(rows).toHaveLength(1);
    core.close();
  });

  test("episodes rank by lexical + vector similarity, vector catches inflections FTS misses, recency breaks ties", async () => {
    const t = testClock("2026-06-01T00:00:00.000Z");
    const core = new HelmCore({ clock: t.clock });
    const m = core.memory;
    m.recordEpisode({ content: "Stripe webhook signature verification failed in production", occurredAt: "2026-05-01T00:00:00.000Z" });
    m.recordEpisode({ content: "Team lunch is moved to Thursday", occurredAt: "2026-05-30T00:00:00.000Z" });
    m.recordEpisode({ content: "Rotated the webhooks signing secret after verifying the failures", occurredAt: "2026-05-31T00:00:00.000Z" });

    const hits = await m.searchEpisodes("stripe webhook verification failure");
    expect(hits[0]?.episode.content).toContain("Stripe webhook");
    expect(hits[0]?.matchedBy).toBe("hybrid");
    expect(hits.map((h) => h.episode.content)).not.toContain("Team lunch is moved to Thursday");

    // A typo shares no FTS term with the stored text, but hashed char-trigram vectors still connect them.
    const fuzzy = await m.searchEpisodes("verificaton");
    expect(fuzzy.length).toBeGreaterThan(0);
    expect(fuzzy.every((h) => h.matchedBy === "vector")).toBe(true);
    expect(fuzzy.map((h) => h.episode.content).filter((c) => /verif/i.test(c))).toHaveLength(2);
    expect(fuzzy.map((h) => h.episode.content)).not.toContain("Team lunch is moved to Thursday");

    // Embeddings were cached locally and are reused.
    const cached = core.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_embeddings WHERE kind = 'episode'")?.n;
    expect(cached).toBe(3);
    core.close();
  });

  test("memory.search over current facts with graph boost and a pluggable embedder", async () => {
    let calls = 0;
    const base = new HashEmbedder(128);
    const counting: Embedder = {
      id: "counting-128",
      dims: 128,
      embed(texts) {
        calls += texts.length;
        return base.embed(texts);
      },
    };
    const core = new HelmCore({ embedder: counting });
    const m = core.memory;
    m.upsertFact({ entity: "Acme Corp", predicate: "plan", object: "Enterprise" });
    m.upsertFact({ entity: "Acme Corp", predicate: "renewal_date", object: "2027-01-15" });
    m.upsertFact({ entity: "Globex", predicate: "plan", object: "Starter" });
    const old = m.upsertFact({ entity: "Globex", predicate: "csm", object: "Pat" });
    m.upsertFact({ entity: "Globex", predicate: "csm", object: "Quinn" });

    const { hits } = await m.searchMemory({ query: "When does Acme Corp renew?", limit: 5 });
    expect(hits[0]?.fact.entity).toBe("Acme Corp");
    expect(hits.every((h) => h.fact.id !== old.fact.id)).toBe(true); // superseded facts are not current

    const csm = await m.searchMemory({ query: "Globex csm" });
    expect(csm.hits.map((h) => h.fact.object)).toContain("Quinn");
    expect(csm.hits.map((h) => h.fact.object)).not.toContain("Pat");

    const before = calls;
    await m.searchMemory({ query: "Globex csm" });
    expect(calls - before).toBe(1); // only the query is embedded; fact vectors come from cache
    core.close();
  });

  test("hash embedder is deterministic and similarity-preserving", () => {
    const e = new HashEmbedder();
    const [a, b, c] = e.embed(["deploy the billing service", "deploying billing services", "favorite pizza toppings"]);
    expect(cosineSimilarity(a as Float32Array, e.embedOne("deploy the billing service"))).toBeCloseTo(1, 5);
    expect(cosineSimilarity(a as Float32Array, b as Float32Array)).toBeGreaterThan(cosineSimilarity(a as Float32Array, c as Float32Array));
  });

  test("timeline returns episodes chronologically per task", () => {
    const core = new HelmCore();
    const task = core.createTask({ title: "Timeline" });
    core.memory.recordEpisode({ content: "second", taskId: task.id, occurredAt: "2026-01-02T00:00:00.000Z" });
    core.memory.recordEpisode({ content: "first", taskId: task.id, occurredAt: "2026-01-01T00:00:00.000Z" });
    core.memory.recordEpisode({ content: "other task", occurredAt: "2026-01-01T12:00:00.000Z" });
    expect(core.memory.getTimeline({ taskId: task.id }).map((e) => e.content)).toEqual(["first", "second"]);
    core.close();
  });
});

describe("tier 3: working memory", () => {
  test("optimistic concurrency on blocks", () => {
    const core = new HelmCore();
    const block = core.memory.ensureWorkingBlock({ scope: "global", scopeId: "global", label: "project_brief", content: "v0" });
    expect(block.version).toBe(0);
    expect(core.memory.ensureWorkingBlock({ scope: "global", scopeId: "x", label: "project_brief" }).id).toBe(block.id);

    const { block: b1 } = core.memory.updateWorkingBlock({ id: block.id, content: "v1", expectedVersion: 0, updatedBy: "builder" });
    expect(b1.version).toBe(1);
    expect(b1.updatedBy).toBe("builder");
    try {
      core.memory.updateWorkingBlock({ id: block.id, content: "stale", expectedVersion: 0 });
      throw new Error("expected conflict");
    } catch (e) {
      expect((e as HelmError).code).toBe("conflict");
    }
    expect(core.memory.getWorkingBlock(block.id)?.content).toBe("v1");
    expect(core.memory.getContextBlocks().map((b) => b.label)).toEqual(["project_brief"]);
    core.close();
  });

  test("read-only SQL helper accepts safe SELECTs and rejects everything else", () => {
    const core = new HelmCore();
    core.createTask({ title: "Queryable" });
    const res = core.memory.queryReadOnlySql("SELECT key, title FROM v_tasks WHERE title LIKE ?", ["%Query%"]);
    expect(res.rows).toEqual([{ key: "T-1", title: "Queryable" }]);
    expect(res.columns).toEqual(["key", "title"]);

    const cte = core.memory.queryReadOnlySql(
      "WITH s AS (SELECT status, COUNT(*) AS n FROM tasks GROUP BY status) SELECT * FROM s -- trailing comment",
    );
    expect(cte.rows).toEqual([{ status: "backlog", n: 1 }]);
    expect(core.memory.queryReadOnlySql("SELECT 'drop table x' AS s").rows).toEqual([{ s: "drop table x" }]);

    const bad = [
      "DELETE FROM tasks",
      "SELECT * FROM tasks; DROP TABLE tasks",
      "SELECT * FROM op_log",
      "SELECT * FROM settings",
      "SELECT * FROM tasks, leases",
      "SELECT * FROM sqlite_master",
      "PRAGMA table_info(tasks)",
      'SELECT * FROM "op_log"',
      "SELECT * FROM main.tasks",
      "ATTACH DATABASE '/tmp/x' AS x",
    ];
    for (const sql of bad) expect(() => validateReadOnlySql(sql)).toThrow();
    // query_only is restored afterwards: writes still work.
    expect(() => core.createTask({ title: "Still writable" })).not.toThrow();
    core.close();
  });
});

describe("boundary proposals", () => {
  test("approving a proposal materializes its allowance; plain proposals become rule facts", () => {
    const core = new HelmCore({ seedDefaults: true });
    const support = core.getRole("support");
    if (!support) throw new Error("seed");

    const p = core.memory.createBoundaryProposal({
      title: "Let Support reply in #help",
      rationale: "Owner approved 5 identical replies this week",
      proposedRule: "Support may post replies in #help without asking",
      materialize: {
        kind: "allowance",
        allowance: { roleId: support.id, toolPattern: "slack.post_message", targetPattern: "#help", maxUsesPerDay: 20 },
      },
    });
    expect(p.status).toBe("pending");
    expect(core.memory.listBoundaryProposals({ status: "pending" }).items).toHaveLength(1);

    const emitted: unknown[] = [];
    core.subscribe((event) => {
      if (event.type === "allowance.changed") {
        emitted.push({ allowance: event.allowance, proposalStatus: core.memory.getBoundaryProposal(p.id)?.status });
      }
    });
    const resolved = core.memory.resolveBoundaryProposal({ id: p.id, approve: true });
    expect(resolved.proposal.status).toBe("approved");
    expect(resolved.materialized?.kind).toBe("allowance");
    const allowance = core.policy.getAllowance(resolved.materialized?.entityId as string);
    expect(allowance?.toolPattern).toBe("slack.post_message");
    expect(allowance?.maxUsesPerDay).toBe(20);
    expect(emitted).toEqual([{ allowance, proposalStatus: "approved" }]);
    expect(() => core.memory.resolveBoundaryProposal({ id: p.id, approve: false })).toThrow();

    const plain = core.memory.createBoundaryProposal({ title: "no_friday_deploys", proposedRule: "Never deploy on Fridays" });
    const r2 = core.memory.resolveBoundaryProposal({ id: plain.id, approve: true });
    expect(r2.materialized?.kind).toBe("fact");
    expect(core.memory.getCurrentFacts({ entity: "boundary", factType: "rule" })[0]?.object).toBe("Never deploy on Fridays");

    const rejected = core.memory.createBoundaryProposal({ title: "x", proposedRule: "y" });
    expect(core.memory.resolveBoundaryProposal({ id: rejected.id, approve: false }).proposal.status).toBe("rejected");
    core.close();
  });

  test("policy-rule proposals prepend a rule to the role's profile", () => {
    const core = new HelmCore({ seedDefaults: true });
    const growth = core.getRole("growth");
    if (!growth) throw new Error("seed");
    const p = core.memory.createBoundaryProposal({
      title: "Growth may publish changelog",
      proposedRule: "Publishing the changelog is allowed",
      materialize: {
        kind: "policy_rule",
        roleId: growth.id,
        rule: { id: "growth-changelog", description: "", toolPattern: "docs.publish", targetPattern: "changelog", verdict: "allow" },
      },
    });
    core.memory.resolveBoundaryProposal({ id: p.id, approve: true });
    expect(core.getRole("growth")?.policyProfile.rules[0]?.id).toBe("growth-changelog");
    core.close();
  });
});
