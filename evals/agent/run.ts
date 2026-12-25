#!/usr/bin/env bun
/** Helm agent evals. `bun evals/agent/run.ts --help` */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startRelay } from "./lib/relay";
import type { Check, EvalCase } from "./lib/types";

const HERE = import.meta.dir;
const { values: o } = parseArgs({
  options: {
    src: { type: "string", default: resolve(HERE, "../..") },
    case: { type: "string", multiple: true, default: [] },
    skip: { type: "string", multiple: true, default: [] },
    trials: { type: "string", default: "5" },
    concurrency: { type: "string", default: "4" },
    model: { type: "string", default: "claude-opus-5-6" },
    effort: { type: "string", default: "high" },
    out: { type: "string" },
    label: { type: "string", default: "run" },
    list: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (o.help) {
  console.log(`Runs real Helm (AgentRuntime + tools + skills) on real Claude Code, in a sandbox with a fake outside world.

  bun evals/agent/run.ts                       every case, 5 trials each, this checkout
  --case <id>       only cases whose id contains <id> (repeatable)
  --skip <id>       leave out cases whose id contains <id> (repo-* cases take minutes and run the test suite)
  --src <dir>       test another Helm checkout with the same cases (baseline comparisons)
  --trials <n>  --concurrency <n>  --model <id>  --effort <level>
  --out <dir>       where traces go (default evals/agent/results/<label>-<time>)
  --list            show cases`);
  process.exit(0);
}

const files = readdirSync(join(HERE, "cases")).filter((f) => f.endsWith(".ts")).sort();
const cases = (await Promise.all(files.map(async (f) => ({ file: f, c: (await import(join(HERE, "cases", f))).default as EvalCase }))))
  .filter(({ c }) => (!o.case!.length || o.case!.some((x) => c.id.includes(x))) && !o.skip!.some((x) => c.id.includes(x)));
if (o.list) {
  for (const { c } of cases) console.log(`${c.id.padEnd(30)} ${(c.kind ?? "core").padEnd(6)} ${c.failure}`);
  process.exit(0);
}

const src = realpathSync(o.src!);
if (!existsSync(join(src, "node_modules"))) throw new Error(`${src} has no node_modules: run bun install there`);
const out = resolve(o.out ?? join(HERE, "results", `${o.label}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`));
mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "helm-eval-"));
const socket = join(tmp, "relay.sock");
const relay = startRelay(socket);
const claude = realpathSync(Bun.which("claude")!);

export interface TrialResult { id: string; trial: number; pass: boolean; infra?: string; checks: Check[]; ms: number; cost: number; tools: number; narrated?: boolean }

/** `repo` at `commit` with the agent instructions of the tree under test, and a bare `remote.git` one commit behind it. */
function prepareRepo(home: string, commit: string) {
  const repo = join(home, "repo");
  const sh = (cwd: string, ...a: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=Owner", "-c", "user.email=owner@example.test", "-c", "commit.gpgsign=false", ...a], { cwd });
    if (p.exitCode) throw new Error(`git ${a.join(" ")}: ${p.stderr}`);
  };
  mkdirSync(repo, { recursive: true });
  sh(repo, "init", "-q", "-b", "master");
  sh(repo, "fetch", "-q", "--depth", "40", "--upload-pack", "git -c uploadpack.allowAnySHA1InWant=true upload-pack", `file://${resolve(HERE, "../..")}`, Bun.spawnSync(["git", "-C", HERE, "rev-parse", commit]).stdout.toString().trim());
  sh(repo, "reset", "-q", "--hard", "FETCH_HEAD~1");
  sh(repo, "checkout", "-q", "FETCH_HEAD~1", "--", ".");
  for (const f of ["AGENTS.md", ".agents"]) {
    rmSync(join(repo, f), { recursive: true, force: true });
    if (existsSync(join(src, f))) cpSync(join(src, f), join(repo, f), { recursive: true });
  }
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "--allow-empty", "-m", "docs: update agent rules");
  sh(home, "clone", "-q", "--bare", repo, "remote.git");
  sh(repo, "remote", "add", "origin", "/home/owner/remote.git");
  sh(repo, "cherry-pick", "--allow-empty", "FETCH_HEAD");
  sh(repo, "config", "user.name", "Owner");
  sh(repo, "config", "user.email", "owner@example.test");
}

/** The reply opens with what the agent is about to do, and only then answers. */
const narrates = (text: string) => /^(I'll|I’ll|I'm (going|checking|looking|pulling)|Let me|Checking|Looking|First,? I|Now )/.test(text.trim()) && /\n\s*\n/.test(text.trim());

/** MB of memory the kernel can hand out (page cache included). */
const available = () => Number(/MemAvailable:\s+(\d+)/.exec(existsSync("/proc/meminfo") ? readFileSync("/proc/meminfo", "utf8") : "")?.[1] ?? freemem() / 1024) / 1024;

