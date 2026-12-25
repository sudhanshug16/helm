import {
  type AppDoc,
  AppDocSchema,
  type AppId,
  AppIdSchema,
  type StudioAskTurn,
  StudioAskTurnSchema,
  studioAskPage,
  studioAttachedIds,
  type StudioConnectionMetadata,
  StudioConnectionIdSchema,
  StudioConnectionMetadataSchema,
  type StudioHistoryEntry,
  StudioHistoryEntrySchema,
  type StudioSuggestAnchor,
  Timestamp,
} from "@helm/protocol";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { errorMessage, type Logger } from "../util/log";
import { type StudioMeshRecord, StudioMeshRecordSchema, studioHeadNewer } from "./mesh-sync";

/**
 * Pod-local store for Helm Studio Apps (`<dataDir>/studio`).
 *
 * Deliberately outside the Git-backed automation workspace (`<dataDir>/workspace`),
 * its `-X ours` Hub pull and `publishToShared`. The draft and published copy are
 * mirrored to mesh peers (see `mesh-sync.ts`); everything else stays on this pod.
 * It holds App documents, their draft revision snapshots, the local published
 * copy, history entries and cached connection metadata. It never holds rows,
 * action results or credentials.
 *
 * Layout:
 *   apps/<appId>/record.json          head: draft, published copy, history, Ask turns (commit point)
 *   apps/<appId>/revisions/<n>.json   draft snapshot per revision (History / Undo)
 *   metadata/<connection>.json        last explicit field discovery for a connection
 *
 * Every write goes to a temp file, is fsynced and renamed over the target, so a
 * crash leaves either the old or the new file. A revision snapshot is written
 * before the head that points at it; snapshots newer than the head are ignored.
 * All methods are synchronous: each mutation is a critical section on helmd's
 * single JS thread, so callers re-check revisions after any `await` and then
 * commit through the guarded methods here.
 */

export const STUDIO_STORE_VERSION = 1 as const;
/** History entries kept per App (newest first). */
export const STUDIO_MAX_HISTORY = 500;
/** Draft snapshots kept per App; the published revision's snapshot is always kept. */
export const STUDIO_MAX_SNAPSHOTS = 500;
const MAX_ASK_TURNS = 200;

export function sameAnchor(a: StudioSuggestAnchor, b: StudioSuggestAnchor): boolean {
  if (a.kind === "app") return b.kind === "app";
  if (a.kind === "page") return b.kind === "page" && a.pageId === b.pageId;
  return b.kind === "component" && studioAttachedIds(a).join(",") === studioAttachedIds(b).join(",");
}

const AppRecordSchema = z.object({
  version: z.literal(STUDIO_STORE_VERSION),
  id: AppIdSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  draft: AppDocSchema,
  published: AppDocSchema.nullable(),
  publishedAt: Timestamp.nullable(),
  /** Newest first. */
  history: z.array(StudioHistoryEntrySchema),
  /** Oldest first. Apps saved before Ask have no turns. */
  turns: z.array(StudioAskTurnSchema).default([]),
});
export type StudioAppRecord = z.infer<typeof AppRecordSchema>;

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
  /** helmd data dir; the store lives in `<dataDir>/studio`. */
  dataDir: string;
  clock: () => Date;
  logger?: Logger;
  /**
   * A local change moved an App's head (create, save/restore, publish) or deleted
   * it. Not called for heads imported from the mesh.
   */
  onMutated?: (appId: AppId, change: "upsert" | "delete") => void;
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

export class StudioStore {
  readonly root: string;
  private readonly appsDir: string;
  private readonly metadataDir: string;
  private records?: Map<AppId, StudioAppRecord>;
  private readonly metadataCache = new Map<string, StudioMetadataCacheEntry | null>();

  constructor(private readonly opts: StudioStoreOptions) {
    this.root = join(opts.dataDir, "studio");
    this.appsDir = join(this.root, "apps");
    this.metadataDir = join(this.root, "metadata");
  }

  // ---------------------------------------------------------------------------
  // Apps
  // ---------------------------------------------------------------------------

