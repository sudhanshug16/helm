#!/usr/bin/env bun
/**
 * Copy `electron-chrome-extensions`'s preload script next to `dist-electron/main.cjs` and patch it for Electron 45+:
 *  1. In Electron 45, MV2 extension background pages (`contextIsolation: false`) replace `window.chrome` right
 *     after preload execution, wiping injected APIs (`chrome.browserAction`, `chrome.tabs`, `chrome.windows`, etc.).
 *     Installing a `window.chrome` setter re-applies the extension APIs onto the fresh object immediately.
 *  2. Strip `if (true) { console.log(fnName, ...); }` debug spam that ships in the upstream build.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function patchExtensionPreloadSource(source: string): string {
  let out = source;

  // 1. Silence verbose upstream debug logging on every chrome.* API call.
  out = out.replace(/if \(true\) \{\s*console\.log\(fnName,[^\n]*\);\s*\}/g, "if (false) {}");

  // 2. Preserve injected chrome.* APIs when Electron 45+ replaces `window.chrome` on MV2 extension pages.
  const target = `    if (!process.contextIsolated) {
      console.warn(\`injectExtensionAPIs: context isolation disabled in \${location.href}\`);
      mainWorldScript();
      return;
    }`;
  const replacement = `    if (!process.contextIsolated) {
      const runInject = () => {
        try {
          globalThis.electron = electronContext;
          mainWorldScript();
        } catch {}
      };
      runInject();
      let currentChrome = globalThis.chrome;
      try {
        Object.defineProperty(globalThis, "chrome", {
          configurable: true,
          enumerable: true,
          get() { return currentChrome; },
          set(v) {
            currentChrome = v;
            if (v && typeof v === "object" && !Object.isFrozen(v)) {
              runInject();
            }
          },
        });
      } catch {}
      return;
    }`;

  if (!out.includes(target)) {
    throw new Error("Expected contextIsolated guard not found in electron-chrome-extensions preload; verify upstream update.");
  }
  out = out.replace(target, replacement);
  return out;
}

export function prepareExtensionPreload(desktopDir = DESKTOP_DIR): string {
  const req = createRequire(join(desktopDir, "package.json"));
  const srcPath = req.resolve("electron-chrome-extensions/preload");
  const outDir = join(desktopDir, "dist-electron");
  const outPath = join(outDir, "chrome-extension-api.preload.cjs");
  mkdirSync(outDir, { recursive: true });
  rmSync(join(outDir, "chrome-extension-api.preload.js"), { force: true });
  const raw = readFileSync(srcPath, "utf8");
  const patched = patchExtensionPreloadSource(raw);
  writeFileSync(outPath, patched, "utf8");
  return outPath;
}

if (import.meta.main) {
  const outPath = prepareExtensionPreload();
  console.log(`chrome-extension-api.preload.cjs ready -> ${outPath}`);
}
