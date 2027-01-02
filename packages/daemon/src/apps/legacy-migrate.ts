import {
  getLocalMeta,
  migrateLegacyStudioData,
  setLocalMeta,
  type HelmCore,
  type UnconvertedMigrationItem,
} from "@helm/core";
import {
  canonicalAppDoc,
  createBlankApp,
  hashAppDoc,
  HUB_SETTING_KEY,
  sha256Hex,
  staticCheckApp,
  type AppDoc,
  type AppId,
  type AppVersionId,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../util/log";

export const APPS_MIGRATION_REPORT_META = "apps_migration_report_v1";
export const SCRIPTED_MIGRATED_META = "apps_scripted_migrated_v2";

export interface AppsMigrationReport {
  at: string;
  studioApps: number;
  studioRevisions: number;
  studioTurns: number;
  scriptedPages: number;
  headlessAutomations: number;
  preservedSharedAutomations: number;
  migratedScriptedAppIds: AppId[];
  backupDir: string | null;
  unconverted: UnconvertedMigrationItem[];
}

interface LegacyScriptManifest {
  id?: string;
  name?: string;
  description?: string;
  kind?: "headless" | "ui";
  uiMode?: "structured" | "sandbox";
  entryFile?: string;
  uiEntryFile?: string;
  requiredMcps?: string[];
  mcpServers?: string[];
  updatedAt?: string;
  createdAt?: string;
}

export function deterministicScriptAppId(automationId: string): AppId {
  const hash = sha256Hex(`scripted-page:${automationId}`).slice(0, 12);
  return `app_scr${hash}` as AppId;
}

function deterministicScriptQueryId(automationId: string): QueryId {
  return `qry_scr${sha256Hex(`scripted-query:${automationId}`).slice(0, 12)}` as QueryId;
}

function deterministicScriptComponentId(automationId: string, kind: "code" | "blocks" | "table"): ComponentId {
  return `cmp_scr${sha256Hex(`scripted-cmp:${kind}:${automationId}`).slice(0, 12)}` as ComponentId;
}

function deterministicScriptPageId(automationId: string): PageId {
  return `pg_scr${sha256Hex(`scripted-page-home:${automationId}`).slice(0, 12)}` as PageId;
}

export function slugifyLegacyAppId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  if (base.length >= 2) return base;
  return `app-${sha256Hex(name).slice(0, 8)}`;
}

function normalizeSlotId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").slice(0, 48);
}

function isHubConfigured(core: HelmCore): boolean {
  const raw = core.settings.get<Record<string, unknown> | null>(HUB_SETTING_KEY, null);
  if (!raw || typeof raw !== "object") return false;
  if (raw.enabled === false) return false;
  return typeof raw.url === "string" && raw.url.trim().length > 0;
}

/** True when an existing `app_scr*` doc is an unmodified broken v1 migration (generic `[title, value]` table without inline code). */
function isUnmodifiedBrokenV1ScriptApp(doc: AppDoc, automationId: string): boolean {
  if (doc.revision > 1) return false;
  const oldTableCid = deterministicScriptComponentId(automationId, "table");
  const qid = deterministicScriptQueryId(automationId);
  const compIds = Object.keys(doc.components);
  if (compIds.length !== 1 || compIds[0] !== oldTableCid) return false;
  const comp = doc.components[oldTableCid];
  const q = doc.queries[qid];
  return (
    comp?.type === "table" &&
    q?.kind === "script" &&
    q.automationId === automationId &&
    !q.code
  );
}

