import { type AppRecord, type HelmCore, HelmError } from "@helm/core";
import {
  type ActionId,
  type AppDoc,
  type ComponentId,
  type HubAppId,
  type HubAppPartRecall,
  type HubRecalledApp,
  type LockedChange,
  type PageId,
  type QueryId,
  type StudioComponent,
  type StudioQuery,
  canonicalAppDoc,
  componentDirectChildren,
  describeLockedNotice,
  enforceLocks,
  isContainerComponent,
  pageAllComponentIds,
} from "@helm/protocol";
import { scrubPlainWords } from "./update-words";

/** Synced per-hubAppId active part recalls so offline devices, undo, go-back, and imports never resurrect recalled parts. */
export const ACTIVE_APP_RECALLS_KEY = "company.apps.recalls";
/** Synced per-hubAppId active whole-app recalls so recalled apps stay out on undo, go-back, restore, import, and install. */
export const ACTIVE_WHOLE_APP_RECALLS_KEY = "company.apps.recalledApps";
/** Synced per-hubAppId active company lock paths so local editing, undo, and go-back always enforce locks. */
export const ACTIVE_APP_LOCKS_KEY = "company.apps.locks";

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Exact plain-English recall message required on the computer. */
export function formatAdminRecallMessage(reason?: string): string {
  const clean = scrubPlainWords(reason?.trim() || "Removed by your company.", 200);
  return clean.toLowerCase().startsWith("an admin turned this off:") ? clean : `An admin turned this off: ${clean}`;
}

export function getWholeAppRecall(core: HelmCore, hubAppId: HubAppId): HubRecalledApp | undefined {
  const all = core.settings.get<Record<string, HubRecalledApp> | null>(ACTIVE_WHOLE_APP_RECALLS_KEY, null);
  const entry = isObj(all) ? all[hubAppId] : undefined;
  return entry && typeof entry.hubAppId === "string" ? entry : undefined;
}

export function rememberWholeAppRecall(core: HelmCore, recall: HubRecalledApp): void {
  const all = core.settings.get<Record<string, HubRecalledApp> | null>(ACTIVE_WHOLE_APP_RECALLS_KEY, null);
  const next = isObj(all) ? { ...all } : {};
  next[recall.hubAppId] = recall;
  core.settings.set(ACTIVE_WHOLE_APP_RECALLS_KEY, next);
}

export function clearWholeAppRecall(core: HelmCore, hubAppId: HubAppId): void {
  const all = core.settings.get<Record<string, HubRecalledApp> | null>(ACTIVE_WHOLE_APP_RECALLS_KEY, null);
  if (!isObj(all) || !(hubAppId in all)) return;
  const next = { ...all };
  delete next[hubAppId];
  core.settings.set(ACTIVE_WHOLE_APP_RECALLS_KEY, next);
}

export function getActivePartRecalls(core: HelmCore, hubAppId: HubAppId): HubAppPartRecall[] {
  const all = core.settings.get<Record<string, HubAppPartRecall[]> | null>(ACTIVE_APP_RECALLS_KEY, null);
  return isObj(all) && Array.isArray(all[hubAppId]) ? all[hubAppId]! : [];
}

export function rememberPartRecalls(
  core: HelmCore,
  hubAppId: HubAppId,
  recalls: readonly HubAppPartRecall[],
): HubAppPartRecall[] {
  const existing = getActivePartRecalls(core, hubAppId);
  if (recalls.length === 0) return existing;
  const byKey = new Map<string, HubAppPartRecall>();
  for (const r of existing) byKey.set(`${r.kind}:${r.targetId}`, r);
  let changed = false;
  for (const r of recalls) {
    const k = `${r.kind}:${r.targetId}`;
    const prev = byKey.get(k);
    if (!prev || prev.reason !== r.reason || prev.mode !== r.mode) changed = true;
    byKey.set(k, r);
  }
  const merged = [...byKey.values()];
  if (changed) {
    const all = core.settings.get<Record<string, HubAppPartRecall[]> | null>(ACTIVE_APP_RECALLS_KEY, null);
    const next = isObj(all) ? { ...all } : {};
    next[hubAppId] = merged;
    core.settings.set(ACTIVE_APP_RECALLS_KEY, next);
  }
  return merged;
}

export function getActiveAppLocks(core: HelmCore, hubAppId: HubAppId): string[] {
  const all = core.settings.get<Record<string, string[]> | null>(ACTIVE_APP_LOCKS_KEY, null);
  const direct = isObj(all) && Array.isArray(all[hubAppId]) ? all[hubAppId]! : [];
  // Also include any locks configured for this app in company setup shared state.
  const setupShared = core.settings.get<{ itemMeta?: Record<string, { locked?: string[] }> } | null>("company.setup.state", null);
  const fromSetup = setupShared?.itemMeta?.[`app:${hubAppId}`]?.locked ?? [];
  return [...new Set([...direct, ...fromSetup])];
}

