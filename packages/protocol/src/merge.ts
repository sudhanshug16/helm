import { z } from "zod";
import {
  type ActionId,
  type AppAction,
  type AppDoc,
  AppDocSchema,
  type ComponentId,
  type ComponentParent,
  type DefinitionId,
  type ItemId,
  type PageId,
  type QueryId,
  type StudioComponent,
  type StudioPage,
  type StudioQuery,
  STUDIO_LIMITS,
  canonicalAppDoc,
  componentChildSlots,
  componentDirectChildren,
  componentParentMap,
  isContainerComponent,
  isJoinedQuery,
  pageAllComponentIds,
  parentKey,
} from "./apps";
import { studioFieldBindings, studioInputKeys } from "./apps-catalog";
import { componentLinks, componentQueryRefs, localLinkTarget, staticCheckApp } from "./apps-validate";
import { canonicalJson, sha256Hex } from "./canonical";
import { enforceLocks, hasLockedDescendant, isPathLocked, normalizeLocks } from "./locks";

/**
 * Pure 3-way diff, merge, conflict resolution, and plain-English narration for
 * Helm Apps (`AppDoc`) and every company setup item kind.
 *
 * Zero I/O, zero `node:` imports, zero LLM calls. Deterministic across devices:
 * merging the same `(base, mine, theirs)` always yields the same canonical result.
 */

export const SetupItemKindSchema = z.enum([
  "app",
  "connection",
  "skill",
  "fact",
  "site",
  "dictation_word",
  "dictation_snippet",
  "dictation_config",
  "schedule",
  "automation",
  "habit",
  "harness",
  "first_step",
]);
export type SetupItemKind = z.infer<typeof SetupItemKindSchema>;

export const ChangeKindSchema = z.enum(["added", "removed", "moved", "set"]);
export type ChangeKind = z.infer<typeof ChangeKindSchema>;

