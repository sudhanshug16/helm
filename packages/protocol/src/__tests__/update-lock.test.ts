import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { updateLockPath, withUpdateLock, type UpdateLockOptions } from "../update-lock-node";

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "helm-update-lock-test-"));
  temps.push(root);
  const target = join(root, "Helm.app");
  mkdirSync(target);
  return { root, target, dir: updateLockPath(target) };
}

/** A Mac whose boot id, launchd start and process list are under the test's control. */
function mac(state: { boot?: string; launchd?: Date; processes?: string; fail?: boolean } = {}): UpdateLockOptions {
  return {
    platform: "darwin",
    run: async (command, args) => {
      if (state.fail) throw new Error("cannot run");
      if (command.endsWith("sysctl")) return `${state.boot ?? "boot-now"}\n`;
      if (args.includes("lstart=")) return (state.launchd ?? new Date()).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) ([\d:]+) GMT$/, "$1 $3 $2 $5 $4");
      return state.processes ?? "/sbin/launchd\n";
    },
  };
}

/** PID of a process that has already ended. */
function deadPid(): number {
  return Bun.spawnSync(["true"]).pid;
}

function leaveLock(dir: string, record?: { pid: number; boot?: string; host?: string; token?: string }) {
  mkdirSync(dir);
  writeFileSync(join(dir, "leftover"), "partial copy");
  if (record) symlinkSync(JSON.stringify({ token: "dead", host: "", boot: "boot-now", ...record }), join(dir, "owner"));
}

/** Fails fast: a respected lock would otherwise be retried for five seconds. */
async function isRespected(target: string, options: UpdateLockOptions): Promise<boolean> {
  let entered = false;
  const attempt = withUpdateLock(target, options, () => { entered = true; }).catch(() => {});
  await Promise.race([attempt, Bun.sleep(600)]);
  const respected = !entered;
  rmSync(updateLockPath(target), { recursive: true, force: true }); // Lets the attempt finish.
  await attempt;
  return respected;
}

