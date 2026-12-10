#!/usr/bin/env bun
/**
 * Copy `electron-chrome-extensions`'s preload script next to `dist-electron/main.cjs` and patch it for Electron 45+:
 *  1. In Electron 45, MV2 extension background pages (`contextIsolation: false`) replace `window.chrome` right
 *     after preload execution, wiping injected APIs (`chrome.browserAction`, `chrome.tabs`, `chrome.windows`, etc.).
 *     Installing a `window.chrome` setter re-applies the extension APIs onto the fresh object immediately.
 *  2. Strip `if (true) { console.log(fnName, ...); }` debug spam that ships in the upstream build.
 *  3. Drop the upstream `chrome.storage.managed`/`sync` -> `chrome.storage.local` alias, which made uBlock Origin
 *     recursively nest `cachedManagedStorage` into a multi-GiB value (92% CPU + OOM crash of the main process).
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

  // 3. Stop aliasing `chrome.storage.managed` / `chrome.storage.sync` to `chrome.storage.local`.
  //    uBlock Origin's `vAPI.adminStorage` sees `storage.managed`, reads it (= ALL of storage.local, including
  //    filter caches and the previous `cachedManagedStorage`) and writes it back as `cachedManagedStorage` on every
  //    launch. The value nests itself exponentially until the LevelDB write blows past ~2 GiB and the Electron main
  //    process pegs CPU and OOM-crashes in `SettingsStorageQuotaEnforcer::Set`. Leaving `managed`/`sync` undefined
  //    (like vanilla Electron) makes uBO disable admin settings & cloud sync cleanly.
  //    Also evict any (mild) leftover `cachedManagedStorage` key once per page; user filters live in other keys.
  const storageTarget = `        storage: {
          factory: (base) => {
            const local = base && base.local;
            return {
              ...base,
              // TODO: provide a backend for browsers to opt-in to
              managed: local,
              sync: local
            };
          }
        },`;
  const storageReplacement = `        storage: {
          factory: (base) => {
            const local = base && base.local;
            if (local && !globalThis.__helmCachedManagedStorageEvicted) {
              globalThis.__helmCachedManagedStorageEvicted = true;
              try {
                const pending = local.remove?.("cachedManagedStorage");
                if (pending && typeof pending.catch === "function") pending.catch(() => {});
              } catch {}
            }
            // Helm: do NOT alias managed/sync to local (self-nesting cachedManagedStorage OOM bomb in uBlock Origin).
            return { ...base };
          }
        },`;
  if (!out.includes(storageTarget)) {
    throw new Error("Expected storage factory (managed/sync -> local alias) not found in electron-chrome-extensions preload; verify upstream update.");
  }
  out = out.replace(storageTarget, storageReplacement);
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