function buildScriptedPageAppDoc(
  appId: AppId,
  manifest: Required<Pick<LegacyScriptManifest, "id" | "name">> & LegacyScriptManifest,
  dir: string,
): { ok: true; doc: AppDoc; declaredBindings: { slot: string; serverId: string }[] } | { ok: false; reason: string } {
  const entryFile = manifest.entryFile || "index.ts";
  const entryPath = join(dir, entryFile);
  if (!existsSync(entryPath)) {
    return { ok: false, reason: `Missing script entry file "${entryFile}".` };
  }

  let scriptSrc: string;
  try {
    scriptSrc = readFileSync(entryPath, "utf8");
  } catch (e) {
    return { ok: false, reason: `Could not read script entry file "${entryFile}" (${e instanceof Error ? e.message : String(e)}).` };
  }

  const homePageId = deterministicScriptPageId(manifest.id);
  const base = createBlankApp({
    id: appId,
    homePageId,
    name: manifest.name.slice(0, 120),
    description: (manifest.description ?? `Migrated from scripted page "${manifest.id}".`).slice(0, 500),
  });
  const page = base.pages[homePageId]!;

  // Declare connection slots for every MCP server referenced in `requiredMcps` and `mcpServers`.
  base.connections ??= {};
  const declaredBindings: { slot: string; serverId: string }[] = [];
  const rawSlots = [...new Set([...(manifest.requiredMcps ?? []), ...(manifest.mcpServers ?? [])])];
  for (const rawSlot of rawSlots) {
    const trimmed = rawSlot.trim();
    if (!trimmed) continue;
    const slot = normalizeSlotId(trimmed);
    if (/^[a-z0-9][a-z0-9_-]{0,47}$/.test(slot)) {
      base.connections[slot] = {
        name: trimmed,
        template: slot,
        why: `Used by ${manifest.name}.`,
      };
      declaredBindings.push({ slot, serverId: trimmed });
    }
  }

  const qid = deterministicScriptQueryId(manifest.id);
  base.queries[qid] = {
    kind: "script",
    pageId: homePageId,
    automationId: manifest.id,
    code: scriptSrc.slice(0, 190_000),
    entryFile,
  };

  const uiHtmlFile = manifest.uiEntryFile || "ui.html";
  const uiHtmlPath = join(dir, uiHtmlFile);
  const hasSandboxHtml = manifest.uiMode === "sandbox" && existsSync(uiHtmlPath);

  if (hasSandboxHtml) {
    const html = readFileSync(uiHtmlPath, "utf8");
    const cid = deterministicScriptComponentId(manifest.id, "code");
    base.components[cid] = {
      type: "code",
      title: manifest.name.slice(0, 120),
      html: html.slice(0, 190_000),
      sources: { initialData: qid },
      fallback: (manifest.description || `Migrated scripted view for ${manifest.name}.`).slice(0, 2000),
    };
    page.components.push(cid);
  } else {
    // Structured scripted page: render live blocks from `render(ctx)` / `onAction(action, payload, ctx)`.
    const blocksCid = deterministicScriptComponentId(manifest.id, "blocks");
    base.components[blocksCid] = {
      type: "blocks",
      title: manifest.name.slice(0, 120),
      query: qid,
      emptyText: (manifest.description || `Open "${manifest.name}" to see live data.`).slice(0, 200),
    };
    page.components.push(blocksCid);
  }

  const canonical = canonicalAppDoc(base);
  const check = staticCheckApp(canonical);
  if (!check.ok) {
    return { ok: false, reason: `App validation failed: ${check.issues.map((i) => i.message).join("; ")}` };
  }
  return { ok: true, doc: canonical, declaredBindings };
}

interface DiscoveredLegacyScript {
  id: string;
  name: string;
  entry: string;
  dir: string;
  scope: "personal" | "shared";
  autoRoot: string;
  manifest: LegacyScriptManifest;
}

