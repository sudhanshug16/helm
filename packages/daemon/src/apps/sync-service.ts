import { HelmError, type AppRecord, type HelmCore } from "@helm/core";
import {
  AppDocSchema,
  apply,
  canonicalAppDoc,
  canonicalJson,
  changes,
  describeLockedNotice,
  enforceLocks,
  hashAppDoc,
  merge,
  prepareAppDocForSharing,
  sanitizeOutboundAppText,
  semanticHashAppDoc,
  sha256Hex,
  staticCheckApp,
  ulid,
  words as deterministicChangeWords,
  type AppDoc,
  type AppId,
  type AppOrigin,
  type AppRemovedNotice,
  type AppSummary,
  type AppVersionSummaryDto,
  type CompanySetupStatus,
  type Conflict,
  type ConflictAnswer,
  type ConflictResolutionAnswer,
  type HubAppId,
  type HubAppPartRecall,
  type HubApprovalItem,
  type HubCatalogueApp,
  type HubRecalledApp,
  type HubUserRole,
  type SetupItemKind,
} from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";
import {
  CompanySetupEngine,
  type CompanySetupDeps,
} from "./company-setup";
import {
  HubAppRecalledClientError,
  HubAppsClient,
  type HubAppRecallSpec,
  type HubAppReleasePayload,
  type HubConnectionSource,
  type HubSetupItemSpec,
} from "./hub-apps-client";
import {
  clearWholeAppRecall,
  formatAdminRecallMessage,
  getActiveAppLocks,
  getWholeAppRecall,
  recordCompanyAppProvenance,
  rememberAppLocks,
  rememberPartRecalls,
  rememberWholeAppRecall,
  stripRecalledPartsFromDoc,
} from "./recalls";
import { reconcileLocalSharedScriptedPages } from "./legacy-migrate";
import { toAppSummary, toVersionSummary } from "./store-service";
import {
  combineCodeConflict,
  narrateUpdate,
  scrubPlainWords,
  type TextCompletionRunner,
} from "./update-words";

const PENDING_SHARES_KEY = "local.company.pendingShares";
/** Stable share request ids persisted before the first HTTP attempt so crashes/retries never duplicate Hub apps. */
const PENDING_SHARE_REQUESTS_KEY = "local.company.pendingShareRequests";
/** Dismissible notices shown in Apps Home when a company app is withdrawn or recalled. */
const APP_REMOVED_NOTICES_KEY = "company.apps.notices";
const MAX_REMOVED_NOTICES = 20;

/** Deterministic local AppId for a Hub app so two offline devices install to the exact same id. */
export function hubLocalAppId(hubAppId: HubAppId, epoch?: number): AppId {
  const seed = epoch === undefined ? hubAppId : `${hubAppId}|e${epoch}`;
  return `app_h${sha256Hex(seed).slice(0, 20)}` as AppId;
}

export interface AppSyncDeps {
  core: HelmCore;
  hub: HubConnectionSource;
  fetch?: typeof fetch;
  mcp: CompanySetupDeps["mcp"];
  mcpOAuth?: CompanySetupDeps["mcpOAuth"];
  webApps: CompanySetupDeps["webApps"];
  dictation: CompanySetupDeps["dictation"];
  triggers: CompanySetupDeps["triggers"];
  secrets: CompanySetupDeps["secrets"];
  hubConfig?: CompanySetupDeps["hub"];
  automations?: CompanySetupDeps["automations"];
  runtime?: () => TextCompletionRunner | undefined;
  which?: (command: string) => string | null | undefined;
  dataDir?: string;
  purgeAppCache?: () => void | Promise<void>;
  /** Best-effort screenshot capture when sharing an app (returns data:image/png;base64,... URIs). */
  captureScreenshots?: (appId: AppId, doc: AppDoc) => Promise<string[]>;
  onNotice?: (message: string) => void;
  logger?: Logger;
  /** Maximum random jitter (ms) before periodic sync polls Hub. Defaults to 3000ms (0 in tests). */
  pollJitterMs?: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Sync, sharing, Hub catalogue, conflict resolution, and Company Setup service.
 */
export class AppSyncService {
  private deps?: AppSyncDeps;
  private hubApps?: HubAppsClient;
  private setup?: CompanySetupEngine;
  private syncing?: Promise<void>;

  constructor(deps?: AppSyncDeps) {
    if (deps) this.attach(deps);
  }

  /** Wire daemon dependencies after all daemon services have been constructed. */
  attach(deps: AppSyncDeps): void {
    this.deps = deps;
    this.hubApps = new HubAppsClient(deps.hub, { fetch: deps.fetch });
    this.setup = new CompanySetupEngine({
      core: deps.core,
      hubApps: this.hubApps,
      mcp: deps.mcp,
      mcpOAuth: deps.mcpOAuth,
      webApps: deps.webApps,
      dictation: deps.dictation,
      triggers: deps.triggers,
      secrets: deps.secrets,
      hub: deps.hubConfig,
      automations: deps.automations,
      runtime: deps.runtime,
      which: deps.which,
      dataDir: deps.dataDir,
      purgeAppCache: deps.purgeAppCache,
      syncAppItem: (spec, release, opts) => this.syncCompanySetupAppItem(spec, release, opts),
      removeAppItem: (itemId, release, opts) => this.removeCompanySetupAppItem(itemId, release, opts),
      onNotice: deps.onNotice,
      logger: deps.logger,
    });
  }

  private requireAttached(): { deps: AppSyncDeps; hubApps: HubAppsClient; setup: CompanySetupEngine } {
    if (!this.deps || !this.hubApps || !this.setup) {
      throw new HelmError("unavailable", "Company sync is not ready yet.");
    }
    return { deps: this.deps, hubApps: this.hubApps, setup: this.setup };
  }

  private readPendingShares(): Record<string, AppId> {
    if (!this.deps) return {};
    const raw = this.deps.core.settings.get<Record<string, AppId> | null>(PENDING_SHARES_KEY, null);
    return isObj(raw) ? (raw as Record<string, AppId>) : {};
  }

  private savePendingShare(hubAppId: HubAppId, appId: AppId): void {
    if (!this.deps) return;
    const map = this.readPendingShares();
    map[hubAppId] = appId;
    this.deps.core.settings.set(PENDING_SHARES_KEY, map);
  }

  private clearPendingShare(hubAppId: HubAppId): void {
    if (!this.deps) return;
    const map = this.readPendingShares();
    if (hubAppId in map) {
      delete map[hubAppId];
      this.deps.core.settings.set(PENDING_SHARES_KEY, map);
    }
  }

  private stopRecalledAppLocally(
    app: AppRecord,
    recall: HubRecalledApp,
    releaseNum: number,
  ): void {
    const { deps, setup } = this.requireAttached();
    const curDoc = deps.core.apps.getDoc(app.id);
    if (curDoc) {
      recordCompanyAppProvenance(deps.core, {
        hubAppId: recall.hubAppId,
        appId: app.id,
        release: app.origin?.release ?? releaseNum,
        baseHash: app.origin?.baseHash ?? hashAppDoc(curDoc),
        doc: curDoc,
      });
    }
    rememberWholeAppRecall(deps.core, recall);
    deps.core.apps.delete(app.id);
    if (deps.purgeAppCache) {
      void Promise.resolve(deps.purgeAppCache()).catch(() => undefined);
    }
    const why = formatAdminRecallMessage(recall.reason);
    const news = scrubPlainWords(`Removed "${app.name}". ${why} Your own additions stay readable in history.`, 280);
    setup.recordCompanyNews(releaseNum, news);
    this.recordRemovedNotice({
      hubAppId: recall.hubAppId,
      appName: app.name,
      kind: "recalled",
      reason: recall.reason || "Removed by your company.",
    });
    this.clearPendingShare(recall.hubAppId);
  }

  /** List dismissible notices for company apps that were turned off or recalled. */
  listRemovedNotices(): AppRemovedNotice[] {
    if (!this.deps) return [];
    const raw = this.deps.core.settings.get<unknown>(APP_REMOVED_NOTICES_KEY, []);
    if (!Array.isArray(raw)) return [];
    const out: AppRemovedNotice[] = [];
    for (const item of raw) {
      if (
        isObj(item) &&
        typeof item.id === "string" &&
        typeof item.hubAppId === "string" &&
        typeof item.appName === "string" &&
        (item.kind === "withdrawn" || item.kind === "recalled") &&
        typeof item.reason === "string" &&
        typeof item.at === "string"
      ) {
        out.push({
          id: item.id,
          hubAppId: item.hubAppId as HubAppId,
          appName: item.appName,
          kind: item.kind,
          reason: item.reason,
          at: item.at,
        });
      }
    }
    return out;
  }