describe("update lock", () => {
  test("is exclusive, records its owner, and leaves nothing behind", async () => {
    const { root, target, dir } = setup();
    await withUpdateLock(target, mac(), () => {
      expect(JSON.parse(readlinkSync(join(dir, "owner")))).toMatchObject({ pid: process.pid, boot: "boot-now" });
    });
    await expect(withUpdateLock(target, mac(), () => { throw new Error("install failed"); })).rejects.toThrow("install failed");
    expect(readdirSync(root)).toEqual(["Helm.app"]);
  });

  test("a second taker waits for a live owner", async () => {
    const { root, target } = setup();
    const order: string[] = [];
    await Promise.all([
      withUpdateLock(target, mac(), async () => { order.push("a+"); await Bun.sleep(250); order.push("a-"); }),
      Bun.sleep(20).then(() => withUpdateLock(target, mac(), () => { order.push("b"); })),
    ]);
    expect(order).toEqual(["a+", "a-", "b"]);
    expect(readdirSync(root)).toEqual(["Helm.app"]);
  });

  test("a live owner is respected to the end and its files are untouched", async () => {
    const { target, dir } = setup();
    leaveLock(dir, { pid: process.pid });
    await expect(withUpdateLock(target, { ...mac(), busyMessage: "busy" }, () => {})).rejects.toThrow("busy");
    expect(readFileSync(join(dir, "leftover"), "utf8")).toBe("partial copy");
    expect(readdirSync(dir).sort()).toEqual(["leftover", "owner"]);
  }, 15_000);

  test("a dead owner's lock is recovered, with its leftovers", async () => {
    const { root, target, dir } = setup();
    leaveLock(dir, { pid: deadPid() });
    await withUpdateLock(target, mac(), () => { expect(existsSync(join(dir, "leftover"))).toBe(false); });
    expect(readdirSync(root)).toEqual(["Helm.app"]);
  });

  test("a reused PID does not matter after a reboot", async () => {
    const { target, dir } = setup();
    leaveLock(dir, { pid: process.pid, boot: "boot-before" });
    let entered = false;
    await withUpdateLock(target, mac(), () => { entered = true; });
    expect(entered).toBe(true);
  });

  test("a recovery that itself died can be recovered", async () => {
    const { root, target, dir } = setup();
    leaveLock(dir, { pid: deadPid() });
    symlinkSync(JSON.stringify({ token: "second", pid: deadPid(), host: "", boot: "boot-now" }), join(dir, "after-dead"));
    await withUpdateLock(target, mac(), () => {});
    expect(readdirSync(root)).toEqual(["Helm.app"]);
  });

  test("a dead owner whose recoverer is alive is respected", async () => {
    const { target, dir } = setup();
    leaveLock(dir, { pid: deadPid() });
    symlinkSync(JSON.stringify({ token: "second", pid: process.pid, host: "", boot: "boot-now" }), join(dir, "after-dead"));
    expect(await isRespected(target, mac())).toBe(true);
  });

  test("a killed owner's copy that still runs keeps the lock", async () => {
    const { target, dir } = setup();
    leaveLock(dir, { pid: deadPid() });
    expect(await isRespected(target, mac({ processes: `/sbin/launchd\n/usr/bin/ditto /mnt/Helm.app ${dir}/Helm.app\n` }))).toBe(true);
  });

  test("every doubt keeps the lock: other machine, no process list, unreadable record", async () => {
    const cases: [(dir: string) => void, UpdateLockOptions][] = [
      [(dir) => leaveLock(dir, { pid: deadPid(), host: "elsewhere" }), mac()],
      [(dir) => leaveLock(dir, { pid: deadPid() }), mac({ fail: true })],
      [(dir) => leaveLock(dir, { pid: deadPid() }), mac({ processes: "" })],
      [(dir) => leaveLock(dir, { pid: 0 }), mac()],
      [(dir) => { leaveLock(dir); symlinkSync("not json", join(dir, "owner")); }, mac()],
    ];
    expect(await Promise.all(cases.map(async ([leave, options]) => {
      const { target, dir } = setup();
      leave(dir);
      return isRespected(target, options);
    }))).toEqual(cases.map(() => true));
  });

  describe("a lock without a record, as earlier versions make it", () => {
    // Birth and change times cannot be set, so "before this boot" is simulated by a boot in the future of the lock.
    const later = () => new Date(Date.now() + 3_600_000);

    test("made during this boot is respected", async () => {
      const { target, dir } = setup();
      leaveLock(dir);
      utimesSync(dir, new Date(0), new Date(0)); // An old modification time alone proves nothing.
      expect(await isRespected(target, mac({ launchd: new Date(Date.now() - uptime() * 1000) }))).toBe(true);
    });

    test("is respected when only one of the two clocks calls it older than this boot", async () => {
      const { target, dir } = setup();
      leaveLock(dir);
      expect(await isRespected(target, mac({ launchd: later() }))).toBe(true);
    });

    test("from before this boot is recovered", async () => {
      const { root, target, dir } = setup();
      leaveLock(dir);
      const now = Date.now;
      const ahead = uptime() * 1000 + 3_600_000;
      Date.now = () => now() + ahead;
      try {
        let entered = false;
        await withUpdateLock(target, mac({ launchd: later() }), () => { entered = true; });
        expect(entered).toBe(true);
      } finally { Date.now = now; }
      expect(readdirSync(root)).toEqual(["Helm.app"]);
    });
  });

  test("of many recoverers exactly one at a time holds the lock", async () => {
    const { root, target, dir } = setup();
    leaveLock(dir, { pid: deadPid() });
    let inside = 0;
    let most = 0;
    let runs = 0;
    await Promise.all(Array.from({ length: 8 }, () => withUpdateLock(target, mac(), async () => {
      most = Math.max(most, ++inside);
      runs++;
      await Bun.sleep(5);
      inside--;
    })));
    expect({ most, runs }).toEqual({ most: 1, runs: 8 });
    expect(readdirSync(root)).toEqual(["Helm.app"]);
  });

  test("puts the app back when the dead owner had moved it away", async () => {
    const { root, target, dir } = setup();
    rmSync(target, { recursive: true });
    leaveLock(dir, { pid: deadPid() });
    mkdirSync(join(dir, "Helm.previous.app"));
    writeFileSync(join(dir, "Helm.previous.app", "version"), "old");
    await withUpdateLock(target, mac(), () => { expect(readFileSync(join(target, "version"), "utf8")).toBe("old"); });
    expect(readdirSync(root)).toEqual(["Helm.app"]);
  });

  test.skipIf(process.platform !== "linux")("Linux: recovers a killed process's lock, leaves a recordless one alone", async () => {
    const linux: UpdateLockOptions = { platform: "linux", run: async () => "" };
    const { root, target, dir } = setup();
    const script = `import { withUpdateLock } from ${JSON.stringify(join(import.meta.dir, "../update-lock-node.ts"))};
      await withUpdateLock(${JSON.stringify(target)}, { platform: "linux", run: async () => "" }, async () => { console.log("held"); await Bun.sleep(60_000); });`;
    const owner = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    await owner.stdout.getReader().read();
    expect(readdirSync(dir)).toEqual(["owner"]);
    owner.kill("SIGKILL");
    await owner.exited;
    let entered = false;
    await withUpdateLock(target, linux, () => { entered = true; });
    expect(entered).toBe(true);
    expect(readdirSync(root)).toEqual(["Helm.app"]);
    leaveLock(dir);
    expect(await isRespected(target, linux)).toBe(true);
  });
});
