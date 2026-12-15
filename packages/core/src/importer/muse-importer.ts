import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { slugifySkillName, type AgentId, type MemoryFactType, type MemoryScope, type MuseBundleFile, type MuseImportSummary } from "@helm/protocol";
import type { HelmCore } from "../core";
import { sha256Hex } from "../util/canonical";
import { HelmError } from "../util/errors";
import { importHelmV1FromJson, importHelmV1FromSqlite, type HelmV1ImportReport } from "./helm-v1-importer";

/* -------------------------------------------------------------------------- */
/* Muse work-memory / living-guide importer                                   */
/*                                                                            */
/* A Muse handoff export is a directory like:                                 */
/*   tasks.json | helm-v1.json | board.sqlite      task board (Helm v1 shape) */
/*   MEMORY.md AGENTS.md USER.md TOOLS.md WORKFLOW.md owner-queue.md          */
/*   custom-skills/<name>/SKILL.md                 skills (`skills` table)    */
/*   memory/YYYY-MM-DD.md memory/people/*.md memory/groups/*.md               */
/* Every document lands in all three memory tiers: a lossless Tier 1 episode */
/* (FTS5 + vector searchable), Tier 2 facts with file/section provenance,    */
/* and (for core docs) a Tier 3 working-memory block; SKILL.md files become  */
/* first-class skills instead. Everything is                                 */
/* written through the op log, so it replicates to every mesh pod.           */
/* -------------------------------------------------------------------------- */

export const MUSE_SOURCE = "muse";

/** Largest document read (bigger files are reported as warnings). */
const MAX_DOC_BYTES = 2 * 1024 * 1024;
/** Working blocks are pinned into agent context: keep them small. */
const MAX_BLOCK_CHARS = 6000;
const MAX_FACTS_PER_DOC = 500;
const MAX_FACT_CHARS = 500;
const MAX_SCAN_FILES = 20_000;
const MAX_DEPTH = 12;

/** Core docs (matched case-insensitively) → Tier 3 global block label, fact mode and graph subject. */
const CORE_DOCS: Record<string, { label: string; mode: FactMode; subject: string }> = {
  "memory.md": { label: "long-term-memory", mode: "memory", subject: "long-term-memory" },
  "agents.md": { label: "operating-rules", mode: "rules", subject: "operating-rules" },
  "user.md": { label: "user-profile", mode: "profile", subject: "owner" },
  "tools.md": { label: "tools", mode: "rules", subject: "tools" },
  "workflow.md": { label: "workflow", mode: "rules", subject: "workflow" },
  "owner-queue.md": { label: "owner-queue", mode: "queue", subject: "owner-queue" },
};

const TASK_DUMP_NAMES = new Set(["tasks.json", "helm-v1.json", "helm_v1.json", "board.json"]);
const TASK_SIDECARS = ["messages", "events", "breadcrumbs", "users", "preferences"] as const;
const SQLITE_EXT = /\.(sqlite3?|db)$/i;

/**
 * Filename filter for files that must never be read: `.env*`, anything with
 * `token` / `secret` / `password` in its name, key files (`api_key.txt`,
 * `privkey.pem`, `keys.json` — "key" as its own word, so `keyboard.md` or
 * `monkey.md` still import), `credentials.json`, certificates and key stores.
 */
export function isSecretFileName(name: string): boolean {
  const n = name.toLowerCase();
  return (
    /^\.env(\..*)?$/.test(n) ||
    n.endsWith(".env") ||
    /token|secret|passw(or)?d/.test(n) ||
    /(^|[\W_]|api|priv(ate)?)keys?([\W_]|$)/.test(n) ||
    /^credentials?(\.[\w-]+)?\.json$/.test(n) ||
    /\.(pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg)$/.test(n) ||
    /^id_(rsa|dsa|ecdsa|ed25519)/.test(n) ||
    /^\.(npmrc|netrc|pgpass|htpasswd)$/.test(n)
  );
}

/* ------------------------------- markdown -------------------------------- */

type FactMode = "rules" | "memory" | "profile" | "queue" | "daily" | "person" | "group" | "note";

interface Bullet {
  /** Heading path, outermost first (without the doc title). */
  section: string[];
  text: string;
  line: number;
}