  private recordRemovedNotice(input: {
    hubAppId: HubAppId;
    appName: string;
    kind: "withdrawn" | "recalled";
    reason: string;
  }): void {
    if (!this.deps) return;
    const at = this.deps.core.clock().toISOString();
    const reason = scrubPlainWords(input.reason || "It was turned off by your company.", 220);
    const id = `notice_${sha256Hex(`${input.hubAppId}|${input.kind}|${reason}`).slice(0, 16)}`;
    const existing = this.listRemovedNotices().filter((n) => n.id !== id && n.hubAppId !== input.hubAppId);
    const next: AppRemovedNotice[] = [
      { id, hubAppId: input.hubAppId, appName: input.appName, kind: input.kind, reason, at },
      ...existing,
    ].slice(0, MAX_REMOVED_NOTICES);
    this.deps.core.settings.set(APP_REMOVED_NOTICES_KEY, next);
  }

  dismissRemovedNotice(noticeId: string): void {
    if (!this.deps) return;
    const existing = this.listRemovedNotices();
    const next = existing.filter((n) => n.id !== noticeId);
    if (next.length !== existing.length) {
      this.deps.core.settings.set(APP_REMOVED_NOTICES_KEY, next);
    }
  }

  /** Report this computer's currently installed company apps to the Hub so usage counts stay accurate. */
  async reportInstalledApps(signal?: AbortSignal): Promise<void> {
    if (!this.deps || !this.hubApps || !this.hubApps.active) return;
    const installed: { hubAppId: HubAppId; release: number }[] = [];
    const seen = new Set<string>();
    for (const app of this.deps.core.apps.list()) {
      const hubAppId = app.origin?.hubAppId;
      if (!hubAppId || seen.has(hubAppId)) continue;
      seen.add(hubAppId);
      installed.push({ hubAppId, release: app.origin!.release });
    }
    const ok = await this.hubApps.syncInstalls(installed, signal);
    if (!ok) {
      this.deps.logger?.debug("could not report installed company apps to Hub", { area: "apps-sync" });
    }
  }

  private getOrCreateShareRequestId(appId: AppId, fingerprint: string): string {
    if (!this.deps) return `shr_${ulid()}`;
    const raw = this.deps.core.settings.get<Record<string, { requestId: string; fingerprint: string }> | null>(
      PENDING_SHARE_REQUESTS_KEY,
      null,
    );
    const map = isObj(raw) ? ({ ...raw } as Record<string, { requestId: string; fingerprint: string }>) : {};
    const existing = map[appId];
    if (existing && existing.fingerprint === fingerprint && typeof existing.requestId === "string" && existing.requestId) {
      return existing.requestId;
    }
    const requestId = `shr_${ulid()}`;
    map[appId] = { requestId, fingerprint };
    this.deps.core.settings.set(PENDING_SHARE_REQUESTS_KEY, map);
    return requestId;
  }

  private clearShareRequestId(appId: AppId): void {
    if (!this.deps) return;
    const raw = this.deps.core.settings.get<Record<string, { requestId: string; fingerprint: string }> | null>(
      PENDING_SHARE_REQUESTS_KEY,
      null,
    );
    if (!isObj(raw) || !(appId in raw)) return;
    const next = { ...raw };
    delete next[appId];
    this.deps.core.settings.set(PENDING_SHARE_REQUESTS_KEY, next);
  }

  /** Enforce active recalls and locks on a local app (even when already at the latest release). */
  private enforceActiveRecallsAndLocksOnApp(
    app: AppRecord,
    hubAppId: HubAppId,
    recalls: readonly HubAppPartRecall[],
    locks: readonly string[],
    releaseNum: number,
  ): boolean {
    const { deps, setup } = this.requireAttached();
    const curDoc = deps.core.apps.getDoc(app.id);
    if (!curDoc) return false;

    const wholeRecall = recalls.find((r) => r.kind === "app");
    if (wholeRecall) {
      this.stopRecalledAppLocally(
        app,
        { hubAppId, name: app.name, reason: wholeRecall.reason, at: wholeRecall.at || deps.core.clock().toISOString() },
        releaseNum,
      );
      return true;
    }

    const baseDoc =
      deps.core.apps.getLatestBaseVersion(app.id, hubAppId)?.doc ??
      (app.origin ? deps.core.apps.getBaseVersion(app.id, hubAppId, app.origin.release)?.doc : undefined);
    const stripped = stripRecalledPartsFromDoc(curDoc, recalls, baseDoc?.homePageId);
    let candidate = stripped.doc;
    let conflicts = [...app.conflicts];
    for (const r of stripped.stripped) {
      conflicts = conflicts.filter((c) => !conflictTargetsRecalled(c, r));
    }

    const notes = [...stripped.notes];
    if (locks.length > 0 && baseDoc) {
      const enforced = enforceLocks(baseDoc, candidate, locks, { itemKind: "app" });
      if (enforced.reverted.length > 0) {
        candidate = enforced.result;
        notes.push(describeLockedNotice(enforced.reverted, curDoc.name));
      }
    }

    if (notes.length === 0) return false;
    const finalDoc = canonicalAppDoc({ ...candidate, id: app.id, revision: curDoc.revision + 1 });
    if (!AppDocSchema.safeParse(finalDoc).success || !staticCheckApp(finalDoc).ok) return false;
    if (stripped.stripped.length > 0 && deps.purgeAppCache) {
      void Promise.resolve(deps.purgeAppCache()).catch(() => undefined);
    }
    const words = scrubPlainWords(notes.join(" "), 320);
    const at = deps.core.clock().toISOString();
    deps.core.apps.commitVersion({
      appId: app.id,
      doc: finalDoc,
      by: "company",
      words,
      conflicts,
      news: { release: releaseNum, words, at },
      at,
    });
    setup.recordCompanyNews(releaseNum, `${finalDoc.name}: ${words}`);
    return true;
  }

  /** Find an installed (non-deleted) local app matching a `hubAppId` without duplicating. */
  private findLocalAppByHubId(hubAppId: HubAppId): AppRecord | undefined {
    const { deps } = this.requireAttached();
    const all = deps.core.apps.list();
    const byOrigin = all.find((a) => a.origin?.hubAppId === hubAppId);
    if (byOrigin) return byOrigin;
    const pendingId = this.readPendingShares()[hubAppId];
    if (pendingId) {
      const pending = all.find((a) => a.id === pendingId);
      if (pending) return pending;
    }
    const detId = hubLocalAppId(hubAppId);
    return all.find((a) => a.id === detId);
  }

  /* ------------------------------ Catalogue & Install ------------------------------ */

  async catalogue(signal?: AbortSignal): Promise<{ items: HubCatalogueApp[]; role: HubUserRole | null }> {
    const { deps, hubApps } = this.requireAttached();
    const { items, role } = await hubApps.listCatalogue(signal);
    const localApps = deps.core.apps.list();
    const byHubId = new Map<string, AppRecord>();
    for (const a of localApps) {
      if (a.origin?.hubAppId) byHubId.set(a.origin.hubAppId, a);
    }
    return {
      role,
      items: items.map((item) => {
        const local = byHubId.get(item.hubAppId);
        return {
          ...item,
          ...(local ? { installedAppId: local.id, installedRelease: local.origin?.release } : {}),
        };
      }),
    };
  }

