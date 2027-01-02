import {
  type ActionId,
  type AppDoc,
  AppDocSchema,
  type AppId,
  type AppOrigin,
  AppOriginSchema,
  type AppVersionId,
  canonicalAppDoc,
  canonicalAppJson,
  cleanName,
  componentDirectChildren,
  type ComponentId,
  type Conflict,
  type ConflictAnswer,
  ConflictAnswerSchema,
  ConflictSchema,
  createBlankApp,
  describeLockedStayNotice,
  enforceLocks,
  hashAppDoc,
  type HubAppPartRecall,
  type HubRecalledApp,
  isContainerComponent,
  type LockedChange,
  merge,
  pageAllComponentIds,
  type PageId,
  type QueryId,
  type SetupItemKind,
  SetupItemKindSchema,
  sha256Hex,
  type StudioComponent,
  type StudioQuery,
  ulid,
} from "@helm/protocol";
import { gunzipSync, gzipSync } from "node:zlib";
import { nowOf, type CoreContext } from "./context";
import { badRequest, HelmError, notFound } from "../util/errors";
import { compact, opt } from "../util/rows";

/** Above this size (16 KB), `app_versions.doc_json` is stored gzipped + base64-encoded inline so the full doc always travels in its synced row. */
export const APP_INLINE_DOC_BYTES = 16 * 1024;
/** Hard limit on raw canonical AppDoc JSON size (1 MB). */
export const APP_MAX_DOC_BYTES = 1024 * 1024;
/** Hard limit on encoded `doc_json` stored in a synced row (512 KB, comfortably inside mesh/Hub 1 MB sync pages). */
export const APP_MAX_ENCODED_DOC_BYTES = 512 * 1024;
const COMPRESSED_DOC_PREFIX = "gz+b64:";

export function encodeAppDocForRow(json: string): string {
  const rawBytes = Buffer.byteLength(json, "utf8");
  if (rawBytes > APP_MAX_DOC_BYTES) {
    throw new HelmError(
      "bad_request",
      "This app is too large to save and sync (maximum 1 MB). Trim large code blocks or text and try again.",
    );
  }
  if (rawBytes <= APP_INLINE_DOC_BYTES) return json;
  const encoded = `${COMPRESSED_DOC_PREFIX}${gzipSync(Buffer.from(json, "utf8")).toString("base64")}`;
  if (Buffer.byteLength(encoded, "utf8") > APP_MAX_ENCODED_DOC_BYTES) {
    throw new HelmError(
      "bad_request",
      "This app is too large to save and sync (maximum 512 KB stored). Trim large code blocks or text and try again.",
    );
  }
  return encoded;
}

export function decodeAppDocFromRow(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith(COMPRESSED_DOC_PREFIX)) {
    return gunzipSync(Buffer.from(raw.slice(COMPRESSED_DOC_PREFIX.length), "base64")).toString("utf8");
  }
  return raw;
}

export type AppVersionAuthor = "me" | "helm" | "company";

export interface AppNewsBanner {
  release: number;
  words: string;
  at: string;
  dismissedAt?: string;
}

