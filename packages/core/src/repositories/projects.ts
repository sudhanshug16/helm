import {
  cleanName,
  defaultProjectColor,
  newId,
  ProjectCreateInput,
  ProjectUpdateInput,
  slugifyProjectName,
  type Project,
  type ProjectId,
} from "@helm/protocol";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, opt } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  color: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export const projectFromRow = (r: ProjectRow): Project =>
  compact({
    id: r.id as ProjectId,
    slug: r.slug,
    name: r.name,
    description: r.description,
    color: r.color,
    archivedAt: opt(r.archived_at),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

/**
 * Replicated projects. Zero are seeded: a fresh pod has none and everything
 * is Global until someone creates one. Slug uniqueness among live projects is
 * enforced in code (two pods could race; the UI keys on id, never slug).
 */
export class ProjectRepository {
  constructor(private readonly ctx: CoreContext) {}

  list(opts: { includeArchived?: boolean } = {}): Project[] {
    return this.ctx.db
      .all<ProjectRow>(
        `SELECT * FROM projects WHERE deleted_at IS NULL ${opts.includeArchived ? "" : "AND archived_at IS NULL"}
         ORDER BY archived_at IS NOT NULL, lower(name), created_at, id`,
      )
      .map(projectFromRow);
  }

  get(id: string): Project | undefined {
    const r = this.ctx.db.get<ProjectRow>("SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL", id);
    return r ? projectFromRow(r) : undefined;
  }

  getBySlug(slug: string): Project | undefined {
    const r = this.ctx.db.get<ProjectRow>(
      "SELECT * FROM projects WHERE slug = ? AND deleted_at IS NULL ORDER BY created_at, id LIMIT 1",
      slug,
    );
    return r ? projectFromRow(r) : undefined;
  }

  /** Resolve a project id or slug. */
  resolve(ref: string): Project | undefined {
    return this.get(ref) ?? this.getBySlug(ref.replace(/^#/, ""));
  }

  require(ref: string): Project {
    const p = this.resolve(ref);
    if (!p) throw notFound("project", ref);
    return p;
  }

  create(input: ProjectCreateInput): Project {
    const p = ProjectCreateInput.parse(input);
    const name = cleanName(p.name, 120);
    if (!name) throw badRequest("Project name cannot be empty");
    return this.ctx.db.tx(() => {
      let slug = p.slug ?? slugifyProjectName(name);
      if (p.slug) {
        if (this.getBySlug(slug)) throw conflict(`project slug already in use: ${slug}`);
      } else {
        const base = slug;
        for (let n = 2; this.getBySlug(slug); n++) slug = `${base.slice(0, 44)}-${n}`;
      }
      const id = newId("project");
      const now = nowOf(this.ctx);
      this.ctx.oplog.commit("projects", id, "upsert", {
        id,
        slug,
        name,
        description: p.description ?? "",
        color: p.color ?? defaultProjectColor(name),
        archived_at: null,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      });
      return this.get(id) as Project;
    });
  }

  update(input: ProjectUpdateInput): Project {
    const p = ProjectUpdateInput.parse(input);
    const name = p.name !== undefined ? cleanName(p.name, 120) : undefined;
    if (p.name !== undefined && !name) throw badRequest("Project name cannot be empty");
    return this.ctx.db.tx(() => {
      const before = this.require(p.id);
      if (p.slug && p.slug !== before.slug) {
        if (this.getBySlug(p.slug)) throw conflict(`project slug already in use: ${p.slug}`);
      }
      const fields = compact({ name, description: p.description, color: p.color, slug: p.slug });
      this.ctx.oplog.commit("projects", before.id, "patch", { ...fields, updated_at: nowOf(this.ctx) });
      return this.get(before.id) as Project;
    });
  }

  /** Archive (hidden from pickers; data kept) or restore. */
  archive(id: string, archived = true): Project {
    return this.ctx.db.tx(() => {
      const before = this.require(id);
      if (!!before.archivedAt === archived) return before;
      const now = nowOf(this.ctx);
      this.ctx.oplog.commit("projects", before.id, "patch", { archived_at: archived ? now : null, updated_at: now });
      return this.get(before.id) as Project;
    });
  }
}
