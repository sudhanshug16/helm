import { slugifySkillName, type OpLogEntry } from "@helm/protocol";
import type { HelmDatabase } from "../db/database";
import type { CoreContext } from "../repositories/context";
import { getLocalMeta, setLocalMeta } from "../repositories/settings";
import type { SkillStore } from "../skills/skill-store";
import { sourceId } from "../util/canonical";
import { compact, parseJson } from "../util/rows";
import type { MatterEvidenceInput, MatterStore } from "./matters";

/**
 * What Helm remembered before Matters: facts, memory blocks and episodes. Nothing here writes those rows any more, and
 * none are ever removed, but an older Helm on another computer still adds some and syncs them.
 *
 * Each fact and each text of a block that no Matter has becomes one Matter, with ids made from the old row, so every
 * computer makes the same one. It is written once: whatever people do with it afterwards, nothing here touches it again.
 */

type FactRow = Record<"id" | "entity" | "predicate" | "object" | "fact_type" | "provenance_json" | "valid_from" | "ingested_at", string> &
  Record<"scope_role_id" | "scope_project_id", string | null> & { confidence: number };

type BlockRow = Record<"id" | "scope" | "scope_id" | "label" | "content" | "updated_by" | "updated_at", string> & { version: number };

interface TeamNote {
  label: string;
  content: string;
  skill?: string;
}

export type OldEpisode = Record<"id" | "kind" | "actor" | "content" | "metadata_json" | "occurred_at" | "created_at", string> &
  Record<"task_id" | "task" | "thread_id" | "thread" | "project_id" | "project", string | null>;

/** Replaced (`superseded_by`) and ended (`valid_until`) facts are history: no reader ever showed them as true. `?` is now. */
const CURRENT = "f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > ?)";
/** The slug of the skill that a `guide:*` name is for. */
export const guideSlug = (name: string): string | undefined => (/^guide:/i.test(name) ? slugifySkillName(name.slice(6)) : undefined);

/** The tables that decide what there is to copy. */
const SOURCES = ["memory_facts", "working_memory_blocks", "skills"];
export const touchesOldMemory = (op: Pick<OpLogEntry, "payload">): boolean => SOURCES.includes(op.payload.table as string);
/** The last op when the last copy ran. */
const DONE_META = "old_memory_copied";

