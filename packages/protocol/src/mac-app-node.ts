/**
 * Helm has two apps for the Mac: the one everybody gets, made with Electron, and a small one without it (apps/mac). Both are
 * `/Applications/Helm.app` with one id and one developer's signature, so the small one says what it is in its Info.plist, and
 * each only ever updates to itself. Shared by the Electron app's updater and helmd's. Not re-exported from `@helm/protocol`
 * (the browser bundle must stay `fs`-free): import `@helm/protocol/mac-app-node`. The small app has the same rules in Blood
 * (apps/mac/src/install.blood).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const BUNDLE_ID = "dev.helm.desktop";
/** In the Info.plist of the small app alone. */
export const SMALL_APP_MARK = "HelmSmallApp";

/** Throws when there is no whole app: then nobody may guess which one it is. */
export function isSmallApp(app: string): boolean {
  return readFileSync(join(app, "Contents/Info.plist")).includes(SMALL_APP_MARK);
}

/** What macOS checks a new app for: Helm's id, signed by the developer with this team id. */
export const macAppRequirement = (team: string): string =>
  `identifier "${BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "${team}"`;

/**
 * Throws unless `next` may take the place of `installed`: the same one of the two apps, of exactly `version`, with Helm's id,
 * signed by whoever signed the one that is there. The checksum of a download comes from the same place as the download, so
 * nothing else says that it is Helm's. `run` resolves with what a command printed, and rejects when it fails.
 */
export async function checkMacApp(
  run: (command: string, args: string[]) => Promise<string>, { installed, next, version }: { installed: string; next: string; version: string },
): Promise<void> {
  if (isSmallApp(next) !== isSmallApp(installed)) throw new Error("The download has Helm's other Mac app in it. That one is only put in by hand.");
  const found = (await run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(next, "Contents/Info.plist")])).trim();
  if (found !== version) throw new Error(`The download has Helm ${found || "without a version"} in it, not ${version}.`);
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
