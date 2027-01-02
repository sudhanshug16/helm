import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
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
import { lstat, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { resolveHomeDir } from "../util/home-dir";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { MAX_SYNC_FILE_BYTES, type HubSyncFileEntry, type HubSyncFileNamespace, type SyncProblem, type UnsentFile, type WorkspaceFileEntry } from "@helm/protocol";
import { attachmentMimeType } from "../attachments/store";

/**
 * Cross-platform (macOS + Linux + Windows) two-way Cloud Folder & Attachment Sync engine
 * plus safe workspace directory helpers for `/api/files/*`.
 */

/**
 * A file inside the Cloud folder that says it is the same folder as last time. An unmounted disk or a new, empty folder doesn't have it, and
 * then nothing that is missing counts as deleted.
 */
export const CLOUD_FOLDER_MARKER = ".helm-cloud-folder";

/** Names of files and folders that are never synced, with all that is in them. */
const IGNORED_NAMES = new Set([
  CLOUD_FOLDER_MARKER,
  ".DS_Store",
  "Icon\r",
  "Thumbs.db",
  "desktop.ini",
  ".Spotlight-V100",
  ".Trashes",
  ".fseventsd",
  ".helm-sync-state.json",
  ".git", // also a file, in a worktree or a submodule
  "node_modules",
  ".Trash",
]);

/** What Linux turns an open file into that is deleted or replaced on a network disk, such as a Cloud Pod's `/workspace`, until it is closed. */
const NFS_LEFTOVER_RE = /^\.nfs[0-9a-f]{24}$/;

/** Reserved NTFS device basenames (case-insensitive, with or without extension). */
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** Default local synced cloud folder: `HELM_CLOUD_WORKSPACE_DIR` (e.g. `/workspace` on Cloud Pod) else `~/Helm/Cloud`. */
export function defaultCloudFolderPath(env: Record<string, string | undefined> = process.env): string {
  const override = env.HELM_CLOUD_WORKSPACE_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveHomeDir(env), "Helm", "Cloud");
}

