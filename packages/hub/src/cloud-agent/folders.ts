import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Runs a program of the machine's, for what it prints. Throws when that fails. */
export type MachineCommand = (...command: string[]) => Promise<string>;

export const runOnMachine: MachineCommand = async (...command) => {
  // In English, whatever the machine speaks: what these say is read.
  const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // xfs_quota says what went wrong, and ends as if nothing had. That it leaves out links, sockets and pipes is no fault: they take no room.
  const fault = stderr.replace(/^xfs_quota: skipping special file [^]*?(?=^xfs_quota: |(?![^]))/gm, "").trim();
  if (exitCode !== 0 || fault) throw new Error(`${command[0]} failed: ${fault || stdout}`);
  return stdout.trim();
};

export const diskSpaceOf = (dir: string) => {
  const { bavail, blocks, bsize } = statfsSync(dir);
  return { free: bavail * bsize, total: blocks * bsize };
};

/** Where the disk that the folder is on is mounted. */
export const mountOf = (dir: string): string => {
  const full = resolve(dir);
  const above = dirname(full);
  return above === full || statSync(above).dev !== statSync(full).dev ? full : mountOf(above);
};

/** In whole bytes. */
export const bytesOf = (size: string): number => {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)([bkmgt]?)$/i.exec(size) ?? [];
  if (!amount) throw new Error(`"${size}" is not a size, such as 4g`);
  return Math.floor(Number(amount) * 1024 ** "bkmgt".indexOf(unit!.toLowerCase() || "b"));
};

/** The most files and folders a person can have: each takes room on the disk that the limit in bytes does not count. */
const MAX_FILES = 5_000_000;
/** Project numbers up to this are people. Podman counts what containers write with much larger ones. */
const MAX_PEOPLE = 100_000;
/**
 * helmd writes to its database before it answers. So that somebody who has used up all that is theirs can still start their pod, and make
 * room in it, each start may take this much more: in KB and in files, and so often, or the limit would be none.
 */
const TO_START = { kb: 64 * 1024, files: 1000, times: 16 };

/**
 * What Podman and Linux may need to start or end a container, in KB and in files: both make folders in it, which count for the container.
 * When Linux can't make its own, the container may start all the same, with everything in it read-only.
 */
const FOR_PODMAN = { kb: 4 * 1024, files: 100 };

interface PodsDiskOptions {
  /** A folder on it. */
  root: string;
  /** The most that a person's files can take, and the most that is written elsewhere in a pod. */
  limits: { person: string; system: string };
  /** Undefined where there is no such disk, in tests. */
  machine: MachineCommand | undefined;
  space: (dir: string) => { free: number; total: number };
  log: (msg: string) => void;
}

/**
 * The XFS disk that all pods share, with Podman's own data on it. It holds each person to a limit, with XFS's project quotas. All together
 * may use it up, and then neither Podman nor helmd could do anything there: no pod could be stopped, started or deleted any more. So a file
 * keeps some of it back. When the disk is full the file goes, after nobody in a pod may take any more.
 */