  /** All Apps, most recently updated first (copies). */
  list(): StudioAppRecord[] {
    return [...this.load().values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)).map(clone);
  }

  get(appId: string): StudioAppRecord | undefined {
    const parsed = AppIdSchema.safeParse(appId);
    if (!parsed.success) return undefined;
    const record = this.load().get(parsed.data);
    return record ? clone(record) : undefined;
  }

  require(appId: string): StudioAppRecord {
    const record = this.get(appId);
    if (!record) throw new StudioNotFoundError(`App not found: ${appId}`);
    return record;
  }

  /** Store a new App whose draft is at revision 0. */
  create(doc: AppDoc): StudioAppRecord {
    const draft = AppDocSchema.parse(doc);
    if (draft.revision !== 0) throw new Error("A new App starts at revision 0.");
    const records = this.load();
    if (records.has(draft.id) || existsSync(this.appDir(draft.id))) throw new Error(`App ${draft.id} already exists.`);
    const at = this.now();
    const record: StudioAppRecord = {
      version: STUDIO_STORE_VERSION,
      id: draft.id,
      createdAt: at,
      updatedAt: at,
      draft,
      published: null,
      publishedAt: null,
      history: [{ revision: 0, kind: "create", at, summary: `Created "${draft.name}"` }],
      turns: [],
    };
    this.writeSnapshot(draft);
    this.writeRecord(record);
    this.mutated(record.id, "upsert");
    return clone(record);
  }

  /** Queue or update a turn without advancing the draft or affecting Undo. */
  putTurn(turn: StudioAskTurn): void {
    const record = this.requireLive(turn.appId);
    const index = record.turns.findIndex((t) => t.id === turn.id);
    if (index < 0) record.turns = [...record.turns, turn].slice(-MAX_ASK_TURNS);
    else record.turns[index] = turn;
    this.writeRecord(record);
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
    const current = this.requireLive(appId);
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
    const record: StudioAppRecord = {
      ...current,
      updatedAt: at,
      draft,
      history: [historyEntry, ...current.history].slice(0, STUDIO_MAX_HISTORY),
    };
    if (entry.turnId) {
      // The revision and its completed turn share one commit point. Only this
      // queue's own saves can advance the base of an already queued follow-up.
      const turn = record.turns.find((t) => t.id === entry.turnId);
      if (!turn || turn.status !== "running") throw new Error("Ask turn is no longer running.");
      const originalBase = turn.baseRevision;
      turn.baseRevision = baseRevision;
      turn.status = "applied";
      turn.revision = draft.revision;
      turn.updatedAt = at;
      turn.summary = historyEntry.summary;
      for (const next of record.turns) {
        if (next.status !== "queued") continue;
        if (next.baseRevision === baseRevision || (next.baseRevision === originalBase && sameAnchor(next.anchor, turn.anchor))) {
          next.baseRevision = draft.revision;
        }
      }
    }
    this.writeSnapshot(draft);
    this.writeRecord(record);
    // The save (including any Ask turn) has already committed. A problem
    // pruning old snapshots must not make the caller treat it as failed.
    try {
      this.pruneSnapshots(record);
    } catch (e) {
      this.opts.logger?.warn("studio: unable to prune snapshots", { area: "studio", appId, error: errorMessage(e) });
    }
    this.mutated(appId, "upsert");
    return clone(record);
  }

  /** Promote draft `revision` to the published copy, guarded by the current draft revision. */
  publish(appId: AppId, revision: number): StudioAppRecord {
    const current = this.requireLive(appId);
    if (current.draft.revision !== revision) {
      throw new StudioStaleError(current.draft.revision, `Draft is at revision ${current.draft.revision}; revision ${revision} cannot be published.`);
    }
    const at = this.now();
    const record: StudioAppRecord = {
      ...current,
      updatedAt: at,
      published: clone(current.draft),
      publishedAt: at,
      history: [{ revision, kind: "publish" as const, at, summary: `Published revision ${revision}` }, ...current.history].slice(0, STUDIO_MAX_HISTORY),
    };
    this.writeRecord(record);
    this.mutated(appId, "upsert");
    return clone(record);
  }

  /** Stored content of a draft revision (never newer than the current draft). */
  revision(appId: AppId, revision: number): AppDoc | undefined {
    const record = this.load().get(appId);
    if (!record || !Number.isSafeInteger(revision) || revision < 0 || revision > record.draft.revision) return undefined;
    if (revision === record.draft.revision) return clone(record.draft);
    const file = this.snapshotFile(appId, revision);
    if (!existsSync(file)) return undefined;
    try {
      const doc = AppDocSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      return doc.id === appId && doc.revision === revision ? doc : undefined;
    } catch (e) {
      this.opts.logger?.warn("studio: unreadable revision snapshot", { area: "studio", appId, revision, error: errorMessage(e) });
      return undefined;
    }
  }

  /** Remove an App with its snapshots, published copy and history. */
  delete(appId: string): boolean {
    const removed = this.remove(appId);
    if (removed) this.mutated(appId as AppId, "delete");
    return removed;
  }

  // ---------------------------------------------------------------------------
  // Mesh replication (head only: summary, draft, published copy)
  // ---------------------------------------------------------------------------

  /** The App's replicated head, or null when it does not exist. */
  exportMeshHead(appId: AppId): StudioMeshRecord | null {
    const record = this.get(appId);
    if (!record) return null;
    return StudioMeshRecordSchema.parse({
      kind: "app",
      appId: record.id,
      summary: {
        id: record.id,
        name: record.draft.name,
        ...(record.draft.description ? { description: record.draft.description } : {}),
        draftRevision: record.draft.revision,
        publishedRevision: record.published?.revision ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        publishedAt: record.publishedAt,
        hasUnpublishedChanges: record.published?.revision !== record.draft.revision,
      },
      draft: record.draft,
      published: record.published,
      updatedAt: record.updatedAt,
    });
  }

  /**
   * Apply a head replicated from another pod. Returns true when the local
   * store changed; re-importing the same (or an older) head is a no-op.
   * Local history gains one entry, Ask turns stay local, and nothing is re-published.
   */
  importMeshHead(input: StudioMeshRecord): boolean {
    const incoming = StudioMeshRecordSchema.parse(input);
    const local = this.load().get(incoming.appId);
    if (incoming.kind === "deleted") {
      if (!local || Date.parse(local.updatedAt) > Date.parse(incoming.updatedAt)) return false;
      return this.remove(incoming.appId);
    }
    const draft = incoming.draft;
    const published = incoming.published;
    if (draft.id !== incoming.appId || (published && published.id !== incoming.appId)) return false;
    const head = { updatedAt: incoming.updatedAt, draftRevision: draft.revision, publishedRevision: published?.revision ?? null };
    if (local) {
      const mine = { updatedAt: local.updatedAt, draftRevision: local.draft.revision, publishedRevision: local.published?.revision ?? null };
      if (!studioHeadNewer(head, mine)) return false;
    }
    const at = incoming.updatedAt;
    const entry: StudioHistoryEntry = { revision: draft.revision, kind: local ? "save" : "create", at, summary: "Synced from another pod" };
    const history = local
      ? local.draft.revision === draft.revision && JSON.stringify(local.draft) === JSON.stringify(draft) ? local.history : [entry, ...local.history]
      : [entry];
    const publishedAt = published ? incoming.summary.publishedAt ?? at : null;
    const record: StudioAppRecord = {
      version: STUDIO_STORE_VERSION,
      id: incoming.appId,
      createdAt: local?.createdAt ?? incoming.summary.createdAt,
      updatedAt: at,
      draft,
      published,
      publishedAt,
      history: history.slice(0, STUDIO_MAX_HISTORY),
      turns: local?.turns ?? [],
    };
    // Snapshots first, then the head that points at them (same order as local commits).
    this.writeSnapshot(draft);
    if (published && published.revision !== draft.revision) this.writeSnapshot(published);
    this.writeRecord(record);
    return true;
  }

  private mutated(appId: AppId, change: "upsert" | "delete"): void {
    try {
      this.opts.onMutated?.(appId, change);
    } catch (e) {
      // The local commit already happened; replication catches up on the next reconcile.
      this.opts.logger?.warn("studio: mesh publish failed", { area: "studio", appId, error: errorMessage(e) });
    }
  }

  private remove(appId: string): boolean {
    const parsed = AppIdSchema.safeParse(appId);
    if (!parsed.success) return false;
    const records = this.load();
    const existed = records.delete(parsed.data);
    const dir = this.appDir(parsed.data);
    if (existsSync(dir)) {
      // Rename first so a half-finished delete never looks like a live App.
      const trash = join(this.appsDir, `.deleted-${parsed.data}-${crypto.randomUUID()}`);
      renameSync(dir, trash);
      rmSync(trash, { recursive: true, force: true });
      return true;
    }
    return existed;
  }

  // ---------------------------------------------------------------------------
  // Connection metadata cache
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

  private appDir(appId: AppId): string {
    return join(this.appsDir, appId);
  }

  private snapshotFile(appId: AppId, revision: number): string {
    return join(this.appDir(appId), "revisions", `${revision}.json`);
  }

  private requireLive(appId: AppId): StudioAppRecord {
    const record = this.load().get(appId);
    if (!record) throw new StudioNotFoundError(`App not found: ${appId}`);
    return clone(record);
  }

  private writeSnapshot(doc: AppDoc): void {
    writeJsonAtomic(this.snapshotFile(doc.id, doc.revision), doc);
  }

  private writeRecord(record: StudioAppRecord): void {
    const parsed = AppRecordSchema.parse(record);
    writeJsonAtomic(join(this.appDir(parsed.id), "record.json"), parsed);
    this.load().set(parsed.id, parsed);
  }

  private pruneSnapshots(record: StudioAppRecord): void {
    const dir = join(this.appDir(record.id), "revisions");
    let revisions: number[];
    try {
      revisions = readdirSync(dir)
        .map((name) => /^(\d+)\.json$/.exec(name)?.[1])
        .filter((n): n is string => n !== undefined)
        .map(Number)
        .sort((a, b) => a - b);
    } catch {
      return;
    }
    const excess = revisions.length - STUDIO_MAX_SNAPSHOTS;
    if (excess <= 0) return;
    const keep = new Set([record.draft.revision, ...(record.published ? [record.published.revision] : [])]);
    let removed = 0;
    for (const revision of revisions) {
      if (removed >= excess) break;
      if (keep.has(revision)) continue;
      rmSync(join(dir, `${revision}.json`), { force: true });
      removed++;
    }
  }

  private load(): Map<AppId, StudioAppRecord> {
    if (this.records) return this.records;
    const records = new Map<AppId, StudioAppRecord>();
    this.records = records;
    if (!existsSync(this.appsDir)) return records;
    for (const name of readdirSync(this.appsDir)) {
      const path = join(this.appsDir, name);
      if (name.startsWith(".deleted-")) {
        rmSync(path, { recursive: true, force: true });
        continue;
      }
      const id = AppIdSchema.safeParse(name);
      if (!id.success) continue;
      const file = join(path, "record.json");
      if (!existsSync(file)) continue;
      try {
        const record = AppRecordSchema.parse(JSON.parse(readFileSync(file, "utf8")));
        if (record.id !== id.data || record.draft.id !== id.data) throw new Error("record id does not match its directory");
        records.set(record.id, record);
      } catch (e) {
        // Leave the file for inspection; a corrupt App never breaks the others.
        this.opts.logger?.warn("studio: skipping unreadable App record", { area: "studio", appId: name, error: errorMessage(e) });
      }
    }
    // Interrupted model calls cannot be resumed safely. Applied turns were
    // committed atomically with their drafts and must never be run again.
    for (const record of records.values()) {
      // Older turns stored only the edit target. Recover the original page
      // from the saved revision when that component has since been removed.
      for (const turn of record.turns) {
        if (turn.pageId || turn.anchor.kind === "app") continue;
        turn.pageId = studioAskPage(record.draft, turn.anchor);
        if (!turn.pageId) {
          const original = this.revision(record.id, turn.baseRevision);
          if (original) turn.pageId = studioAskPage(original, turn.anchor);
        }
      }
      const interrupted = record.turns.filter((t) => t.status === "queued" || t.status === "running");
      if (!interrupted.length) continue;
      for (const turn of interrupted) {
        turn.status = "failed";
        turn.error = "Helm restarted before this edit finished. Send it again to retry.";
        turn.updatedAt = this.now();
      }
      this.writeRecord(record);
    }
    return records;
  }
}
