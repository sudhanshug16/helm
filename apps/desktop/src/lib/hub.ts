import type { HubConfigPatch, HubStatus } from "@helm/protocol";
import { hubAutomationsApi, type CallSystemFn } from "./helm-client";

/** Secret name for the user's Helm Hub API key (the raw key never goes into synced settings). */
export const HUB_API_KEY_SECRET = "hub_api_key";

/** Normalize a Hub base URL (`hub.example.com` → `https://hub.example.com`, no trailing slash). */
export function normalizeHubUrl(value: string): string {
  const entered = value.trim();
  if (!entered) return "";
  const url = new URL(entered.includes("://") ? entered : `https://${entered}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Use an http(s) Hub URL without credentials.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Store the raw API key in the pod's write-only secret store; returns its reference (`secret:hub_api_key`). */
export async function storeHubApiKey(callSystem: CallSystemFn, apiKey: string): Promise<string> {
  const { ref } = await callSystem("secrets.set", { name: HUB_API_KEY_SECRET, value: apiKey.trim() });
  return ref;
}

/** Save Hub settings: a newly typed key goes to the secret store first, then `hub.configure` gets only its reference. */
export async function saveHubSettings(callSystem: CallSystemFn, patch: HubConfigPatch, apiKey?: string): Promise<HubStatus> {
  const apiKeyRef = apiKey?.trim() ? await storeHubApiKey(callSystem, apiKey) : undefined;
  return hubAutomationsApi(callSystem).hubConfigure({ ...patch, ...(apiKeyRef && { apiKeyRef }) });
}

/* --------------------------- onboarding (Connect screen) --------------------------- */

export interface HubOnboarding { url: string; apiKey: string }

/** Held in memory only (never localStorage) until the first pod connection applies it. */
let pending: HubOnboarding | undefined;

export function setPendingHubOnboarding(value: HubOnboarding | undefined) {
  pending = value && value.url.trim() && value.apiKey.trim() ? { url: normalizeHubUrl(value.url), apiKey: value.apiKey.trim() } : undefined;
}
export const pendingHubOnboarding = () => pending;

/** Apply Hub URL + key entered on the Connect screen once a pod is live. Resolves `undefined` when nothing is pending. */
export async function applyPendingHubOnboarding(callSystem: CallSystemFn): Promise<HubStatus | undefined> {
  const next = pending;
  if (!next) return undefined;
  pending = undefined;
  return saveHubSettings(callSystem, { url: next.url, enabled: true }, next.apiKey);
}
