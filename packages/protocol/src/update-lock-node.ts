/**
 * The per-installation update lock shared by Helm Desktop's self-updater and helmd's installer: a
 * `.<name>.helm-update` directory beside the target, created with an exclusive `mkdir`. Not re-exported from
 * `@helm/protocol` (the browser bundle must stay `fs`-free): import `@helm/protocol/update-lock-node`.
 *
 * Owner records are symlinks whose target is the record text, because creating one is atomic, exclusive and never
 * leaves a half-written file. The creator writes `owner`. Whoever recovers an abandoned lock takes it over in place by
 * creating `after-<token of the dead owner>`, so of several recoverers exactly one wins and a live lock is never
 * deleted from under its owner. The last record in that chain owns the lock.
 *
 * Recovery happens only when no live process can own the lock; every doubt counts as "still owned". Versions before
 * owner records left a bare directory, which other versions still respect and create.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";

export interface UpdateLockOptions {
  /** Runs a command and resolves with its stdout; rejects when it fails. Only used on macOS. */
  run: (command: string, args: string[]) => Promise<string>;
  platform?: string;
  /** Deletes a file or directory tree. */
  remove?: (path: string) => void | Promise<void>;
  /** Error text when the lock stays taken; the `EEXIST` error itself by default. */
  busyMessage?: string;
}

interface Owner {
  token: string;
  pid: number;
  /** Identifies the machine and PID namespace; a PID from another one says nothing here. */
  host: string;
  /** Changes on every boot; empty when unknown. */
  boot: string;
}

/** Newest timestamp of a lock directory that carries no owner record. */
interface Unowned { token: string; touchedAt: number }

const OWNER = "owner";
const successor = (token: string) => `after-${token}`;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

function writeOwnerRecord(path: string, text: string, platform: string): void {
  if (platform === "win32") {
    mkdirSync(`${path}.claim`, { mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
  } else {
    symlinkSync(text, path);
  }
}

export function updateLockPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.helm-update`);
}

/** Hold the lock for `target` while `action` runs. Waits about five seconds for another live owner. */
export async function withUpdateLock<T>(target: string, options: UpdateLockOptions, action: (dir: string) => Promise<T> | T): Promise<T> {
  const platform = options.platform ?? process.platform;
  const dir = updateLockPath(target);
  const remove = options.remove ?? ((path: string) => rm(path, { recursive: true, force: true }));
  const me = await identify(options);
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      // Without a record (a filesystem without symlinks) the lock still works; it just cannot be recovered.
      try { writeOwnerRecord(join(dir, OWNER), JSON.stringify(me), platform); } catch { /* same as an older version's lock */ }
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (await takeOver(dir, me, options)) break;
      if (attempt >= 50) throw options.busyMessage ? new Error(options.busyMessage) : error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    await clear(dir, target, remove); // Leftovers of a dead owner; nothing in a new lock.
    return await action(dir);
  } finally {
    // The records go last and in one step, so a crash at any point leaves a lock that can be recovered.
    await clear(dir, target, remove);
    const released = `${dir}.${me.token}`;
    renameSync(dir, released);
    await remove(released);
  }
}

/** Delete everything but the owner records. */
async function clear(dir: string, target: string, remove: (path: string) => void | Promise<void>): Promise<void> {
  // An owner that died between the two renames left the only copy of the app here. Never delete that.
  const previous = join(dir, "Helm.previous.app");
  if (existsSync(previous) && !existsSync(target)) renameSync(previous, target);
  for (const name of readdirSync(dir)) {
    if (name !== OWNER && name !== `${OWNER}.claim` && !name.startsWith(successor(""))) await remove(join(dir, name));
  }
}

async function identify({ platform = process.platform, run }: UpdateLockOptions): Promise<Owner> {
  const token = randomUUID();
  const owner: Owner = { token, pid: process.pid, host: "", boot: "" };
  try {
    if (platform === "darwin") {
      owner.boot = (await run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])).trim();
    } else if (platform === "win32") {
      // Matches apps/mac/src/lock.blood on Windows (single-host local filesystem, PID liveness check).
      owner.host = "";
      owner.boot = "";
    } else {
      owner.host = token; // Matches nobody, so an unidentified machine never has its lock recovered.
      owner.boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      owner.host = `${readFileSync("/etc/machine-id", "utf8").trim()} ${readlinkSync("/proc/self/ns/pid")}`;
    }
  } catch { /* unknown stays unknown */ }
  return owner;
}

function readRecord(path: string, platform: string): Owner | undefined {
  try {
    const raw = platform === "win32" ? readFileSync(path, "utf8") : readlinkSync(path);
    return JSON.parse(raw) as Owner;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** Throws when the directory disappears or a record is unreadable; both mean "do not touch". */
function currentOwner(dir: string, platform: string): Owner | Unowned {
  const stat = statSync(dir, { bigint: true });
  const newest = [stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs].reduce((a, b) => (a > b ? a : b));
  let owner: Owner | Unowned = readRecord(join(dir, OWNER), platform) ?? { token: `unowned-${stat.ino}-${stat.birthtimeNs}`, touchedAt: Number(newest) };
  for (;;) {
    const next = readRecord(join(dir, successor(owner.token)), platform);
    if (!next) return owner;
    owner = next;
  }
}

async function takeOver(dir: string, me: Owner, options: UpdateLockOptions): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  try {
    const owner = currentOwner(dir, platform);
    if (!await abandoned(dir, owner, me, options)) return false;
    const claim = join(dir, successor(owner.token));
    writeOwnerRecord(claim, JSON.stringify(me), platform);
    // While we were checking, the lock may have been recovered, released and taken again: then our claim is not in the
    // new lock's chain, and that lock is not ours.
    if (currentOwner(dir, platform).token === me.token) return true;
    try { unlinkSync(claim); } catch { /* ignore */ }
  } catch { /* lost the race, or cannot tell */ }
  return false;
}

async function abandoned(dir: string, owner: Owner | Unowned, me: Owner, { platform = process.platform, run }: UpdateLockOptions): Promise<boolean> {
  if ("touchedAt" in owner) {
    // No record, so no PID to check: an older version made it. Only a lock from before this boot is certain to be dead.
    // Two clocks have to agree, because `uptime` follows later clock changes and launchd's start time does not follow
    // any. Linux has no such second clock, so there an unowned lock is left alone.
    if (platform !== "darwin" || !(owner.touchedAt + 60_000 < Date.now() - uptime() * 1000)) return false;
    const started = Date.parse(`${(await run("/usr/bin/env", ["TZ=UTC", "LC_ALL=C", "/bin/ps", "-p", "1", "-o", "lstart="])).trim()} UTC`);
    if (!(owner.touchedAt + 60_000 < started)) return false;
  } else {
    if (owner.host !== me.host) return false;
    const rebooted = !!owner.boot && !!me.boot && owner.boot !== me.boot;
    // A reused PID looks alive; the lock then waits for that process to end or for a reboot.
    if (!rebooted && pidMayBeAlive(owner.pid)) return false;
  }
  if (platform !== "darwin") return true; // Linux installs start no processes while they hold the lock.
  // A killed owner's `ditto`, `xattr` or `codesign` keeps running and names this directory in its arguments. The owner is
  // dead, so no new ones can start.
  const commands = await run("/bin/ps", ["-axww", "-o", "command="]);
  return !!commands.trim() && !commands.includes(dir);
}

function pidMayBeAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}
