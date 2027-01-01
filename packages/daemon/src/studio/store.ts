import { getLocalMeta, type HelmCore, migrateLegacyStudioData, setLocalMeta } from "@helm/core";
import {
  type AppDoc,
  AppDocSchema,
  type AppId,
  AppIdSchema,
  type StudioAskTurn,
  StudioAskTurnSchema,
  studioAskPage,
  type StudioAppSummary,
  studioAttachedIds,
  type StudioConnectionMetadata,
  StudioConnectionIdSchema,
  StudioConnectionMetadataSchema,
  type StudioHistoryEntry,
  StudioHistoryEntrySchema,
  type StudioSuggestAnchor,
} from "@helm/protocol";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { errorMessage, type Logger } from "../util/log";

/**
 * Compatibility store for Studio RPCs, backed by HelmCore's unified `apps`
 * and `app_versions` tables (migration 23).
 *
 * - Runs `migrateLegacyStudioData(core, dataDir)` once on first access so
 *   legacy `<dataDir>/studio/` folders and `studio.mesh.*` settings move into
 *   SQLite while preserving the original files in `<dataDir>/studio-before-apps/`.
 * - Sync across pods happens natively through Core's synced `apps` and
 *   `app_versions` tables (with deterministic two-tip merging).
 * - Pod-local Studio Ask turns and Studio-shaped history entries live in
 *   `local_meta`; connection metadata cache lives in `<dataDir>/app-metadata/`.
 * - Never persists rows, action results, or credentials.
 */

export const STUDIO_STORE_VERSION = 1 as const;
export const STUDIO_MAX_HISTORY = 500;
export const STUDIO_MAX_SNAPSHOTS = 500;
const MAX_ASK_TURNS = 200;

const TURNS_META_PREFIX = "studio_turns:";
const LEGACY_TURNS_META_PREFIX = "studio_legacy_turns:";
const HISTORY_META_PREFIX = "studio_history:";

export function sameAnchor(a: StudioSuggestAnchor, b: StudioSuggestAnchor): boolean {
  if (a.kind === "app") return b.kind === "app";
  if (a.kind === "page") return b.kind === "page" && a.pageId === b.pageId;
  return b.kind === "component" && studioAttachedIds(a).join(",") === studioAttachedIds(b).join(",");
}

export interface StudioAppRecord {
  version: typeof STUDIO_STORE_VERSION;
  id: AppId;
  createdAt: string;
  updatedAt: string;
  draft: AppDoc;
  published: AppDoc | null;
  publishedAt: string | null;
  /** Newest first. */
  history: StudioHistoryEntry[];
  /** Oldest first. */
  turns: StudioAskTurn[];
}

const MetadataCacheSchema = z.object({
  version: z.literal(STUDIO_STORE_VERSION),
  metadata: StudioConnectionMetadataSchema,
  resourceNames: z.array(z.string()).default([]),
});
export type StudioMetadataCacheEntry = { metadata: StudioConnectionMetadata; resourceNames: string[] };

/** A guarded write lost a race: the draft (or published copy) moved on. */
export class StudioStaleError extends Error {
  override readonly name = "StudioStaleError";
  constructor(readonly currentRevision: number, message: string) {
    super(message);
  }
}

export class StudioNotFoundError extends Error {
  override readonly name = "StudioNotFoundError";
}

export interface StudioStoreOptions {
  /** Unified core database (`apps`, `app_versions`, `local_meta`). */
  core: HelmCore;
  /** helmd data dir (legacy migration source + `<dataDir>/app-metadata`). */
  dataDir: string;
  clock: () => Date;
  logger?: Logger;
}

/** Atomically replace `file` with JSON (0600, fsynced, temp + rename). */
export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const clone = <T>(value: T): T => structuredClone(value);

export function summarize(record: StudioAppRecord): StudioAppSummary {
  return {
    id: record.id,
    name: record.draft.name,
    ...(record.draft.description ? { description: record.draft.description } : {}),
    draftRevision: record.draft.revision,
    publishedRevision: record.published?.revision ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    publishedAt: record.publishedAt,
    hasUnpublishedChanges: record.published?.revision !== record.draft.revision,
  };
}