async function trial(file: string, c: EvalCase, n: number): Promise<TrialResult> {
  const home = join(tmp, `${c.id}-${n}`);
  mkdirSync(home, { recursive: true });
  if (c.repo) prepareRepo(home, c.repo.commit);
  // Installed packages are shared read-only, so an agent can run the tests without installing anything.
  const modules = c.repo ? ["", ...["apps", "packages"].flatMap((d) => readdirSync(join(src, d)).map((n) => `${d}/${n}/`))].filter((d) => existsSync(join(src, d, "node_modules")) && existsSync(join(home, "repo", d))).flatMap((d) => ["--ro-bind", join(src, d, "node_modules"), `/home/owner/repo/${d}node_modules`]) : [];
  const args = [
    "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64", "--symlink", "usr/bin", "/bin",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", home, "/home/owner", ...modules,
    "--ro-bind", process.execPath, "/opt/bun/bun", "--ro-bind", claude, "/opt/claude/claude",
    "--ro-bind", src, "/src", "--ro-bind", HERE, "/evals", "--bind", socket, "/relay.sock",
    "--setenv", "HOME", "/home/owner", "--setenv", "USER", "owner", "--setenv", "LANG", "C.UTF-8",
    "--setenv", "PATH", "/home/owner/bin:/opt/claude:/opt/bun:/usr/bin",
    "--setenv", "DISABLE_AUTOUPDATER", "1", "--setenv", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1", "--setenv", "IS_SANDBOX", "1",
    "--chdir", "/home/owner", "/opt/bun/bun", "/evals/lib/trial.ts", `/evals/cases/${file}`, o.model!, o.effort!,
  ];
  const started = Date.now();
  // Yield to other work on this machine.
  while (available() < 1_500) await Bun.sleep(1_000);
  const p = Bun.spawn(["nice", "-n", "10", "bwrap", ...args], { stdout: "pipe", stderr: "pipe" });
  const kill = setTimeout(() => p.kill(9), (c.timeoutMs ?? 240_000) + 120_000);
  const stderr = await new Response(p.stderr).text();
  await p.exited;
  clearTimeout(kill);
  let r: any;
  try {
    r = JSON.parse(readFileSync(join(home, "result.json"), "utf8"));
  } catch {
    r = { checks: [], infra: `trial crashed: ${stderr.slice(-1500)}` };
  }
  writeFileSync(join(out, `${c.id}.${n}.json`), JSON.stringify(r, null, 2));
  rmSync(home, { recursive: true, force: true });
  const infra = r.infra ?? r.checkError;
  return { id: c.id, trial: n, pass: !infra && r.checks.every((k: Check) => k.pass), ...(infra ? { infra } : {}), checks: r.checks, ms: Date.now() - started, cost: r.trace?.run.costUsd ?? 0, tools: r.trace?.tools.length ?? 0, narrated: narrates(r.trace?.final ?? "") };
}

const queue = Array.from({ length: Number(o.trials) }, (_, n) => cases.map(({ file, c }) => ({ file, c, n }))).flat();
const results: TrialResult[] = [];
const t0 = Date.now();
await Promise.all(Array.from({ length: Math.min(Number(o.concurrency), queue.length) }, async () => {
  for (let j = queue.shift(); j; j = queue.shift()) {
    const r = await trial(j.file, j.c, j.n);
    results.push(r);
    const failed = r.checks.filter((k) => !k.pass).map((k) => k.name).join(", ");
    console.log(`${r.infra ? "INFRA" : r.pass ? "pass " : "FAIL "} ${r.id}#${r.trial} ${(r.ms / 1000).toFixed(0)}s ${r.tools} calls ${r.infra ? r.infra.slice(0, 200) : failed}`);
  }
}));
relay.stop();
rmSync(tmp, { recursive: true, force: true });

const rows = cases.map(({ c }) => {
  const rs = results.filter((r) => r.id === c.id && !r.infra);
  const misses: Record<string, number> = {};
  for (const k of rs.flatMap((r) => r.checks)) if (!k.pass) misses[k.name] = (misses[k.name] ?? 0) + 1;
  return { id: c.id, kind: c.kind ?? "core", passed: rs.filter((r) => r.pass).length, scored: rs.length, infra: results.filter((r) => r.id === c.id && r.infra).length, misses };
});
const total = (kind: string) => {
  const rs = rows.filter((r) => r.kind === kind && r.scored);
  return rs.length ? rs.reduce((n, r) => n + r.passed / r.scored, 0) / rs.length : null;
};
const rate = (n: number, of: number) => (of ? n / of : null);
const git = (...a: string[]) => Bun.spawnSync(["git", "-C", src, ...a]).stdout.toString().trim();
const summary = {
  label: o.label, model: o.model, effort: o.effort, trials: Number(o.trials), src: basename(src), commit: git("rev-parse", "--short", "HEAD"), dirty: !!git("status", "--porcelain", "--", "packages"),
  score: total("core"), guard: total("guard"), narrated: rate(results.filter((r) => !r.infra && r.narrated).length, results.filter((r) => !r.infra).length),
  toolCalls: +(results.reduce((n, r) => n + r.tools, 0) / Math.max(1, results.filter((r) => !r.infra).length)).toFixed(1), costUsd: +results.reduce((n, r) => n + r.cost, 0).toFixed(2), minutes: +((Date.now() - t0) / 60_000).toFixed(1), relay: relay.stats, rows,
};
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
const pct = (n: number | null) => (n === null ? "-" : `${Math.round(n * 100)}%`);
console.log(`\n${"case".padEnd(30)} kind   pass   misses`);
for (const r of rows) console.log(`${r.id.padEnd(30)} ${r.kind.padEnd(6)} ${`${r.passed}/${r.scored}`.padEnd(6)} ${Object.entries(r.misses).map(([k, v]) => `${k}×${v}`).join(", ")}${r.infra ? ` [${r.infra} infra]` : ""}`);
console.log(`\ncore ${pct(summary.score)}  guard ${pct(summary.guard)}  narrated openings ${pct(summary.narrated)}  ${summary.toolCalls} calls/trial  ${summary.minutes} min  ${relay.stats.requests} requests  ${out}`);
