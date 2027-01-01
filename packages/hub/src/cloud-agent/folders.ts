import { chownSync, lstatSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";

/** The most files and folders a person can have: each takes room on the disk that the limit in bytes does not count. */
const MAX_FILES = 5_000_000;

/** Runs a program of the machine's. */
async function must(...command: string[]): Promise<string> {
  const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // xfs_quota says what went wrong, and ends as if nothing had.
  if (exitCode !== 0 || stderr) throw new Error(`${command[0]} failed: ${stderr || stdout}`);
  return stdout.trim();
}

export const diskSpaceOf = (dir: string) => {
  const { bavail, blocks, bsize } = statfsSync(dir);
  return { free: bavail * bsize, total: blocks * bsize };
};

/**
 * Gives folders to a pod's user, and holds those on the machine's own disk to one limit together. `id` is the XFS project that counts
 * them: a new file is in that of its folder, and nobody in a pod, root there included, can move one to another.
 */
export async function prepareFolders({ dirs, uid, disk, id, limit }: { dirs: string[]; uid: number; disk: string; id: number; limit: string }): Promise<void> {
  for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.getuid?.() !== 0) return; // In tests. On a machine with pods the agent is root.
  const mount = await must("findmnt", "-nro", "TARGET", "--target", disk);
  const quota = (command: string) => must("xfs_quota", "-x", "-c", command, mount);
  await quota(`limit -p bhard=${limit} ihard=${MAX_FILES} ${id}`);
  for (const dir of dirs) {
    if (statSync(dir).uid === uid) continue;
    if (statSync(dir).dev === statSync(disk).dev) await quota(`project -s -p ${dir} ${id}`);
    // From when the person had another pod here. Links in there are changed themselves, never what they point at.
    const inside = readdirSync(dir).map((name) => join(dir, name));
    if (inside.length) await must("chown", "-Rh", `${uid}:${uid}`, "--", ...inside);
    chownSync(dir, uid, uid); // Last, because it marks the folder as done.
  }
}

/**
 * A Chromium that was killed leaves its profile locked, in the name of a container that is gone. The next one would take that for another
 * computer's and never open it. The profile could be a link to somebody else's: what is in the folder is the pod's to decide.
 */
export function unlockProfile(dataDir: string): void {
  const profile = join(dataDir, "browser-profile");
  if (lstatSync(profile, { throwIfNoEntry: false })?.isDirectory()) rmSync(join(profile, "SingletonLock"), { force: true });
}