export const ChangeSchema = z.object({
  kind: ChangeKindSchema,
  path: z.string().min(1),
  /** Human-readable name for narration (page name, part label, column label, etc.). */
  label: z.string().optional(),
  /** Where the change sits (e.g. page name or part title). */
  where: z.string().optional(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
});
export type Change = z.infer<typeof ChangeSchema>;

export const ConflictKindSchema = z.enum([
  "same_field",
  "delete_edit",
  "move_move",
  "code_both",
  "dependency_missing",
  "locked",
]);
export type ConflictKind = z.infer<typeof ConflictKindSchema>;

export const ConflictOptionSchema = z.object({
  id: z.enum(["mine", "theirs", "combine"]),
  label: z.string().min(1),
  description: z.string().optional(),
});
export type ConflictOption = z.infer<typeof ConflictOptionSchema>;

export const ConflictSchema = z.object({
  id: z.string().min(1),
  itemKind: SetupItemKindSchema,
  itemId: z.string().min(1),
  kind: ConflictKindSchema,
  field: z.string().min(1),
  label: z.string().min(1),
  question: z.string().min(1),
  options: z.array(ConflictOptionSchema).min(1),
  base: z.unknown().optional(),
  mine: z.unknown().optional(),
  theirs: z.unknown().optional(),
  /** Stable hash of `theirs` for this field so remembered answers match exact upstream proposals. */
  theirsHash: z.string().min(1),
});
export type Conflict = z.infer<typeof ConflictSchema>;

export const ConflictChoiceSchema = z.union([
  z.enum(["mine", "theirs", "combine"]),
  z.strictObject({ custom: z.unknown() }),
]);
export type ConflictChoice = z.infer<typeof ConflictChoiceSchema>;

export const ConflictAnswerSchema = z.object({
  itemKind: SetupItemKindSchema,
  itemId: z.string().min(1),
  field: z.string().min(1),
  theirsHash: z.string().min(1),
  answer: ConflictChoiceSchema,
  at: z.string().optional(),
});
export type ConflictAnswer = z.infer<typeof ConflictAnswerSchema>;

export interface MergeOptions {
  itemKind?: SetupItemKind;
  itemId?: string;
  /** Field paths locked by the company (e.g. `components.cmp_x.batchAction.confirm`, `url`). */
  locks?: readonly string[] | ReadonlySet<string>;
  /** Previously answered conflicts; matching `(itemKind, itemId, field, theirsHash)` auto-applies. */
  remembered?: readonly ConflictAnswer[];
}

export interface MergeResult<T> {
  result: T;
  /** Local edits from `mine` that were preserved in `result`. */
  kept: Change[];
  /** Upstream edits from `theirs` that landed in `result`. */
  news: Change[];
  /** Unresolved conflicts still awaiting a choice (their `mine` side stays in `result` except for locks). */
  conflicts: Conflict[];
}

export interface ApplyResult<T> {
  result: T;
  remaining: Conflict[];
  applied: ConflictAnswer[];
}

// ---------------------------------------------------------------------------
// Equality, hashing & helpers
// ---------------------------------------------------------------------------

const eq = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const valueHash = (v: unknown): string => sha256Hex(canonicalJson(v === undefined ? null : v));

function isAppDocValue(v: unknown): v is AppDoc {
  return isObj(v) && v.schemaVersion === 1 && typeof v.id === "string" && isObj(v.pages) && isObj(v.components) && isObj(v.queries);
}

function makeConflictId(itemKind: SetupItemKind, itemId: string, field: string, theirsHash: string): string {
  return `cnf_${sha256Hex(`${itemKind}|${itemId}|${field}|${theirsHash}`).slice(0, 16)}`;
}

function buildConflict(input: {
  itemKind: SetupItemKind;
  itemId: string;
  kind: ConflictKind;
  field: string;
  label: string;
  base?: unknown;
  mine?: unknown;
  theirs?: unknown;
  question?: string;
  options?: ConflictOption[];
}): Conflict {
  const theirsHash = valueHash(input.theirs);
  const defaultOptions: ConflictOption[] =
    input.kind === "locked"
      ? [
          { id: "theirs", label: "Use the company's setting" },
          { id: "mine", label: "Keep note of my change" },
        ]
      : input.kind === "code_both"
        ? [
            { id: "mine", label: "Keep mine" },
            { id: "theirs", label: "Use the new version" },
            { id: "combine", label: "Let Helm combine both" },
          ]
        : input.kind === "delete_edit"
          ? [
              { id: "mine", label: input.mine === undefined ? "Keep it removed" : "Keep mine" },
              { id: "theirs", label: input.theirs === undefined ? "Remove it" : "Use the new version" },
            ]
          : [
              { id: "mine", label: "Keep mine" },
              { id: "theirs", label: "Use the new version" },
            ];
  const defaultQuestion =
    input.kind === "code_both"
      ? `Both you and the update changed the custom view "${input.label}". Which should stay?`
      : input.kind === "move_move"
        ? `Both you and the update moved "${input.label}" to different places. Where should it live?`
        : input.kind === "delete_edit"
          ? input.theirs === undefined
            ? `The update removed "${input.label}", which you changed. Keep yours or remove it?`
            : `You removed "${input.label}", which the update improved. Keep it removed or bring it back?`
          : input.kind === "dependency_missing"
            ? `Your "${input.label}" relies on something the update removed. Keep it as is or switch to the update?`
            : input.kind === "locked"
              ? `The company keeps "${input.label}" set a specific way, so the update restored it.`
              : `Both you and the update changed "${input.label}". Which version should stay?`;
  return {
    id: makeConflictId(input.itemKind, input.itemId, input.field, theirsHash),
    itemKind: input.itemKind,
    itemId: input.itemId,
    kind: input.kind,
    field: input.field,
    label: input.label,
    question: input.question ?? defaultQuestion,
    options: input.options ?? defaultOptions,
    ...(input.base !== undefined ? { base: structuredClone(input.base) } : {}),
    ...(input.mine !== undefined ? { mine: structuredClone(input.mine) } : {}),
    ...(input.theirs !== undefined ? { theirs: structuredClone(input.theirs) } : {}),
    theirsHash,
  };
}

// ---------------------------------------------------------------------------
// 3-way line merge (LCS diff3) for long text
// ---------------------------------------------------------------------------

type LineMergeResult = { ok: true; text: string } | { ok: false };

function lcsMatches(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  if (n * m > 200_000) {
    // Guard against quadratic blowup on huge inputs: fall back to prefix/suffix match.
    const out: [number, number][] = [];
    let i = 0;
    while (i < n && i < m && a[i] === b[i]) { out.push([i, i]); i++; }
    let j = 0;
    while (n - 1 - j > i && m - 1 - j > i && a[n - 1 - j] === b[m - 1 - j]) j++;
    for (let k = j - 1; k >= 0; k--) out.push([n - 1 - k, m - 1 - k]);
    return out;
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const next = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }
  const matches: [number, number][] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { matches.push([i, j]); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return matches;
}

interface LineEdit {
  baseStart: number;
  baseEnd: number;
  lines: string[];
}

function diffLines(base: readonly string[], target: readonly string[]): LineEdit[] {
  const matches = lcsMatches(base, target);
  const edits: LineEdit[] = [];
  let bi = 0, ti = 0;
  for (const [mb, mt] of [...matches, [base.length, target.length] as [number, number]]) {
    if (bi < mb || ti < mt) {
      edits.push({ baseStart: bi, baseEnd: mb, lines: target.slice(ti, mt) });
    }
    bi = mb + 1;
    ti = mt + 1;
  }
  return edits;
}

/** Merge two line-edited variants of `base`. Returns `{ ok: false }` on overlapping differing hunks. */
export function mergeLines3Way(base: string, mine: string, theirs: string): LineMergeResult {
  if (mine === theirs) return { ok: true, text: mine };
  if (mine === base) return { ok: true, text: theirs };
  if (theirs === base) return { ok: true, text: mine };
  const bLines = base.split("\n");
  const mEdits = diffLines(bLines, mine.split("\n"));
  const tEdits = diffLines(bLines, theirs.split("\n"));

  // Check pairwise overlap of hunks on base coordinates.
  const all: { edit: LineEdit; side: "m" | "t" }[] = [
    ...mEdits.map((edit) => ({ edit, side: "m" as const })),
    ...tEdits.map((edit) => ({ edit, side: "t" as const })),
  ].sort((a, b) => a.edit.baseStart - b.edit.baseStart || a.edit.baseEnd - b.edit.baseEnd);

  const merged: LineEdit[] = [];
  for (const item of all) {
    const prev = merged[merged.length - 1];
    if (!prev) { merged.push(item.edit); continue; }
    // Identical replacement at exact same span -> deduplicate.
    if (prev.baseStart === item.edit.baseStart && prev.baseEnd === item.edit.baseEnd && eq(prev.lines, item.edit.lines)) {
      continue;
    }
    // Overlapping spans (or two different insertions at the exact same line boundary).
    const overlaps =
      item.edit.baseStart < prev.baseEnd ||
      (prev.baseStart === prev.baseEnd && item.edit.baseStart === prev.baseStart);
    if (overlaps) return { ok: false };
    merged.push(item.edit);
  }

  const out: string[] = [];
  let cursor = 0;
  for (const e of merged) {
    out.push(...bLines.slice(cursor, e.baseStart), ...e.lines);
    cursor = e.baseEnd;
  }
  out.push(...bLines.slice(cursor));
  return { ok: true, text: out.join("\n") };
}

function isLongText(v: unknown, fieldName?: string): v is string {
  if (typeof v !== "string") return false;
  if (v.includes("\n")) return true;
  if (fieldName && /^(text|body|content|summary|description|expansion|say|fallback)$/.test(fieldName) && v.length > 60) return true;
  return false;
}

// ---------------------------------------------------------------------------
// ID-keyed list 3-way merge
// ---------------------------------------------------------------------------

function itemKeyOf(item: unknown): string | undefined {
  if (!isObj(item)) return undefined;
  if (typeof item.id === "string" && item.id) return item.id;
  if (typeof item.key === "string" && item.key) return item.key;
  if (typeof item.trigger === "string" && item.trigger) return item.trigger;
  return undefined;
}

function isIdKeyedArray(arr: unknown): arr is Record<string, unknown>[] {
  if (!Array.isArray(arr) || arr.length === 0) return false;
  const seen = new Set<string>();
  for (const item of arr) {
    const k = itemKeyOf(item);
    if (!k || seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

function mergeOrderedIds(baseIds: readonly string[], mineIds: readonly string[], theirsIds: readonly string[], surviving: ReadonlySet<string>): string[] {
  const bSurv = baseIds.filter((id) => surviving.has(id));
  const mSurv = mineIds.filter((id) => surviving.has(id));
  const tSurv = theirsIds.filter((id) => surviving.has(id));
  const mSet = new Set(mSurv);
  const bSet = new Set(bSurv);
  const mineReordered = !eq(mSurv.filter((id) => bSet.has(id)), bSurv.filter((id) => mSet.has(id)));
  const theirsReordered = !eq(tSurv.filter((id) => bSet.has(id)), bSurv.filter((id) => new Set(tSurv).has(id)));

  // Only theirs reordered (mine kept base's order): follow theirs's order for shared items, inserting mine's additions.
  if (!mineReordered && theirsReordered) {
    const out = [...tSurv];
    const inOut = new Set(out);
    for (let i = 0; i < mSurv.length; i++) {
      const id = mSurv[i]!;
      if (inOut.has(id)) continue;
      // Insert after previous surviving item in mine if present, else append.
      let pos = out.length;
      for (let p = i - 1; p >= 0; p--) {
        const idx = out.indexOf(mSurv[p]!);
        if (idx >= 0) { pos = idx + 1; break; }
      }
      out.splice(pos, 0, id);
      inOut.add(id);
    }
    return out;
  }

  // Otherwise keep mine's order quietly and insert theirs's additions near their predecessor.
  const out = [...mSurv];
  const inOut = new Set(out);
  for (let i = 0; i < tSurv.length; i++) {
    const id = tSurv[i]!;
    if (inOut.has(id)) continue;
    let pos = out.length;
    for (let p = i - 1; p >= 0; p--) {
      const idx = out.indexOf(tSurv[p]!);
      if (idx >= 0) {
        pos = idx + 1;
        while (pos < out.length && !bSet.has(out[pos]!)) pos++;
        break;
      }
    }
    out.splice(pos, 0, id);
    inOut.add(id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Component / Page human labels (for plain-English changes & conflict questions)
// ---------------------------------------------------------------------------

function componentLabel(doc: AppDoc | undefined, cid: ComponentId): string {
  const c = doc?.components[cid];
  if (!c) return "part";
  switch (c.type) {
    case "table": return c.title || "table";
    case "detail": return "record details";
    case "filters": return "filters";
    case "form": return c.title || "form";
    case "section": return c.title || "section";
    case "tabs": return c.label || "tabs";
    case "columns": return "columns";
    case "dialog": return c.title;
    case "code": return c.title || "custom view";
    case "blocks": return c.title || "live page";
    case "recordHistory": return c.label || "history";
    case "recordComments": return c.label || "comments";
    case "media": return c.label;
    case "widget": return c.label;
    case "custom": return doc?.definitions?.[c.definitionId]?.name ?? "custom part";
  }
}

function pageLabel(doc: AppDoc | undefined, pid: PageId): string {
  return doc?.pages[pid]?.name ?? "page";
}

function itemLabel(item: unknown, fallback: string): string {
  if (isObj(item)) {
    for (const k of ["label", "title", "name", "key", "trigger", "field"]) {
      if (typeof item[k] === "string" && item[k].trim()) return item[k].trim();
    }
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Generic diff (`changes(base, mine)`)
// ---------------------------------------------------------------------------

/** Compute structured changes from `base` to `mine` (supports both `AppDoc` and any setup item). */
export function changes(base: unknown, mine: unknown): Change[] {
  if (eq(base, mine)) return [];
  if (isAppDocValue(base) && isAppDocValue(mine)) return appDocChanges(canonicalAppDoc(base), canonicalAppDoc(mine));
  return genericChanges(base, mine, "");
}

function genericChanges(base: unknown, mine: unknown, path: string): Change[] {
  if (eq(base, mine)) return [];
  if (base === undefined) return [{ kind: "added", path: path || "item", label: itemLabel(mine, path || "item"), after: mine }];
  if (mine === undefined) return [{ kind: "removed", path: path || "item", label: itemLabel(base, path || "item"), before: base }];

  if (Array.isArray(base) && Array.isArray(mine)) {
    if ((base.length === 0 || isIdKeyedArray(base)) && (mine.length === 0 || isIdKeyedArray(mine))) {
      const bMap = new Map(base.map((x) => [itemKeyOf(x)!, x]));
      const mMap = new Map(mine.map((x) => [itemKeyOf(x)!, x]));
      const out: Change[] = [];
      for (const [k, mv] of mMap) {
        const sub = path ? `${path}.${k}` : k;
        if (!bMap.has(k)) out.push({ kind: "added", path: sub, label: itemLabel(mv, k), after: mv });
        else out.push(...genericChanges(bMap.get(k), mv, sub));
      }
      for (const [k, bv] of bMap) {
        if (!mMap.has(k)) out.push({ kind: "removed", path: path ? `${path}.${k}` : k, label: itemLabel(bv, k), before: bv });
      }
      const bShared = [...bMap.keys()].filter((k) => mMap.has(k));
      const mShared = [...mMap.keys()].filter((k) => bMap.has(k));
      if (!eq(bShared, mShared)) {
        out.push({ kind: "moved", path: path || "list", label: path.split(".").at(-1) ?? "items", before: bShared, after: mShared });
      }
      return out;
    }
    return [{ kind: "set", path: path || "list", label: path.split(".").at(-1) ?? "list", before: base, after: mine }];
  }

  if (isObj(base) && isObj(mine)) {
    const keys = [...new Set([...Object.keys(base), ...Object.keys(mine)])].sort();
    const out: Change[] = [];
    for (const k of keys) {
      const sub = path ? `${path}.${k}` : k;
      if (base[k] === undefined && mine[k] !== undefined) {
        out.push({ kind: "added", path: sub, label: itemLabel(mine[k], k), after: mine[k] });
      } else if (base[k] !== undefined && mine[k] === undefined) {
        out.push({ kind: "removed", path: sub, label: itemLabel(base[k], k), before: base[k] });
      } else {
        out.push(...genericChanges(base[k], mine[k], sub));
      }
    }
    return out;
  }

  return [{ kind: "set", path: path || "value", label: path.split(".").at(-1) ?? "value", before: base, after: mine }];
}

function appDocChanges(base: AppDoc, mine: AppDoc): Change[] {
  const out: Change[] = [];
  for (const f of ["name", "icon", "description", "homePageId"] as const) {
    if (!eq(base[f], mine[f])) {
      out.push({ kind: "set", path: f, label: f === "homePageId" ? "starting page" : f, before: base[f], after: mine[f] });
    }
  }
  // Connections
  for (const slot of new Set([...Object.keys(base.connections ?? {}), ...Object.keys(mine.connections ?? {})])) {
    const b = base.connections?.[slot];
    const m = mine.connections?.[slot];
    if (!b && m) out.push({ kind: "added", path: `connections.${slot}`, label: `${m.name} connection`, after: m });
    else if (b && !m) out.push({ kind: "removed", path: `connections.${slot}`, label: `${b.name} connection`, before: b });
    else if (b && m && !eq(b, m)) out.push(...genericChanges(b, m, `connections.${slot}`));
  }
  // Pages (excluding `components` ordering which is handled via placement)
  for (const pid of new Set([...Object.keys(base.pages), ...Object.keys(mine.pages)]) as Set<PageId>) {
    const b = base.pages[pid];
    const m = mine.pages[pid];
    if (!b && m) out.push({ kind: "added", path: `pages.${pid}`, label: `${m.name} page`, after: m });
    else if (b && !m) out.push({ kind: "removed", path: `pages.${pid}`, label: `${b.name} page`, before: b });
    else if (b && m) {
      const { components: _bc, ...bRest } = b;
      const { components: _mc, ...mRest } = m;
      for (const ch of genericChanges(bRest, mRest, `pages.${pid}`)) out.push({ ...ch, where: m.name });
    }
  }
  // Components (strip container `children` lists when diffing props; placement diffs separately)
  const stripChildren = (c: StudioComponent): unknown => {
    if (c.type === "section" || c.type === "dialog") {
      const { children: _ch, ...rest } = c;
      return rest;
    }
    if (c.type === "tabs") return { ...c, tabs: c.tabs.map(({ children: _ch, ...t }) => t) };
    if (c.type === "columns") return { ...c, columns: c.columns.map(({ children: _ch, ...col }) => col) };
    return c;
  };
  const bParents = componentParentMap(base);
  const mParents = componentParentMap(mine);
  for (const cid of new Set([...Object.keys(base.components), ...Object.keys(mine.components)]) as Set<ComponentId>) {
    const b = base.components[cid];
    const m = mine.components[cid];
    const where = pageLabel(mine, mParents.get(cid)?.parent.pageId ?? bParents.get(cid)?.parent.pageId ?? mine.homePageId);
    if (!b && m) {
      out.push({ kind: "added", path: `components.${cid}`, label: componentLabel(mine, cid), where, after: m });
    } else if (b && !m) {
      out.push({ kind: "removed", path: `components.${cid}`, label: componentLabel(base, cid), where, before: b });
    } else if (b && m) {
      for (const ch of genericChanges(stripChildren(b), stripChildren(m), `components.${cid}`)) {
        out.push({ ...ch, where });
      }
      const bp = bParents.get(cid);
      const mp = mParents.get(cid);
      if (bp && mp && (parentKey(bp.parent) !== parentKey(mp.parent) || bp.index !== mp.index)) {
        out.push({ kind: "moved", path: `placement.${cid}`, label: componentLabel(mine, cid), where, before: bp, after: mp });
      }
    }
  }
  // Queries & Actions & Definitions
  for (const qid of new Set([...Object.keys(base.queries), ...Object.keys(mine.queries)]) as Set<QueryId>) {
    const b = base.queries[qid];
    const m = mine.queries[qid];
    if (!b && m) out.push({ kind: "added", path: `queries.${qid}`, label: "data connection", after: m });
    else if (b && !m) out.push({ kind: "removed", path: `queries.${qid}`, label: "data connection", before: b });
    else if (b && m && !eq(b, m)) out.push(...genericChanges(b, m, `queries.${qid}`));
  }
  for (const aid of new Set([...Object.keys(base.actions ?? {}), ...Object.keys(mine.actions ?? {})]) as Set<ActionId>) {
    const b = base.actions?.[aid];
    const m = mine.actions?.[aid];
    if (!b && m) out.push({ kind: "added", path: `actions.${aid}`, label: m.label, after: m });
    else if (b && !m) out.push({ kind: "removed", path: `actions.${aid}`, label: b.label, before: b });
    else if (b && m && !eq(b, m)) out.push(...genericChanges(b, m, `actions.${aid}`));
  }
  for (const did of new Set([...Object.keys(base.definitions ?? {}), ...Object.keys(mine.definitions ?? {})]) as Set<DefinitionId>) {
    const b = base.definitions?.[did];
    const m = mine.definitions?.[did];
    if (!b && m) out.push({ kind: "added", path: `definitions.${did}`, label: m.name, after: m });
    else if (b && !m) out.push({ kind: "removed", path: `definitions.${did}`, label: b.name, before: b });
    else if (b && m && !eq(b, m)) out.push(...genericChanges(b, m, `definitions.${did}`));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Generic 3-way merge (for setup items & inner objects/arrays)
// ---------------------------------------------------------------------------

interface MergeCtx {
  itemKind: SetupItemKind;
  itemId: string;
  locks: ReadonlySet<string>;
  conflicts: Conflict[];
}

const HUMAN_SUBFIELD_NAMES: Record<string, string> = {
  placeholder: "placeholder",
  emptyText: "empty message",
  errorText: "error message",
  description: "description",
  submitLabel: "button label",
  unit: "unit",
  tone: "colour",
  pageSize: "page size",
  title: "title",
  label: "label",
};

const PRIMARY_CONTENT_KEYS = new Set(["text", "value", "content", "label", "title"]);

function childFieldLabel(parentObj: Record<string, unknown>, parentLabel: string, key: string, childVal: unknown): string {
  if (isObj(childVal)) return itemLabel(childVal, key);
  const genericParent = !parentLabel || /^(cmp_|itm_|qry_|pg_|markdown|heading|widget|text|section|table|detail)/i.test(parentLabel.trim());
  const partName = genericParent
    ? parentObj.kind === "markdown"
      ? "the note on top"
      : parentObj.kind === "heading"
        ? "the heading"
        : parentLabel && !/^(cmp_|itm_|qry_|pg_)/i.test(parentLabel)
          ? parentLabel
          : key === "text"
            ? "the note on top"
            : key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase()
    : parentLabel;
  if (PRIMARY_CONTENT_KEYS.has(key)) return partName;
  const niceKey = HUMAN_SUBFIELD_NAMES[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return `${partName} (${niceKey})`;
}

function mergeGenericValue(base: unknown, mine: unknown, theirs: unknown, path: string, label: string, ctx: MergeCtx): unknown {
  const lockOpts = { itemKind: ctx.itemKind };
  const locked = isPathLocked(ctx.locks, path, lockOpts);
  const lockedBelow = !locked && hasLockedDescendant(ctx.locks, path, lockOpts);

  // Fast identities (unless locked or a child path is locked)
  if (eq(mine, theirs)) return structuredClone(mine);
  if (locked) {
    ctx.conflicts.push(buildConflict({
      itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked", field: path || "*", label,
      base, mine, theirs,
    }));
    return structuredClone(theirs);
  }
  if (eq(base, mine)) return structuredClone(theirs);
  if (!lockedBelow && eq(base, theirs)) return structuredClone(mine);

  // Both changed differently!
  // 1. Long text -> 3-way line merge
  const fieldName = path.split(".").at(-1);
  if (typeof base === "string" && typeof mine === "string" && typeof theirs === "string" && (isLongText(base, fieldName) || isLongText(mine, fieldName) || isLongText(theirs, fieldName))) {
    const lm = mergeLines3Way(base, mine, theirs);
    if (lm.ok) return lm.text;
    ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "same_field", field: path, label, base, mine, theirs }));
    return mine;
  }

  // 2. ID-keyed arrays (columns, detail.fields, tabs, filters, rowButtons, form.fields, snippets, etc.)
  if (Array.isArray(base) && Array.isArray(mine) && Array.isArray(theirs)) {
    const allKeyed =
      (base.length === 0 || isIdKeyedArray(base)) &&
      (mine.length === 0 || isIdKeyedArray(mine)) &&
      (theirs.length === 0 || isIdKeyedArray(theirs)) &&
      (base.length > 0 || mine.length > 0 || theirs.length > 0);
    if (allKeyed) {
      return mergeIdKeyedArray(base as Record<string, unknown>[], mine as Record<string, unknown>[], theirs as Record<string, unknown>[], path, ctx);
    }
    // Arrays of primitives (e.g. dictionaryWords, tags, scopes, fields) -> ordered set merge
    const isPrimList = (arr: unknown[]) => arr.every((x) => typeof x === "string" || typeof x === "number");
    if (isPrimList(base) && isPrimList(mine) && isPrimList(theirs)) {
      const bSet = new Set(base.map((x) => canonicalJson(x)));
      const mSet = new Set(mine.map((x) => canonicalJson(x)));
      const tSet = new Set(theirs.map((x) => canonicalJson(x)));
      const out: unknown[] = [];
      const added = new Set<string>();
      for (const x of mine) {
        const k = canonicalJson(x);
        if (!tSet.has(k) && bSet.has(k)) continue; // deleted by theirs, untouched by mine
        if (!added.has(k)) { added.add(k); out.push(x); }
      }
      for (const x of theirs) {
        const k = canonicalJson(x);
        if (!mSet.has(k) && bSet.has(k)) continue; // deleted by mine
        if (!added.has(k)) { added.add(k); out.push(x); }
      }
      return out;
    }
    ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "same_field", field: path, label, base, mine, theirs }));
    return structuredClone(mine);
  }

  // 3. Plain objects -> field-by-field merge
  if (isObj(base) && isObj(mine) && isObj(theirs)) {
    const keys = [...new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)])].sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const subPath = path ? `${path}.${k}` : k;
      const bV = base[k], mV = mine[k], tV = theirs[k];
      const subLocked = isPathLocked(ctx.locks, subPath, lockOpts);
      const subLockedBelow = !subLocked && hasLockedDescendant(ctx.locks, subPath, lockOpts);
      if (bV === undefined && mV !== undefined && tV === undefined) {
        if (subLocked) {
          ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked", field: subPath, label: itemLabel(mV, k), base: undefined, mine: mV, theirs: undefined }));
        } else if (subLockedBelow) {
          const merged = mergeGenericValue({}, mV, {}, subPath, itemLabel(mV, k), ctx);
          if (merged !== undefined && !(isObj(merged) && Object.keys(merged).length === 0)) out[k] = merged;
        } else {
          out[k] = structuredClone(mV);
        }
      } else if (bV === undefined && mV === undefined && tV !== undefined) {
        out[k] = structuredClone(tV);
      } else if (bV !== undefined && mV === undefined && tV === undefined) {
        // both deleted
      } else if (bV !== undefined && mV !== undefined && tV === undefined) {
        if (subLocked) {
          ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked", field: subPath, label: itemLabel(mV, k), base: bV, mine: mV, theirs: undefined }));
        } else if (eq(bV, mV)) {
          // deleted by theirs, untouched by mine
        } else {
          ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "delete_edit", field: subPath, label: itemLabel(mV, k), base: bV, mine: mV, theirs: undefined }));
          out[k] = structuredClone(mV);
        }
      } else if (bV !== undefined && mV === undefined && tV !== undefined) {
        if (subLocked) {
          ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked", field: subPath, label: itemLabel(tV, k), base: bV, mine: undefined, theirs: tV }));
          out[k] = structuredClone(tV);
        } else if (subLockedBelow) {
          const merged = mergeGenericValue(bV, isObj(tV) ? {} : undefined, tV, subPath, itemLabel(tV, k), ctx);
          if (merged !== undefined) out[k] = merged;
        } else if (eq(bV, tV)) {
          // deleted by mine, untouched by theirs
        } else {
          ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "delete_edit", field: subPath, label: itemLabel(tV, k), base: bV, mine: undefined, theirs: tV }));
          // keep mine (deleted)
        }
      } else {
        const merged = mergeGenericValue(bV, mV, tV, subPath, childFieldLabel(mine, label, k, mV ?? tV), ctx);
        if (merged !== undefined) out[k] = merged;
      }
    }
    return out;
  }

  // If a child path is locked and the container shape changed (e.g. mine replaced an object with a scalar),
  // restore the company's value so no locked descendant can be wiped out.
  if (lockedBelow) {
    const enforced = enforceLocks(theirs, mine, ctx.locks, lockOpts);
    if (enforced.reverted.length > 0) {
      for (const rev of enforced.reverted) {
        ctx.conflicts.push(buildConflict({
          itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked",
          field: path ? `${path}.${rev.path}` : rev.path,
          label, base, mine, theirs,
        }));
      }
      return enforced.result;
    }
    if (eq(base, theirs)) return structuredClone(mine);
  }

  // Scalar or mismatched types -> conflict, keep mine
  ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "same_field", field: path || "*", label, base, mine, theirs }));
  return structuredClone(mine);
}

