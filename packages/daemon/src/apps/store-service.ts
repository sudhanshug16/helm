import { type AppRecord, type AppVersionRecord, HelmCore, HelmError } from "@helm/core";
import {
  type AppDoc,
  type AppId,
  type AppOrigin,
  type AppsCreateInput,
  type AppsEditInput,
  type AppsEditResult,
  type AppsSaveDocInput,
  type AppsSaveDocResult,
  type AppSummary,
  type AppVersionId,
  type AppVersionSummaryDto,
  applyStudioEdit,
  canonicalAppDoc,
  canonicalAppJson,
  changes,
  createBlankApp,
  describeLockedNotice,
  enforceLocks,
  newStudioId,
  semanticHashAppDoc,
  staticCheckApp,
  words,
} from "@helm/protocol";
import {
  enforceCompanyAppGuards,
  findCompanyProvenanceForDoc,
  findLatestCompanyBaseDoc,
  formatAdminRecallMessage,
  getActiveAppLocks,
  getActivePartRecalls,
  getWholeAppRecall,
  recordCompanyAppProvenance,
  stripRecalledPartsFromDoc,
} from "./recalls";

export function toAppSummary(app: AppRecord, doc?: AppDoc): AppSummary {
  return {
    id: app.id,
    name: app.name,
    icon: app.icon,
    about: app.about,
    headVersionId: app.headVersionId,
    origin: app.origin,
    conflicts: app.conflicts,
    slotBindings: app.slotBindings,
    news: app.news,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    ...(app.deletedAt ? { deletedAt: app.deletedAt } : {}),
    hasNews: Boolean(app.news && !app.news.dismissedAt),
    conflictCount: app.conflicts.length,
    pageCount: doc ? Object.keys(doc.pages).length : 0,
  };
}

export function toVersionSummary(v: AppVersionRecord): AppVersionSummaryDto {
  return {
    id: v.id,
    appId: v.appId,
    parentId: v.parentId,
    parent2Id: v.parent2Id,
    at: v.at,
    by: v.by,
    words: v.words,
    origin: v.origin,
    docHash: v.docHash,
    isBase: v.isBase,
  };
}

/**
 * Core-backed storage and editing operations for unified Apps.
 * Owned by A1; extended by A3/A4/A8 via the shared `AppsService` facade.
 */
export class AppStoreService {
  constructor(private readonly core: HelmCore) {}

  list(opts: { includeDeleted?: boolean } = {}): AppSummary[] {
    return this.core.apps.list(opts).map((app) => {
      const doc = app.headVersionId ? this.core.apps.getVersion(app.headVersionId)?.doc : undefined;
      return toAppSummary(app, doc);
    });
  }

