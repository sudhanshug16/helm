import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type { HubSyncFileEntry, HubSyncFileNamespace, WorkspaceFileEntry } from "@helm/protocol";
import { attachmentMimeType } from "../attachments/store";

/**
 * Cross-platform (macOS + Linux + Windows) two-way Cloud Folder & Attachment Sync engine
 * plus safe workspace directory helpers for `/api/files/*`.
 */

export const DEFAULT_MAX_SYNC_FILE_BYTES = 50 * 1024 * 1024;

const IGNORED_BASENAMES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  ".Spotlight-V100",
  ".Trashes",
  ".fseventsd",
  ".helm-sync-state.json",
]);

const IGNORED_DIR_SEGMENTS = new Set([".git", "node_modules", ".Trash"]);

/** Reserved NTFS device basenames (case-insensitive, with or without extension). */
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** Default local synced cloud folder: `HELM_CLOUD_WORKSPACE_DIR` (e.g. `/workspace` on Cloud Pod) else `~/Helm/Cloud`. */
export function defaultCloudFolderPath(env: Record<string, string | undefined> = process.env): string {
  const override = env.HELM_CLOUD_WORKSPACE_DIR?.trim();
  if (override) return resolve(override);
  return join(homedir(), "Helm", "Cloud");
}

/** True when a POSIX relative path should never be synced (OS junk, temp files, VCS dirs). */
export function shouldIgnoreSyncPath(relPosix: string): boolean {
  const parts = relPosix.split("/").filter(Boolean);
  if (parts.length === 0) return true;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (i < parts.length - 1 && IGNORED_DIR_SEGMENTS.has(seg)) return true;
    if (IGNORED_BASENAMES.has(seg)) return true;
    if (seg.startsWith("._") || seg.endsWith(".tmp") || seg.endsWith(".helm.tmp") || seg.endsWith(".crdownload")) return true;
  }
  return false;
}

/** Canonicalize a relative path to POSIX `/` form, returning `null` if unsafe (`..`, absolute, control chars). */
export function normalizeRelativePosixPath(raw: string): string | null {
  const replaced = raw.replace(/\\/g, "/").trim();
  if (!replaced || replaced.length > 1024) return null;
  if (replaced.startsWith("/") || /^[a-zA-Z]:/.test(replaced)) return null;
  if (/[\u0000-\u001f\u007f]/.test(replaced)) return null;
  const parts = replaced.split("/").filter((s) => s.length > 0);
  if (parts.length === 0) return null;
  for (const p of parts) {
    if (p === "." || p === "..") return null;
  }
  return parts.join("/");
}

/**
 * Convert a canonical POSIX relative path to a safe local filesystem segment path.
 * On Windows (`win32`), sanitizes illegal NTFS characters (`< > : " | ? *`), trailing dots/spaces,
 * and reserved device names (`CON`, `NUL`, `COM1`, ...) so files created on Linux/macOS always land cleanly.
 */
export function toLocalRelativeSegments(relPosix: string, platform: NodeJS.Platform = process.platform): string[] | null {
  const clean = normalizeRelativePosixPath(relPosix);
  if (!clean) return null;
  const parts = clean.split("/");
  if (platform !== "win32") return parts;
  return parts.map((seg) => {
    let safe = seg.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "");
    if (!safe) safe = "_";
    if (WINDOWS_RESERVED_RE.test(safe)) safe = `_${safe}`;
    return safe;
  });
}

