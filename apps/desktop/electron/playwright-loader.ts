/**
 * Loads `playwright-core` for the Electron main process. Packaged builds ship a
 * pruned copy at `dist-electron/vendor/playwright-core/` (next to `main.cjs`,
 * inside `app.asar`; see `scripts/prepare-playwright-core.ts`) because
 * `node_modules` is excluded from the app; dev builds and `bun test` fall back
 * to the workspace dependency.
 */
import { join } from "node:path";

export type PlaywrightCore = typeof import("playwright-core");

/** Candidate module ids: the vendored copy in `<appRoot>/dist-electron/`, then the workspace dependency. */
export function playwrightCandidates(appRoot?: string): string[] {
  return [...(appRoot ? [join(appRoot, "dist-electron", "vendor", "playwright-core")] : []), "playwright-core"];
}

export function loadPlaywrightCore(
  load: (id: string) => unknown = (id) => require(id),
  candidates: string[] = playwrightCandidates(),
): PlaywrightCore {
  const errors: string[] = [];
  for (const id of candidates) {
    try {
      const mod = load(id) as PlaywrightCore | undefined;
      if (mod && typeof mod.chromium?.connectOverCDP === "function") return mod;
      errors.push(`${id}: missing chromium.connectOverCDP`);
    } catch (error) {
      errors.push(`${id}: ${error instanceof Error ? error.message.split("\n", 1)[0] : String(error)}`);
    }
  }
  throw new Error(`playwright-core could not be loaded (${errors.join("; ")})`);
}