function discoverLegacyAutomations(dataDir: string): {
  items: DiscoveredLegacyScript[];
  unconverted: UnconvertedMigrationItem[];
} {
  const workspaceAutoRoot = join(dataDir, "workspace", "automations");
  const directAutoRoot = join(dataDir, "automations");
  const candidateRoots = [workspaceAutoRoot, directAutoRoot];
  const items: DiscoveredLegacyScript[] = [];
  const unconverted: UnconvertedMigrationItem[] = [];
  const seenKeys = new Set<string>();

  for (const autoRoot of candidateRoots) {
    for (const scope of ["shared", "personal"] as const) {
      const root = join(autoRoot, scope);
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root).sort()) {
        if (entry.startsWith(".")) continue;
        const dir = join(root, entry);
        try {
          if (!statSync(dir).isDirectory()) continue;
        } catch {
          continue;
        }
        const manifestPath = join(dir, "automation.json");
        if (!existsSync(manifestPath)) continue;

        let manifest: LegacyScriptManifest;
        try {
          manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as LegacyScriptManifest;
        } catch (e) {
          unconverted.push({
            id: entry,
            name: entry,
            kind: "scripted_page",
            reason: `Could not read automation manifest (${e instanceof Error ? e.message : String(e)})`,
            backupPath: dir,
          });
          continue;
        }

        const id = typeof manifest.id === "string" && manifest.id.trim() ? manifest.id.trim() : entry;
        const name = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : id;
        const key = `${scope}:${id}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        items.push({ id, name, entry, dir, scope, autoRoot, manifest });
      }
    }
  }

  return { items, unconverted };
}

function copyDirIfMissing(src: string, dest: string): boolean {
  if (existsSync(dest)) return false;
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(src, dest, { recursive: true });
  return true;
}

function migrateOneScriptedUiPage(
  core: HelmCore,
  item: DiscoveredLegacyScript,
  runnableDir: string,
): { ok: true; appId: AppId; expectedHash?: string; createdOrUpgraded: boolean } | { ok: false; item: UnconvertedMigrationItem } {
  const appId = deterministicScriptAppId(item.id);
  const existingApp = core.apps.get(appId, { includeDeleted: true });

  // Respect deletions: an app the person deleted is NEVER recreated.
  if (existingApp?.deletedAt) {
    return { ok: true, appId, createdOrUpgraded: false };
  }

  const built = buildScriptedPageAppDoc(appId, { ...item.manifest, id: item.id, name: item.name }, runnableDir);
  if (!built.ok) {
    return {
      ok: false,
      item: {
        id: item.id,
        name: item.name,
        kind: "scripted_page",
        reason: built.reason,
        backupPath: item.dir,
      },
    };
  }

  const prebindOwnerSlots = (currentBindings: Readonly<Record<string, string>>) => {
    for (const { slot, serverId } of built.declaredBindings) {
      if (!currentBindings[slot]) {
        core.apps.setSlotBinding(appId, slot, serverId);
      }
    }
  };

  if (!existingApp) {
    const detVerId = `ver_scr_${sha256Hex(`${appId}|0`).slice(0, 24)}` as AppVersionId;
    const expectedHash = hashAppDoc(built.doc);
    core.db.tx(() => {
      core.apps.create({
        doc: built.doc,
        words: `Migrated from scripted page "${item.name}"`,
        by: "me",
        versionId: detVerId,
        at: item.manifest.updatedAt ?? item.manifest.createdAt ?? core.clock().toISOString(),
        publish: true,
      });
      prebindOwnerSlots({});
    });
    return { ok: true, appId, expectedHash, createdOrUpgraded: true };
  }

  // Upgrade an unmodified broken v1 migration (`table` with `[title, value]` and no inline code) cleanly to `blocks`.
  const currentDoc = core.apps.getDoc(appId);
  if (currentDoc && isUnmodifiedBrokenV1ScriptApp(currentDoc, item.id)) {
    const upgradedDoc = canonicalAppDoc({ ...built.doc, revision: currentDoc.revision + 1 });
    const expectedHash = hashAppDoc(upgradedDoc);
    core.db.tx(() => {
      core.apps.commitVersion({
        appId,
        doc: upgradedDoc,
        by: "me",
        words: `Upgraded scripted page "${item.name}" to live blocks`,
        origin: existingApp.origin,
      });
      prebindOwnerSlots(existingApp.slotBindings);
    });
    return { ok: true, appId, expectedHash, createdOrUpgraded: true };
  }

  // Already exists and active: ensure owner's declared slots stay pre-bound if untouched, never overwrite user edits.
  prebindOwnerSlots(existingApp.slotBindings);
  return { ok: true, appId, createdOrUpgraded: false };
}

/**
 * Atomic, crash-safe, idempotent migration at startup:
 * 1. Runs `migrateLegacyStudioData` (Studio apps, revision history, Ask turns -> Apps + threads).
 * 2. Always scans disk (`workspace/automations/{personal,shared}` and `automations/{personal,shared}`)
 *    regardless of older `apps_scripted_migrated_v1` markers so pages missed by an earlier build are
 *    moved cleanly, while existing or user-deleted apps are never recreated.
 * 3. Turns personal scripted UI pages into live `blocks` (or `code` for sandbox) Apps with embedded
 *    source code and pre-bound `requiredMcps` slots so they run immediately without a consent prompt.
 * 4. For shared UI pages (`org/shared.git`):
 *    - When a company Hub is configured, skips creating a local duplicate so the person receives ONE
 *      app only (the company Hub's app); `reconcileLocalSharedScriptedPages` runs after Hub sync to
 *      deduplicate any old local copy or adopt a shared page locally if the Hub does not have it.
 *    - When NO Hub is configured, migrates shared UI pages locally as the person's own app so they run.
 * 5. Preserves headless automations and leaves unconverted items readable on disk and named in `unconverted`.
 */
export function migrateAllLegacyAppData(opts: {
  core: HelmCore;
  dataDir: string;
  logger?: Logger;
}): AppsMigrationReport {
  const { core, dataDir, logger } = opts;

  // 1. Studio apps, revisions, turns, and studio.mesh.*
  const studioRes = migrateLegacyStudioData(core, dataDir);

  // 2. Discover scripted UI pages + headless automations on disk (always truth-based, never blind to marker v1)
  const { items, unconverted: diskUnconverted } = discoverLegacyAutomations(dataDir);
  const unconverted: UnconvertedMigrationItem[] = [...studioRes.unconverted, ...diskUnconverted];
  const migratedScriptedAppIds: AppId[] = [];
  const expectedScriptedDocs: { appId: AppId; expectedHash: string }[] = [];
  let headlessAutomations = 0;
  let preservedSharedAutomations = 0;

  const workspacePersonalRoot = join(dataDir, "workspace", "automations", "personal");
  const hubConfigured = isHubConfigured(core);

  // Track which UI page ids exist in `shared/` (if a Hub is configured, the Hub owns those apps).
  const sharedUiIds = new Set<string>();
  const installedCompanyHubIds = new Set<string>(
    core.apps
      .list({ includeDeleted: true })
      .map((a) => a.origin?.hubAppId)
      .filter((id): id is NonNullable<typeof id> => Boolean(id)),
  );
  for (const item of items) {
    if (item.scope === "shared" && item.manifest.kind === "ui") {
      sharedUiIds.add(item.id);
    }
  }

  const seenUiIds = new Set<string>();
  const seenHeadlessIds = new Set<string>();

  // Process `personal` first, then `shared`.
  const ordered = [
    ...items.filter((i) => i.scope === "personal"),
    ...items.filter((i) => i.scope === "shared"),
  ];

  for (const item of ordered) {
    const personalRoot = join(item.autoRoot, "personal");

    if (item.manifest.kind === "ui") {
      if (seenUiIds.has(item.id)) continue;

      const isSharedPage = item.scope === "shared" || sharedUiIds.has(item.id);
      const slug = slugifyLegacyAppId(item.id);

      // If this page came from `org/shared.git` and a Hub is configured (or already installed it),
      // do NOT create a second local copy here: the Hub provides the single company app, and
      // `reconcileLocalSharedScriptedPages` will migrate it locally only if the Hub does not have it.
      if (isSharedPage && (hubConfigured || installedCompanyHubIds.has(slug))) {
        seenUiIds.add(item.id);
        continue;
      }

      let runnableDir = item.dir;
      if (item.scope === "shared") {
        const targetDir = join(personalRoot, item.entry);
        copyDirIfMissing(item.dir, targetDir);
        if (workspacePersonalRoot !== personalRoot && existsSync(join(dataDir, "workspace"))) {
          copyDirIfMissing(item.dir, join(workspacePersonalRoot, item.entry));
        }
        runnableDir = targetDir;
      }

      const res = migrateOneScriptedUiPage(core, item, runnableDir);
      seenUiIds.add(item.id);
      if (!res.ok) {
        unconverted.push(res.item);
        continue;
      }
      if (res.expectedHash) {
        expectedScriptedDocs.push({ appId: res.appId, expectedHash: res.expectedHash });
      }
      if (core.apps.get(res.appId)) {
        migratedScriptedAppIds.push(res.appId);
      }
    } else {
      if (seenHeadlessIds.has(item.id)) continue;
      if (item.scope === "shared") {
        const copied = copyDirIfMissing(item.dir, join(personalRoot, item.entry));
        if (workspacePersonalRoot !== personalRoot && existsSync(join(dataDir, "workspace"))) {
          copyDirIfMissing(item.dir, join(workspacePersonalRoot, item.entry));
        }
        if (copied) preservedSharedAutomations++;
      }
      seenHeadlessIds.add(item.id);
      headlessAutomations++;
    }
  }

  // Verify every newly created or upgraded scripted page app reads back equal before saving marker.
  for (const expected of expectedScriptedDocs) {
    const storedDoc = core.apps.getDoc(expected.appId);
    if (!storedDoc || hashAppDoc(storedDoc) !== expected.expectedHash) {
      throw new Error(`Migration verification failed for scripted page app ${expected.appId}: stored document did not match.`);
    }
  }

  // Merge prior Studio counts when `studio_migrated_v1` already ran on a previous boot.
  const prevReport = readAppsMigrationReport(core);
  const report: AppsMigrationReport = {
    at: core.clock().toISOString(),
    studioApps: studioRes.migratedAppIds.length || prevReport?.studioApps || 0,
    studioRevisions: studioRes.revisionsMigrated || prevReport?.studioRevisions || 0,
    studioTurns: studioRes.turnsMigrated || prevReport?.studioTurns || 0,
    scriptedPages: migratedScriptedAppIds.length,
    headlessAutomations,
    preservedSharedAutomations: preservedSharedAutomations || prevReport?.preservedSharedAutomations || 0,
    migratedScriptedAppIds,
    backupDir: studioRes.backupDir ?? prevReport?.backupDir ?? null,
    unconverted,
  };

  setLocalMeta({ db: core.db }, SCRIPTED_MIGRATED_META, JSON.stringify({ at: report.at, migratedScriptedAppIds }));
  setLocalMeta({ db: core.db }, APPS_MIGRATION_REPORT_META, JSON.stringify(report));

  if (report.studioApps > 0 || expectedScriptedDocs.length > 0 || report.unconverted.length > 0) {
    logger?.info("legacy apps migration finished", {
      area: "apps",
      studioApps: report.studioApps,
      studioRevisions: report.studioRevisions,
      studioTurns: report.studioTurns,
      scriptedPages: report.scriptedPages,
      headlessAutomations: report.headlessAutomations,
      unconvertedCount: report.unconverted.length,
    });
  }

  return report;
}

/**
 * Reconcile legacy local `shared/` scripted UI pages against the company Hub's real catalogue:
 * - If the company Hub HAS the app (`hubAppIds.has(slug)`): ensure the person has ONE app only
 *   (remove any unmodified legacy local `app_scr*` duplicate if present).
 * - If the company Hub does NOT have it: migrate the local `shared/` UI page as the person's OWN
 *   personal app (embedded `code`, pre-bound `requiredMcps`) so it runs without admin approval errors.
 */
export function reconcileLocalSharedScriptedPages(opts: {
  core: HelmCore;
  dataDir?: string;
  hubAppIds: ReadonlySet<string>;
  logger?: Logger;
}): { migratedPersonal: AppId[]; deduplicatedLocal: AppId[] } {
  const { core, dataDir, hubAppIds, logger } = opts;
  const migratedPersonal: AppId[] = [];
  const deduplicatedLocal: AppId[] = [];
  if (!dataDir) return { migratedPersonal, deduplicatedLocal };

  const { items } = discoverLegacyAutomations(dataDir);
  const sharedUiItems = items.filter((i) => i.scope === "shared" && i.manifest.kind === "ui");
  if (sharedUiItems.length === 0) return { migratedPersonal, deduplicatedLocal };

  const seen = new Set<string>();
  for (const item of sharedUiItems) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const slug = slugifyLegacyAppId(item.id);
    const localAppId = deterministicScriptAppId(item.id);

    if (hubAppIds.has(slug)) {
      // Hub owns this company app: remove any unmodified legacy local duplicate (`app_scr*`) so there is ONE app only.
      const dup = core.apps.get(localAppId);
      if (dup && !dup.origin) {
        const dupDoc = core.apps.getDoc(localAppId);
        if (dupDoc && dupDoc.revision <= 1) {
          core.apps.delete(localAppId);
          deduplicatedLocal.push(localAppId);
          logger?.info("removed duplicate local shared scripted page superseded by company Hub app", {
            area: "apps",
            localAppId,
            hubAppId: slug,
          });
        }
      }
      continue;
    }

    // Hub does NOT have this shared page: adopt locally as the person's own personal app so it works!
    const res = migrateOneScriptedUiPage(core, item, item.dir);
    if (res.ok && res.createdOrUpgraded) {
      migratedPersonal.push(res.appId);
      logger?.info("migrated local shared scripted page as personal app (not present on Hub)", {
        area: "apps",
        appId: res.appId,
        automationId: item.id,
      });
    }
  }

  return { migratedPersonal, deduplicatedLocal };
}

/** Read the saved migration report (if any), e.g. to show named unconverted items to the person. */
export function readAppsMigrationReport(core: HelmCore): AppsMigrationReport | null {
  const raw = getLocalMeta({ db: core.db }, APPS_MIGRATION_REPORT_META);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AppsMigrationReport;
  } catch {
    return null;
  }
}