/** Resolve `relPosix` strictly inside `rootDir` (rejecting any symlink or `..` escape). */
export function resolveSafeLocalPath(rootDir: string, relPosix: string, platform: NodeJS.Platform = process.platform): string | null {
  const segments = toLocalRelativeSegments(relPosix, platform);
  if (!segments) return null;
  const root = resolve(rootDir);
  const full = resolve(root, ...segments);
  const rel = relative(root, full);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return null;
  return full;
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Atomically write a file with Windows EPERM/EBUSY retry (Explorer/AV briefly holds handles on win32).
 */
export async function writeFileAtomicSafe(destPath: string, bytes: Uint8Array, mtimeMs?: number): Promise<void> {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${Date.now()}.helm.tmp`;
  writeFileSync(tmp, bytes);
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameSync(tmp, destPath);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < maxAttempts - 1) {
        await sleep(35 * (attempt + 1));
        continue;
      }
      rmSync(tmp, { force: true });
      throw err;
    }
  }
  if (mtimeMs && Number.isFinite(mtimeMs) && mtimeMs > 0) {
    try {
      const d = new Date(mtimeMs);
      utimesSync(destPath, d, d);
    } catch {
      /* best effort */
    }
  }
}

/** Takes a name for a new file, by creating it empty. False when the disk has that name, in any spelling it treats as the same. */
export function claimNewFile(path: string): boolean {
  mkdirSync(dirname(path), { recursive: true });
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw err;
  }
}

export interface LocalFileSnapshot {
  relPath: string;
  absPath: string;
  sha256: string;
  sizeBytes: number;
  mtimeMs: number;
}

/** Walk `rootDir` recursively (ignoring symlinks and OS junk) and hash each regular file up to `maxBytes`. */
export function scanLocalDirectory(rootDir: string, maxBytes = DEFAULT_MAX_SYNC_FILE_BYTES): Map<string, LocalFileSnapshot> {
  const out = new Map<string, LocalFileSnapshot>();
  if (!existsSync(rootDir)) return out;
  const walk = (dir: string, prefix: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (shouldIgnoreSyncPath(rel)) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        try {
          const st = lstatSync(abs);
          if (!st.isFile() || st.size > maxBytes) continue;
          const bytes = readFileSync(abs);
          out.set(rel, {
            relPath: rel,
            absPath: abs,
            sha256: sha256Bytes(bytes),
            sizeBytes: bytes.byteLength,
            mtimeMs: Math.round(st.mtimeMs),
          });
        } catch {
          /* file disappeared or locked mid-scan; will catch next tick */
        }
      }
    }
  };
  walk(rootDir, "");
  return out;
}

/** Remove empty directories walking upward from `dir`, stopping before `rootDir`. */
function pruneEmptyParents(dir: string, rootDir: string): void {
  const root = resolve(rootDir);
  let cur = resolve(dir);
  while (cur !== root && cur.startsWith(root + sep)) {
    try {
      const items = readdirSync(cur);
      if (items.length > 0) break;
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

export interface SyncBaseRecord {
  sha256: string;
  version: number;
  mtimeMs: number;
}

export type SyncBaseMap = Record<string, SyncBaseRecord>;

function loadBaseState(stateFile: string): SyncBaseMap {
  if (!existsSync(stateFile)) return {};
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as SyncBaseMap) : {};
  } catch {
    return {};
  }
}

function saveBaseState(stateFile: string, state: SyncBaseMap): void {
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, stateFile);
}

/** Build a conflict-safe sibling path (`notes.md` → `notes.conflict-pod1-20261227T093000.md`). */
export function buildConflictPath(relPosix: string, podTag: string, nowMs = Date.now()): string {
  const ext = extname(relPosix);
  const stem = ext ? relPosix.slice(0, -ext.length) : relPosix;
  const tag = podTag.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "local";
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `${stem}.conflict-${tag}-${stamp}${ext}`;
}

export interface HubFileTransport {
  listManifest(namespace: HubSyncFileNamespace): Promise<HubSyncFileEntry[]>;
  uploadFile(namespace: HubSyncFileNamespace, relPath: string, bytes: Uint8Array, mtimeMs: number): Promise<HubSyncFileEntry>;
  downloadFile(namespace: HubSyncFileNamespace, relPath: string): Promise<Uint8Array | null>;
  deleteFile(namespace: HubSyncFileNamespace, relPath: string): Promise<HubSyncFileEntry>;
}

export interface DirectorySyncResult {
  uploaded: number;
  downloaded: number;
  deleted: number;
  conflicts: number;
  fileCount: number;
}

/**
 * Perform one deterministic 3-way (local vs remote vs last-synced base) sync pass between
 * `localDir` and Helm Hub's `namespace` store.
 */
export async function syncDirectoryWithHub(opts: {
  namespace: HubSyncFileNamespace;
  localDir: string;
  stateFile: string;
  podId: string;
  transport: HubFileTransport;
  maxBytes?: number;
  platform?: NodeJS.Platform;
  /** If true, never delete local files (used for append-only namespaces like chat attachments). */
  noLocalDeletes?: boolean;
}): Promise<DirectorySyncResult> {
  const platform = opts.platform ?? process.platform;
  mkdirSync(opts.localDir, { recursive: true });
  const base = loadBaseState(opts.stateFile);
  const nextBase: SyncBaseMap = { ...base };
  const localMap = scanLocalDirectory(opts.localDir, opts.maxBytes ?? DEFAULT_MAX_SYNC_FILE_BYTES);
  const remoteEntries = await opts.transport.listManifest(opts.namespace);
  const remoteMap = new Map<string, HubSyncFileEntry>();
  for (const e of remoteEntries) remoteMap.set(e.path, e);

  const allPaths = new Set<string>([...localMap.keys(), ...remoteMap.keys(), ...Object.keys(base)]);
  let uploaded = 0;
  let downloaded = 0;
  let deleted = 0;
  let conflicts = 0;

  for (const relPath of allPaths) {
    if (shouldIgnoreSyncPath(relPath)) continue;
    const local = localMap.get(relPath);
    const remote = remoteMap.get(relPath);
    const prev = base[relPath];
    const remoteAlive = !!remote && !remote.deleted && !!remote.sha256;

    // Case 1: Both exist and match content hash -> converged.
    if (local && remoteAlive && local.sha256 === remote.sha256) {
      nextBase[relPath] = { sha256: remote.sha256!, version: remote.version, mtimeMs: remote.mtimeMs };
      continue;
    }

    // Case 2: Neither exists locally nor remotely -> prune base record.
    if (!local && !remoteAlive) {
      delete nextBase[relPath];
      continue;
    }

    // Case 3: Local exists, remote missing or tombstoned.
    if (local && !remoteAlive) {
      if (remote?.deleted && prev && local.sha256 === prev.sha256 && !opts.noLocalDeletes) {
        // Remote deleted an unmodified file -> propagate deletion locally.
        rmSync(local.absPath, { force: true });
        pruneEmptyParents(dirname(local.absPath), opts.localDir);
        delete nextBase[relPath];
        deleted += 1;
      } else {
        // Brand-new local file (or locally modified after remote delete) -> upload!
        const bytes = new Uint8Array(readFileSync(local.absPath));
        const stored = await opts.transport.uploadFile(opts.namespace, relPath, bytes, local.mtimeMs);
        nextBase[relPath] = { sha256: stored.sha256 ?? local.sha256, version: stored.version, mtimeMs: stored.mtimeMs };
        uploaded += 1;
      }
      continue;
    }

    // Case 4: Remote exists, local missing.
    if (!local && remoteAlive) {
      if (prev && remote.sha256 === prev.sha256 && !opts.noLocalDeletes) {
        // User deleted the file locally since last sync -> propagate delete to Hub.
        await opts.transport.deleteFile(opts.namespace, relPath);
        delete nextBase[relPath];
        deleted += 1;
      } else {
        // Brand-new (or updated) remote file -> download locally!
        const dest = resolveSafeLocalPath(opts.localDir, relPath, platform);
        if (!dest) continue;
        const bytes = await opts.transport.downloadFile(opts.namespace, relPath);
        if (!bytes) continue;
        await writeFileAtomicSafe(dest, bytes, remote.mtimeMs);
        nextBase[relPath] = { sha256: remote.sha256!, version: remote.version, mtimeMs: remote.mtimeMs };
        downloaded += 1;
      }
      continue;
    }

    // Case 5: Both exist with different hashes.
    if (local && remoteAlive) {
      const localUnchanged = !!prev && local.sha256 === prev.sha256;
      const remoteUnchanged = !!prev && remote.sha256 === prev.sha256;

      if (localUnchanged && !remoteUnchanged) {
        // Only remote changed -> pull remote cleanly.
        const dest = resolveSafeLocalPath(opts.localDir, relPath, platform);
        if (!dest) continue;
        const bytes = await opts.transport.downloadFile(opts.namespace, relPath);
        if (!bytes) continue;
        await writeFileAtomicSafe(dest, bytes, remote.mtimeMs);
        nextBase[relPath] = { sha256: remote.sha256!, version: remote.version, mtimeMs: remote.mtimeMs };
        downloaded += 1;
      } else if (remoteUnchanged && !localUnchanged) {
        // Only local changed -> push local cleanly.
        const bytes = new Uint8Array(readFileSync(local.absPath));
        const stored = await opts.transport.uploadFile(opts.namespace, relPath, bytes, local.mtimeMs);
        nextBase[relPath] = { sha256: stored.sha256 ?? local.sha256, version: stored.version, mtimeMs: stored.mtimeMs };
        uploaded += 1;
      } else {
        // True conflict: preserve local edits as a sibling conflict copy, pull remote to canonical path.
        const localBytes = new Uint8Array(readFileSync(local.absPath));
        const conflictRel = buildConflictPath(relPath, opts.podId);
        const conflictDest = resolveSafeLocalPath(opts.localDir, conflictRel, platform);
        if (conflictDest) {
          await writeFileAtomicSafe(conflictDest, localBytes, local.mtimeMs);
          const storedConflict = await opts.transport.uploadFile(opts.namespace, conflictRel, localBytes, local.mtimeMs);
          nextBase[conflictRel] = {
            sha256: storedConflict.sha256 ?? local.sha256,
            version: storedConflict.version,
            mtimeMs: storedConflict.mtimeMs,
          };
        }
        const remoteBytes = await opts.transport.downloadFile(opts.namespace, relPath);
        if (remoteBytes) {
          const dest = resolveSafeLocalPath(opts.localDir, relPath, platform);
          if (dest) await writeFileAtomicSafe(dest, remoteBytes, remote.mtimeMs);
          nextBase[relPath] = { sha256: remote.sha256!, version: remote.version, mtimeMs: remote.mtimeMs };
        }
        conflicts += 1;
        downloaded += 1;
        uploaded += 1;
      }
    }
  }

  saveBaseState(opts.stateFile, nextBase);
  const finalCount = Object.keys(nextBase).length;
  return { uploaded, downloaded, deleted, conflicts, fileCount: finalCount };
}

/** List direct children of a relative directory inside `rootDir` (used by `/api/files/list` for Mobile). */
export function listWorkspaceDirectory(rootDir: string, relDir = ""): WorkspaceFileEntry[] {
  mkdirSync(rootDir, { recursive: true });
  let targetDir = resolve(rootDir);
  let cleanPrefix = "";
  if (relDir.trim()) {
    const clean = normalizeRelativePosixPath(relDir);
    if (!clean) throw new Error("invalid directory path");
    const resolved = resolveSafeLocalPath(rootDir, clean);
    if (!resolved) throw new Error("invalid directory path");
    targetDir = resolved;
    cleanPrefix = clean;
  }
  if (!existsSync(targetDir)) return [];
  const st = statSync(targetDir);
  if (!st.isDirectory()) throw new Error("path is not a directory");

  const entries: WorkspaceFileEntry[] = [];
  for (const dirent of readdirSync(targetDir, { withFileTypes: true })) {
    if (dirent.isSymbolicLink()) continue;
    const rel = cleanPrefix ? `${cleanPrefix}/${dirent.name}` : dirent.name;
    if (shouldIgnoreSyncPath(rel)) continue;
    const abs = join(targetDir, dirent.name);
    try {
      const fst = statSync(abs);
      if (dirent.isDirectory()) {
        entries.push({ name: dirent.name, path: rel, kind: "dir", sizeBytes: 0, mtimeMs: Math.round(fst.mtimeMs) });
      } else if (dirent.isFile()) {
        entries.push({
          name: dirent.name,
          path: rel,
          kind: "file",
          sizeBytes: fst.size,
          mtimeMs: Math.round(fst.mtimeMs),
          mimeType: attachmentMimeType(dirent.name),
        });
      }
    } catch {
      /* skip unreadable entry */
    }
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));
  return entries;
}
