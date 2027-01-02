import {
  APPS_CACHE_PREFIX,
  CHANGE_THREAD_PREFIX,
  clearAppsCacheForPod,
  clearChangeThreadsCache,
} from "../components/apps/offline-cache";
import { clearFeedBlockCache } from "../components/chat/feed-blocks";
import { clearThreadScrollPositions } from "../components/chat/feed-scroll";
import type { ChatStore } from "./chat-store";
import type { DictationController } from "./dictation";
import { clearCompanyAppDrafts, DRAFT_STORAGE_PREFIX } from "./drafts";
import type { ChatOutbox } from "./outbox";
import type { PodClient } from "./pod-client";
import type { HelmStreamStore } from "./stream-store";
import type { ThreadDataCache } from "./thread-cache";

export type MobileCompanyPurgeReason = "sign_out" | "disabled" | "disconnect" | "remote_sign_out";

export interface MobileCompanyPurgeContext {
  reason: MobileCompanyPurgeReason;
  /** The pod URL being disconnected or signed out from; omit to purge across all pods. */
  podUrl?: string;
  /** Account/mesh key being purged (keeps other meshes' isolated stores untouched). */
  meshKey?: string;
  /** Company identifier (Hub URL) being left, if known. */
  company?: string;
  /** Known company app ids to clear even if untagged. */
  companyAppIds?: Iterable<string>;
  pod?: Pick<PodClient, "clearResponseCache"> & Partial<Pick<PodClient, "getPods" | "meshKey">>;
  chats?: Partial<Pick<ChatStore, "clear" | "clearUis" | "clearOutbox">>;
  outbox?: Pick<ChatOutbox, "clear">;
  threadCache?: Pick<ThreadDataCache, "clear">;
  streamStore?: Pick<HelmStreamStore, "clearCompanyViews"> & Partial<Pick<HelmStreamStore, "clearAll">>;
  bridge?: { clearSessionData: (opts?: { full?: boolean }) => void | Promise<void> };
  dictation?: Pick<DictationController, "clearSessionData">;
}

export interface MobileCompanyDataEntry {
  /** Stable identifier for this cache or store. */
  readonly id: string;
  /** Whether the data lives on disk or in memory. */
  readonly medium: "disk" | "memory";
  /** Plain description of what data can live here. */
  readonly what: string;
  /** AsyncStorage key prefix owned by this store (audited by tests). */
  readonly storagePrefix?: string;
  /** Relative source file under `apps/mobile/` owning this cache/store (audited by tests). */
  readonly sourceFile?: string;
  /** Purge data held by this store. */
  readonly clear: (ctx: MobileCompanyPurgeContext) => void | Promise<void>;
}

/**
 * True when the phone itself is disconnected or signed out remotely (not when a computer left its
 * company Hub via `hub.signed_out`, where own chats, drafts, and unsent messages stay).
 */
const isFullSessionPurge = ({ reason, company }: MobileCompanyPurgeContext): boolean =>
  reason === "disconnect" || reason === "remote_sign_out" || (reason === "disabled" && !company);

/** True when the purge targets the currently active mesh (or is unscoped), so in-memory caches belong to it. */
const isLeavingActiveMesh = (ctx: MobileCompanyPurgeContext): boolean => {
  if (!ctx.meshKey || !ctx.pod?.meshKey) return true;
  const active = ctx.pod.meshKey();
  return !active || active === ctx.meshKey;
};

/** True when another saved computer outside the leaving mesh still remains on the phone. */
const hasRemainingPods = (ctx: MobileCompanyPurgeContext): boolean => {
  if (!ctx.pod?.getPods) return false;
  return ctx.pod.getPods().some((p) => {
    if (ctx.podUrl && p.url === ctx.podUrl) return false;
    if (ctx.meshKey && ctx.pod?.meshKey && ctx.pod.meshKey(p.url) === ctx.meshKey) return false;
    return true;
  });
};

/** Plain sentence shown before signing out or removing a computer when unsent messages will be deleted. */
export function unsentDeleteWarning(count: number): string {
  return count === 1
    ? "1 message is not sent yet. It will be deleted."
    : `${count} messages are not sent yet. They will be deleted.`;
}

/** Plain sentence shown on the phone after a computer signs it out (a 401 that says so). */
export function remoteSignOutNotice(deletedUnsentCount: number): string {
  if (deletedUnsentCount <= 0) return "This phone was signed out.";
  return deletedUnsentCount === 1
    ? "This phone was signed out. 1 unsent message was deleted."
    : `This phone was signed out. ${deletedUnsentCount} unsent messages were deleted.`;
}

/**
 * The ONE list of every disk and memory store holding chats, outbox messages/files, drafts,
 * previews, notifications, or company data on this phone.
 *
 * Used by sign-out (`hub.signed_out` or company disconnected), account disable (`401` /
 * `account_disabled`), and pod disconnect/removal (`removePod` / `forget`).
 *
 * Any new AsyncStorage cache, SQLite table, or in-memory data cache MUST be added here (enforced by tests).
 */
