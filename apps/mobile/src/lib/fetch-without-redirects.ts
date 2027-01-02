import type { ExternalImageFetch } from "@helm/protocol";
import { fetch as expoFetch } from "expo/fetch";

/**
 * React Native's global `fetch` ignores `redirect: "manual"` and follows every redirect before
 * the caller can check where it leads. Expo's native one stops at the redirect.
 */
export const fetchWithoutRedirects: ExternalImageFetch = async (url, init) =>
  (await expoFetch(url, {
    method: init?.method ?? "GET",
    credentials: "omit",
    redirect: "manual",
    ...(init?.signal ? { signal: init.signal } : {}),
  })) as unknown as Response;
