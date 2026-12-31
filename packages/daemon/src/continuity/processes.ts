import { readdirSync, readFileSync } from "node:fs";

/**
 * Hold, let go and kill a harness together with everything it started. Harnesses are spawned as leaders of their own
 * process group (`OWN_GROUP`); their shells often make groups of their own again, so the family tree counts too.
 * Does nothing on Windows, which cannot stop a process: there only `killTrees` works, for the harness itself.
 */
export const OWN_GROUP = { detached: process.platform !== "win32" } as const;

interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  /** Tells a process from a later one that got the same pid. */
  started: string;
}

function processTable(): Proc[] {
  if (process.platform === "linux") {
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
      try {
        // `pid (command) state ppid pgrp …`: the command may hold spaces and brackets.
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return [{ pid: Number(name), ppid: Number(fields[1]), pgid: Number(fields[2]), started: fields[19] ?? "" }];
      } catch {
        return []; // gone meanwhile
      }
    });
  }
  const { stdout } = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,pgid=,lstart="], { env: { LC_ALL: "C" } });
  return stdout.toString().split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: m[4]! }] : [];
  });
}

/** The roots, everything they started, and what is left in their groups. */
function family(roots: readonly number[], table = processTable()): number[] {
  const found = new Set(roots.filter((pid) => pid > 1 && pid !== process.pid));
  for (let before = -1; before !== found.size;) {
    before = found.size;
    for (const p of table) if (p.pid !== process.pid && (found.has(p.ppid) || (roots.includes(p.pgid) && p.pgid > 1))) found.add(p.pid);
  }
  return [...found];
}

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // gone
  }
}

/** Stop the trees where they are. Returns every process stopped, roots first. */
export function freezeTrees(roots: readonly number[]): number[] {
  if (process.platform === "win32" || !roots.length) return [];
  const stopped = new Set<number>();
  // Again until nothing new shows up: a process can start another one until it is stopped itself.
  for (let round = 0; round < 10; round++) {
    const fresh = (round ? family(roots) : [...roots]).filter((pid) => !stopped.has(pid));
    if (round && !fresh.length) break;
    for (const pid of fresh) {
      send(pid, "SIGSTOP");
      stopped.add(pid);
    }
  }
  return [...stopped];
}

/** Let trees stopped by `freezeTrees` go on, children before the harness that waits for them. */
export function thawTrees(roots: readonly number[]): void {
  if (process.platform === "win32" || !roots.length) return;
  for (const pid of family(roots).reverse()) send(pid, "SIGCONT");
}

/** Kill the trees at once, also when they are stopped. */
export function killTrees(roots: readonly number[]): void {
  if (!roots.length) return;
  if (process.platform === "win32") return roots.forEach((pid) => send(pid, "SIGKILL"));
  for (const pid of freezeTrees(roots)) send(pid, "SIGKILL");
}

export interface ProcessMark {
  pid: number;
  started: string;
}

/** `pids` with their start times, to find them again after helmd was killed. */
export function markProcesses(pids: readonly number[]): ProcessMark[] {
  if (process.platform === "win32" || !pids.length) return [];
  return processTable().filter((p) => pids.includes(p.pid)).map(({ pid, started }) => ({ pid, started }));
}

/** Kill what a helmd that died left running. */
export function killMarked(marks: readonly ProcessMark[]): void {
  if (process.platform === "win32" || !marks.length) return;
  const table = processTable();
  killTrees(marks.filter((mark) => table.some((p) => p.pid === mark.pid && p.started === mark.started)).map((mark) => mark.pid));
}
