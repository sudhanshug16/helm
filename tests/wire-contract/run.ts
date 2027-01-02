#!/usr/bin/env bun
/**
 * Parallel wire-contract suite runner.
 * Runs the 3 independent test groups concurrently (max 3 processes on shared host).
 *
 * Usage:
 *   bun tests/wire-contract/run.ts
 *   HELMD_CMD='["packages/helmd-blood/target/helmd-blood"]' bun tests/wire-contract/run.ts
 *   UPDATE_SNAPSHOTS=1 bun tests/wire-contract/run.ts
 */
import { join } from "node:path";

const GROUPS = [
  "g1_health_auth.test.ts",
  "g2_core_crud_ws.test.ts",
  "g3_media_updates_repl.test.ts",
];

const dir = import.meta.dir;
const t0 = performance.now();

const results = await Promise.all(
  GROUPS.map(async (file) => {
    const start = performance.now();
    const proc = Bun.spawn([process.execPath, "test", join(dir, file)], {
      env: {
        ...process.env,
        HELM_TAILSCALE: "0",
        TMPDIR: process.env.TMPDIR || "/private/tmp",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      file,
      code,
      ms: Math.round(performance.now() - start),
      stdout,
      stderr,
    };
  }),
);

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
