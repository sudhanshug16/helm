#!/usr/bin/env bun
/**
 * Vendor `playwright-core`'s runtime into `dist-electron/vendor/playwright-core/` so it ships inside `app.asar`
 * (electron-builder packages `dist-electron/**` but excludes `node_modules`). `electron/main.ts` is bundled with
 * `--external=playwright-core`; `electron/playwright-loader.ts` requires this copy first.
 *
 * playwright-core is pure JS with no dependencies and downloads no browsers on install. Skipped: type
 * declarations, the CLI (`bin/`, `cli.js`), the CLI / MCP tooling and its skill templates (`lib/tools/`, whose
 * `*.spec.ts` templates would otherwise be picked up by `bun test`), the trace-viewer / dashboard web bundle
 * (`lib/vite/`), TypeScript sources and source maps. Everything `index.js` loads lives in `lib/*.js`.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const ROOT_FILES = ["package.json", "index.js", "index.mjs", "browsers.json", "LICENSE", "NOTICE", "ThirdPartyNotices.txt"];
const SKIPPED_LIB_DIRS = new Set(["vite", "tools"]);

function keep(srcRoot: string, path: string): boolean {
  const rel = relative(srcRoot, path).split(sep);
  if (rel[0] === "lib" && rel[1] && SKIPPED_LIB_DIRS.has(rel[1])) return false;
  return !/\.(?:[cm]?ts|tsx|map)$/.test(path);
}

function dirSize(path: string): number {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, name) => sum + dirSize(join(path, name)), 0);
}

export function preparePlaywrightCore(desktopDir = DESKTOP_DIR): { outDir: string; version: string; bytes: number } {
  const req = createRequire(join(desktopDir, "package.json"));
  const pkgPath = req.resolve("playwright-core/package.json");
  const srcRoot = dirname(pkgPath);
  const { version } = req(pkgPath) as { version: string };
  const outDir = join(desktopDir, "dist-electron", "vendor", "playwright-core");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const name of ROOT_FILES) {
    const src = join(srcRoot, name);
    if (existsSync(src)) cpSync(src, join(outDir, name));
  }
  cpSync(join(srcRoot, "lib"), join(outDir, "lib"), { recursive: true, filter: (src) => keep(srcRoot, src) });

  // Smoke test: the vendored copy must load on its own.
  const vendored = createRequire(join(outDir, "package.json"))(outDir) as { chromium?: { connectOverCDP?: unknown } };
  if (typeof vendored.chromium?.connectOverCDP !== "function") {
    throw new Error(`vendored playwright-core at ${outDir} does not expose chromium.connectOverCDP`);
  }
  return { outDir, version, bytes: dirSize(outDir) };
}

if (import.meta.main) {
  const { outDir, version, bytes } = preparePlaywrightCore();
  console.log(`playwright-core ${version} vendored -> ${outDir} (${(bytes / 1024 / 1024).toFixed(1)} MiB)`);
}
