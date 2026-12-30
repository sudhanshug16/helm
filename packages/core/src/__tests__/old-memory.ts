import { deterministicId, newId } from "@helm/protocol";
import type { HelmCore } from "../core";
import type { Fields } from "../oplog/sync";

/* Rows of the old memory, written as Helm did before Matters became its only memory. */

const iso = (core: HelmCore) => core.clock().toISOString();

/** A fact. Like then, one with the same entity, predicate and scope replaces the current one. Returns its id. */
export function oldFact(core: HelmCore, entity: string, predicate: string, object: string, row: Fields = {}): string {
  const id = newId("memory");
  const now = iso(core);
  const current = core.db.get<{ id: string }>(
    `SELECT id FROM memory_facts WHERE entity = ? AND predicate = ? AND scope_project_id IS ? AND superseded_by IS NULL AND valid_until IS NULL`,
    entity, predicate, (row.scope_project_id as string | undefined) ?? null);
  core.oplog.commit("memory_facts", id, "upsert", {
    id, entity, predicate, object, fact_type: "entity", scope_role_id: null, scope_project_id: null, confidence: 1, provenance_json: "[]",
    valid_from: now, valid_until: null, ingested_at: now, superseded_by: null, ...row,
  });
  if (current) core.oplog.commit("memory_facts", current.id, "patch", { valid_until: now, superseded_by: id });
  return id;
}

export const endFact = (core: HelmCore, id: string): void => void core.oplog.commit("memory_facts", id, "patch", { valid_until: iso(core) });

export function oldBlock(core: HelmCore, label: string, content: string, row: Fields = {}): string {
  const id = newId("block");
  core.oplog.commit("working_memory_blocks", id, "upsert", {
    id, scope: "global", scope_id: "global", label, content, version: 0, updated_by: "owner", updated_at: iso(core), ...row,
  });
  return id;
}

export const editBlock = (core: HelmCore, id: string, content: string, version = 1): void =>
  void core.oplog.commit("working_memory_blocks", id, "patch", { content, version, updated_by: "owner", updated_at: iso(core) });

export function oldEpisode(core: HelmCore, content: string, row: Fields = {}): string {
  const id = newId("memory");
  const now = iso(core);
  core.oplog.commit("memory_episodes", id, "append", {
    id, kind: "note", role_id: null, task_id: null, thread_id: null, project_id: null, actor: "", content, metadata_json: "{}",
    occurred_at: now, created_at: now, ...row,
  });
  return id;
}

/** The Matter an older Helm made of an entity's facts at its start. */
export function firstCopy(core: HelmCore, entity: string): string {
  const facts = core.db.all<{ id: string; predicate: string; object: string; valid_from: string }>(
    "SELECT * FROM memory_facts WHERE entity = ? AND superseded_by IS NULL AND valid_until IS NULL ORDER BY valid_from, id", entity);
  const line = (f: (typeof facts)[number]) => `${f.predicate.replace(/_/g, " ")}: ${f.object}`;
  const id = deterministicId("matter", `migration:entity:${entity}`, Date.parse(facts[0]!.valid_from) || 0);
  const evidence = facts.map((f) => ({ sourceKind: "migration" as const, sourceKey: `fact:${f.id}`, body: `${entity} ${line(f)}`, occurredAt: f.valid_from }));
  core.matters.create({ id, title: entity, summary: facts.map(line).join("; "), evidence: evidence[0]! }, { seed: true });
  for (const e of evidence.slice(1)) core.matters["attachEvidence"](id, e, "append", { seed: true });
  return id;
}
