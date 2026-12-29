import { call } from "ardia/browser";
import { get, set } from "ardia/storage";
import { askUrl } from "./model";
import { helm } from "./store";

const secret = () => {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes); else for (let i = 0; i < 16; i++) bytes[i] = Math.random() * 256;
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};
type Provider = { keyword?: string; title?: string; url?: string };
export const KEYWORD = "h";

/** What the New Tab page tells people to type: nothing once the entry is gone. */
export async function refreshAsk() {
  const key = await get("askKey") as string | null;
  if (!key) return;
  const { omniboxProviders } = await call("settings.get", { keys: ["omniboxProviders"] }) as { omniboxProviders?: Provider[] };
  const now = (Array.isArray(omniboxProviders) ? omniboxProviders : []).find((item) => item.url?.includes(`&key=${key}`))?.keyword ?? "";
  if (now !== helm.asks) { helm.asks = now; helm.changed(); }
}

/**
 * "h", a space and a question in the address bar or a New Tab starts a chat. The key in the entry tells Helm's page
 * that the words were typed there: a website that links to the same page doesn't have it, so its words only wait in
 * the field. The list is the person's setting: other entries stay, and an entry they removed isn't added again.
 */
export async function offerAsk(base: string): Promise<string> {
  let key = await get("askKey") as string | null;
  if (!key) await set("askKey", key = secret());
  const { omniboxProviders } = await call("settings.get", { keys: ["omniboxProviders"] }) as { omniboxProviders?: Provider[] };
  const all = Array.isArray(omniboxProviders) ? omniboxProviders : [];
  const url = askUrl(base, key);
  const at = all.findIndex((item) => item.url?.includes(`&key=${key}`));
  const added = await get("askAdded");
  if (at < 0 && (added || all.some((item) => item.keyword === KEYWORD))) return key;
  helm.asks = at < 0 ? KEYWORD : all[at].keyword ?? "";
  if (at < 0 || all[at].url !== url) {
    const next = at < 0 ? [...all, { keyword: KEYWORD, title: "Ask Helm", url }] : all.map((item, index) => index === at ? { ...item, url } : item);
    await call("settings.set", { values: { omniboxProviders: next } });
  }
  if (!added) await set("askAdded", true);
  helm.changed();
  return key;
}