function mergeIdKeyedArray(
  base: readonly Record<string, unknown>[],
  mine: readonly Record<string, unknown>[],
  theirs: readonly Record<string, unknown>[],
  path: string,
  ctx: MergeCtx,
): Record<string, unknown>[] {
  const bMap = new Map(base.map((x) => [itemKeyOf(x)!, x]));
  const mMap = new Map(mine.map((x) => [itemKeyOf(x)!, x]));
  const tMap = new Map(theirs.map((x) => [itemKeyOf(x)!, x]));
  const allIds = new Set([...bMap.keys(), ...mMap.keys(), ...tMap.keys()]);
  const mergedById = new Map<string, Record<string, unknown>>();

  for (const id of allIds) {
    const b = bMap.get(id);
    const m = mMap.get(id);
    const t = tMap.get(id);
    const subPath = `${path}.${id}`;
    const lockOpts = { itemKind: ctx.itemKind };
    const subLocked = isPathLocked(ctx.locks, subPath, lockOpts);
    const subLockedBelow = !subLocked && hasLockedDescendant(ctx.locks, subPath, lockOpts);
    if (b && m && t) {
      mergedById.set(id, mergeGenericValue(b, m, t, subPath, itemLabel(m, id), ctx) as Record<string, unknown>);
    } else if (!b && m && !t) {
      if (subLocked) {
        ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked", field: subPath, label: itemLabel(m, id), base: undefined, mine: m, theirs: undefined }));
      } else {
        mergedById.set(id, structuredClone(m));
      }
    } else if (!b && !m && t) {
      mergedById.set(id, structuredClone(t));
    } else if (!b && m && t) {
      if (eq(m, t)) mergedById.set(id, structuredClone(m));
      else mergedById.set(id, mergeGenericValue({}, m, t, subPath, itemLabel(m, id), ctx) as Record<string, unknown>);
    } else if (b && m && !t) {
      if (subLocked) {
        ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked", field: subPath, label: itemLabel(m, id), base: b, mine: m, theirs: undefined }));
      } else if (!eq(b, m)) {
        ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "delete_edit", field: subPath, label: itemLabel(m, id), base: b, mine: m, theirs: undefined }));
        mergedById.set(id, structuredClone(m));
      }
    } else if (b && !m && t) {
      if (subLocked || subLockedBelow) {
        ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "locked", field: subPath, label: itemLabel(t, id), base: b, mine: undefined, theirs: t }));
        mergedById.set(id, structuredClone(t));
      } else if (!eq(b, t)) {
        ctx.conflicts.push(buildConflict({ itemKind: ctx.itemKind, itemId: ctx.itemId, kind: "delete_edit", field: subPath, label: itemLabel(t, id), base: b, mine: undefined, theirs: t }));
      }
    }
  }

  const orderedIds = mergeOrderedIds(
    base.map((x) => itemKeyOf(x)!),
    mine.map((x) => itemKeyOf(x)!),
    theirs.map((x) => itemKeyOf(x)!),
    new Set(mergedById.keys()),
  );
  return orderedIds.map((id) => mergedById.get(id)!);
}

// ---------------------------------------------------------------------------
// AppDoc 3-way merge
// ---------------------------------------------------------------------------

/** Bundle attached to a page/container delete-vs-edit conflict so `apply("theirs")` restores cleanly. */
interface PageBundle {
  __bundle: "page";
  pageId: PageId;
  page: StudioPage;
  components: Record<ComponentId, StudioComponent>;
  queries: Record<QueryId, StudioQuery>;
}

interface SubtreeBundle {
  __bundle: "subtree";
  rootId: ComponentId;
  parent: ComponentParent;
  index: number;
  components: Record<ComponentId, StudioComponent>;
  queries: Record<QueryId, StudioQuery>;
}

function pageWasEdited(base: AppDoc, side: AppDoc, pageId: PageId): boolean {
  const bp = base.pages[pageId];
  const sp = side.pages[pageId];
  if (!bp || !sp) return false;
  if (!eq(bp, sp)) return true;
  const bComps = pageAllComponentIds(base, pageId);
  const sComps = pageAllComponentIds(side, pageId);
  if (!eq(bComps, sComps)) return true;
  for (const cid of sComps) {
    if (!eq(base.components[cid], side.components[cid])) return true;
  }
  const bQ = Object.entries(base.queries).filter(([, q]) => q.pageId === pageId);
  const sQ = Object.entries(side.queries).filter(([, q]) => q.pageId === pageId);
  if (!eq(bQ, sQ)) return true;
  return false;
}