export interface AppRecord {
  id: AppId;
  name: string;
  icon: string;
  about: string;
  headVersionId: AppVersionId | null;
  publishedVersionId: AppVersionId | null;
  publishedAt: string | null;
  origin: AppOrigin | null;
  conflicts: Conflict[];
  slotBindings: Record<string, string>;
  news: AppNewsBanner | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface AppVersionRecord {
  id: AppVersionId;
  appId: AppId;
  parentId: AppVersionId | null;
  parent2Id: AppVersionId | null;
  at: string;
  by: AppVersionAuthor;
  words: string;
  origin: AppOrigin | null;
  docHash: string;
  isBase: boolean;
}

export type AppVersionSummary = AppVersionRecord;

export type SetupItemState = "on" | "removed_here" | "removed_upstream" | "conflict";

export interface SetupItemRecord {
  id: string;
  kind: SetupItemKind;
  itemId: string;
  base: unknown;
  release: number;
  state: SetupItemState;
  conflicts: Conflict[];
  updatedAt: string;
}

interface AppRow {
  id: string;
  name: string;
  icon: string;
  about: string;
  head_version_id: string | null;
  published_version_id: string | null;
  published_at: string | null;
  origin_json: string | null;
  conflicts_json: string;
  slot_bindings_json: string;
  news_json: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface AppVersionRow {
  id: string;
  app_id: string;
  parent_id: string | null;
  parent2_id: string | null;
  at: string;
  by: string;
  words: string;
  origin_json: string | null;
  doc_hash: string;
  doc_json: string | null;
  is_base: number;
}

interface ConflictAnswerRow {
  id: string;
  item_kind: string;
  item_id: string;
  field: string;
  theirs_hash: string;
  answer_json: string;
  at: string;
}

interface SetupItemRow {
  id: string;
  kind: string;
  item_id: string;
  base_json: string;
  release: number;
  state: string;
  conflict_json: string;
  updated_at: string;
}

export const APP_MAX_VERSIONS = 200;

/** Deterministic version id for a company release base snapshot (`ver_base_...`). */
export function baseVersionId(appId: AppId, hubAppId: string, release: number): AppVersionId {
  return `ver_base_${sha256Hex(`${appId}|${hubAppId}|${release}`).slice(0, 24)}` as AppVersionId;
}

/** Deterministic version id for a two-tip sync merge (`ver_merge_...`). */
export function mergeVersionId(tipA: AppVersionId, tipB: AppVersionId, docHash: string): AppVersionId {
  const [a, b] = tipA <= tipB ? [tipA, tipB] : [tipB, tipA];
  return `ver_merge_${sha256Hex(`${a}|${b}|${docHash}`).slice(0, 24)}` as AppVersionId;
}

/** Deterministic primary key for a remembered conflict answer (`ans_...`). */
export function conflictAnswerId(itemKind: SetupItemKind, itemId: string, field: string, theirsHash: string): string {
  return `ans_${sha256Hex(`${itemKind}|${itemId}|${field}|${theirsHash}`).slice(0, 24)}`;
}

/** Deterministic primary key for a company setup item (`<kind>:<itemId>`). */
export function setupItemKey(kind: SetupItemKind, itemId: string): string {
  return `${kind}:${itemId}`;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function appFromRow(r: AppRow): AppRecord {
  const originRaw = parseJsonSafe<unknown>(r.origin_json, null);
  const origin = originRaw ? AppOriginSchema.safeParse(originRaw).data ?? null : null;
  const conflictsRaw = parseJsonSafe<unknown[]>(r.conflicts_json, []);
  const conflicts = Array.isArray(conflictsRaw)
    ? conflictsRaw.flatMap((c) => { const p = ConflictSchema.safeParse(c); return p.success ? [p.data] : []; })
    : [];
  const slotBindings = parseJsonSafe<Record<string, string>>(r.slot_bindings_json, {});
  const news = parseJsonSafe<AppNewsBanner | null>(r.news_json, null);
  return compact({
    id: r.id as AppId,
    name: r.name,
    icon: r.icon,
    about: r.about,
    headVersionId: (r.head_version_id as AppVersionId | null) ?? null,
    publishedVersionId: (r.published_version_id as AppVersionId | null) ?? null,
    publishedAt: r.published_at ?? null,
    origin,
    conflicts,
    slotBindings,
    news,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: opt(r.deleted_at),
  });
}

function versionFromRow(r: AppVersionRow): AppVersionRecord {
  const originRaw = parseJsonSafe<unknown>(r.origin_json, null);
  const origin = originRaw ? AppOriginSchema.safeParse(originRaw).data ?? null : null;
  return {
    id: r.id as AppVersionId,
    appId: r.app_id as AppId,
    parentId: (r.parent_id as AppVersionId | null) ?? null,
    parent2Id: (r.parent2_id as AppVersionId | null) ?? null,
    at: r.at,
    by: (r.by as AppVersionAuthor) || "me",
    words: r.words,
    origin,
    docHash: r.doc_hash,
    isBase: r.is_base === 1,
  };
}

function answerFromRow(r: ConflictAnswerRow): ConflictAnswer {
  return ConflictAnswerSchema.parse({
    itemKind: r.item_kind,
    itemId: r.item_id,
    field: r.field,
    theirsHash: r.theirs_hash,
    answer: JSON.parse(r.answer_json),
    at: r.at,
  });
}

function setupItemFromRow(r: SetupItemRow): SetupItemRecord {
  const conflictsRaw = parseJsonSafe<unknown[]>(r.conflict_json, []);
  const conflicts = Array.isArray(conflictsRaw)
    ? conflictsRaw.flatMap((c) => { const p = ConflictSchema.safeParse(c); return p.success ? [p.data] : []; })
    : [];
  return {
    id: r.id,
    kind: SetupItemKindSchema.parse(r.kind),
    itemId: r.item_id,
    base: parseJsonSafe<unknown>(r.base_json, null),
    release: r.release,
    state: r.state as SetupItemState,
    conflicts,
    updatedAt: r.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Apps & Versions Repository
// ---------------------------------------------------------------------------

export class AppsRepository {
  constructor(private readonly ctx: CoreContext) {}

  list(opts: { includeDeleted?: boolean } = {}): AppRecord[] {
    const sql = opts.includeDeleted
      ? "SELECT * FROM apps ORDER BY updated_at DESC, id ASC"
      : "SELECT * FROM apps WHERE deleted_at IS NULL ORDER BY updated_at DESC, id ASC";
    return this.ctx.db.all<AppRow>(sql).map(appFromRow);
  }

  get(appId: string, opts: { includeDeleted?: boolean } = {}): AppRecord | undefined {
    const row = this.ctx.db.get<AppRow>("SELECT * FROM apps WHERE id = ?", appId);
    if (!row) return undefined;
    if (!opts.includeDeleted && row.deleted_at !== null) return undefined;
    return appFromRow(row);
  }

  require(appId: string): AppRecord {
    const app = this.get(appId);
    if (!app) throw notFound("app", appId);
    return app;
  }

  /** Read the current head `AppDoc` of an app (transparently decompressing inline docs >16 KB). */
  getDoc(appId: string): AppDoc | undefined {
    const app = this.get(appId);
    if (!app?.headVersionId) return undefined;
    return this.getVersion(app.headVersionId)?.doc;
  }

  /** Read the published `AppDoc` of an app (for Studio compatibility). */
  getPublishedDoc(appId: string): AppDoc | undefined {
    const app = this.get(appId);
    if (!app?.publishedVersionId) return undefined;
    return this.getVersion(app.publishedVersionId)?.doc;
  }

  /** Load a specific version snapshot and its `AppDoc`. */
  getVersion(versionId: string): { version: AppVersionRecord; doc: AppDoc } | undefined {
    const row = this.ctx.db.get<AppVersionRow>("SELECT * FROM app_versions WHERE id = ?", versionId);
    if (!row) return undefined;
    try {
      const raw = decodeAppDocFromRow(row.doc_json);
      if (!raw) return undefined;
      const doc = AppDocSchema.parse(JSON.parse(raw));
      return { version: versionFromRow(row), doc };
    } catch {
      return undefined;
    }
  }

  /** Find an app's version by its Studio numeric `revision` (most recent match, for Studio restore compatibility). */
  getVersionByRevision(appId: AppId, revision: number): { version: AppVersionRecord; doc: AppDoc } | undefined {
    const rows = this.ctx.db.all<AppVersionRow>(
      "SELECT * FROM app_versions WHERE app_id = ? AND is_base = 0 ORDER BY at DESC, id DESC",
      appId,
    );
    for (const row of rows) {
      try {
        const raw = decodeAppDocFromRow(row.doc_json);
        if (!raw) continue;
        const doc = AppDocSchema.parse(JSON.parse(raw));
        if (doc.revision === revision) return { version: versionFromRow(row), doc };
      } catch {
        continue;
      }
    }
    return undefined;
  }

  /** Load a stored company release base snapshot. */
  getBaseVersion(appId: AppId, hubAppId: string, release: number): { version: AppVersionRecord; doc: AppDoc } | undefined {
    return this.getVersion(baseVersionId(appId, hubAppId, release));
  }

  /** List an app's history (non-base versions, newest first). */
  listVersions(appId: AppId, limit = 100): AppVersionSummary[] {
    return this.ctx.db
      .all<AppVersionRow>(
        "SELECT * FROM app_versions WHERE app_id = ? AND is_base = 0 ORDER BY at DESC, id DESC LIMIT ?",
        appId,
        limit,
      )
      .map(versionFromRow);
  }

  /** Create a new app with its initial version. */
  create(input: {
    doc: AppDoc;
    icon?: string;
    about?: string;
    by?: AppVersionAuthor;
    words?: string;
    origin?: AppOrigin | null;
    publish?: boolean;
    versionId?: AppVersionId;
    at?: string;
  }): { app: AppRecord; version: AppVersionRecord; doc: AppDoc } {
    const parsedDoc = AppDocSchema.parse(input.doc);
    const cleanedName = cleanName(parsedDoc.name, 120);
    if (!cleanedName) throw badRequest("App name cannot be empty");
    const doc = canonicalAppDoc({ ...parsedDoc, name: cleanedName });
    const at = input.at ?? nowOf(this.ctx);
    const by = input.by ?? "me";
    const words = input.words ?? `Created "${doc.name}"`;
    const versionId = input.versionId ?? (`ver_${ulid(Date.parse(at) || Date.now())}` as AppVersionId);

    return this.ctx.db.tx(() => {
      const version = this.writeVersionRow({
        id: versionId,
        appId: doc.id,
        parentId: null,
        parent2Id: null,
        at,
        by,
        words,
        origin: input.origin ?? null,
        doc,
        isBase: false,
      });
      this.ctx.oplog.commit("apps", doc.id, "upsert", {
        id: doc.id,
        name: doc.name,
        icon: input.icon ?? doc.icon ?? "",
        about: input.about ?? doc.description ?? "",
        head_version_id: version.id,
        published_version_id: input.publish ? version.id : null,
        published_at: input.publish ? at : null,
        origin_json: input.origin ? JSON.stringify(input.origin) : null,
        conflicts_json: "[]",
        slot_bindings_json: "{}",
        news_json: null,
        created_at: at,
        updated_at: at,
        deleted_at: null,
      });
      return { app: this.require(doc.id), version, doc };
    });
  }

  /** Commit a new version on an existing app and advance its head. Automatically prunes beyond 200 versions. */
  commitVersion(input: {
    appId: AppId;
    doc: AppDoc;
    by: AppVersionAuthor;
    words: string;
    parentId?: AppVersionId | null;
    parent2Id?: AppVersionId | null;
    origin?: AppOrigin | null;
    conflicts?: readonly Conflict[];
    news?: AppNewsBanner | null;
    publish?: boolean;
    versionId?: AppVersionId;
    at?: string;
    skipPrune?: boolean;
  }): { app: AppRecord; version: AppVersionRecord; doc: AppDoc } {
    const current = this.require(input.appId);
    const parsedDoc = AppDocSchema.parse(input.doc);
    const cleanedName = cleanName(parsedDoc.name, 120);
    if (!cleanedName) throw badRequest("App name cannot be empty");
    const doc = canonicalAppDoc({ ...parsedDoc, name: cleanedName });
    if (doc.id !== input.appId) throw new Error(`Document id ${doc.id} does not match app ${input.appId}.`);
    const at = input.at ?? nowOf(this.ctx);
    const versionId = input.versionId ?? (`ver_${ulid(Date.parse(at) || Date.now())}` as AppVersionId);
    const origin = input.origin !== undefined ? input.origin : current.origin;
    const parentId = input.parentId !== undefined ? input.parentId : current.headVersionId;

    const result = this.ctx.db.tx(() => {
      const version = this.writeVersionRow({
        id: versionId,
        appId: input.appId,
        parentId,
        parent2Id: input.parent2Id ?? null,
        at,
        by: input.by,
        words: input.words.slice(0, 500),
        origin,
        doc,
        isBase: false,
      });
      const patch: Record<string, string | null> = {
        name: doc.name,
        icon: doc.icon ?? current.icon,
        about: doc.description ?? current.about,
        head_version_id: version.id,
        origin_json: origin ? JSON.stringify(origin) : null,
        updated_at: at,
      };
      if (input.conflicts !== undefined) patch.conflicts_json = JSON.stringify(input.conflicts);
      if (input.news !== undefined) patch.news_json = input.news ? JSON.stringify(input.news) : null;
      if (input.publish) {
        patch.published_version_id = version.id;
        patch.published_at = at;
      }
      this.ctx.oplog.commit("apps", input.appId, "patch", patch);
      return { app: this.require(input.appId), version, doc };
    });

    if (!input.skipPrune) {
      this.pruneVersions(input.appId, APP_MAX_VERSIONS);
    }
    return result;
  }

  /** Store an immutable company release base snapshot under its deterministic id. Always kept by pruning. */
  putBaseSnapshot(appId: AppId, origin: AppOrigin, doc: AppDoc, words = ""): AppVersionRecord {
    const canon = canonicalAppDoc(AppDocSchema.parse(doc));
    const id = baseVersionId(appId, origin.hubAppId, origin.release);
    const existing = this.ctx.db.get<AppVersionRow>("SELECT * FROM app_versions WHERE id = ?", id);
    if (existing && existing.doc_json) {
      return versionFromRow(existing);
    }
    return this.writeVersionRow({
      id,
      appId,
      parentId: null,
      parent2Id: null,
      at: nowOf(this.ctx),
      by: "company",
      words: words || `Company release ${origin.release}`,
      origin,
      doc: canon,
      isBase: true,
    });
  }

  /** Mark a version (default current head) as the local published version (Studio compatibility). */
  publish(appId: AppId, versionId?: AppVersionId): AppRecord {
    const app = this.require(appId);
    const target = versionId ?? app.headVersionId;
    if (!target) throw notFound("app_version", String(target));
    const at = nowOf(this.ctx);
    this.ctx.oplog.commit("apps", appId, "patch", {
      published_version_id: target,
      published_at: at,
      updated_at: at,
    });
    return this.require(appId);
  }

  /** Remember a connection slot -> local MCP connection id binding on this app. */
  setSlotBinding(appId: AppId, slot: string, connectionId: string | null): Record<string, string> {
    const app = this.require(appId);
    const next = { ...app.slotBindings };
    if (connectionId === null) delete next[slot];
    else next[slot] = connectionId;
    this.ctx.oplog.commit("apps", appId, "patch", {
      slot_bindings_json: JSON.stringify(next),
      updated_at: nowOf(this.ctx),
    });
    return next;
  }

  setConflicts(appId: AppId, conflicts: readonly Conflict[]): AppRecord {
    this.require(appId);
    this.ctx.oplog.commit("apps", appId, "patch", {
      conflicts_json: JSON.stringify(conflicts),
      updated_at: nowOf(this.ctx),
    });
    return this.require(appId);
  }

  setNews(appId: AppId, news: AppNewsBanner | null): AppRecord {
    this.require(appId);
    this.ctx.oplog.commit("apps", appId, "patch", {
      news_json: news ? JSON.stringify(news) : null,
      updated_at: nowOf(this.ctx),
    });
    return this.require(appId);
  }

  private readSettingJson<T>(key: string): T | null {
    const row = this.ctx.db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key = ?", key);
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  private getActiveLocksForHubApp(hubAppId: string): string[] {
    const appLocks = this.readSettingJson<Record<string, string[]>>("company.apps.locks");
    const setupState = this.readSettingJson<{ itemMeta?: Record<string, { locked?: string[] }> }>("company.setup.state");
    const direct = appLocks && Array.isArray(appLocks[hubAppId]) ? appLocks[hubAppId]! : [];
    const fromSetup = setupState?.itemMeta?.[`app:${hubAppId}`]?.locked ?? [];
    return [...new Set([...direct, ...fromSetup])];
  }

  private getWholeRecallForHubApp(hubAppId: string): HubRecalledApp | undefined {
    const map = this.readSettingJson<Record<string, HubRecalledApp>>("company.apps.recalledApps");
    return map && typeof map[hubAppId]?.hubAppId === "string" ? map[hubAppId] : undefined;
  }

  private getPartRecallsForHubApp(hubAppId: string): HubAppPartRecall[] {
    const map = this.readSettingJson<Record<string, HubAppPartRecall[]>>("company.apps.recalls");
    return map && Array.isArray(map[hubAppId]) ? map[hubAppId]! : [];
  }

  /** Load the highest-release immutable company base snapshot for `(appId, hubAppId)`. */
  getLatestBaseVersion(appId: AppId, hubAppId: string): { version: AppVersionRecord; doc: AppDoc } | undefined {
    const rows = this.ctx.db.all<AppVersionRow>(
      "SELECT * FROM app_versions WHERE app_id = ? AND is_base = 1",
      appId,
    );
    let best: AppVersionRow | undefined;
    let bestRelease = -1;
    for (const row of rows) {
      if (!row.origin_json) continue;
      try {
        const origin = AppOriginSchema.parse(JSON.parse(row.origin_json));
        if (origin.hubAppId === hubAppId && origin.release > bestRelease) {
          bestRelease = origin.release;
          best = row;
        }
      } catch {
        // ignore malformed origin row
      }
    }
    if (!best) return undefined;
    return this.getVersion(best.id);
  }

  private sanitizeCompanyAppDoc(
    app: AppRecord,
    doc: AppDoc,
    origin: AppOrigin | null,
  ): { doc: AppDoc; revertedLocks: LockedChange[] } {
    const hubAppId = origin?.hubAppId ?? app.origin?.hubAppId;
    if (!hubAppId) return { doc, revertedLocks: [] };
    const whole = this.getWholeRecallForHubApp(hubAppId);
    if (whole) {
      throw new Error(`An admin turned this off: ${whole.reason || "Removed by your company."}`);
    }
    let next = structuredClone(doc);
    const partRecalls = this.getPartRecallsForHubApp(hubAppId);
    for (const r of partRecalls) {
      if (r.kind === "component") {
        const cid = r.targetId as ComponentId;
        if (!next.components[cid]) continue;
        const ids = new Set<ComponentId>();
        const walk = (id: ComponentId) => {
          if (ids.has(id) || !next.components[id]) return;
          ids.add(id);
          const c = next.components[id]!;
          if (isContainerComponent(c)) for (const ch of componentDirectChildren(c)) walk(ch);
        };
        walk(cid);
        for (const p of Object.values(next.pages)) p.components = p.components.filter((x) => !ids.has(x));
        for (const c of Object.values(next.components)) {
          if (c.type === "section" || c.type === "dialog") c.children = c.children.filter((x) => !ids.has(x));
          else if (c.type === "tabs") for (const t of c.tabs) t.children = t.children.filter((x) => !ids.has(x));
          else if (c.type === "columns") for (const col of c.columns) col.children = col.children.filter((x) => !ids.has(x));
        }
        for (const id of ids) delete next.components[id];
      } else if (r.kind === "action") {
        const aid = r.targetId as ActionId;
        if (next.actions?.[aid]) delete next.actions[aid];
        for (const comp of Object.values(next.components) as StudioComponent[]) {
          if (comp.type === "widget" && comp.kind === "button" && comp.actionId === aid) {
            delete (comp as { actionId?: ActionId }).actionId;
          } else if (comp.type === "code" && comp.actions) {
            comp.actions = comp.actions.filter((a) => a !== aid);
            if (comp.actions.length === 0) delete comp.actions;
          } else if (comp.type === "table" && comp.rowButtons) {
            comp.rowButtons = comp.rowButtons.filter((b) => b.action?.id !== aid);
          } else if (comp.type === "detail" && comp.actions) {
            comp.actions = comp.actions.filter((a) => a.id !== aid);
          }
        }
      } else if (r.kind === "page") {
        const pid = r.targetId as PageId;
        const pageIds = Object.keys(next.pages) as PageId[];
        if (next.pages[pid] && pageIds.length > 1) {
          if (next.homePageId === pid) next.homePageId = pageIds.find((p) => p !== pid)!;
          for (const cid of pageAllComponentIds(next, pid)) delete next.components[cid];
          for (const [qid, q] of Object.entries(next.queries) as [QueryId, StudioQuery][]) {
            if (q.pageId === pid) delete next.queries[qid];
          }
          delete next.pages[pid];
        }
      }
    }
    const locks = this.getActiveLocksForHubApp(hubAppId);
    const activeOrigin = app.origin ?? origin;
    let revertedLocks: LockedChange[] = [];
    if (locks.length > 0 && activeOrigin) {
      // Locks ALWAYS hold the company's NEWEST released value, even when held back on an older release.
      const latestBase =
        this.getLatestBaseVersion(app.id, activeOrigin.hubAppId)?.doc ??
        this.getBaseVersion(app.id, activeOrigin.hubAppId, activeOrigin.release)?.doc;
      if (latestBase) {
        const enforced = enforceLocks(latestBase, next, locks, { itemKind: "app" });
        next = enforced.result;
        revertedLocks = enforced.reverted;
      }
    }
    return {
      doc: canonicalAppDoc({ ...next, id: app.id, revision: doc.revision }),
      revertedLocks,
    };
  }

  /** Update an app's origin metadata without creating a history entry or news banner. */
  setOrigin(appId: AppId, origin: AppOrigin | null): AppRecord {
    this.require(appId);
    this.ctx.oplog.commit("apps", appId, "patch", {
      origin_json: origin ? JSON.stringify(origin) : null,
      updated_at: nowOf(this.ctx),
    });
    return this.require(appId);
  }

  /** Undo the most recent change by committing its parent snapshot as a new forward version. */
  undo(appId: AppId): { app: AppRecord; version: AppVersionRecord; doc: AppDoc } {
    const app = this.require(appId);
    if (!app.headVersionId) throw notFound("app_version", appId);
    const head = this.getVersion(app.headVersionId);
    if (!head?.version.parentId) throw new Error("Nothing to undo.");
    return this.goBack(appId, head.version.parentId, `Undid: ${head.version.words || "last change"}`);
  }

  /** Go back to any earlier version in history by committing its snapshot as a new forward version. */
  goBack(appId: AppId, targetVersionId: AppVersionId, words?: string): { app: AppRecord; version: AppVersionRecord; doc: AppDoc } {
    const app = this.require(appId);
    const target = this.getVersion(targetVersionId);
    if (!target || target.version.appId !== appId) throw notFound("app_version", targetVersionId);
    const currentHead = app.headVersionId ? this.getVersion(app.headVersionId) : undefined;
    const nextRevision = (currentHead?.doc.revision ?? target.doc.revision) + 1;
    let nextOrigin: AppOrigin | null = target.version.origin;
    if (app.origin && target.version.origin && app.origin.hubAppId === target.version.origin.hubAppId) {
      const prevHigh = Math.max(app.origin.release, app.origin.heldBackFromRelease ?? 0);
      if (target.version.origin.release < prevHigh) {
        nextOrigin = {
          hubAppId: target.version.origin.hubAppId,
          release: target.version.origin.release,
          baseHash: target.version.origin.baseHash,
          heldBackFromRelease: prevHigh,
          ...(app.origin.offeredRelease && app.origin.offeredRelease > prevHigh
            ? { offeredRelease: app.origin.offeredRelease }
            : {}),
        };
      } else {
        // Moving back up to >= previous release clears hold-back.
        nextOrigin = {
          hubAppId: target.version.origin.hubAppId,
          release: target.version.origin.release,
          baseHash: target.version.origin.baseHash,
        };
      }
    }
    // Always enforce recalls and newest company locks on the target snapshot.
    const sanitized = this.sanitizeCompanyAppDoc(
      app,
      { ...target.doc, revision: nextRevision },
      nextOrigin ?? app.origin ?? target.version.origin,
    );
    const stayNotice = sanitized.revertedLocks.length > 0 ? describeLockedStayNotice(sanitized.revertedLocks) : "";
    const baseWords = words ?? `Went back to "${target.version.words || targetVersionId}"`;
    const commitWords = stayNotice ? `${baseWords}. ${stayNotice}` : baseWords;
    return this.commitVersion({
      appId,
      doc: sanitized.doc,
      by: "me",
      words: commitWords,
      parentId: app.headVersionId,
      origin: nextOrigin,
      conflicts: [],
      news: stayNotice
        ? {
            release: nextOrigin?.release ?? app.origin?.release ?? 0,
            words: stayNotice,
            at: nowOf(this.ctx),
          }
        : null,
    });
  }

  /** Soft-delete an app (synced). */
  delete(appId: AppId): boolean {
    const existing = this.get(appId);
    if (!existing) return false;
    const at = nowOf(this.ctx);
    this.ctx.oplog.commit("apps", appId, "patch", { deleted_at: at, updated_at: at });
    return true;
  }

  /**
   * Prune old versions of an app beyond `keep` (default 200).
   * Always retains: head, published, all `is_base = 1` base snapshots, any version matching
   * current `origin.baseHash`, and active unmerged tips + their immediate parents.
   */
  pruneVersions(appId: AppId, keep = APP_MAX_VERSIONS): { pruned: number } {
    const app = this.get(appId, { includeDeleted: true });
    if (!app) return { pruned: 0 };
    const rows = this.ctx.db.all<AppVersionRow>(
      "SELECT * FROM app_versions WHERE app_id = ? ORDER BY at DESC, id DESC",
      appId,
    );
    const nonBase = rows.filter((r) => r.is_base === 0);
    if (nonBase.length <= keep) return { pruned: 0 };

    const protectedIds = new Set<string>();
    if (app.headVersionId) protectedIds.add(app.headVersionId);
    if (app.publishedVersionId) protectedIds.add(app.publishedVersionId);
    for (const r of rows) {
      if (r.is_base === 1) protectedIds.add(r.id);
      if (app.origin?.baseHash && r.doc_hash === app.origin.baseHash) protectedIds.add(r.id);
    }
    for (const tip of this.activeTips(appId)) {
      protectedIds.add(tip.id);
      if (tip.parentId) protectedIds.add(tip.parentId);
      if (tip.parent2Id) protectedIds.add(tip.parent2Id);
    }
    // Keep newest `keep` non-base versions too.
    for (const r of nonBase.slice(0, keep)) protectedIds.add(r.id);

    const toDelete = nonBase.filter((r) => !protectedIds.has(r.id));
    if (toDelete.length === 0) return { pruned: 0 };

    this.ctx.db.tx(() => {
      for (const r of toDelete) {
        this.ctx.db.run("DELETE FROM app_versions WHERE id = ?", r.id);
      }
    });

    return { pruned: toDelete.length };
  }

  /**
   * Active unmerged non-base leaf tips for `appId`: versions not referenced as `parent_id` or `parent2_id`
   * by any other non-base version of `appId`. Sorted deterministically by `id`.
   */
  activeTips(appId: AppId): AppVersionRecord[] {
    const rows = this.ctx.db.all<AppVersionRow>(
      "SELECT * FROM app_versions WHERE app_id = ? AND is_base = 0",
      appId,
    );
    if (rows.length <= 1) return rows.map(versionFromRow);
    const hasChild = new Set<string>();
    for (const r of rows) {
      if (r.parent_id) hasChild.add(r.parent_id);
      if (r.parent2_id) hasChild.add(r.parent2_id);
    }
    return rows
      .filter((r) => !hasChild.has(r.id))
      .map(versionFromRow)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Find the Lowest Common Ancestor of two versions in `app_versions`.
   * Returns `undefined` when they share no common ancestor in the local DAG.
   */
  findLca(appId: AppId, aId: AppVersionId, bId: AppVersionId): AppVersionRecord | undefined {
    const rows = this.ctx.db.all<AppVersionRow>("SELECT * FROM app_versions WHERE app_id = ?", appId);
    const byId = new Map(rows.map((r) => [r.id, versionFromRow(r)]));
    const ancestorsA = new Set<string>();
    const queueA: string[] = [aId];
    while (queueA.length > 0) {
      const cur = queueA.shift()!;
      if (ancestorsA.has(cur)) continue;
      ancestorsA.add(cur);
      const v = byId.get(cur);
      if (v?.parentId) queueA.push(v.parentId);
      if (v?.parent2Id) queueA.push(v.parent2Id);
    }
    const visitedB = new Set<string>();
    const queueB: string[] = [bId];
    while (queueB.length > 0) {
      const cur = queueB.shift()!;
      if (visitedB.has(cur)) continue;
      visitedB.add(cur);
      if (ancestorsA.has(cur)) return byId.get(cur);
      const v = byId.get(cur);
      if (v?.parentId) queueB.push(v.parentId);
      if (v?.parent2Id) queueB.push(v.parent2Id);
    }
    return undefined;
  }

  /**
   * When sync brings a second unmerged tip in `app_versions`, align any older `origin`
   * to the newer release and run `merge(lca, tipA, tipB)` into a deterministic merge
   * version so offline edits on two computers converge identically without losing work
   * or mismatching `origin`.
   */
  reconcileTips(appId: AppId, answersRepo?: ConflictAnswersRepository): AppVersionRecord | undefined {
    const app = this.get(appId);
    if (!app) return undefined;
    let lastMerged: AppVersionRecord | undefined;

    for (let guard = 0; guard < 16; guard++) {
      const tips = this.activeTips(appId);
      if (tips.length < 2) break;
      const tipA = tips[0]!;
      const tipB = tips[1]!;
      const loadedA = this.getVersion(tipA.id);
      const loadedB = this.getVersion(tipB.id);
      if (!loadedA || !loadedB) break;

      let docA = loadedA.doc;
      let docB = loadedB.doc;

      // Align older `origin` to newer release when tips diverged across a company update.
      let mergedOrigin: AppOrigin | null = tipA.origin ?? tipB.origin;
      if (tipA.origin && tipB.origin && tipA.origin.hubAppId === tipB.origin.hubAppId && tipA.origin.release !== tipB.origin.release) {
        const aNewer = tipA.origin.release > tipB.origin.release;
        mergedOrigin = aNewer ? tipA.origin : tipB.origin;
        const olderOrigin = aNewer ? tipB.origin : tipA.origin;
        const olderBase = this.getBaseVersion(appId, olderOrigin.hubAppId, olderOrigin.release)?.doc;
        const newerBase = this.getBaseVersion(appId, mergedOrigin.hubAppId, mergedOrigin.release)?.doc;
        if (olderBase && newerBase) {
          if (aNewer) docB = merge(olderBase, docB, newerBase, { itemKind: "app", itemId: appId }).result;
          else docA = merge(olderBase, docA, newerBase, { itemKind: "app", itemId: appId }).result;
        }
      }

      const lcaVer = this.findLca(appId, tipA.id, tipB.id);
      const lcaDoc =
        (lcaVer ? this.getVersion(lcaVer.id)?.doc : undefined) ??
        (mergedOrigin ? this.getBaseVersion(appId, mergedOrigin.hubAppId, mergedOrigin.release)?.doc : undefined) ??
        createBlankApp({ id: appId, name: docA.name, homePageId: docA.homePageId });

      const remembered = answersRepo ? answersRepo.list({ itemKind: "app", itemId: appId }) : [];
      const locks = mergedOrigin ? this.getActiveLocksForHubApp(mergedOrigin.hubAppId) : [];
      const merged = merge(lcaDoc, docA, docB, { itemKind: "app", itemId: appId, locks, remembered });
      const sanitized = this.sanitizeCompanyAppDoc(
        app,
        { ...merged.result, revision: Math.max(docA.revision, docB.revision) + 1 },
        mergedOrigin,
      ).doc;
      const finalDoc = canonicalAppDoc(sanitized);
      const docHash = hashAppDoc(finalDoc);
      const mergeId = mergeVersionId(tipA.id, tipB.id, docHash);

      const deterministicAt = tipA.at >= tipB.at ? tipA.at : tipB.at;
      const existingMerge = this.ctx.db.get<AppVersionRow>("SELECT * FROM app_versions WHERE id = ?", mergeId);
      if (existingMerge) {
        if (app.headVersionId !== mergeId) {
          this.ctx.oplog.commit("apps", appId, "patch", {
            head_version_id: mergeId,
            origin_json: mergedOrigin ? JSON.stringify(mergedOrigin) : null,
            conflicts_json: JSON.stringify(merged.conflicts),
            updated_at: deterministicAt,
          });
        }
        lastMerged = versionFromRow(existingMerge);
        continue;
      }

      const committed = this.commitVersion({
        appId,
        doc: finalDoc,
        by: "me",
        words: "Combined edits from two devices",
        parentId: tipA.id,
        parent2Id: tipB.id,
        origin: mergedOrigin,
        conflicts: merged.conflicts,
        versionId: mergeId,
        at: deterministicAt,
      });
      lastMerged = committed.version;
    }
    return lastMerged;
  }

  private writeVersionRow(input: {
    id: AppVersionId;
    appId: AppId;
    parentId: AppVersionId | null;
    parent2Id: AppVersionId | null;
    at: string;
    by: AppVersionAuthor;
    words: string;
    origin: AppOrigin | null;
    doc: AppDoc;
    isBase: boolean;
  }): AppVersionRecord {
    const json = canonicalAppJson(input.doc);
    const docHash = hashAppDoc(input.doc);
    const storedDoc = encodeAppDocForRow(json);
    this.ctx.oplog.commit("app_versions", input.id, "upsert", {
      id: input.id,
      app_id: input.appId,
      parent_id: input.parentId,
      parent2_id: input.parent2Id,
      at: input.at,
      by: input.by,
      words: input.words,
      origin_json: input.origin ? JSON.stringify(input.origin) : null,
      doc_hash: docHash,
      doc_json: storedDoc,
      is_base: input.isBase ? 1 : 0,
    });
    return {
      id: input.id,
      appId: input.appId,
      parentId: input.parentId,
      parent2Id: input.parent2Id,
      at: input.at,
      by: input.by,
      words: input.words,
      origin: input.origin,
      docHash,
      isBase: input.isBase,
    };
  }
}

// ---------------------------------------------------------------------------
// Remembered Conflict Answers Repository (synced)
// ---------------------------------------------------------------------------

export class ConflictAnswersRepository {
  constructor(private readonly ctx: CoreContext) {}

  get(itemKind: SetupItemKind, itemId: string, field: string, theirsHash: string): ConflictAnswer | undefined {
    const id = conflictAnswerId(itemKind, itemId, field, theirsHash);
    const row = this.ctx.db.get<ConflictAnswerRow>("SELECT * FROM conflict_answers WHERE id = ?", id);
    return row ? answerFromRow(row) : undefined;
  }

  list(filter: { itemKind?: SetupItemKind; itemId?: string } = {}): ConflictAnswer[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.itemKind) { clauses.push("item_kind = ?"); params.push(filter.itemKind); }
    if (filter.itemId) { clauses.push("item_id = ?"); params.push(filter.itemId); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.ctx.db
      .all<ConflictAnswerRow>(`SELECT * FROM conflict_answers ${where} ORDER BY at DESC, id ASC`, ...params)
      .map(answerFromRow);
  }

  put(input: ConflictAnswer): ConflictAnswer {
    const parsed = ConflictAnswerSchema.parse({ ...input, at: input.at ?? nowOf(this.ctx) });
    const id = conflictAnswerId(parsed.itemKind, parsed.itemId, parsed.field, parsed.theirsHash);
    this.ctx.oplog.commit("conflict_answers", id, "upsert", {
      id,
      item_kind: parsed.itemKind,
      item_id: parsed.itemId,
      field: parsed.field,
      theirs_hash: parsed.theirsHash,
      answer_json: JSON.stringify(parsed.answer),
      at: parsed.at!,
    });
    return parsed;
  }

  delete(id: string): boolean {
    const existing = this.ctx.db.get<{ id: string }>("SELECT id FROM conflict_answers WHERE id = ?", id);
    if (!existing) return false;
    this.ctx.oplog.commit("conflict_answers", id, "delete", {});
    return true;
  }
}

// ---------------------------------------------------------------------------
// Company Setup Items Repository (synced)
// ---------------------------------------------------------------------------

export class SetupItemsRepository {
  constructor(private readonly ctx: CoreContext) {}

  list(filter: { kind?: SetupItemKind; state?: SetupItemState } = {}): SetupItemRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.kind) { clauses.push("kind = ?"); params.push(filter.kind); }
    if (filter.state) { clauses.push("state = ?"); params.push(filter.state); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.ctx.db
      .all<SetupItemRow>(`SELECT * FROM setup_items ${where} ORDER BY kind ASC, item_id ASC`, ...params)
      .map(setupItemFromRow);
  }

  get(kind: SetupItemKind, itemId: string): SetupItemRecord | undefined {
    const row = this.ctx.db.get<SetupItemRow>("SELECT * FROM setup_items WHERE id = ?", setupItemKey(kind, itemId));
    return row ? setupItemFromRow(row) : undefined;
  }

  upsert(input: {
    kind: SetupItemKind;
    itemId: string;
    base: unknown;
    release: number;
    state?: SetupItemState;
    conflicts?: readonly Conflict[];
  }): SetupItemRecord {
    const kind = SetupItemKindSchema.parse(input.kind);
    const id = setupItemKey(kind, input.itemId);
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("setup_items", id, "upsert", {
      id,
      kind,
      item_id: input.itemId,
      base_json: JSON.stringify(input.base ?? null),
      release: input.release,
      state: input.state ?? "on",
      conflict_json: JSON.stringify(input.conflicts ?? []),
      updated_at: now,
    });
    return this.get(kind, input.itemId)!;
  }

  setState(kind: SetupItemKind, itemId: string, state: SetupItemState, conflicts?: readonly Conflict[]): SetupItemRecord | undefined {
    const existing = this.get(kind, itemId);
    if (!existing) return undefined;
    const id = setupItemKey(kind, itemId);
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("setup_items", id, "patch", {
      state,
      ...(conflicts !== undefined ? { conflict_json: JSON.stringify(conflicts) } : {}),
      updated_at: now,
    });
    return this.get(kind, itemId);
  }

  /** Mark an item removed by the company (distinct from `removed_here`, so an admin rollback restores it cleanly). */
  markRemovedUpstream(kind: SetupItemKind, itemId: string, release: number): SetupItemRecord | undefined {
    const existing = this.get(kind, itemId);
    if (!existing) return undefined;
    const id = setupItemKey(kind, itemId);
    this.ctx.oplog.commit("setup_items", id, "patch", {
      state: "removed_upstream",
      release,
      conflict_json: "[]",
      updated_at: nowOf(this.ctx),
    });
    return this.get(kind, itemId);
  }
}
