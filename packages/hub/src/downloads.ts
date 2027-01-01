import type { FetchLike } from "./context";

/** Where Helm's builds are published. */
const REPO = "sudhanshug16/helm";
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;

export type System = "mac" | "linux" | "linux-arm64" | "windows" | "android" | "iphone" | "other";

/** The system a browser says it runs on. */
export function systemOf(userAgent: string): System {
  if (/android/i.test(userAgent)) return "android";
  if (/iphone|ipad|ipod/i.test(userAgent)) return "iphone";
  if (/macintosh|mac os x/i.test(userAgent)) return "mac";
  if (/windows/i.test(userAgent)) return "windows";
  if (/linux/i.test(userAgent)) {
    if (/aarch64|arm64/i.test(userAgent)) return "linux-arm64";
    return /armv/i.test(userAgent) ? "other" : "linux";
  }
  return "other";
}

/** The file for each system, by the end of its name. The names come from apps/mac/scripts/build*.{sh,ps1} and release.yml. */
const FILES: Record<string, RegExp> = {
  mac: /^Helm_[\w.-]+_aarch64\.dmg$/,
  linux: /^Helm_[\w.-]+_amd64\.AppImage$/,
  deb: /^Helm_[\w.-]+_amd64\.deb$/,
  "linux-arm64": /^Helm_[\w.-]+_aarch64\.AppImage$/,
  "deb-arm64": /^Helm_[\w.-]+_arm64\.deb$/,
  windows: /^Helm_[\w.-]+_x64\.exe$/,
  "windows-zip": /^Helm_[\w.-]+_x64\.zip$/,
  android: /^helm-android-[\w.-]+\.apk$/,
};

const KEEP_MS = 10 * 60_000;

/** Finds the newest build for a system: its address, or the releases page when there is none or GitHub does not answer. */
export function createDownloads(fetcher: FetchLike): (system: string) => Promise<string> {
  let files = new Map<string, string>();
  let askAgainAt = 0;
  return async (system) => {
    if (!Object.hasOwn(FILES, system)) return RELEASES_PAGE;
    if (Date.now() >= askAgainAt) {
      // GitHub allows few requests, so one that failed is not repeated at once either.
      askAgainAt = Date.now() + 60_000;
      try {
        const res = await fetcher(new Request(`https://api.github.com/repos/${REPO}/releases?per_page=10`, {
          headers: { accept: "application/vnd.github+json", "user-agent": "helm-hub" }, signal: AbortSignal.timeout(8_000),
        }));
        if (res.ok) {
          files = newestFiles(await res.json());
          askAgainAt = Date.now() + KEEP_MS;
        }
      } catch { /* what was known before, or the releases page */ }
    }
    return files.get(system) ?? RELEASES_PAGE;
  };
}

/** A release can lack a build that failed, so each system gets the newest release that has one. */
function newestFiles(releases: unknown): Map<string, string> {
  const files = new Map<string, string>();
  for (const release of Array.isArray(releases) ? releases as { draft?: boolean; prerelease?: boolean; assets?: { name?: string; browser_download_url?: string }[] }[] : []) {
    if (release.draft || release.prerelease) continue;
    for (const { name, browser_download_url: url } of release.assets ?? []) {
      if (!name || !url?.startsWith(`https://github.com/${REPO}/releases/download/`)) continue;
      for (const [system, pattern] of Object.entries(FILES)) if (!files.has(system) && pattern.test(name)) files.set(system, url);
    }
  }
  return files;
}