export const MOBILE_COMPANY_DATA_STORES: readonly MobileCompanyDataEntry[] = [
  {
    id: "apps-offline-cache",
    medium: "disk",
    what: "Cached apps list, catalogue, company setup status, app documents, and page records",
    storagePrefix: APPS_CACHE_PREFIX,
    sourceFile: "src/components/apps/offline-cache.ts",
    clear: ({ podUrl }) => clearAppsCacheForPod(podUrl),
  },
  {
    id: "app-change-threads",
    medium: "disk",
    what: "Cached app-editor side-chat thread ids",
    storagePrefix: CHANGE_THREAD_PREFIX,
    sourceFile: "src/components/apps/offline-cache.ts",
    clear: () => clearChangeThreadsCache(),
  },
  {
    id: "drafts",
    medium: "disk",
    what: "Saved chat composer, form, comment, issue, and share drafts (memory, sessionStorage, AsyncStorage)",
    storagePrefix: DRAFT_STORAGE_PREFIX,
    sourceFile: "src/lib/drafts.ts",
    clear: (ctx) =>
      clearCompanyAppDrafts({
        ...(ctx.company ? { company: ctx.company } : {}),
        ...(ctx.companyAppIds ? { companyAppIds: ctx.companyAppIds } : {}),
        ...(ctx.meshKey !== undefined ? { scope: ctx.meshKey } : {}),
        includeAllAppDrafts: isFullSessionPurge(ctx),
        includeAllDrafts: isFullSessionPurge(ctx),
      }),
  },
  {
    id: "outbox-and-files",
    medium: "disk",
    what: "Unsent chat outbox entries and their copied attachment files",
    sourceFile: "src/lib/outbox.ts",
    clear: (ctx) => {
      if (!isFullSessionPurge(ctx)) return;
      ctx.outbox?.clear(ctx.meshKey);
      ctx.chats?.clearOutbox?.(ctx.meshKey);
    },
  },
  {
    id: "chat-disk-cache",
    medium: "disk",
    what: "Cached threads, messages, runs, and inline chat views in SQLite across every computer",
    sourceFile: "src/lib/chat-store.ts",
    clear: (ctx) => {
      if (isFullSessionPurge(ctx)) {
        ctx.chats?.clear?.(ctx.meshKey);
        ctx.chats?.clearOutbox?.(ctx.meshKey);
      } else {
        ctx.chats?.clearUis?.(ctx.meshKey);
      }
    },
  },
  {
    id: "thread-data-memory-cache",
    medium: "memory",
    what: "In-memory open/prefetched thread messages, runs, and inline UIs",
    sourceFile: "src/lib/thread-cache.ts",
    clear: (ctx) => { if (isLeavingActiveMesh(ctx)) ctx.threadCache?.clear(); },
  },
  {
    id: "pod-rpc-memory-cache",
    medium: "memory",
    what: "In-memory pod RPC list and message cache",
    sourceFile: "src/lib/pod-client.ts",
    clear: (ctx) => { if (isLeavingActiveMesh(ctx)) ctx.pod?.clearResponseCache(); },
  },
  {
    id: "stream-store-memory-cache",
    medium: "memory",
    what: "In-memory chat lists, live streams, runs, secret requests, and inline views",
    sourceFile: "src/lib/stream-store.ts",
    clear: (ctx) => {
      if (!isLeavingActiveMesh(ctx)) return;
      if (isFullSessionPurge(ctx) && ctx.streamStore?.clearAll) {
        ctx.streamStore.clearAll();
      } else {
        ctx.streamStore?.clearCompanyViews();
      }
    },
  },
  {
    id: "markdown-parse-memory-cache",
    medium: "memory",
    what: "In-memory parsed Markdown document LRU cache",
    sourceFile: "src/components/chat/MarkdownText.tsx",
    clear: async (ctx) => {
      if (!isLeavingActiveMesh(ctx)) return;
      const { clearMarkdownCache } = await import("../components/chat/MarkdownText");
      clearMarkdownCache();
    },
  },
  {
    id: "feed-blocks-memory-cache",
    medium: "memory",
    what: "In-memory settled Markdown block split cache",
    sourceFile: "src/components/chat/feed-blocks.ts",
    clear: (ctx) => { if (isLeavingActiveMesh(ctx)) clearFeedBlockCache(); },
  },
  {
    id: "feed-scroll-memory-cache",
    medium: "memory",
    what: "In-memory per-thread scroll positions",
    sourceFile: "src/components/chat/feed-scroll.ts",
    clear: (ctx) => { if (isLeavingActiveMesh(ctx)) clearThreadScrollPositions(); },
  },
  {
    id: "transcript-fold-memory-cache",
    medium: "memory",
    what: "In-memory message collapse/fold measurements keyed by message id",
    sourceFile: "src/components/chat/Transcript.tsx",
    clear: async (ctx) => {
      if (!isLeavingActiveMesh(ctx)) return;
      const { clearTranscriptCache } = await import("../components/chat/Transcript");
      clearTranscriptCache();
    },
  },
  {
    id: "android-bridge-session",
    medium: "memory",
    what: "Notification/SMS previews, voice events, native forwarding, and cached voice credentials/recordings",
    sourceFile: "src/lib/android-bridge.ts",
    clear: (ctx) => {
      if (!isLeavingActiveMesh(ctx)) return;
      return ctx.bridge?.clearSessionData({ full: isFullSessionPurge(ctx) && !hasRemainingPods(ctx) });
    },
  },
  {
    id: "dictation-session",
    medium: "memory",
    what: "In-memory dictation recordings, transcripts, history, and voice config",
    sourceFile: "src/lib/dictation.ts",
    clear: (ctx) => { if (isLeavingActiveMesh(ctx)) return ctx.dictation?.clearSessionData(); },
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
