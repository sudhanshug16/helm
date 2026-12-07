import { describe, expect, test } from "bun:test";
import { RpcMethods } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { testClock } from "./helpers";

function seeded() {
  const t = testClock("2026-06-01T00:00:00.000Z");
  const core = new HelmCore({ clock: t.clock });
  const m = core.memory;
  m.recordEpisode({ kind: "note", content: "# Living guide\nDeploys happen on Fridays after the release checklist.",
    metadata: { title: "MEMORY.md", path: "MEMORY.md", docKind: "core_doc" }, occurredAt: "2026-05-01T00:00:00.000Z" });
  m.recordEpisode({ kind: "note", content: `# Owner queue\n${"Backlog entry for triage.\n".repeat(40_000)}Final item: rotate the webhook secret.`,
    metadata: { path: "owner-queue.md" }, occurredAt: "2026-05-02T00:00:00.000Z" });
  m.recordEpisode({ kind: "note", content: "Run the browser QA checklist before shipping UX.",
    metadata: { title: "QA skill", path: "custom-skills/qa-browser/SKILL.md" }, occurredAt: "2026-05-03T00:00:00.000Z" });
  m.recordEpisode({ kind: "message", content: "Customer asked about invoices", occurredAt: "2026-05-04T00:00:00.000Z" });
  return { core, t };
}

describe("memory browsing", () => {
  test("listEpisodes lists newest first with previews, kind filter and total", () => {
    const { core } = seeded();
    const all = core.memory.listEpisodes();
    expect(all.total).toBe(4);
    expect(all.episodes.map((e) => e.occurredAt)).toEqual([
      "2026-05-04T00:00:00.000Z", "2026-05-03T00:00:00.000Z", "2026-05-02T00:00:00.000Z", "2026-05-01T00:00:00.000Z",
    ]);
    const queue = all.episodes.find((e) => e.metadata.path === "owner-queue.md")!;
    expect(queue.truncated).toBe(true);
    expect(queue.content.length).toBe(4000);
    expect(queue.contentLength).toBeGreaterThan(900_000);
    expect(all.episodes.find((e) => e.metadata.path === "MEMORY.md")?.truncated).toBe(false);

    const notes = core.memory.listEpisodes({ kind: "note", limit: 2 });
    expect(notes.total).toBe(3);
    expect(notes.episodes).toHaveLength(2);
    expect(notes.episodes.every((e) => e.kind === "note")).toBe(true);
    core.close();
  });

  test("listEpisodes query matches content via FTS and metadata via LIKE, with snippets", () => {
    const { core } = seeded();
    const deploy = core.memory.listEpisodes({ query: "fridays deploys" });
    expect(deploy.total).toBe(1);
    expect(deploy.episodes[0]?.metadata.path).toBe("MEMORY.md");
    expect(deploy.episodes[0]?.snippet).toContain("Fridays");

    // A match deep inside an 800 KB document still yields a snippet at the match.
    const webhook = core.memory.listEpisodes({ query: "webhook" });
    expect(webhook.episodes.map((e) => e.metadata.path)).toEqual(["owner-queue.md"]);
    expect(webhook.episodes[0]?.snippet).toContain("rotate the webhook secret");
    expect(webhook.episodes[0]?.content.length).toBe(4000);

    // Metadata-only match (the path), and FTS-hostile syntax falls back safely.
    expect(core.memory.listEpisodes({ query: "SKILL.md" }).episodes.map((e) => e.metadata.title)).toEqual(["QA skill"]);
    expect(() => core.memory.listEpisodes({ query: '"unbalanced AND (' })).not.toThrow();
    expect(core.memory.listEpisodes({ query: "100%_literal" }).total).toBe(0);
    core.close();
  });

  test("listFacts returns recent facts, entity counts and totals; onlyCurrent hides superseded versions", () => {
    const { core, t } = seeded();
    const m = core.memory;
    m.upsertFact({ entity: "Acme", predicate: "billing_contact", object: "alice@acme.test" });
    m.upsertFact({ entity: "Acme", predicate: "plan", object: "enterprise" });
    m.upsertFact({ entity: "Dana", predicate: "role", object: "CTO" });
    t.set("2026-06-02T00:00:00.000Z");
    m.upsertFact({ entity: "Acme", predicate: "billing_contact", object: "bob@acme.test" });

    const current = m.listFacts();
    expect(current.total).toBe(3);
    expect(current.facts[0]?.object).toBe("bob@acme.test");
    expect(current.entities).toEqual([{ entity: "Acme", count: 2 }, { entity: "Dana", count: 1 }]);

    const everything = m.listFacts({ onlyCurrent: false });
    expect(everything.total).toBe(4);
    expect(everything.entities[0]).toEqual({ entity: "Acme", count: 3 });

    const acme = m.listFacts({ entity: "Acme", onlyCurrent: false, limit: 2 });
    expect(acme.total).toBe(3);
    expect(acme.facts).toHaveLength(2);
    expect(acme.facts.every((f) => f.entity === "Acme")).toBe(true);
    core.close();
  });

  test("RPC: memory.episodes.list / get, memory.facts.list, and memory.search returning episodes", async () => {
    const { core } = seeded();
    core.memory.upsertFact({ entity: "deploys", predicate: "happen_on", object: "Fridays" });
    const handlers = createRpcHandlers(core);
    const rpc = async (method: string, params: unknown) => {
      const res = await dispatchRpc(handlers, { id: "1", method, params });
      if (!res.ok) throw new Error(res.error.message);
      return res.result as any;
    };
    const listed = RpcMethods["memory.episodes.list"].output.parse(await rpc("memory.episodes.list", {}));
    expect(listed.total).toBe(4);
    const big = listed.episodes.find((e) => e.truncated)!;
    const full = RpcMethods["memory.episodes.get"].output.parse(await rpc("memory.episodes.get", { id: big.id }));
    expect(full.episode.content.length).toBe(big.contentLength!);
    await expect(rpc("memory.episodes.get", { id: "missing" })).rejects.toThrow("not found");

    const facts = RpcMethods["memory.facts.list"].output.parse(await rpc("memory.facts.list", {}));
    expect(facts.entities).toEqual([{ entity: "deploys", count: 1 }]);

    const search = RpcMethods["memory.search"].output.parse(await rpc("memory.search", { query: "fridays deploys" }));
    expect(search.hits.map((h) => h.fact.object)).toContain("Fridays");
    expect(search.episodes?.map((e) => e.metadata.path)).toEqual(["MEMORY.md"]);
    expect(search.episodes?.[0]?.content.length).toBeLessThanOrEqual(600);
    // Older clients that only read `hits` keep working: the schema still accepts a hits-only payload.
    expect(RpcMethods["memory.search"].output.safeParse({ hits: [] }).success).toBe(true);
    core.close();
  });
});
