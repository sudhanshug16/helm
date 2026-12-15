import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_SKILL_SLUGS, skillIdForSlug, type HelmStreamEvent } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { replicatedSnapshot, syncPair } from "./helpers";


describe("built-in skills", () => {
  test("seeds general, builder and browser once, with their effort and tool scope", () => {
    const core = new HelmCore();
    expect(core.skills.list()).toEqual([]);
    expect(core.oplog.count()).toBe(0);
    expect(core.skills.seedBuiltins()).toBe(3);
    const bySlug = Object.fromEntries(core.skills.list().map((s) => [s.slug, s]));
    expect(Object.keys(bySlug).sort()).toEqual([...BUILTIN_SKILL_SLUGS].sort());
    expect(bySlug.browser).toMatchObject({ id: skillIdForSlug("browser"), builtin: true, defaultEffort: "low", scopeTools: ["helm_browser_*", "skill_read"] });
    expect(bySlug.browser?.body).toContain("browser work only");
    expect(bySlug.builder).toMatchObject({ builtin: true, defaultEffort: "high" });
    expect(bySlug.builder?.body).toMatch(/verify/i);
    expect(bySlug.builder?.scopeTools).toBeUndefined();
    expect(bySlug.general).toMatchObject({ builtin: true, defaultEffort: "high" });

    const ops = core.oplog.count();
    expect(core.skills.seedBuiltins()).toBe(0);
    expect(core.oplog.count()).toBe(ops);
  });

  test("seedDefaults seeds the built-ins next to the canonical Helm agent", () => {
    const core = new HelmCore({ seedDefaults: true });
    expect(core.listRoles().map((r) => r.slug)).toEqual(["helm"]);
    expect(core.skills.list().map((s) => s.slug).sort()).toEqual(["browser", "builder", "general"]);
  });

  test("pods that seed independently converge on one row per built-in", () => {
    const a = new HelmCore();
    const b = new HelmCore();
    a.skills.seedBuiltins();
    b.skills.seedBuiltins();
    syncPair(a, b);
    expect(a.skills.list()).toHaveLength(3);
    expect(replicatedSnapshot(a).skills).toEqual(replicatedSnapshot(b).skills);
    // A real edit wins over the seed on both pods.
    a.skills.upsert({ slug: "builder", description: "Ship it" });
    syncPair(a, b);
    expect(b.skills.getBySlug("builder")?.description).toBe("Ship it");
    expect(b.skills.getBySlug("builder")?.builtin).toBe(true);
  });
});

