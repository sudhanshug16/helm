import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { downloadBytes, RELEASE_DOWNLOAD, UpdateRepo, UpdateVersion, type DownloadLimits } from "@helm/protocol";
import { isStableVersion } from "./semver";

export const CHECKSUM_NAME = "SHA256SUMS.txt";
export const platformKey = (os = process.platform as string, arch = process.arch as string): string =>
  `${os === "windows" ? "win32" : os === "macos" ? "darwin" : os}-${arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : arch}`;

export interface ReleaseAsset {
  name: string;
  url: string;
  id?: number;
}
export interface Release {
  repo: string;
  version: string;
  tag: string;
  url: string;
  notes?: string;
  publishedAt?: string;
  stable: boolean;
  assets: Map<string, ReleaseAsset>;
}

export function daemonAsset(release: Release, platform: string): ReleaseAsset | undefined {
  if (!/^(?:darwin|linux)-(?:arm64|x64)$|^win32-x64$/.test(platform)) return undefined;
  const suffix = platform === "win32-x64" ? "windows-x64.zip" : `${platform}.tar.gz`;
  return release.assets.get(`helmd-${release.version}-${suffix}`);
}

/** Which app is installed. `small`: the Mac app without Electron (apps/mac), which only updates to itself. */
export type DesktopKind = "app" | "small" | "appimage" | "deb" | "windows";
/** The files of the apps that can update themselves, as `<name>_<version>_<rest>`. A .deb is apt's. */
const desktopFiles: Record<string, Partial<Record<DesktopKind, readonly [name: string, rest: string]>>> = {
  "darwin-arm64": { app: ["Helm", "aarch64.dmg"], small: ["Helm-Small", "aarch64.dmg"] },
  "darwin-x64": { app: ["Helm", "x64.dmg"] },
  "linux-x64": { appimage: ["Helm", "amd64.AppImage"] },
  "linux-arm64": { appimage: ["Helm", "aarch64.AppImage"] },
  "win32-x64": { windows: ["Helm", "x64.zip"] },
};
export function desktopAsset(release: Release, platform: string, kind: DesktopKind): ReleaseAsset | undefined {
  const file = desktopFiles[platform]?.[kind];
  return file && release.assets.get(`${file[0]}_${release.version}_${file[1]}`);
}
/** For the apps themselves. The small one goes by a platform of its own, `darwin-arm64-small`, so that neither takes the other's file. */
export function desktopCommandAssets(release: Release) {
  return Object.entries(desktopFiles).flatMap(([platform, kinds]) => (Object.keys(kinds) as DesktopKind[]).flatMap((kind) => {
    const asset = desktopAsset(release, platform, kind);
    return asset ? [{ platform: kind === "small" ? `${platform}-small` : platform, name: asset.name, url: asset.url }] : [];
  }));
}

export function parseSha256Sums(text: string): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f\d]{64})[ \t]+\*?([^\s/\\]+)$/i.exec(line.trim());
    if (!match) continue;
    const hash = match[1]!;
    const name = match[2]!;
    if (hashes.has(name)) throw new Error(`Duplicate SHA-256 checksum for ${name}`);
    hashes.set(name, hash.toLowerCase());
  }
  return hashes;
}

type ReleaseResponse = {
  tag_name?: string;
  body?: string | null;
  published_at?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  assets?: { name: string; browser_download_url: string; id?: number }[];
};

const trustedAssetHosts = new Set([
  "github.com", "api.github.com", "release-assets.githubusercontent.com",
  "objects.githubusercontent.com", "github-releases.githubusercontent.com",
]);

type ReleaseFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

export class ReleaseClient {
  private readonly cache = new Map<string, { etag: string | null; release: Release }>();
  private readonly fetch: ReleaseFetch;
  private readonly userAgent: string;

  constructor(version: string, private readonly options: {
    fetch?: ReleaseFetch;
    token?: string;
    openFile?: typeof open;
    limits?: DownloadLimits;
  } = {}) {
    this.fetch = options.fetch ?? fetch;
    this.userAgent = `helmd/${version}`;
  }