/** True when a POSIX relative path should never be synced (OS junk, temp files, VCS dirs). */
export function shouldIgnoreSyncPath(relPosix: string): boolean {
  const parts = relPosix.split("/").filter(Boolean);
  return parts.length === 0 || parts.some((name) =>
    IGNORED_NAMES.has(name) || NFS_LEFTOVER_RE.test(name) || name.startsWith("._") || name.endsWith(".tmp") || name.endsWith(".crdownload"));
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

/** Resolve `relPosix` strictly inside `rootDir` (rejecting any `..` escape). It looks only at the text: see {@link isBehindLink}. */
export function resolveSafeLocalPath(rootDir: string, relPosix: string, platform: NodeJS.Platform = process.platform): string | null {
  const segments = toLocalRelativeSegments(relPosix, platform);
  if (!segments) return null;
  const root = resolve(rootDir);
  const full = resolve(root, ...segments);
  const rel = relative(root, full);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return null;
  return full;
}

/** Whether a folder on the way from `rootDir` to `path` is a link, so that `path` is somewhere else. */
export function isBehindLink(rootDir: string, path: string): boolean {
  const root = resolve(rootDir);
  for (let dir = dirname(path); dir !== root && dir.startsWith(root + sep); dir = dirname(dir)) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  }
  return false;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const READ_BYTES = 1024 * 1024;

/** The Cloud folder is gone, or another folder is in its place. The pass stops before it changes anything. */
export class CloudFolderUnavailableError extends Error {
  constructor(folder: string) {
    super(`The Cloud folder ${folder} is missing, or another folder is in its place. Syncing stopped and nothing was deleted. If it is on a disk, connect that. Otherwise set the folder up again.`);
  }
}

/** The Hub cannot be reached or refuses this pod: the rest of the pass would fail as well. */
export class HubUnavailableError extends Error {}

/** Somebody else changed the file on the Hub first; `current` is what is there now. */
export class VersionConflictError extends Error {
  constructor(readonly current: HubSyncFileEntry | null) {
    super("It keeps changing on another device. The next sync tries again.");
  }
}

/** The file changed here after it was looked at, so what was decided about it no longer holds. */
export class FileChangedError extends Error {
  constructor() {
    super("It changed while it was being synced. The next sync takes the new content.");
  }
}

/** The Hub lists the file, but its content is gone: the Hub was put back to a backup, and the content is kept elsewhere (S3). */
class MissingContentError extends Error {
  constructor() {
    super("The Hub doesn't have its content any more.");
  }
}

/** What tells without reading it that a file is still the one that was read. */
interface FileStamp {
  sizeBytes: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/** `null` only when there is really nothing at `path`; anything else that keeps us from seeing it throws. */
function stampOf(path: string): FileStamp | null {
  try {
    const st = lstatSync(path);
    return { sizeBytes: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

async function stampOfAsync(path: string): Promise<FileStamp | null> {
  try {
    const st = await lstat(path);
    return { sizeBytes: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a || !b) return a === b;
  return a.sizeBytes === b.sizeBytes && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
}

/** The first `sizeBytes` of a file, piece by piece. Throws `FileChangedError` when it is shorter. */
export async function* readFileChunks(path: string, sizeBytes: number): AsyncGenerator<Uint8Array> {
  const file = await open(path, "r");
  try {
    for (let left = sizeBytes; left > 0;) {
      const chunk = new Uint8Array(Math.min(READ_BYTES, left));
      const { bytesRead } = await file.read(chunk, 0, chunk.byteLength);
      if (bytesRead === 0) throw new FileChangedError();
      left -= bytesRead;
      yield chunk.subarray(0, bytesRead);
    }
  } finally {
    await file.close();
  }
}

export async function hashFile(path: string, sizeBytes: number): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of readFileChunks(path, sizeBytes)) hash.update(chunk);
  return hash.digest("hex");
}

const TEMP_FILE_RE = /^\.[0-9a-f-]{36}\.helm\.tmp$/;

export interface SaveFileOptions {
  /** Refuse content with another hash. */
  sha256?: string;
  mtimeMs?: number;
  /** Set or clear the execute permission; left out, it stays as it was. */
  executable?: boolean;
  /** Permissions of a new file. A replaced one keeps its own. */
  mode?: number;
  /** Runs right before the file takes its place, with nothing in between; throwing leaves everything as it was. */
  beforeReplace?: () => void;
}

/**
 * Write a file as its content arrives: first beside `dest`, then in one step in its place, with Windows EPERM/EBUSY retry
 * (Explorer/AV briefly holds handles on win32).
 */
export async function saveFile(dest: string, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, opts: SaveFileOptions = {}): Promise<number> {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = join(dirname(dest), `.${randomUUID()}.helm.tmp`);
  const hash = createHash("sha256");
  let sizeBytes = 0;
  try {
    const file = await open(tmp, "wx", opts.mode ?? 0o666);
    try {
      for await (const chunk of chunks) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        for (let at = 0; at < chunk.byteLength;) at += (await file.write(chunk, at)).bytesWritten;
      }
    } finally {
      await file.close();
    }
    if (opts.sha256 && hash.digest("hex") !== opts.sha256) throw new Error("It did not arrive whole. The next sync tries again.");
    if (opts.mtimeMs && Number.isFinite(opts.mtimeMs) && opts.mtimeMs > 0) {
      const at = new Date(opts.mtimeMs);
      utimesSync(tmp, at, at);
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const replaced = statSync(dest, { throwIfNoEntry: false });
        if (replaced?.isFile()) chmodSync(tmp, replaced.mode & 0o777);
        if (opts.executable !== undefined) setExecutable(tmp, opts.executable);
        opts.beforeReplace?.();
        renameSync(tmp, dest);
        return sizeBytes;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || attempt === 5) throw err;
        await sleep(35 * attempt);
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Execute permission for everyone who may read the file, or for nobody. */
function setExecutable(path: string, executable: boolean): void {
  const mode = statSync(path).mode & 0o777;
  const next = executable ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
  if (next !== mode) chmodSync(path, next);
}

/** Takes a name for a new file, by creating it empty. False when the disk has that name, in any spelling it treats as the same. */
export function claimNewFile(path: string): boolean {
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw err;
  }
}

export interface LocalFile {
  relPath: string;
  absPath: string;
  /** Empty when the scan was told not to read a file of this size. */
  sha256: string;
  sizeBytes: number;
  mtimeMs: number;
  /** `undefined` where the file system has no such thing (Windows). */
  executable: boolean | undefined;
  stamp: FileStamp;
}

type HashCache = Record<string, FileStamp & { sha256: string }>;

export interface LocalScan {
  files: Map<string, LocalFile>;
  /** Files, and whole folders, that are there but could not be taken, with the reason. They are not deleted: nothing is known about them. */
  skipped: Map<string, string>;
  hashes: HashCache;
}

/** A file changed this shortly before it was read could change again without its times showing it. */
const SETTLED_MS = 2_000;
const LEFTOVER_MS = 24 * 60 * 60 * 1000;

const IN_THE_WAY = "Another file or folder here is in its way.";

function reasonFor(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM") return "Helm is not allowed to read it.";
  if (code === "EBUSY") return "Another app has it locked.";
  if (code === "ENOENT") return new FileChangedError().message;
  if (code === "EEXIST" || code === "ENOTDIR") return IN_THE_WAY; // a file where a folder should be
  return err instanceof Error ? err.message : String(err);
}

/** Number of files stat'd/hashed concurrently during an async directory scan so large folders neither stall the event loop nor exhaust FDs. */
const SCAN_CONCURRENCY = 32;

/**
 * Walk `rootDir` and hash each regular file, except where `known` still has the hash of an unchanged one. Everything that is there and not in
 * `files` is in `skipped`, but for what never syncs ({@link shouldIgnoreSyncPath}). Throws when `rootDir` itself cannot be read.
 */
export async function scanLocalDirectory(
  rootDir: string,
  opts: { maxBytes?: number; known?: HashCache; platform?: NodeJS.Platform; shouldHash?: (sizeBytes: number) => boolean } = {},
): Promise<LocalScan> {
  const maxBytes = opts.maxBytes ?? MAX_SYNC_FILE_BYTES;
  const platform = opts.platform ?? process.platform;
  const scan: LocalScan = { files: new Map(), skipped: new Map(), hashes: byPath() };
  const inspectFile = async (rel: string, abs: string): Promise<void> => {
    try {
      const st = await lstat(abs);
      if (st.size > maxBytes) {
        scan.skipped.set(rel, `Too large to sync (${sizeText(st.size)}, the most is ${sizeText(maxBytes)}).`);
        return;
      }
      const stamp: FileStamp = { sizeBytes: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
      const known = opts.known?.[rel];
      let sha256 = "";
      if (known && sameStamp(known, stamp)) {
        sha256 = known.sha256;
      } else if (opts.shouldHash?.(st.size) ?? true) {
        sha256 = await hashFile(abs, st.size);
        if (!sameStamp(await stampOfAsync(abs), stamp)) throw new FileChangedError();
      }
      if (sha256 && Date.now() - Math.max(stamp.mtimeMs, stamp.ctimeMs) > SETTLED_MS) scan.hashes[rel] = { ...stamp, sha256 };
      scan.files.set(rel, {
        relPath: rel,
        absPath: abs,
        sha256,
        sizeBytes: stamp.sizeBytes,
        mtimeMs: Math.round(stamp.mtimeMs),
        executable: platform === "win32" ? undefined : (st.mode & 0o100) !== 0,
        stamp,
      });
    } catch (err) {
      scan.skipped.set(rel, reasonFor(err));
    }
  };
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    const subdirs: { rel: string; abs: string }[] = [];
    const regular: { rel: string; abs: string }[] = [];
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (TEMP_FILE_RE.test(entry.name)) {
        // A download that a stopped helmd left behind.
        const st = await stat(abs).catch(() => null);
        if (st && Date.now() - st.mtimeMs > LEFTOVER_MS && Date.now() - st.ctimeMs > LEFTOVER_MS) await rm(abs, { force: true }).catch(() => undefined);
        continue;
      }
      if (shouldIgnoreSyncPath(rel)) continue;
      if (normalizeRelativePosixPath(rel) !== rel) {
        scan.skipped.set(rel, "Its name can't be used on every device.");
      } else if (entry.isSymbolicLink()) {
        scan.skipped.set(rel, "It is a link. Links are not synced.");
      } else if (entry.isDirectory()) {
        subdirs.push({ rel, abs });
      } else if (!entry.isFile()) {
        scan.skipped.set(rel, "It is not a normal file.");
      } else {
        regular.push({ rel, abs });
      }
    }
    for (let i = 0; i < regular.length; i += SCAN_CONCURRENCY) {
      await Promise.all(regular.slice(i, i + SCAN_CONCURRENCY).map(({ rel, abs }) => inspectFile(rel, abs)));
    }
    for (const { rel, abs } of subdirs) {
      try {
        await walk(abs, rel);
      } catch (err) {
        scan.skipped.set(rel, reasonFor(err));
      }
    }
  };
  await walk(rootDir, "");
  return scan;
}

function sizeText(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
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

/** What both sides had when they last agreed on a path. */
interface SyncBase {
  sha256: string;
  executable: boolean;
  /** The Hub's version of the path. The Hub only counts up, unless it is put back to a backup. */
  version: number;
  /** The file's name here, where its folder is spelled with other upper and lower case than on the Hub. */
  here?: string;
}

interface SyncState {
  /** The folder this is about, and the id in its {@link CLOUD_FOLDER_MARKER}. */
  dir: string;
  folderId: string | null;
  /** The Hub and account that `files` was agreed with ({@link HubFileTransport.listManifest}). */
  hub: string;
  files: Record<string, SyncBase>;
  hashes: HashCache;
}

/** A record without a prototype, so that a file named `constructor` is not found in it. */
const byPath = <T>(entries: Record<string, T> = {}): Record<string, T> => Object.assign(Object.create(null), entries);

function loadState(stateFile: string): SyncState {
  const state: SyncState = { dir: "", folderId: null, hub: "", files: byPath(), hashes: byPath() };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<SyncState> | null;
    // Without a record of the last sync nothing can count as deleted.
    if (parsed && typeof parsed.dir === "string" && parsed.files && parsed.hashes) {
      Object.assign(state, parsed, { files: byPath(parsed.files), hashes: byPath(parsed.hashes) });
    }
  } catch {
    /* none yet, or unreadable */
  }
  return state;
}

function saveState(stateFile: string, state: SyncState): void {
  const text = JSON.stringify(state);
  try {
    if (text === readFileSync(stateFile, "utf8")) return;
  } catch {
    /* none yet */
  }
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, stateFile);
}

/**
 * Save what a pass changed since `before`. Another pass, over files of other sizes, may have saved its own changes meanwhile; those stay.
 * `scanned` is every file that is there.
 */
function savePass(stateFile: string, state: SyncState, before: Record<string, SyncBase>, scanned: ReadonlySet<string>): SyncState {
  const saved = loadState(stateFile);
  // The folder was set up again, or another folder or Hub was chosen, while this pass ran.
  if (saved.dir !== state.dir || saved.folderId !== state.folderId || saved.hub !== state.hub) return saved;
  for (const path of new Set([...Object.keys(before), ...Object.keys(state.files)])) {
    const now = state.files[path];
    if (JSON.stringify(now) === JSON.stringify(before[path])) continue;
    if (now) saved.files[path] = now;
    // Unless the other pass has agreed on it anew.
    else if (JSON.stringify(saved.files[path]) === JSON.stringify(before[path])) delete saved.files[path];
  }
  for (const path of Object.keys(saved.hashes)) if (!scanned.has(path)) delete saved.hashes[path];
  Object.assign(saved.hashes, state.hashes);
  saveState(stateFile, saved);
  return saved;
}

function readMarker(dir: string): string | null {
  try {
    return readFileSync(join(dir, CLOUD_FOLDER_MARKER), "utf8").split("\n", 1)[0]!.trim() || null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw err;
  }
}

function requireFolder(dir: string, state: SyncState): void {
  if (state.folderId && resolve(dir) === state.dir && readMarker(dir) !== state.folderId) throw new CloudFolderUnavailableError(dir);
}

/** Throws `CloudFolderUnavailableError` when the folder that was synced before is not at `dir` now. */
export function requireCloudFolder(dir: string, stateFile: string): void {
  requireFolder(dir, loadState(stateFile));
}

/** Whether this pod had the file at the last sync. If it is not there now, it was deleted here. */
export function wasSyncedHere(stateFile: string, relPath: string): boolean {
  return loadState(stateFile).files[relPath] !== undefined;
}

async function loadStateAsync(stateFile: string): Promise<SyncState> {
  const state: SyncState = { dir: "", folderId: null, hub: "", files: byPath(), hashes: byPath() };
  try {
    const parsed = JSON.parse(await readFile(stateFile, "utf8")) as Partial<SyncState> | null;
    if (parsed && typeof parsed.dir === "string" && parsed.files && parsed.hashes) {
      Object.assign(state, parsed, { files: byPath(parsed.files), hashes: byPath(parsed.hashes) });
    }
  } catch {
    /* none yet, or unreadable */
  }
  return state;
}

async function readMarkerAsync(dir: string): Promise<string | null> {
  try {
    return (await readFile(join(dir, CLOUD_FOLDER_MARKER), "utf8")).split("\n", 1)[0]!.trim() || null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw err;
  }
}

/** Files in the folder that are new or changed since the last sync with the Hub, the newest first. Changed ones over `hashUpTo` bytes are not read: they count. */
export async function unsentFiles(dir: string, stateFile: string, hashUpTo: number): Promise<UnsentFile[]> {
  const state = await loadStateAsync(stateFile);
  if (!state.hub || resolve(dir) !== state.dir || (await readMarkerAsync(dir)) !== state.folderId) return [];
  const { files } = await scanLocalDirectory(dir, { known: state.hashes, shouldHash: (bytes) => bytes <= hashUpTo });
  return [...files.values()].filter(({ relPath, sha256 }) => !sha256 || state.files[relPath]?.sha256 !== sha256)
    .sort((a, b) => b.mtimeMs - a.mtimeMs).map(({ relPath: path, sizeBytes, mtimeMs }) => ({ path, sizeBytes, mtimeMs }));
}

/** Recognise the folder, or start afresh in one that is new to this pod (or when `restore` asks for that): then nothing counts as deleted. */
function claimFolder(dir: string, state: SyncState, restore: boolean): void {
  if (!restore) requireFolder(dir, state);
  mkdirSync(dir, { recursive: true });
  let id = readMarker(dir);
  if (restore || id === null || id !== state.folderId) state.files = byPath();
  if (id === null) {
    id = randomUUID();
    writeFileSync(join(dir, CLOUD_FOLDER_MARKER), `${id}\nHelm recognises your Cloud folder by this file. Without it, Helm stops syncing the folder.\n`);
  }
  state.folderId = id;
  state.dir = resolve(dir);
}

/** Build a conflict-safe sibling path (`notes.md` → `notes.conflict-pod1-20261227T093000.md`). */
export function buildConflictPath(relPosix: string, podTag: string, nowMs = Date.now()): string {
  const ext = extname(relPosix);
  const stem = ext ? relPosix.slice(0, -ext.length) : relPosix;
  const tag = podTag.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "local";
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `${stem}.conflict-${tag}-${stamp}${ext}`;
}

type RemoteContent = Pick<HubSyncFileEntry, "mtimeMs" | "executable" | "version"> & { sha256: string };

/** Uploads and deletes name the version they replace (0: none) and throw `VersionConflictError` when the Hub has another. */
export interface HubFileTransport {
  /** `hub` tells one account on one Hub from every other. */
  listManifest(namespace: HubSyncFileNamespace): Promise<{ hub: string; files: HubSyncFileEntry[] }>;
  uploadFile(
    namespace: HubSyncFileNamespace,
    file: { relPath: string; absPath: string; sha256: string; sizeBytes: number; mtimeMs: number; executable: boolean },
    expectedVersion: number,
  ): Promise<HubSyncFileEntry>;
  /** Hands the content to `receive` as it arrives; `null` when the Hub doesn't have the file. */
  downloadFile<T>(namespace: HubSyncFileNamespace, relPath: string, receive: (file: RemoteContent, chunks: AsyncIterable<Uint8Array>) => Promise<T>): Promise<T | null>;
  deleteFile(namespace: HubSyncFileNamespace, relPath: string, expectedVersion: number): Promise<HubSyncFileEntry>;
}

export interface DirectorySyncResult {
  uploaded: number;
  downloaded: number;
  deleted: number;
  conflicts: number;
  fileCount: number;
  /** What is not synced, and why. */
  problems: SyncProblem[];
  /** So many files are gone from this folder at once that they were not deleted on the Hub. Pass this as `confirmDeletes` to do it. */
  heldDeletes: number;
  /** `maxMs` was up before everything was looked at. */
  unfinished: boolean;
  /** The sizes of files over `sizes.upTo` that have still to sync. */
  larger: number[];
}

/** Gone at once: 100 files, half the folder, or all of it. More likely a mistake than a wish, so it takes a confirmation. */
function isMassDelete(gone: number, known: number): boolean {
  return gone >= 100 || (gone >= 10 && gone * 2 >= known) || (gone >= 3 && gone === known);
}

/** Names with one key are one file where upper and lower case (and the way an accent is written) make no difference: macOS and Windows. */
const nameKey = (relPath: string) => relPath.normalize("NFC").toLowerCase();

/**
 * Perform one deterministic 3-way (local vs remote vs last-synced base) sync pass between
 * `localDir` and Helm Hub's `namespace` store.
 *
 * Deleting and overwriting need proof: a file counts as deleted only when it was synced before with this Hub and account, neither the Hub was
 * put back to a backup nor the folder replaced since, and nothing is at its path; it is replaced only while it is what was looked at. A file
 * that cannot be synced becomes a problem and doesn't stop the rest.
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
  /** The owner agreed to delete this many files that are gone from the folder. */
  confirmDeletes?: number;
  /** Whether the owner deleted this path through Helm, so that it needs no confirmation. */
  deletedOnPurpose?: (relPath: string) => boolean;
  /** Set the folder up again: bring back what is missing instead of deleting it. */
  restoreMissing?: boolean;
  /** Only files over `over` and up to `upTo` bytes. Passes over different sizes may run at the same time. Deletes on the Hub count as size 0. */
  sizes?: { over: number; upTo: number };
  /** Is told, before anything is transferred, which files of any size are not here yet in the Hub's version. */
  onExpected?: (files: { path: string; sizeBytes: number }[]) => void;
  /** Start no further file once this much time went into syncing, so that the next pass can put newer, smaller ones first. */
  maxMs?: number;
}): Promise<DirectorySyncResult> {
  const { namespace, localDir, transport } = opts;
  const platform = opts.platform ?? process.platform;
  const sizes = opts.sizes ?? { over: -1, upTo: Infinity };
  const isMine = (sizeBytes: number) => sizeBytes > sizes.over && sizeBytes <= sizes.upTo;
  const state = loadState(opts.stateFile);
  if (opts.noLocalDeletes) mkdirSync(localDir, { recursive: true });
  else {
    claimFolder(localDir, state, opts.restoreMissing === true);
    saveState(opts.stateFile, state);
  }
  const base = state.files;
  const before = { ...base };
  let scanned: ReadonlySet<string> = new Set(Object.keys(state.hashes));
  const result: DirectorySyncResult = { uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, fileCount: 0, problems: [], heldDeletes: 0, unfinished: false, larger: [] };

  try {
    const scan = await scanLocalDirectory(localDir, { maxBytes: opts.maxBytes, known: state.hashes, platform, shouldHash: isMine });
    state.hashes = scan.hashes;
    scanned = new Set(scan.files.keys());
    for (const [path, message] of scan.skipped) result.problems.push({ path, message });
    const { hub, files: manifest } = await transport.listManifest(namespace);
    if (state.hub !== hub) {
      // What was agreed with another Hub or account says nothing about this one: nothing counts as deleted, here or there.
      for (const path of Object.keys(base)) {
        delete base[path];
        delete before[path];
      }
      state.hub = hub;
      const saved = loadState(opts.stateFile);
      // Unless a pass over files of other sizes was here first.
      if (saved.hub !== hub) saveState(opts.stateFile, { ...saved, hub, files: byPath() });
    }
    const remoteMap = new Map(manifest.map((entry) => [entry.path, entry]));
    const changedSince = (now: { sha256: string | null; executable: boolean | undefined }, prev: SyncBase | undefined) =>
      !prev || now.sha256 !== prev.sha256 || (now.executable ?? prev.executable) !== prev.executable;
    for (const [path, prev] of Object.entries(base)) {
      // The Hub was put back to a backup from before this was agreed. What it has now is not a newer change, so nothing is agreed on.
      const remote = remoteMap.get(path);
      const version = remote?.version ?? 0; // the Hub remembers what is deleted, so a path it doesn't know is one it forgot
      if (version < prev.version || (remote && version === prev.version && changedSince(remote, prev))) delete base[path];
    }

    if (platform === "win32") {
      // Windows can't have every name, so a file may be here under another one. It is still the same file.
      for (const path of new Set([...remoteMap.keys(), ...Object.keys(base)])) {
        const here = toLocalRelativeSegments(path, platform)?.join("/");
        const file = here && here !== path && !remoteMap.has(here) ? scan.files.get(here) : undefined;
        if (!file) continue;
        scan.files.delete(here!);
        scan.files.set(path, { ...file, relPath: path });
      }
    }

    const wasSkipped = (relPath: string) => {
      for (let end = relPath.length; end > 0; end = relPath.lastIndexOf("/", end - 1)) {
        if (scan.skipped.has(relPath.slice(0, end))) return true;
      }
      return false;
    };
    const localPath = (relPath: string): string => {
      const path = resolveSafeLocalPath(localDir, relPath, platform);
      if (!path) throw new Error("Its name can't be used on this device.");
      return path;
    };
    const requireSameFolder = () => { if (!opts.noLocalDeletes) requireFolder(localDir, state); };
    const isAlive = (remote: HubSyncFileEntry | undefined): remote is HubSyncFileEntry & { sha256: string } => !!remote && !remote.deleted && !!remote.sha256;
    const isDeletedHere = (relPath: string, remote: HubSyncFileEntry | undefined) =>
      !opts.noLocalDeletes && !scan.files.has(relPath) && isAlive(remote) && !changedSince(remote, base[relPath]);

    /** Deleted elsewhere, and not touched here. */
    const isDeletedElsewhere = (relPath: string, local: LocalFile, remote: HubSyncFileEntry | undefined) =>
      !opts.noLocalDeletes && !!remote && !isAlive(remote) && !!base[relPath] && !changedSince(local, base[relPath]);

    /** The path a file has here, before upper and lower case come into it. */
    const nameHere = (relPath: string) => toLocalRelativeSegments(relPath, platform)?.join("/") ?? relPath;
    const keyOf = (relPath: string) => nameKey(nameHere(relPath));
    const byKey = new Map([...scan.files.keys()].map((path) => [keyOf(path), path]));
    // Every spelling of a name counts as one size, so that one pass has them all.
    const sizeByKey = new Map<string, number>();
    for (const file of [...[...scan.files].map(([path, { sizeBytes }]) => ({ path, sizeBytes })), ...manifest.filter(isAlive)]) {
      sizeByKey.set(keyOf(file.path), Math.max(sizeByKey.get(keyOf(file.path)) ?? 0, file.sizeBytes));
    }

    const inTheWay = (relPath: string) => new Error((byKey.get(keyOf(relPath)) ?? relPath) === relPath
      ? IN_THE_WAY
      : "Another file here has the same name but for upper and lower case. Rename one of them.");

    /** Gives a file here, and the folders it is in, the upper and lower case of `relPath`. */
    const respell = (file: LocalFile, here: string, relPath: string): LocalFile => {
      requireSameFolder();
      if (!sameStamp(stampOf(file.absPath), file.stamp)) throw new FileChangedError();
      const from = here.split("/");
      const to = nameHere(relPath).split("/");
      to.forEach((name, i) => {
        if (name !== from[i]) renameSync(join(localDir, ...to.slice(0, i), from[i]!), join(localDir, ...to.slice(0, i + 1)));
      });
      const absPath = join(localDir, ...to);
      const stamp = stampOf(absPath);
      if (!stamp) throw new FileChangedError();
      return { ...file, absPath, stamp };
    };

    // Where upper and lower case make no difference, a file of the Hub's can be here under another spelling of its name. It is one file: either
    // the owner respelled it here, and the Hub follows, or this folder takes the Hub's spelling.
    const respelledHere = new Map<string, string>();
    const leftAlone = new Set<string>();
    for (const path of new Set([...remoteMap.keys(), ...Object.keys(base)])) {
      const here = byKey.get(keyOf(path));
      const file = here !== undefined && here !== path && !scan.files.has(path) ? scan.files.get(here) : undefined;
      if (!file || here === undefined || shouldIgnoreSyncPath(path) || wasSkipped(path)) continue;
      const found = resolveSafeLocalPath(localDir, path, platform);
      if (!found || stampOf(found)?.ino !== file.stamp.ino) continue; // two files, where case does make a difference
      const remote = remoteMap.get(path);
      const prev = base[path];
      const isHereOnHub = isAlive(remoteMap.get(here));
      let same = file;
      if (prev?.here === here) {
        // Only its folder is spelled differently, and has been all along.
        if (!isAlive(remote) && isHereOnHub) continue;
      } else if (!isAlive(remote)) {
        continue;
      } else if (prev && !changedSince(remote, prev) && (isHereOnHub || !base[here])) {
        respelledHere.set(path, here);
        continue;
      } else if (isHereOnHub) {
        continue; // the Hub has both, and there is room for one
      } else {
        const sizeBytes = sizeByKey.get(keyOf(path)) ?? 0;
        try {
          if (isMine(sizeBytes)) same = respell(file, here, path);
          else if (sizeBytes > sizes.upTo) result.larger.push(sizeBytes);
        } catch (err) {
          if (err instanceof CloudFolderUnavailableError) throw err;
          result.problems.push({ path, message: reasonFor(err) });
        }
        if (same === file) {
          leftAlone.add(path).add(here);
          continue;
        }
      }
      scan.files.delete(here);
      scan.files.set(path, { ...same, relPath: path });
      if (!prev && base[here]) base[path] = { ...base[here], version: 0 }; // each path has versions of its own
      delete base[here];
    }

    // Small ones first, and before that what needs no transfer: a deleted file may have to make room for a folder of its name.
    const sizeOf = (path: string) => {
      const remote = remoteMap.get(path);
      const local = scan.files.get(path);
      const isDelete = local ? isDeletedElsewhere(path, local, remote) : !isAlive(remote) || isDeletedHere(path, remote);
      return isDelete ? 0 : sizeByKey.get(keyOf(path)) ?? 0;
    };
    const paths = [...new Set([...scan.files.keys(), ...remoteMap.keys(), ...Object.keys(base)])]
      .filter((path) => !shouldIgnoreSyncPath(path) && !wasSkipped(path) && !leftAlone.has(path))
      // An old spelling goes from the Hub after the new one is there.
      .sort((a, b) => Number(respelledHere.has(a)) - Number(respelledHere.has(b)) || sizeOf(a) - sizeOf(b));

    const gone = paths.filter((path) => isDeletedHere(path, remoteMap.get(path)) && !respelledHere.has(path) && !opts.deletedOnPurpose?.(base[path]?.here ?? path));
    if (isMassDelete(gone.length, Object.keys(base).length) && gone.length > (opts.confirmDeletes ?? 0)) result.heldDeletes = gone.length;
    const held = new Set(result.heldDeletes ? gone : []);

    const foldersHere = new Map<string, string>();
    /** How a folder is spelled here. */
    const folderHere = (dir: string): string => {
      let here = foldersHere.get(dir);
      if (here === undefined) {
        const parent = dir.includes("/") ? `${folderHere(dirname(dir))}/` : "";
        const name = dir.slice(dir.lastIndexOf("/") + 1);
        let names: string[] = [];
        try { names = readdirSync(join(localDir, parent)); } catch { /* gone by now */ }
        here = parent + (names.includes(name) ? name : names.find((n) => nameKey(n) === nameKey(name)) ?? name);
        foldersHere.set(dir, here);
      }
      return here;
    };
    const agree = (relPath: string, { sha256, executable, version }: SyncBase) => {
      const name = nameHere(relPath);
      const here = name.includes("/") ? `${folderHere(dirname(name))}${name.slice(name.lastIndexOf("/"))}` : name;
      base[relPath] = { sha256, executable, version, ...(here !== name && { here }) };
    };

    const push = async (relPath: string, file: LocalFile, expectedVersion: number, executable: boolean) => {
      const stored = await transport.uploadFile(namespace, { ...file, relPath, executable }, expectedVersion);
      agree(relPath, { ...stored, sha256: file.sha256 });
      result.uploaded += 1;
    };

    /** Puts the Hub's content in place of `local`, which may first move aside to `keepAs`. */
    const pull = async (relPath: string, local: LocalFile | undefined, keepAs?: string) => {
      const dest = local?.absPath ?? localPath(relPath);
      requireSameFolder();
      if (!local && stampOf(dest)) throw inTheWay(relPath);
      // The scan names the link as it is spelled here, which can be another way than on the Hub.
      if (isBehindLink(localDir, dest)) throw new Error("Its folder is a link here. Links are not synced.");
      const stored = await transport.downloadFile(namespace, relPath, async (file, chunks) => {
        await saveFile(dest, chunks, {
          ...file,
          beforeReplace: () => {
            requireSameFolder();
            const now = stampOf(dest);
            if (!local && now) throw inTheWay(relPath);
            if (keepAs) {
              if (now && !lstatSync(dest).isFile()) throw new FileChangedError();
              if (now) renameSync(dest, keepAs);
            } else if (!sameStamp(now, local?.stamp ?? null)) throw new FileChangedError();
          },
        });
        return file;
      });
      if (!stored) throw new MissingContentError();
      agree(relPath, stored);
      result.downloaded += 1;
    };

    const syncPath = async (relPath: string, remote: HubSyncFileEntry | undefined): Promise<void> => {
      let local = scan.files.get(relPath);
      const prev = base[relPath];

      if (!local) {
        if (!isAlive(remote)) {
          delete base[relPath];
        } else if (!isDeletedHere(relPath, remote)) {
          await pull(relPath, undefined);
        } else if (!held.has(relPath)) {
          requireSameFolder();
          const path = localPath(relPath);
          const spelling = respelledHere.get(relPath);
          if (spelling !== undefined) {
            if (!base[spelling]) return; // the new spelling is not on the Hub yet
          } else if (stampOf(path) && !lstatSync(path).isDirectory()) throw inTheWay(relPath); // a folder in its place: the file is gone
          await transport.deleteFile(namespace, relPath, remote.version);
          delete base[relPath];
          result.deleted += 1;
        }
        return;
      }

      if (!local.sha256) {
        local = { ...local, sha256: await hashFile(local.absPath, local.sizeBytes) };
        if (!sameStamp(stampOf(local.absPath), local.stamp)) throw new FileChangedError();
      }

      if (!isAlive(remote)) {
        if (isDeletedElsewhere(relPath, local, remote)) {
          requireSameFolder();
          if (!sameStamp(stampOf(local.absPath), local.stamp)) throw new FileChangedError();
          rmSync(local.absPath, { force: true });
          pruneEmptyParents(dirname(local.absPath), localDir);
          delete base[relPath];
          result.deleted += 1;
        } else {
          await push(relPath, local, remote?.version ?? 0, local.executable ?? prev?.executable ?? false);
        }
        return;
      }

      if (local.sha256 === remote.sha256) {
        const wasExecutable = prev?.executable ?? false;
        if (local.executable !== undefined && local.executable !== remote.executable) {
          if (remote.executable === wasExecutable) return push(relPath, local, remote.version, local.executable);
          requireSameFolder();
          if (!sameStamp(stampOf(local.absPath), local.stamp)) throw new FileChangedError();
          setExecutable(local.absPath, remote.executable);
        }
        agree(relPath, remote);
        return;
      }

      if (!changedSince(local, prev)) return pull(relPath, local);
      if (!changedSince(remote, prev)) return push(relPath, local, remote.version, local.executable ?? remote.executable);

      // Changed on both sides: what is here moves to a copy beside it, and the Hub's takes its place.
      let copy = buildConflictPath(relPath, opts.podId);
      for (let n = 2; stampOf(localPath(copy)); n++) copy = buildConflictPath(relPath, opts.podId).replace(/(\.conflict-[^./]+)/, `$1-${n}`);
      try {
        await pull(relPath, local, localPath(copy));
      } catch (err) {
        // What is here is all there is of it.
        if (err instanceof MissingContentError) return push(relPath, local, remote.version, local.executable ?? remote.executable);
        throw err;
      }
      result.conflicts += 1;
      const kept = stampOf(localPath(copy));
      if (!kept) return;
      const sha256 = await hashFile(localPath(copy), kept.sizeBytes);
      await push(copy, { ...local, relPath: copy, absPath: localPath(copy), sha256, sizeBytes: kept.sizeBytes, stamp: kept }, remoteMap.get(copy)?.version ?? 0, local.executable ?? false)
        .catch((err: unknown) => {
          if (err instanceof HubUnavailableError) throw err;
          result.problems.push({ path: copy, message: reasonFor(err) }); // a new file for the next pass
        });
    };

    opts.onExpected?.(paths.flatMap((path) => {
      const remote = remoteMap.get(path);
      const prev = base[path];
      const isExpected = isAlive(remote) && (scan.files.has(path) ? !!prev && changedSince(remote, prev) : !isDeletedHere(path, remote));
      return isExpected ? [{ path, sizeBytes: remote.sizeBytes }] : [];
    }));

    const startedAt = Date.now();
    for (const relPath of paths) {
      let remote = remoteMap.get(relPath);
      const sizeBytes = sizeOf(relPath);
      if (sizeBytes > sizes.upTo) {
        const local = scan.files.get(relPath);
        const prev = base[relPath];
        if (!local?.sha256 || !isAlive(remote) || changedSince(local, prev) || changedSince(remote, prev)) result.larger.push(sizeBytes);
      }
      if (!isMine(sizeBytes) || result.unfinished) continue;
      // Only after some progress, so that files which fail every time don't keep the rest from their turn. Deletes all go in one pass: an answer is for one.
      if (sizeBytes > 0 && opts.maxMs !== undefined && Date.now() - startedAt > opts.maxMs && result.uploaded + result.downloaded + result.deleted > 0) {
        result.unfinished = true;
        continue;
      }
      for (let attempt = 1; ; attempt++) {
        try {
          await syncPath(relPath, remote);
        } catch (err) {
          if (err instanceof HubUnavailableError || err instanceof CloudFolderUnavailableError) throw err;
          if (err instanceof VersionConflictError && attempt < 3) {
            // Decide again, now with what somebody else just put there.
            remote = err.current ?? undefined;
            continue;
          }
          result.problems.push({ path: relPath, message: reasonFor(err) });
        }
        break;
      }
    }
  } finally {
    result.fileCount = Object.keys(savePass(opts.stateFile, state, before, scanned).files).length;
  }

  return result;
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