function componentSubtreeIds(doc: AppDoc, rootId: ComponentId): ComponentId[] {
  const out: ComponentId[] = [];
  const seen = new Set<ComponentId>();
  const walk = (id: ComponentId) => {
    if (seen.has(id) || !doc.components[id]) return;
    seen.add(id);
    out.push(id);
    const c = doc.components[id]!;
    if (isContainerComponent(c)) for (const ch of componentDirectChildren(c)) walk(ch);
  };
  walk(rootId);
  return out;
}

function subtreeWasEdited(base: AppDoc, side: AppDoc, rootId: ComponentId): boolean {
  const bIds = componentSubtreeIds(base, rootId);
  const sIds = componentSubtreeIds(side, rootId);
  if (!eq(bIds, sIds)) return true;
  for (const id of sIds) {
    if (!eq(base.components[id], side.components[id])) return true;
    const refs = componentQueryRefs(side.components[id]!);
    for (const qid of refs) {
      if (!eq(base.queries[qid], side.queries[qid])) return true;
    }
  }
  return false;
}

function capturePageBundle(doc: AppDoc, pageId: PageId): PageBundle {
  const page = structuredClone(doc.pages[pageId]!);
  const components: Record<ComponentId, StudioComponent> = {};
  for (const cid of pageAllComponentIds(doc, pageId)) {
    if (doc.components[cid]) components[cid] = structuredClone(doc.components[cid]!);
  }
  const queries: Record<QueryId, StudioQuery> = {};
  for (const [qid, q] of Object.entries(doc.queries) as [QueryId, StudioQuery][]) {
    if (q.pageId === pageId) queries[qid] = structuredClone(q);
  }
  return { __bundle: "page", pageId, page, components, queries };
}

function captureSubtreeBundle(doc: AppDoc, rootId: ComponentId): SubtreeBundle | undefined {
  const placement = componentParentMap(doc).get(rootId);
  if (!placement) return undefined;
  const components: Record<ComponentId, StudioComponent> = {};
  const qIds = new Set<QueryId>();
  for (const cid of componentSubtreeIds(doc, rootId)) {
    const c = doc.components[cid];
    if (!c) continue;
    components[cid] = structuredClone(c);
    for (const qid of componentQueryRefs(c)) qIds.add(qid);
  }
  const queries: Record<QueryId, StudioQuery> = {};
  for (const qid of qIds) {
    if (doc.queries[qid]) queries[qid] = structuredClone(doc.queries[qid]!);
  }
  return { __bundle: "subtree", rootId, parent: placement.parent, index: placement.index, components, queries };
}

function mergeComponentProps(
  cid: ComponentId,
  b: StudioComponent,
  m: StudioComponent,
  t: StudioComponent,
  ctx: MergeCtx,
): StudioComponent {
  const path = `components.${cid}`;
  const lockOpts = { itemKind: "app" as const };
  if (eq(m, t)) return structuredClone(m);
  if (isPathLocked(ctx.locks, path, lockOpts)) {
    ctx.conflicts.push(buildConflict({ itemKind: "app", itemId: ctx.itemId, kind: "locked", field: path, label: itemLabel(m, cid), base: b, mine: m, theirs: t }));
    return structuredClone(t);
  }
  const lockedBelow = hasLockedDescendant(ctx.locks, path, lockOpts);
  if (eq(b, m)) return structuredClone(t);
  if (!lockedBelow && eq(b, t)) return structuredClone(m);

  // `code` parts: NEVER silent line-by-line JS merging — whole-part conflict when both changed.
  if (b.type === "code" && m.type === "code" && t.type === "code") {
    if (!eq(b, t)) {
      ctx.conflicts.push(buildConflict({
        itemKind: "app", itemId: ctx.itemId, kind: "code_both", field: path, label: m.title || t.title || "custom view",
        base: b, mine: m, theirs: t,
      }));
      return structuredClone(m);
    }
    return mergeGenericValue(b, m, t, path, m.title || t.title || "custom view", ctx) as StudioComponent;
  }

  // Incompatible component type or widget kind -> whole-part conflict, keep mine (unless a child lock requires theirs).
  if (m.type !== t.type || (m.type === "widget" && t.type === "widget" && m.kind !== t.kind)) {
    if (lockedBelow) {
      ctx.conflicts.push(buildConflict({
        itemKind: "app", itemId: ctx.itemId, kind: "locked", field: path, label: itemLabel(t, cid),
        base: b, mine: m, theirs: t,
      }));
      return structuredClone(t);
    }
    ctx.conflicts.push(buildConflict({
      itemKind: "app", itemId: ctx.itemId, kind: "same_field", field: path, label: itemLabel(m, cid),
      base: b, mine: m, theirs: t,
    }));
    return structuredClone(m);
  }

  // For containers, strip `children` arrays during prop merge (reconstructed from single-parent pointers).
  if (b.type === "section" && m.type === "section" && t.type === "section") {
    const { children: _bc, ...bRest } = b;
    const { children: _mc, ...mRest } = m;
    const { children: _tc, ...tRest } = t;
    const merged = mergeGenericValue(bRest, mRest, tRest, path, m.title || "section", ctx) as Omit<typeof m, "children">;
    return { ...merged, children: [] };
  }
  if (b.type === "dialog" && m.type === "dialog" && t.type === "dialog") {
    const { children: _bc, ...bRest } = b;
    const { children: _mc, ...mRest } = m;
    const { children: _tc, ...tRest } = t;
    const merged = mergeGenericValue(bRest, mRest, tRest, path, m.title, ctx) as Omit<typeof m, "children">;
    return { ...merged, children: [] };
  }
  if (b.type === "tabs" && m.type === "tabs" && t.type === "tabs") {
    const bMeta = { ...b, tabs: b.tabs.map(({ children: _c, ...rest }) => rest) };
    const mMeta = { ...m, tabs: m.tabs.map(({ children: _c, ...rest }) => rest) };
    const tMeta = { ...t, tabs: t.tabs.map(({ children: _c, ...rest }) => rest) };
    const merged = mergeGenericValue(bMeta, mMeta, tMeta, path, m.label || "tabs", ctx) as { type: "tabs"; label?: string; tabs: { id: ItemId; label: string; icon?: string }[] };
    const tabs = merged.tabs.length > 0 ? merged.tabs : mMeta.tabs;
    return { ...merged, tabs: tabs.map((tab) => ({ ...tab, children: [] })) };
  }
  if (b.type === "columns" && m.type === "columns" && t.type === "columns") {
    const bMeta = { ...b, columns: b.columns.map(({ children: _c, ...rest }) => rest) };
    const mMeta = { ...m, columns: m.columns.map(({ children: _c, ...rest }) => rest) };
    const tMeta = { ...t, columns: t.columns.map(({ children: _c, ...rest }) => rest) };
    const merged = mergeGenericValue(bMeta, mMeta, tMeta, path, "columns", ctx) as { type: "columns"; columns: { id: ItemId; span?: number }[] };
    const cols = merged.columns.length > 0 ? merged.columns : mMeta.columns;
    return { ...merged, columns: cols.map((col) => ({ ...col, children: [] })) };
  }

  return mergeGenericValue(b, m, t, path, itemLabel(m, cid), ctx) as StudioComponent;
}

function slotExists(doc: Pick<AppDoc, "pages" | "components">, parent: ComponentParent): boolean {
  if (!doc.pages[parent.pageId]) return false;
  if (parent.kind === "page") return true;
  const container = doc.components[parent.containerId];
  if (!container) return false;
  if (parent.kind === "section") return container.type === "section";
  if (parent.kind === "dialog") return container.type === "dialog";
  if (parent.kind === "tab") return container.type === "tabs" && container.tabs.some((t) => t.id === parent.slotId);
  return container.type === "columns" && container.columns.some((c) => c.id === parent.slotId);
}

function hasParentCycleOrTooDeep(
  cid: ComponentId,
  parents: ReadonlyMap<ComponentId, ComponentParent>,
): boolean {
  const seen = new Set<ComponentId>([cid]);
  let cur = parents.get(cid);
  let depth = 0;
  while (cur && cur.kind !== "page") {
    if (seen.has(cur.containerId)) return true;
    seen.add(cur.containerId);
    depth++;
    if (depth > STUDIO_LIMITS.maxContainerDepth) return true;
    cur = parents.get(cur.containerId);
  }
  return false;
}