/** The first readable time, as UTC. One without a zone is read as UTC, so every computer reads the same. */
function time(...values: string[]): string {
  for (const value of values) {
    if (!/^\d{4}-\d\d-\d\d/.test(value)) continue;
    const at = Date.parse(value.length === 10 || /(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`);
    if (Number.isFinite(at)) return new Date(at).toISOString();
  }
  return new Date(0).toISOString();
}

export class OldMemory {
  private readonly db: HelmDatabase;

  constructor(
    private readonly ctx: CoreContext,
    private readonly matters: MatterStore,
    private readonly skills: SkillStore,
  ) {
    this.db = ctx.db;
  }

  /** Copy what Matters does not have yet: all of it or, when anything fails, nothing. */
  carryOver(): void {
    if (!this.db.get("SELECT 1 FROM memory_facts UNION ALL SELECT 1 FROM working_memory_blocks LIMIT 1")) return;
    this.matters.batch(() => {
      const lastOp = () => this.db.get<{ op: number }>("SELECT COALESCE(MAX(seq), 0) AS op FROM op_log")!.op;
      const done = Number(getLocalMeta({ db: this.db }, DONE_META) ?? -1);
      if (lastOp() === done) return;
      if (done < 0 || this.db.get(`SELECT 1 FROM op_log WHERE seq > ? AND json_extract(payload_json, '$.table') IN ('${SOURCES.join("', '")}') LIMIT 1`, done)) {
        this.copyFacts();
        this.copyBlocks();
      }
      setLocalMeta({ db: this.db }, DONE_META, String(lastOp()));
    });
  }

  private copyFacts(): void {
    for (const f of this.db.all<FactRow>(
      `SELECT f.* FROM memory_facts f WHERE ${CURRENT}
         AND NOT EXISTS (SELECT 1 FROM matter_events WHERE source_kind = 'migration' AND source_key = 'fact:' || f.id)`,
      this.ctx.clock().toISOString(),
    )) {
      if (!`${f.entity}${f.predicate}${f.object}`.trim()) continue;
      const slug = f.predicate === "description" ? guideSlug(f.entity) : undefined;
      if (slug && this.skills.covers(slug, "description", f.object)) continue;
      const messageIds = parseJson<unknown>(f.provenance_json, []);
      const body = `${f.predicate.replace(/_/g, " ")}: ${f.object}`;
      this.copy(`fact:${f.id}`, f.entity, body, {
        sourceKind: "migration", sourceKey: `fact:${f.id}`, body, occurredAt: time(f.valid_from, f.ingested_at),
        metadata: compact({
          factType: f.fact_type,
          confidence: f.confidence < 1 ? f.confidence : undefined,
          messageIds: Array.isArray(messageIds) && messageIds.length ? messageIds : undefined,
        }),
      }, [["project", f.scope_project_id], ["role", f.scope_role_id]]);
    }
  }

  private copyBlocks(): void {
    for (const b of this.db.all<BlockRow>("SELECT * FROM working_memory_blocks")) {
      const body = b.content.trim();
      const sourceKey = `block:${b.id}`;
      const slug = guideSlug(b.label);
      if (!body || (slug && this.skills.covers(slug, "body", body)) ||
        this.db.get("SELECT 1 FROM matter_events WHERE source_kind = 'migration' AND source_key = ? AND body = ?", sourceKey, body)) continue;
      const firstLine = body.split("\n").map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
      this.copy(`${sourceKey}:${body}`, b.label, firstLine, {
        sourceKind: "migration", sourceKey, body, occurredAt: time(b.updated_at),
        metadata: { scope: b.scope, scopeId: b.scope_id, version: b.version, updatedBy: b.updated_by },
      }, ["project", "role", "task"].includes(b.scope) ? [[b.scope, b.scope_id]] : []);
    }
  }

  private copy(key: string, title: string, summary: string, evidence: MatterEvidenceInput, about: [string, string | null][]): void {
    const id = sourceId("matter", `old-memory:${key}`);
    if (this.matters.getMatter(id)) return;
    const associations = about.flatMap(([entityType, entityId]) => (entityId?.trim() ? [{ entityType, entityId, origin: "source_fact" as const }] : []));
    this.matters.create({ id, title: title.trim() || "Untitled", summary, evidence, associations }, { seed: true });
  }

  /* -------------------------------- reading ------------------------------- */

  /** Whether an older Helm stored this fact, true or not, on any of this person's computers. */
  hasFact(entity: string, predicate: string): boolean {
    return !!this.db.get("SELECT 1 FROM memory_facts WHERE entity = ? AND predicate = ?", entity, predicate);
  }

  hasGlobalBlock(label: string): boolean {
    return !!this.db.get("SELECT 1 FROM working_memory_blocks WHERE scope = 'global' AND label = ?", label);
  }

  /**
   * Rules and sources of record that are still true, and notes, all Global, as they were stored, and in a Matter that is not
   * archived. A guide that is a skill has none: it is in `skill`.
   */
  teamKnowledge(): { facts: Pick<FactRow, "entity" | "predicate" | "object">[]; blocks: TeamNote[] } {
    const shown = `EXISTS (SELECT 1 FROM matter_events e JOIN matter_event_links l ON l.event_id = e.id JOIN matters m ON m.id = l.matter_id
      WHERE m.archived_at IS NULL AND e.source_kind = 'migration'`;
    return {
      facts: this.db.all(
        `SELECT f.entity, f.predicate, f.object FROM memory_facts f
         WHERE ${CURRENT} AND f.fact_type IN ('rule', 'source_of_record') AND f.scope_role_id IS NULL AND f.scope_project_id IS NULL
           AND trim(f.object) <> '' AND ${shown} AND e.source_key = 'fact:' || f.id) ORDER BY f.entity, f.predicate, f.valid_from`,
        this.ctx.clock().toISOString(),
      ),
      blocks: this.db.all<{ id: string; label: string; content: string }>(
        "SELECT id, label, content FROM working_memory_blocks WHERE scope = 'global' ORDER BY label",
      ).filter((b) => b.content.trim()).flatMap(({ id, label, content }): TeamNote[] => {
        if (this.db.get(`SELECT 1 WHERE ${shown} AND e.source_key = ? AND e.body = ?)`, `block:${id}`, content.trim())) return [{ label, content }];
        const slug = guideSlug(label);
        return slug && this.skills.covers(slug, "body", content) ? [{ label, content, skill: slug }] : [];
      }),
    };
  }

  /** Changes when episodes are added. */
  episodeMark(): string | undefined {
    const { n, last } = this.db.get<{ n: number; last: number }>("SELECT COUNT(*) AS n, MAX(rowid) AS last FROM memory_episodes")!;
    return n ? `${n}:${last}` : undefined;
  }

  /** Visit every episode, oldest first, one at a time: they can be large. */
  eachEpisode(visit: (episode: OldEpisode) => void): void {
    this.db.scan<OldEpisode>(
      `SELECT e.id, e.kind, e.actor, e.content, e.metadata_json, e.occurred_at, e.created_at, e.task_id, e.thread_id, e.project_id,
         (SELECT 'T-' || t.key_num || ' ' || t.title FROM tasks t WHERE t.id = e.task_id) AS task,
         (SELECT h.title FROM threads h WHERE h.id = e.thread_id) AS thread,
         (SELECT p.name FROM projects p WHERE p.id = e.project_id) AS project
       FROM memory_episodes e ORDER BY e.occurred_at, e.id`,
      [],
      (e) => { visit(e); return true; },
    );
  }
}
