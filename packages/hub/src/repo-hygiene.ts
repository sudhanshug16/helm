import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { removeLeftoverUploads } from "./blob-store";

/**
 * Crash-recovery hygiene for Hub bare Git repositories and temporary files.
 *
 * A `SIGKILL` / OOM / power cut during git operations or Hub startup can leave behind:
 * - temporary internal staging refs (`refs/helm-internal/*`)
 * - git's own `*.lock` files (`HEAD.lock`, `config.lock`, `packed-refs.lock`, `refs/**\/*.lock`)
 * - temporary pack/object/hook files (`objects/pack/tmp_*`, `objects/tmp_obj_*`, `objects/incoming-*`, `hooks/*.tmp`)
 * - unfinished upload / blob / secret temp files in `<dataDir>`
 *
 * Every `.lock` file is checked to ensure no live process holds an open descriptor to it
 * before removal.
 */

export const INTERNAL_REF_PREFIX = "refs/helm-internal/";

function gitEnvMinimal(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: "/nonexistent",
  };
}

/**
 * Return true if any live process currently holds an open file descriptor to `filePath`.
 * Uses `/proc/<pid>/fd` on Linux and `lsof` on macOS/BSD.
 */
export function isPathHeldByLiveProcess(filePath: string): boolean {
  let target: string;
  try {
    target = realpathSync(filePath);
  } catch {
    return false;
  }

  if (process.platform === "linux" && existsSync("/proc")) {
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const fdDir = `/proc/${entry}/fd`;
        let fds: string[];
        try {
          fds = readdirSync(fdDir);
        } catch {
          continue;
        }
        for (const fd of fds) {
          try {
            if (readlinkSync(`${fdDir}/${fd}`) === target) return true;
          } catch {
            continue;
          }
        }
      }
      return false;
    } catch {
      // Fall through to lsof if /proc traversal failed unexpectedly
    }
  }

  const lsofBin = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
  const res = Bun.spawnSync([lsofBin, "-w", "-t", "--", target], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/bin" },
  });
  if (res.exitCode === 0) {
    return /\d+/.test(res.stdout.toString("utf8"));
  }
  // `lsof` exits 1 with empty stdout when no process holds the file.
  const stdout = res.stdout.toString("utf8").trim();
  const stderr = res.stderr.toString("utf8").trim();
  if (res.exitCode === 1 && !stdout && !/usage:|illegal option|not found/i.test(stderr)) {
    return false;
  }
  // If `lsof` itself could not run or errored unexpectedly, fail closed (treat as held)
  // rather than blindly deleting a potentially active lock.
  return true;
}

function sleepSyncMs(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function walkFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(full);
    }
  }
}

/** Return all `*.lock` files currently inside a bare git repository. */
export function listGitLockFiles(repoPath: string): string[] {
  if (!existsSync(repoPath)) return [];
  const all: string[] = [];
  walkFiles(repoPath, all);
  return all.filter((p) => p.endsWith(".lock"));
}

/** Return any stray `refs/helm-internal/*` refs (loose or packed) inside a bare git repository. */
export function listStrayInternalRefs(repoPath: string): string[] {
  if (!existsSync(repoPath)) return [];
  const found = new Set<string>();
  const internalDir = join(repoPath, "refs", "helm-internal");
  if (existsSync(internalDir)) {
    const files: string[] = [];
    walkFiles(internalDir, files);
    const prefixLen = repoPath.endsWith("/") ? repoPath.length : repoPath.length + 1;
    for (const f of files) {
      if (f.endsWith(".lock")) continue;
      found.add(f.slice(prefixLen).replace(/\\/g, "/"));
    }
  }
  const packedPath = join(repoPath, "packed-refs");
  if (existsSync(packedPath)) {
    try {
      for (const line of readFileSync(packedPath, "utf8").split("\n")) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const sp = line.indexOf(" ");
        if (sp <= 0) continue;
        const refName = line.slice(sp + 1).trim();
        if (refName.startsWith(INTERNAL_REF_PREFIX) || refName === "refs/helm-internal") {
          found.add(refName);
        }
      }
    } catch {
      // Ignore unreadable packed-refs here; git operations will surface corruption.
    }
  }
  return [...found].sort();
}

export interface RepoCleanupReport {
  removedLocks: string[];
  activeLocks: string[];
  removedTempRefs: string[];
  removedTempFiles: string[];
}

/**
 * Remove stale unheld `*.lock` files, stray `refs/helm-internal/*` refs, and
 * leftover temporary git pack/object/hook files inside one bare repository.
 * Throws if any `.lock` file is actively held by a live process.
 */
