import { parseSemver } from "@helm/protocol";

export { compareSemver, isNewerVersion } from "@helm/protocol";

export function isStableVersion(version: string): boolean {
  return parseSemver(version)?.pre.length === 0;
}
