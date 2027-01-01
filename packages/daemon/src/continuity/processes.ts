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

/** Without those that ended and only wait for whoever started them. */
const PS = ["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart="];
/** In UTC, for it prints local time: a process must stay the same one when the computer goes to another time zone. */
const PS_ENV = { env: { LC_ALL: "C", TZ: "UTC" } };

const parsePs = (text: string): Proc[] => text.split("\n").flatMap((line) => {
  const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+[^Z\s]\S*\s+(.*\S)\s*$/.exec(line);
  return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: m[4]! }] : [];
});

const fromProc = (): Proc[] => readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
  try {
    // `pid (command) state ppid pgrp …`: the command may hold spaces and brackets.
    const stat = readFileSync(`/proc/${name}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? [] : [{ pid: Number(name), ppid: Number(fields[1]), pgid: Number(fields[2]), started: fields[19] ?? "" }];
  } catch {
    return []; // gone meanwhile
  }
});

const processTable = (): Proc[] => (process.platform === "linux" ? fromProc() : parsePs(Bun.spawnSync(PS, PS_ENV).stdout.toString()));

/** The same, without holding helmd up. */
const processTableSoon = async (): Promise<Proc[]> =>
  process.platform === "linux" ? fromProc() : parsePs(await new Response(Bun.spawn(PS, { ...PS_ENV, stdin: "ignore", stderr: "ignore" }).stdout).text());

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

/** Stop `known` and the trees of `roots` where they are. Returns every process stopped, as it is in the process table. */
function freezeTrees(roots: readonly number[], known: readonly ProcessMark[] = []): ProcessMark[] {
  const stopped = new Set<number>();
  const stop = (pids: readonly number[]) => {
    const fresh = pids.filter((pid) => !stopped.has(pid));
    for (const pid of fresh) {
      send(pid, "SIGSTOP");
      stopped.add(pid);
    }
    return fresh.length;
  };
  stop([...roots, ...known.map((mark) => mark.pid)]);
  let table: Proc[] = [];
  // Again until nothing new shows up: a process can start another one until it is stopped itself.
  for (let round = 0; round < 10; round++) {
    table = processTable();
    if (!stop(family(roots, table))) break;
  }
  const marks = new Map(table.map(({ pid, started }) => [pid, started]));
  // Another program may have got the pid of one that ended since it was last seen.
  for (const { pid, started } of known) {
    if (marks.get(pid) === started || roots.includes(pid)) continue;
    send(pid, "SIGCONT");
    stopped.delete(pid);
  }
  return [...stopped].flatMap((pid) => (marks.has(pid) ? [{ pid, started: marks.get(pid)! }] : []));
}

/** Kill the trees at once, also when they are stopped. */
export function killTrees(roots: readonly number[]): void {
  if (!roots.length) return;
  if (process.platform === "win32") return roots.forEach((pid) => send(pid, "SIGKILL"));
  for (const { pid } of freezeTrees(roots)) send(pid, "SIGKILL");
}

export interface ProcessMark {
  pid: number;
  started: string;
}

/** Of `marks`, the processes that are still the same ones. */
const still = (marks: readonly ProcessMark[], table: readonly Proc[]): number[] =>
  marks.filter((mark) => table.some((p) => p.pid === mark.pid && p.started === mark.started)).map((mark) => mark.pid);

/** How processes are stopped, continued and killed. Another one for tests. */
export interface Signals {
  /** These work now: remember them with what they started, and have them killed should helmd die. */
  watch(roots: readonly number[]): void;
  freeze(roots: readonly number[]): void;
  /** Let trees that were stopped go on. What is left of one whose root is gone is killed: nobody waits for it. */
  thaw(roots: readonly number[]): void;
  kill(roots: readonly number[]): void;
  /** Those of a helmd that died. */
  killMarked(marks: readonly ProcessMark[]): void;
  /** helmd stops in good order: nothing is left to be killed after it. */
  end(): void;
}

/**
 * Reads the processes that helmd works with, one list a line: `pid|started;pid|started;`. When helmd is gone, however
 * that came, its end of the pipe closes, and this kills what is left of the last list, with everything it started. A
 * harness does not end by itself then: Claude Code, for one, finishes its turn when nobody writes to it any more.
 */
const WATCH_OVER = `
started() {
  if [ -d /proc/self ]; then set -- $(sed 's/^.*) //' "/proc/$1/stat" 2>/dev/null); echo "\${20}"
  else LC_ALL=C TZ=UTC /bin/ps -o lstart= -p "$1" | sed 's/^ *//;s/ *$//'; fi
}
last=
while IFS= read -r line; do last=$line; done
pids=
while [ -n "$last" ]; do
  mark=\${last%%;*}; last=\${last#*;}
  [ "$(started "\${mark%%|*}")" = "\${mark#*|}" ] && pids="$pids \${mark%%|*}"
done
[ -n "$pids" ] || exit 0
kill -STOP $pids 2>/dev/null
kill -9 $pids $(ps -axo pid=,ppid= 2>/dev/null | awk -v roots="$pids" '
  BEGIN { n = split(roots, r, " "); for (i = 1; i <= n; i++) found[r[i]] = 1 }
  { parent[$1] = $2 }
  END { for (more = 1; more;) { more = 0; for (p in parent) if (!(p in found) && (parent[p] in found)) { found[p] = 1; more = 1 } }; for (p in found) print p }') 2>/dev/null
`;

/** The real processes. */
export class ProcessSignals implements Signals {
  /** Each root with everything it started, as last seen. */
  private known = new Map<number, ProcessMark[]>();
  private readonly stopped = new Map<number, ProcessMark[]>();
  private looking = false;
  /** Asked for while it was looking. */
  private next?: readonly number[];
  private said = "";
  private watcher?: ReturnType<typeof this.startWatcher>;

  /** `save`: whoever starts after a helmd that died kills what it finds there. */
  constructor(private readonly save: (marks: ProcessMark[]) => void) {}

  watch(roots: readonly number[]): void {
    if (process.platform === "win32") return;
    if (this.looking) return void (this.next = roots);
    if (!roots.length) return this.remember(new Map());
    this.looking = true;
    void processTableSoon().then((table) => this.remember(new Map(roots.map((root) => {
      const pids = new Set(family([root], table));
      return [root, table.filter((p) => pids.has(p.pid)).map(({ pid, started }) => ({ pid, started }))];
    }))), () => undefined).finally(() => {
      const { next } = this;
      this.looking = false;
      this.next = undefined;
      if (next) this.watch(next);
    });
  }

  private remember(known: Map<number, ProcessMark[]>): void {
    this.known = known;
    const marks = [...new Map([...known, ...this.stopped].flatMap(([, list]) => list).map((mark) => [mark.pid, mark])).values()];
    const line = marks.map(({ pid, started }) => `${pid}|${started};`).join("");
    if (line === this.said) return;
    this.said = line;
    this.save(marks);
    if (!line && !this.watcher) return;
    this.watcher ??= this.startWatcher();
    this.watcher.stdin.write(`${line}\n`);
    this.watcher.stdin.flush();
  }

  private startWatcher() {
    const watcher = Bun.spawn(["/bin/sh", "-c", WATCH_OVER], { stdin: "pipe", stdout: "ignore", stderr: "ignore", env: { PATH: "/usr/bin:/bin" }, ...OWN_GROUP });
    watcher.unref();
    return watcher;
  }

  end(): void {
    this.next = undefined;
    this.remember(new Map());
    this.watcher?.stdin.end();
    this.watcher = undefined;
  }

  freeze(roots: readonly number[]): void {
    if (process.platform === "win32") return;
    // All of them at once, before the slow look at the process table: after a sleep everything wakes together.
    for (const root of roots) for (const pid of [root, ...(this.known.get(root) ?? []).map((mark) => mark.pid)]) send(pid, "SIGSTOP");
    for (const root of roots) this.stopped.set(root, freezeTrees([root], this.known.get(root)));
    this.remember(this.known);
  }

  thaw(roots: readonly number[]): void {
    const table = this.stopped.size ? processTable() : [];
    for (const root of roots) {
      const marks = this.stopped.get(root) ?? [];
      const pids = still(marks, table);
      // Children before the harness that waits for them.
      if (pids.includes(root)) for (const pid of [...new Set([...pids, ...family([root], table)])].reverse()) send(pid, "SIGCONT");
      else killTrees(pids);
      this.stopped.delete(root);
    }
  }

  kill(roots: readonly number[]): void {
    const table = this.stopped.size ? processTable() : [];
    killTrees(roots.flatMap((root) => (this.stopped.has(root) ? still(this.stopped.get(root)!, table) : [root])));
    for (const root of roots) this.stopped.delete(root);
  }

  killMarked(marks: readonly ProcessMark[]): void {
    if (process.platform !== "win32" && marks.length) killTrees(still(marks, processTable()));
  }
}
