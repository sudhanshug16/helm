/**
 * Typecheck, then tests, for the edit → check loop.
 *
 *   bun run check              every workspace and every test file (run this before you push)
 *   bun run check:changed      every workspace, but only test files that import something you changed
 *   bun run check --since=REF  like check:changed, but compared to a commit or branch
 *
 * Tests run even when the typecheck fails, so one run reports every problem. They run one after the
 * other, and tests run serially: overlapping the two, or `bun test --parallel`, makes some timing
 * sensitive tests fail. The terminal gets a short summary; the complete output stays in node_modules/.cache/check/*.log, so
 * read those instead of running the checks again to see more.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const MAX_LINES = 40;

export function testArgs(args: string[]): string[] {
  // Every file on its own: what one of them mocks (`mock.module`) would otherwise stay for the next.
  const out = ["test", "--isolate", "--timeout", "20000"]; // many tests run real git and real processes: 5 s is too near on a busy computer
  for (const arg of args) {
    if (arg === "--changed") out.push("--changed");
    else if (arg.startsWith("--since=") && arg.length > "--since=".length) out.push(`--changed=${arg.slice("--since=".length)}`);
    else throw new Error(`Unknown option '${arg}'. Use --changed or --since=<commit or branch>.`);
  }
  return out;
}

/** The lines worth reading: type errors, failed tests, failed workspaces and the totals. */
export function summarize(log: string): string[] {
  const lines = log
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => /error TS\d+|^\(fail\)|^error:|Exited with code [1-9]|^ *\d+ (pass|fail|errors?)$|^Ran \d+/.test(line));
  if (lines.length <= MAX_LINES) return lines;
  return [...lines.slice(0, MAX_LINES), `… ${lines.length - MAX_LINES} more in the log`];
}

async function main(): Promise<number> {
  const root = join(import.meta.dir, "..");
  const logs = join(root, "node_modules", ".cache", "check");
  mkdirSync(logs, { recursive: true });

  const checks = [
    { name: "typecheck", args: ["run", "typecheck"] },
    { name: "test", args: testArgs(process.argv.slice(2)) },
  ];

  let failed = false;
  for (const { name, args } of checks) {
    const started = performance.now();
    const path = join(logs, `${name}.log`);
    const file = Bun.file(path);
    await Bun.write(file, "");
    const child = Bun.spawn([process.execPath, ...args], { cwd: root, stdin: "ignore", stdout: file, stderr: file });
    const code = await child.exited;
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(`${code === 0 ? "ok  " : "FAIL"} ${name} (${seconds}s) → ${path}`);
    for (const line of summarize(await Bun.file(path).text())) console.log(`     ${line}`);
    if (code !== 0) failed = true;
  }
  return failed ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
