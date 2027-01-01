import { HelmError } from "@helm/core";
import type {
  AppDoc,
  AppId,
  AppSummary,
  AppVersionSummaryDto,
  CompanySetupStatus,
  Conflict,
  ConflictResolutionAnswer,
  HubAppId,
  HubApprovalItem,
  HubCatalogueApp,
  HubUserRole,
  SetupItemKind,
} from "@helm/protocol";

const notReady = (feature: string): never => {
  throw new HelmError("unavailable", `${feature} is not available yet.`);
};

/**
 * Sync, sharing, Hub catalogue, conflict resolution, and Company Setup service.
 *
 * Stubbed in A1 with exact signatures; A3 owns the implementation of this file.
 */
export class AppSyncService {
  async catalogue(_signal?: AbortSignal): Promise<{ items: HubCatalogueApp[]; role: HubUserRole | null }> {
    return notReady("Company app catalogue");
  }

  async install(_input: { hubAppId: HubAppId }, _signal?: AbortSignal): Promise<{
    summary: AppSummary;
    doc: AppDoc;
    version: AppVersionSummaryDto;
  }> {
    return notReady("Installing a company app");
  }

  async share(_input: {
    appId: AppId;
    name?: string;
    about?: string;
    audience: "everybody" | "opt_in";
    words?: string;
  }, _signal?: AbortSignal): Promise<{ hubAppId: HubAppId; release: number; state: "waiting" | "live"; message: string }> {
    return notReady("Sharing an app with the company");
  }

  async updateCheck(_input: { appId?: AppId }, _signal?: AbortSignal): Promise<{
    checked: number;
    updated: AppId[];
    conflicts: AppId[];
  }> {
    return notReady("Checking for app updates");
  }

  async resolveConflict(_input: { appId: AppId; answers: ConflictResolutionAnswer[] }): Promise<{
    summary: AppSummary;
    doc: AppDoc;
    version: AppVersionSummaryDto;
    remainingConflicts: Conflict[];
  }> {
    return notReady("Resolving app update conflicts");
  }

  async setupStatus(_signal?: AbortSignal): Promise<CompanySetupStatus> {
    return notReady("Company setup status");
  }

  async setupSync(_input: { agreed?: string[] }, _signal?: AbortSignal): Promise<{
    status: CompanySetupStatus;
    updatedCount: number;
    conflictCount: number;
    needsAgreement?: string[];
  }> {
    return notReady("Syncing company setup");
  }

  async setupGoBack(_input: { kind: SetupItemKind; itemId: string; release?: number }, _signal?: AbortSignal): Promise<{
    ok: true;
    status: CompanySetupStatus;
  }> {
    return notReady("Restoring a company setup item");
  }

  async setupResolveConflict(_input: {
    kind: SetupItemKind;
    itemId: string;
    answers: ConflictResolutionAnswer[];
  }): Promise<{ ok: true; remainingConflicts: Conflict[]; status: CompanySetupStatus }> {
    return notReady("Resolving a company setup conflict");
  }

  async setupGive(_input: {
    kind: SetupItemKind;
    itemId: string;
    who?: "everybody" | "role";
    role?: string;
    must?: boolean;
    locked?: string[];
    words?: string;
  }, _signal?: AbortSignal): Promise<{ ok: true; release: number; words: string }> {
    return notReady("Adding an item to the company setup");
  }

  async setupReleases(_input: { limit?: number }, _signal?: AbortSignal): Promise<{
    releases: { number: number; at: string; author: string; words: string; itemCount: number }[];
  }> {
    return notReady("Listing company setup releases");
  }

  async approvalsList(_signal?: AbortSignal): Promise<{ items: HubApprovalItem[] }> {
    return notReady("Listing waiting app approvals");
  }

  async approvalsDecide(_input: {
    id: string;
    approve: boolean;
    word?: string;
    trustAuthor?: boolean;
  }, _signal?: AbortSignal): Promise<{ ok: true; state: "live" | "rejected" }> {
    return notReady("Deciding a waiting app approval");
  }
}
