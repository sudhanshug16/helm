/**
 * Verification rules before replacing `/Applications/Helm.app` on macOS.
 * Shared by helmd's updater. Not re-exported from `@helm/protocol` (the browser bundle must stay `fs`-free):
 * import `@helm/protocol/mac-app-node`. The Mac app has the same rules in Blood (apps/mac/src/install.blood).
 */
import { join } from "node:path";

const BUNDLE_ID = "dev.helm.desktop";

/** What macOS checks a new app for: Helm's id, signed by the developer with this team id. */
export const macAppRequirement = (team: string): string =>
  `identifier "${BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "${team}"`;

/** True when dotted numeric version `current` is at least `minimum` (e.g. `15.4` >= `15.0`, `14.7.1` < `15.0`). */
export function meetsMinimumMacOS(current: string, minimum: string): boolean {
  const a = current.trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  const b = minimum.trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

/**
 * Throws unless `next` may take the place of `installed`: of exactly `version`, supported by this Mac's macOS version,
 * with Helm's id, signed by whoever signed the one that is there. The checksum of a download comes from the same place
 * as the download, so nothing else says that it is Helm's. `run` resolves with what a command printed, and rejects when it fails.
 */
export async function checkMacApp(
  run: (command: string, args: string[]) => Promise<string>, { installed, next, version }: { installed: string; next: string; version: string },
): Promise<void> {
  const plist = join(next, "Contents/Info.plist");
  const found = (await run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", plist])).trim();
  if (found !== version) throw new Error(`The download has Helm ${found || "without a version"} in it, not ${version}.`);
  const minimum = (await run("/usr/libexec/PlistBuddy", ["-c", "Print :LSMinimumSystemVersion", plist]).catch(() => "")).trim();
  if (minimum) {
    const current = (await run("/usr/bin/sw_vers", ["-productVersion"]).catch(() => "")).trim();
    if (current && !meetsMinimumMacOS(current, minimum)) {
      throw new Error(`Helm ${version} requires macOS ${minimum} or newer (this Mac is running macOS ${current}).`);
    }
  }
  // codesign says this on stderr.
  const signed = await run("/bin/sh", ["-c", 'exec /usr/bin/codesign -dv "$1" 2>&1', "codesign", installed]);
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(signed)?.[1];
  if (!team) throw new Error("This Helm was built without a developer's signature, so it can't tell whether an update is Helm's. Install the new version by hand.");
  try {
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${macAppRequirement(team)}`, next]);
  } catch (error) {
    throw new Error(`The signature of the new Helm isn't right: ${error instanceof Error ? error.message : String(error)}`);
  }
}
