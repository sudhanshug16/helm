import { HelmError, type AppRecord, type HelmCore } from "@helm/core";
import {
  AppDocSchema,
  apply,
  canonicalAppDoc,
  canonicalJson,
  changes,
  componentDirectChildren,
  hashAppDoc,
  isContainerComponent,
  merge,
  pageAllComponentIds,
  sha256Hex,
  staticCheckApp,
  words as deterministicChangeWords,
  type ActionId,
  type AppDoc,
  type AppId,
  type AppOrigin,
  type AppRemovedNotice,
  type AppSummary,
  type AppVersionSummaryDto,
  type CompanySetupStatus,
  type ComponentId,
  type Conflict,
  type ConflictAnswer,
  type ConflictResolutionAnswer,
  type HubAppId,
  type HubApprovalItem,
  type HubCatalogueApp,
  type HubUserRole,
  type PageId,
  type QueryId,
  type SetupItemKind,
  type StudioComponent,
  type StudioQuery,
} from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";
import {
  CompanySetupEngine,
  type CompanySetupDeps,
} from "./company-setup";
import {
  HubAppsClient,
  type HubAppRecallSpec,
  type HubAppReleasePayload,
  type HubConnectionSource,
  type HubSetupItemSpec,
} from "./hub-apps-client";
import { toAppSummary, toVersionSummary } from "./store-service";
import {
  combineCodeConflict,
  narrateUpdate,
  scrubPlainWords,
  type TextCompletionRunner,
} from "./update-words";

const PENDING_SHARES_KEY = "local.company.pendingShares";
/** Synced per-hubAppId active recalls so offline devices coming back later never resurrect a recalled part. */
const ACTIVE_APP_RECALLS_KEY = "company.apps.recalls";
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

