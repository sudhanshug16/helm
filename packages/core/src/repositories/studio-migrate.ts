import {
  deterministicId,
  type AppDoc,
  type AppId,
  AppIdSchema,
  type AppVersionId,
  fromLegacyStudioDoc,
  sha256Hex,
  type ThreadId,
} from "@helm/protocol";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { HelmCore } from "../core";
import { getLocalMeta, setLocalMeta } from "./settings";

const STUDIO_MIGRATED_META = "studio_migrated_v1";
const STUDIO_MESH_PREFIX = "studio.mesh.";

interface LegacyHistoryEntry {
  revision: number;
  kind: "create" | "save" | "restore" | "publish";
  at: string;
  restoredFrom?: number;
  summary?: string;
}

interface LegacyAskTurn {
  id?: string;
  prompt?: string;
  status?: string;
  summary?: string;
  error?: string;
  createdAt?: string;
  finishedAt?: string;
  anchor?: { kind?: string; pageId?: string; componentId?: string };
}

interface LegacyStudioRecord {
  version?: number;
  id: string;
  createdAt: string;
  updatedAt: string;
  draft: unknown;
  published?: unknown | null;
  publishedAt?: string | null;
  history?: LegacyHistoryEntry[];
  turns?: LegacyAskTurn[];
}

export interface UnconvertedMigrationItem {
  id: string;
  name: string;
  kind: "studio_app" | "scripted_page" | "automation";
  reason: string;
  backupPath?: string;
}

export interface StudioMigrationResult {
  alreadyDone: boolean;
  migratedAppIds: AppId[];
  skippedAppIds: string[];
  revisionsMigrated: number;
  turnsMigrated: number;
  backupDir: string | null;
  unconverted: UnconvertedMigrationItem[];
  errors: { appId: string; message: string }[];
}

/**
 * One-time, non-destructive migration of legacy Studio apps (`<dataDir>/studio/`
 * and SQLite `studio.mesh.*` settings) into the unified `apps` + `app_versions`
 * tables, converting legacy Ask turns into real chat thread messages.
 *
 * - Converts every draft, published copy, and revision snapshot through
 *   `fromLegacyStudioDoc` (lossless: keeps pages, parts, queries, definitions,
 *   history timestamps and summaries).
 * - Preserves old files intact by moving `<dataDir>/studio` to
 *   `<dataDir>/studio-before-apps` (never deletes them).
 * - Anything that cannot be converted stays readable in `studio-before-apps`
 *   and is named in `unconverted`.
 * - Idempotent: records `studio_migrated_v1` in `local_meta` and skips any app
 *   already present in `apps`.
 */
