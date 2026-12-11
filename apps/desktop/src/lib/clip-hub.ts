import type { ClipRecord, HubStatus } from "@helm/protocol";
import type { CallSystemFn } from "./helm-client";

/**
 * Clips ↔ Helm Hub: when the pod is connected to a Hub, finished recordings are published there
 * by default (after the pod upload, so local durability never depends on the Hub). The user can
 * opt out; only an explicit choice is persisted, so the default follows the Hub connection.
 */
export const CLIP_HUB_UPLOAD_PREF_KEY = "helm.clips.uploadToHub";

export type ClipHubUploadPref = "on" | "off" | undefined;

type PrefStorage = Pick<Storage, "getItem" | "setItem">;

const defaultStorage = (): PrefStorage | undefined => {
  try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; }
};

export function readClipHubUploadPref(storage: PrefStorage | undefined = defaultStorage()): ClipHubUploadPref {
  try {
    const raw = storage?.getItem(CLIP_HUB_UPLOAD_PREF_KEY);
    return raw === "on" || raw === "off" ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Persist an explicit user choice (the toggle was flipped). */
export function saveClipHubUploadPref(enabled: boolean, storage: PrefStorage | undefined = defaultStorage()): void {
  try { storage?.setItem(CLIP_HUB_UPLOAD_PREF_KEY, enabled ? "on" : "off"); } catch { /* storage may be disabled */ }
}

/** True when the pod reports a live, enabled Hub connection. */
export const isHubConnected = (status: Pick<HubStatus, "connected"> | null | undefined): boolean => Boolean(status?.connected);

/** Whether a new recording should upload to Hub: ON by default when connected, unless the user opted out. */
export function resolveClipHubUpload(input: { hubConnected: boolean; pref: ClipHubUploadPref }): boolean {
  return input.hubConnected && input.pref !== "off";
}

/** Short host label for the Hub (`hub.acme.dev`), for status text. */
export function hubHostLabel(url: string | undefined): string {
  if (!url) return "Helm Hub";
  try { return new URL(url).host || url; } catch { return url; }
}

export interface PublishClipDeps {
  callSystem: CallSystemFn;
  notify: (message: string) => void;
  /** Clipboard writer for the Hub link (default `navigator.clipboard.writeText`). */
  copy?: (text: string) => Promise<void>;
  /** Copy the Hub link to the clipboard on success (default true). */
  copyLink?: boolean;
}

const defaultCopy = async (text: string): Promise<void> => {
  await navigator.clipboard.writeText(text);
};

/**
 * Publish a pod clip to Hub. Never throws: on success returns the clip with `hubShare.watchUrl`
 * (and copies the link); on failure it notifies, then returns the pod's current record (whose
 * `hubShare.status === "error"` drives the Retry action) — the pod clip itself is never touched.
 */
export async function publishClipToHub(clip: Pick<ClipRecord, "id" | "title">, deps: PublishClipDeps): Promise<{ ok: boolean; clip?: ClipRecord; error?: string }> {
  try {
    const res = await deps.callSystem("clips.publishToHub", { id: clip.id });
    const url = res.clip.hubShare?.watchUrl;
    let copied = false;
    if (url && deps.copyLink !== false) {
      try {
        await (deps.copy ?? defaultCopy)(url);
        copied = true;
      } catch { /* clipboard may be unavailable (window unfocused) */ }
    }
    deps.notify(copied ? `Uploaded "${res.clip.title}" to Hub · link copied` : `Uploaded "${res.clip.title}" to Hub`);
    return { ok: true, clip: res.clip };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.notify(`Hub upload failed (clip is still saved on your pod): ${message}`);
    let latest: ClipRecord | undefined;
    try { latest = (await deps.callSystem("clips.get", { id: clip.id })).clip; } catch { /* pod unreachable */ }
    return { ok: false, error: message, ...(latest ? { clip: latest } : {}) };
  }
}