export class PodsDisk {
  private readonly personKb: number;
  private readonly systemKb: number;
  private readonly reserve: string;
  /** Everybody has their own limit, and the reserve is there. */
  private settled = false;
  /** One change at a time. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: PodsDiskOptions) {
    this.personKb = Math.floor(bytesOf(opts.limits.person) / 1024);
    this.systemKb = Math.floor(bytesOf(opts.limits.system) / 1024);
    this.reserve = join(opts.root, ".reserve");
  }

  private inTurn(change: (machine: MachineCommand) => Promise<void>): Promise<void> {
    const { machine } = this.opts;
    if (!machine) return Promise.resolve();
    const turn = this.turn.then(() => change(machine));
    this.turn = turn.catch(() => undefined);
    return turn;
  }

  private look() {
    const { free, total } = this.opts.space(this.opts.root);
    return { free, size: Math.min(4 * 1024 ** 3, Math.floor(total / 20)), held: existsSync(this.reserve) };
  }

  private async quota(machine: MachineCommand, ...commands: string[]): Promise<string> {
    return machine("xfs_quota", "-x", ...commands.flatMap((command) => ["-c", command]), mountOf(this.opts.root));
  }

  /** What each that has a limit has used, in KB or in files. `all`: include projects with no limit set yet (e.g. restored onto a fresh disk). */
  private async everybody(machine: MachineCommand, what: "b" | "i" = "b", all = false): Promise<{ id: number; used: number; limit: number }[]> {
    const lines = (await this.quota(machine, `report -p -${what} -n -N`)).split("\n").map((line) => /^#(\d+)\s+(\d+)\s+\d+\s+(\d+)/.exec(line.trim()));
    return lines.flatMap((line) => (line && (all || Number(line[3])) ? [{ id: Number(line[1]), used: Number(line[2]), limit: Number(line[3]) }] : []));
  }

  private async setLimits(machine: MachineCommand, limits: { id: number; kb: number }[]): Promise<void> {
    // Podman also sets a soft limit. Linux takes no hard one below that, without a word, and holds a container to it after a week.
    if (limits.length) await this.quota(machine, ...limits.map(({ id, kb }) => `limit -p bsoft=0 bhard=${kb}k ${id}`));
  }

  /** Whether the reserve is in use. */
  get full(): boolean {
    return !!this.opts.machine && !existsSync(this.reserve);
  }

  /**
   * Before anything that Podman or a pod has to write, and after a pod was started. Lets go of the reserve when the disk is full. Containers
   * made from then on get little of it too.
   */
  makeRoom(): Promise<void> {
    return this.inTurn(async (machine) => {
      const { free, size, held } = this.look();
      if (held && free >= size) return;
      if (!held) {
        const made = (await this.everybody(machine)).filter(({ id, used, limit }) => id > MAX_PEOPLE && limit > used + TO_START.kb);
        return this.setLimits(machine, made.map(({ id, used }) => ({ id, kb: used + TO_START.kb })));
      }
      this.settled = false;
      // XFS takes no limit of 0 for one.
      await this.setLimits(machine, (await this.everybody(machine)).map(({ id, used }) => ({ id, kb: id > MAX_PEOPLE ? used + FOR_PODMAN.kb : Math.max(1, used) })));
      rmSync(this.reserve);
      this.opts.log(`the disk with ${this.opts.root} is full: nobody in a pod can write more there until somebody has made room`);
    });
  }

  /** Before Podman starts, stops, removes or replaces a container. Those that are at their limit get the little that this takes. */
  letPodmanWork(): Promise<void> {
    return this.inTurn(async (machine) => {
      const atLimit = async (what: "b" | "i", more: number) => (await this.everybody(machine, what)).filter(({ id, used, limit }) => id > MAX_PEOPLE && limit < used + more);
      await this.setLimits(machine, (await atLimit("b", FOR_PODMAN.kb)).map(({ id, used }) => ({ id, kb: used + FOR_PODMAN.kb })));
      const files = (await atLimit("i", FOR_PODMAN.files)).map(({ id, used }) => `limit -p isoft=0 ihard=${used + FOR_PODMAN.files} ${id}`);
      if (files.length) await this.quota(machine, ...files);
    });
  }

  /** Takes the reserve, again when there is enough room, and then gives everybody their own limit back. */
  keepReserve(): Promise<void> {
    return this.inTurn(async (machine) => {
      const { free, size, held } = this.look();
      if ((held && this.settled) || free < (held ? size : 2 * size)) return;
      if (!held) await machine("fallocate", "-l", String(size), this.reserve);
      const own = (await this.everybody(machine)).map(({ id, used }) => ({ id, kb: id <= MAX_PEOPLE ? Math.max(this.personKb, used) : this.systemKb }));
      await this.setLimits(machine, own);
      this.settled = true;
    });
  }

  /**
   * Right before a pod starts: gives its folders to its user, and holds those on this disk to one limit together. `id` is the project that
   * counts them: a new file is in that of its folder, and nobody in a pod, root there included, can move one to another.
   */
  async prepareFolders({ dirs, uid, id }: { dirs: string[]; uid: number; id: number }): Promise<void> {
    for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { machine, root, limits, log } = this.opts;
    if (!machine) return;
    for (const dir of dirs) {
      if (statSync(dir).dev === statSync(root).dev) await this.count(machine, dir, id);
      if (statSync(dir).uid === uid) continue;
      // From another pod, or a copy that somebody put back. Links in there are changed themselves, never what they point at.
      const inside = readdirSync(dir).map((name) => join(dir, name));
      if (inside.length) await machine("chown", "-Rh", `${uid}:${uid}`, "--", ...inside);
      await machine("chown", `${uid}:${uid}`, dir); // Last, because it marks the folder as done.
    }
    // After that, so that it knows what they have used (also on a fresh disk where no limit is set yet).
    await this.inTurn(async (machine) => {
      const used = async (what: "b" | "i") => (await this.everybody(machine, what, true)).find((each) => each.id === id)?.used ?? 0;
      const [kb, files] = [await used("b"), await used("i")];
      const allowed = (limit: number, used: number, more: number) => Math.max(limit, Math.min(used + more, limit + TO_START.times * more));
      const own = allowed(this.personKb, kb, TO_START.kb);
      if (own > this.personKb) log(`the files in ${dirs[0]} are at their limit of ${limits.person}: a little more for now, so that the pod starts`);
      await this.quota(machine, `limit -p bhard=${this.full ? Math.min(own, kb + TO_START.kb) : own}k ihard=${allowed(MAX_FILES, files, TO_START.files)} ${id}`);
    });
  }

  /** Counts all in the folder for the project, and what comes into it. Backups know nothing of projects, so one put back is in none. */
  private async count(machine: MachineCommand, dir: string, id: number): Promise<void> {
    const unfinished = `${dir}.uncounted`; // The folder itself is done first, so it can't tell.
    const [, project, flags] = /^\s*(\d+)\s+(\S+)\s/.exec(await machine("lsattr", "-pd", dir)) ?? [];
    if (Number(project) === id && flags?.includes("P") && !existsSync(unfinished)) return;
    writeFileSync(unfinished, "");
    await this.quota(machine, `project -s -p ${dir} ${id}`);
    rmSync(unfinished);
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