/** Strip local links & returnTo pointing at pages that no longer exist. */
function cleanDanglingPageLinks(doc: AppDoc): void {
  const alive = new Set(Object.keys(doc.pages));
  const dead = (link: Parameters<typeof localLinkTarget>[1]) => {
    const target = localLinkTarget(doc, link);
    return target !== null && !alive.has(target);
  };
  for (const page of Object.values(doc.pages)) {
    if (page.returnTo && !alive.has(page.returnTo)) delete page.returnTo;
  }
  for (const c of Object.values(doc.components)) {
    if (c.type === "widget") {
      if ("link" in c && c.link && dead(c.link)) {
        delete c.link;
        if (c.kind === "button" && c.action === "link") c.action = "refresh";
      }
      if (c.kind === "button" && c.toolAction?.after?.goTo && dead(c.toolAction.after.goTo)) {
        delete c.toolAction.after.goTo;
      }
    } else if (c.type === "detail") {
      for (const f of c.fields) if (f.link && dead(f.link)) delete f.link;
      for (const a of c.actions ?? []) if (a.after?.goTo && dead(a.after.goTo)) delete a.after.goTo;
    } else if (c.type === "form") {
      if (c.after?.goTo && dead(c.after.goTo)) delete c.after.goTo;
    } else if (c.type === "table") {
      for (const col of c.columns) if (col.link && dead(col.link)) delete col.link;
      if (c.rowLink && dead(c.rowLink)) delete c.rowLink;
      if (c.rowButtons) {
        c.rowButtons = c.rowButtons
          .map((b) => {
            const next = { ...b };
            if (next.link && dead(next.link)) delete next.link;
            if (next.action?.after?.goTo && dead(next.action.after.goTo)) delete next.action.after.goTo;
            return next;
          })
          .filter((b) => Boolean(b.link || b.action));
        if (c.rowButtons.length === 0) delete c.rowButtons;
      }
    }
  }
  // Clean links whose params reference a removed param on the target page or current page.
  const pMap = componentParentMap(doc);
  for (const [cid, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
    const pid = pMap.get(cid)?.parent.pageId;
    if (!pid) continue;
    const ownParams = doc.pages[pid]?.params ?? {};
    for (const site of componentLinks(c)) {
      const link = site.link;
      if (link.kind === "page" || link.kind === "app") {
        const targetPage = localLinkTarget(doc, link);
        const targetParams = targetPage ? (doc.pages[targetPage]?.params ?? {}) : undefined;
        if (link.params) {
          for (const [k, v] of Object.entries(link.params)) {
            if ("param" in v && !ownParams[v.param]) delete link.params[k];
            else if (targetParams && !targetParams[k]) delete link.params[k];
          }
          if (Object.keys(link.params).length === 0) delete link.params;
        }
      } else if (link.kind === "record" && "param" in link.id && !ownParams[link.id.param]) {
        // Cannot keep broken param ref — leave to validator/repair below if needed
      }
    }
  }
}

/** Merge two AppDocs against their common ancestor `base`. */
function mergeAppDoc(baseRaw: AppDoc, mineRaw: AppDoc, theirsRaw: AppDoc, opts: MergeOptions): MergeResult<AppDoc> {
  const base = canonicalAppDoc(baseRaw);
  const mine = canonicalAppDoc(mineRaw);
  const theirs = canonicalAppDoc(theirsRaw);
  const locks = normalizeLocks(opts.locks);
  const ctx: MergeCtx = { itemKind: "app", itemId: opts.itemId ?? mine.id, locks, conflicts: [] };

  // Whole-app lock (`"*"` / `"all"`): company version always wins.
  if (isPathLocked(locks, "", { itemKind: "app" })) {
    let result = canonicalAppDoc({ ...theirs, revision: Math.max(mine.revision, theirs.revision) });
    if (!eq(mine, theirs)) {
      ctx.conflicts.push(buildConflict({
        itemKind: "app", itemId: ctx.itemId, kind: "locked", field: "*", label: theirs.name,
        base, mine, theirs,
      }));
    }
    let remainingConflicts = ctx.conflicts;
    if (opts.remembered && opts.remembered.length > 0 && remainingConflicts.length > 0) {
      const applied = apply(result, opts.remembered, remainingConflicts);
      result = applied.result;
      remainingConflicts = applied.remaining;
    }
    return {
      result,
      kept: [],
      news: changes(mine, result).filter((c) => !c.path.startsWith("revision")),
      conflicts: remainingConflicts,
    };
  }

  // Fast exact identities when no locks force override
  if (locks.size === 0) {
    if (eq(base, theirs)) {
      const result = canonicalAppDoc({ ...mine, revision: Math.max(mine.revision, theirs.revision) });
      return { result, kept: changes(base, mine), news: [], conflicts: [] };
    }
    if (eq(base, mine)) {
      const result = canonicalAppDoc({ ...theirs, revision: Math.max(mine.revision, theirs.revision) });
      return { result, kept: [], news: changes(base, theirs), conflicts: [] };
    }
    if (eq(mine, theirs)) {
      const result = canonicalAppDoc({ ...mine, revision: Math.max(mine.revision, theirs.revision) });
      return { result, kept: changes(base, mine), news: [], conflicts: [] };
    }
  }

  // 1. Top-level metadata
  const name = mergeGenericValue(base.name, mine.name, theirs.name, "name", "app name", ctx) as string;
  const icon = mergeGenericValue(base.icon, mine.icon, theirs.icon, "icon", "app icon", ctx) as string | undefined;
  const description = mergeGenericValue(base.description, mine.description, theirs.description, "description", "description", ctx) as string | undefined;
  let homePageId = mergeGenericValue(base.homePageId, mine.homePageId, theirs.homePageId, "homePageId", "starting page", ctx) as PageId;

  // 2. Connections, definitions, actions
  const connections = mergeGenericValue(base.connections ?? {}, mine.connections ?? {}, theirs.connections ?? {}, "connections", "connections", ctx) as AppDoc["connections"];
  const definitions = mergeGenericValue(base.definitions ?? {}, mine.definitions ?? {}, theirs.definitions ?? {}, "definitions", "custom parts", ctx) as Record<DefinitionId, NonNullable<AppDoc["definitions"]>[DefinitionId]>;
  const actions = mergeGenericValue(base.actions ?? {}, mine.actions ?? {}, theirs.actions ?? {}, "actions", "actions", ctx) as Record<ActionId, AppAction>;

  // 3. Pages (with delete-vs-edit keeping components & queries intact!)
  const allPageIds = new Set([...Object.keys(base.pages), ...Object.keys(mine.pages), ...Object.keys(theirs.pages)]) as Set<PageId>;
  const mergedPages: Record<PageId, StudioPage> = {};
  const preservedMinePages = new Set<PageId>(); // deleted by theirs, kept by mine due to delete-vs-edit
  const deletedByMinePages = new Set<PageId>(); // deleted by mine (with or without conflict)
  const deletedByTheirsPages = new Set<PageId>(); // cleanly deleted by theirs

  for (const pid of allPageIds) {
    const bp = base.pages[pid];
    const mp = mine.pages[pid];
    const tp = theirs.pages[pid];
    if (bp && mp && tp) {
      const { components: _bc, ...bRest } = bp;
      const { components: _mc, ...mRest } = mp;
      const { components: _tc, ...tRest } = tp;
      const rest = mergeGenericValue(bRest, mRest, tRest, `pages.${pid}`, `${mp.name} page`, ctx) as Omit<StudioPage, "components">;
      mergedPages[pid] = { ...rest, components: [] };
    } else if (!bp && mp && !tp) {
      mergedPages[pid] = { ...structuredClone(mp), components: [] };
    } else if (!bp && !mp && tp) {
      mergedPages[pid] = { ...structuredClone(tp), components: [] };
    } else if (!bp && mp && tp) {
      const { components: _mc, ...mRest } = mp;
      const { components: _tc, ...tRest } = tp;
      const rest = mergeGenericValue({}, mRest, tRest, `pages.${pid}`, `${mp.name} page`, ctx) as Omit<StudioPage, "components">;
      mergedPages[pid] = { ...rest, components: [] };
    } else if (bp && mp && !tp) {
      if (pageWasEdited(base, mine, pid) || pid === homePageId) {
        if (pageWasEdited(base, mine, pid)) {
          ctx.conflicts.push(buildConflict({
            itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `pages.${pid}`, label: `${mp.name} page`,
            base: capturePageBundle(base, pid), mine: capturePageBundle(mine, pid), theirs: undefined,
          }));
        }
        mergedPages[pid] = { ...structuredClone(mp), components: [] };
        preservedMinePages.add(pid);
      } else {
        deletedByTheirsPages.add(pid);
      }
    } else if (bp && !mp && tp) {
      if (isPathLocked(locks, `pages.${pid}`, { itemKind: "app" }) || hasLockedDescendant(locks, `pages.${pid}`, { itemKind: "app" })) {
        ctx.conflicts.push(buildConflict({
          itemKind: "app", itemId: ctx.itemId, kind: "locked", field: `pages.${pid}`, label: `${tp.name} page`,
          base: capturePageBundle(base, pid), mine: undefined, theirs: capturePageBundle(theirs, pid),
        }));
        mergedPages[pid] = { ...structuredClone(tp), components: [] };
      } else {
        if (pageWasEdited(base, theirs, pid)) {
          ctx.conflicts.push(buildConflict({
            itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `pages.${pid}`, label: `${tp.name} page`,
            base: capturePageBundle(base, pid), mine: undefined, theirs: capturePageBundle(theirs, pid),
          }));
        }
        deletedByMinePages.add(pid);
      }
    }
  }
  if (!mergedPages[homePageId]) {
    homePageId = (mergedPages[mine.homePageId] ? mine.homePageId : Object.keys(mergedPages)[0]) as PageId;
  }

  // 4. Components (handle page/container delete-vs-edit + code whole-part conflicts)
  const bParents = componentParentMap(base);
  const mParents = componentParentMap(mine);
  const tParents = componentParentMap(theirs);

  // Track components protected by a preserved mine page or container delete-vs-edit.
  const keepFromMineComps = new Set<ComponentId>();
  const dropDeletedComps = new Set<ComponentId>();
  for (const pid of preservedMinePages) {
    for (const cid of pageAllComponentIds(mine, pid)) keepFromMineComps.add(cid);
  }
  for (const pid of deletedByMinePages) {
    for (const cid of pageAllComponentIds(theirs, pid)) dropDeletedComps.add(cid);
  }
  for (const pid of deletedByTheirsPages) {
    for (const cid of pageAllComponentIds(base, pid)) {
      if (!mParents.has(cid) || mParents.get(cid)!.parent.pageId === pid) dropDeletedComps.add(cid);
    }
  }

  // Container delete-vs-edit (for containers on surviving pages)
  const allCompIds = new Set([...Object.keys(base.components), ...Object.keys(mine.components), ...Object.keys(theirs.components)]) as Set<ComponentId>;
  const containerHandled = new Set<ComponentId>();
  for (const cid of allCompIds) {
    if (keepFromMineComps.has(cid) || dropDeletedComps.has(cid)) continue;
    const bc = base.components[cid];
    const mc = mine.components[cid];
    const tc = theirs.components[cid];
    if (bc && isContainerComponent(bc)) {
      if (mc && !tc && subtreeWasEdited(base, mine, cid)) {
        ctx.conflicts.push(buildConflict({
          itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `components.${cid}`, label: componentLabel(mine, cid),
          base: captureSubtreeBundle(base, cid), mine: captureSubtreeBundle(mine, cid), theirs: undefined,
        }));
        for (const subId of componentSubtreeIds(mine, cid)) { keepFromMineComps.add(subId); containerHandled.add(subId); }
      } else if (!mc && tc && subtreeWasEdited(base, theirs, cid)) {
        ctx.conflicts.push(buildConflict({
          itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `components.${cid}`, label: componentLabel(theirs, cid),
          base: captureSubtreeBundle(base, cid), mine: undefined, theirs: captureSubtreeBundle(theirs, cid),
        }));
        for (const subId of componentSubtreeIds(theirs, cid)) { dropDeletedComps.add(subId); containerHandled.add(subId); }
      }
    }
  }

  const mergedComps: Record<ComponentId, StudioComponent> = {};
  for (const cid of allCompIds) {
    if (dropDeletedComps.has(cid)) continue;
    const bc = base.components[cid];
    const mc = mine.components[cid];
    const tc = theirs.components[cid];
    if (keepFromMineComps.has(cid)) {
      if (mc) mergedComps[cid] = stripChildrenCopy(mc);
      continue;
    }
    if (bc && mc && tc) {
      mergedComps[cid] = mergeComponentProps(cid, bc, mc, tc, ctx);
    } else if (!bc && mc && !tc) {
      mergedComps[cid] = stripChildrenCopy(mc);
    } else if (!bc && !mc && tc) {
      const tp = tParents.get(cid);
      if (tp && mergedPages[tp.parent.pageId]) mergedComps[cid] = stripChildrenCopy(tc);
    } else if (!bc && mc && tc) {
      mergedComps[cid] = mergeComponentProps(cid, mc, mc, tc, ctx);
    } else if (bc && mc && !tc) {
      if (!eq(stripChildrenCopy(bc), stripChildrenCopy(mc)) || (bParents.get(cid) && mParents.get(cid) && parentKey(bParents.get(cid)!.parent) !== parentKey(mParents.get(cid)!.parent))) {
        ctx.conflicts.push(buildConflict({
          itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `components.${cid}`, label: componentLabel(mine, cid),
          base: captureSubtreeBundle(base, cid) ?? bc, mine: captureSubtreeBundle(mine, cid) ?? mc, theirs: undefined,
        }));
        mergedComps[cid] = stripChildrenCopy(mc);
      }
    } else if (bc && !mc && tc) {
      if (isPathLocked(locks, `components.${cid}`, { itemKind: "app" }) || hasLockedDescendant(locks, `components.${cid}`, { itemKind: "app" })) {
        ctx.conflicts.push(buildConflict({
          itemKind: "app", itemId: ctx.itemId, kind: "locked", field: `components.${cid}`, label: componentLabel(theirs, cid),
          base: captureSubtreeBundle(base, cid) ?? bc, mine: undefined, theirs: captureSubtreeBundle(theirs, cid) ?? tc,
        }));
        mergedComps[cid] = stripChildrenCopy(tc);
      } else if (!eq(stripChildrenCopy(bc), stripChildrenCopy(tc)) || (bParents.get(cid) && tParents.get(cid) && parentKey(bParents.get(cid)!.parent) !== parentKey(tParents.get(cid)!.parent))) {
        if (!containerHandled.has(cid)) {
          ctx.conflicts.push(buildConflict({
            itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `components.${cid}`, label: componentLabel(theirs, cid),
            base: captureSubtreeBundle(base, cid) ?? bc, mine: undefined, theirs: captureSubtreeBundle(theirs, cid) ?? tc,
          }));
        }
      }
    }
  }

  // 5. Single-parent placement merge (no duplicate placements, no cycles, concurrent moves conflict once)
  const mergedParentOf = new Map<ComponentId, ComponentParent>();
  const resolveValidParent = (p: ComponentParent | undefined, fallbackPage: PageId): ComponentParent => {
    if (p && slotExists({ pages: mergedPages, components: mergedComps }, p)) return p;
    const pid = p && mergedPages[p.pageId] ? p.pageId : fallbackPage;
    return { kind: "page", pageId: pid };
  };

  for (const cid of Object.keys(mergedComps) as ComponentId[]) {
    const bp = bParents.get(cid)?.parent;
    const mp = mParents.get(cid)?.parent;
    const tp = tParents.get(cid)?.parent;
    const fallback = (mp && mergedPages[mp.pageId] ? mp.pageId : tp && mergedPages[tp.pageId] ? tp.pageId : homePageId);

    if (mp && tp) {
      const bKey = bp ? parentKey(bp) : undefined;
      const mKey = parentKey(mp);
      const tKey = parentKey(tp);
      if (mKey === tKey) {
        mergedParentOf.set(cid, resolveValidParent(mp, fallback));
      } else if (bKey && mKey === bKey) {
        // Only theirs moved it.
        mergedParentOf.set(cid, resolveValidParent(tp, fallback));
      } else if (bKey && tKey === bKey) {
        // Only mine moved it.
        mergedParentOf.set(cid, resolveValidParent(mp, fallback));
      } else {
        // Both moved to different parents -> single move_move conflict, keep mine!
        ctx.conflicts.push(buildConflict({
          itemKind: "app", itemId: ctx.itemId, kind: "move_move", field: `placement.${cid}`, label: componentLabel(mine, cid),
          base: bp, mine: mp, theirs: tp,
        }));
        mergedParentOf.set(cid, resolveValidParent(mp, fallback));
      }
    } else if (mp) {
      mergedParentOf.set(cid, resolveValidParent(mp, fallback));
    } else if (tp) {
      mergedParentOf.set(cid, resolveValidParent(tp, fallback));
    } else {
      mergedParentOf.set(cid, { kind: "page", pageId: homePageId });
    }
  }

  // Break any cycle or excessive nesting depth introduced by concurrent moves (e.g. A->B on mine, B->A on theirs).
  for (const cid of Object.keys(mergedComps).sort() as ComponentId[]) {
    if (!hasParentCycleOrTooDeep(cid, mergedParentOf)) continue;
    const mp = mParents.get(cid)?.parent;
    const tp = tParents.get(cid)?.parent;
    const fallback = mp && mergedPages[mp.pageId] ? mp.pageId : homePageId;
    const safeParent = mp && slotExists({ pages: mergedPages, components: mergedComps }, mp) ? mp : { kind: "page" as const, pageId: fallback };
    mergedParentOf.set(cid, safeParent);
    if (hasParentCycleOrTooDeep(cid, mergedParentOf)) {
      mergedParentOf.set(cid, { kind: "page", pageId: fallback });
    }
    if (!ctx.conflicts.some((c) => c.field === `placement.${cid}`)) {
      ctx.conflicts.push(buildConflict({
        itemKind: "app", itemId: ctx.itemId, kind: "move_move", field: `placement.${cid}`, label: componentLabel(mine, cid),
        base: bParents.get(cid)?.parent, mine: mp, theirs: tp,
      }));
    }
  }

  // Reconstruct ordered children lists for every page and container from mergedParentOf.
  const childrenByParent = new Map<string, ComponentId[]>();
  for (const [cid, parent] of mergedParentOf) {
    const key = parentKey(parent);
    let list = childrenByParent.get(key);
    if (!list) childrenByParent.set(key, (list = []));
    list.push(cid);
  }

  const orderSlot = (key: string, bIds: readonly ComponentId[], mIds: readonly ComponentId[], tIds: readonly ComponentId[]): ComponentId[] => {
    const members = new Set(childrenByParent.get(key) ?? []);
    if (members.size === 0) return [];
    const ordered = mergeOrderedIds(bIds, mIds, tIds, members) as ComponentId[];
    const placed = new Set(ordered);
    for (const id of [...members].sort()) if (!placed.has(id)) ordered.push(id);
    return ordered;
  };

  for (const [pid, page] of Object.entries(mergedPages) as [PageId, StudioPage][]) {
    page.components = orderSlot(
      `page:${pid}`,
      base.pages[pid]?.components ?? [],
      mine.pages[pid]?.components ?? [],
      theirs.pages[pid]?.components ?? [],
    );
  }
  for (const [cid, comp] of Object.entries(mergedComps) as [ComponentId, StudioComponent][]) {
    if (!isContainerComponent(comp)) continue;
    const pid = mergedParentOf.get(cid)?.pageId ?? homePageId;
    const slotsOf = (doc: AppDoc, slotId?: ItemId): ComponentId[] => {
      const c = doc.components[cid];
      if (!c || !isContainerComponent(c)) return [];
      const found = componentChildSlots(c).find((s) => s.slotId === slotId);
      return found ? found.children : [];
    };
    if (comp.type === "section") {
      comp.children = orderSlot(`section:${pid}:${cid}`, slotsOf(base), slotsOf(mine), slotsOf(theirs));
    } else if (comp.type === "dialog") {
      comp.children = orderSlot(`dialog:${pid}:${cid}`, slotsOf(base), slotsOf(mine), slotsOf(theirs));
    } else if (comp.type === "tabs") {
      for (const tab of comp.tabs) {
        tab.children = orderSlot(`tab:${pid}:${cid}:${tab.id}`, slotsOf(base, tab.id), slotsOf(mine, tab.id), slotsOf(theirs, tab.id));
      }
    } else if (comp.type === "columns") {
      for (const col of comp.columns) {
        col.children = orderSlot(`column:${pid}:${cid}:${col.id}`, slotsOf(base, col.id), slotsOf(mine, col.id), slotsOf(theirs, col.id));
      }
    }
  }

  // 6. Queries (3-way merge by stable id; keep queries for preserved pages/components)
  const allQueryIds = new Set([...Object.keys(base.queries), ...Object.keys(mine.queries), ...Object.keys(theirs.queries)]) as Set<QueryId>;
  const mergedQueries: Record<QueryId, StudioQuery> = {};
  for (const qid of allQueryIds) {
    const bq = base.queries[qid];
    const mq = mine.queries[qid];
    const tq = theirs.queries[qid];
    const targetPage = mq?.pageId ?? tq?.pageId ?? bq?.pageId;
    if (targetPage && !mergedPages[targetPage]) continue;
    if (bq && mq && tq) {
      if (mq.kind !== tq.kind) {
        ctx.conflicts.push(buildConflict({ itemKind: "app", itemId: ctx.itemId, kind: "same_field", field: `queries.${qid}`, label: "data connection", base: bq, mine: mq, theirs: tq }));
        mergedQueries[qid] = structuredClone(mq);
      } else if (bq.kind === "script" && mq.kind === "script" && tq.kind === "script" && mq.code !== bq.code && tq.code !== bq.code && mq.code !== tq.code) {
        ctx.conflicts.push(buildConflict({ itemKind: "app", itemId: ctx.itemId, kind: "code_both", field: `queries.${qid}`, label: mq.automationId || "script source", base: bq, mine: mq, theirs: tq }));
        mergedQueries[qid] = structuredClone(mq);
      } else {
        mergedQueries[qid] = mergeGenericValue(bq, mq, tq, `queries.${qid}`, "data connection", ctx) as StudioQuery;
      }
    } else if (!bq && mq && !tq) {
      mergedQueries[qid] = structuredClone(mq);
    } else if (!bq && !mq && tq) {
      mergedQueries[qid] = structuredClone(tq);
    } else if (!bq && mq && tq) {
      mergedQueries[qid] = eq(mq, tq) ? structuredClone(mq) : (mergeGenericValue(mq, mq, tq, `queries.${qid}`, "data connection", ctx) as StudioQuery);
    } else if (bq && mq && !tq) {
      if (preservedMinePages.has(mq.pageId) || !eq(bq, mq)) {
        if (!preservedMinePages.has(mq.pageId) && !eq(bq, mq)) {
          ctx.conflicts.push(buildConflict({ itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `queries.${qid}`, label: "data connection", base: bq, mine: mq, theirs: undefined }));
        }
        mergedQueries[qid] = structuredClone(mq);
      }
    } else if (bq && !mq && tq) {
      if (!deletedByMinePages.has(tq.pageId) && !eq(bq, tq)) {
        ctx.conflicts.push(buildConflict({ itemKind: "app", itemId: ctx.itemId, kind: "delete_edit", field: `queries.${qid}`, label: "data connection", base: bq, mine: undefined, theirs: tq }));
      }
    }
  }

  let doc: AppDoc = {
    schemaVersion: 1,
    id: mine.id,
    name,
    ...(icon ? { icon } : {}),
    ...(description ? { description } : {}),
    revision: Math.max(mine.revision, theirs.revision),
    connections: connections ?? {},
    homePageId,
    pages: mergedPages,
    components: mergedComps,
    queries: mergedQueries,
    ...(Object.keys(actions ?? {}).length > 0 ? { actions } : {}),
    ...(Object.keys(definitions ?? {}).length > 0 ? { definitions } : {}),
  };

  // 7. Dependency integrity repair & conflict reporting (ensures result ALWAYS passes staticCheckApp)
  repairAppDependencies(doc, base, mine, theirs, ctx);
  cleanDanglingPageLinks(doc);
  if (locks.size > 0) {
    const enforced = enforceLocks(theirs, doc, locks, { itemKind: "app" });
    if (enforced.reverted.length > 0) {
      doc = enforced.result;
      for (const rev of enforced.reverted) {
        if (!ctx.conflicts.some((c) => c.kind === "locked" && c.field === rev.path)) {
          ctx.conflicts.push(buildConflict({
            itemKind: "app", itemId: ctx.itemId, kind: "locked", field: rev.path, label: rev.path,
            base: rev.after, mine: rev.before, theirs: rev.after,
          }));
        }
      }
    }
  }
  doc = canonicalAppDoc(doc);

  // 8. Auto-apply remembered answers so the same question never comes twice.
  let remainingConflicts = ctx.conflicts;
  if (opts.remembered && opts.remembered.length > 0 && remainingConflicts.length > 0) {
    const applied = apply(doc, opts.remembered, remainingConflicts);
    doc = applied.result;
    remainingConflicts = applied.remaining;
  }

  return {
    result: doc,
    kept: changes(theirs, doc).filter((c) => !c.path.startsWith("revision")),
    news: changes(mine, doc).filter((c) => !c.path.startsWith("revision")),
    conflicts: remainingConflicts,
  };
}

function stripChildrenCopy(c: StudioComponent): StudioComponent {
  const copy = structuredClone(c);
  if (copy.type === "section" || copy.type === "dialog") copy.children = [];
  else if (copy.type === "tabs") for (const t of copy.tabs) t.children = [];
  else if (copy.type === "columns") for (const col of copy.columns) col.children = [];
  return copy;
}

/**
 * Restore any missing dependencies referenced by kept `mine` parts (emitting
 * `dependency_missing` conflicts), enforce per-page query/component budgets,
 * and fix cross-page query/input refs so the merged AppDoc is ALWAYS valid.
 */
function repairAppDependencies(doc: AppDoc, base: AppDoc, mine: AppDoc, theirs: AppDoc, ctx: MergeCtx): void {
  const addDepConflict = (field: string, label: string, mineVal: unknown, theirsVal: unknown) => {
    if (ctx.conflicts.some((c) => c.field === field)) return;
    ctx.conflicts.push(buildConflict({
      itemKind: "app", itemId: ctx.itemId, kind: "dependency_missing", field, label, mine: mineVal, theirs: theirsVal,
    }));
  };

  // Enforce maxComponentsPerPage: if both sides added parts pushing a page over limit, drop newest `theirs`-only additions.
  for (const [pid, page] of Object.entries(doc.pages) as [PageId, StudioPage][]) {
    let all = pageAllComponentIds(doc, pid);
    if (all.length > STUDIO_LIMITS.maxComponentsPerPage) {
      const theirsOnly = all.filter((cid) => !mine.components[cid] && theirs.components[cid]).reverse();
      for (const cid of theirsOnly) {
        if (all.length <= STUDIO_LIMITS.maxComponentsPerPage) break;
        removeCompFromDoc(doc, cid);
        addDepConflict(`components.${cid}`, componentLabel(theirs, cid), undefined, theirs.components[cid]);
        all = pageAllComponentIds(doc, pid);
      }
      // Still over limit? Trim from end of page.components if needed.
      while (all.length > STUDIO_LIMITS.maxComponentsPerPage && page.components.length > 0) {
        const last = page.components[page.components.length - 1]!;
        removeCompFromDoc(doc, last);
        all = pageAllComponentIds(doc, pid);
      }
    }
  }

  // Restore missing definitions, actions, queries referenced by surviving components.
  const pMap = componentParentMap(doc);
  for (const [cid, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
    const pid = pMap.get(cid)?.parent.pageId;
    if (!pid) continue;

    if (c.type === "custom" && !doc.definitions?.[c.definitionId]) {
      const fallback = mine.definitions?.[c.definitionId] ?? theirs.definitions?.[c.definitionId] ?? base.definitions?.[c.definitionId];
      if (fallback) {
        (doc.definitions ??= {})[c.definitionId] = structuredClone(fallback);
        addDepConflict(`definitions.${c.definitionId}`, fallback.name, fallback, undefined);
      }
    }
    if (c.type === "code" && c.actions) {
      for (const aid of c.actions) {
        if (!doc.actions?.[aid]) {
          const fallback = mine.actions?.[aid] ?? theirs.actions?.[aid] ?? base.actions?.[aid];
          if (fallback) {
            (doc.actions ??= {})[aid] = structuredClone(fallback);
            addDepConflict(`actions.${aid}`, fallback.label, fallback, undefined);
          }
        }
      }
    }
    if (c.type === "widget" && c.kind === "button" && c.actionId && !doc.actions?.[c.actionId]) {
      const fallback = mine.actions?.[c.actionId] ?? theirs.actions?.[c.actionId] ?? base.actions?.[c.actionId];
      if (fallback) {
        (doc.actions ??= {})[c.actionId] = structuredClone(fallback);
        addDepConflict(`actions.${c.actionId}`, fallback.label, fallback, undefined);
      }
    }

    // Restore queries read by this component (and their joined parent queries)
    const compAlreadyConflicted = ctx.conflicts.some((conf) => conf.field === `components.${cid}` || conf.field === `pages.${pid}`);
    for (const qid of componentQueryRefs(c)) {
      if (!doc.queries[qid]) {
        const fallback = mine.queries[qid] ?? theirs.queries[qid] ?? base.queries[qid];
        if (fallback) {
          doc.queries[qid] = { ...structuredClone(fallback), pageId: pid };
          if (!compAlreadyConflicted) addDepConflict(`queries.${qid}`, componentLabel(doc, cid), fallback, undefined);
        }
      }
      const q: StudioQuery | undefined = doc.queries[qid];
      if (q && isJoinedQuery(q) && !doc.queries[q.via.parent]) {
        const parentQ = mine.queries[q.via.parent] ?? theirs.queries[q.via.parent] ?? base.queries[q.via.parent];
        if (parentQ) {
          doc.queries[q.via.parent] = { ...structuredClone(parentQ), pageId: pid };
          if (!compAlreadyConflicted) addDepConflict(`queries.${q.via.parent}`, componentLabel(doc, cid), parentQ, undefined);
        }
      }
      // If a component moved to another page while its sole query stayed behind, move the query with it.
      if (q && q.pageId !== pid) {
        const otherReaders = (Object.entries(doc.components) as [ComponentId, StudioComponent][])
          .filter(([oid, oc]) => oid !== cid && pMap.get(oid)?.parent.pageId === q.pageId && componentQueryRefs(oc).includes(qid));
        if (otherReaders.length === 0) {
          q.pageId = pid;
        }
      }
    }
  }

  // Ensure every field read by tables/details/widgets is present in query.fields when query.fields is explicit.
  for (const [cid, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
    const ensureField = (qid: QueryId | undefined, fieldPath: string | undefined) => {
      if (!qid || !fieldPath) return;
      const q: StudioQuery | undefined = doc.queries[qid];
      if (!q || (q.kind !== "list" && q.kind !== "lookup") || !q.fields) return;
      const [first = "", second] = fieldPath.split(".");
      if (second !== undefined && q.includes?.includes(first)) return;
      if (q.kind === "lookup" && q.via.field === first) return;
      if (!q.fields.includes(first) && q.fields.length < STUDIO_LIMITS.maxFields) {
        q.fields.push(first);
        addDepConflict(`queries.${qid}.fields`, `${componentLabel(doc, cid)} (${first})`, q.fields, theirs.queries[qid]);
      }
    };
    if (c.type === "table") {
      for (const col of c.columns) {
        if (!col.from) ensureField(c.query, col.field);
        else ensureField(col.from, col.field);
      }
      ensureField(c.query, c.rowIdField);
      for (const cond of c.selection?.when ?? []) ensureField(c.query, cond.field);
    } else if (c.type === "widget" || c.type === "custom" || c.type === "media") {
      const qid = "query" in c ? c.query : undefined;
      for (const [, f] of studioFieldBindings(c)) ensureField(qid, f);
    }
  }

  // Ensure joined queries live on their parent's page & parent loads parentField.
  for (const [qid, q] of Object.entries(doc.queries) as [QueryId, StudioQuery][]) {
    if (isJoinedQuery(q)) {
      const parent = doc.queries[q.via.parent];
      if (!parent || parent.kind !== "list") {
        // Detach broken join reference from any table column and drop orphan join.
        for (const c of Object.values(doc.components)) {
          if (c.type === "table") c.columns = c.columns.filter((col) => col.from !== qid);
        }
        delete doc.queries[qid];
        continue;
      }
      q.pageId = parent.pageId;
      if (parent.fields) {
        const [first = "", second] = q.via.parentField.split(".");
        if (!(second !== undefined && parent.includes?.includes(first)) && !parent.fields.includes(first)) {
          parent.fields.push(first);
        }
      }
    }
  }

  // Clean query filters/args referencing missing or cross-page inputs or missing page params.
  const latestMap = componentParentMap(doc);
  for (const q of Object.values(doc.queries)) {
    const pageParams = doc.pages[q.pageId]?.params ?? {};
    const validRef = (v: unknown): boolean => {
      if (!isObj(v)) return true;
      if (typeof v.param === "string") return Boolean(pageParams[v.param]);
      if (typeof v.input === "string" && typeof v.key === "string") {
        const inp = doc.components[v.input as ComponentId];
        if (!inp || latestMap.get(v.input as ComponentId)?.parent.pageId !== q.pageId) return false;
        return studioInputKeys(inp).includes(v.key);
      }
      return true;
    };
    if (q.kind === "list" || q.kind === "lookup" || q.kind === "aggregate") {
      if (q.filters) {
        q.filters = q.filters.filter((f) => validRef(f.value));
        if (q.filters.length === 0) delete q.filters;
      }
    } else if (q.kind === "tool" || q.kind === "script") {
      if (q.args) {
        for (const [k, v] of Object.entries(q.args)) if (!validRef(v)) delete q.args[k];
        if (Object.keys(q.args).length === 0) delete q.args;
      }
    } else if (q.kind === "get" && "param" in q.id && !pageParams[q.id.param]) {
      // Restore missing page param from mine/theirs if a kept `get` query needs it.
      const pDef = mine.pages[q.pageId]?.params?.[q.id.param] ?? theirs.pages[q.pageId]?.params?.[q.id.param] ?? { type: "id" as const };
      (doc.pages[q.pageId]!.params ??= {})[q.id.param] = structuredClone(pDef);
    }
  }

  // Enforce pageCallBudget (<= 6 queries per page): drop unused queries first, then theirs-only queries if over budget.
  for (const pid of Object.keys(doc.pages) as PageId[]) {
    let qids = (Object.entries(doc.queries) as [QueryId, StudioQuery][]).filter(([, q]) => q.pageId === pid).map(([id]) => id);
    if (qids.length <= STUDIO_LIMITS.pageCallBudget) continue;
    const used = new Set<QueryId>();
    for (const c of Object.values(doc.components)) for (const r of componentQueryRefs(c)) used.add(r);
    for (const q of Object.values(doc.queries)) if (isJoinedQuery(q)) used.add(q.via.parent);
    for (const qid of qids) {
      if (qids.length <= STUDIO_LIMITS.pageCallBudget) break;
      if (!used.has(qid)) {
        delete doc.queries[qid];
        qids = qids.filter((x) => x !== qid);
      }
    }
    if (qids.length > STUDIO_LIMITS.pageCallBudget) {
      // Drop theirs-only queries and components reading them to stay within budget.
      const theirsOnly = qids.filter((qid) => !mine.queries[qid] && theirs.queries[qid]).reverse();
      for (const qid of theirsOnly) {
        if (qids.length <= STUDIO_LIMITS.pageCallBudget) break;
        for (const [cid, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
          if (componentQueryRefs(c).includes(qid)) removeCompFromDoc(doc, cid);
        }
        delete doc.queries[qid];
        addDepConflict(`queries.${qid}`, "page data limit", undefined, theirs.queries[qid]);
        qids = (Object.entries(doc.queries) as [QueryId, StudioQuery][]).filter(([, q]) => q.pageId === pid).map(([id]) => id);
      }
    }
  }

  // Ensure every referenced connection slot exists in `doc.connections`.
  const ensureConn = (slot: string | undefined) => {
    if (!slot) return;
    if (!doc.connections?.[slot]) {
      const src = mine.connections?.[slot] ?? theirs.connections?.[slot] ?? base.connections?.[slot];
      if (src) (doc.connections ??= {})[slot] = structuredClone(src);
    }
  };
  for (const q of Object.values(doc.queries)) if (q.kind !== "script") ensureConn(q.connection);
  for (const a of Object.values(doc.actions ?? {})) ensureConn(a.connection);
  for (const c of Object.values(doc.components)) {
    if (c.type === "table" && c.batchAction) ensureConn(c.batchAction.connection);
    if (c.type === "form" || c.type === "recordHistory" || c.type === "recordComments") ensureConn(c.connection);
  }
}

function removeCompFromDoc(doc: AppDoc, cid: ComponentId): void {
  const ids = componentSubtreeIds(doc, cid);
  for (const page of Object.values(doc.pages)) page.components = page.components.filter((x) => !ids.includes(x));
  for (const c of Object.values(doc.components)) {
    if (c.type === "section" || c.type === "dialog") c.children = c.children.filter((x) => !ids.includes(x));
    else if (c.type === "tabs") for (const t of c.tabs) t.children = t.children.filter((x) => !ids.includes(x));
    else if (c.type === "columns") for (const col of c.columns) col.children = col.children.filter((x) => !ids.includes(x));
  }
  for (const id of ids) delete doc.components[id];
}

// ---------------------------------------------------------------------------
// Public `merge()` & `apply()`
// ---------------------------------------------------------------------------

/**
 * 3-way merge of `mine` (local) and `theirs` (upstream) against `base`.
 * Works for `AppDoc` and every company setup item kind.
 */
export function merge<T>(base: T, mine: T, theirs: T, opts: MergeOptions = {}): MergeResult<T> {
  if (isAppDocValue(base) && isAppDocValue(mine) && isAppDocValue(theirs)) {
    return mergeAppDoc(base, mine, theirs, opts) as unknown as MergeResult<T>;
  }
  const itemKind: SetupItemKind = opts.itemKind ?? "fact";
  const itemId = opts.itemId ?? (isObj(mine) && typeof mine.id === "string" ? mine.id : "item");
  const locks = normalizeLocks(opts.locks);
  const ctx: MergeCtx = { itemKind, itemId, locks, conflicts: [] };

  let result = mergeGenericValue(base, mine, theirs, "", itemLabel(mine ?? theirs, itemKind), ctx) as T;
  let remainingConflicts = ctx.conflicts;
  if (opts.remembered && opts.remembered.length > 0 && remainingConflicts.length > 0) {
    const applied = apply(result, opts.remembered, remainingConflicts);
    result = applied.result;
    remainingConflicts = applied.remaining;
  }
  return {
    result,
    kept: changes(theirs, result),
    news: changes(mine, result),
    conflicts: remainingConflicts,
  };
}

/**
 * Apply one or more answers to conflicts on `result`, returning the updated
 * value, remaining unanswered conflicts, and normalized `ConflictAnswer` records
 * to store so the same question never comes twice.
 */
export function apply<T>(
  result: T,
  answers: readonly ConflictAnswer[],
  conflicts: readonly Conflict[] = [],
): ApplyResult<T> {
  let next = structuredClone(result);
  const byKey = new Map<string, ConflictAnswer>();
  for (const a of answers) byKey.set(`${a.itemKind}|${a.itemId}|${a.field}|${a.theirsHash}`, a);

  const remaining: Conflict[] = [];
  const applied: ConflictAnswer[] = [];

  for (const c of conflicts) {
    const key = `${c.itemKind}|${c.itemId}|${c.field}|${c.theirsHash}`;
    const ans = byKey.get(key);
    if (!ans) {
      remaining.push(c);
      continue;
    }
    if (c.kind === "locked") {
      // A person's locked change is NEVER kept — not by "mine", "combine", or `{ custom }`.
      // Only "theirs" acknowledges the notice so the person is told once.
      if (ans.answer === "theirs") {
        if (c.field === "*" && c.theirs !== undefined) {
          next = structuredClone(c.theirs) as T;
        } else if (c.field !== "*" && c.theirs !== undefined) {
          if (isAppDocValue(next)) {
            const candidate = structuredClone(next);
            applyAppConflictChoice(candidate, c, c.theirs);
            cleanDanglingPageLinks(candidate);
            const canon = canonicalAppDoc(candidate);
            if (AppDocSchema.safeParse(canon).success && staticCheckApp(canon).ok) {
              next = canon as unknown as T;
            }
          } else {
            next = setAtPath(next, c.field, c.theirs) as T;
          }
        }
        applied.push(ans);
      } else {
        remaining.push(c);
      }
      continue;
    }
    if (ans.answer === "mine") {
      // `mine` is already in `result`.
      applied.push(ans);
      continue;
    }
    const chosen = ans.answer === "theirs" ? c.theirs : typeof ans.answer === "object" && "custom" in ans.answer ? ans.answer.custom : undefined;
    if (ans.answer === "combine" && chosen === undefined) {
      // `combine` requires an agent-supplied `{ custom: ... }` value; keep conflict open until combined.
      remaining.push(c);
      continue;
    }
    if (isAppDocValue(next)) {
      const candidate = structuredClone(next);
      applyAppConflictChoice(candidate, c, chosen);
      cleanDanglingPageLinks(candidate);
      const canon = canonicalAppDoc(candidate);
      if (AppDocSchema.safeParse(canon).success && staticCheckApp(canon).ok) {
        next = canon as unknown as T;
        applied.push(ans);
      } else {
        // Choice would break document invariants (e.g. cycle or invalid custom value); keep conflict open.
        remaining.push(c);
      }
    } else {
      next = setAtPath(next, c.field, chosen) as T;
      applied.push(ans);
    }
  }

  return { result: next, remaining, applied };
}

function detachEverywhere(doc: AppDoc, cid: ComponentId): void {
  for (const p of Object.values(doc.pages)) p.components = p.components.filter((x) => x !== cid);
  for (const c of Object.values(doc.components)) {
    if (c.type === "section" || c.type === "dialog") c.children = c.children.filter((x) => x !== cid);
    else if (c.type === "tabs") for (const t of c.tabs) t.children = t.children.filter((x) => x !== cid);
    else if (c.type === "columns") for (const col of c.columns) col.children = col.children.filter((x) => x !== cid);
  }
}

function pruneUnusedQueries(doc: AppDoc): void {
  let changed = true;
  while (changed) {
    changed = false;
    const used = new Set<QueryId>();
    for (const c of Object.values(doc.components)) for (const r of componentQueryRefs(c)) used.add(r);
    for (const q of Object.values(doc.queries)) if (isJoinedQuery(q)) used.add(q.via.parent);
    for (const qid of Object.keys(doc.queries) as QueryId[]) {
      if (!used.has(qid)) {
        delete doc.queries[qid];
        changed = true;
      }
    }
  }
}

function applyAppConflictChoice(doc: AppDoc, conflict: Conflict, chosen: unknown): void {
  if (conflict.field.startsWith("pages.")) {
    const parts = conflict.field.split(".");
    const pid = parts[1] as PageId;
    if (parts.length === 2) {
      if (chosen === undefined) {
        if (pid !== doc.homePageId && doc.pages[pid]) {
          for (const cid of pageAllComponentIds(doc, pid)) delete doc.components[cid];
          for (const [qid, q] of Object.entries(doc.queries) as [QueryId, StudioQuery][]) if (q.pageId === pid) delete doc.queries[qid];
          delete doc.pages[pid];
        }
        return;
      }
      if (isObj(chosen) && chosen.__bundle === "page") {
        const b = chosen as unknown as PageBundle;
        for (const cid of Object.keys(b.components) as ComponentId[]) detachEverywhere(doc, cid);
        doc.pages[b.pageId] = structuredClone(b.page);
        Object.assign(doc.components, structuredClone(b.components));
        Object.assign(doc.queries, structuredClone(b.queries));
        return;
      }
    }
  }
  if (conflict.field.startsWith("placement.")) {
    const cid = conflict.field.slice("placement.".length) as ComponentId;
    if (isObj(chosen) && typeof chosen.kind === "string" && typeof chosen.pageId === "string" && doc.components[cid]) {
      const targetParent = chosen as unknown as ComponentParent;
      if (slotExists(doc, targetParent)) {
        const sub = new Set(componentSubtreeIds(doc, cid));
        if (targetParent.kind !== "page" && sub.has(targetParent.containerId)) return; // never introduce a cycle
        detachEverywhere(doc, cid);
        if (targetParent.kind === "page") doc.pages[targetParent.pageId]!.components.push(cid);
        else {
          const cont = doc.components[targetParent.containerId];
          if (cont?.type === "section" || cont?.type === "dialog") cont.children.push(cid);
          else if (cont?.type === "tabs") cont.tabs.find((t) => t.id === (targetParent as { slotId: ItemId }).slotId)?.children.push(cid);
          else if (cont?.type === "columns") cont.columns.find((col) => col.id === (targetParent as { slotId: ItemId }).slotId)?.children.push(cid);
        }
      }
    }
    return;
  }
  if (conflict.field.startsWith("components.") && conflict.field.split(".").length === 2) {
    const cid = conflict.field.split(".")[1] as ComponentId;
    if (chosen === undefined) {
      removeCompFromDoc(doc, cid);
      pruneUnusedQueries(doc);
      return;
    }
    if (isObj(chosen) && chosen.__bundle === "subtree") {
      const b = chosen as unknown as SubtreeBundle;
      for (const subId of Object.keys(b.components) as ComponentId[]) detachEverywhere(doc, subId);
      Object.assign(doc.components, structuredClone(b.components));
      Object.assign(doc.queries, structuredClone(b.queries));
      const target = slotExists(doc, b.parent) ? b.parent : doc.pages[b.parent.pageId] ? { kind: "page" as const, pageId: b.parent.pageId } : { kind: "page" as const, pageId: doc.homePageId };
      if (target.kind === "page") doc.pages[target.pageId]!.components.splice(Math.min(b.index, doc.pages[target.pageId]!.components.length), 0, b.rootId);
      else {
        const cont = doc.components[target.containerId];
        if (cont?.type === "section" || cont?.type === "dialog") cont.children.splice(Math.min(b.index, cont.children.length), 0, b.rootId);
        else if (cont?.type === "tabs") {
          const tab = cont.tabs.find((t) => t.id === (target as { slotId: ItemId }).slotId);
          if (tab) tab.children.splice(Math.min(b.index, tab.children.length), 0, b.rootId);
        } else if (cont?.type === "columns") {
          const col = cont.columns.find((x) => x.id === (target as { slotId: ItemId }).slotId);
          if (col) col.children.splice(Math.min(b.index, col.children.length), 0, b.rootId);
        }
      }
      return;
    }
    doc.components[cid] = structuredClone(chosen) as StudioComponent;
    return;
  }
  if (conflict.field.startsWith("queries.") && conflict.field.split(".").length === 2 && chosen === undefined) {
    const qid = conflict.field.split(".")[1] as QueryId;
    delete doc.queries[qid];
    for (const c of Object.values(doc.components)) {
      if ("query" in c && c.query === qid) delete (c as { query?: QueryId }).query;
      if (c.type === "table") c.columns = c.columns.filter((col) => col.from !== qid);
    }
    return;
  }
  // General nested path inside doc (including ID-keyed arrays!)
  setAtPath(doc, conflict.field, chosen);
}

function setAtPath(root: unknown, path: string, value: unknown): unknown {
  if (!path) return structuredClone(value);
  const segs = path.split(".");
  let cur: unknown = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    if (Array.isArray(cur)) {
      const found = cur.find((x) => itemKeyOf(x) === seg);
      if (!found) return root;
      cur = found;
    } else if (isObj(cur)) {
      if (!(seg in cur) || cur[seg] === undefined) cur[seg] = {};
      cur = cur[seg];
    } else {
      return root;
    }
  }
  const last = segs[segs.length - 1]!;
  if (Array.isArray(cur)) {
    const idx = cur.findIndex((x) => itemKeyOf(x) === last);
    if (value === undefined) {
      if (idx >= 0) cur.splice(idx, 1);
    } else if (idx >= 0) {
      cur[idx] = structuredClone(value);
    } else {
      cur.push(structuredClone(value));
    }
  } else if (isObj(cur)) {
    if (value === undefined) delete cur[last];
    else cur[last] = structuredClone(value);
  }
  return root;
}

// ---------------------------------------------------------------------------
// Plain-English narration (`words(changes)`)
// ---------------------------------------------------------------------------

/**
 * Turn a list of changes into calm, plain-English sentences without internal jargon.
 * Used as the zero-LLM default and fallback when describing updates or history.
 */
export function words(list: readonly Change[], opts: { maxItems?: number } = {}): string {
  if (list.length === 0) return "No changes.";
  const maxItems = opts.maxItems ?? 5;
  const sentences: string[] = [];
  const seen = new Set<string>();

  for (const ch of list) {
    if (sentences.length >= maxItems) break;
    const text = describeChange(ch);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    sentences.push(text);
  }
  if (list.length > maxItems) {
    const more = list.length - sentences.length;
    if (more > 0) sentences.push(`And ${more} more small ${more === 1 ? "change" : "changes"}.`);
  }
  return sentences.join(" ");
}

/** Combine upstream `news` and local `kept` changes into one quiet summary line. */
export function summarizeUpdateWords(result: Pick<MergeResult<unknown>, "news" | "kept" | "conflicts">): string {
  const parts: string[] = [];
  if (result.news.length > 0) parts.push(words(result.news, { maxItems: 3 }));
  if (result.kept.length > 0) {
    const firstKept = result.kept[0];
    const keptLabel = firstKept?.label ? cleanLabel(firstKept.label) : "your changes";
    parts.push(result.kept.length === 1 ? `Your ${keptLabel} stayed.` : "Your changes stayed.");
  }
  if (result.conflicts.length > 0) {
    parts.push(result.conflicts.length === 1 ? "1 question needs your choice." : `${result.conflicts.length} questions need your choice.`);
  }
  return parts.length > 0 ? parts.join(" ") : "Everything is up to date.";
}

function cleanLabel(raw: string): string {
  return raw
    .replace(/\b(cmp|pg|qry|def|act|itm|col|fld|tab|flt|btn)_[A-Za-z0-9]+\b/g, "item")
    .replace(/\b(studio|mcp|schema|query|queries|repository|merge|conflict|fork|template|draft|publish)\b/gi, (m) => {
      const lower = m.toLowerCase();
      if (lower === "query" || lower === "queries") return "data";
      if (lower === "mcp") return "connection";
      return "app";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function describeChange(ch: Change): string {
  const rawLabel = ch.label ?? ch.path.split(".").at(-1) ?? "item";
  const label = cleanLabel(rawLabel) || "item";
  const where = ch.where ? ` on ${cleanLabel(ch.where)}` : "";
  switch (ch.kind) {
    case "added":
      return `Added ${label}${where}.`;
    case "removed":
      return `Removed ${label}${where}.`;
    case "moved":
      return `Moved ${label}${where}.`;
    case "set":
      return `Updated ${label}${where}.`;
  }
}
