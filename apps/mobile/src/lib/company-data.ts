import {
  APPS_CACHE_PREFIX,
  CHANGE_THREAD_PREFIX,
  clearAppsCacheForPod,
  clearChangeThreadsCache,
} from "../components/apps/offline-cache";
import { clearCompanyAppDrafts, DRAFT_STORAGE_PREFIX } from "./drafts";
import type { ChatStore } from "./chat-store";
import type { PodClient } from "./pod-client";
import type { HelmStreamStore } from "./stream-store";

export type MobileCompanyPurgeReason = "sign_out" | "disabled" | "disconnect";

export interface MobileCompanyPurgeContext {
  reason: MobileCompanyPurgeReason;
  /** The pod URL being disconnected or signed out from; omit to purge across all pods. */
  podUrl?: string;
  /** Company identifier (Hub URL) being left, if known. */
  company?: string;
  /** Known company app ids to clear even if untagged. */
  companyAppIds?: Iterable<string>;
  pod?: Pick<PodClient, "clearResponseCache">;
  chats?: Pick<ChatStore, "clearUis">;
  streamStore?: Pick<HelmStreamStore, "clearCompanyViews">;
}

export interface MobileCompanyDataEntry {
  /** Stable identifier for this cache or store. */
  readonly id: string;
  /** Whether the data lives on disk or in memory. */
  readonly medium: "disk" | "memory";
  /** Plain description of what company data can live here. */
  readonly what: string;
  /** AsyncStorage key prefix owned by this store (audited by tests). */
  readonly storagePrefix?: string;
  /** Purge all company data held by this store. */
  readonly clear: (ctx: MobileCompanyPurgeContext) => void | Promise<void>;
}

/**
 * The ONE list of what the company can leave on this phone (both disk and memory).
 *
 * Used by sign-out (`hub.signed_out` or company disconnected), account disable (`401` /
 * `account_disabled`), and pod disconnect/removal (`removePod` / `forget`).
 *
 * Any new AsyncStorage cache storing company or app data MUST be added here (enforced by tests).
 */
export const MOBILE_COMPANY_DATA_STORES: readonly MobileCompanyDataEntry[] = [
  {
    id: "apps-offline-cache",
    medium: "disk",
    what: "Cached apps list, catalogue, company setup status, app documents, and page records",
    storagePrefix: APPS_CACHE_PREFIX,
    clear: ({ podUrl }) => clearAppsCacheForPod(podUrl),
  },
  {
    id: "app-change-threads",
    medium: "disk",
    what: "Cached app-editor side-chat thread ids",
    storagePrefix: CHANGE_THREAD_PREFIX,
    clear: () => clearChangeThreadsCache(),
  },
  {
    id: "app-form-drafts",
    medium: "disk",
    what: "Saved form, comment, and share drafts belonging to company apps",
    storagePrefix: DRAFT_STORAGE_PREFIX,
    clear: ({ reason, company, companyAppIds }) =>
      clearCompanyAppDrafts({
        ...(company ? { company } : {}),
        ...(companyAppIds ? { companyAppIds } : {}),
        includeAllAppDrafts: reason === "disconnect",
      }),
  },
  {
    id: "chat-ui-disk-cache",
    medium: "disk",
    what: "Cached inline chat views and company app snapshots in SQLite",
    clear: ({ chats }) => chats?.clearUis(),
  },
  {
    id: "pod-rpc-memory-cache",
    medium: "memory",
    what: "In-memory pod RPC list and message cache",
    clear: ({ pod }) => pod?.clearResponseCache(),
  },
  {
    id: "stream-views-memory-cache",
    medium: "memory",
    what: "In-memory live inline views and company app payloads",
    clear: ({ streamStore }) => streamStore?.clearCompanyViews(),
  },
  {
    id: "markdown-parse-memory-cache",
    medium: "memory",
    what: "In-memory parsed Markdown document LRU cache",
    clear: async () => {
      const { clearMarkdownCache } = await import("../components/chat/MarkdownText");
      clearMarkdownCache();
    },
  },
] as const;

/** Purge every item in {@link MOBILE_COMPANY_DATA_STORES} without letting one failure skip the rest. */
export async function purgeMobileCompanyData(ctx: MobileCompanyPurgeContext): Promise<void> {
  for (const entry of MOBILE_COMPANY_DATA_STORES) {
    try {
      await entry.clear(ctx);
    } catch {
      // Best-effort per store so every remaining store still purges.
    }
  }
}
