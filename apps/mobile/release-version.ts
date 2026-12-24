/**
 * App version for Expo/Android builds. The release workflow sets HELM_RELEASE_VERSION (X.Y.Z or
 * X.Y.Z-pre, optional leading v); local builds fall back to DEFAULT_RELEASE_VERSION.
 *
 * Android `versionCode` must increase with every release for a sideloaded APK to install over the
 * previous one, so it is derived as major * 10_000_000 + minor * 10_000 + patch
 * (major <= 200, minor < 1000, patch < 10000; strictly greater than legacy 0.1.0–0.1.99 codes 100–199).
 */
export const DEFAULT_RELEASE_VERSION = "0.1.0";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

export function resolveReleaseVersion(raw: string | undefined): { version: string; versionCode: number } {
  const version = raw?.trim() ? raw.trim().replace(/^v/, "") : DEFAULT_RELEASE_VERSION;
  const match = SEMVER.exec(version);
  if (!match) throw new Error(`HELM_RELEASE_VERSION '${raw}' is not a valid version (expected X.Y.Z[-pre])`);
  const [major, minor, patch] = match.slice(1, 4).map(Number) as [number, number, number];
  if (major > 200 || minor > 999 || patch > 9999) {
    throw new Error(`HELM_RELEASE_VERSION '${version}': major (<=200), minor (<1000), and patch (<10000) must fit monotonic Android versionCode`);
  }
  return { version, versionCode: Math.max(1, major * 10_000_000 + minor * 10_000 + patch) };
}
