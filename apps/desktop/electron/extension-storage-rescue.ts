/**
 * Pre-load rescue for extension `chrome.storage.local` LevelDB folders poisoned by the old
 * `electron-chrome-extensions` `storage.managed -> storage.local` alias (uBlock Origin's self-nesting
 * `cachedManagedStorage` key, which can grow to multiple GiB and OOM-crash the Electron main process).
 *
 * Pure Node (no Electron runtime imports) so Bun unit tests can import it directly.
 */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Healthy uBlock Origin `Local Extension Settings` is ~5–25 MB. */
export const POISONED_EXTENSION_STORAGE_MAX_BYTES = 128 * 1024 * 1024;
const POISON_MARKER = Buffer.from("cachedManagedStorage", "ascii");
const SCAN_CHUNK_BYTES = 256 * 1024;

export interface PurgePoisonedExtensionStorageOptions {
  /** Electron partition name without the `persist:` prefix (default `helm-browser`). */
  partition?: string;
  /** Directory size above which an extension's storage is considered runaway (default 128 MB). */
  maxBytes?: number;
}

export interface PurgedExtensionStorage {
  dir: string;
  reason: "marker" | "size";
  bytes: number;
}

/** Stream a file in bounded chunks looking for `needle`; never holds more than one chunk (+ overlap) in memory. */
export function fileContainsBytes(path: string, needle: Buffer = POISON_MARKER, chunkBytes = SCAN_CHUNK_BYTES): boolean {
  const overlap = needle.length - 1;
  const buf = Buffer.alloc(chunkBytes + overlap);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    let carry = 0;
    for (;;) {
      const read = readSync(fd, buf, carry, chunkBytes, null);
      if (read <= 0) return false;
      const filled = carry + read;
      if (buf.subarray(0, filled).indexOf(needle) !== -1) return true;
      carry = Math.min(overlap, filled);
      buf.copy(buf, 0, filled - carry, filled);
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function listFiles(dir: string): Array<{ path: string; name: string; size: number }> {
  const out: Array<{ path: string; name: string; size: number }> = [];
  const walk = (d: string) => {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const name of entries) {
      const full = join(d, name);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push({ path: full, name, size: st.size });
    }
  };
  walk(dir);
  return out;
}

/** Returns why an extension's storage dir is poisoned, or `undefined` when it looks healthy. */
export function detectPoisonedExtensionStorage(
  extDir: string,
  maxBytes = POISONED_EXTENSION_STORAGE_MAX_BYTES,
): PurgedExtensionStorage | undefined {
  const files = listFiles(extDir);
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  if (bytes > maxBytes) return { dir: extDir, reason: "size", bytes };
  for (const f of files) {
    if (!/\.(ldb|log)$/i.test(f.name)) continue;
    if (fileContainsBytes(f.path)) return { dir: extDir, reason: "marker", bytes };
  }
  return undefined;
}

/**
 * Delete poisoned `Local Extension Settings/<extId>` LevelDB folders BEFORE extensions are loaded.
 * Scans `<userData>/Partitions/<partition>/Local Extension Settings` and `<userData>/Local Extension Settings`.
 * Extensions (uBlock Origin included) rebuild their caches from scratch on next start.
 */
export function purgePoisonedExtensionStorage(
  userDataDir: string,
  opts: PurgePoisonedExtensionStorageOptions = {},
): PurgedExtensionStorage[] {
  const partition = opts.partition ?? "helm-browser";
  const maxBytes = opts.maxBytes ?? POISONED_EXTENSION_STORAGE_MAX_BYTES;
  const roots = [
    join(userDataDir, "Partitions", partition, "Local Extension Settings"),
    join(userDataDir, "Local Extension Settings"),
  ];
  const purged: PurgedExtensionStorage[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let ids: string[];
    try { ids = readdirSync(root); } catch { continue; }
    for (const id of ids) {
      const extDir = join(root, id);
      try {
        const st = lstatSync(extDir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
      } catch { continue; }
      const hit = detectPoisonedExtensionStorage(extDir, maxBytes);
      if (!hit) continue;
      try {
        rmSync(extDir, { recursive: true, force: true });
        purged.push(hit);
      } catch { /* best effort */ }
    }
  }
  return purged;
}
