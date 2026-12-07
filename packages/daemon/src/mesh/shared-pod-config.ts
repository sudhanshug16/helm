import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateJson } from "../config";

export const SHARED_POD_CONFIG_FILE = "pods.json";

export const SharedPodEntry = z.object({
  podId: z.string().optional(),
  name: z.string().default(""),
  baseUrl: z.string().min(1),
  /** Per-pod owner token entered by hand in Desktop (paired pods use `meshToken` instead). */
  token: z.string().optional(),
  /** This machine's own pod (loopback or its own Tailscale URL). */
  isLocal: z.boolean().optional(),
  lastSeenAt: z.string().optional(),
});
export type SharedPodEntry = z.infer<typeof SharedPodEntry>;

export const SharedPodConfig = z.object({
  version: z.literal(1).default(1),
  /** Desktop: `auto` connects to the fastest reachable pod and fails over; `pinned` stays on `pinnedUrl`. */
  mode: z.enum(["auto", "pinned"]).default("auto"),
  pinnedUrl: z.string().optional(),
  /** The owner's mesh token: owner credential on every paired pod (see `isOwnerToken`). */
  meshToken: z.string().optional(),
  pods: z.array(SharedPodEntry).default([]),
});
export type SharedPodConfig = z.infer<typeof SharedPodConfig>;

export const emptySharedPodConfig = (): SharedPodConfig => ({ version: 1, mode: "auto", pods: [] });

const trimUrl = (url: string) => url.trim().replace(/\/+$/, "");

/** Read `<dataDir>/pods.json`; a missing or corrupt file reads as the empty default. */
export function readSharedPodConfig(file: string): SharedPodConfig {
  if (!existsSync(file)) return emptySharedPodConfig();
  try {
    const parsed = SharedPodConfig.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : emptySharedPodConfig();
  } catch {
    return emptySharedPodConfig();
  }
}

export interface SharedPodUpdate {
  /** This pod's entries (loopback URL first, then its advertised URL when different). */
  local?: { podId: string; name: string; urls: string[] };
  /** Peers and other mesh pods to add or refresh. */
  pods?: { podId?: string; name?: string; baseUrl: string; lastSeenAt?: string }[];
  /** Entries to drop (a removed peer), by URL or podId. */
  remove?: { url?: string; podId?: string }[];
  meshToken?: string;
}

/**
 * Pure merge: refresh / add the given pods, drop removed ones, keep everything
 * else Desktop recorded (mode, pin, hand-entered tokens, custom pods).
 */
export function mergeSharedPodConfig(existing: SharedPodConfig, update: SharedPodUpdate): SharedPodConfig {
  const removeUrls = new Set((update.remove ?? []).flatMap((r) => (r.url ? [trimUrl(r.url)] : [])));
  const removeIds = new Set((update.remove ?? []).flatMap((r) => (r.podId ? [r.podId] : [])));
  let pods: SharedPodEntry[] = existing.pods
    .map((p) => ({ ...p, baseUrl: trimUrl(p.baseUrl) }))
    .filter((p) => !removeUrls.has(p.baseUrl) && !(p.podId && removeIds.has(p.podId)));

  const upsert = (entry: SharedPodEntry) => {
    const baseUrl = trimUrl(entry.baseUrl);
    if (!/^https?:\/\//i.test(baseUrl)) return;
    if (removeUrls.has(baseUrl) || (entry.podId && removeIds.has(entry.podId))) return;
    const index = pods.findIndex((p) => p.baseUrl === baseUrl);
    if (index < 0) {
      pods.push(compactEntry({ ...entry, baseUrl }));
      return;
    }
    const old = pods[index]!;
    pods[index] = compactEntry({
      ...old,
      podId: entry.podId ?? old.podId,
      name: entry.name || old.name,
      isLocal: entry.isLocal ?? old.isLocal,
      lastSeenAt: entry.lastSeenAt ?? old.lastSeenAt,
      baseUrl,
    });
  };

  if (update.local) {
    // Another pod's id on our own URL means the URL moved: keep this machine's identity.
    for (const url of update.local.urls) {
      const u = trimUrl(url);
      pods = pods.filter((p) => !(p.baseUrl === u && p.podId && p.podId !== update.local!.podId));
      upsert({ podId: update.local.podId, name: update.local.name, baseUrl: u, isLocal: true });
    }
  }
  for (const pod of update.pods ?? []) {
    if (update.local && pod.podId === update.local.podId) continue;
    upsert({ podId: pod.podId, name: pod.name ?? "", baseUrl: pod.baseUrl, ...(pod.lastSeenAt ? { lastSeenAt: pod.lastSeenAt } : {}) });
  }
  return {
    version: 1,
    mode: existing.mode,
    ...(existing.pinnedUrl ? { pinnedUrl: existing.pinnedUrl } : {}),
    ...((update.meshToken ?? existing.meshToken) ? { meshToken: update.meshToken ?? existing.meshToken } : {}),
    pods,
  };
}

function compactEntry(entry: SharedPodEntry): SharedPodEntry {
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)) as SharedPodEntry;
}

/**
 * `<dataDir>/pods.json` (0600): the pod list helmd and Desktop share on one
 * machine, so Desktop can find (and authenticate to) every paired pod even
 * when the local helmd is stopped. helmd records itself, its peers and the
 * mesh token; Desktop records the selection mode and hand-entered pods.
 */
export class SharedPodConfigStore {
  constructor(readonly file: string) {}

  static forDataDir(dataDir: string): SharedPodConfigStore {
    return new SharedPodConfigStore(join(dataDir, SHARED_POD_CONFIG_FILE));
  }

  read(): SharedPodConfig {
    return readSharedPodConfig(this.file);
  }

  /** Read, merge and write back (only when something changed). Returns the merged config. */
  update(update: SharedPodUpdate): SharedPodConfig {
    const existing = this.read();
    const next = mergeSharedPodConfig(existing, update);
    if (JSON.stringify(next) !== JSON.stringify(existing) || !existsSync(this.file)) writePrivateJson(this.file, next);
    return next;
  }
}
