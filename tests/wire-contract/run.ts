#!/usr/bin/env bun
/**
 * Wire-contract suite runner supporting 3 targets:
 *   - default (TS helmd):         bun tests/wire-contract/run.ts
 *   - front-door (Blood + TS):    HELMD_CMD="packages/helmd-blood/target/helmd-blood --bun $(which bun)" bun tests/wire-contract/run.ts
 *   - alone (Blood standalone):   bun tests/wire-contract/run.ts alone
 *
 *   UPDATE_SNAPSHOTS=1 bun tests/wire-contract/run.ts
 */
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runAloneScorecard } from "./alone-scorecard";

const target = process.argv[2] ?? "default";
const REPO_ROOT = resolve(import.meta.dir, "../..");
const envExtra: Record<string, string> = {};
if (target === "alone") {
  const binName = process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood";
  envExtra.HELMD_CMD = JSON.stringify([join(REPO_ROOT, "packages/helmd-blood/target", binName), "--alone"]);
  await runAloneScorecard(true);
}

const GROUPS = [
  "g1_health_auth.test.ts",
  "g2_core_crud_ws.test.ts",
  "g3_media_updates_repl.test.ts",
];

const dir = import.meta.dir;
const t0 = performance.now();

const results = [];
for (const file of GROUPS) {
  const start = performance.now();
  const proc = Bun.spawn([process.execPath, "test", join(dir, file)], {
    env: {
      ...process.env,
      ...envExtra,
      HELM_TAILSCALE: "0",
      TMPDIR: process.env.TMPDIR || tmpdir(),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  results.push({
    file,
    code,
    ms: Math.round(performance.now() - start),
    stdout,
    stderr,
  });
}

let failed = 0;
for (const r of results) {
  const status = r.code === 0 ? "PASS" : "FAIL";
  console.log(`\n=== [${status}] ${r.file} (${r.ms} ms) ===`);
  if (r.stdout.trim()) console.log(r.stdout.trim());
  if (r.stderr.trim()) console.error(r.stderr.trim());
  if (r.code !== 0) failed++;
}

const totalMs = Math.round(performance.now() - t0);
console.log(`\nWire contract summary: ${GROUPS.length - failed}/${GROUPS.length} groups passed in ${totalMs} ms`);
process.exit(failed === 0 ? 0 : 1);
