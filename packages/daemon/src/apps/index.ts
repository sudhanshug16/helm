import type { HelmCore } from "@helm/core";
import { AppRuntimeService } from "./runtime-service";
import { AppStoreService } from "./store-service";
import { AppSyncService, type AppSyncDeps } from "./sync-service";

export { AppStoreService, toAppSummary, toVersionSummary } from "./store-service";
export { AppRuntimeService } from "./runtime-service";
export { AppSyncService, hubLocalAppId, type AppSyncDeps } from "./sync-service";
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

  constructor(core: HelmCore, syncDeps?: AppSyncDeps) {
    this.store = new AppStoreService(core);
    this.runtime = new AppRuntimeService(core);
    this.sync = new AppSyncService(syncDeps);
  }
}