  get(appId: AppId): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto | null } {
    const app = this.core.apps.require(appId);
    const loaded = app.headVersionId ? this.core.apps.getVersion(app.headVersionId) : undefined;
    if (!loaded) throw new HelmError("not_found", `App ${appId} has no readable version.`);
    return {
      summary: toAppSummary(app, loaded.doc),
      doc: loaded.doc,
      version: toVersionSummary(loaded.version),
    };
  }

  create(
    input: AppsCreateInput & { origin?: AppOrigin; sourceAppId?: AppId },
  ): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto } {
    // Detect whether this app doc is a copy, import, kept view, or fork of a company app
    // (even when given a fresh `doc.id`), so recalls and locks stay attached.
    const provenance = input.origin
      ? { hubAppId: input.origin.hubAppId, origin: input.origin, sourceAppId: input.sourceAppId }
      : input.doc
        ? findCompanyProvenanceForDoc(this.core, input.doc)
        : undefined;

    if (provenance) {
      const wholeRecall = getWholeAppRecall(this.core, provenance.hubAppId);
      if (wholeRecall) {
        throw new HelmError("forbidden", formatAdminRecallMessage(wholeRecall.reason));
      }
    }

    let doc = input.doc
      ? canonicalAppDoc({ ...input.doc, name: input.name, ...(input.icon !== undefined ? { icon: input.icon } : {}), ...(input.description !== undefined ? { description: input.description } : {}) })
      : createBlankApp({ name: input.name, icon: input.icon, description: input.description });

    let inheritedBase: { origin: AppOrigin; doc: AppDoc } | undefined;
    if (provenance) {
      const partRecalls = getActivePartRecalls(this.core, provenance.hubAppId);
      if (partRecalls.length > 0) {
        doc = stripRecalledPartsFromDoc(doc, partRecalls, doc.homePageId).doc;
      }
      inheritedBase = findLatestCompanyBaseDoc(this.core, provenance.hubAppId, provenance.sourceAppId);
      const locks = getActiveAppLocks(this.core, provenance.hubAppId);
      if (locks.length > 0 && inheritedBase) {
        const baseForId = canonicalAppDoc({ ...inheritedBase.doc, id: doc.id });
        doc = canonicalAppDoc({
          ...enforceLocks(baseForId, doc, locks, { itemKind: "app" }).result,
          id: doc.id,
          revision: doc.revision,
        });
      }
    }

    const check = staticCheckApp(doc);
    if (!check.ok) {
      throw new HelmError("bad_request", check.oneLineIssues[0] ?? "App has validation errors.", { issues: check.issues });
    }

    const effectiveOrigin = provenance ? (inheritedBase?.origin ?? provenance.origin) : undefined;
    const created = this.core.apps.create({
      doc,
      icon: input.icon,
      about: input.description,
      words: input.words ?? `Created "${doc.name}"`,
      ...(effectiveOrigin ? { origin: effectiveOrigin } : {}),
    });

    if (effectiveOrigin) {
      const baseSnapshotDoc = inheritedBase
        ? canonicalAppDoc({ ...inheritedBase.doc, id: created.app.id })
        : created.doc;
      this.core.apps.putBaseSnapshot(created.app.id, effectiveOrigin, baseSnapshotDoc);
      recordCompanyAppProvenance(this.core, {
        hubAppId: effectiveOrigin.hubAppId,
        appId: created.app.id,
        release: effectiveOrigin.release,
        baseHash: effectiveOrigin.baseHash,
        doc: baseSnapshotDoc,
      });
    }

    return {
      summary: toAppSummary(created.app, created.doc),
      doc: created.doc,
      version: toVersionSummary(created.version),
    };
  }

  keep(input: {
    name: string;
    description?: string;
    doc: AppDoc;
    origin?: AppOrigin;
    sourceAppId?: AppId;
  }): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto } {
    const provenance = input.origin
      ? { hubAppId: input.origin.hubAppId, origin: input.origin, sourceAppId: input.sourceAppId }
      : findCompanyProvenanceForDoc(this.core, input.doc);
    const freshId = newStudioId("app");
    const doc = canonicalAppDoc({
      ...input.doc,
      id: freshId,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      revision: 0,
    });
    return this.create({
      name: doc.name,
      description: doc.description,
      icon: doc.icon,
      doc,
      words: `Kept "${doc.name}" from chat`,
      ...(provenance ? { origin: provenance.origin, sourceAppId: provenance.sourceAppId } : {}),
    });
  }

  edit(input: AppsEditInput): AppsEditResult {
    const app = this.core.apps.get(input.appId);
    if (!app) {
      return { ok: false, reason: "not_found", message: `App ${input.appId} was not found.` };
    }
    const currentDoc = this.core.apps.getDoc(input.appId);
    if (!currentDoc) {
      return { ok: false, reason: "not_found", message: `App ${input.appId} has no readable version.` };
    }
    const applied = applyStudioEdit(currentDoc, { baseRevision: input.baseRevision, ops: input.ops });
    if (!applied.ok) {
      return {
        ok: false,
        reason: applied.reason === "stale_revision" ? "conflict" : "validation",
        message: applied.message,
        ...(applied.reason === "stale_revision" ? { currentDoc: currentDoc } : {}),
        ...(applied.reason === "invalid" ? { issues: applied.issues } : {}),
      };
    }
    const check = staticCheckApp(applied.doc);
    if (!check.ok) {
      return {
        ok: false,
        reason: "validation",
        message: check.oneLineIssues[0] ?? "App has validation errors.",
        issues: check.issues,
      };
    }
    let guarded;
    try {
      guarded = enforceCompanyAppGuards(this.core, app, applied.doc);
    } catch (e) {
      return {
        ok: false,
        reason: "validation",
        message: e instanceof Error ? e.message : String(e),
      };
    }
    if (guarded.revertedLocks.length > 0 && canonicalAppJson({ ...guarded.doc, revision: currentDoc.revision }) === canonicalAppJson(currentDoc)) {
      return {
        ok: false,
        reason: "validation",
        message: describeLockedNotice(guarded.revertedLocks, currentDoc.name),
      };
    }
    const finalCheck = staticCheckApp(guarded.doc);
    if (!finalCheck.ok) {
      return {
        ok: false,
        reason: "validation",
        message: finalCheck.oneLineIssues[0] ?? "App has validation errors.",
        issues: finalCheck.issues,
      };
    }
    const diff = changes(currentDoc, guarded.doc);
    if (!guarded.notice && semanticHashAppDoc(currentDoc) === semanticHashAppDoc(guarded.doc) && diff.length === 0) {
      const head = app.headVersionId ? this.core.apps.getVersion(app.headVersionId) : undefined;
      if (head) {
        return {
          ok: true,
          summary: toAppSummary(app, currentDoc),
          doc: currentDoc,
          version: toVersionSummary(head.version),
        };
      }
    }
    const summaryWords = input.words?.trim() || words(diff) || "Updated app";
    const committed = this.core.apps.commitVersion({
      appId: input.appId,
      doc: guarded.doc,
      by: input.by ?? "me",
      words: summaryWords,
      ...(guarded.notice
        ? { news: { release: app.origin?.release ?? 0, words: guarded.notice, at: this.core.clock().toISOString() } }
        : {}),
    });
    return {
      ok: true,
      summary: toAppSummary(committed.app, committed.doc),
      doc: committed.doc,
      version: toVersionSummary(committed.version),
    };
  }

  saveDoc(input: AppsSaveDocInput): AppsSaveDocResult {
    const app = this.core.apps.get(input.appId);
    const currentDoc = this.core.apps.getDoc(input.appId);
    if (!app || !currentDoc) throw new HelmError("not_found", `App ${input.appId} was not found.`);
    const nextDoc = canonicalAppDoc({ ...input.doc, id: input.appId, revision: currentDoc.revision + 1 });
    const check = staticCheckApp(nextDoc);
    if (!check.ok) {
      return {
        ok: false,
        reason: "validation",
        message: check.oneLineIssues[0] ?? "App has validation errors.",
        issues: check.issues,
      };
    }
    let guarded;
    try {
      guarded = enforceCompanyAppGuards(this.core, app, nextDoc);
    } catch (e) {
      return {
        ok: false,
        reason: "validation",
        message: e instanceof Error ? e.message : String(e),
        issues: [],
      };
    }
    if (guarded.revertedLocks.length > 0 && canonicalAppJson({ ...guarded.doc, revision: currentDoc.revision }) === canonicalAppJson(currentDoc)) {
      return {
        ok: false,
        reason: "validation",
        message: describeLockedNotice(guarded.revertedLocks, currentDoc.name),
        issues: [],
      };
    }
    const diff = changes(currentDoc, guarded.doc);
    if (!guarded.notice && semanticHashAppDoc(currentDoc) === semanticHashAppDoc(guarded.doc) && diff.length === 0) {
      const head = app.headVersionId ? this.core.apps.getVersion(app.headVersionId) : undefined;
      if (head) {
        return {
          ok: true,
          summary: toAppSummary(app, currentDoc),
          doc: currentDoc,
          version: toVersionSummary(head.version),
        };
      }
    }
    const summaryWords = input.words?.trim() || words(diff) || "Updated app";
    const committed = this.core.apps.commitVersion({
      appId: input.appId,
      doc: guarded.doc,
      by: input.by ?? "me",
      words: summaryWords,
      ...(guarded.notice
        ? { news: { release: app.origin?.release ?? 0, words: guarded.notice, at: this.core.clock().toISOString() } }
        : {}),
    });
    return {
      ok: true,
      summary: toAppSummary(committed.app, committed.doc),
      doc: committed.doc,
      version: toVersionSummary(committed.version),
    };
  }

  delete(appId: AppId): { deleted: boolean } {
    return { deleted: this.core.apps.delete(appId) };
  }

  history(appId: AppId, limit = 100): AppVersionSummaryDto[] {
    const app = this.core.apps.get(appId, { includeDeleted: true });
    if (!app) throw new HelmError("not_found", `App ${appId} was not found.`);
    return this.core.apps.listVersions(appId, limit).map(toVersionSummary);
  }

  version(appId: AppId, versionId: AppVersionId): { version: AppVersionSummaryDto; doc: AppDoc } {
    const app = this.core.apps.get(appId, { includeDeleted: true });
    if (!app) throw new HelmError("not_found", `App ${appId} was not found.`);
    const loaded = this.core.apps.getVersion(versionId);
    if (!loaded || loaded.version.appId !== appId) {
      throw new HelmError("not_found", `Version ${versionId} was not found for app ${appId}.`);
    }
    return { version: toVersionSummary(loaded.version), doc: loaded.doc };
  }

  undo(appId: AppId): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto } {
    const maybeDeleted = this.core.apps.get(appId, { includeDeleted: true });
    if (maybeDeleted?.origin?.hubAppId) {
      const recall = getWholeAppRecall(this.core, maybeDeleted.origin.hubAppId);
      if (recall) throw new HelmError("forbidden", formatAdminRecallMessage(recall.reason));
    }
    try {
      const undone = this.core.apps.undo(appId);
      return { summary: toAppSummary(undone.app, undone.doc), doc: undone.doc, version: toVersionSummary(undone.version) };
    } catch (e) {
      if (e instanceof HelmError) throw e;
      throw new HelmError("bad_request", e instanceof Error ? e.message : String(e));
    }
  }

  goBack(appId: AppId, versionId: AppVersionId, customWords?: string): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto } {
    const maybeDeleted = this.core.apps.get(appId, { includeDeleted: true });
    if (maybeDeleted?.origin?.hubAppId) {
      const recall = getWholeAppRecall(this.core, maybeDeleted.origin.hubAppId);
      if (recall) throw new HelmError("forbidden", formatAdminRecallMessage(recall.reason));
    }
    try {
      const restored = this.core.apps.goBack(appId, versionId, customWords);
      return { summary: toAppSummary(restored.app, restored.doc), doc: restored.doc, version: toVersionSummary(restored.version) };
    } catch (e) {
      if (e instanceof HelmError) throw e;
      throw new HelmError("bad_request", e instanceof Error ? e.message : String(e));
    }
  }

  bindSlot(appId: AppId, slot: string, connectionId: string | null): { slotBindings: Record<string, string> } {
    return { slotBindings: this.core.apps.setSlotBinding(appId, slot, connectionId) };
  }

  dismissNews(appId: AppId): { summary: AppSummary } {
    const app = this.core.apps.require(appId);
    const updated = app.news
      ? this.core.apps.setNews(appId, { ...app.news, dismissedAt: this.core.clock().toISOString() })
      : app;
    const doc = this.core.apps.getDoc(appId);
    return { summary: toAppSummary(updated, doc) };
  }
}
