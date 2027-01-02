#!/usr/bin/env bun
/**
 * Step 6 Benchmark: TypeScript `helmd` vs Blood `helmd-blood --alone`
 * 1. Daemon memory (RSS + macOS phys_footprint when available) at 0 (idle), 1, 10, and 50 concurrent running agents.
 * 2. End-to-end word-arrival-to-`/ws`-event-leaving latency (p50, p95, p99) at 0 ms (raw pipeline) and 50 ms (default batching).
 *
 * Uses a tiny POSIX `/bin/sh` ACP responder (~1.5 MB RSS per child) so 50 concurrent agents stay
 * very light on this shared machine while exercising 50 real simultaneous agent runs, pipes,
 * threads/tasks, and op-log/WS pipelines inside each daemon.
 */
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { startHelmd, type SpawnedHelmd, type WireWsClient } from "./harness";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

function readProcessMemMb(pid: number): { rssMb: number; footprintMb: number | null } {
  const ps = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  const rssKb = Number(ps.stdout.trim()) || 0;
  let footprintMb: number | null = null;
  if (process.platform === "darwin") {
    const fp = spawnSync("footprint", ["-p", String(pid)], { encoding: "utf8", timeout: 4000 });
    const m = fp.stdout.match(/phys_footprint:\s+([0-9.]+)\s*(KB|MB|GB|B)/i);
    if (m) {
      const val = Number(m[1]);
      const unit = m[2]!.toUpperCase();
      footprintMb = unit === "GB" ? val * 1024 : unit === "MB" ? val : unit === "KB" ? val / 1024 : val / (1024 * 1024);
    }
  }
  return { rssMb: Math.round((rssKb / 1024) * 10) / 10, footprintMb: footprintMb !== null ? Math.round(footprintMb * 10) / 10 : null };
}

function makeTinyAcpAgentScript(dir: string): string {
  const p = join(dir, "tiny-acp-bench.sh");
  // Pure POSIX sh ACP v1 agent: zero Bun/Node overhead per child!
  // Handles initialize, session/new, session/prompt (HOLD:<flagfile> waits until flagfile exists; LATENCY emits 60 timestamped words), session/cancel.
  writeFileSync(
    p,
    `#!/bin/sh
n=0
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*|*'"method": "initialize"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":[[:space:]]*\\([0-9]*\\).*/\\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false,"mcpCapabilities":{"http":false,"sse":false},"promptCapabilities":{}},"authMethods":[],"agentInfo":{"name":"tiny-bench","version":"1.0"}}}\\n' "$id"
      ;;
    *'"method":"session/new"'*|*'"method": "session/new"'*)
      n=$((n + 1))
      id=$(printf '%s' "$line" | sed -n 's/.*"id":[[:space:]]*\\([0-9]*\\).*/\\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"bench-sess-%s-%s"}}\\n' "$id" "$$" "$n"
      ;;
    *'"method":"session/prompt"'*|*'"method": "session/prompt"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":[[:space:]]*\\([0-9]*\\).*/\\1/p')
      psid=$(printf '%s' "$line" | sed -n 's/.*"sessionId":[[:space:]]*"\\([^"]*\\)".*/\\1/p')
      case "$line" in
        *HOLD:*)
          flag=$(printf '%s' "$line" | sed -n 's/.*HOLD:\\([^"\\\\ ]*\\).*/\\1/p')
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"holding"}}}}\\n' "$psid"
          ( while [ ! -f "$flag" ]; do sleep 0.05; done; printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":1,"outputTokens":1}}}\\n' "$id" ) &
          ;;
        *)
          printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}}}\\n' "$psid"
          printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":1,"outputTokens":1}}}\\n' "$id"
          ;;
      esac
      ;;
  esac
done
wait
`,
  );
  chmodSync(p, 0o755);
  return p;
}

function makeLatencyAcpAgentScript(dir: string): string {
  const p = join(dir, "latency-acp-bench.ts");
  writeFileSync(
    p,
    `#!/usr/bin/env bun
const dec = new TextDecoder();
let buf = "";
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
for await (const ch of Bun.stdin.stream()) {
  buf += dec.decode(ch, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, mcpCapabilities: { http: false, sse: false }, promptCapabilities: {} }, authMethods: [], agentInfo: { name: "lat-bench", version: "1.0" } } });
    } else if (m.method === "session/new") {
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "lat-1" } });
    } else if (m.method === "session/prompt") {
      const count = 40;
      const gapMs = Number(process.env.BENCH_WORD_GAP_MS ?? "65");
      for (let i = 0; i < count; i++) {
        const tsUs = Math.round((performance.timeOrigin + performance.now()) * 1000);
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "lat-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: \`W:\${i}:\${tsUs};\` } } } });
        await Bun.sleep(gapMs);
      }
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: count } } });
    }
  }
}
`,
  );
  chmodSync(p, 0o755);
  return p;
}

