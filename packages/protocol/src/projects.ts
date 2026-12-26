import { z } from "zod";
import { Timestamp } from "./common";
import { ProjectId, ThreadId } from "./ids";

/**
 * Projects are optional, replicated groupings (Core, Support, Growth, a client…).
 * Everything — tasks, decisions, memory — is Global unless it names a project.
 * Fresh pods start with zero projects.
 */

/** Lowercase URL-safe slug: `core`, `client-acme`. */
export const ProjectSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "slug: lowercase letters, digits and dashes");
export type ProjectSlug = z.infer<typeof ProjectSlug>;

/** Subtle accent palette for project dots / pills. Any `#rrggbb` is accepted; these are the defaults offered by UIs. */
export const PROJECT_COLORS = ["#7c8cff", "#4cb782", "#f2994a", "#eb5757", "#bb87fc", "#26b5ce", "#f2c94c", "#95a2b3"] as const;
export const ProjectColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "color must be #rrggbb");
export type ProjectColor = z.infer<typeof ProjectColor>;

export const Project = z.object({
  id: ProjectId,
  slug: ProjectSlug,
  name: z.string().min(1).max(80),
  description: z.string().default(""),
  color: ProjectColor,
  archivedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Project = z.infer<typeof Project>;

export const ProjectCreateInput = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(2000).optional(),
  color: ProjectColor.optional(),
  /** Auto-generated from the name when omitted (and de-duplicated). */
  slug: ProjectSlug.optional(),
});
export type ProjectCreateInput = z.input<typeof ProjectCreateInput>;

export const ProjectUpdateInput = z
  .object({
    id: ProjectId,
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().max(2000).optional(),
    color: ProjectColor.optional(),
    slug: ProjectSlug.optional(),
  })
  .refine((v) => Object.keys(v).length > 1, { message: "update must change at least one field" });
export type ProjectUpdateInput = z.input<typeof ProjectUpdateInput>;

/** Lowercase dash-separated slug of at most `max` characters, accents stripped; `fallback` when nothing is left. */
export function slugify(name: string, max: number, fallback: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
  return slug || fallback;
}

/** `"Client: ACME Corp!"` → `"client-acme-corp"` (falls back to `"project"`). */
export const slugifyProjectName = (name: string): string => slugify(name, 48, "project");

/** Deterministic default accent for a name (stable across pods). */
export function defaultProjectColor(seed: string): ProjectColor {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PROJECT_COLORS[h % PROJECT_COLORS.length] as ProjectColor;
}

/** Deterministic canonical context-chat id for a project (`prj_<ULID>` → `thr_<ULID>`), so offline pods converge. */
export function projectThreadId(projectId: ProjectId): ThreadId {
  const valid = ProjectId.parse(projectId);
  return ThreadId.parse(`thr_${valid.slice("prj_".length)}`);
}

/** True when `thread` is the canonical context chat for its project. */
export function isCanonicalProjectThread(thread: { id: string; projectId?: string | null }): boolean {
  if (!thread.projectId) return false;
  const parsed = ProjectId.safeParse(thread.projectId);
  if (!parsed.success) return false;
  return thread.id === `thr_${parsed.data.slice("prj_".length)}`;
}
