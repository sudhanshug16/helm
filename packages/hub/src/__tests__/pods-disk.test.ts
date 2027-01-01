import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PodsDisk, runOnMachine, type MachineCommand } from "../cloud-agent/folders";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-pods-disk-"));
  dirs.push(dir);
  return dir;
};

const MIB = 1024 ** 2, GIB = 1024 ** 3;

/** A disk of 500 GB, on which each may have 50. `projects` are those of XFS, in KB. */
function setup() {
  const root = tempDir();
  const space = { free: 400 * GIB, total: 500 * GIB };
  const projects: Record<number, { used: number; soft?: number; limit: number; files: number; maxFiles: number }> = {};
  /** What is in the folder is counted for its project. */
  const folder = { project: 0, inherits: false, used: 0 };
  const count = { times: 0, cutOff: false };
  const said: string[] = [];
  const reserve = join(root, ".reserve");
  const machine: MachineCommand = async (...command) => {
    if (command[0] === "lsattr") return `${String(folder.project).padStart(5)} -------------------${folder.inherits ? "P" : "-"}-- ${command[2]}`;
    if (command[0] === "fallocate") writeFileSync(reserve, ""), space.free -= Number(command[2]);
    if (command[0] !== "xfs_quota") return "";
    return command.filter((_, i) => command[i - 1] === "-c").map((each) => {
      const limit = /^limit -p(?: bsoft=0)? bhard=(\d+)k(?: ihard=(\d+))? (\d+)$/.exec(each);
      if (limit) {
        const project = (projects[Number(limit[3])] ??= { used: 0, limit: 0, files: 0, maxFiles: 0 });
        if (each.includes("bsoft=0")) project.soft = 0;
        if (Number(limit[1]) < (project.soft ?? 0)) return ""; // As Linux does.
        project.limit = Number(limit[1]);
        // Nobody may take more before there is more to take.
        if (project.limit <= project.used) expect(existsSync(reserve)).toBe(true);
        if (limit[2]) project.maxFiles = Number(limit[2]);
        return "";
      }
      const counted = /^project -s -p (\S+) (\d+)$/.exec(each);
      if (counted) {
        expect(counted[1]).toBe(join(root, "u", "data"));
        count.times++;
        Object.assign(folder, { project: Number(counted[2]), inherits: true });
        if (count.cutOff) throw new Error("the machine was turned off");
        (projects[folder.project] ??= { used: 0, limit: 0, files: 0, maxFiles: 0 }).used += folder.used;
      }
      const files = /^limit -p isoft=0 ihard=(\d+) (\d+)$/.exec(each);
      if (files) projects[Number(files[2])]!.maxFiles = Number(files[1]);
      if (!each.startsWith("report")) return "";
      // As xfs_quota 6.6 prints it.
      return ["#0              2302328          0          0     00 [--------]", ...Object.entries(projects).map(([id, { used, limit, files, maxFiles }]) =>
        `#${id}   ${each.includes("-b") ? `${used}   0   ${limit}` : `${files}   0   ${maxFiles}`}     00 [--------]`)].join("\n");
    }).join("\n");
  };
  const disk = new PodsDisk({ root, limits: { person: "50g", system: "20g" }, machine, space: () => space, log: (line) => said.push(line) });
  const start = (id: number) => disk.prepareFolders({ dirs: [join(root, "u", "data")], uid: process.getuid!(), id });
  return { disk, space, projects, folder, count, said, reserve, start };
}

const LIMIT = 50 * GIB / 1024;

test("what xfs_quota says about links, sockets and pipes is no failure, and anything else is", async () => {
  const program = join(tempDir(), "xfs_quota");
  const says = (stderr: string) => {
    writeFileSync(program, `#!/bin/sh\ncat >&2 <<'SAID'\n${stderr}\nSAID\necho done\n`);
    chmodSync(program, 0o755);
    return runOnMachine(program);
  };
  const skips = "xfs_quota: skipping special file /srv/helm/pods/u3/data/home/.codex/tmp/arg0/apply_patch\nxfs_quota: skipping special file /srv/helm/pods/u3/a name\nin two lines";
  expect(await says(skips)).toBe("done");
  for (const fault of ["xfs_quota: cannot set project on /srv/helm/pods/u3/data: Operation not permitted", "xfs_quota: cannot set limits: No space left on device"]) {
    await expect(says(fault)).rejects.toThrow(fault);
    await expect(says(`${skips}\n${fault}`)).rejects.toThrow(fault);
    await expect(says(`${fault}\n${skips}`)).rejects.toThrow(fault);
  }
});

