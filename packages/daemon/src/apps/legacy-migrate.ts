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
  newStudioId,
  sha256Hex,
  staticCheckApp,
  type AppDoc,
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../util/log";

export const APPS_MIGRATION_REPORT_META = "apps_migration_report_v1";
const SCRIPTED_MIGRATED_META = "apps_scripted_migrated_v1";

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
  mcpServers?: string[];
  updatedAt?: string;
  createdAt?: string;
}

function deterministicScriptAppId(automationId: string): AppId {
  const hash = sha256Hex(`scripted-page:${automationId}`).slice(0, 12);
  return `app_scr${hash}` as AppId;
}

function buildScriptedPageAppDoc(
  appId: AppId,
  manifest: Required<Pick<LegacyScriptManifest, "id" | "name">> & LegacyScriptManifest,
  dir: string,
): { ok: true; doc: AppDoc } | { ok: false; reason: string } {
  const entryFile = manifest.entryFile || "index.ts";
  const entryPath = join(dir, entryFile);
  if (!existsSync(entryPath)) {
    return { ok: false, reason: `Missing script entry file "${entryFile}".` };
  }

  const base = createBlankApp({
    id: appId,
    name: manifest.name.slice(0, 120),
    description: (manifest.description ?? `Migrated from scripted page "${manifest.id}".`).slice(0, 500),
  });
  const homePageId = base.homePageId as PageId;
  const page = base.pages[homePageId]!;

  // Declare connection slots for any MCP servers referenced in the manifest.
  base.connections ??= {};
  for (const rawSlot of manifest.mcpServers ?? []) {
    const slot = rawSlot.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").slice(0, 48);
    if (/^[a-z0-9][a-z0-9_-]{0,47}$/.test(slot)) {
      base.connections[slot] = {
        name: rawSlot,
        template: slot,
        why: `Used by ${manifest.name}.`,
      };
    }
  }

  const qid = newStudioId("query") as QueryId;
  base.queries[qid] = {
    kind: "script",
    pageId: homePageId,
    automationId: manifest.id,
  };

  const uiHtmlFile = manifest.uiEntryFile || "ui.html";
  const uiHtmlPath = join(dir, uiHtmlFile);
  const hasSandboxHtml = manifest.uiMode === "sandbox" && existsSync(uiHtmlPath);

  if (hasSandboxHtml) {
    const html = readFileSync(uiHtmlPath, "utf8");
    const cid = newStudioId("component") as ComponentId;
    base.components[cid] = {
      type: "code",
      title: manifest.name,
      html: html.slice(0, 190_000),
      sources: { initialData: qid },
      fallback: manifest.description || `Migrated scripted view for ${manifest.name}.`,
    };
    page.components.push(cid);
  } else {
    // Structured scripted page: render live rows/output via a script-backed table.
    const tableCid = newStudioId("component") as ComponentId;
    base.components[tableCid] = {
      type: "table",
      title: manifest.name,
      query: qid,
      rowIdField: "id",
      columns: [
        { field: "title", label: "Item" },
        { field: "value", label: "Value" },
      ],
      emptyText: (manifest.description || `Run "${manifest.name}" to see live data.`).slice(0, 200),
    };
    page.components.push(tableCid);
  }

  const canonical = canonicalAppDoc(base);
  const check = staticCheckApp(canonical);
  if (!check.ok) {
    return { ok: false, reason: `App validation failed: ${check.issues.map((i) => i.message).join("; ")}` };
  }
  return { ok: true, doc: canonical };
}

/**
 * One-time, non-destructive migration for A9:
 * 1. Runs `migrateLegacyStudioData` (Studio apps, revision history, Ask turns -> Apps + threads).
 * 2. Turns legacy scripted UI pages (`kind: "ui"` automations) into Apps whose source is a `script`,
 *    preserving the underlying script files on disk so they keep running live.
 * 3. Counts headless automations and preserves any previously-shared headless automations into
 *    `personal/` before `org/shared.git` sync is removed.
 * 4. Leaves anything that cannot be converted readable on disk and names it in `unconverted`.
 *
 * Idempotent across restarts; persists the combined counts in `local_meta["apps_migration_report_v1"]`.
 */