async function openWs(d: SpawnedHelmd): Promise<WireWsClient> {
  const ws = await d.connectWs("/ws", { caller: "owner" });
  await ws.nextFrame((f) => f.kind === "hello", 5000);
  ws.send({ kind: "subscribe", topics: [] });
  await ws.nextFrame((f) => f.kind === "event" && (f.event as Record<string, unknown>)?.type === "message.live", 5000);
  return ws;
}

async function setBenchRole(d: SpawnedHelmd, cmd: string, args: string[]): Promise<void> {
  const listed = await d.rpc<{ roles: { id: string }[]; defaultRoleId?: string }>("agents.list");
  const id = listed.defaultRoleId ?? listed.roles[0]?.id;
  await d.rpc("agents.upsert", {
    id,
    role: {
      slug: "helm",
      name: "Helm",
      description: "Benchmark role",
      kind: "permanent",
      defaultDomain: "engineering",
      systemInstructions: "Benchmark agent.",
      modelConfig: { provider: "acp", model: "bench", acpCommand: cmd, acpArgs: args, acpCwd: REPO_ROOT },
      allowedTools: ["*"],
      allowedMcpServers: ["*"],
      policyProfile: { allowHighImpactAutonomy: false, askBeforeExternalSend: false },
    },
  });
}

async function measureConcurrencyMem(
  label: string,
  cmdOverride: string[] | undefined,
  scriptPath: string,
  tmpDir: string,
): Promise<Record<string, { rssMb: number; footprintMb: number | null }>> {
  const d = await startHelmd({ cmdOverride, extraEnv: { HELM_TAILSCALE: "0" } });
  const ws = await openWs(d);
  const res: Record<string, { rssMb: number; footprintMb: number | null }> = {};
  try {
    await setBenchRole(d, scriptPath, []);
    await Bun.sleep(250);
    res["0 (idle)"] = readProcessMemMb(d.pid);

    for (const n of [1, 10, 50]) {
      const flagFile = join(tmpDir, `release-${label.replace(/\s+/g, "")}-${n}.flag`);
      const runIds: string[] = [];
      const startedSet = new Set<string>();

      // Track first delta from every agent to guarantee ALL N agents are actively running concurrently
      const allActivePromise = new Promise<void>((resolveAll, rejectAll) => {
        const timer = setTimeout(() => rejectAll(new Error(`${label}: timed out waiting for ${n} concurrent agents (got ${startedSet.size})`)), 30_000);
        const origOnMessage = ws.ws.onmessage;
        ws.ws.addEventListener("message", (ev) => {
          try {
            const f = JSON.parse(String(ev.data));
            if (f.kind === "event" && f.event?.type === "message.delta" && f.event?.runId) {
              startedSet.add(String(f.event.runId));
              if (startedSet.size >= n) {
                clearTimeout(timer);
                resolveAll();
              }
            }
          } catch {}
        });
        void origOnMessage;
      });

      // Create N threads and dispatch all N concurrently
      const threads = await Promise.all(
        Array.from({ length: n }, (_, i) => d.rpc<{ thread: { id: string } }>("threads.create", { title: `bench-${n}-${i}` })),
      );
      const dispatches = await Promise.all(
        threads.map((t) => d.rpc<{ runId: string }>("run.dispatch", { threadId: t.thread.id, content: `HOLD:${flagFile}` })),
      );
      for (const dp of dispatches) runIds.push(dp.runId);

      await allActivePromise;
      await Bun.sleep(200);
      res[`${n} agents`] = readProcessMemMb(d.pid);
      console.log(`  [${label}] ${n} concurrent agents: RSS=${res[`${n} agents`]!.rssMb} MB${res[`${n} agents`]!.footprintMb !== null ? `, phys_footprint=${res[`${n} agents`]!.footprintMb} MB` : ""}`);

      // Release all N agents and wait for them to finish cleanly
      writeFileSync(flagFile, "go\n");
      const finDeadline = Date.now() + 20_000;
      while (Date.now() < finDeadline) {
        const { items } = await d.rpc<{ items: { id: string; status: string }[] }>("runs.list");
        const activeCount = items.filter((r) => runIds.includes(r.id) && (r.status === "queued" || r.status === "running")).length;
        if (activeCount === 0) break;
        await Bun.sleep(100);
      }
      await Bun.sleep(150);
    }
    return res;
  } finally {
    await ws.close();
    await d.stop();
  }
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]! * 100) / 100;
}

