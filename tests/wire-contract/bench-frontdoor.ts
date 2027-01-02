#!/usr/bin/env bun
/**
 * Wave 0 / Part 4 benchmark: measures startup time, memory, and request latency
 * added by the Blood front door (`packages/helmd-blood`) vs standalone TypeScript `helmd`
 * on the same throwaway database.
 *
 * Works identically on macOS (`footprint` + `ps` RSS) and Linux (`/proc/<pid>/status` RssAnon + VmRSS).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getFreePort } from "./harness";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BUN_BIN = process.env.HELM_BLOOD_BUN || process.execPath;
const BLOOD_BIN = process.env.HELMD_BLOOD_BIN || resolve(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");
const UPSTREAM_CLI = resolve(REPO_ROOT, "packages/daemon/src/cli.ts");
const IS_MAC = process.platform === "darwin";

interface ProcMem {
  pid: number;
  label: string;
  rssMiB: number;
  primaryMiB: number; // phys_footprint on macOS, RssAnon on Linux
  primaryMetric: "phys_footprint" | "RssAnon";
}

interface LatencyStats {
  p50: number;
  p95: number;
  p99: number;
  mean: number;
}

function stats(samples: number[]): LatencyStats {
  const s = [...samples].sort((a, b) => a - b);
  const pick = (p: number) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
  const mean = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
  return { p50: pick(50), p95: pick(95), p99: pick(99), mean };
}

function readChildPids(ppid: number): number[] {
  const out = Bun.spawnSync(["ps", "-eo", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" });
  const text = new TextDecoder().decode(out.stdout);
  const children: number[] = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2) {
      const pid = Number(parts[0]);
      const p = Number(parts[1]);
      if (p === ppid && pid > 0) children.push(pid);
    }
  }
  return children;
}

function readCmdline(pid: number): string {
  if (!IS_MAC && existsSync(`/proc/${pid}/cmdline`)) {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  }
  const out = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return new TextDecoder().decode(out.stdout).trim();
}

function readMacFootprintMiB(pid: number): number {
  const out = Bun.spawnSync(["footprint", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  const text = new TextDecoder().decode(out.stdout);
  const m = text.match(/phys_footprint:\s*([\d.]+)\s*(B|KB|K|MB|M|GB|G)/i);
  if (!m) return NaN;
  const val = Number(m[1]);
  const unit = m[2]!.toUpperCase();
  if (unit === "B") return val / (1024 * 1024);
  if (unit === "K" || unit === "KB") return val / 1024;
  if (unit === "M" || unit === "MB") return val;
  if (unit === "G" || unit === "GB") return val * 1024;
  return NaN;
}

function measurePid(pid: number, label: string): ProcMem {
  if (IS_MAC) {
    const rssOut = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const rssKiB = Number(new TextDecoder().decode(rssOut.stdout).trim()) || 0;
    const fpMiB = readMacFootprintMiB(pid);
    return {
      pid,
      label,
      rssMiB: rssKiB / 1024,
      primaryMiB: fpMiB,
      primaryMetric: "phys_footprint",
    };
  }
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const parseKiB = (key: string): number => {
    const m = status.match(new RegExp(`^${key}:\\s*(\\d+)\\s*kB`, "m"));
    return m ? Number(m[1]) : 0;
  };
  return {
    pid,
    label,
    rssMiB: parseKiB("VmRSS") / 1024,
    primaryMiB: parseKiB("RssAnon") / 1024,
    primaryMetric: "RssAnon",
  };
}

interface BenchServer {
  pid: number;
  port: number;
  baseUrl: string;
  wsUrl: string;
  ownerToken: string;
  startupMs: number;
  stop(): Promise<void>;
}

async function launchServer(
  mode: "ts" | "blood",
  homeDir: string,
  dataDir: string,
  dbPath: string,
  ownerToken: string,
  allowFault = false,
): Promise<BenchServer> {
  const port = await getFreePort();
  if (port === 4242) throw new Error("Refusing port 4242");
  const cmd =
    mode === "ts"
      ? [BUN_BIN, UPSTREAM_CLI, "daemon", "--port", String(port), "--host", "127.0.0.1", "--data-dir", dataDir, "--db", dbPath]
      : [
          BLOOD_BIN,
          "--bun",
          BUN_BIN,
          "--upstream-cli",
          UPSTREAM_CLI,
          "--port",
          String(port),
          "--host",
          "127.0.0.1",
          "--data-dir",
          dataDir,
          "--db",
          dbPath,
        ];

  const t0 = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: homeDir,
      HELM_DATA_DIR: dataDir,
      HELM_TAILSCALE: "0",
      HELM_TOKEN: ownerToken,
      HELM_MESH_TOKEN: `bench_mesh_${port}`,
      HELM_TELEMETRY: "0",
      HELM_UPDATE_CHECK_MS: "0",
      NODE_ENV: "test",
      TZ: "UTC",
      TMPDIR: process.env.TMPDIR || tmpdir(),
      HELM_BLOOD_BUN: BUN_BIN,
      ...(allowFault ? { HELM_BLOOD_ALLOW_FAULT_INJECT: "1" } : {}),
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;
  let startupMs = -1;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.status === 200) {
        startupMs = performance.now() - t0;
        break;
      }
    } catch {
      // retry
    }
    await Bun.sleep(10);
  }
  if (startupMs < 0) {
    const errText = await new Response(proc.stderr).text().catch(() => "");
    proc.kill("SIGKILL");
    throw new Error(`${mode} failed to start on ${port}: ${errText}`);
  }

  return {
    pid: proc.pid,
    port,
    baseUrl,
    wsUrl,
    ownerToken,
    startupMs,
    async stop() {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([proc.exited, Bun.sleep(2500)]);
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    },
  };
}

async function seedDataset(srv: BenchServer): Promise<{ clipVideoPath: string }> {
  const hdrs = { authorization: `Bearer ${srv.ownerToken}`, "content-type": "application/json" };
  for (let i = 0; i < 8; i++) {
    await fetch(`${srv.baseUrl}/api/rpc`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: `sp${i}`, method: "projects.create", params: { name: `Bench Project ${i}`, description: "seed" } }),
    });
  }
  const clipBytes = new Uint8Array(128 * 1024);
  for (let i = 0; i < clipBytes.length; i++) clipBytes[i] = i & 0xff;
  const form = new FormData();
  form.set(
    "meta",
    JSON.stringify({
      title: "Bench Clip",
      durationMs: 4000,
      width: 640,
      height: 360,
      mimeType: "video/webm",
      hasCamera: false,
      sourceName: "Bench",
    }),
  );
  form.set("video", new Blob([clipBytes], { type: "video/webm" }), "bench.webm");
  form.set("thumb", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: "image/png" }), "t.png");
  const up = await fetch(`${srv.baseUrl}/api/clips/upload`, {
    method: "POST",
    headers: { authorization: `Bearer ${srv.ownerToken}` },
    body: form,
  });
  const body = (await up.json()) as { clip: { videoPath: string } };
  return { clipVideoPath: body.clip.videoPath };
}

async function measureWorkload(srv: BenchServer, clipVideoPath: string, warmups = 30, iters = 200) {
  const hdrs = { authorization: `Bearer ${srv.ownerToken}`, "content-type": "application/json" };

  async function bench(fn: () => Promise<void>): Promise<LatencyStats> {
    for (let i = 0; i < warmups; i++) await fn();
    const samples: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      await fn();
      samples.push(performance.now() - t0);
    }
    return stats(samples);
  }

  const health = await bench(async () => {
    const r = await fetch(`${srv.baseUrl}/health`);
    if (r.status !== 200) throw new Error(`/health ${r.status}`);
    await r.text();
  });

  const quietGet = await bench(async () => {
    const r = await fetch(`${srv.baseUrl}/api/rpc`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: "qg", method: "quietTime.get", params: {} }),
    });
    if (r.status !== 200) throw new Error(`quietTime.get ${r.status}`);
    await r.text();
  });

  let toggle = false;
  const quietSet = await bench(async () => {
    toggle = !toggle;
    const r = await fetch(`${srv.baseUrl}/api/rpc`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        id: "qs",
        method: "quietTime.set",
        params: {
          config: { enabled: toggle, startHour: 22, endHour: 8, timezone: "UTC", mutedEventKinds: [], allowUrgentBypass: true },
        },
      }),
    });
    if (r.status !== 200) throw new Error(`quietTime.set ${r.status}`);
    await r.text();
  });

  const projectsList = await bench(async () => {
    const r = await fetch(`${srv.baseUrl}/api/rpc`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: "pl", method: "projects.list", params: {} }),
    });
    if (r.status !== 200) throw new Error(`projects.list ${r.status}`);
    await r.text();
  });

  const rangeRead = await bench(async () => {
    const r = await fetch(`${srv.baseUrl}${clipVideoPath}`, {
      headers: { authorization: `Bearer ${srv.ownerToken}`, range: "bytes=0-65535" },
    });
    if (r.status !== 206) throw new Error(`range ${r.status}`);
    await r.arrayBuffer();
  });

  // WebSocket RPC round-trip over an already-open /ws connection
  const ws = new WebSocket(`${srv.wsUrl}/ws?token=${encodeURIComponent(srv.ownerToken)}`);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", (e) => rej(e), { once: true });
  });
  let seqId = 0;
  const pending = new Map<string, () => void>();
  ws.addEventListener("message", (ev) => {
    try {
      const f = JSON.parse(String(ev.data)) as { kind?: string; response?: { id?: string } };
      const rid = f.response?.id;
      if (f.kind === "rpc_result" && rid && pending.has(rid)) {
        const fn = pending.get(rid)!;
        pending.delete(rid);
        fn();
      }
    } catch {
      // ignore
    }
  });
  const wsRpc = await bench(async () => {
    const id = `ws_${++seqId}`;
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`WS RPC timeout for ${id}`));
      }, 5000);
      pending.set(id, () => {
        clearTimeout(timer);
        res();
      });
      ws.send(JSON.stringify({ kind: "rpc", request: { id, method: "projects.list", params: {} } }));
    });
  });
  ws.close();

  return { health, quietGet, quietSet, projectsList, rangeRead, wsRpc };
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-bench-"));
  const homeDir = join(root, "home");
  const dataDir = join(root, "data");
  const dbPath = join(dataDir, "helm.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const ownerToken = `bench_owner_${Date.now()}`;

  try {
    // 1. Seed DB once with TS helmd, and also collect 3 startup samples each
    const tsStartups: number[] = [];
    let clipVideoPath = "";
    for (let i = 0; i < 3; i++) {
      const s = await launchServer("ts", homeDir, dataDir, dbPath, ownerToken);
      tsStartups.push(s.startupMs);
      if (i === 0) {
        clipVideoPath = (await seedDataset(s)).clipVideoPath;
      }
      await s.stop();
    }

    const bloodStartups: number[] = [];
    for (let i = 0; i < 3; i++) {
      const s = await launchServer("blood", homeDir, dataDir, dbPath, ownerToken);
      bloodStartups.push(s.startupMs);
      await s.stop();
    }

    // 2. Measure standalone TS helmd (workload + memory after warm-up)
    const tsSrv = await launchServer("ts", homeDir, dataDir, dbPath, ownerToken);
    const tsLat = await measureWorkload(tsSrv, clipVideoPath);
    await Bun.sleep(250);
    const tsMem = measurePid(tsSrv.pid, "ts-helmd");
    await tsSrv.stop();

    // 3. Measure helmd-blood (workload + per-process memory + trap recovery)
    const bloodSrv = await launchServer("blood", homeDir, dataDir, dbPath, ownerToken, true);
    const bloodLat = await measureWorkload(bloodSrv, clipVideoPath);
    await Bun.sleep(250);

    const supMem = measurePid(bloodSrv.pid, "blood-supervisor");
    const childPids = readChildPids(bloodSrv.pid);
    const childMems: ProcMem[] = [];
    for (const cpid of childPids) {
      const cmd = readCmdline(cpid);
      const label = cmd.includes("--worker") ? "blood-worker" : cmd.includes("cli.ts") ? "ts-upstream" : `child-${cpid}`;
      childMems.push(measurePid(cpid, label));
    }

    // Trap recovery benchmark (10 real bounds_check exit-101 traps)
    const trapE2E: number[] = [];
    const trapRestartMs: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const r = await fetch(`${bloodSrv.baseUrl}/api/rpc`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ id: `tr${i}`, method: "_test.trap", params: {} }),
      });
      const dt = performance.now() - t0;
      trapE2E.push(dt);
      const hdrUs = Number(r.headers.get("x-helm-worker-restart-us") ?? "0");
      if (hdrUs > 0) {
        trapRestartMs.push(hdrUs / 1000);
      } else {
        const body = (await r.json().catch(() => ({}))) as { error?: { restartUs?: number } };
        if (typeof body.error?.restartUs === "number") {
          trapRestartMs.push(body.error.restartUs / 1000);
        }
      }
      // ensure healthy before next
      const h = await fetch(`${bloodSrv.baseUrl}/health`);
      if (h.status !== 200) throw new Error(`post-trap health failed: ${h.status}`);
    }

    await bloodSrv.stop();

    const workerMem = childMems.find((m) => m.label === "blood-worker");
    const upMem = childMems.find((m) => m.label === "ts-upstream");
    const bloodOnlyPrimary = supMem.primaryMiB + (workerMem?.primaryMiB ?? 0);
    const bloodOnlyRss = supMem.rssMiB + (workerMem?.rssMiB ?? 0);
    const bloodTotalPrimary = bloodOnlyPrimary + (upMem?.primaryMiB ?? 0);
    const bloodTotalRss = bloodOnlyRss + (upMem?.rssMiB ?? 0);

    const result = {
      platform: `${process.platform}/${process.arch}`,
      primaryMemoryMetric: supMem.primaryMetric,
      startupMs: {
        ts: stats(tsStartups),
        blood: stats(bloodStartups),
        addedMedianMs: stats(bloodStartups).p50 - stats(tsStartups).p50,
      },
      memoryMiB: {
        tsStandalone: tsMem,
        bloodSupervisor: supMem,
        bloodWorker: workerMem ?? null,
        tsUpstream: upMem ?? null,
        bloodFrontDoorOnly: { primaryMiB: bloodOnlyPrimary, rssMiB: bloodOnlyRss },
        bloodTotalTree: { primaryMiB: bloodTotalPrimary, rssMiB: bloodTotalRss },
        deltaTotalVsTsStandalone: {
          primaryMiB: bloodTotalPrimary - tsMem.primaryMiB,
          rssMiB: bloodTotalRss - tsMem.rssMiB,
        },
      },
      latencyMs: {
        ts: tsLat,
        blood: bloodLat,
        deltaP50Ms: {
          health: bloodLat.health.p50 - tsLat.health.p50,
          quietGet: bloodLat.quietGet.p50 - tsLat.quietGet.p50,
          quietSet: bloodLat.quietSet.p50 - tsLat.quietSet.p50,
          projectsList: bloodLat.projectsList.p50 - tsLat.projectsList.p50,
          rangeRead: bloodLat.rangeRead.p50 - tsLat.rangeRead.p50,
          wsRpc: bloodLat.wsRpc.p50 - tsLat.wsRpc.p50,
        },
      },
      trapRecoveryMs: {
        workerRespawnToReady: stats(trapRestartMs),
        clientTrapTo500E2E: stats(trapE2E),
      },
    };

    console.log(JSON.stringify(result, null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