export function migrateAllLegacyAppData(opts: {
  core: HelmCore;
  dataDir: string;
  logger?: Logger;
}): AppsMigrationReport {
  const { core, dataDir, logger } = opts;

  // 1. Studio apps, revisions, turns, and studio.mesh.*
  const studioRes = migrateLegacyStudioData(core, dataDir);

  // 2. Scripted UI pages + headless automations
  const doneRaw = getLocalMeta({ db: core.db }, SCRIPTED_MIGRATED_META);
  if (doneRaw) {
    const existingReportRaw = getLocalMeta({ db: core.db }, APPS_MIGRATION_REPORT_META);
    if (existingReportRaw) {
      try {
        return JSON.parse(existingReportRaw) as AppsMigrationReport;
      } catch {
        // fall through to synthesize report from saved marker
      }
    }
  }

  const unconverted: UnconvertedMigrationItem[] = [...studioRes.unconverted];
  const migratedScriptedAppIds: AppId[] = [];
  let headlessAutomations = 0;
  let preservedSharedAutomations = 0;

  const autoRoot = join(dataDir, "automations");
  const personalRoot = join(autoRoot, "personal");
  const sharedRoot = join(autoRoot, "shared");
  const seenAutomationIds = new Set<string>();

  const scanScope = (scope: "personal" | "shared", root: string) => {
    if (!existsSync(root)) return;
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

      if (manifest.kind === "ui") {
        // Preserve shared scripted page directory in personal/ so `kind: "script"` runner finds it after org/shared.git goes away.
        let runnableDir = dir;
        if (scope === "shared") {
          const targetDir = join(personalRoot, entry);
          if (!existsSync(targetDir)) {
            mkdirSync(personalRoot, { recursive: true });
            cpSync(dir, targetDir, { recursive: true });
          }
          runnableDir = targetDir;
        }
        const appId = deterministicScriptAppId(id);
        if (core.apps.get(appId, { includeDeleted: true })) {
          seenAutomationIds.add(id);
          continue;
        }
        const built = buildScriptedPageAppDoc(appId, { ...manifest, id, name }, runnableDir);
        if (!built.ok) {
          unconverted.push({
            id,
            name,
            kind: "scripted_page",
            reason: built.reason,
            backupPath: dir,
          });
          continue;
        }
        core.apps.create({
          doc: built.doc,
          words: `Migrated from scripted page "${name}"`,
          by: "me",
          at: manifest.updatedAt ?? manifest.createdAt ?? core.clock().toISOString(),
          publish: true,
        });
        migratedScriptedAppIds.push(appId);
        seenAutomationIds.add(id);
      } else {
        // Headless automation: keep intact, and preserve any shared automation into personal/ so nothing disappears.
        if (scope === "shared" && !seenAutomationIds.has(id)) {
          const targetDir = join(personalRoot, entry);
          if (!existsSync(targetDir)) {
            mkdirSync(personalRoot, { recursive: true });
            cpSync(dir, targetDir, { recursive: true });
            preservedSharedAutomations++;
          }
        }
        if (!seenAutomationIds.has(id)) {
          seenAutomationIds.add(id);
          headlessAutomations++;
        }
      }
    }
  };

  scanScope("personal", personalRoot);
  scanScope("shared", sharedRoot);

  const report: AppsMigrationReport = {
    at: core.clock().toISOString(),
    studioApps: studioRes.migratedAppIds.length,
    studioRevisions: studioRes.revisionsMigrated,
    studioTurns: studioRes.turnsMigrated,
    scriptedPages: migratedScriptedAppIds.length,
    headlessAutomations,
    preservedSharedAutomations,
    migratedScriptedAppIds,
    backupDir: studioRes.backupDir,
    unconverted,
  };

  setLocalMeta({ db: core.db }, SCRIPTED_MIGRATED_META, JSON.stringify({ at: report.at, migratedScriptedAppIds }));
  setLocalMeta({ db: core.db }, APPS_MIGRATION_REPORT_META, JSON.stringify(report));

  if (report.studioApps > 0 || report.scriptedPages > 0 || report.unconverted.length > 0) {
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