interface ParsedDoc {
  title?: string;
  frontmatter: Record<string, string>;
  bullets: Bullet[];
  links: string[];
}

export function parseMarkdown(content: string): ParsedDoc {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const frontmatter: Record<string, string> = {};
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---");
    if (end > 0) {
      for (const l of lines.slice(1, end)) {
        const m = /^([\w-]+)\s*:\s*(.*)$/.exec(l);
        if (m) frontmatter[m[1]!.toLowerCase()] = m[2]!.trim().replace(/^["']|["']$/g, "");
      }
      i = end + 1;
    }
  }
  let title: string | undefined;
  const stack: { level: number; text: string }[] = [];
  const bullets: Bullet[] = [];
  const links = new Set<string>();
  let fence = false;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    for (const m of line.matchAll(/\[\[([^\]|#]{1,80})(?:[|#][^\]]*)?\]\]/g)) links.add(m[1]!.trim());
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      const text = cleanInline(h[2]!);
      if (level === 1 && !title) {
        title = text;
        continue;
      }
      while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, text });
      continue;
    }
    const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
    if (b) {
      const text = cleanInline(b[1]!);
      if (text) bullets.push({ section: stack.map((s) => s.text), text, line: i + 1 });
    }
  }
  return { title, frontmatter, bullets, links: [...links] };
}

function cleanInline(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[`*~]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "general";

const titleFromFile = (file: string) =>
  file
    .replace(/\.md$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();

/* --------------------------------- facts --------------------------------- */

interface FactSpec {
  entity: string;
  predicate: string;
  object: string;
  factType: MemoryFactType;
  multiValued: boolean;
  /** Provenance: `path#section` and line. */
  section: string;
  line: number;
}

const RULE_WORDS = /\b(always|never|must|mustn't|must not|don't|do not|should|shouldn't|only|avoid|require[sd]?|forbidden|prohibited|no longer|ask (?:the owner |me )?before|confirm before)\b/i;
const PREFERENCE_WORDS = /\b(prefers?|preferred|likes?|dislikes?|hates?|loves?|wants?|favou?rite)\b/i;
const KV = /^([A-Za-z][\w &/().'-]{0,40}?)\s*[:：]\s+(\S.*)$/;

function sourceOfRecord(text: string): { topic: string; system: string } | undefined {
  if (!/source[\s_-]*of[\s_-]*(record|truth)/i.test(text)) return undefined;
  const SOR = String.raw`source[\s_-]*of[\s_-]*(?:record|truth)`;
  const patterns: [RegExp, "ts" | "st"][] = [
    // "Linear is the source of record for tasks"
    [new RegExp(String.raw`^(.+?)\s+is\s+(?:the\s+)?${SOR}\s+(?:for|of)\s+(.+?)\.?$`, "i"), "st"],
    // "Source of record for tasks: Linear" / "Source of record for tasks is Linear"
    [new RegExp(String.raw`^${SOR}\s+(?:for|of)\s+(.+?)\s*(?:[:=→]|->|\bis\b)\s*(.+?)\.?$`, "i"), "ts"],
    // "Tasks source of record: Linear" / "tasks → Linear (source of record)"
    [new RegExp(String.raw`^(.+?)\s+${SOR}\s*(?:[:=→]|->|\bis\b)\s*(.+?)\.?$`, "i"), "ts"],
    [new RegExp(String.raw`^(.+?)\s*(?:[:=→]|->)\s*(.+?)\s*\(?${SOR}\)?\.?$`, "i"), "ts"],
  ];
  for (const [re, order] of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const [a, b] = [m[1]!.trim(), m[2]!.trim()];
    const topic = order === "ts" ? a : b;
    const system = order === "ts" ? b : a;
    if (topic && system && topic.length <= 80 && system.length <= 200) return { topic: topic.replace(/^the\s+/i, ""), system };
  }
  return undefined;
}

function factsFor(doc: ParsedDoc, ctx: { path: string; subject: string; mode: FactMode }): FactSpec[] {
  const specs: FactSpec[] = [];
  const isNote = ctx.mode === "person" || ctx.mode === "group" || ctx.mode === "daily" || ctx.mode === "note";
  for (const b of doc.bullets) {
    const text = b.text.length > MAX_FACT_CHARS ? `${b.text.slice(0, MAX_FACT_CHARS - 1)}…` : b.text;
    if (text.length < 3) continue;
    const sectionName = b.section.at(-1);
    const sectionSlug = sectionName ? slug(sectionName) : undefined;
    const provenance = { section: `${ctx.path}${b.section.length ? `#${b.section.map(slug).join("/")}` : ""}`, line: b.line };

    const sor = sourceOfRecord(text);
    if (sor) {
      specs.push({ entity: sor.topic, predicate: "source_of_record", object: sor.system, factType: "source_of_record", multiValued: false, ...provenance });
      continue;
    }
    const rule = RULE_WORDS.test(text);
    const pref = !rule && PREFERENCE_WORDS.test(text);
    const kv = !rule && !/https?:\/\/\S*$/.test(text.split(":")[0] ?? "") ? KV.exec(text) : null;
    if (kv && !/\s{2,}/.test(kv[1]!) && kv[1]!.split(" ").length <= 5) {
      const key = slug(kv[1]!);
      const predicate = isNote || ctx.mode === "profile" || !sectionSlug ? key : `${sectionSlug}.${key}`;
      specs.push({
        entity: ctx.subject,
        predicate,
        object: kv[2]!.trim(),
        factType: ctx.mode === "profile" || pref ? "preference" : "entity",
        multiValued: false,
        ...provenance,
      });
      continue;
    }
    if (rule || ctx.mode === "rules") {
      specs.push({
        entity: ctx.subject,
        predicate: sectionSlug ? `rule:${sectionSlug}` : "rule",
        object: text,
        factType: pref ? "preference" : "rule",
        multiValued: true,
        ...provenance,
      });
      continue;
    }
    if (ctx.mode === "queue") {
      specs.push({ entity: ctx.subject, predicate: sectionSlug ? `item:${sectionSlug}` : "item", object: text, factType: "decision", multiValued: true, ...provenance });
      continue;
    }
    if (ctx.mode === "daily") continue; // plain journal bullets stay in the Tier 1 episode
    specs.push({
      entity: ctx.subject,
      predicate: sectionSlug ? `note:${sectionSlug}` : "note",
      object: text,
      factType: pref || ctx.mode === "profile" ? "preference" : "entity",
      multiValued: true,
      ...provenance,
    });
  }
  for (const link of doc.links) {
    if (link.toLowerCase() === ctx.subject.toLowerCase()) continue;
    specs.push({ entity: ctx.subject, predicate: "mentions", object: link, factType: "entity", multiValued: true, section: ctx.path, line: 0 });
  }
  // A key repeated within one document is multi-valued rather than a chain of supersessions.
  const counts = new Map<string, number>();
  for (const s of specs) counts.set(`${s.entity}\u0000${s.predicate}`, (counts.get(`${s.entity}\u0000${s.predicate}`) ?? 0) + 1);
  for (const s of specs) if ((counts.get(`${s.entity}\u0000${s.predicate}`) ?? 0) > 1) s.multiValued = true;
  // Identical triples collapse.
  const seen = new Set<string>();
  return specs
    .filter((s) => {
      const k = `${s.entity}\u0000${s.predicate}\u0000${s.object}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, MAX_FACTS_PER_DOC);
}

/* ------------------------------- documents ------------------------------- */

interface DocPlan {
  path: string;
  content: string;
  kind: "core_doc" | "daily_note" | "person_note" | "group_note" | "note";
  mode: FactMode;
  subject: string;
  title: string;
  occurredAt?: string;
  validFrom?: string;
  scopeRoleId?: AgentId;
  block?: { scope: MemoryScope; scopeId: string; label: string };
  extraFacts?: Omit<FactSpec, "section" | "line">[];
}

interface MuseEpisodeMeta {
  source: typeof MUSE_SOURCE;
  sourceKey: string;
  path: string;
  contentHash: string;
  docKind: DocPlan["kind"];
  title: string;
  version: number;
  factIds: string[];
  provenance: { factId: string; section: string; line: number }[];
  blockId?: string;
}

const emptySummary = (): MuseImportSummary => ({
  tasksImported: 0,
  tasksSkipped: 0,
  messagesImported: 0,
  breadcrumbsImported: 0,
  episodesImported: 0,
  factsImported: 0,
  workingBlocksUpdated: 0,
  skillsUpserted: 0,
  skippedSecretFiles: [],
  documentsUnchanged: 0,
  factsRetracted: 0,
  filesScanned: 0,
  warnings: [],
});

const posix = (p: string) => p.replace(/\\/g, "/").replace(/^\.?\/+/, "");
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirName = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Decide how a markdown file is imported, or `undefined` to ignore it. */
function planDocument(path: string, content: string): DocPlan | undefined {
  const name = baseName(path);
  const dir = dirName(path);
  const segments = path.split("/");
  const parsed = parseMarkdown(content);

  const memIdx = segments.indexOf("memory");
  if (memIdx >= 0 && /\.md$/i.test(name)) {
    const sub = segments.slice(memIdx + 1, -1).map((s) => s.toLowerCase());
    const date = /(\d{4}-\d{2}-\d{2})/.exec(name)?.[1];
    if (sub.some((s) => s === "people" || s === "person" || s === "contacts")) {
      const person = parsed.frontmatter.name || parsed.title || titleFromFile(name);
      return {
        path,
        content,
        kind: "person_note",
        mode: "person",
        subject: person,
        title: person,
        extraFacts: [{ entity: person, predicate: "is_a", object: "person", factType: "entity", multiValued: false }],
      };
    }
    if (sub.some((s) => s === "groups" || s === "group" || s === "teams" || s === "channels")) {
      const group = parsed.frontmatter.name || parsed.title || titleFromFile(name);
      return {
        path,
        content,
        kind: "group_note",
        mode: "group",
        subject: group,
        title: group,
        extraFacts: [{ entity: group, predicate: "is_a", object: "group", factType: "entity", multiValued: false }],
      };
    }
    if (date && !Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      const at = new Date(`${date}T00:00:00Z`).toISOString();
      return { path, content, kind: "daily_note", mode: "daily", subject: `daily:${date}`, title: parsed.title ?? `Daily note ${date}`, occurredAt: at, validFrom: at };
    }
    const subject = parsed.frontmatter.name || parsed.title || titleFromFile(name);
    return { path, content, kind: "note", mode: "note", subject, title: subject };
  }

  const coreDoc = CORE_DOCS[name.toLowerCase()];
  if (coreDoc) {
    const nested = dir && dir.toLowerCase() !== "guides" ? `:${dir}` : "";
    return {
      path,
      content,
      kind: "core_doc",
      mode: coreDoc.mode,
      subject: `${coreDoc.subject}${nested}`,
      title: parsed.title ?? name,
      block: { scope: "global", scopeId: "global", label: `${coreDoc.label}${nested}` },
    };
  }
  return undefined;
}

function latestMuseEpisode(core: HelmCore, sourceKey: string): { id: string; meta: MuseEpisodeMeta } | undefined {
  const row = core.db.get<{ id: string; metadata_json: string }>(
    `SELECT id, metadata_json FROM memory_episodes
     WHERE json_extract(metadata_json, '$.source') = ? AND json_extract(metadata_json, '$.sourceKey') = ?
     ORDER BY json_extract(metadata_json, '$.version') DESC, created_at DESC, id DESC LIMIT 1`,
    MUSE_SOURCE,
    sourceKey,
  );
  return row ? { id: row.id, meta: JSON.parse(row.metadata_json) as MuseEpisodeMeta } : undefined;
}

/** Fact ids still asserted by the latest version of any other Muse document. */
function factIdsHeldElsewhere(core: HelmCore, sourceKey: string): Set<string> {
  const held = new Set<string>();
  const latest = new Map<string, MuseEpisodeMeta>();
  for (const r of core.db.all<{ metadata_json: string }>(
    "SELECT metadata_json FROM memory_episodes WHERE json_extract(metadata_json, '$.source') = ?",
    MUSE_SOURCE,
  )) {
    const meta = JSON.parse(r.metadata_json) as MuseEpisodeMeta;
    if (meta.sourceKey === sourceKey) continue;
    const prev = latest.get(meta.sourceKey);
    if (!prev || meta.version > prev.version) latest.set(meta.sourceKey, meta);
  }
  for (const meta of latest.values()) for (const id of meta.factIds ?? []) held.add(id);
  return held;
}

function blockContent(plan: DocPlan, episodeId: string): string {
  const text = plan.content.trim();
  if (text.length <= MAX_BLOCK_CHARS) return text;
  const cut = text.lastIndexOf("\n", MAX_BLOCK_CHARS);
  return `${text.slice(0, cut > MAX_BLOCK_CHARS / 2 ? cut : MAX_BLOCK_CHARS).trimEnd()}\n\n… (truncated; full text in memory episode ${episodeId} from ${plan.path})`;
}

/** Import one planned document into Tier 1 / 2 / 3. Idempotent by (path, content hash). */
function importDocument(core: HelmCore, plan: DocPlan, summary: MuseImportSummary): void {
  const sourceKey = `${MUSE_SOURCE}:${plan.path}`;
  const contentHash = sha256Hex(plan.content.replace(/\r\n?/g, "\n").trim());
  const prior = latestMuseEpisode(core, sourceKey);
  if (prior?.meta.contentHash === contentHash) {
    summary.documentsUnchanged++;
    return;
  }
  const parsed = parseMarkdown(plan.content);
  const specs = [
    ...(plan.extraFacts ?? []).map((f) => ({ ...f, section: plan.path, line: 0 })),
    ...factsFor(parsed, { path: plan.path, subject: plan.subject, mode: plan.mode }),
  ];

  core.db.tx(() => {
    const factIds: string[] = [];
    const provenance: MuseEpisodeMeta["provenance"] = [];
    for (const spec of specs) {
      const r = core.memory.upsertFact({
        entity: spec.entity,
        predicate: spec.predicate,
        object: spec.object,
        factType: spec.factType,
        multiValued: spec.multiValued,
        scopeRoleId: plan.scopeRoleId,
        ...(plan.validFrom ? { validFrom: plan.validFrom } : {}),
      });
      if (r.created) summary.factsImported++;
      if (!factIds.includes(r.fact.id)) factIds.push(r.fact.id);
      provenance.push({ factId: r.fact.id, section: spec.section, line: spec.line });
    }

    // Facts the previous version stated but this one no longer does stop being true now.
    if (prior?.meta.factIds?.length) {
      const keep = new Set(factIds);
      const stale = prior.meta.factIds.filter((id) => !keep.has(id));
      const held = stale.length ? factIdsHeldElsewhere(core, sourceKey) : new Set<string>();
      for (const id of stale) {
        const fact = core.memory.getFact(id);
        if (!fact || fact.supersededBy || fact.validUntil || held.has(id)) continue;
        core.memory.retractFact(id);
        summary.factsRetracted++;
      }
    }

    const meta: MuseEpisodeMeta = {
      source: MUSE_SOURCE,
      sourceKey,
      path: plan.path,
      contentHash,
      docKind: plan.kind,
      title: plan.title,
      version: (prior?.meta.version ?? 0) + 1,
      factIds,
      provenance,
    };
    const episode = core.memory.recordEpisode({
      kind: plan.kind,
      actor: MUSE_SOURCE,
      roleId: plan.scopeRoleId,
      content: plan.content,
      metadata: meta as unknown as Record<string, unknown>,
      occurredAt: plan.occurredAt,
    });
    summary.episodesImported++;

    if (plan.block) {
      const content = blockContent(plan, episode.id);
      const existing = core.memory.getWorkingBlock(plan.block);
      if (!existing) {
        core.memory.ensureWorkingBlock({ ...plan.block, content, updatedBy: "muse_import" });
        summary.workingBlocksUpdated++;
      } else if (existing.content !== content) {
        core.memory.updateWorkingBlock({ id: existing.id, content, expectedVersion: existing.version, updatedBy: "muse_import" });
        summary.workingBlocksUpdated++;
      }
    }
  });
}

/* --------------------------------- tasks --------------------------------- */

function addTaskReport(summary: MuseImportSummary, r: HelmV1ImportReport): void {
  summary.tasksImported += r.tasks.imported;
  summary.tasksSkipped += r.tasks.skipped;
  summary.messagesImported += r.messages.imported;
  summary.breadcrumbsImported += r.breadcrumbs.imported;
}

function taskExportOf(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) return { tasks: value };
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if ("tasks" in v) return v;
    // Envelope: { board: { tasks, ... } } / { data: {...} }
    for (const k of ["board", "data", "export"]) {
      const inner = v[k];
      if (inner && typeof inner === "object" && "tasks" in (inner as object)) return inner as Record<string, unknown>;
    }
  }
  return undefined;
}

/* --------------------------------- entry --------------------------------- */

export interface MuseBundle {
  files?: MuseBundleFile[];
  /** Helm v1 / Muse task board export (`{ tasks, messages, events, users }`). */
  tasks?: Record<string, unknown> | unknown[];
}

/**
 * Import a structured Muse bundle (files given inline). Idempotent: documents
 * are keyed by path + content hash, tasks by their Helm v1 source refs, so
 * re-running never duplicates; a changed document becomes a new episode
 * version, updated facts (old ones retracted / superseded, history kept) and
 * an updated working block.
 */
export function importMuseBundle(core: HelmCore, bundle: MuseBundle): MuseImportSummary {
  const summary = emptySummary();
  if (bundle.tasks) {
    const data = taskExportOf(bundle.tasks);
    if (data) addTaskReport(summary, importHelmV1FromJson(core, data));
    else summary.warnings.push("bundle.tasks is not a task board export (expected { tasks: [...] })");
  }
  const files = (bundle.files ?? []).map((f) => ({ path: posix(f.path), content: f.content }));
  const byPath = new Map(files.map((f) => [f.path, f]));
  const consumed = new Set<string>();
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    summary.filesScanned++;
    if (f.path.split("/").includes("..")) {
      summary.warnings.push(`${f.path}: path escapes the bundle`);
      continue;
    }
    if (isSecretFileName(baseName(f.path))) {
      summary.skippedSecretFiles.push(f.path);
      continue;
    }
    if (consumed.has(f.path)) continue;
    const name = baseName(f.path);
    if (TASK_DUMP_NAMES.has(name.toLowerCase())) {
      try {
        const data = taskExportOf(JSON.parse(f.content));
        if (!data) throw new Error("no tasks array");
        const dir = dirName(f.path);
        for (const side of TASK_SIDECARS) {
          const sidecar = byPath.get(`${dir ? `${dir}/` : ""}${side}.json`);
          if (sidecar && data[side] === undefined) {
            data[side] = JSON.parse(sidecar.content);
            consumed.add(sidecar.path);
          }
        }
        addTaskReport(summary, importHelmV1FromJson(core, data));
      } catch (e) {
        summary.warnings.push(`${f.path}: not a task board export (${(e as Error).message})`);
      }
      continue;
    }
    if (!/\.md$/i.test(name)) continue;
    importPlanned(core, f.path, f.content, summary);
  }
  return summary;
}

/* --------------------------------- skills -------------------------------- */

const SKILL_PATH = /(?:^|\/)(?:custom-skills|skills)\/([^/]+)\/SKILL\.md$/i;

/**
 * `custom-skills/<name>/SKILL.md` → a first-class skill (slug from the frontmatter `name` or the
 * directory). Written straight to `skills` (no memory episode, facts or working block); re-importing
 * identical content is a no-op, changed content updates the skill in place.
 */
function importSkill(core: HelmCore, path: string, content: string, summary: MuseImportSummary): boolean {
  const match = SKILL_PATH.exec(path);
  if (!match) return false;
  const parsed = parseMarkdown(content);
  const name = parsed.frontmatter.name || match[1]!;
  const slug = slugifySkillName(name);
  const body = content.replace(/\r\n?/g, "\n").trim();
  const title = (parsed.title ?? name).slice(0, 120);
  const description = (parsed.frontmatter.description ?? "").slice(0, 500);
  const existing = core.skills.getBySlug(slug);
  if (existing && !existing.archivedAt && existing.body === body && existing.title === title && existing.description === description) {
    summary.documentsUnchanged++;
    return true;
  }
  if (existing?.builtin) {
    summary.warnings.push(`${path}: skill "${slug}" is built in; rename the imported skill to keep both`);
    return true;
  }
  core.skills.upsert({ slug, title, description, body });
  summary.skillsUpserted = (summary.skillsUpserted ?? 0) + 1;
  return true;
}

function importPlanned(core: HelmCore, path: string, content: string, summary: MuseImportSummary): void {
  if (!content.trim()) return;
  try {
    if (importSkill(core, path, content, summary)) return;
    const plan = planDocument(path, content);
    if (plan) importDocument(core, plan, summary);
  } catch (e) {
    summary.warnings.push(`${path}: ${(e as Error).message}`);
  }
}

/**
 * Scan a Muse handoff directory on this pod and import everything in it.
 * Secret-looking files are refused by name and never opened; symlinks and
 * hidden directories (`.git`, `.ssh`, ...) are not followed.
 */
export function importMuseBundleFromDir(core: HelmCore, dirPath: string): MuseImportSummary {
  let rootStat;
  try {
    rootStat = lstatSync(dirPath);
  } catch {
    throw new HelmError("not_found", `No such directory on this pod: ${dirPath}`);
  }
  if (!rootStat.isDirectory()) throw new HelmError("bad_request", `${dirPath} is not a directory`);

  const summary = emptySummary();
  const docs: { rel: string; abs: string }[] = [];
  const taskJson: { rel: string; abs: string }[] = [];
  const sqlite: { rel: string; abs: string }[] = [];
  const all = new Map<string, string>();

  const walk = (abs: string, rel: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    let entries: string[];
    try {
      entries = readdirSync(abs).sort();
    } catch {
      summary.warnings.push(`${rel || "."}: unreadable directory`);
      return;
    }
    for (const entry of entries) {
      if (summary.filesScanned >= MAX_SCAN_FILES) return;
      const childAbs = join(abs, entry);
      const childRel = rel ? `${rel}/${entry}` : entry;
      let st;
      try {
        st = lstatSync(childAbs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (entry.startsWith(".") || entry === "node_modules") continue;
        walk(childAbs, childRel, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;
      summary.filesScanned++;
      if (isSecretFileName(entry)) {
        summary.skippedSecretFiles.push(childRel);
        continue;
      }
      all.set(childRel, childAbs);
      const lower = entry.toLowerCase();
      if (TASK_DUMP_NAMES.has(lower)) taskJson.push({ rel: childRel, abs: childAbs });
      else if (SQLITE_EXT.test(lower)) sqlite.push({ rel: childRel, abs: childAbs });
      else if (lower.endsWith(".md")) {
        if (st.size > MAX_DOC_BYTES) summary.warnings.push(`${childRel}: larger than ${MAX_DOC_BYTES} bytes, skipped`);
        else docs.push({ rel: childRel, abs: childAbs });
      }
    }
  };
  walk(dirPath, "", 0);

  // Task board first, so later notes can reference imported work.
  for (const f of taskJson) {
    try {
      const data = taskExportOf(JSON.parse(readFileSync(f.abs, "utf8")));
      if (!data) throw new Error("no tasks array");
      const dir = dirName(f.rel);
      for (const side of TASK_SIDECARS) {
        const abs = all.get(`${dir ? `${dir}/` : ""}${side}.json`);
        if (abs && data[side] === undefined) data[side] = JSON.parse(readFileSync(abs, "utf8"));
      }
      addTaskReport(summary, importHelmV1FromJson(core, data));
    } catch (e) {
      summary.warnings.push(`${f.rel}: not a task board export (${(e as Error).message})`);
    }
  }
  for (const f of sqlite) {
    try {
      addTaskReport(summary, importHelmV1FromSqlite(core, f.abs));
    } catch (e) {
      summary.warnings.push(`${f.rel}: ${(e as Error).message}`);
    }
  }
  for (const f of docs) {
    let content: string;
    try {
      content = readFileSync(f.abs, "utf8");
    } catch {
      summary.warnings.push(`${f.rel}: unreadable`);
      continue;
    }
    importPlanned(core, f.rel, content, summary);
  }
  return summary;
}
