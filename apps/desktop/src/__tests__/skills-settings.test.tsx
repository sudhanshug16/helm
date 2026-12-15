import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILTIN_SKILLS, skillIdForSlug, type HelmStreamEvent, type Skill } from "@helm/protocol";
import { AgentForm } from "../components/AgentForm";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { parseScopeTools, SkillRow, SkillsSettings, skillFormInput, sortSkills } from "../views/SkillsSettings";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const at = "2026-01-01T00:00:00.000Z";
const builtins: Skill[] = BUILTIN_SKILLS.map((b) => ({
  id: skillIdForSlug(b.slug), slug: b.slug, title: b.title, description: b.description, body: b.body, builtin: true,
  defaultEffort: b.defaultEffort, ...(b.scopeTools && { scopeTools: b.scopeTools }), createdAt: at, updatedAt: at,
}));
const custom: Skill = { id: skillIdForSlug("vendor-payments"), slug: "vendor-payments", title: "Vendor payments", description: "Pay vendors via S2B", body: "# Vendor payments", builtin: false, createdAt: at, updatedAt: at };
const archived: Skill = { ...custom, id: skillIdForSlug("old"), slug: "old", title: "Old runbook", archivedAt: at };

describe("Skills settings", () => {
  test("lists skills with built-ins badged first, archived last; built-ins cannot be archived", () => {
    expect(sortSkills([archived, custom, ...builtins]).map((s) => s.slug)).toEqual(["browser", "builder", "general", "vendor-payments", "old"]);
    renderState({ skills: [archived, custom, ...builtins] });
    const html = renderToStaticMarkup(<SkillsSettings />);
    expect(html).toContain("New skill");
    expect(html.match(/Built-in/g)).toHaveLength(3);
    expect(html).toContain('data-skill="vendor-payments"');
    expect(html).toContain("Pay vendors via S2B");
    expect(html).toContain("Tools: helm_browser_*, skill_read");
    expect(html).toContain('aria-label="Archive Vendor payments"');
    expect(html).toContain('aria-label="Restore Old runbook"');
    expect(html).not.toContain('aria-label="Archive Browser worker"');
    expect(html).toContain('aria-label="Edit Browser worker"');
    expect(html.indexOf('data-skill="browser"')).toBeLessThan(html.indexOf('data-skill="old"'));
  });

  test("a row shows effort and archived state", () => {
    const row = renderToStaticMarkup(<SkillRow skill={{ ...archived, defaultEffort: "low" }} onEdit={() => {}} onArchive={() => {}} />);
    expect(row).toContain("Archived");
    expect(row).toContain("effort low");
  });

  test("form fields map to skills.upsert input", () => {
    expect(parseScopeTools("")).toBeNull();
    expect(parseScopeTools("helm_browser_*, skill_read\nslack_*")).toEqual(["helm_browser_*", "skill_read", "slack_*"]);
    expect(skillFormInput({ slug: " refunds ", title: " Refunds ", description: " Issue refunds ", body: "# Refunds", effort: "", scopeTools: "" }))
      .toEqual({ slug: "refunds", title: "Refunds", description: "Issue refunds", body: "# Refunds", defaultEffort: null, scopeTools: null });
    expect(skillFormInput({ slug: "x", title: "X", description: "", body: "", effort: "low", scopeTools: "skill_*" }))
      .toMatchObject({ defaultEffort: "low", scopeTools: ["skill_*"] });
  });

  test("skill.updated events upsert the store's skills", () => {
    const state = { ...useHelmStore.getState(), skills: [custom] };
    const next = applyEvent(state, { type: "skill.updated", skill: { ...custom, description: "Changed" } } as HelmStreamEvent);
    expect(next.skills).toEqual([{ ...custom, description: "Changed" }]);
    const added = applyEvent(state, { type: "skill.updated", skill: builtins[0]! } as HelmStreamEvent);
    expect(added.skills?.map((s) => s.slug).sort()).toEqual(["general", "vendor-payments"]);
  });

  test("Settings has a Skills page wired to skills.* RPCs", () => {
    const source = readFileSync(join(import.meta.dir, "..", "store/useHelmStore.ts"), "utf8");
    for (const method of ['"skills.list"', '"skills.upsert"', '"skills.archive"']) expect(source).toContain(method);
  });
});

describe("one Helm agent", () => {
  test("setting up Helm offers no persona role packs", () => {
    const html = renderToStaticMarkup(<AgentForm close={() => {}} />);
    expect(html).toContain("Set up Helm");
    expect(html).not.toContain("Role Pack templates");
    for (const persona of ["Orchestrator", "BizOps", "Growth", "Support"]) expect(html).not.toContain(`>${persona}<`);
    expect(html).toContain('value="Helm"');
  });
});