/** Remove a component subtree from an AppDoc (used when a company recalls a part). */
function removeComponentSubtree(doc: AppDoc, rootId: ComponentId): boolean {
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

/** Remove an action and any button/code references to it (used when a company recalls an action). */
function removeActionFromDoc(doc: AppDoc, actionId: ActionId): boolean {
  if (!doc.actions?.[actionId]) return false;
  delete doc.actions[actionId];
  for (const comp of Object.values(doc.components) as StudioComponent[]) {
    if (comp.type === "widget" && comp.kind === "button" && comp.actionId === actionId) {
      delete (comp as { actionId?: ActionId }).actionId;
    } else if (comp.type === "code" && comp.actions) {
      comp.actions = comp.actions.filter((a) => a !== actionId);
      if (comp.actions.length === 0) delete comp.actions;
    } else if (comp.type === "table" && comp.rowButtons) {
      comp.rowButtons = comp.rowButtons.filter((b) => b.action?.id !== actionId);
    } else if (comp.type === "detail" && comp.actions) {
      comp.actions = comp.actions.filter((a) => a.id !== actionId);
    }
  }
  return true;
}

/** Remove a page and its components/queries/dangling links (used when a company recalls a page). */
function removePageFromDoc(doc: AppDoc, pageId: PageId, fallbackHome?: PageId): boolean {
  if (!doc.pages[pageId]) return false;
  const pageIds = Object.keys(doc.pages) as PageId[];
  if (pageIds.length <= 1) return false;
  if (doc.homePageId === pageId) {
    const nextHome = (fallbackHome && fallbackHome !== pageId && doc.pages[fallbackHome])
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
  // Clean dangling links pointing to the removed page.
  for (const comp of Object.values(doc.components) as StudioComponent[]) {
    if (comp.type === "table") {
      if (isDangling(comp.rowLink)) delete comp.rowLink;
      if (comp.rowButtons) {
        comp.rowButtons = comp.rowButtons.filter((b) => !isDangling(b.link));
      }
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

  private getActiveRecalls(hubAppId: HubAppId): HubAppRecallSpec[] {
    if (!this.deps) return [];
    const all = this.deps.core.settings.get<Record<string, HubAppRecallSpec[]> | null>(ACTIVE_APP_RECALLS_KEY, null);
    const list = isObj(all) && Array.isArray(all[hubAppId]) ? all[hubAppId]! : [];
    return list;
  }

  private rememberRecalls(hubAppId: HubAppId, recalls: readonly HubAppRecallSpec[]): HubAppRecallSpec[] {
    if (!this.deps) return [...recalls];
    const existing = this.getActiveRecalls(hubAppId);
    if (recalls.length === 0) return existing;
    const byKey = new Map<string, HubAppRecallSpec>();
    for (const r of existing) byKey.set(`${r.kind}:${r.targetId}`, r);
    let changed = false;
    for (const r of recalls) {
      const k = `${r.kind}:${r.targetId}`;
      if (!byKey.has(k)) changed = true;
      byKey.set(k, r);
    }
    const merged = [...byKey.values()];
    if (changed) {
      const all = this.deps.core.settings.get<Record<string, HubAppRecallSpec[]> | null>(ACTIVE_APP_RECALLS_KEY, null);
      const next = isObj(all) ? { ...all } : {};
      next[hubAppId] = merged;
      this.deps.core.settings.set(ACTIVE_APP_RECALLS_KEY, next);
    }
    return merged;
  }

  /** Enforce active recalls on a local app (e.g. if an offline device merge resurrected a recalled part). */
  private enforceActiveRecallsOnApp(app: AppRecord, _hubAppId: HubAppId, recalls: readonly HubAppRecallSpec[], releaseNum: number): boolean {
    if (recalls.length === 0) return false;
    const { deps, setup } = this.requireAttached();
    const curDoc = deps.core.apps.getDoc(app.id);
    if (!curDoc) return false;
    const candidate = structuredClone(curDoc);
    const notes: string[] = [];
    let conflicts = [...app.conflicts];
    for (const r of recalls) {
      if (r.kind === "app") {
        deps.core.apps.delete(app.id);
        const reason = scrubPlainWords(r.reason, 160);
        setup.recordCompanyNews(releaseNum, `Removed "${app.name}": ${reason} Your earlier versions are kept in history.`);
        this.recordRemovedNotice({ hubAppId: _hubAppId, appName: app.name, kind: "recalled", reason });
        return true;
      }
      const note = this.applyPartRecall(candidate, conflicts, r, curDoc);
      if (note) {
        notes.push(note);
        conflicts = conflicts.filter((c) => !conflictTargetsRecalled(c, r));
      }
    }
    if (notes.length === 0) return false;
    const finalDoc = canonicalAppDoc({ ...candidate, revision: curDoc.revision + 1 });
    if (!AppDocSchema.safeParse(finalDoc).success || !staticCheckApp(finalDoc).ok) return false;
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
    const detail = await hubApps.getAppDetail(input.hubAppId, signal);
    if (detail.app.state === "withdrawn" || detail.app.state === "recalled") {
      throw new HelmError(
        "not_found",
        detail.app.state === "recalled"
          ? "Your company removed this app."
          : "This app is no longer available from your company.",
      );
    }
    const release = detail.latestRelease?.doc
      ? detail.latestRelease
      : await hubApps.getAppRelease(input.hubAppId, detail.app.release, signal);

    if (!release.doc) {
      throw new HelmError("unavailable", "This app release has no readable pages yet.");
    }

    const existing = this.findLocalAppByHubId(input.hubAppId);
    if (existing) {
      // Already installed or pending share: update/merge to this release cleanly without duplicating.
      await this.applyReleaseToLocalApp(existing, release, { signal });
      const refreshed = deps.core.apps.require(existing.id);
      const loaded = refreshed.headVersionId ? deps.core.apps.getVersion(refreshed.headVersionId) : undefined;
      if (!loaded) throw new HelmError("not_found", `App ${existing.id} has no readable version.`);
      await hubApps.recordInstall(input.hubAppId, release.number, signal);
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
    const appId = prevDeleted?.deletedAt ? hubLocalAppId(input.hubAppId, release.number) : defaultId;
    const baseDoc = canonicalAppDoc(AppDocSchema.parse({ ...release.doc, id: appId, revision: 0 }));
    const check = staticCheckApp(baseDoc);
    if (!check.ok) {
      throw new HelmError("bad_request", scrubPlainWords(check.oneLineIssues[0] ?? "This company app could not be opened safely."));
    }

    const origin: AppOrigin = {
      hubAppId: input.hubAppId,
      release: release.number,
      baseHash: hashAppDoc(baseDoc),
    };

    const created = deps.core.apps.create({
      doc: baseDoc,
      icon: detail.app.icon || baseDoc.icon,
      about: detail.app.about || baseDoc.description,
      by: "company",
      words: scrubPlainWords(release.words || `Installed "${baseDoc.name}" from your company`, 240),
      origin,
    });
    deps.core.apps.putBaseSnapshot(appId, origin, baseDoc, release.words);
    await hubApps.recordInstall(input.hubAppId, release.number, signal);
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
    },
    signal?: AbortSignal,
  ): Promise<{ hubAppId: HubAppId; release: number; state: "waiting" | "live"; message: string }> {
    const { deps, hubApps } = this.requireAttached();
    const app = deps.core.apps.require(input.appId);
    const currentDoc = deps.core.apps.getDoc(input.appId);
    if (!currentDoc) throw new HelmError("not_found", `App ${input.appId} has no readable version.`);

    const name = input.name?.trim() || currentDoc.name;
    const about = input.about !== undefined ? input.about.trim() : (currentDoc.description ?? app.about);
    const shareDoc = canonicalAppDoc({
      ...currentDoc,
      name,
      ...(about ? { description: about } : {}),
    });

    const check = staticCheckApp(shareDoc);
    if (!check.ok) {
      throw new HelmError("bad_request", scrubPlainWords(check.oneLineIssues[0] ?? "Fix the issues on this app before sharing it."));
    }

    let releaseWords = input.words?.trim() || "";
    if (!releaseWords && app.origin) {
      const prevBase = deps.core.apps.getBaseVersion(app.id, app.origin.hubAppId, app.origin.release)?.doc;
      if (prevBase) {
        releaseWords = scrubPlainWords(deterministicChangeWords(changes(prevBase, shareDoc), { maxItems: 3 }), 240);
      }
    }
    if (!releaseWords) {
      releaseWords = app.origin ? `Updated "${name}".` : `Shared "${name}".`;
    }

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

    return {
      hubAppId: res.hubAppId,
      release: res.release,
      state: res.state,
      message: scrubPlainWords(res.message || (res.state === "live" ? "Shared with your company." : "Sent to an admin for approval."), 240),
    };
  }

  /* ------------------------------ Update check & merge ------------------------------ */

  async updateCheck(
    input: { appId?: AppId } = {},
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

    // Check catalogue-level recalls once (on real Hub, non-admins get 403 on GET /api/apps/:id for recalled apps,
    // while GET /api/apps returns `recalls` for installed apps that were recalled).
    const recalledByHubId = new Map<string, { reason: string }>();
    try {
      const cat = await hubApps.listCatalogue(signal);
      for (const r of cat.recalledApps) {
        recalledByHubId.set(r.appId, { reason: r.reason });
      }
    } catch {
      // Catalogue is optional when checking a single app or during partial Hub trouble.
    }

    for (const app of allApps) {
      // Reconcile any unmerged multi-device tips before checking upstream.
      deps.core.apps.reconcileTips(app.id, deps.core.conflictAnswers);
      const current = deps.core.apps.get(app.id);
      if (!current) continue;

      const hubAppId = current.origin?.hubAppId ?? pendingByAppId.get(current.id);
      if (!hubAppId) continue;

      checked++;
      const errKey = `app:${current.id}`;
      const catRecall = recalledByHubId.get(hubAppId);
      if (catRecall) {
        const reason = scrubPlainWords(catRecall.reason || "Your company took this app back.", 180);
        deps.core.apps.delete(current.id);
        setup.recordCompanyNews(current.origin?.release ?? 0, `Removed "${current.name}": ${reason} Your earlier versions are kept in history.`);
        this.recordRemovedNotice({ hubAppId, appName: current.name, kind: "recalled", reason });
        this.clearPendingShare(hubAppId);
        updated.push(current.id);
        continue;
      }
      try {
        const detail = await hubApps.getAppDetail(hubAppId, signal);

        // 1. Recalled app ("must go"): take away from all, keep history intact.
        if (detail.app.state === "recalled") {
          const reason = scrubPlainWords(detail.app.recallReason || "Your company took this app back.", 180);
          deps.core.apps.delete(current.id);
          setup.recordCompanyNews(detail.app.release, `Removed "${current.name}": ${reason} Your earlier versions are kept in history.`);
          this.recordRemovedNotice({ hubAppId, appName: current.name, kind: "recalled", reason });
          this.clearPendingShare(hubAppId);
          updated.push(current.id);
          continue;
        }

        // 2. Withdrawn app: gone for those who did not change it; others keep their copy detached from original.
        if (detail.app.state === "withdrawn") {
          const handled = this.handleWithdrawnApp(current, detail.app.release, detail.app.withdrawnReason);
          this.clearPendingShare(hubAppId);
          if (handled) updated.push(current.id);
          continue;
        }

        // Pending share still waiting for approval -> nothing to pull yet.
        if (detail.app.state === "waiting") continue;

        // Pending share just became live! Adopt its origin quietly.
        if (!current.origin && pendingByAppId.has(current.id)) {
          const rel = detail.latestRelease?.doc
            ? detail.latestRelease
            : await hubApps.getAppRelease(hubAppId, detail.app.release, signal);
          if (rel.doc) {
            const baseDoc = canonicalAppDoc(AppDocSchema.parse({ ...rel.doc, id: current.id }));
            const origin: AppOrigin = { hubAppId, release: rel.number, baseHash: hashAppDoc(baseDoc) };
            deps.core.apps.putBaseSnapshot(current.id, origin, baseDoc, rel.words);
            const curDoc = deps.core.apps.getDoc(current.id)!;
            deps.core.apps.commitVersion({
              appId: current.id,
              doc: { ...curDoc, revision: curDoc.revision + 1 },
              by: "company",
              words: scrubPlainWords(`"${current.name}" is now live for your company`, 240),
              origin,
              news: { release: rel.number, words: `"${current.name}" was approved and is now live.`, at: deps.core.clock().toISOString() },
            });
            this.clearPendingShare(hubAppId);
            updated.push(current.id);
          }
          continue;
        }

        if (!current.origin) continue;

        const latestRelNum = detail.app.release;
        const latestHash = detail.latestRelease?.hash;
        const allActiveRecalls = this.rememberRecalls(hubAppId, [
          ...(detail.app.activeRecalls ?? []),
          ...(detail.latestRelease?.recalls ?? []),
        ]);
        const alreadyCurrent =
          latestRelNum === current.origin.release &&
          (!latestHash || latestHash === current.origin.baseHash);
        if (alreadyCurrent) {
          if (this.enforceActiveRecallsOnApp(current, hubAppId, allActiveRecalls, latestRelNum)) {
            updated.push(current.id);
          }
          continue;
        }

        const release = detail.latestRelease?.doc
          ? detail.latestRelease
          : await hubApps.getAppRelease(hubAppId, latestRelNum, signal);

        const res = await this.applyReleaseToLocalApp(current, {
          ...release,
          recalls: this.rememberRecalls(hubAppId, [...allActiveRecalls, ...release.recalls]),
        }, { signal });
        setup.clearErrorsFor(errKey);
        if (res.updated) updated.push(current.id);
        if (res.hasConflicts) conflicts.push(current.id);
      } catch (e) {
        const msg = scrubPlainWords(errorMessage(e), 180);
        deps.logger?.warn("app update failed; keeping previous version working", {
          area: "apps-sync",
          appId: current.id,
          hubAppId,
          error: msg,
        });
        setup.recordErrorOnce(
          errKey,
          current.origin?.release ?? 0,
          `Could not update "${current.name}". Your current version is still working.`,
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
    if (release.state === "recalled" || release.recalls.some((r) => r.kind === "app")) {
      const recallNote = release.recallReason ?? release.recalls.find((r) => r.kind === "app")?.reason ?? "Removed by your company.";
      deps.core.apps.delete(app.id);
      const news = scrubPlainWords(`Removed "${app.name}": ${recallNote} Your earlier versions are kept in history.`, 280);
      setup.recordCompanyNews(release.number, news);
      this.recordRemovedNotice({ hubAppId: release.hubAppId, appName: app.name, kind: "recalled", reason: recallNote });
      return { updated: true, hasConflicts: false, news };
    }

    if (release.state === "withdrawn") {
      const changed = this.handleWithdrawnApp(app, release.number, release.withdrawnReason);
      return { updated: changed, hasConflicts: false };
    }

    if (!release.doc) {
      throw new HelmError("bad_request", `Release ${release.number} of "${app.name}" is missing its app document.`);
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
          if (oldRel.doc) {
            baseDoc = canonicalAppDoc(AppDocSchema.parse({ ...oldRel.doc, id: app.id }));
            deps.core.apps.putBaseSnapshot(app.id, app.origin, baseDoc, oldRel.words);
          }
        } catch {
          // Fall back below if the ancient release is unavailable.
        }
      }
    }
    // If no prior origin (e.g., matching a pre-existing local app on join), treat current local doc as base if identical,
    // else use theirsDoc's empty shell? No: using `baseDoc = mineDoc` if identical, else merging against `{}`?
    // For AppDoc, `merge(base, mine, theirs)` requires a valid AppDoc as `base`.
    // When adopting a pre-existing local app with NO origin yet:
    // - If `hashAppDoc(mineDoc) === hashAppDoc(theirsDoc)` -> identical, adopt quietly!
    // - Otherwise use `theirsDoc` as base? No, `merge(t, m, t) = m` (keeps all of mine without silently overwriting!).
    const effectiveBase = baseDoc ?? theirsDoc;

    const remembered = deps.core.conflictAnswers.list({ itemKind: "app", itemId: app.id });
    const merged = merge(effectiveBase, mineDoc, theirsDoc, {
      itemKind: "app",
      itemId: app.id,
      locks: release.locks,
      remembered,
    });

    const candidateDoc = structuredClone(merged.result);
    let candidateConflicts = carryForwardOpenConflicts(app.conflicts, merged.conflicts, theirsDoc, remembered);
    const recallNotes: string[] = [];
    const effectiveRecalls = this.rememberRecalls(release.hubAppId, release.recalls);

    // Apply part/page/action recalls ("must go"): strip from candidate even if user edited it.
    // The user's prior version remains safely in `app_versions` history.
    for (const recall of effectiveRecalls) {
      const note = this.applyPartRecall(candidateDoc, candidateConflicts, recall, theirsDoc);
      if (note) {
        recallNotes.push(note);
        candidateConflicts = candidateConflicts.filter((c) => !conflictTargetsRecalled(c, recall));
      }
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
      release: release.number,
      baseHash: hashAppDoc(theirsDoc),
    };

    const docChanged = hashAppDoc(mineDoc) !== hashAppDoc(parsedFinal.data);
    const originChanged = !app.origin || app.origin.release !== newOrigin.release || app.origin.baseHash !== newOrigin.baseHash;
    if (!docChanged && !originChanged && candidateConflicts.length === 0 && recallNotes.length === 0) {
      return { updated: false, hasConflicts: false };
    }

    const narrated = await narrateUpdate({
      itemName: parsedFinal.data.name,
      releaseWords: release.words,
      news: merged.news,
      kept: merged.kept,
      conflicts: candidateConflicts,
      recallNotes,
      runtime: deps.runtime?.(),
      signal: opts.signal,
    });

    const at = deps.core.clock().toISOString();
    // Atomic commit: store base snapshot first (idempotent, never changes head), then commit new head version.
    deps.core.apps.putBaseSnapshot(app.id, newOrigin, theirsDoc, release.words);
    deps.core.apps.commitVersion({
      appId: app.id,
      doc: parsedFinal.data,
      by: "company",
      words: narrated.words,
      origin: newOrigin,
      conflicts: narrated.conflicts,
      news: {
        release: release.number,
        words: narrated.words,
        at,
      },
      at,
    });

    setup.recordCompanyNews(release.number, `${parsedFinal.data.name}: ${narrated.words}`);
    return {
      updated: true,
      hasConflicts: narrated.conflicts.length > 0,
      news: narrated.words,
    };
  }

  private applyPartRecall(
    doc: AppDoc,
    _conflicts: Conflict[],
    recall: HubAppRecallSpec,
    theirsDoc: AppDoc,
  ): string | undefined {
    const cleanReason = scrubPlainWords(recall.reason, 120);
    if (recall.kind === "component") {
      const cid = recall.targetId as ComponentId;
      if (!doc.components[cid]) return undefined;
      const label = scrubPlainWords(componentDisplayLabel(doc, cid), 60);
      removeComponentSubtree(doc, cid);
      return `Removed "${label}" (${cleanReason}). Your earlier version is kept in history.`;
    }
    if (recall.kind === "page") {
      const pid = recall.targetId as PageId;
      const page = doc.pages[pid];
      if (!page) return undefined;
      const label = scrubPlainWords(page.name, 60);
      if (!removePageFromDoc(doc, pid, theirsDoc.homePageId)) return undefined;
      return `Removed the "${label}" page (${cleanReason}). Your earlier version is kept in history.`;
    }
    if (recall.kind === "action") {
      const aid = recall.targetId as ActionId;
      const act = doc.actions?.[aid];
      if (!act) return undefined;
      const label = scrubPlainWords(act.label, 60);
      removeActionFromDoc(doc, aid);
      return `Removed the "${label}" action (${cleanReason}). Your earlier version is kept in history.`;
    }
    return undefined;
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
        return {
          hubAppId,
          number: appReleaseNumber ?? setupRelease,
          hash: typeof obj.hash === "string" ? obj.hash : hashAppDoc(parsedDoc),
          words: typeof obj.words === "string" ? obj.words : "",
          author: "",
          at: deps.core.clock().toISOString(),
          state: obj.state === "withdrawn" || obj.state === "recalled" ? obj.state : "live",
          doc: parsedDoc,
          locks: [...spec.locked, ...(Array.isArray(obj.locks) ? obj.locks.filter((x): x is string => typeof x === "string") : [])],
          recalls: Array.isArray(obj.recalls) ? obj.recalls : [],
          ...(typeof obj.withdrawnReason === "string" ? { withdrawnReason: obj.withdrawnReason } : {}),
          ...(typeof obj.recallReason === "string" ? { recallReason: obj.recallReason } : {}),
        };
      }
      const detail = await hubApps.getAppDetail(hubAppId, opts.signal);
      const targetNum = appReleaseNumber ?? detail.app.release;
      const rel = detail.latestRelease && detail.latestRelease.number === targetNum && detail.latestRelease.doc
        ? detail.latestRelease
        : await hubApps.getAppRelease(hubAppId, targetNum, opts.signal);
      return {
        ...rel,
        locks: [...new Set([...rel.locks, ...spec.locked])],
      };
    };

    // Local app was deleted by user?
    if (!localApp) {
      if (existingSetupRec && existingSetupRec.state === "removed_here" && !spec.must) {
        // Respect user's local removal unless this app is a must-have!
        return { updated: false, conflict: false };
      }
      if (existingSetupRec && existingSetupRec.state === "on" && !spec.must) {
        // User deleted an optional company app locally since last sync -> mark `removed_here`.
        deps.core.setupItems.setState("app", spec.itemId, "removed_here", []);
        return { updated: false, conflict: false };
      }

      const rel = await loadRelease();
      if (rel.state === "recalled" || rel.state === "withdrawn") {
        deps.core.setupItems.upsert({ kind: "app", itemId: spec.itemId, base: { hubAppId, release: rel.number }, release: setupRelease, state: "removed_upstream" });
        return { updated: false, conflict: false };
      }
      if (!rel.doc) throw new HelmError("bad_request", `Company app ${hubAppId} has no pages.`);

      const defaultId = hubLocalAppId(hubAppId);
      const prevDeleted = deps.core.apps.get(defaultId, { includeDeleted: true });
      const appId = prevDeleted?.deletedAt && existingSetupRec?.state !== "removed_upstream"
        ? hubLocalAppId(hubAppId, rel.number)
        : defaultId;
      const baseDoc = canonicalAppDoc(AppDocSchema.parse({ ...rel.doc, id: appId, revision: 0 }));
      const check = staticCheckApp(baseDoc);
      if (!check.ok) throw new HelmError("bad_request", scrubPlainWords(check.oneLineIssues[0] ?? "Company app could not be verified."));

      const origin: AppOrigin = { hubAppId, release: rel.number, baseHash: hashAppDoc(baseDoc) };
      deps.core.apps.create({
        doc: baseDoc,
        icon: typeof obj.icon === "string" ? obj.icon : baseDoc.icon,
        about: typeof obj.about === "string" ? obj.about : baseDoc.description,
        by: "company",
        words: scrubPlainWords(rel.words || (spec.must ? `Added required app "${baseDoc.name}"` : `Added "${baseDoc.name}" from your company`), 240),
        origin,
      });
      deps.core.apps.putBaseSnapshot(appId, origin, baseDoc, rel.words);
      deps.core.setupItems.upsert({ kind: "app", itemId: spec.itemId, base: { hubAppId, release: rel.number, appId }, release: setupRelease, state: "on", conflicts: [] });
      await hubApps.recordInstall(hubAppId, rel.number, opts.signal);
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

    // Local app exists -> reconcile tips first, then apply newer release if needed.
    deps.core.apps.reconcileTips(localApp.id, deps.core.conflictAnswers);
    const current = deps.core.apps.require(localApp.id);
    const rel = await loadRelease();

    const allRecalls = this.rememberRecalls(hubAppId, rel.recalls);
    const alreadyAtRelease =
      current.origin?.hubAppId === hubAppId &&
      current.origin.release === rel.number &&
      current.origin.baseHash === rel.hash &&
      spec.locked.length === 0 &&
      allRecalls.length === 0;

    if (alreadyAtRelease) {
      deps.core.setupItems.upsert({
        kind: "app",
        itemId: spec.itemId,
        base: { hubAppId, release: rel.number, appId: current.id },
        release: setupRelease,
        state: current.conflicts.length > 0 ? "conflict" : "on",
        conflicts: current.conflicts,
      });
      return { updated: false, conflict: current.conflicts.length > 0 };
    }

    if (
      current.origin?.hubAppId === hubAppId &&
      current.origin.release === rel.number &&
      current.origin.baseHash === rel.hash &&
      spec.locked.length === 0
    ) {
      const enforced = this.enforceActiveRecallsOnApp(current, hubAppId, allRecalls, rel.number);
      const after = deps.core.apps.get(current.id);
      deps.core.setupItems.upsert({
        kind: "app",
        itemId: spec.itemId,
        base: { hubAppId, release: rel.number, appId: current.id },
        release: setupRelease,
        state: !after ? "removed_upstream" : after.conflicts.length > 0 ? "conflict" : "on",
        conflicts: after?.conflicts ?? [],
      });
      return { updated: enforced, conflict: (after?.conflicts.length ?? 0) > 0 };
    }

    const applied = await this.applyReleaseToLocalApp(current, { ...rel, recalls: allRecalls }, opts);
    const after = deps.core.apps.get(current.id);
    deps.core.setupItems.upsert({
      kind: "app",
      itemId: spec.itemId,
      base: { hubAppId, release: rel.number, appId: current.id },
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
      const reason = scrubPlainWords(opts.reason || "Removed by your company.", 160);
      deps.core.apps.delete(localApp.id);
      this.recordRemovedNotice({ hubAppId, appName: localApp.name, kind: "recalled", reason });
      return {
        changed: true,
        news: `Removed "${localApp.name}" (${reason}). Your earlier versions are kept in history.`,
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
    input: { kind: SetupItemKind; itemId: string; release?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: true; status: CompanySetupStatus }> {
    const { setup } = this.requireAttached();
    return setup.goBack(input, signal);
  }

  async setupResolveConflict(input: {
    kind: SetupItemKind;
    itemId: string;
    answers: ConflictResolutionAnswer[];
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
    return hubApps.decideApproval(input, signal);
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