  async release(repo: string, target?: string): Promise<Release> {
    UpdateRepo.parse(repo);
    const endpoint = target ? `tags/${encodeURIComponent(`v${UpdateVersion.parse(target).replace(/^v/, "")}`)}` : "latest";
    const url = `https://api.github.com/repos/${repo}/releases/${endpoint}`;
    const cached = this.cache.get(url);
    const headers = this.headers("application/vnd.github+json", true);
    if (cached?.etag) headers.set("If-None-Match", cached.etag);
    const response = await this.fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (response.status === 304 && cached) return cached.release;
    if (response.status === 403 || response.status === 429) {
      await response.body?.cancel();
      try {
        return await this.releaseViaWeb(repo, target);
      } catch {
        throw new Error(`GitHub release check failed for ${repo} (HTTP ${response.status})`);
      }
    }
    if (!response.ok) throw new Error(`GitHub release check failed for ${repo} (HTTP ${response.status})`);
    const raw = (await response.json()) as ReleaseResponse;
    const tag = UpdateVersion.parse(raw.tag_name);
    const version = tag.replace(/^v/, "");
    const stable = raw.prerelease !== true && isStableVersion(version);
    if (raw.draft || tag !== `v${version}` || (target && target.replace(/^v/, "") !== version) || (!target && !stable)) {
      throw new Error(`GitHub returned an unexpected release tag: ${tag}`);
    }
    const assets = new Map<string, ReleaseAsset>();
    for (const asset of raw.assets ?? []) {
      if (!/^[\w.+-]+$/.test(asset.name)) continue;
      const path = `/${repo}/releases/download/${tag}/${asset.name}`;
      const url = new URL(asset.browser_download_url);
      if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash ||
          decodeURIComponent(url.pathname) !== path || assets.has(asset.name)) {
        throw new Error(`Unexpected GitHub download URL for ${asset.name}`);
      }
      assets.set(asset.name, { name: asset.name, url: url.href, id: asset.id });
    }
    const release = {
      repo, version, tag, stable, assets, url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
      notes: raw.body ?? undefined, publishedAt: raw.published_at ?? undefined,
    };
    if (this.cache.size >= 32) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(url, { etag: response.headers.get("etag"), release });
    return release;
  }

  /**
   * Public-repo fallback when `api.github.com` is rate-limited (HTTP 403/429):
   * resolves the tag from `github.com/<repo>/releases/latest` (redirect, no API
   * quota) and reads the release's `SHA256SUMS.txt` to enumerate all assets.
   */
  private async releaseViaWeb(repo: string, target?: string): Promise<Release> {
    let tag: string;
    if (target) {
      tag = `v${UpdateVersion.parse(target).replace(/^v/, "")}`;
    } else {
      const latestUrl = `https://github.com/${repo}/releases/latest`;
      const res = await this.fetch(latestUrl, {
        headers: this.headers("text/html", false),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const location = res.headers.get("location");
      await res.body?.cancel();
      if (res.status < 300 || res.status >= 400 || !location) {
        throw new Error(`GitHub web latest redirect failed for ${repo} (HTTP ${res.status})`);
      }
      const targetUrl = new URL(location, latestUrl);
      const prefix = `/${repo}/releases/tag/`;
      if (targetUrl.origin !== "https://github.com" || !targetUrl.pathname.startsWith(prefix)) {
        throw new Error(`Unexpected GitHub release redirect for ${repo}`);
      }
      tag = UpdateVersion.parse(decodeURIComponent(targetUrl.pathname.slice(prefix.length)));
    }
    const version = tag.replace(/^v/, "");
    const stable = isStableVersion(version);
    if (tag !== `v${version}` || (target && target.replace(/^v/, "") !== version) || (!target && !stable)) {
      throw new Error(`GitHub returned an unexpected release tag: ${tag}`);
    }
    const checksumAsset: ReleaseAsset = {
      name: CHECKSUM_NAME,
      url: `https://github.com/${repo}/releases/download/${tag}/${CHECKSUM_NAME}`,
    };
    const stub: Release = {
      repo, version, tag, stable, assets: new Map([[CHECKSUM_NAME, checksumAsset]]),
      url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    };
    const sums = parseSha256Sums(await (await this.download(stub, checksumAsset, AbortSignal.timeout(30_000))).text());
    for (const name of sums.keys()) {
      if (!/^[\w.+-]+$/.test(name) || stub.assets.has(name)) continue;
      stub.assets.set(name, { name, url: `https://github.com/${repo}/releases/download/${tag}/${name}` });
    }
    return stub;
  }

  async checksums(release: Release): Promise<Map<string, string>> {
    const asset = release.assets.get(CHECKSUM_NAME);
    if (!asset) throw new Error(`Release ${release.tag} is missing ${CHECKSUM_NAME}`);
    const response = await this.download(release, asset, AbortSignal.timeout(30_000));
    return parseSha256Sums(await response.text());
  }

  async downloadVerified(
    release: Release, asset: ReleaseAsset, sums: ReadonlyMap<string, string>, path: string,
    onProgress: (progress?: number) => void = () => {},
    onVerify: () => void = () => {},
  ): Promise<void> {
    const expected = sums.get(asset.name);
    if (!expected || !/^[a-f\d]{64}$/i.test(expected)) throw new Error(`Missing SHA-256 checksum for ${asset.name}`);
    const file = await (this.options.openFile ?? open)(path, "wx", 0o600);
    const hash = createHash("sha256");
    let size: number | undefined;
    let downloaded = 0;
    let lastPercent = -1;
    try {
      const chunks = downloadBytes((headers, signal) => this.download(release, asset, signal, headers), this.options.limits ?? RELEASE_DOWNLOAD, (bytes) => {
        size = bytes;
        onProgress(size ? 0 : undefined);
      });
      for await (const chunk of chunks) {
        for (let offset = 0; offset < chunk.byteLength;) {
          const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
          if (!bytesWritten) throw new Error(`Could not write ${asset.name}`);
          offset += bytesWritten;
        }
        hash.update(chunk);
        downloaded += chunk.byteLength;
        const percent = size ? Math.min(100, Math.floor(downloaded * 100 / size)) : -1;
        if (percent > lastPercent) {
          lastPercent = percent;
          onProgress(percent);
        }
      }
      onVerify();
      if (!downloaded || hash.digest("hex") !== expected.toLowerCase()) {
        throw new Error(`SHA-256 checksum mismatch for ${asset.name}`);
      }
    } finally {
      await file.close();
    }
  }

  private headers(accept: string, authorized: boolean): Headers {
    const headers = new Headers({ accept, "User-Agent": this.userAgent });
    if (authorized && this.options.token) headers.set("Authorization", `Bearer ${this.options.token}`);
    return headers;
  }

  private async download(release: Release, asset: ReleaseAsset, signal: AbortSignal, extra: Record<string, string> = {}): Promise<Response> {
    const api = !!(this.options.token && Number.isSafeInteger(asset.id) && asset.id! > 0);
    let url = new URL(api ? `https://api.github.com/repos/${release.repo}/releases/assets/${asset.id}` : asset.url);
    for (let redirects = 0; redirects < 5; redirects++) {
      if (url.protocol !== "https:" || url.port || url.username || url.password || !trustedAssetHosts.has(url.hostname)) {
        throw new Error(`Unexpected GitHub download host for ${asset.name}`);
      }
      const headers = this.headers("application/octet-stream", api && redirects === 0);
      for (const [name, value] of Object.entries(extra)) headers.set(name, value);
      const response = await this.fetch(url, { headers, redirect: "manual", signal });
      if (response.ok) return response;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (response.status < 300 || response.status >= 400 || !location) {
        throw new Error(`Download failed for ${asset.name} (HTTP ${response.status})`);
      }
      url = new URL(location, url);
    }
    throw new Error(`Too many download redirects for ${asset.name}`);
  }
}
