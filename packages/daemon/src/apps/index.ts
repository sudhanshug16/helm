import type { HelmCore } from "@helm/core";
import type { Logger } from "../util/log";
import { migrateAllLegacyAppData, type AppsMigrationReport } from "./legacy-migrate";
import { AppRuntimeService, type AppRuntimeServiceDeps } from "./runtime-service";
import { AppStoreService } from "./store-service";
import { AppSyncService, type AppSyncDeps } from "./sync-service";

export { AppStoreService, toAppSummary, toVersionSummary } from "./store-service";
export { AppRuntimeService, type AppRuntimeServiceDeps, type FlaggedAppIssue } from "./runtime-service";
export { AppSyncService, hubLocalAppId, type AppSyncDeps } from "./sync-service";
export {
  migrateAllLegacyAppData,
  reconcileLocalSharedScriptedPages,
  readAppsMigrationReport,
  APPS_MIGRATION_REPORT_META,
  SCRIPTED_MIGRATED_META,
  type AppsMigrationReport,
} from "./legacy-migrate";
export { ActionRequestLedger, type ActionLedgerEntry } from "./actions";
export { AppAnswerCache, hashSourceArgs } from "./answer-cache";
export { AppSchemaWatch, type ToolSchemaChange } from "./schema-watch";
export { appScriptKvNamespace, checkScriptHostMessage, runIsolatedScriptSource, matchAppConnections } from "./sources";
export { buildAutoPageDoc, buildFormFieldsFromTool } from "./auto-pages";
export { CompanySetupEngine, COMPANY_SETUP_AUTHOR, type CompanySetupDeps } from "./company-setup";
export {
  HubAppsClient,
  normalizeHubRole,
  type HubAppRecallSpec,
  type HubAppReleasePayload,
  type HubSetupItemSpec,
  type HubSetupRecallSpec,
  type HubSetupReleasePayload,
} from "./hub-apps-client";
export { narrateUpdate, scrubPlainWords, deterministicConflictCopy, deterministicUpdateSummary } from "./update-words";

export interface AppsServiceDeps {
  dataDir?: string;
  logger?: Logger;
  runtime?: AppRuntimeServiceDeps;
  sync?: AppSyncDeps;
}

/**
 * Facade mounted on `HelmDaemon` (`daemon.apps`) separating:
 * - `store`: Core-backed CRUD, typed edits, history, undo/goBack (A1)
 * - `runtime`: live sources, actions, auto record pages, cache, check (A4)
 * - `sync`: Hub catalogue, sharing, updates, company setup, approvals (A3)
 */
export class AppsService {
  readonly store: AppStoreService;
  readonly runtime: AppRuntimeService;
  readonly sync: AppSyncService;
  readonly migration: AppsMigrationReport | null;

  constructor(core: HelmCore, deps: AppsServiceDeps = {}) {
    const dataDir = deps.dataDir ?? deps.runtime?.dataDir;
    this.migration = dataDir ? migrateAllLegacyAppData({ core, dataDir, logger: deps.logger }) : null;
    this.store = new AppStoreService(core);
    this.runtime = new AppRuntimeService(core, deps.runtime);
    this.sync = new AppSyncService(deps.sync);
  }
}