export function rememberAppLocks(core: HelmCore, hubAppId: HubAppId, locks: readonly string[]): void {
  const cleaned = [...new Set(locks.map((l) => l.trim()).filter(Boolean))];
  const all = core.settings.get<Record<string, string[]> | null>(ACTIVE_APP_LOCKS_KEY, null);
  const existing = isObj(all) && Array.isArray(all[hubAppId]) ? all[hubAppId]! : [];
  if (existing.length === cleaned.length && existing.every((v, i) => v === cleaned[i])) return;
  const next = isObj(all) ? { ...all } : {};
  if (cleaned.length > 0) next[hubAppId] = cleaned;
  else delete next[hubAppId];
  core.settings.set(ACTIVE_APP_LOCKS_KEY, next);
}

/** Remove a component subtree from an AppDoc (used when a company recalls a component). */
export function removeComponentSubtree(doc: AppDoc, rootId: ComponentId): boolean {
  if (!doc.components[rootId]) return false;
  const ids = new Set<ComponentId>();
  const walk = (cid: ComponentId) => {
    if (ids.has(cid) || !doc.components[cid]) return;
    ids.add(cid);
    const c = doc.components[cid]!;
    if (isContainerComponent(c)) {
      for (const ch of componentDirectChildren(c)) walk(ch);
    }
  };
  walk(rootId);

  for (const page of Object.values(doc.pages)) {
    page.components = page.components.filter((x) => !ids.has(x));
  }
  for (const comp of Object.values(doc.components)) {
    if (comp.type === "section" || comp.type === "dialog") {
      comp.children = comp.children.filter((x) => !ids.has(x));
    } else if (comp.type === "tabs") {
      for (const t of comp.tabs) t.children = t.children.filter((x) => !ids.has(x));
    } else if (comp.type === "columns") {
      for (const col of comp.columns) col.children = col.children.filter((x) => !ids.has(x));
    }
  }
  for (const id of ids) delete doc.components[id];
  return true;
}

/** Remove an action and any references to it (used when a company recalls an action). */
export function removeActionFromDoc(doc: AppDoc, actionId: ActionId): boolean {
  let removed = false;
  if (doc.actions?.[actionId]) {
    delete doc.actions[actionId];
    removed = true;
  }
  for (const comp of Object.values(doc.components) as StudioComponent[]) {
    if (comp.type === "widget" && comp.kind === "button" && comp.actionId === actionId) {
      delete (comp as { actionId?: ActionId }).actionId;
      removed = true;
    } else if (comp.type === "code" && comp.actions?.includes(actionId)) {
      comp.actions = comp.actions.filter((a) => a !== actionId);
      if (comp.actions.length === 0) delete comp.actions;
      removed = true;
    } else if (comp.type === "table" && comp.rowButtons?.some((b) => b.action?.id === actionId)) {
      comp.rowButtons = comp.rowButtons.filter((b) => b.action?.id !== actionId);
      removed = true;
    } else if (comp.type === "detail" && comp.actions?.some((a) => a.id === actionId)) {
      comp.actions = comp.actions.filter((a) => a.id !== actionId);
      removed = true;
    }
  }
  return removed;
}

/** Remove a page and its components/queries/dangling links (used when a company recalls a page). */
export function removePageFromDoc(doc: AppDoc, pageId: PageId, fallbackHome?: PageId): boolean {
  if (!doc.pages[pageId]) return false;
  const pageIds = Object.keys(doc.pages) as PageId[];
  if (pageIds.length <= 1) return false;
  if (doc.homePageId === pageId) {
    const nextHome = fallbackHome && fallbackHome !== pageId && doc.pages[fallbackHome]
      ? fallbackHome
      : pageIds.find((p) => p !== pageId)!;
    doc.homePageId = nextHome;
  }
  for (const cid of pageAllComponentIds(doc, pageId)) delete doc.components[cid];
  for (const [qid, q] of Object.entries(doc.queries) as [QueryId, StudioQuery][]) {
    if (q.pageId === pageId) delete doc.queries[qid];
  }
  delete doc.pages[pageId];
  const isDangling = (link: { kind: string; pageId?: PageId } | undefined): boolean =>
    Boolean(link && link.kind === "page" && link.pageId === pageId);
  for (const comp of Object.values(doc.components) as StudioComponent[]) {
    if (comp.type === "table") {
      if (isDangling(comp.rowLink)) delete comp.rowLink;
      if (comp.rowButtons) comp.rowButtons = comp.rowButtons.filter((b) => !isDangling(b.link));
    } else if (comp.type === "widget" && comp.kind === "button" && isDangling(comp.link)) {
      delete comp.link;
    } else if (comp.type === "detail") {
      for (const f of comp.fields) {
        if (isDangling(f.link)) delete f.link;
      }
    }
  }
  return true;
}

