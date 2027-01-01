import {
  BUILTIN_SKILLS,
  Skill,
  SkillSlug,
  SkillUpsertInput,
  skillIdForSlug,
  slugifySkillName,
  type SkillEffort,
  type SkillId,
} from "@helm/protocol";
import { BUILD_AN_APP_SKILL, BUILD_AN_APP_SKILL_BODY } from "./built-in-apps-skill";
export { BUILD_AN_APP_SKILL, BUILD_AN_APP_SKILL_BODY };
import type { CoreContext } from "../repositories/context";
import { nowOf } from "../repositories/context";
import { conflict, notFound } from "../util/errors";
import { bool, compact, opt, parseJson } from "../util/rows";

interface SkillRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  body: string;
  builtin: number;
  scope_tools_json: string | null;
  default_effort: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export const skillFromRow = (r: SkillRow): Skill =>
  compact({
    id: r.id as SkillId,
    slug: r.slug,
    title: r.title,
    description: r.description,
    body: r.body,
    builtin: bool(r.builtin),
    scopeTools: r.scope_tools_json ? parseJson<string[] | undefined>(r.scope_tools_json, undefined) : undefined,
    defaultEffort: opt(r.default_effort) as SkillEffort | undefined,
    archivedAt: opt(r.archived_at),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

/** Fixed timestamp for seeded built-ins, so independently booted pods emit identical seed ops. */
const BUILTIN_SEED_AT = "2026-01-01T00:00:00.000Z";
const GUIDE_PREFIX = "guide:";
/** Scope preference when the same `guide:<slug>` exists in several scopes. */
const GUIDE_SCOPE_RANK: Record<string, number> = { global: 0, project: 1, role: 2, task: 3 };

/** First `# Heading` of a markdown body (frontmatter skipped). */
export function skillTitleOf(body: string): string | undefined {
  const text = body.replace(/^---\n[\s\S]*?\n---\n?/, "");
  return /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(text)?.[1]?.trim() || undefined;
}

/**
 * Replicated skills (`skills` table). Every write goes through the op log; ids derive from the slug
 * (`skillIdForSlug`) and slugs are immutable, so the same skill created, seeded or migrated on
 * several pods converges on one row.
 */
export class SkillStore {
  constructor(
    private readonly ctx: CoreContext,
    private readonly changed: (skill: Skill) => void = () => {},
  ) {}

  list(opts: { includeArchived?: boolean } = {}): Skill[] {
    return this.ctx.db
      .all<SkillRow>(
        `SELECT * FROM skills ${opts.includeArchived ? "" : "WHERE archived_at IS NULL"}
         ORDER BY archived_at IS NOT NULL, builtin DESC, slug`,
      )
      .map(skillFromRow);
  }

  get(id: string): Skill | undefined {
    const r = this.ctx.db.get<SkillRow>("SELECT * FROM skills WHERE id = ?", id);
    return r ? skillFromRow(r) : undefined;
  }

  getBySlug(slug: string): Skill | undefined {
    const r = this.ctx.db.get<SkillRow>("SELECT * FROM skills WHERE slug = ?", slug);
    return r ? skillFromRow(r) : undefined;
  }

  /** Resolve an id or slug (a leading `guide:` is tolerated for legacy references). */
  resolve(ref: string): Skill | undefined {
    const trimmed = ref.trim();
    return this.get(trimmed) ?? this.getBySlug(trimmed.replace(/^guide:/, "").toLowerCase());
  }

  require(ref: string): Skill {
    const s = this.resolve(ref);
    if (!s) throw notFound("skill", ref);
    return s;
  }

  /** Create or update by slug; restores an archived skill. Returns the stored skill. */
  upsert(input: SkillUpsertInput): Skill {
    const p = SkillUpsertInput.parse(input);
    const skill = this.ctx.db.tx(() => {
      const before = this.getBySlug(p.slug);
      const now = nowOf(this.ctx);
      if (!before) {
        const id = skillIdForSlug(p.slug);
        this.ctx.oplog.commit("skills", id, "upsert", {
          id,
          slug: p.slug,
          title: p.title ?? skillTitleOf(p.body ?? "") ?? p.slug,
          description: p.description ?? "",
          body: p.body ?? "",
          builtin: 0,
          scope_tools_json: p.scopeTools ? JSON.stringify(p.scopeTools) : null,
          default_effort: p.defaultEffort ?? null,
          archived_at: null,
          created_at: now,
          updated_at: now,
        });
        return this.get(id) as Skill;
      }
      const fields = compact({
        title: p.title,
        description: p.description,
        body: p.body,
        scope_tools_json: p.scopeTools === undefined ? undefined : p.scopeTools === null ? null : JSON.stringify(p.scopeTools),
        default_effort: p.defaultEffort,
        archived_at: before.archivedAt ? null : undefined,
      });
      if (!Object.keys(fields).length) return before;
      this.ctx.oplog.commit("skills", before.id, "patch", { ...fields, updated_at: now });
      return this.get(before.id) as Skill;
    });
    this.changed(skill);
    return skill;
  }

  /** Whether this text is in the skill, or was until somebody edited it. Not one that lost to another text for the same slug. */
  covers(slug: string, field: "body" | "description", text: string): boolean {
    const skill = this.getBySlug(slug);
    if (!skill) return false;
    const history = this.ctx.oplog.history(skill.id, field);
    // A skill made by hand never held what a guide elsewhere was seeded with.
    const byHand = history.some((h) => !h.seed && h.kind === "upsert");
    const seeded = byHand ? undefined : history.filter((h) => h.seed).at(-1);
    return [skill[field], seeded?.value, ...history.filter((h) => !h.seed).map((h) => h.value)].some((t) => typeof t === "string" && t.trim() === text.trim());
  }

  /** Make a skill of a guide. Any real edit, on any pod, wins over it. */
  createFromGuide(guide: { slug: string; body: string }): void {
    this.changed(this.seedGuide({ ...guide, at: nowOf(this.ctx) }));
  }

  private seedGuide(guide: { slug: string; description?: string; body: string; at: string }): Skill {
    const id = skillIdForSlug(guide.slug);
    this.ctx.oplog.commit(
      "skills",
      id,
      "upsert",
      {
        id,
        slug: guide.slug,
        title: (skillTitleOf(guide.body) ?? guide.slug).slice(0, 120),
        description: (guide.description ?? "").trim().slice(0, 500),
        body: guide.body,
        builtin: 0,
        scope_tools_json: null,
        default_effort: null,
        archived_at: null,
        created_at: guide.at,
        updated_at: guide.at,
      },
      { seed: true },
    );
    return this.get(id) as Skill;
  }

  /** Archive (hidden from the agent's index; data kept) or restore. Built-in worker skills cannot be archived. */
  archive(id: string, archived = true): Skill {
    const skill = this.ctx.db.tx(() => {
      const before = this.require(id);
      if (archived && before.builtin) throw conflict(`built-in skill ${before.slug} cannot be archived`);
      if (!!before.archivedAt === archived) return before;
      const now = nowOf(this.ctx);
      this.ctx.oplog.commit("skills", before.id, "patch", { archived_at: archived ? now : null, updated_at: now });
      return this.get(before.id) as Skill;
    });
    this.changed(skill);
    return skill;
  }

  /**
   * Seed the built-in skills (`general`, `builder`, `browser`, `build-an-app`) that are missing.
   * Seed ops with fixed ids and timestamps: identical on every pod, and any real edit wins over them.
   */
  seedBuiltins(): number {
    let created = 0;
    const builtins = [...BUILTIN_SKILLS, BUILD_AN_APP_SKILL];
    this.ctx.db.tx(() => {
      for (const b of builtins) {
        const id = skillIdForSlug(b.slug);
        if (this.get(id) || this.getBySlug(b.slug)) continue;
        this.ctx.oplog.commit(
          "skills",
          id,
          "upsert",
          {
            id,
            slug: b.slug,
            title: b.title,
            description: b.description,
            body: b.body,
            builtin: 1,
            scope_tools_json: b.scopeTools ? JSON.stringify(b.scopeTools) : null,
            default_effort: b.defaultEffort,
            archived_at: null,
            created_at: BUILTIN_SEED_AT,
            updated_at: BUILTIN_SEED_AT,
          },
          { seed: true },
        );
        created++;
      }
    });
    return created;
  }

  /**
   * Deterministically migrate legacy `guide:<slug>` working-memory blocks (and their
   * `guide:<slug>.description` facts) into skills. Per slug the global block wins, then project,
   * role, task; ties go to the newest. Rows are seed ops under the slug-derived id with the source
   * block's timestamps, so pods that migrate independently converge and re-running (every start)
   * only adds skills for slugs that do not exist yet. Legacy rows are kept.
   */
  migrateLegacyGuides(): { skills: number } {
    const created: Skill[] = [];
    this.ctx.db.tx(() => {
      const blocks = this.ctx.db.all<{ id: string; scope: string; label: string; content: string; updated_at: string }>(
        `SELECT id, scope, label, content, updated_at FROM working_memory_blocks
         WHERE label LIKE 'guide:%' AND trim(content) <> '' ORDER BY label, id`,
      );
      const best = new Map<string, (typeof blocks)[number]>();
      for (const b of blocks) {
        const slug = slugifySkillName(b.label.slice(GUIDE_PREFIX.length));
        if (!SkillSlug.safeParse(slug).success) continue;
        const prev = best.get(slug);
        const rank = (x: (typeof blocks)[number]) => GUIDE_SCOPE_RANK[x.scope] ?? 9;
        if (
          !prev ||
          rank(b) < rank(prev) ||
          (rank(b) === rank(prev) && (b.updated_at > prev.updated_at || (b.updated_at === prev.updated_at && b.id > prev.id)))
        ) {
          best.set(slug, b);
        }
      }
      for (const [slug, b] of [...best].sort(([a], [z]) => a.localeCompare(z))) {
        const id = skillIdForSlug(slug);
        if (this.get(id) || this.getBySlug(slug)) continue;
        const description = this.ctx.db.get<{ object: string }>(
          `SELECT object FROM memory_facts
           WHERE entity = ? AND predicate = 'description' AND superseded_by IS NULL AND valid_until IS NULL AND trim(object) <> ''
           ORDER BY scope_role_id IS NOT NULL, scope_project_id IS NOT NULL, valid_from DESC, id DESC LIMIT 1`,
          b.label,
        )?.object;
        created.push(this.seedGuide({ slug, description, body: b.content, at: b.updated_at }));
      }
    });
    for (const skill of created) this.changed(skill);
    return { skills: created.length };
  }
}
