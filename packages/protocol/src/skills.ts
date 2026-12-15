import { z } from "zod";
import { Timestamp } from "./common";
import { deterministicId, idSchema, ID_PREFIXES } from "./ids";

/**
 * Skills are first-class, replicated runbooks the one Helm agent loads on demand: its prompt carries
 * a one-line index (`- <slug>: <description>`) and `skill_read` fetches the body only when relevant.
 * A background handoff names a skill (`browser`, `builder`, `general`, or any custom slug) whose body
 * becomes the worker's instructions, whose `defaultEffort` picks its reasoning budget, and whose
 * `scopeTools` (tool-name globs) restrict its tool surface.
 *
 * Ids derive from the slug (`skillIdForSlug`) and slugs never change, so pods that create or migrate
 * the same skill independently converge on one row and `UNIQUE(slug)` always projects cleanly.
 */

export const SkillId = idSchema(ID_PREFIXES.skill);
export type SkillId = z.infer<typeof SkillId>;

/** Lowercase URL-safe slug: `browser`, `vendor-payments`. */
export const SkillSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "slug: lowercase letters, digits and dashes");
export type SkillSlug = z.infer<typeof SkillSlug>;

export const SkillEffort = z.enum(["low", "medium", "high", "xhigh"]);
export type SkillEffort = z.infer<typeof SkillEffort>;

/** Tool-name glob, e.g. `helm_browser_*` or `skill_read`. */
export const SkillToolPattern = z.string().regex(/^[A-Za-z0-9_*?-]{1,80}$/, "tool pattern: tool name with optional * / ? wildcards");

export const Skill = z.object({
  id: SkillId,
  slug: SkillSlug,
  title: z.string().min(1).max(120),
  description: z.string().default(""),
  body: z.string().default(""),
  builtin: z.boolean().default(false),
  /** Allowed tool-name globs for a worker running this skill; absent = the agent's normal tools. */
  scopeTools: z.array(SkillToolPattern).optional(),
  defaultEffort: SkillEffort.optional(),
  archivedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Skill = z.infer<typeof Skill>;

/** Index entry (`skill_list`, prompt index): everything but the body. */
export const SkillSummary = Skill.pick({ id: true, slug: true, title: true, description: true, builtin: true, defaultEffort: true, archivedAt: true });
export type SkillSummary = z.infer<typeof SkillSummary>;

/**
 * Create or update a skill keyed by `slug` (slugs are immutable). Omitted fields keep their current
 * value on update. `scopeTools: null` / `defaultEffort: null` clear them. Upserting an archived slug
 * restores it.
 */
export const SkillUpsertInput = z.object({
  slug: SkillSlug,
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(500).optional(),
  body: z.string().max(200_000).optional(),
  scopeTools: z.array(SkillToolPattern).max(64).nullable().optional(),
  defaultEffort: SkillEffort.nullable().optional(),
});
export type SkillUpsertInput = z.input<typeof SkillUpsertInput>;

/** Deterministic id for a slug: the same skill created on any pod is one replicated row. */
export const skillIdForSlug = (slug: string): SkillId => deterministicId("skill", `skill:${slug}`) as SkillId;

/** `"Vendor Payments!"` → `"vendor-payments"` (falls back to `"skill"`). */
export function slugifySkillName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug || "skill";
}

/** True when `name` matches a tool-name glob (`*` any run, `?` one char). */
export function skillToolMatch(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return re.test(name);
}

/** The three worker skills every pod ships with (`helm_handoff` skills). */
export const BUILTIN_SKILL_SLUGS = ["general", "builder", "browser"] as const;
export type BuiltinSkillSlug = (typeof BUILTIN_SKILL_SLUGS)[number];

export interface BuiltinSkillTemplate {
  slug: BuiltinSkillSlug;
  title: string;
  description: string;
  body: string;
  scopeTools?: string[];
  defaultEffort: SkillEffort;
}

export const BUILTIN_SKILLS: readonly BuiltinSkillTemplate[] = [
  {
    slug: "general",
    title: "General background task",
    description: "Default background worker: complete a self-contained brief and report back.",
    defaultEffort: "high",
    body: [
      "# General background task",
      "",
      "- Work within the brief. It is self-contained: do not ask the originating chat for more context unless you are truly blocked.",
      "- Use the fewest tool calls that answer the brief; prefer structured integrations over browser automation.",
      "- State any blockers precisely (the exact missing integration, permission, or decision).",
      "- Finish with a concise answer: what you found or did, sources, and anything left open.",
    ].join("\n"),
  },
  {
    slug: "builder",
    title: "Build and verify",
    description: "Build, change, or fix code or configuration, then verify it and report checks.",
    defaultEffort: "high",
    body: [
      "# Build and verify",
      "",
      "- Read before writing. Match the existing conventions and keep the change focused on the brief.",
      "- Build the requested change, then verify it: run the relevant tests, type checks, or a live check.",
      "- Merging, deploying, and anything touching auth, payments, or secrets need the owner's explicit go-ahead in chat.",
      "- Report the result, the checks you ran (with outcomes), and known limitations.",
    ].join("\n"),
  },
  {
    slug: "browser",
    title: "Browser worker",
    description: "Browser-only worker: read or drive web tabs and report observations with sources.",
    defaultEffort: "low",
    scopeTools: ["helm_browser_*", "skill_read"],
    body: [
      "# Browser worker",
      "",
      "- Handle browser work only. Use helm_browser_tabs to find the tab, helm_browser_open if the Web App is closed, and helm_browser_action with its tabId.",
      "- When driving the owner's own browser, open a background sub-tab (newTab: true, activate: false) and close it when you are done.",
      "- Never read cookies or credentials. If a login is needed, read the matching login skill with skill_read, or report the gap.",
      "- Report observations with sources (page title / URL).",
    ].join("\n"),
  },
];

/** Skills a browser worker may see in its index: browser / login runbooks. */
export const BROWSER_SKILL_PATTERN = /browser|login|log[- ]?in|sign[- ]?in|\btabs?\b|chrome|web ?app/i;
