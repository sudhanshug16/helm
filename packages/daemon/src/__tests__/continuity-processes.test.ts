import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWN_GROUP, ProcessSignals, type ProcessMark } from "../continuity/processes";
import { until } from "./helpers";

const started: number[] = [];
const dir = mkdtempSync(join(tmpdir(), "helm-processes-"));
afterEach(() => {
  for (const pid of started.splice(0)) for (const target of [-pid, pid]) try { process.kill(target, "SIGKILL"); } catch { /* gone */ }
});
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const state = (pid: number) => Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
/** A harness that waits for a tool in a process group of its own, as Claude Code and Codex start them. Both ignore that their input ends. */
const HARNESS = (file: string) => `${process.execPath} -e '
  const tool = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  require("node:fs").writeFileSync("${file}", process.pid + " " + tool.pid);
  setInterval(() => {}, 1000);'`;
let files = 0;
const pidsIn = async (file: string): Promise<[number, number]> => {
  const text = await until(() => (existsSync(file) ? readFileSync(file, "utf8") : ""));
  const pids = String(text).split(" ").map(Number) as [number, number];
  started.push(...pids);
  return pids;
};
async function harness(): Promise<[number, number]> {
  const file = join(dir, `pids-${++files}`);
  Bun.spawn(["/bin/sh", "-c", `exec ${HARNESS(file)}`], { stdin: "pipe", stdout: "ignore", stderr: "ignore", ...OWN_GROUP });
  return pidsIn(file);
}

describe.skipIf(process.platform === "win32")("processes of a turn", () => {
  test("a harness is stopped and goes on with the tools it started", async () => {
    const signals = new ProcessSignals(() => undefined);
    const pids = await harness();
    signals.freeze([pids[0]]);
    expect(pids.map(state).every((s) => s.startsWith("T"))).toBe(true);
    signals.thaw([pids[0]]);
    expect(pids.map(state).some((s) => s.startsWith("T"))).toBe(false);
    signals.kill([pids[0]]);
    await until(() => pids.every((pid) => !state(pid) || state(pid).startsWith("Z")));
  });

  test.skipIf(process.platform === "linux")("a process stays the same one when the computer goes to another time zone", async () => {
    let marks: ProcessMark[] = [];
    const signals = new ProcessSignals((all) => { marks = all; });
    const [pid] = await harness();
    signals.freeze([pid]);
    const startedIn = (TZ: string) => Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ } }).stdout.toString().trim();
    // Wherever this test runs: what is remembered does not go by the local time.
    expect(startedIn("Asia/Kolkata")).not.toBe(startedIn("UTC"));
    expect(marks.find((mark) => mark.pid === pid)?.started).toBe(startedIn("UTC"));
    signals.kill([pid]);
    await until(() => !state(pid) || state(pid).startsWith("Z"));
  });

  test("the tool of a harness that died while both were stopped is killed, and nobody else", async () => {
    const signals = new ProcessSignals(() => undefined);
    const [pid, tool] = await harness();
    const [other] = await harness();
    signals.freeze([pid]);
    process.kill(pid, "SIGKILL");
    await until(() => !state(pid) || state(pid).startsWith("Z"));
    expect(state(tool)).toStartWith("T");
    signals.thaw([pid]);
    await until(() => !state(tool) || state(tool).startsWith("Z"));
    expect(state(other)).not.toBe("");
    // What was stopped is known by its start as well: another process with that number is not touched.
    signals.freeze([other]);
    (signals as unknown as { stopped: Map<number, ProcessMark[]> }).stopped.set(other, [{ pid: other, started: "long ago" }]);
    signals.kill([other]);
    expect(state(other)).toStartWith("T");
  });

  test("what was last seen with a harness is stopped at once, unless the number went to another process", async () => {
    const signals = new ProcessSignals(() => undefined);
    const [pid, tool] = await harness();
    const [other] = await harness();
    const inside = signals as unknown as { known: Map<number, ProcessMark[]> };
    signals.watch([pid]);
    await until(() => inside.known.get(pid)?.some((mark) => mark.pid === tool));
    inside.known.get(pid)!.push({ pid: other, started: "long ago" });
    signals.freeze([pid]);
    expect([pid, tool].map(state).every((s) => s.startsWith("T"))).toBe(true);
    expect(state(other)).not.toStartWith("T");
  });

  test("when helmd is killed, its harness and the tools of it end, also when they are stopped", async () => {
    for (const stopped of [false, true]) {
      const file = join(dir, `pids-${++files}`);
      const helmd = Bun.spawn([process.execPath, "-e", `
        const { ProcessSignals, OWN_GROUP } = await import(${JSON.stringify(join(import.meta.dir, "../continuity/processes.ts"))});
        const signals = new ProcessSignals(() => undefined);
        const child = Bun.spawn(["/bin/sh", "-c", ${JSON.stringify(`exec ${HARNESS(file)}`)}], { stdin: "pipe", stdout: "ignore", stderr: "ignore", ...OWN_GROUP });
        setInterval(() => signals.watch([child.pid]), 100);
        setTimeout(() => { ${stopped ? "signals.freeze([child.pid]);" : ""} console.log("ready"); }, 1_500);
        // Started after the one that watches: it must not hold its pipe open.
        setTimeout(() => Bun.spawn(["/bin/sleep", "20"], { stdin: "pipe", stdout: "ignore", stderr: "ignore", ...OWN_GROUP }), 1_000);
      `], { stdout: "pipe", stderr: "inherit" });
      const pids = await pidsIn(file);
      for await (const chunk of helmd.stdout) if (new TextDecoder().decode(chunk).includes("ready")) break;
      expect(pids.map(state).every((s) => s && s.startsWith("T") === stopped)).toBe(true);
      helmd.kill("SIGKILL");
      await until(() => pids.every((pid) => !state(pid) || state(pid).startsWith("Z")), 3_000);
    }
  }, 20_000);
});