async function measureWordLatency(
  label: string,
  cmdOverride: string[] | undefined,
  latScript: string,
  batchMs: number,
  wordGapMs: number,
): Promise<{ count: number; p50Ms: number; p95Ms: number; p99Ms: number; minMs: number; maxMs: number }> {
  const d = await startHelmd({
    cmdOverride,
    extraEnv: {
      HELM_TAILSCALE: "0",
      HELM_DELTA_BATCH_MS: String(batchMs),
      BENCH_WORD_GAP_MS: String(wordGapMs),
    },
  });
  const ws = await openWs(d);
  try {
    await setBenchRole(d, process.execPath, [latScript]);
    const { thread } = await d.rpc<{ thread: { id: string } }>("threads.create", { title: "latency" });
    const latenciesMs: number[] = [];

    const donePromise = new Promise<void>((resolveDone, rejectDone) => {
      const timer = setTimeout(() => rejectDone(new Error(`${label} latency run timed out`)), 20_000);
      ws.ws.addEventListener("message", (ev) => {
        const recvUs = Math.round((performance.timeOrigin + performance.now()) * 1000);
        try {
          const f = JSON.parse(String(ev.data));
          if (f.kind === "event" && f.event?.type === "message.delta") {
            const delta = String(f.event.delta ?? "");
            for (const m of delta.matchAll(/W:\d+:(\d+);/g)) {
              const sentUs = Number(m[1]);
              const ms = (recvUs - sentUs) / 1000;
              if (ms >= 0 && ms < 5000) latenciesMs.push(ms);
            }
          } else if (f.kind === "event" && f.event?.type === "run.finished") {
            clearTimeout(timer);
            resolveDone();
          }
        } catch {}
      });
    });

    await d.rpc("run.dispatch", { threadId: thread.id, content: "LATENCY" });
    await donePromise;
    latenciesMs.sort((a, b) => a - b);
    const stats = {
      count: latenciesMs.length,
      minMs: pct(latenciesMs, 0),
      p50Ms: pct(latenciesMs, 50),
      p95Ms: pct(latenciesMs, 95),
      p99Ms: pct(latenciesMs, 99),
      maxMs: pct(latenciesMs, 100),
    };
    console.log(`  [${label}] batch=${batchMs}ms (n=${stats.count}): p50=${stats.p50Ms}ms  p95=${stats.p95Ms}ms  p99=${stats.p99Ms}ms  (min=${stats.minMs}ms, max=${stats.maxMs}ms)`);
    return stats;
  } finally {
    await ws.close();
    await d.stop();
  }
}

async function main(): Promise<void> {
  const tmpDir = mkdtempSync(join(process.env.TMPDIR || "/private/tmp", "helm-bench-"));
  const tinyAcp = makeTinyAcpAgentScript(tmpDir);
  const latAcp = makeLatencyAcpAgentScript(tmpDir);

  try {
    console.log("=== 1. Memory Benchmark (Daemon RSS & macOS phys_footprint at 0, 1, 10, 50 concurrent agents) ===");
    const bloodMem = await measureConcurrencyMem("Blood", [BLOOD_BIN, "--alone"], tinyAcp, tmpDir);
    const tsMem = await measureConcurrencyMem("TS   ", undefined, tinyAcp, tmpDir);

    console.log("\n=== 2. Word-Arrival to /ws-Event-Leaving Latency ===");
    console.log("-- Default 50 ms coalescing window (word gap = 65 ms) --");
    const bloodLat50 = await measureWordLatency("Blood", [BLOOD_BIN, "--alone"], latAcp, 50, 65);
    const tsLat50 = await measureWordLatency("TS   ", undefined, latAcp, 50, 65);

    console.log("-- Unbatched pipeline overhead (HELM_DELTA_BATCH_MS=0 on Blood, word gap = 25 ms) --");
    const bloodLat0 = await measureWordLatency("Blood", [BLOOD_BIN, "--alone"], latAcp, 0, 25);

    console.log("\n=== Summary JSON ===");
    console.log(JSON.stringify({ memory: { blood: bloodMem, ts: tsMem }, latency: { blood50ms: bloodLat50, ts50ms: tsLat50, blood0ms: bloodLat0 } }, null, 2));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\nBENCHMARK FAILED:", err);
  process.exit(1);
});