test("somebody who has used up all that is theirs gets a little more at each start, but not for ever, and their own limit back", async () => {
  const { disk, projects, said, start } = setup();
  await disk.keepReserve();
  await start(1);
  expect(projects[1]).toMatchObject({ limit: LIMIT, maxFiles: 5_000_000 });
  expect(said).toEqual([]);
  for (let i = 0; i < 40; i++) {
    Object.assign(projects[1]!, { used: projects[1]!.limit, files: projects[1]!.maxFiles });
    await start(1);
    if (i === 0) expect(projects[1]).toMatchObject({ limit: LIMIT + 64 * 1024, maxFiles: 5_001_000 });
  }
  expect(projects[1]).toMatchObject({ limit: LIMIT + GIB / 1024, maxFiles: 5_016_000 });
  expect(said[0]).toContain("at their limit of 50g");
  Object.assign(projects[1]!, { used: 1000, files: 10 });
  await start(1);
  expect(projects[1]).toMatchObject({ limit: LIMIT, maxFiles: 5_000_000 });
});

test("when the pods have filled the disk, room is kept for Podman that nobody in a pod can take, until somebody has made some", async () => {
  const { disk, space, projects, said, reserve, start } = setup();
  await disk.keepReserve();
  expect([existsSync(reserve), space.free]).toEqual([true, 396 * GIB]);
  // Two people, and what their containers write. That of a public browser has no limit, because it can't write.
  projects[1] = { used: 30 * MIB, limit: LIMIT, files: 1, maxFiles: 1 };
  projects[2] = { used: 0, limit: LIMIT, files: 0, maxFiles: 1 };
  projects[1340001] = { used: 8, limit: 0, files: 0, maxFiles: 0 };
  projects[1340002] = { used: 3000, soft: 20 * MIB, limit: 20 * MIB, files: 0, maxFiles: 0 };
  await disk.makeRoom();
  expect(existsSync(reserve)).toBe(true);
  expect(disk.full).toBe(false);

  space.free = 100 * MIB;
  await Promise.all([disk.makeRoom(), disk.makeRoom()]);
  expect([existsSync(reserve), disk.full]).toEqual([false, true]);
  const limits = () => Object.fromEntries(Object.entries(projects).map(([id, { limit }]) => [id, limit]));
  expect(limits()).toEqual({ 1: 30 * MIB, 2: 1, 1340001: 0, 1340002: 3000 + 4096 });
  expect(said.join()).toContain("is full");

  // What Podman needs to start and end a container is there too, also when its person has used all of it, or made as many files as they can.
  projects[1340002]!.used += 4096;
  await disk.letPodmanWork();
  expect(limits()).toEqual({ 1: 30 * MIB, 2: 1, 1340001: 0, 1340002: 3000 + 2 * 4096 });
  Object.assign(projects[1340002]!, { files: 2_000_000, maxFiles: 2_000_000 });
  await disk.letPodmanWork();
  expect(Object.values(projects).map(({ maxFiles }) => maxFiles)).toEqual([1, 1, 0, 2_000_100]);

  // A pod still starts, with what helmd needs for that, also in a new container.
  space.free = 4 * GIB;
  await start(1);
  projects[1340003] = { used: 3000, soft: 20 * MIB, limit: 20 * MIB, files: 0, maxFiles: 0 };
  await disk.makeRoom();
  expect([projects[1]!.limit, projects[1340003].limit]).toEqual([30 * MIB + 64 * 1024, 3000 + 64 * 1024]);
  await disk.keepReserve();
  expect(existsSync(reserve)).toBe(false);

  space.free = 30 * GIB;
  await disk.keepReserve();
  expect([existsSync(reserve), disk.full]).toEqual([true, false]);
  expect(limits()).toEqual({ 1: LIMIT, 2: LIMIT, 1340001: 0, 1340002: 20 * MIB, 1340003: 20 * MIB });
});

test("an agent that was stopped while it let go of the reserve gives everybody their own limit back", async () => {
  const { disk, projects, reserve } = setup();
  writeFileSync(reserve, "");
  projects[1] = { used: 1000, limit: 1000, files: 1, maxFiles: 1 };
  await disk.keepReserve();
  expect(projects[1].limit).toBe(LIMIT);
});

test("a folder that somebody put back from a backup counts for its person again, whoever owns it, and is not gone through at each start", async () => {
  const { disk, projects, folder, count, said, start } = setup();
  await disk.keepReserve();
  await start(1);
  await start(1);
  expect(count.times).toBe(1);

  // A backup keeps the owner, and not the project. This one is more than one person may have.
  Object.assign(folder, { project: 0, inherits: false, used: LIMIT });
  projects[1]!.used = 0;
  count.cutOff = true;
  await expect(start(1)).rejects.toThrow("turned off");
  count.cutOff = false;
  await start(1);
  expect(projects[1]).toMatchObject({ used: LIMIT, limit: LIMIT + 64 * 1024 });
  expect(said.join()).toContain("at their limit of 50g");
  await start(1);
  expect(count.times).toBe(3);

  // What comes into it has to count too.
  folder.inherits = false;
  await start(1);
  expect([folder.inherits, count.times]).toEqual([true, 4]);
});
