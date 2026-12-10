#!/usr/bin/env bun
/**
 * Download, SHA-256 verify, and unpack pre-installed browser extensions (uBlock Origin from gorhill/uBlock)
 * into `apps/desktop/resources/extensions/` so Electron packages them via `extraResources`.
 *
 * Idempotent: skips network fetch when `.helm-ext-version` already matches the pinned release.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface BundledExtensionSpec {
  id: string;
  name: string;
  version: string;
  url: string;
  sha256: string;
  /** Optional subfolder inside the zip that contains manifest.json. */
  innerDir?: string;
}

export const BUNDLED_EXTENSIONS: readonly BundledExtensionSpec[] = [
  {
    id: "ublock-origin",
    name: "uBlock Origin",
    version: "1.77.4",
    url: "https://github.com/gorhill/uBlock/releases/download/1.77.4/uBlock0_1.77.4.chromium.zip",
    sha256: "fe5c6ed9c6edfaf0dce1cff875b2629f647be40b8ac571c1a5f8fece8d22e5c4",
    innerDir: "uBlock0.chromium",
  },
];

export function extractZip(zipPath: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  const result = process.platform === "win32"
    ? Bun.spawnSync(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
        { stdio: ["ignore", "pipe", "pipe"] },
      )
    : Bun.spawnSync(["unzip", "-q", "-o", zipPath, "-d", destDir], { stdio: ["ignore", "pipe", "pipe"] });
  if (result.exitCode !== 0) {
    const stderr = Buffer.from(result.stderr ?? []).toString("utf8").trim();
    throw new Error(`Failed to extract ${zipPath}: ${stderr || `exit ${result.exitCode}`}`);
  }
}

async function downloadWithRetry(url: string, attempts = 3): Promise<Buffer> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (i < attempts) await new Promise((r) => setTimeout(r, i * 1500));
    }
  }
  throw lastErr;
}

export async function prepareBundledExtensions(desktopDir = DESKTOP_DIR): Promise<void> {
  const root = join(desktopDir, "resources", "extensions");
  mkdirSync(root, { recursive: true });

  for (const spec of BUNDLED_EXTENSIONS) {
    const targetDir = join(root, spec.id);
    const markerPath = join(targetDir, ".helm-ext-version");
    const manifestPath = join(targetDir, "manifest.json");
    if (existsSync(manifestPath) && existsSync(markerPath)) {
      const current = readFileSync(markerPath, "utf8").trim();
      if (current === `${spec.version}:${spec.sha256}`) {
        console.log(`extension ${spec.name} ${spec.version} already cached at ${targetDir}`);
        continue;
      }
    }

    console.log(`downloading ${spec.name} ${spec.version} from ${spec.url}`);
    const bytes = await downloadWithRetry(spec.url);
    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== spec.sha256) {
      throw new Error(`SHA-256 mismatch for ${spec.name} ${spec.version}: expected ${spec.sha256}, got ${actualSha}`);
    }

    const workDir = mkdtempSync(join(tmpdir(), `helm-ext-${spec.id}-`));
    try {
      const zipPath = join(workDir, `${spec.id}.zip`);
      const extractDir = join(workDir, "extracted");
      writeFileSync(zipPath, bytes);
      extractZip(zipPath, extractDir);

      const sourceDir = spec.innerDir && existsSync(join(extractDir, spec.innerDir, "manifest.json"))
        ? join(extractDir, spec.innerDir)
        : extractDir;
      if (!existsSync(join(sourceDir, "manifest.json"))) {
        throw new Error(`Extracted ${spec.name} archive did not contain manifest.json`);
      }

      rmSync(targetDir, { recursive: true, force: true });
      mkdirSync(targetDir, { recursive: true });
      cpSync(sourceDir, targetDir, { recursive: true });
      writeFileSync(markerPath, `${spec.version}:${spec.sha256}\n`, "utf8");
      console.log(`extension ${spec.name} ${spec.version} ready at ${targetDir}`);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  await prepareBundledExtensions();
}
