import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Single canonical list of every company-originated cache/artifact directory
 * stored under `<dataDir>` on this computer.
 *
 * Used by sign-out, disable (`401 account_disabled`), and disconnect so no
 * company records, screenshots, schema snapshots, or ledgers stay behind.
 *
 * Any new cache directory written under `<dataDir>` by `packages/daemon/src/apps/`
 * MUST be registered here (enforced by tests).
 */
export const APPS_CACHE_DIR = "apps-cache";
export const APP_LOOKS_DIR = "app-looks";
export const LEGACY_APP_CACHE_DIR = "app-cache";
export const LEGACY_ANSWER_CACHE_DIR = "answer-cache";

export const COMPANY_CACHE_DIRS: readonly string[] = [
  APPS_CACHE_DIR,
  APP_LOOKS_DIR,
  LEGACY_APP_CACHE_DIR,
  LEGACY_ANSWER_CACHE_DIR,
] as const;

/** Synchronously remove every directory in `COMPANY_CACHE_DIRS` under `dataDir`. */
export function purgeCompanyDiskCaches(dataDir: string): boolean {
  let purged = false;
  for (const dirName of COMPANY_CACHE_DIRS) {
    const full = join(dataDir, dirName);
    if (!existsSync(full)) continue;
    try {
      for (const entry of readdirSync(full)) {
        rmSync(join(full, entry), { recursive: true, force: true });
      }
      rmSync(full, { recursive: true, force: true });
      purged = true;
    } catch {
      // best effort
    }
  }
  return purged;
}