describe("skill store CRUD", () => {
  test("upsert by slug, partial updates, clearing fields, archive / restore, events", () => {
    const core = new HelmCore();
    const events: HelmStreamEvent[] = [];
    core.subscribe((e) => events.push(e));
    const rev = core.memory.memoryRev;

    const created = core.skills.upsert({ slug: "vendor-payments", body: "# Vendor payments\n\n- Use S2B", description: "Pay vendors", scopeTools: ["helm_browser_*"], defaultEffort: "medium" });
    expect(created).toMatchObject({ id: skillIdForSlug("vendor-payments"), slug: "vendor-payments", title: "Vendor payments", builtin: false, scopeTools: ["helm_browser_*"], defaultEffort: "medium" });
    expect(core.memory.memoryRev).toBeGreaterThan(rev);
    expect(events.filter((e) => e.type === "skill.updated")).toHaveLength(1);

    const updated = core.skills.upsert({ slug: "vendor-payments", title: "S2B payments", scopeTools: null, defaultEffort: null });
    expect(updated).toMatchObject({ title: "S2B payments", description: "Pay vendors", body: "# Vendor payments\n\n- Use S2B" });
    expect(updated.scopeTools).toBeUndefined();
    expect(updated.defaultEffort).toBeUndefined();

    expect(core.skills.resolve(created.id)?.slug).toBe("vendor-payments");
    expect(core.skills.resolve("guide:vendor-payments")?.id).toBe(created.id);

    const archived = core.skills.archive(created.id);
    expect(archived.archivedAt).toBeString();
    expect(core.skills.list().map((s) => s.slug)).not.toContain("vendor-payments");
    expect(core.skills.list({ includeArchived: true }).map((s) => s.slug)).toContain("vendor-payments");
    // Upserting an archived slug restores it.
    expect(core.skills.upsert({ slug: "vendor-payments", body: "v2" }).archivedAt).toBeUndefined();

    expect(() => core.skills.upsert({ slug: "Bad Slug" })).toThrow();
    core.skills.seedBuiltins();
    expect(() => core.skills.archive(skillIdForSlug("browser"))).toThrow(/cannot be archived/);
    // UNIQUE(slug) holds because ids derive from the immutable slug.
    expect(() => core.db.run("INSERT INTO skills (id, slug, title, created_at, updated_at) VALUES ('x', 'browser', 't', '', '')")).toThrow();
  });

  test("skills.* RPCs", async () => {
    const core = new HelmCore();
    core.skills.seedBuiltins();
    const rpc = createRpcHandlers(core);
    const up = await dispatchRpc(rpc, { id: "1", method: "skills.upsert", params: { slug: "refunds", title: "Refunds", body: "# Refunds" } });
    expect(up).toMatchObject({ ok: true, result: { skill: { slug: "refunds", title: "Refunds" } } });
    const id = (up as { result: { skill: { id: string } } }).result.skill.id;
    expect(await dispatchRpc(rpc, { id: "2", method: "skills.get", params: { slug: "refunds" } })).toMatchObject({ ok: true, result: { skill: { id, body: "# Refunds" } } });
    expect(await dispatchRpc(rpc, { id: "3", method: "skills.get", params: { id } })).toMatchObject({ ok: true });
    expect(await dispatchRpc(rpc, { id: "4", method: "skills.archive", params: { id } })).toMatchObject({ ok: true, result: { skill: { archivedAt: expect.any(String) } } });
    const list = await dispatchRpc(rpc, { id: "5", method: "skills.list", params: {} });
    expect((list as { result: { skills: { slug: string }[] } }).result.skills.map((s) => s.slug)).toEqual(["browser", "builder", "general"]);
    const all = await dispatchRpc(rpc, { id: "6", method: "skills.list", params: { includeArchived: true } });
    expect((all as { result: { skills: unknown[] } }).result.skills).toHaveLength(4);
    expect(await dispatchRpc(rpc, { id: "7", method: "skills.get", params: { slug: "nope" } })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("legacy guide:* migration", () => {
  const legacyPod = () => {
    const core = new HelmCore();
    const project = core.createProject({ name: "Ops" });
    core.memory.createWorkingBlock({ label: "guide:vendor-payments", content: "# Vendor payments\n\nGlobal copy" });
    core.memory.createWorkingBlock({ label: "guide:vendor-payments", content: "# Vendor payments\n\nProject copy", projectId: project.id });
    core.memory.createWorkingBlock({ label: "guide:slack-login", content: "# Slack browser login\n\nOpen Slack and use SSO.", projectId: project.id });
    core.memory.createWorkingBlock({ label: "guide:empty", content: "   " });
    core.memory.createWorkingBlock({ label: "owner-prefs", content: "terse" });
    core.memory.upsertFact({ entity: "guide:vendor-payments", predicate: "description", object: "Pay vendors through the S2B portal" });
    return core;
  };

  test("moves guide blocks + descriptions into skills deterministically and idempotently", () => {
    const core = legacyPod();
    expect(core.skills.migrateLegacyGuides()).toEqual({ skills: 2 });
    const vp = core.skills.getBySlug("vendor-payments")!;
    expect(vp).toMatchObject({ id: skillIdForSlug("vendor-payments"), title: "Vendor payments", description: "Pay vendors through the S2B portal", builtin: false });
    expect(vp.body).toContain("Global copy"); // global scope wins over project
    expect(core.skills.getBySlug("slack-login")).toMatchObject({ title: "Slack browser login", description: "" });
    expect(core.skills.getBySlug("empty")).toBeUndefined();
    expect(core.skills.getBySlug("owner-prefs")).toBeUndefined();

    const ops = core.oplog.count();
    expect(core.skills.migrateLegacyGuides()).toEqual({ skills: 0 });
    expect(core.oplog.count()).toBe(ops);
    // An owner edit is never overwritten by a re-run.
    core.skills.upsert({ slug: "vendor-payments", body: "edited" });
    core.skills.migrateLegacyGuides();
    expect(core.skills.getBySlug("vendor-payments")?.body).toBe("edited");
  });

  test("two pods migrating the same legacy rows converge on the same skills", () => {
    const a = legacyPod();
    const b = new HelmCore();
    syncPair(a, b);
    a.skills.migrateLegacyGuides();
    b.skills.migrateLegacyGuides();
    syncPair(a, b);
    expect(replicatedSnapshot(a).skills).toEqual(replicatedSnapshot(b).skills);
    expect(b.skills.list().map((s) => s.slug)).toEqual(["slack-login", "vendor-payments"]);
  });

  test("runs at startup when an existing database is reopened", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-skills-"));
    try {
      const path = join(dir, "helm.db");
      const first = HelmCore.open(path);
      first.memory.createWorkingBlock({ label: "guide:refunds", content: "# Refunds\n- Stripe" });
      expect(first.skills.getBySlug("refunds")).toBeUndefined();
      first.close();
      const reopened = HelmCore.open(path);
      expect(reopened.skills.getBySlug("refunds")?.body).toContain("Stripe");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