export function migrateLegacyStudioData(core: HelmCore, dataDir: string): StudioMigrationResult {
  const doneRaw = getLocalMeta({ db: core.db }, STUDIO_MIGRATED_META);
  if (doneRaw) {
    try {
      const prev = JSON.parse(doneRaw) as {
        migratedAppIds?: AppId[];
        revisionsMigrated?: number;
        turnsMigrated?: number;
        backupDir?: string | null;
        unconverted?: UnconvertedMigrationItem[];
      };
      return {
        alreadyDone: true,
        migratedAppIds: prev.migratedAppIds ?? [],
        skippedAppIds: [],
        revisionsMigrated: prev.revisionsMigrated ?? 0,
        turnsMigrated: prev.turnsMigrated ?? 0,
        backupDir: prev.backupDir ?? null,
        unconverted: prev.unconverted ?? [],
        errors: [],
      };
    } catch {
      // Fall through if marker was malformed.
    }
  }

  const studioDir = join(dataDir, "studio");
  const appsDir = join(studioDir, "apps");
  const backupDirPath = join(dataDir, "studio-before-apps");
  const migratedAppIds: AppId[] = [];
  const skippedAppIds: string[] = [];
  const unconverted: UnconvertedMigrationItem[] = [];
  const errors: { appId: string; message: string }[] = [];
  let revisionsMigrated = 0;
  let turnsMigrated = 0;

  const importOne = (record: LegacyStudioRecord, revisionsDir?: string, sourcePath?: string) => {
    const parsedId = AppIdSchema.safeParse(record.id);
    if (!parsedId.success) {
      const msg = "Invalid app id.";
      errors.push({ appId: String(record.id), message: msg });
      unconverted.push({
        id: String(record.id),
        name: String((record.draft as { name?: unknown } | undefined)?.name ?? record.id),
        kind: "studio_app",
        reason: msg,
        ...(sourcePath ? { backupPath: sourcePath } : {}),
      });
      return;
    }
    const appId = parsedId.data;
    if (core.apps.get(appId, { includeDeleted: true })) {
      skippedAppIds.push(appId);
      return;
    }

    const draft = fromLegacyStudioDoc(record.draft);
    const published = record.published ? fromLegacyStudioDoc(record.published) : null;
    const historyByRev = new Map<number, LegacyHistoryEntry>();
    for (const h of record.history ?? []) {
      if (h.kind !== "publish" && !historyByRev.has(h.revision)) historyByRev.set(h.revision, h);
    }

    // Collect revision snapshots on disk (sorted ascending), plus current draft.
    const snapshots = new Map<number, AppDoc>();
    if (revisionsDir && existsSync(revisionsDir)) {
      const files = readdirSync(revisionsDir)
        .map((name) => ({ name, rev: /^(\d+)\.json$/.exec(name)?.[1] }))
        .filter((f): f is { name: string; rev: string } => f.rev !== undefined)
        .map((f) => ({ path: join(revisionsDir, f.name), rev: Number(f.rev) }))
        .filter((f) => f.rev <= draft.revision)
        .sort((a, b) => a.rev - b.rev);
      for (const f of files) {
        try {
          const doc = fromLegacyStudioDoc(JSON.parse(readFileSync(f.path, "utf8")));
          if (doc.id === appId) snapshots.set(f.rev, doc);
        } catch {
          // Ignore corrupt intermediate snapshot; draft itself is authoritative.
        }
      }
    }
    snapshots.set(draft.revision, draft);
    if (published && !snapshots.has(published.revision)) {
      snapshots.set(published.revision, published);
    }

    const orderedRevs = [...snapshots.keys()].sort((a, b) => a - b);
    let publishedVersionId: AppVersionId | undefined;
    let lastVersionId: AppVersionId | null = null;

    for (let i = 0; i < orderedRevs.length; i++) {
      const rev = orderedRevs[i]!;
      const doc = snapshots.get(rev)!;
      const hist = historyByRev.get(rev);
      const at = hist?.at ?? (i === 0 ? record.createdAt : record.updatedAt);
      const words = hist?.summary ?? (i === 0 ? `Created "${doc.name}"` : `Revision ${rev}`);
      const detVerId = `ver_mig_${sha256Hex(`${appId}|${rev}`).slice(0, 24)}` as AppVersionId;

      if (i === 0) {
        const created = core.apps.create({
          doc,
          words,
          at,
          by: "me",
          publish: published !== null && published.revision === rev,
        });
        lastVersionId = created.version.id;
      } else {
        const committed = core.apps.commitVersion({
          appId,
          doc,
          by: "me",
          words,
          parentId: lastVersionId,
          versionId: detVerId,
          at,
          publish: published !== null && published.revision === rev,
          skipPrune: true,
        });
        lastVersionId = committed.version.id;
      }
      revisionsMigrated++;
      if (published !== null && published.revision === rev) {
        publishedVersionId = lastVersionId;
      }
    }

    if (published && !publishedVersionId && lastVersionId) {
      core.apps.publish(appId, lastVersionId);
    }

    // Convert legacy Ask turns into real chat thread messages on the deterministic app page thread.
    if (Array.isArray(record.turns) && record.turns.length > 0) {
      const defaultRoleId = core.getDefaultRoleId();
      if (defaultRoleId) {
        for (const turn of record.turns) {
          if (!turn || typeof turn.prompt !== "string" || !turn.prompt.trim()) continue;
          const pageId =
            turn.anchor?.pageId && Object.prototype.hasOwnProperty.call(draft.pages, turn.anchor.pageId)
              ? turn.anchor.pageId
              : draft.homePageId;
          const pageName = draft.pages[pageId as keyof typeof draft.pages]?.name ?? "Home";
          const threadId = deterministicId("thread", `app:${appId}:page:${pageId}`) as ThreadId;
          if (!core.getThread(threadId)) {
            core.createThread({
              id: threadId,
              title: `${draft.name} · ${pageName}`,
              kind: "side_chat",
            });
          }
          core.replyToThread(threadId, {
            authorType: "owner",
            authorId: "owner",
            content: turn.prompt.trim(),
            ...(turn.createdAt ? { createdAt: turn.createdAt } : {}),
          });
          const reply = turn.summary?.trim() || (turn.error ? `Couldn't apply change: ${turn.error}` : undefined);
          if (reply) {
            core.replyToThread(threadId, {
              authorType: "agent",
              authorId: defaultRoleId,
              content: reply,
              ...(turn.finishedAt ? { createdAt: turn.finishedAt } : {}),
            });
          }
          turnsMigrated++;
        }
      } else {
        setLocalMeta({ db: core.db }, `studio_legacy_turns:${appId}`, JSON.stringify(record.turns));
      }
    }

    core.apps.pruneVersions(appId);
    migratedAppIds.push(appId);
  };

  // 1. Import from `<dataDir>/studio/apps/<appId>/record.json`
  if (existsSync(appsDir)) {
    for (const entry of readdirSync(appsDir).sort()) {
      if (entry.startsWith(".deleted-")) continue;
      const appDir = join(appsDir, entry);
      const recordFile = join(appDir, "record.json");
      if (!existsSync(recordFile)) continue;
      const backupRecordPath = join(backupDirPath, "apps", entry, "record.json");
      try {
        const raw = JSON.parse(readFileSync(recordFile, "utf8")) as LegacyStudioRecord;
        importOne(raw, join(appDir, "revisions"), backupRecordPath);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push({ appId: entry, message: msg });
        unconverted.push({
          id: entry,
          name: entry,
          kind: "studio_app",
          reason: `Could not read old Studio app (${msg})`,
          backupPath: backupRecordPath,
        });
      }
    }
  }

  // 2. Import any apps present only in SQLite `studio.mesh.*` settings
  const meshSettings = core.settings.list(STUDIO_MESH_PREFIX);
  for (const [key, value] of Object.entries(meshSettings)) {
    if (!value || typeof value !== "object") continue;
    const rec = value as {
      kind?: unknown;
      appId?: unknown;
      draft?: unknown;
      published?: unknown;
      summary?: { createdAt?: string; publishedAt?: string | null; name?: string };
      updatedAt?: string;
    };
    if (rec.kind !== "app" || typeof rec.appId !== "string" || !rec.draft) continue;
    const appId = rec.appId;
    if (core.apps.get(appId, { includeDeleted: true })) continue;
    try {
      importOne({
        id: appId,
        createdAt: rec.summary?.createdAt ?? rec.updatedAt ?? core.clock().toISOString(),
        updatedAt: rec.updatedAt ?? core.clock().toISOString(),
        draft: rec.draft,
        published: rec.published ?? null,
        publishedAt: rec.summary?.publishedAt ?? null,
        history: [],
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const id = key.slice(STUDIO_MESH_PREFIX.length);
      errors.push({ appId: id, message: msg });
      unconverted.push({
        id,
        name: rec.summary?.name ?? id,
        kind: "studio_app",
        reason: `Could not convert synced Studio app (${msg})`,
      });
    }
  }

  // 3. Keep old files intact in `<dataDir>/studio-before-apps`
  let backupDir: string | null = null;
  if (existsSync(studioDir)) {
    if (!existsSync(backupDirPath)) {
      renameSync(studioDir, backupDirPath);
      backupDir = backupDirPath;
    } else {
      backupDir = backupDirPath;
    }
  }

  setLocalMeta(
    { db: core.db },
    STUDIO_MIGRATED_META,
    JSON.stringify({
      at: core.clock().toISOString(),
      migratedAppIds,
      revisionsMigrated,
      turnsMigrated,
      backupDir,
      unconverted,
    }),
  );

  return {
    alreadyDone: false,
    migratedAppIds,
    skippedAppIds,
    revisionsMigrated,
    turnsMigrated,
    backupDir,
    unconverted,
    errors,
  };
}