export function cleanStaleGitRepoArtifacts(
  repoPath: string,
  opts: { log?: (message: string) => void; throwOnActiveLock?: boolean } = {},
): RepoCleanupReport {
  const report: RepoCleanupReport = {
    removedLocks: [],
    activeLocks: [],
    removedTempRefs: [],
    removedTempFiles: [],
  };
  if (!existsSync(repoPath)) return report;

  // 1. Check and remove stale `*.lock` files (only when no live process holds them).
  // Allow a brief grace retry in case a child `git` process from a just-killed Hub is still tearing down.
  for (const lockFile of listGitLockFiles(repoPath)) {
    let held = isPathHeldByLiveProcess(lockFile);
    for (let attempt = 0; held && attempt < 3 && existsSync(lockFile); attempt++) {
      sleepSyncMs(40);
      held = isPathHeldByLiveProcess(lockFile);
    }
    if (!existsSync(lockFile)) continue;
    if (held) {
      report.activeLocks.push(lockFile);
    } else {
      rmSync(lockFile, { force: true });
      report.removedLocks.push(lockFile);
    }
  }
  if (report.activeLocks.length > 0 && opts.throwOnActiveLock !== false) {
    throw new Error(`Repository lock is still held by another running process: ${report.activeLocks.join(", ")}`);
  }

  // 2. Remove stray `refs/helm-internal/*` loose refs and packed refs.
  const strayRefs = listStrayInternalRefs(repoPath);
  const internalDir = join(repoPath, "refs", "helm-internal");
  if (existsSync(internalDir)) {
    rmSync(internalDir, { recursive: true, force: true });
  }
  // If any stray internal ref also lives in packed-refs, delete via git update-ref.
  const remainingPacked = listStrayInternalRefs(repoPath);
  if (remainingPacked.length > 0 && existsSync(join(repoPath, "HEAD"))) {
    const stdin = `${remainingPacked.map((r) => `delete ${r}`).join("\n")}\n`;
    const del = Bun.spawnSync(["git", "-C", repoPath, "update-ref", "--stdin"], {
      stdin: Buffer.from(stdin, "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      env: gitEnvMinimal(),
    });
    if (del.exitCode !== 0) {
      throw new Error(`Could not remove leftover staging refs in ${repoPath}: ${del.stderr.toString("utf8").trim()}`);
    }
  }
  report.removedTempRefs.push(...strayRefs);

  // 3. Remove leftover temporary git pack/object/incoming/hook files left by a kill.
  const objectsDir = join(repoPath, "objects");
  if (existsSync(objectsDir)) {
    for (const entry of readdirSync(objectsDir, { withFileTypes: true })) {
      const full = join(objectsDir, entry.name);
      if (entry.isDirectory() && entry.name.startsWith("incoming-")) {
        rmSync(full, { recursive: true, force: true });
        report.removedTempFiles.push(full);
      } else if (entry.isFile() && entry.name.startsWith("tmp_obj_") && !isPathHeldByLiveProcess(full)) {
        rmSync(full, { force: true });
        report.removedTempFiles.push(full);
      }
    }
    const packDir = join(objectsDir, "pack");
    if (existsSync(packDir)) {
      for (const entry of readdirSync(packDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (
          entry.name.startsWith("tmp_pack_") ||
          entry.name.startsWith("tmp_idx_") ||
          entry.name.startsWith("tmp_bitmap_") ||
          entry.name.startsWith("tmp_rev_")
        ) {
          const full = join(packDir, entry.name);
          if (!isPathHeldByLiveProcess(full)) {
            rmSync(full, { force: true });
            report.removedTempFiles.push(full);
          }
        }
      }
    }
  }

  const hooksDir = join(repoPath, "hooks");
  if (existsSync(hooksDir)) {
    for (const entry of readdirSync(hooksDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".tmp")) {
        const full = join(hooksDir, entry.name);
        if (!isPathHeldByLiveProcess(full)) {
          rmSync(full, { force: true });
          report.removedTempFiles.push(full);
        }
      }
    }
  }

  if (
    opts.log &&
    (report.removedLocks.length > 0 || report.removedTempRefs.length > 0 || report.removedTempFiles.length > 0)
  ) {
    opts.log(
      `cleaned stale repository artifacts in ${repoPath}: ${report.removedLocks.length} lock(s), ${report.removedTempRefs.length} temp ref(s), ${report.removedTempFiles.length} temp file(s)`,
    );
  }

  return report;
}

/** Clean stale locks, stray internal refs, and temp files across every bare repo under `reposDir`. */
export function cleanAllReposArtifacts(reposDir: string, log?: (message: string) => void): RepoCleanupReport {
  const aggregate: RepoCleanupReport = {
    removedLocks: [],
    activeLocks: [],
    removedTempRefs: [],
    removedTempFiles: [],
  };
  if (!existsSync(reposDir)) return aggregate;

  const repoPaths: string[] = [];
  const setupPath = join(reposDir, "setup.git");
  if (existsSync(setupPath)) repoPaths.push(setupPath);
  const orgSharedPath = join(reposDir, "org", "shared.git");
  if (existsSync(orgSharedPath)) repoPaths.push(orgSharedPath);

  for (const sub of ["apps", "users"] as const) {
    const dir = join(reposDir, sub);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith(".git")) {
        repoPaths.push(join(dir, entry.name));
      }
    }
  }

  for (const repoPath of repoPaths) {
    const r = cleanStaleGitRepoArtifacts(repoPath, { log });
    aggregate.removedLocks.push(...r.removedLocks);
    aggregate.activeLocks.push(...r.activeLocks);
    aggregate.removedTempRefs.push(...r.removedTempRefs);
    aggregate.removedTempFiles.push(...r.removedTempFiles);
  }
  return aggregate;
}

function removeLeftoverTmpFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  const all: string[] = [];
  walkFiles(dir, all);
  for (const file of all) {
    if (!file.endsWith(".tmp")) continue;
    if (!isPathHeldByLiveProcess(file)) {
      rmSync(file, { force: true });
      removed++;
    }
  }
  return removed;
}

/** Clean unfinished uploads and `*.tmp` files left in `<dataDir>` by an earlier kill. */
export function cleanLeftoverDataDirTemps(dataDir: string): number {
  removeLeftoverUploads(dataDir);
  let removed = 0;
  removed += removeLeftoverTmpFiles(join(dataDir, "image-blobs"));
  removed += removeLeftoverTmpFiles(join(dataDir, "clips"));
  if (existsSync(dataDir)) {
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".tmp")) {
        const full = join(dataDir, entry.name);
        if (!isPathHeldByLiveProcess(full)) {
          rmSync(full, { force: true });
          removed++;
        }
      }
    }
  }
  return removed;
}