export class StudioStore {
  readonly root: string;
  private readonly metadataDir: string;
  private initialized = false;
  private readonly metadataCache = new Map<string, StudioMetadataCacheEntry | null>();

  constructor(private readonly opts: StudioStoreOptions) {
    this.root = join(opts.dataDir, "app-metadata");
    this.metadataDir = this.root;
  }

  // ---------------------------------------------------------------------------
  // Apps (backed by core.apps + app_versions)
  // ---------------------------------------------------------------------------

  /** All Apps, most recently updated first (copies). */
  list(): StudioAppRecord[] {
    this.ensureInitialized();
    const out: StudioAppRecord[] = [];
    for (const app of this.opts.core.apps.list()) {
      const rec = this.buildRecord(app.id);
      if (rec) out.push(rec);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  get(appId: string): StudioAppRecord | undefined {
    this.ensureInitialized();
    const parsed = AppIdSchema.safeParse(appId);
    if (!parsed.success) return undefined;
    return this.buildRecord(parsed.data);
  }

  require(appId: string): StudioAppRecord {
    const record = this.get(appId);
    if (!record) throw new StudioNotFoundError(`App not found: ${appId}`);
    return record;
  }

  /** Store a new App whose draft is at revision 0. */
  create(doc: AppDoc): StudioAppRecord {
    this.ensureInitialized();
    const draft = AppDocSchema.parse(doc);
    if (draft.revision !== 0) throw new Error("A new App starts at revision 0.");
    if (this.opts.core.apps.get(draft.id)) throw new Error(`App ${draft.id} already exists.`);
    const at = this.now();
    const summary = `Created "${draft.name}"`;
    this.opts.core.apps.create({ doc: draft, words: summary, at, by: "me" });
    this.writeHistory(draft.id, [{ revision: 0, kind: "create", at, summary }]);
    this.writeTurns(draft.id, []);
    return this.require(draft.id);
  }

  /** Queue or update a turn without advancing the draft or affecting Undo. */
  putTurn(turn: StudioAskTurn): void {
    const record = this.require(turn.appId);
    const turns = [...record.turns];
    const index = turns.findIndex((t) => t.id === turn.id);
    if (index < 0) turns.push(turn);
    else turns[index] = turn;
    this.writeTurns(turn.appId, turns.slice(-MAX_ASK_TURNS));
  }

  /**
   * Commit `next` as the new draft, guarded by the revision it was made against.
   * `next.revision` must be `baseRevision + 1`.
   */
  commitDraft(
    appId: AppId,
    baseRevision: number,
    next: AppDoc,
    entry: { kind: "save" | "restore"; summary?: string; restoredFrom?: number; turnId?: string },
  ): StudioAppRecord {
    const current = this.require(appId);
    if (current.draft.revision !== baseRevision) {
      throw new StudioStaleError(current.draft.revision, `Draft is at revision ${current.draft.revision}; this change was made against ${baseRevision}.`);
    }
    const draft = AppDocSchema.parse(next);
    if (draft.id !== appId) throw new Error("An App's id never changes.");
    if (draft.revision !== baseRevision + 1) throw new Error(`Next draft must be revision ${baseRevision + 1}.`);
    const at = this.now();
    const historyEntry: StudioHistoryEntry = {
      revision: draft.revision,
      kind: entry.kind,
      at,
      ...(entry.restoredFrom !== undefined ? { restoredFrom: entry.restoredFrom } : {}),
      ...(entry.summary ? { summary: entry.summary.slice(0, 500) } : {}),
    };

    const turns = clone(current.turns);
    if (entry.turnId) {
      const turn = turns.find((t) => t.id === entry.turnId);
      if (!turn || turn.status !== "running") throw new Error("Ask turn is no longer running.");
      const originalBase = turn.baseRevision;
      turn.baseRevision = baseRevision;
      turn.status = "applied";
      turn.revision = draft.revision;
      turn.updatedAt = at;
      turn.summary = historyEntry.summary;
      for (const queued of turns) {
        if (queued.status !== "queued") continue;
        if (queued.baseRevision === baseRevision || (queued.baseRevision === originalBase && sameAnchor(queued.anchor, turn.anchor))) {
          queued.baseRevision = draft.revision;
        }
      }
    }

    this.opts.core.apps.commitVersion({
      appId,
      doc: draft,
      by: "me",
      words: historyEntry.summary ?? `Revision ${draft.revision}`,
      at,
    });
    this.writeHistory(appId, [historyEntry, ...current.history].slice(0, STUDIO_MAX_HISTORY));
    if (entry.turnId) this.writeTurns(appId, turns);
    return this.require(appId);
  }

  /** Promote draft `revision` to the published copy, guarded by the current draft revision. */
  publish(appId: AppId, revision: number): StudioAppRecord {
    const current = this.require(appId);
    if (current.draft.revision !== revision) {
      throw new StudioStaleError(current.draft.revision, `Draft is at revision ${current.draft.revision}; revision ${revision} cannot be published.`);
    }
    const at = this.now();
    this.opts.core.apps.publish(appId);
    this.writeHistory(
      appId,
      [{ revision, kind: "publish" as const, at, summary: `Published revision ${revision}` }, ...current.history].slice(0, STUDIO_MAX_HISTORY),
    );
    return this.require(appId);
  }

  /** Stored content of a draft revision (never newer than the current draft). */
  revision(appId: AppId, revision: number): AppDoc | undefined {
    this.ensureInitialized();
    const record = this.get(appId);
    if (!record || !Number.isSafeInteger(revision) || revision < 0 || revision > record.draft.revision) return undefined;
    if (revision === record.draft.revision) return clone(record.draft);
    const found = this.opts.core.apps.getVersionByRevision(appId, revision);
    return found ? clone(found.doc) : undefined;
  }

  /** Soft-delete an App (synced across pods). */
  delete(appId: string): boolean {
    this.ensureInitialized();
    const parsed = AppIdSchema.safeParse(appId);
    if (!parsed.success) return false;
    const deleted = this.opts.core.apps.delete(parsed.data);
    if (deleted) {
      this.opts.core.db.run("DELETE FROM local_meta WHERE key IN (?, ?, ?)", `${TURNS_META_PREFIX}${parsed.data}`, `${LEGACY_TURNS_META_PREFIX}${parsed.data}`, `${HISTORY_META_PREFIX}${parsed.data}`);
    }
    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Connection metadata cache (pod-local, never synced)
  // ---------------------------------------------------------------------------

  getMetadata(connection: string): StudioMetadataCacheEntry | undefined {
    if (!StudioConnectionIdSchema.safeParse(connection).success) return undefined;
    if (!this.metadataCache.has(connection)) {
      const file = join(this.metadataDir, `${connection}.json`);
      let entry: StudioMetadataCacheEntry | null = null;
      if (existsSync(file)) {
        try {
          const parsed = MetadataCacheSchema.parse(JSON.parse(readFileSync(file, "utf8")));
          if (parsed.metadata.connection === connection) entry = { metadata: parsed.metadata, resourceNames: parsed.resourceNames };
        } catch (e) {
          this.opts.logger?.warn("studio: ignoring unreadable metadata cache", { area: "studio", connection, error: errorMessage(e) });
        }
      }
      this.metadataCache.set(connection, entry);
    }
    const entry = this.metadataCache.get(connection);
    return entry ? clone(entry) : undefined;
  }

  putMetadata(entry: StudioMetadataCacheEntry): void {
    const metadata = StudioConnectionMetadataSchema.parse(entry.metadata);
    StudioConnectionIdSchema.parse(metadata.connection);
    const value = { metadata, resourceNames: [...new Set(entry.resourceNames)].sort() };
    writeJsonAtomic(join(this.metadataDir, `${metadata.connection}.json`), { version: STUDIO_STORE_VERSION, ...value });
    this.metadataCache.set(metadata.connection, clone(value));
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private now(): string {
    return this.opts.clock().toISOString();
  }

  private ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const res = migrateLegacyStudioData(this.opts.core, this.opts.dataDir);
      if (!res.alreadyDone && res.migratedAppIds.length > 0) {
        this.opts.logger?.info("studio: migrated legacy Studio apps into unified Apps store", {
          area: "studio",
          count: res.migratedAppIds.length,
          backupDir: res.backupDir,
        });
      }
      if (res.errors.length > 0) {
        this.opts.logger?.warn("studio: some legacy Studio records could not be migrated", {
          area: "studio",
          errors: res.errors,
        });
      }
    } catch (e) {
      this.opts.logger?.warn("studio: legacy data migration failed", { area: "studio", error: errorMessage(e) });
    }

    // Mark any queued/running Ask turns left over from before restart as failed.
    for (const app of this.opts.core.apps.list()) {
      const draft = this.opts.core.apps.getDoc(app.id);
      if (!draft) continue;
      const turns = this.readTurns(app.id);
      if (turns.length === 0) continue;
      let dirty = false;
      for (const turn of turns) {
        if (!turn.pageId && turn.anchor.kind !== "app") {
          turn.pageId = studioAskPage(draft, turn.anchor);
          if (!turn.pageId) {
            const original = this.opts.core.apps.getVersionByRevision(app.id, turn.baseRevision)?.doc;
            if (original) turn.pageId = studioAskPage(original, turn.anchor);
          }
          dirty = true;
        }
        if (turn.status === "queued" || turn.status === "running") {
          turn.status = "failed";
          turn.error = "Helm restarted before this edit finished. Send it again to retry.";
          turn.updatedAt = this.now();
          dirty = true;
        }
      }
      if (dirty) this.writeTurns(app.id, turns);
    }
  }

  private buildRecord(appId: AppId): StudioAppRecord | undefined {
    const app = this.opts.core.apps.get(appId);
    if (!app) return undefined;
    const draft = this.opts.core.apps.getDoc(appId);
    if (!draft) return undefined;
    const published = this.opts.core.apps.getPublishedDoc(appId) ?? null;
    const history = this.readHistory(appId, draft);
    const turns = this.readTurns(appId);
    return {
      version: STUDIO_STORE_VERSION,
      id: app.id,
      createdAt: app.createdAt,
      updatedAt: app.updatedAt,
      draft: clone(draft),
      published: published ? clone(published) : null,
      publishedAt: app.publishedAt,
      history,
      turns,
    };
  }

  private readHistory(appId: AppId, draft: AppDoc): StudioHistoryEntry[] {
    const raw = getLocalMeta({ db: this.opts.core.db }, `${HISTORY_META_PREFIX}${appId}`);
    if (raw) {
      try {
        const parsed = z.array(StudioHistoryEntrySchema).parse(JSON.parse(raw));
        // If head revision moved ahead (e.g. via sync or apps.edit), prepend derived entry.
        if (parsed[0] && parsed[0].revision >= draft.revision) return parsed;
      } catch {
        // Fall through to derive from app_versions.
      }
    }
    const versions = this.opts.core.apps.listVersions(appId, STUDIO_MAX_HISTORY);
    if (versions.length === 0) return [];
    return versions.map((v, idx) => {
      const loaded = this.opts.core.apps.getVersion(v.id);
      const rev = loaded?.doc.revision ?? Math.max(0, versions.length - 1 - idx);
      return {
        revision: rev,
        kind: idx === versions.length - 1 ? "create" as const : "save" as const,
        at: v.at,
        ...(v.words ? { summary: v.words } : {}),
      };
    });
  }

  private writeHistory(appId: AppId, history: StudioHistoryEntry[]): void {
    setLocalMeta({ db: this.opts.core.db }, `${HISTORY_META_PREFIX}${appId}`, JSON.stringify(history));
  }

  private readTurns(appId: AppId): StudioAskTurn[] {
    const raw =
      getLocalMeta({ db: this.opts.core.db }, `${TURNS_META_PREFIX}${appId}`) ??
      getLocalMeta({ db: this.opts.core.db }, `${LEGACY_TURNS_META_PREFIX}${appId}`);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const out: StudioAskTurn[] = [];
      for (const item of parsed) {
        const ok = StudioAskTurnSchema.safeParse(item);
        if (ok.success) out.push(ok.data);
      }
      return out;
    } catch {
      return [];
    }
  }

  private writeTurns(appId: AppId, turns: StudioAskTurn[]): void {
    setLocalMeta({ db: this.opts.core.db }, `${TURNS_META_PREFIX}${appId}`, JSON.stringify(turns));
  }
}
