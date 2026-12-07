/**
 * App version for Expo/Android builds. The release workflow sets HELM_RELEASE_VERSION (X.Y.Z or
 * X.Y.Z-pre, optional leading v); local builds fall back to DEFAULT_RELEASE_VERSION.
 *
 * Android `versionCode` must increase with every release for a sideloaded APK to install over the
 * previous one, so it is derived as major * 10000 + minor * 100 + patch (minor/patch < 100).
 */
export const DEFAULT_RELEASE_VERSION = "0.1.0";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

export function resolveReleaseVersion(raw: string | undefined): { version: string; versionCode: number } {
  const version = raw?.trim() ? raw.trim().replace(/^v/, "") : DEFAULT_RELEASE_VERSION;
  const match = SEMVER.exec(version);
  if (!match) throw new Error(`HELM_RELEASE_VERSION '${raw}' is not a valid version (expected X.Y.Z[-pre])`);
  const [major, minor, patch] = match.slice(1, 4).map(Number) as [number, number, number];
  if (minor > 99 || patch > 99) throw new Error(`HELM_RELEASE_VERSION '${version}': minor and patch must be < 100 to derive a monotonic versionCode`);
  return { version, versionCode: Math.max(1, major * 10000 + minor * 100 + patch) };
}