function componentDisplayLabel(doc: AppDoc, cid: ComponentId): string {
  const c = doc.components[cid];
  if (!c) return "part";
  if ("title" in c && typeof c.title === "string" && c.title.trim()) return c.title.trim();
  if ("label" in c && typeof c.label === "string" && c.label.trim()) return c.label.trim();
  return "part";
}

export function stripRecalledPartsFromDoc(
  inputDoc: AppDoc,
  recalls: readonly HubAppPartRecall[],
  fallbackHome?: PageId,
): { doc: AppDoc; stripped: HubAppPartRecall[]; notes: string[] } {
  if (recalls.length === 0) return { doc: inputDoc, stripped: [], notes: [] };
  const doc = structuredClone(inputDoc);
  const stripped: HubAppPartRecall[] = [];
  const notes: string[] = [];

  for (const recall of recalls) {
    const why = formatAdminRecallMessage(recall.reason);
    if (recall.kind === "component") {
      const cid = recall.targetId as ComponentId;
      if (!doc.components[cid]) continue;
      const label = scrubPlainWords(componentDisplayLabel(doc, cid), 60);
      if (removeComponentSubtree(doc, cid)) {
        stripped.push(recall);
        notes.push(`Removed "${label}". ${why} Your own additions stay readable in history.`);
      }
    } else if (recall.kind === "page") {
      const pid = recall.targetId as PageId;
      const page = doc.pages[pid];
      if (!page) continue;
      const label = scrubPlainWords(page.name, 60);
      if (removePageFromDoc(doc, pid, fallbackHome)) {
        stripped.push(recall);
        notes.push(`Removed the "${label}" page. ${why} Your own additions stay readable in history.`);
      }
    } else if (recall.kind === "action") {
      const aid = recall.targetId as ActionId;
      const label = scrubPlainWords(doc.actions?.[aid]?.label ?? "action", 60);
      if (removeActionFromDoc(doc, aid)) {
        stripped.push(recall);
        notes.push(`Removed the "${label}" action. ${why} Your own additions stay readable in history.`);
      }
    }
  }

  return {
    doc: stripped.length > 0 ? canonicalAppDoc(doc) : inputDoc,
    stripped,
    notes,
  };
}

/**
 * Enforce active company recalls AND active company locks on a candidate local
 * `AppDoc` before writing it (used by edit, saveDoc, undo, goBack, import).
 */
export function enforceCompanyAppGuards(
  core: HelmCore,
  app: AppRecord,
  candidateDoc: AppDoc,
): {
  doc: AppDoc;
  strippedRecalls: HubAppPartRecall[];
  revertedLocks: LockedChange[];
  notice?: string;
} {
  const hubAppId = app.origin?.hubAppId;
  if (!hubAppId) {
    return { doc: candidateDoc, strippedRecalls: [], revertedLocks: [] };
  }

  // 1. Whole-app recall blocks any edit, restore, undo, or goBack.
  const wholeRecall = getWholeAppRecall(core, hubAppId);
  if (wholeRecall) {
    throw new HelmError("forbidden", formatAdminRecallMessage(wholeRecall.reason));
  }

  // 2. Strip any recalled parts so undo / goBack / import / edit can never bring them back.
  const partRecalls = getActivePartRecalls(core, hubAppId);
  const baseDoc = app.origin
    ? core.apps.getBaseVersion(app.id, hubAppId, app.origin.release)?.doc
    : undefined;
  const afterRecalls = stripRecalledPartsFromDoc(candidateDoc, partRecalls, baseDoc?.homePageId);

  // 3. Enforce active company locks against the authoritative base release.
  const locks = getActiveAppLocks(core, hubAppId);
  let finalDoc = afterRecalls.doc;
  let revertedLocks: LockedChange[] = [];
  if (locks.length > 0 && baseDoc) {
    const enforced = enforceLocks(baseDoc, finalDoc, locks, { itemKind: "app" });
    if (enforced.reverted.length > 0) {
      finalDoc = canonicalAppDoc({ ...enforced.result, id: app.id, revision: finalDoc.revision });
      revertedLocks = enforced.reverted;
    }
  }

  const noticeParts: string[] = [];
  if (revertedLocks.length > 0) {
    noticeParts.push(describeLockedNotice(revertedLocks, candidateDoc.name));
  }
  if (afterRecalls.notes.length > 0) {
    noticeParts.push(afterRecalls.notes[0]!);
  }

  return {
    doc: finalDoc,
    strippedRecalls: afterRecalls.stripped,
    revertedLocks,
    ...(noticeParts.length > 0 ? { notice: noticeParts.join(" ") } : {}),
  };
}
