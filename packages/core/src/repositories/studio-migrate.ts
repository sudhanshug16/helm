import {
  DEFAULT_MAIN_AGENT_ID,
  deterministicId,
  fromLegacyStudioDoc,
  hashAppDoc,
  sha256Hex,
  type AppDoc,
  type AppId,
  AppIdSchema,
  type AppVersionId,
  type MessageId,
  type ThreadId,
} from "@helm/protocol";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { HelmCore } from "../core";
import { APP_MAX_VERSIONS } from "./apps";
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
  at?: string;
  prompt?: string;
  status?: string;
  summary?: string;
  reply?: string;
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

interface ExpectedAppVerification {
  appId: AppId;
  expectedDraftHash: string;
  expectedMinVersions: number;
  expectedMessages: { threadId: ThreadId; messageId: MessageId; content: string }[];
}

/**
 * One-time, atomic, crash-safe, non-destructive migration of legacy Studio apps
 * (`<dataDir>/studio/` and SQLite `studio.mesh.*` settings) into the unified
 * `apps` + `app_versions` tables, converting legacy Ask turns into real chat
 * thread messages on each app page's canonical thread.
 *
 * - Runs each app whole inside a single SQLite transaction (all revisions,
 *   published pointer, and Ask turns), so a crash at any point either commits
 *   the whole app or none of it.
 * - Repeatable after a crash at any point (including between moving the old
 *   folder and writing the finished marker, or recovering a partially-migrated
 *   app left behind by an older build).
 * - Writes `studio_migrated_v1` ONLY after every migrated record is read back
 *   from SQLite and verified equal.
 * - Keeps the old folder intact beside in `<dataDir>/studio-before-apps`
 *   (never deletes old files).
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
  const backupDirPath = join(dataDir, "studio-before-apps");
  // If a prior run crashed after renaming `studio` -> `studio-before-apps` and before setting
  // the finished marker, resume cleanly from `studio-before-apps`.
  const sourceStudioDir = existsSync(studioDir) ? studioDir : existsSync(backupDirPath) ? backupDirPath : null;
  const appsDir = sourceStudioDir ? join(sourceStudioDir, "apps") : null;

  const migratedAppIds: AppId[] = [];
  const skippedAppIds: string[] = [];
  const unconverted: UnconvertedMigrationItem[] = [];
  const errors: { appId: string; message: string }[] = [];
  const verifications: ExpectedAppVerification[] = [];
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
    const draft = fromLegacyStudioDoc(record.draft);
    const published = record.published ? fromLegacyStudioDoc(record.published) : null;
    const historyByRev = new Map<number, LegacyHistoryEntry>();
    for (const h of record.history ?? []) {
      if (h.kind !== "publish" && !historyByRev.has(h.revision)) historyByRev.set(h.revision, h);
    }

    // Collect revision snapshots on disk (sorted ascending), plus current draft and published copy.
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
    const expectedDraftHash = hashAppDoc(draft);
    const expectedMinVersions = Math.min(orderedRevs.length, APP_MAX_VERSIONS);
    const expectedMessages: { threadId: ThreadId; messageId: MessageId; content: string }[] = [];

    // Pre-build deterministic Ask turn messages so we can write and verify them idempotently.
    const preparedTurns: {
      threadId: ThreadId;
      threadTitle: string;
      userMsgId: MessageId;
      userContent: string;
      userAt?: string;
      replyMsgId?: MessageId;
      replyContent?: string;
      replyAt?: string;
    }[] = [];

    if (Array.isArray(record.turns) && record.turns.length > 0) {
      for (let idx = 0; idx < record.turns.length; idx++) {
        const turn = record.turns[idx];
        if (!turn || typeof turn.prompt !== "string" || !turn.prompt.trim()) continue;
        const pageId =
          turn.anchor?.pageId && Object.prototype.hasOwnProperty.call(draft.pages, turn.anchor.pageId)
            ? turn.anchor.pageId
            : draft.homePageId;
        const pageName = draft.pages[pageId as keyof typeof draft.pages]?.name ?? "Home";
        const threadId = deterministicId("thread", `app:${appId}:page:${pageId}`) as ThreadId;
        const turnKey = `${appId}|${idx}|${turn.id ?? ""}`;
        const userMsgId = deterministicId("message", `studio-turn:${turnKey}:owner`) as MessageId;
        const userContent = turn.prompt.trim();
        const userAt = turn.createdAt ?? turn.at;
        const replyContent =
          turn.summary?.trim() ||
          turn.reply?.trim() ||
          (turn.error ? `Couldn't apply change: ${turn.error}` : undefined);
        const replyMsgId = replyContent
          ? (deterministicId("message", `studio-turn:${turnKey}:agent`) as MessageId)
          : undefined;
        const replyAt = turn.finishedAt ?? turn.at ?? userAt;

        preparedTurns.push({
          threadId,
          threadTitle: `${draft.name} · ${pageName}`,
          userMsgId,
          userContent,
          ...(userAt ? { userAt } : {}),
          ...(replyMsgId && replyContent ? { replyMsgId, replyContent, ...(replyAt ? { replyAt } : {}) } : {}),
        });

        expectedMessages.push({ threadId, messageId: userMsgId, content: userContent });
        if (replyMsgId && replyContent) {
          expectedMessages.push({ threadId, messageId: replyMsgId, content: replyContent });
        }
      }
    }

    // Check if the app is already completely migrated and equal.
    const existingApp = core.apps.get(appId, { includeDeleted: true });
    if (existingApp) {
      const existingDoc = core.apps.getDoc(appId);
      const existingVersions = core.apps.listVersions(appId, APP_MAX_VERSIONS);
      const allTurnsPresent = expectedMessages.every((m) => core.threads.getMessage(m.messageId)?.content === m.content);
      if (
        existingDoc &&
        hashAppDoc(existingDoc) === expectedDraftHash &&
        existingVersions.length >= expectedMinVersions &&
        allTurnsPresent
      ) {
        skippedAppIds.push(appId);
        verifications.push({ appId, expectedDraftHash, expectedMinVersions, expectedMessages });
        return;
      }
    }

    // Import the entire app (all revisions, published pointer, Ask turns, and pruning) in ONE atomic transaction.
    let appRevsAdded = 0;
    let appTurnsAdded = 0;

    core.db.tx(() => {
      const currentApp = core.apps.get(appId, { includeDeleted: true });
      const existingVersions = currentApp ? core.apps.listVersions(appId, APP_MAX_VERSIONS) : [];
      const existingById = new Set(existingVersions.map((v) => v.id));
      const existingByHash = new Map(existingVersions.map((v) => [v.docHash, v.id]));

      let publishedVersionId: AppVersionId | undefined = currentApp?.publishedVersionId ?? undefined;
      let lastVersionId: AppVersionId | null = currentApp?.headVersionId ?? null;
      let hasAppRow = Boolean(currentApp);

      for (let i = 0; i < orderedRevs.length; i++) {
        const rev = orderedRevs[i]!;
        const doc = snapshots.get(rev)!;
        const docHash = hashAppDoc(doc);
        const hist = historyByRev.get(rev);
        const at = hist?.at ?? (i === 0 ? record.createdAt : record.updatedAt);
        const words = hist?.summary ?? (i === 0 ? `Created "${doc.name}"` : `Revision ${rev}`);
        const detVerId = `ver_mig_${sha256Hex(`${appId}|${rev}`).slice(0, 24)}` as AppVersionId;
        const isLast = i === orderedRevs.length - 1;

        if (!hasAppRow) {
          const created = core.apps.create({
            doc,
            words,
            at,
            by: "me",
            versionId: detVerId,
            publish: published !== null && published.revision === rev,
          });
          lastVersionId = created.version.id;
          existingById.add(created.version.id);
          existingByHash.set(docHash, created.version.id);
          hasAppRow = true;
          appRevsAdded++;
        } else {
          const alreadyId = existingById.has(detVerId) ? detVerId : existingByHash.get(docHash);
          if (alreadyId && !isLast) {
            lastVersionId = alreadyId;
            if (published !== null && published.revision === rev && !publishedVersionId) {
              core.apps.publish(appId, alreadyId);
              publishedVersionId = alreadyId;
            }
            continue;
          }
          // If the head already matches this final snapshot, no need to re-commit.
          if (isLast && lastVersionId) {
            const headDoc = core.apps.getVersion(lastVersionId)?.doc;
            if (headDoc && hashAppDoc(headDoc) === docHash) {
              if (published !== null && published.revision === rev && !publishedVersionId) {
                core.apps.publish(appId, lastVersionId);
                publishedVersionId = lastVersionId;
              }
              continue;
            }
          }
          const committed = core.apps.commitVersion({
            appId,
            doc,
            by: "me",
            words,
            parentId: lastVersionId,
            versionId: existingById.has(detVerId) ? undefined : detVerId,
            at,
            publish: published !== null && published.revision === rev,
            skipPrune: true,
          });
          lastVersionId = committed.version.id;
          existingById.add(committed.version.id);
          existingByHash.set(docHash, committed.version.id);
          appRevsAdded++;
        }

        if (published !== null && published.revision === rev) {
          publishedVersionId = lastVersionId ?? undefined;
        }
      }

      if (published && !publishedVersionId && lastVersionId) {
        core.apps.publish(appId, lastVersionId);
      }

      // Convert legacy Ask turns into real chat messages on the app page's canonical thread.
      const agentAuthorId = core.getDefaultRoleId() ?? DEFAULT_MAIN_AGENT_ID;
      for (const turn of preparedTurns) {
        core.threads.ensureAppPageThread(turn.threadId, turn.threadTitle);
        let added = false;
        if (!core.threads.getMessage(turn.userMsgId)) {
          core.replyToThread(turn.threadId, {
            id: turn.userMsgId,
            authorType: "owner",
            authorId: "owner",
            content: turn.userContent,
            ...(turn.userAt ? { createdAt: turn.userAt } : {}),
          });
          added = true;
        }
        if (turn.replyMsgId && turn.replyContent && !core.threads.getMessage(turn.replyMsgId)) {
          core.replyToThread(turn.threadId, {
            id: turn.replyMsgId,
            authorType: "agent",
            authorId: agentAuthorId,
            content: turn.replyContent,
            ...(turn.replyAt ? { createdAt: turn.replyAt } : {}),
          });
          added = true;
        }
        if (added) appTurnsAdded++;
      }

      core.apps.pruneVersions(appId);
    });

    revisionsMigrated += appRevsAdded;
    turnsMigrated += appTurnsAdded;
    migratedAppIds.push(appId);
    verifications.push({ appId, expectedDraftHash, expectedMinVersions, expectedMessages });
  };

  // 1. Import from `<dataDir>/studio/apps/<appId>/record.json` (or `studio-before-apps` on crash resume)
  if (appsDir && existsSync(appsDir)) {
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
    if (verifications.some((v) => v.appId === appId)) continue;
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

  // 3. Read back every migrated record from SQLite and verify equality BEFORE moving the folder or writing the finished marker.
  for (const check of verifications) {
    const storedApp = core.apps.get(check.appId, { includeDeleted: true });
    const storedDoc = core.apps.getDoc(check.appId);
    if (!storedApp || !storedDoc || hashAppDoc(storedDoc) !== check.expectedDraftHash) {
      throw new Error(`Migration verification failed for app ${check.appId}: stored document did not match.`);
    }
    const storedVersions = core.apps.listVersions(check.appId, APP_MAX_VERSIONS);
    if (storedVersions.length < check.expectedMinVersions) {
      throw new Error(
        `Migration verification failed for app ${check.appId}: expected at least ${check.expectedMinVersions} versions, found ${storedVersions.length}.`,
      );
    }
    for (const msg of check.expectedMessages) {
      const storedMsg = core.threads.getMessage(msg.messageId);
      if (!storedMsg || storedMsg.threadId !== msg.threadId || storedMsg.content !== msg.content) {
        throw new Error(`Migration verification failed for app ${check.appId}: Ask turn message ${msg.messageId} missing or mismatched.`);
      }
    }
  }

  // 4. Keep old files intact beside in `<dataDir>/studio-before-apps` (never delete).
  let backupDir: string | null = null;
  if (existsSync(studioDir)) {
    if (!existsSync(backupDirPath)) {
      renameSync(studioDir, backupDirPath);
    }
    backupDir = existsSync(backupDirPath) ? backupDirPath : studioDir;
  } else if (existsSync(backupDirPath)) {
    backupDir = backupDirPath;
  }

  // 5. Write the finished marker only now that every record is verified in SQLite.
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
