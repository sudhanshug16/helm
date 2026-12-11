/**
 * Bundles the Electron main process (`electron/main.ts` → `dist-electron/main.cjs`).
 *
 * Same output as `bun build --target=node --format=cjs --external=electron
 * --external=playwright-core`, plus:
 * - `__HELM_SENTRY_DSN__` is replaced with `HELM_SENTRY_DSN` from the build
 *   environment (the release workflow passes `secrets.SENTRY_DSN`; empty for
 *   local builds, which keeps crash reporting off unless set at runtime).
 * - When `SENTRY_AUTH_TOKEN` is set, an external `main.cjs.map` (no
 *   `sourceMappingURL` comment) is written for upload; the release workflow
 *   deletes it before packaging. Bun's own `//# debugId` comment is removed so
 *   `sentry-cli sourcemaps inject` adds a debug id together with the runtime
 *   snippet the SDK reads (it skips files that already carry a debug id).
 *
 * `@sentry/electron/main` is bundled (no node_modules ship in the asar).
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Drop Bun's `//# debugId=` comment (JS) / `debugId` field (map) so `sentry-cli` can inject its own. */
export function stripBunDebugId(code: string): string {
  return code.replace(/\n?\/\/# debugId=[0-9A-Fa-f-]+\s*$/, "\n");
}

export function mainBuildDefines(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return {
    __HELM_SENTRY_DSN__: JSON.stringify(env.HELM_SENTRY_DSN?.trim() ?? ""),
    __HELM_BACKEND_SENTRY_DSN__: JSON.stringify(env.HELM_BACKEND_SENTRY_DSN?.trim() ?? ""),
  };
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const withMaps = !!process.env.SENTRY_AUTH_TOKEN?.trim();
  const result = await Bun.build({
    entrypoints: [join(root, "electron/main.ts")],
    outdir: join(root, "dist-electron"),
    naming: "main.cjs",
    target: "node",
    format: "cjs",
    external: ["electron", "playwright-core"],
    define: mainBuildDefines(),
    sourcemap: withMaps ? "external" : "none",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  if (withMaps) {
    const js = join(root, "dist-electron/main.cjs");
    const mapPath = `${js}.map`;
    writeFileSync(js, stripBunDebugId(readFileSync(js, "utf8")));
    const map = JSON.parse(readFileSync(mapPath, "utf8")) as Record<string, unknown>;
    delete map.debugId;
    delete map.debug_id;
    writeFileSync(mapPath, JSON.stringify(map));
  } else {
    // Never leave a stale map from an earlier upload build where electron-builder would package it.
    rmSync(join(root, "dist-electron/main.cjs.map"), { force: true });
  }
  for (const output of result.outputs) console.log(`  ${output.path.slice(root.length + 1)}  ${(output.size / 1024 / 1024).toFixed(2)} MB`);
  console.log(`main.cjs: crash reporting DSN ${mainBuildDefines().__HELM_SENTRY_DSN__ === '""' ? "not set (disabled unless HELM_SENTRY_DSN is set at runtime)" : "baked in"}${withMaps ? ", source map written" : ""}`);
}
