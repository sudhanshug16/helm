#!/usr/bin/env bun
/**
 * Round 4 Gate D: Measurements (`helmd-blood --alone` vs standalone TypeScript `helmd` on macOS).
 *
 * Measures:
 * 1. Startup time to `GET /health` 200 (5 runs, median & min).
 * 2. Memory (`footprint` phys_footprint + `ps` RSS) idle AND after workload.
 * 3. Single write latency (p50 / p95 over 50 iterations each):
 *    `projects.create`, `tasks.create`, `threads.send`, `quietTime.set`.
 * 4. Streamed-answer workload: 200 rapid sequential `threads.editMessage` updates on one message
 *    (simulating streaming token chunks persisted to SQLite + op_log + FTS5 + `/ws`), measuring
 *    per-edit p50 / p95 and total wall time.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { percentile, spawnOnDir, type EngineKind } from "./alone-gate-helpers";

function measureMemoryMac(pid: number): { rssKb: number; physFootprintMb: number | null } {
  const ps = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  const rssKb = Number(new TextDecoder().decode(ps.stdout).trim()) || 0;

  let physFootprintMb: number | null = null;
  const fp = Bun.spawnSync(["footprint", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  if (fp.exitCode === 0) {
    const txt = new TextDecoder().decode(fp.stdout);
    const m = /phys_footprint:\s*([\d.]+)\s*(KB|MB|GB|B)/i.exec(txt);
    if (m) {
      const val = Number(m[1]);
      const unit = m[2]!.toUpperCase();
      if (unit === "MB") physFootprintMb = Number(val.toFixed(2));
      else if (unit === "KB") physFootprintMb = Number((val / 1024).toFixed(2));
      else if (unit === "GB") physFootprintMb = Number((val * 1024).toFixed(2));
      else physFootprintMb = Number((val / (1024 * 1024)).toFixed(2));
    }
  }
  return { rssKb, physFootprintMb };
}

async function benchEngine(engine: EngineKind) {
  const root = mkdtempSync(join(tmpdir(), `helm-r4-bench-${engine}-`));
  try {
    // 1. Startup time (5 runs on fresh dirs)
    const startups: number[] = [];
    for (let i = 0; i < 5; i++) {
      const d = await spawnOnDir(engine, join(root, `s_data_${i}`), join(root, `s_home_${i}`));
      startups.push(Number(d.startupMs.toFixed(1)));
      await d.stopGraceful();
    }
    startups.sort((a, b) => a - b);

    // 2. Main benchmark instance
    const d = await spawnOnDir(engine, join(root, "bench_data"), join(root, "bench_home"));
    try {
      await Bun.sleep(250);
      const memIdle = measureMemoryMac(d.pid);

      const { thread } = await d.rpc<{ thread: { id: string } }>("threads.create", {
        title: "Bench Thread",
        kind: "side_chat",
      });

      const timeBatch = async (n: number, fn: (i: number) => Promise<unknown>) => {
        // Warmup 3
        for (let w = 0; w < 3; w++) await fn(-1 - w);
        const times: number[] = [];
        for (let i = 0; i < n; i++) {
          const t0 = performance.now();
          await fn(i);
          times.push(performance.now() - t0);
        }
        times.sort((a, b) => a - b);
        return {
          p50Ms: Number(percentile(times, 50).toFixed(3)),
          p95Ms: Number(percentile(times, 95).toFixed(3)),
        };
      };

      const projectsCreate = await timeBatch(50, (i) =>
        d.rpc("projects.create", { name: `Bench Proj ${i}` }),
      );
      const tasksCreate = await timeBatch(50, (i) =>
        d.rpc("tasks.create", { title: `Bench Task ${i}` }),
      );
      const threadsSend = await timeBatch(50, (i) =>
        d.rpc("threads.send", { threadId: thread.id, content: `Bench message ${i}`, wake: false }),
      );
      const quietTimeSet = await timeBatch(50, (i) => {
        const sh = Math.abs(i) % 24;
        return d.rpc("quietTime.set", { config: { enabled: true, startHour: sh, endHour: (sh + 8) % 24, timezone: "UTC" } });
      });

      // 4. Streamed-answer workload: 200 rapid sequential `threads.editMessage` updates growing a 200-chunk reply!
      const seedMsg = await d.rpc<{ message: { id: string } }>("threads.send", {
        threadId: thread.id,
        content: "Stream start...",
        wake: false,
      });
      let acc = "Streamed answer: ";
      const streamTimes: number[] = [];
      const streamWall0 = performance.now();
      for (let i = 0; i < 200; i++) {
        acc += `chunk_${i} `;
        const t0 = performance.now();
        await d.rpc("threads.editMessage", {
          threadId: thread.id,
          messageId: seedMsg.message.id,
          content: acc,
        });
        streamTimes.push(performance.now() - t0);
      }
      const streamWallMs = Number((performance.now() - streamWall0).toFixed(1));
      streamTimes.sort((a, b) => a - b);

      await Bun.sleep(200);
      const memAfter = measureMemoryMac(d.pid);

      return {
        engine,
        startupMs: { median: percentile(startups, 50), min: startups[0], all: startups },
        memoryIdle: { rssMb: Number((memIdle.rssKb / 1024).toFixed(2)), physFootprintMb: memIdle.physFootprintMb },
        memoryAfterWorkload: { rssMb: Number((memAfter.rssKb / 1024).toFixed(2)), physFootprintMb: memAfter.physFootprintMb },
        writes: { projectsCreate, tasksCreate, threadsSend, quietTimeSet },
        streamedAnswer200Edits: {
          totalMs: streamWallMs,
          p50Ms: Number(percentile(streamTimes, 50).toFixed(3)),
          p95Ms: Number(percentile(streamTimes, 95).toFixed(3)),
          editsPerSec: Number((200 / (streamWallMs / 1000)).toFixed(1)),
        },
      };
    } finally {
      await d.stopGraceful();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const blood = await benchEngine("blood");
const ts = await benchEngine("ts");
console.log(JSON.stringify({ gate: "D_benchmarks_macos", blood, ts }, null, 2));