  async install(input: { hubAppId: HubAppId }, signal?: AbortSignal): Promise<{
    summary: AppSummary;
    doc: AppDoc;
    version: AppVersionSummaryDto;
  }> {
    const { deps, hubApps } = this.requireAttached();
    let detail;
    try {
      detail = await hubApps.getAppDetail(input.hubAppId, signal);
    } catch (e) {
      if (e instanceof HubAppRecalledClientError) {
        rememberWholeAppRecall(deps.core, e.recall);
        throw new HelmError("forbidden", formatAdminRecallMessage(e.recall.reason));
      }
      const localRecall = getWholeAppRecall(deps.core, input.hubAppId);
      if (localRecall) {
        throw new HelmError("forbidden", formatAdminRecallMessage(localRecall.reason));
      }
      throw e;
    }
    if (detail.recalled || detail.state === "recalled") {
      rememberWholeAppRecall(deps.core, {
        hubAppId: input.hubAppId,
        name: detail.name,
        reason: detail.stateReason,
        at: detail.updatedAt,
      });
      throw new HelmError("forbidden", formatAdminRecallMessage(detail.stateReason));
    }
    if (detail.state === "withdrawn") {
      throw new HelmError("not_found", "This app is no longer available from your company.");
    }
    // Admin explicitly brought a previously recalled app back live on Hub.
    clearWholeAppRecall(deps.core, input.hubAppId);

    const release = await hubApps.getAppRelease(input.hubAppId, detail.release, signal);
    if (release.recalled || release.state === "recalled") {
      rememberWholeAppRecall(deps.core, {
        hubAppId: input.hubAppId,
        name: release.name,
        reason: release.stateReason,
        at: release.at,
      });
      throw new HelmError("forbidden", formatAdminRecallMessage(release.stateReason));
    }

    const activeLocks = [...new Set([...detail.locks, ...release.locks])];
    rememberAppLocks(deps.core, input.hubAppId, activeLocks);
    const activeRecalls = rememberPartRecalls(deps.core, input.hubAppId, [...detail.recalls, ...release.recalls]);

    const existing = this.findLocalAppByHubId(input.hubAppId);
    if (existing) {
      // Already installed or pending share: update/merge to this release cleanly without duplicating.
      await this.applyReleaseToLocalApp(existing, { ...release, locks: activeLocks, recalls: activeRecalls }, { signal });
      const refreshed = deps.core.apps.require(existing.id);
      const loaded = refreshed.headVersionId ? deps.core.apps.getVersion(refreshed.headVersionId) : undefined;
      if (!loaded) throw new HelmError("not_found", `App ${existing.id} has no readable version.`);
      await hubApps.recordInstall(input.hubAppId, release.release, signal);
      await this.reportInstalledApps(signal);
      return {
        summary: toAppSummary(refreshed, loaded.doc),
        doc: loaded.doc,
        version: toVersionSummary(loaded.version),
      };
    }

    // Choose a deterministic local AppId unless that deterministic id was previously recalled/soft-deleted.
    const defaultId = hubLocalAppId(input.hubAppId);
    const prevDeleted = deps.core.apps.get(defaultId, { includeDeleted: true });
    const appId = prevDeleted?.deletedAt ? hubLocalAppId(input.hubAppId, release.release) : defaultId;
    const rawDoc = canonicalAppDoc(AppDocSchema.parse({ ...release.doc, id: appId, revision: 0 }));
    const baseDoc = stripRecalledPartsFromDoc(rawDoc, activeRecalls, rawDoc.homePageId).doc;
    const check = staticCheckApp(baseDoc);
    if (!check.ok) {
      throw new HelmError("bad_request", scrubPlainWords(check.oneLineIssues[0] ?? "This company app could not be opened safely."));
    }

    const origin: AppOrigin = {
      hubAppId: input.hubAppId,
      release: release.release,
      baseHash: hashAppDoc(baseDoc),
    };

    const created = deps.core.apps.create({
      doc: baseDoc,
      icon: detail.icon || baseDoc.icon,
      about: detail.about || baseDoc.description,
      by: "company",
      words: scrubPlainWords(release.words || `Installed "${baseDoc.name}" from your company`, 240),
      origin,
    });
    deps.core.apps.putBaseSnapshot(appId, origin, baseDoc, release.words);
    recordCompanyAppProvenance(deps.core, {
      hubAppId: input.hubAppId,
      appId,
      release: release.release,
      baseHash: origin.baseHash,
      doc: baseDoc,
    });
    await hubApps.recordInstall(input.hubAppId, release.release, signal);
    await this.reportInstalledApps(signal);

    return {
      summary: toAppSummary(created.app, created.doc),
      doc: created.doc,
      version: toVersionSummary(created.version),
    };
  }

  /* ------------------------------ Sharing ------------------------------ */

  async share(
    input: {
      appId: AppId;
      name?: string;
      about?: string;
      audience: "everybody" | "opt_in";
      words?: string;
      frozenParts?: "omit" | "include";
    },
    signal?: AbortSignal,
  ): Promise<{ hubAppId: HubAppId; release: number; state: "waiting" | "live"; message: string }> {
    const { deps, hubApps } = this.requireAttached();
    const app = deps.core.apps.require(input.appId);
    const currentDoc = deps.core.apps.getDoc(input.appId);
    if (!currentDoc) throw new HelmError("not_found", `App ${input.appId} has no readable version.`);

    const name = sanitizeOutboundAppText(input.name?.trim() || currentDoc.name, currentDoc);
    const rawAbout = input.about !== undefined ? input.about.trim() : (currentDoc.description ?? app.about);
    const about = sanitizeOutboundAppText(rawAbout, currentDoc);
    // THE ONE outbound sanitizer: always strips local-only `keptFrom` / `recordedAnswer`,
    // and omits frozen snapshot parts unless the person explicitly chose `frozenParts: "include"`.
    const shareDoc = prepareAppDocForSharing(
      {
        ...currentDoc,
        name,
        ...(about ? { description: about } : {}),
      },
      { frozenParts: input.frozenParts ?? "omit" },
    );

    const check = staticCheckApp(shareDoc);
    if (!check.ok) {
      throw new HelmError("bad_request", scrubPlainWords(check.oneLineIssues[0] ?? "Fix the issues on this app before sharing it."));
    }

    let releaseWords = sanitizeOutboundAppText(input.words?.trim() || "", currentDoc);
    if (!releaseWords && app.origin) {
      const prevBase = deps.core.apps.getBaseVersion(app.id, app.origin.hubAppId, app.origin.release)?.doc;
      if (prevBase) {
        releaseWords = scrubPlainWords(
          sanitizeOutboundAppText(deterministicChangeWords(changes(prevBase, shareDoc), { maxItems: 3 }), currentDoc),
          240,
        );
      }
    }
    if (!releaseWords) {
      releaseWords = app.origin ? `Updated "${name}".` : `Shared "${name}".`;
    }

    const shareFingerprint = sha256Hex(
      canonicalJson({
        hubAppId: app.origin?.hubAppId ?? null,
        name,
        about,
        audience: input.audience,
        docHash: hashAppDoc(shareDoc),
      }),
    );
    const requestId = this.getOrCreateShareRequestId(app.id, shareFingerprint);

    let screenshots: string[] | undefined;
    if (deps.captureScreenshots) {
      try {
        const captured = await deps.captureScreenshots(app.id, shareDoc);
        if (captured.length > 0) screenshots = captured;
      } catch (err) {
        deps.logger?.debug("share screenshot capture skipped", { area: "apps-sync", appId: app.id, error: errorMessage(err) });
      }
    }

    const res = await hubApps.shareApp(
      {
        ...(app.origin?.hubAppId ? { hubAppId: app.origin.hubAppId } : {}),
        requestId,
        name,
        about,
        icon: app.icon || shareDoc.icon || "",
        audience: input.audience,
        words: releaseWords,
        doc: shareDoc,
        ...(screenshots ? { screenshots } : {}),
      },
      signal,
    );

    if (res.state === "live") {
      const newOrigin: AppOrigin = {
        hubAppId: res.hubAppId,
        release: res.release,
        baseHash: hashAppDoc(shareDoc),
      };
      deps.core.apps.putBaseSnapshot(app.id, newOrigin, shareDoc, releaseWords);
      deps.core.apps.commitVersion({
        appId: app.id,
        doc: { ...shareDoc, revision: currentDoc.revision + 1 },
        by: "me",
        words: scrubPlainWords(`Shared "${name}" with your company`, 240),
        origin: newOrigin,
        conflicts: [],
      });
      this.clearPendingShare(res.hubAppId);
    } else {
      // Remember pending share so when an admin approves it, next sync adopts this app without duplicating.
      this.savePendingShare(res.hubAppId, app.id);
    }
    this.clearShareRequestId(app.id);

    return {
      hubAppId: res.hubAppId,
      release: res.release,
      state: res.state,
      message: scrubPlainWords(res.message || (res.state === "live" ? "Shared with your company." : "Sent to an admin for approval."), 240),
    };
  }

  /* ------------------------------ Update check & merge ------------------------------ */

  async updateCheck(
    input: { appId?: AppId; force?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ checked: number; updated: AppId[]; conflicts: AppId[] }> {
    const { deps, hubApps, setup } = this.requireAttached();
    if (!hubApps.active) {
      return { checked: 0, updated: [], conflicts: [] };
    }

    const allApps = input.appId
      ? [deps.core.apps.require(input.appId)]
      : deps.core.apps.list();

    // Also link any pending shares that got approved on Hub.
    const pending = this.readPendingShares();
    const pendingByAppId = new Map<AppId, HubAppId>();
    for (const [hubId, localId] of Object.entries(pending)) {
      pendingByAppId.set(localId, hubId as HubAppId);
    }

    let checked = 0;
    const updated: AppId[] = [];
    const conflicts: AppId[] = [];

    // Check catalogue-level recalls once using the shared wire schema.
    const recalledByHubId = new Map<string, HubRecalledApp>();
    let catalogueHubIds: Set<string> | null = null;
    try {
      const cat = await hubApps.listCatalogue(signal);
      catalogueHubIds = new Set<string>();
      for (const item of cat.items) catalogueHubIds.add(item.hubAppId);
      for (const r of cat.recalls) {
        rememberWholeAppRecall(deps.core, r);
        recalledByHubId.set(r.hubAppId, r);
        catalogueHubIds.add(r.hubAppId);
      }
      setup.clearErrorsFor("apps:catalogue");
    } catch (e) {
      const msg = scrubPlainWords(errorMessage(e), 180);
      deps.logger?.warn("apps catalogue check failed", { area: "apps-sync", error: msg });
      setup.recordErrorOnce("apps:catalogue", 0, msg || "Could not check your company app catalogue.");
    }

    // Reconcile any legacy local `shared/` scripted UI pages once we have the Hub's real catalogue:
    // if the company Hub has the app, ensure ONE app only; if not, adopt locally as the person's own.
    if (!input.appId && catalogueHubIds && deps.dataDir) {
      for (const a of deps.core.apps.list({ includeDeleted: true })) {
        if (a.origin?.hubAppId) catalogueHubIds.add(a.origin.hubAppId);
      }
      for (const item of deps.core.setupItems.list({ kind: "app" })) {
        catalogueHubIds.add(item.itemId);
      }
      reconcileLocalSharedScriptedPages({
        core: deps.core,
        dataDir: deps.dataDir,
        hubAppIds: catalogueHubIds,
        logger: deps.logger,
      });
    }

    for (const app of allApps) {
      const preHubAppId = app.origin?.hubAppId ?? pendingByAppId.get(app.id);
      const errKey = `app:${app.id}`;
      try {
        // 0. Apply known recalls FIRST, before any tip reconciliation or merging,
        // so a broken or multi-tip local state can never block a recall.
        if (preHubAppId) {
          const catRecall = recalledByHubId.get(preHubAppId) ?? getWholeAppRecall(deps.core, preHubAppId);
          if (catRecall) {
            checked++;
            this.stopRecalledAppLocally(app, catRecall, app.origin?.release ?? 0);
            updated.push(app.id);
            continue;
          }
        }

        // Reconcile any unmerged multi-device tips before checking upstream.
        deps.core.apps.reconcileTips(app.id, deps.core.conflictAnswers);
        const current = deps.core.apps.get(app.id);
        if (!current) continue;

        const hubAppId = current.origin?.hubAppId ?? pendingByAppId.get(current.id);
        if (!hubAppId) continue;

        checked++;
        const detail = await hubApps.getAppDetail(hubAppId, signal);

        // 1. Recalled app ("must go"): stop at once, keep user's additions readable in history.
        if (detail.recalled || detail.state === "recalled") {
          this.stopRecalledAppLocally(
            current,
            { hubAppId, name: detail.name || current.name, reason: detail.stateReason, at: detail.updatedAt },
            detail.release,
          );
          updated.push(current.id);
          continue;
        }

        // 2. Withdrawn app: gone for those who did not change it; others keep their copy detached from original.
        if (detail.state === "withdrawn") {
          const handled = this.handleWithdrawnApp(current, detail.release, detail.stateReason);
          this.clearPendingShare(hubAppId);
          if (handled) updated.push(current.id);
          continue;
        }

        // Pending share still waiting for approval -> nothing to pull yet.
        if (detail.state === "waiting") continue;

        // Pending share just became live! Adopt its origin quietly.
        if (!current.origin && pendingByAppId.has(current.id)) {
          const rel = await hubApps.getAppRelease(hubAppId, detail.release, signal);
          const baseDoc = canonicalAppDoc(AppDocSchema.parse({ ...rel.doc, id: current.id }));
          const origin: AppOrigin = { hubAppId, release: rel.release, baseHash: hashAppDoc(baseDoc) };
          rememberAppLocks(deps.core, hubAppId, [...detail.locks, ...rel.locks]);
          rememberPartRecalls(deps.core, hubAppId, [...detail.recalls, ...rel.recalls]);
          deps.core.apps.putBaseSnapshot(current.id, origin, baseDoc, rel.words);
          recordCompanyAppProvenance(deps.core, {
            hubAppId,
            appId: current.id,
            release: rel.release,
            baseHash: origin.baseHash,
            doc: baseDoc,
          });
          const curDoc = deps.core.apps.getDoc(current.id)!;
          deps.core.apps.commitVersion({
            appId: current.id,
            doc: { ...curDoc, revision: curDoc.revision + 1 },
            by: "company",
            words: scrubPlainWords(`"${current.name}" is now live for your company`, 240),
            origin,
            news: { release: rel.release, words: `"${current.name}" was approved and is now live.`, at: deps.core.clock().toISOString() },
          });
          this.clearPendingShare(hubAppId);
          updated.push(current.id);
          continue;
        }

        if (!current.origin) continue;

        const latestRelNum = detail.release;
        const latestHash = detail.latestHash;
        rememberAppLocks(deps.core, hubAppId, detail.locks);
        const allActiveRecalls = rememberPartRecalls(deps.core, hubAppId, detail.recalls);
        const activeLocks = getActiveAppLocks(deps.core, hubAppId);

        // If the person went back from release R, never silently re-apply R or newer releases;
        // still enforce recalls and locks against the company's NEWEST release immediately,
        // and offer R+1 (and higher) until they click Update.
        const heldBackR = current.origin.heldBackFromRelease;
        if (heldBackR !== undefined && !input.force) {
          let effectiveLocks = activeLocks;
          let effectiveRecalls = allActiveRecalls;
          if (effectiveLocks.length > 0 && !deps.core.apps.getBaseVersion(current.id, hubAppId, latestRelNum)) {
            const latestRel = await hubApps.getAppRelease(hubAppId, latestRelNum, signal);
            if (latestRel.recalled || latestRel.state === "recalled") {
              this.stopRecalledAppLocally(
                current,
                { hubAppId, name: latestRel.name || current.name, reason: latestRel.stateReason, at: latestRel.at },
                latestRel.release,
              );
              updated.push(current.id);
              continue;
            }
            effectiveLocks = [...new Set([...effectiveLocks, ...latestRel.locks])];
            rememberAppLocks(deps.core, hubAppId, effectiveLocks);
            effectiveRecalls = rememberPartRecalls(deps.core, hubAppId, [...effectiveRecalls, ...latestRel.recalls]);
            const latestBaseDoc = canonicalAppDoc(AppDocSchema.parse({ ...latestRel.doc, id: current.id }));
            if (staticCheckApp(latestBaseDoc).ok) {
              const latestBaseOrigin: AppOrigin = {
                hubAppId,
                release: latestRel.release,
                baseHash: hashAppDoc(latestBaseDoc),
              };
              deps.core.apps.putBaseSnapshot(current.id, latestBaseOrigin, latestBaseDoc, latestRel.words);
              recordCompanyAppProvenance(deps.core, {
                hubAppId,
                appId: current.id,
                release: latestRel.release,
                baseHash: latestBaseOrigin.baseHash,
                doc: latestBaseDoc,
              });
            }
          }
          if (this.enforceActiveRecallsAndLocksOnApp(current, hubAppId, effectiveRecalls, effectiveLocks, latestRelNum)) {
            updated.push(current.id);
          }
          const latestApp = deps.core.apps.get(current.id);
          if (latestApp && latestApp.origin && latestRelNum > heldBackR && latestApp.origin.offeredRelease !== latestRelNum) {
            deps.core.apps.setOrigin(latestApp.id, { ...latestApp.origin, offeredRelease: latestRelNum });
          }
          continue;
        }

        const alreadyCurrent =
          latestRelNum === current.origin.release &&
          (!latestHash || latestHash === current.origin.baseHash);
        if (alreadyCurrent) {
          if (this.enforceActiveRecallsAndLocksOnApp(current, hubAppId, allActiveRecalls, activeLocks, latestRelNum)) {
            updated.push(current.id);
          }
          setup.clearErrorsFor(errKey);
          continue;
        }

        const release = await hubApps.getAppRelease(hubAppId, latestRelNum, signal);
        const mergedLocks = [...new Set([...activeLocks, ...release.locks])];
        rememberAppLocks(deps.core, hubAppId, mergedLocks);
        const mergedRecalls = rememberPartRecalls(deps.core, hubAppId, [...allActiveRecalls, ...release.recalls]);

        const res = await this.applyReleaseToLocalApp(current, {
          ...release,
          locks: mergedLocks,
          recalls: mergedRecalls,
        }, { signal });
        setup.clearErrorsFor(errKey);
        if (res.updated) updated.push(current.id);
        if (res.hasConflicts) conflicts.push(current.id);
      } catch (e) {
        if (e instanceof HubAppRecalledClientError) {
          this.stopRecalledAppLocally(app, e.recall, app.origin?.release ?? 0);
          updated.push(app.id);
          continue;
        }
        const msg = scrubPlainWords(errorMessage(e), 180).replace(/[.!]+$/, "");
        const isPendingShare = !app.origin && pendingByAppId.has(app.id);
        const isUnavailable = /\b(not available|not found|declined|removed|turned off|403|404)\b/i.test(msg);
        if (isPendingShare && isUnavailable) {
          if (/\b(not found|declined|404)\b/i.test(msg)) {
            if (preHubAppId) this.clearPendingShare(preHubAppId);
            setup.recordErrorOnce(
              errKey,
              0,
              `"${app.name}" was declined before going live. Your copy is still working.`,
            );
          }
          // Pending approval ("waiting" / 403): not an update failure.
          continue;
        }
        if (app.origin && isUnavailable) {
          deps.logger?.info("shared app no longer available on Hub; keeping local copy", {
            area: "apps-sync",
            appId: app.id,
            hubAppId: preHubAppId,
            reason: msg,
          });
          setup.recordErrorOnce(
            errKey,
            app.origin.release,
            `"${app.name}" is no longer shared by your company. Your copy is still working.`,
          );
          continue;
        }
        deps.logger?.warn("app update failed; keeping previous version working", {
          area: "apps-sync",
          appId: app.id,
          hubAppId: preHubAppId,
          error: msg,
        });
        setup.recordErrorOnce(
          errKey,
          app.origin?.release ?? 0,
          `Could not update "${app.name}": ${msg || "could not reach the company server"}. Your current version is still working.`,
        );
      }
    }

    await this.reportInstalledApps(signal);
    return { checked, updated, conflicts };
  }

  private handleWithdrawnApp(app: AppRecord, release: number, reason?: string): boolean {
    const { deps, setup } = this.requireAttached();
    const mineDoc = deps.core.apps.getDoc(app.id);
    if (!mineDoc) return false;
    const baseDoc = app.origin
      ? deps.core.apps.getBaseVersion(app.id, app.origin.hubAppId, app.origin.release)?.doc
      : undefined;

    const cleanReason = reason ? scrubPlainWords(reason, 160) : "It is no longer maintained by your company.";
    const localDiff = baseDoc ? changes(baseDoc, mineDoc).filter((c) => !c.path.startsWith("revision")) : [{ kind: "set" as const, path: "name" }];

    if (localDiff.length === 0) {
      // Unchanged locally: remove from active apps, keeping history in app_versions, and tell them why.
      deps.core.apps.delete(app.id);
      setup.recordCompanyNews(release, `Removed "${app.name}": ${cleanReason}`);
      if (app.origin?.hubAppId) {
        this.recordRemovedNotice({
          hubAppId: app.origin.hubAppId,
          appName: app.name,
          kind: "withdrawn",
          reason: cleanReason,
        });
      }
      return true;
    }

    // Locally customized: keep their copy intact, detach origin so it becomes their own personal app!
    const newsWords = scrubPlainWords(
      `Your company withdrew "${app.name}" (${cleanReason}). Your own copy stayed.`,
      280,
    );
    deps.core.apps.commitVersion({
      appId: app.id,
      doc: { ...mineDoc, revision: mineDoc.revision + 1 },
      by: "company",
      words: newsWords,
      origin: null,
      conflicts: [],
      news: {
        release,
        words: newsWords,
        at: deps.core.clock().toISOString(),
      },
    });
    setup.recordCompanyNews(release, newsWords);
    return true;
  }

  /**
   * Merge one company release into an existing local app atomically.
   * Validates the merged AppDoc before writing; on any failure throws without modifying the working app.
   */
  private async applyReleaseToLocalApp(
    app: AppRecord,
    release: HubAppReleasePayload,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ updated: boolean; hasConflicts: boolean; news?: string }> {
    const { deps, hubApps, setup } = this.requireAttached();

    // Whole-app recall in release payload.
    if (release.recalled || release.state === "recalled" || release.recalls.some((r) => r.kind === "app")) {
      const recallNote = release.stateReason || release.recalls.find((r) => r.kind === "app")?.reason || "Removed by your company.";
      this.stopRecalledAppLocally(
        app,
        { hubAppId: release.hubAppId, name: app.name, reason: recallNote, at: release.at || deps.core.clock().toISOString() },
        release.release,
      );
      const news = scrubPlainWords(`Removed "${app.name}". ${formatAdminRecallMessage(recallNote)} Your own additions stay readable in history.`, 280);
      return { updated: true, hasConflicts: false, news };
    }

    if (release.state === "withdrawn") {
      const changed = this.handleWithdrawnApp(app, release.release, release.stateReason);
      return { updated: changed, hasConflicts: false };
    }

    const theirsDoc = canonicalAppDoc(AppDocSchema.parse({ ...release.doc, id: app.id }));
    const theirsCheck = staticCheckApp(theirsDoc);
    if (!theirsCheck.ok) {
      throw new HelmError("bad_request", scrubPlainWords(theirsCheck.oneLineIssues[0] ?? "The new release is invalid."));
    }

    const mineDoc = deps.core.apps.getDoc(app.id);
    if (!mineDoc) {
      throw new HelmError("not_found", `App ${app.id} has no readable local version.`);
    }

    // Load exact base snapshot for `app.origin.release`; fetch from Hub if missing locally (e.g. synced across devices).
    let baseDoc: AppDoc | undefined;
    if (app.origin) {
      baseDoc = deps.core.apps.getBaseVersion(app.id, app.origin.hubAppId, app.origin.release)?.doc;
      if (!baseDoc) {
        try {
          const oldRel = await hubApps.getAppRelease(app.origin.hubAppId, app.origin.release, opts.signal);
          baseDoc = canonicalAppDoc(AppDocSchema.parse({ ...oldRel.doc, id: app.id }));
          deps.core.apps.putBaseSnapshot(app.id, app.origin, baseDoc, oldRel.words);
        } catch {
          // Fall back below if the ancient release is unavailable.
        }
      }
    }
    const effectiveBase = baseDoc ?? theirsDoc;

    rememberAppLocks(deps.core, release.hubAppId, release.locks);
    const activeLocks = getActiveAppLocks(deps.core, release.hubAppId);
    const remembered = deps.core.conflictAnswers.list({ itemKind: "app", itemId: app.id });
    const merged = merge(effectiveBase, mineDoc, theirsDoc, {
      itemKind: "app",
      itemId: app.id,
      locks: activeLocks,
      remembered,
    });

    const effectiveRecalls = rememberPartRecalls(deps.core, release.hubAppId, release.recalls);
    const stripped = stripRecalledPartsFromDoc(merged.result, effectiveRecalls, theirsDoc.homePageId);
    const candidateDoc = stripped.doc;
    let candidateConflicts = carryForwardOpenConflicts(app.conflicts, merged.conflicts, theirsDoc, remembered);
    const recallNotes = [...stripped.notes];
    for (const recall of stripped.stripped) {
      candidateConflicts = candidateConflicts.filter((c) => !conflictTargetsRecalled(c, recall));
    }

    const finalDoc = canonicalAppDoc({
      ...candidateDoc,
      id: app.id,
      revision: mineDoc.revision + 1,
    });

    // Validate BEFORE touching SQLite so a broken merge NEVER overwrites the working app!
    const parsedFinal = AppDocSchema.safeParse(finalDoc);
    if (!parsedFinal.success) {
      throw new HelmError("bad_request", "The combined update could not be verified safely.");
    }
    const checkFinal = staticCheckApp(parsedFinal.data);
    if (!checkFinal.ok) {
      throw new HelmError("bad_request", scrubPlainWords(checkFinal.oneLineIssues[0] ?? "The combined update did not pass safety checks."));
    }

    const newOrigin: AppOrigin = {
      hubAppId: release.hubAppId,
      release: release.release,
      baseHash: hashAppDoc(theirsDoc),
    };

    const docChanged = semanticHashAppDoc(mineDoc) !== semanticHashAppDoc(parsedFinal.data);
    const conflictsChanged = canonicalJson(app.conflicts) !== canonicalJson(candidateConflicts);
    const originChanged = !app.origin || app.origin.release !== newOrigin.release || app.origin.baseHash !== newOrigin.baseHash;
    if (!docChanged && !conflictsChanged && recallNotes.length === 0) {
      if (originChanged) {
        deps.core.apps.putBaseSnapshot(app.id, newOrigin, theirsDoc, release.words);
        deps.core.apps.setOrigin(app.id, newOrigin);
      }
      return { updated: false, hasConflicts: candidateConflicts.length > 0 };
    }

    let committedVersionId: string | undefined;
    const at = deps.core.clock().toISOString();
    const narrated = await narrateUpdate({
      itemName: parsedFinal.data.name,
      releaseWords: release.words,
      news: merged.news,
      kept: merged.kept,
      conflicts: candidateConflicts,
      recallNotes,
      runtime: deps.runtime?.(),
      signal: opts.signal,
      onRefined: (refined) => {
        if (!committedVersionId) return;
        try {
          const latest = deps.core.apps.get(app.id);
          if (!latest || latest.headVersionId !== committedVersionId) return;
          if (latest.news && latest.news.release === release.release && !latest.news.dismissedAt) {
            deps.core.apps.setNews(app.id, { ...latest.news, words: refined.words });
          }
          if (latest.conflicts.length > 0 && refined.conflicts.length > 0) {
            const byId = new Map(refined.conflicts.map((c) => [c.id, c]));
            const nextConflicts = latest.conflicts.map((c) => {
              const updated = byId.get(c.id);
              return updated ? { ...c, question: updated.question, options: updated.options } : c;
            });
            deps.core.apps.setConflicts(app.id, nextConflicts);
          }
        } catch {
          // Best-effort background wording update; ignore if app moved on or daemon stopped.
        }
      },
    });

    // Atomic commit: store base snapshot first (idempotent, never changes head), then commit new head version.
    deps.core.apps.putBaseSnapshot(app.id, newOrigin, theirsDoc, release.words);
    recordCompanyAppProvenance(deps.core, {
      hubAppId: release.hubAppId,
      appId: app.id,
      release: release.release,
      baseHash: newOrigin.baseHash,
      doc: theirsDoc,
    });
    const committed = deps.core.apps.commitVersion({
      appId: app.id,
      doc: parsedFinal.data,
      by: "company",
      words: narrated.words,
      origin: newOrigin,
      conflicts: narrated.conflicts,
      news: {
        release: release.release,
        words: narrated.words,
        at,
      },
      at,
    });
    committedVersionId = committed.version.id;

    if (stripped.stripped.length > 0 && deps.purgeAppCache) {
      void Promise.resolve(deps.purgeAppCache()).catch(() => undefined);
    }

    setup.recordCompanyNews(release.release, `${parsedFinal.data.name}: ${narrated.words}`);
    return {
      updated: true,
      hasConflicts: narrated.conflicts.length > 0,
      news: narrated.words,
    };
  }

  /* ------------------------------ Company Setup App bridge ------------------------------ */

  private async syncCompanySetupAppItem(
    spec: HubSetupItemSpec,
    setupRelease: number,
    opts: { signal?: AbortSignal },
  ): Promise<{ updated: boolean; conflict: boolean; news?: string }> {
    const { deps, hubApps } = this.requireAttached();
    const obj = isObj(spec.data) ? spec.data : {};
    const hubAppId = (typeof obj.hubAppId === "string" ? obj.hubAppId : spec.itemId) as HubAppId;
    const appReleaseNumber = typeof obj.release === "number" ? obj.release : undefined;
    const existingSetupRec = deps.core.setupItems.get("app", spec.itemId);
    const localApp = this.findLocalAppByHubId(hubAppId);

    // Fetch release from Hub (or use embedded release doc when provided directly in setup item).
    const loadRelease = async (): Promise<HubAppReleasePayload> => {
      if (obj.doc) {
        const parsedDoc = AppDocSchema.parse(obj.doc);
        const isRecalled = obj.recalled === true || obj.state === "recalled";
        return {
          hubAppId,
          name: parsedDoc.name,
          about: parsedDoc.description ?? "",
          icon: parsedDoc.icon ?? "",
          audience: "everybody",
          state: isRecalled ? "recalled" : obj.state === "withdrawn" ? "withdrawn" : "live",
          recalled: isRecalled,
          stateReason: typeof obj.stateReason === "string"
            ? obj.stateReason
            : typeof obj.recallReason === "string"
              ? obj.recallReason
              : typeof obj.withdrawnReason === "string"
                ? obj.withdrawnReason
                : "",
          release: appReleaseNumber ?? setupRelease,
          commit: "",
          hash: typeof obj.hash === "string" ? obj.hash : hashAppDoc(parsedDoc),
          words: typeof obj.words === "string" ? obj.words : "",
          authorId: null,
          authorName: "",
          approvedBy: null,
          at: deps.core.clock().toISOString(),
          doc: parsedDoc,
          locks: [...spec.locked, ...(Array.isArray(obj.locks) ? obj.locks.filter((x): x is string => typeof x === "string") : [])],
          recalls: Array.isArray(obj.recalls) ? (obj.recalls as HubAppPartRecall[]) : [],
        };
      }
      const detail = await hubApps.getAppDetail(hubAppId, opts.signal);
      if (detail.recalled || detail.state === "recalled") {
        throw new HubAppRecalledClientError({
          hubAppId,
          name: detail.name,
          reason: detail.stateReason,
          at: detail.updatedAt,
        });
      }
      const targetNum = appReleaseNumber ?? detail.release;
      const rel = await hubApps.getAppRelease(hubAppId, targetNum, opts.signal);
      return {
        ...rel,
        locks: [...new Set([...detail.locks, ...rel.locks, ...spec.locked])],
        recalls: [...detail.recalls, ...rel.recalls],
      };
    };

    // Local app was deleted by user?
    if (!localApp) {
      if (existingSetupRec && existingSetupRec.state === "removed_here" && !spec.must) {
        return { updated: false, conflict: false };
      }
      if (existingSetupRec && existingSetupRec.state === "on" && !spec.must) {
        deps.core.setupItems.setState("app", spec.itemId, "removed_here", []);
        return { updated: false, conflict: false };
      }

      let rel: HubAppReleasePayload;
      try {
        rel = await loadRelease();
      } catch (e) {
        if (e instanceof HubAppRecalledClientError) {
          rememberWholeAppRecall(deps.core, e.recall);
          deps.core.setupItems.upsert({ kind: "app", itemId: spec.itemId, base: { hubAppId, release: 0 }, release: setupRelease, state: "removed_upstream" });
          return { updated: false, conflict: false };
        }
        throw e;
      }
      if (rel.recalled || rel.state === "recalled" || rel.state === "withdrawn") {
        if (rel.recalled || rel.state === "recalled") {
          rememberWholeAppRecall(deps.core, { hubAppId, name: rel.name, reason: rel.stateReason, at: rel.at });
        }
        deps.core.setupItems.upsert({ kind: "app", itemId: spec.itemId, base: { hubAppId, release: rel.release }, release: setupRelease, state: "removed_upstream" });
        return { updated: false, conflict: false };
      }

      rememberAppLocks(deps.core, hubAppId, rel.locks);
      const activeRecalls = rememberPartRecalls(deps.core, hubAppId, rel.recalls);
      const defaultId = hubLocalAppId(hubAppId);
      const prevDeleted = deps.core.apps.get(defaultId, { includeDeleted: true });
      const appId = prevDeleted?.deletedAt && existingSetupRec?.state !== "removed_upstream"
        ? hubLocalAppId(hubAppId, rel.release)
        : defaultId;
      const rawDoc = canonicalAppDoc(AppDocSchema.parse({ ...rel.doc, id: appId, revision: 0 }));
      const baseDoc = stripRecalledPartsFromDoc(rawDoc, activeRecalls, rawDoc.homePageId).doc;
      const check = staticCheckApp(baseDoc);
      if (!check.ok) throw new HelmError("bad_request", scrubPlainWords(check.oneLineIssues[0] ?? "Company app could not be verified."));

      const origin: AppOrigin = { hubAppId, release: rel.release, baseHash: hashAppDoc(baseDoc) };
      deps.core.apps.create({
        doc: baseDoc,
        icon: typeof obj.icon === "string" ? obj.icon : baseDoc.icon,
        about: typeof obj.about === "string" ? obj.about : baseDoc.description,
        by: "company",
        words: scrubPlainWords(rel.words || (spec.must ? `Added required app "${baseDoc.name}"` : `Added "${baseDoc.name}" from your company`), 240),
        origin,
      });
      deps.core.apps.putBaseSnapshot(appId, origin, baseDoc, rel.words);
      recordCompanyAppProvenance(deps.core, {
        hubAppId,
        appId,
        release: rel.release,
        baseHash: origin.baseHash,
        doc: baseDoc,
      });
      deps.core.setupItems.upsert({ kind: "app", itemId: spec.itemId, base: { hubAppId, release: rel.release, appId }, release: setupRelease, state: "on", conflicts: [] });
      await hubApps.recordInstall(hubAppId, rel.release, opts.signal);
      return {
        updated: true,
        conflict: false,
        news: existingSetupRec?.state === "removed_upstream"
          ? `Brought back "${baseDoc.name}".`
          : spec.must
            ? `Added required app "${baseDoc.name}".`
            : `Added "${baseDoc.name}".`,
      };
    }

    // Local app exists -> apply known recalls FIRST before any tip reconciliation or merging.
    const knownRecall = getWholeAppRecall(deps.core, hubAppId);
    if (knownRecall) {
      this.stopRecalledAppLocally(localApp, knownRecall, localApp.origin?.release ?? 0);
      deps.core.setupItems.upsert({ kind: "app", itemId: spec.itemId, base: { hubAppId, release: 0, appId: localApp.id }, release: setupRelease, state: "removed_upstream", conflicts: [] });
      return { updated: true, conflict: false, news: formatAdminRecallMessage(knownRecall.reason) };
    }

    let rel: HubAppReleasePayload;
    try {
      rel = await loadRelease();
    } catch (e) {
      if (e instanceof HubAppRecalledClientError) {
        this.stopRecalledAppLocally(localApp, e.recall, localApp.origin?.release ?? 0);
        deps.core.setupItems.upsert({ kind: "app", itemId: spec.itemId, base: { hubAppId, release: 0, appId: localApp.id }, release: setupRelease, state: "removed_upstream", conflicts: [] });
        return { updated: true, conflict: false, news: formatAdminRecallMessage(e.recall.reason) };
      }
      throw e;
    }

    rememberAppLocks(deps.core, hubAppId, rel.locks);
    const activeLocks = getActiveAppLocks(deps.core, hubAppId);
    const allRecalls = rememberPartRecalls(deps.core, hubAppId, rel.recalls);

    // Whole-app recall ALWAYS wins BEFORE tip reconciliation.
    if (rel.recalled || rel.state === "recalled" || allRecalls.some((r) => r.kind === "app")) {
      const reason = rel.stateReason || allRecalls.find((r) => r.kind === "app")?.reason || "Removed by your company.";
      this.stopRecalledAppLocally(
        localApp,
        { hubAppId, name: rel.name || localApp.name, reason, at: rel.at },
        rel.release,
      );
      deps.core.setupItems.upsert({
        kind: "app",
        itemId: spec.itemId,
        base: { hubAppId, release: 0, appId: localApp.id },
        release: setupRelease,
        state: "removed_upstream",
        conflicts: [],
      });
      return { updated: true, conflict: false, news: formatAdminRecallMessage(reason) };
    }

    // Reconcile unmerged multi-device tips only after recalls have been checked.
    deps.core.apps.reconcileTips(localApp.id, deps.core.conflictAnswers);
    const current = deps.core.apps.require(localApp.id);

    const heldBackR = current.origin?.heldBackFromRelease;
    if (heldBackR !== undefined && current.origin) {
      if (rel.state === "live" && !deps.core.apps.getBaseVersion(current.id, hubAppId, rel.release)) {
        const latestBaseDoc = canonicalAppDoc(AppDocSchema.parse({ ...rel.doc, id: current.id }));
        if (staticCheckApp(latestBaseDoc).ok) {
          const latestBaseOrigin: AppOrigin = { hubAppId, release: rel.release, baseHash: hashAppDoc(latestBaseDoc) };
          deps.core.apps.putBaseSnapshot(current.id, latestBaseOrigin, latestBaseDoc, rel.words);
          recordCompanyAppProvenance(deps.core, {
            hubAppId,
            appId: current.id,
            release: rel.release,
            baseHash: latestBaseOrigin.baseHash,
            doc: latestBaseDoc,
          });
        }
      }
      const enforced = this.enforceActiveRecallsAndLocksOnApp(current, hubAppId, allRecalls, activeLocks, rel.release);
      const after = deps.core.apps.get(current.id);
      if (after && after.origin && rel.release > heldBackR && after.origin.offeredRelease !== rel.release) {
        deps.core.apps.setOrigin(current.id, { ...after.origin, offeredRelease: rel.release });
      }
      deps.core.setupItems.upsert({
        kind: "app",
        itemId: spec.itemId,
        base: { hubAppId, release: current.origin.release, appId: current.id },
        release: setupRelease,
        state: !after ? "removed_upstream" : after.conflicts.length > 0 ? "conflict" : "on",
        conflicts: after?.conflicts ?? [],
      });
      return { updated: enforced, conflict: (after?.conflicts.length ?? 0) > 0 };
    }
    const alreadyAtRelease =
      current.origin?.hubAppId === hubAppId &&
      current.origin.release === rel.release &&
      current.origin.baseHash === rel.hash &&
      activeLocks.length === 0 &&
      allRecalls.length === 0 &&
      !rel.recalled &&
      rel.state === "live";

    if (alreadyAtRelease) {
      deps.core.setupItems.upsert({
        kind: "app",
        itemId: spec.itemId,
        base: { hubAppId, release: rel.release, appId: current.id },
        release: setupRelease,
        state: current.conflicts.length > 0 ? "conflict" : "on",
        conflicts: current.conflicts,
      });
      return { updated: false, conflict: current.conflicts.length > 0 };
    }

    if (
      current.origin?.hubAppId === hubAppId &&
      current.origin.release === rel.release &&
      current.origin.baseHash === rel.hash &&
      !rel.recalled &&
      rel.state === "live"
    ) {
      const enforced = this.enforceActiveRecallsAndLocksOnApp(current, hubAppId, allRecalls, activeLocks, rel.release);
      const after = deps.core.apps.get(current.id);
      deps.core.setupItems.upsert({
        kind: "app",
        itemId: spec.itemId,
        base: { hubAppId, release: rel.release, appId: current.id },
        release: setupRelease,
        state: !after ? "removed_upstream" : after.conflicts.length > 0 ? "conflict" : "on",
        conflicts: after?.conflicts ?? [],
      });
      return { updated: enforced, conflict: (after?.conflicts.length ?? 0) > 0 };
    }

    const applied = await this.applyReleaseToLocalApp(current, { ...rel, locks: activeLocks, recalls: allRecalls }, opts);
    const after = deps.core.apps.get(current.id);
    deps.core.setupItems.upsert({
      kind: "app",
      itemId: spec.itemId,
      base: { hubAppId, release: rel.release, appId: current.id },
      release: setupRelease,
      state: !after ? "removed_upstream" : after.conflicts.length > 0 ? "conflict" : "on",
      conflicts: after?.conflicts ?? [],
    });
    return {
      updated: applied.updated,
      conflict: applied.hasConflicts,
      news: applied.news,
    };
  }

  private async removeCompanySetupAppItem(
    itemId: string,
    release: number,
    opts: { recalled: boolean; reason?: string },
  ): Promise<{ changed: boolean; news?: string }> {
    const { deps } = this.requireAttached();
    const rec = deps.core.setupItems.get("app", itemId);
    const hubAppId = (isObj(rec?.base) && typeof rec.base.hubAppId === "string" ? rec.base.hubAppId : itemId) as HubAppId;
    const localApp = this.findLocalAppByHubId(hubAppId);
    if (!localApp) return { changed: false };

    if (opts.recalled) {
      const reason = opts.reason || "Removed by your company.";
      this.stopRecalledAppLocally(
        localApp,
        { hubAppId, name: localApp.name, reason, at: deps.core.clock().toISOString() },
        release,
      );
      return {
        changed: true,
        news: `Removed "${localApp.name}". ${formatAdminRecallMessage(reason)} Your own additions stay readable in history.`,
      };
    }

    const changed = this.handleWithdrawnApp(localApp, release, opts.reason);
    return { changed };
  }

  /* ------------------------------ Conflict Resolution ------------------------------ */

  async resolveConflict(input: { appId: AppId; answers: ConflictResolutionAnswer[] }): Promise<{
    summary: AppSummary;
    doc: AppDoc;
    version: AppVersionSummaryDto;
    remainingConflicts: Conflict[];
  }> {
    const { deps } = this.requireAttached();
    const app = deps.core.apps.require(input.appId);
    const currentDoc = deps.core.apps.getDoc(input.appId);
    if (!currentDoc) throw new HelmError("not_found", `App ${input.appId} has no readable version.`);

    const byId = new Map(app.conflicts.map((c) => [c.id, c]));
    const protocolAnswers: ConflictAnswer[] = [];

    for (const ans of input.answers) {
      const c = byId.get(ans.conflictId);
      if (!c) continue;
      let resolved: ConflictAnswer["answer"];
      if (ans.choice === "mine") {
        resolved = "mine";
      } else if (ans.choice === "theirs") {
        resolved = "theirs";
      } else if (ans.choice === "custom") {
        resolved = { custom: ans.customValue };
      } else {
        // `"both"` (maps to `"combine"` on `code_both` or explicit `customValue`).
        if (ans.customValue !== undefined) {
          resolved = { custom: ans.customValue };
        } else if (c.kind === "code_both") {
          const combined = await combineCodeConflict({
            base: c.base,
            mine: c.mine,
            theirs: c.theirs,
            runtime: deps.runtime?.(),
          });
          if (!combined) {
            throw new HelmError("unavailable", "Helm could not combine both code views automatically. Choose mine or the company's version instead.");
          }
          resolved = { custom: combined };
        } else {
          resolved = "theirs";
        }
      }
      protocolAnswers.push({
        itemKind: c.itemKind,
        itemId: c.itemId,
        field: c.field,
        theirsHash: c.theirsHash,
        answer: resolved,
      });
    }

    const applied = apply(currentDoc, protocolAnswers, app.conflicts);
    for (const a of applied.applied) {
      deps.core.conflictAnswers.put(a);
    }

    const nextDoc = canonicalAppDoc({ ...applied.result, revision: currentDoc.revision + 1 });
    const summaryWords = applied.applied.length === 1
      ? "Saved your choice on an update question"
      : `Saved your choices on ${applied.applied.length} update questions`;

    const committed = deps.core.apps.commitVersion({
      appId: app.id,
      doc: nextDoc,
      by: "me",
      words: summaryWords,
      conflicts: applied.remaining,
    });

    // Mirror remaining conflict count into setup_items if this app is tracked there.
    if (app.origin?.hubAppId) {
      const setupRec = deps.core.setupItems.get("app", app.origin.hubAppId);
      if (setupRec) {
        deps.core.setupItems.setState(
          "app",
          app.origin.hubAppId,
          applied.remaining.length > 0 ? "conflict" : "on",
          applied.remaining,
        );
      }
    }

    return {
      summary: toAppSummary(committed.app, committed.doc),
      doc: committed.doc,
      version: toVersionSummary(committed.version),
      remainingConflicts: applied.remaining,
    };
  }

  /* ------------------------------ Company Setup RPCs ------------------------------ */

  async setupStatus(signal?: AbortSignal): Promise<CompanySetupStatus> {
    const { setup } = this.requireAttached();
    return setup.getStatus(signal);
  }

  async setupSync(input: { agreed?: string[] } = {}, signal?: AbortSignal): Promise<{
    status: CompanySetupStatus;
    updatedCount: number;
    conflictCount: number;
    needsAgreement?: string[];
  }> {
    const { setup } = this.requireAttached();
    const res = await setup.sync({ agreed: input.agreed ?? [], signal });
    await this.reportInstalledApps(signal);
    return res;
  }

  async setupGoBack(
    input: { kind: SetupItemKind; itemId: string; release?: number; agreed?: readonly string[] },
    signal?: AbortSignal,
  ): Promise<{ ok: true; status: CompanySetupStatus }> {
    const { setup } = this.requireAttached();
    return setup.goBack(input, signal);
  }

  async setupResolveConflict(input: {
    kind: SetupItemKind;
    itemId: string;
    answers: ConflictResolutionAnswer[];
    agreed?: readonly string[];
  }): Promise<{ ok: true; remainingConflicts: Conflict[]; status: CompanySetupStatus }> {
    const { setup } = this.requireAttached();
    return setup.resolveConflict(input);
  }

  async setupGive(
    input: {
      kind: SetupItemKind;
      itemId: string;
      who?: "everybody" | "role";
      role?: string;
      must?: boolean;
      locked?: string[];
      words?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ ok: true; release: number; words: string }> {
    const { setup } = this.requireAttached();
    return setup.give(
      {
        kind: input.kind,
        itemId: input.itemId,
        who: input.who ?? "everybody",
        role: input.role,
        must: input.must ?? false,
        locked: input.locked ?? [],
        words: input.words,
      },
      signal,
    );
  }

  async setupReleases(input: { limit?: number } = {}, signal?: AbortSignal): Promise<{
    releases: { number: number; at: string; author: string; words: string; itemCount: number }[];
  }> {
    const { hubApps } = this.requireAttached();
    const releases = await hubApps.listSetupReleases(input.limit ?? 25, signal);
    return { releases };
  }

  /* ------------------------------ Approvals RPCs ------------------------------ */

  async approvalsList(signal?: AbortSignal): Promise<{ items: HubApprovalItem[] }> {
    const { hubApps } = this.requireAttached();
    const items = await hubApps.listApprovals(signal);
    return { items };
  }

  async approvalsDecide(
    input: { id: string; approve: boolean; word?: string; trustAuthor?: boolean },
    signal?: AbortSignal,
  ): Promise<{ ok: true; state: "live" | "rejected" }> {
    const { hubApps } = this.requireAttached();
    const requestId = `dec_${sha256Hex(`${input.id}|${input.approve}|${input.word ?? ""}|${Boolean(input.trustAuthor)}`).slice(0, 20)}`;
    return hubApps.decideApproval({ ...input, requestId }, signal);
  }

  /* ------------------------------ Lifecycle: Periodic sync & Leave ------------------------------ */

  /**
   * Called on normal Hub sync polling (with short random jitter to avoid thundering herds).
   * Quietly merges company setup and installed company apps; never throws.
   */
  async periodicSync(opts: { jitter?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    if (!this.deps || !this.hubApps || !this.setup || !this.hubApps.active) return;
    if (this.syncing) return this.syncing;

    this.syncing = (async () => {
      const maxJitter = opts.jitter === false ? 0 : (this.deps!.pollJitterMs ?? 3_000);
      if (maxJitter > 0) {
        const delay = Math.floor(Math.random() * maxJitter);
        if (delay > 0) await Bun.sleep(delay);
        if (opts.signal?.aborted || !this.hubApps?.active) return;
      }
      try {
        await this.setup!.sync({ signal: opts.signal });
      } catch (e) {
        this.deps?.logger?.debug("periodic company setup sync skipped", { area: "company-setup", error: errorMessage(e) });
      }
      try {
        await this.updateCheck({}, opts.signal);
      } catch (e) {
        this.deps?.logger?.debug("periodic app update check skipped", { area: "apps-sync", error: errorMessage(e) });
      }
    })().finally(() => {
      this.syncing = undefined;
    });

    return this.syncing;
  }

  /** Called when the person is signed out, disabled, or disconnects from their company Hub. */
  async onLeaveCompany(reason?: string): Promise<{
    purgedCache: boolean;
    disconnectedOAuth: string[];
    stoppedSchedules: string[];
  }> {
    if (!this.setup) return { purgedCache: false, disconnectedOAuth: [], stoppedSchedules: [] };
    return this.setup.purgeCompanyData(reason);
  }
}

function conflictTargetsRecalled(c: Conflict, recall: HubAppRecallSpec): boolean {
  if (recall.kind === "component") {
    return c.field === `components.${recall.targetId}`
      || c.field.startsWith(`components.${recall.targetId}.`)
      || c.field === `placement.${recall.targetId}`;
  }
  if (recall.kind === "page") {
    return c.field === `pages.${recall.targetId}` || c.field.startsWith(`pages.${recall.targetId}.`);
  }
  if (recall.kind === "action") {
    return c.field === `actions.${recall.targetId}` || c.field.startsWith(`actions.${recall.targetId}.`);
  }
  return false;
}

/**
 * Keep previously unanswered conflicts open across unrelated subsequent releases,
 * while automatically clearing them if answered or if a newer release changed/reverted that field.
 */
function carryForwardOpenConflicts(
  previous: readonly Conflict[],
  fresh: readonly Conflict[],
  theirsDoc: AppDoc,
  remembered: readonly ConflictAnswer[],
): Conflict[] {
  const out = [...fresh];
  const seenFields = new Set(out.map((c) => c.field));
  const answeredKeys = new Set(remembered.map((a) => `${a.field}|${a.theirsHash}`));

  for (const prev of previous) {
    if (seenFields.has(prev.field)) continue;
    if (answeredKeys.has(`${prev.field}|${prev.theirsHash}`)) continue;
    if (prev.kind === "locked") continue;
    // Check if the newer release still proposes the exact same upstream value at `prev.field`.
    const currentTheirsVal = readAppFieldForConflict(theirsDoc, prev.field);
    const currentHash = sha256Hex(canonicalJson(currentTheirsVal === undefined ? null : currentTheirsVal));
    if (currentHash === prev.theirsHash) {
      out.push(prev);
      seenFields.add(prev.field);
    }
  }
  return out;
}

function readAppFieldForConflict(doc: AppDoc, field: string): unknown {
  const segs = field.split(".");
  let cur: unknown = doc;
  for (const seg of segs) {
    if (Array.isArray(cur)) {
      cur = cur.find((item) => isObj(item) && (item.id === seg || item.key === seg));
    } else if (isObj(cur)) {
      cur = cur[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}
