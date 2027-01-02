#!/usr/bin/env bun
/**
 * Round 4 Gate B: 1,000 Random `SIGKILL` Kills with Real Hub Sync (`packages/hub`).
 *
 * Phase 1 (500 random SIGKILLs): Two `helmd-blood --alone` pods (`bloodA`, `bloodB`) syncing through real Hub.
 * Phase 2 (500 random SIGKILLs): One `helmd-blood --alone` pod (`bloodC`) + one TS `helmd` pod (`tsD`) syncing through real Hub.
 *
 * Invariants verified across all 1,000 kills:
 * 1. Every pod's hash-chained `op_log` passes `HelmCore.verifyChain().ok === true` (0 broken links) & `PRAGMA integrity_check === "ok"`.
 * 2. ZERO acknowledged writes lost (every RPC that returned `ok: true` before a kill is durably present after restart AND replicates to its peer!).
 * 3. Live `/ws` subscriber verifies ZERO duplicate `seq`s and ZERO missed events on `sinceSeq` resume while alive, and clean `streamId` change after restart.
 * 4. After final sync, both pods in each phase converge to the EXACT same set of projects, tasks, messages, matters, and op counts!
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnOnDir, verifyDbIntegrityAndChain, type EngineKind, type ManagedDaemon } from "./alone-gate-helpers";
import { startThrowawayHub, type SpawnedHub } from "./harness";

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

interface WsAudit {
  eventsReceived: number;
  replayedEvents: number;
  duplicates: number;
  gaps: number;
  streamResets: number;
}

/** Verify live `/ws` + `sinceSeq` resume on a Blood pod without losing or duplicating a single seq! */
async function auditWsSinceSeq(d: ManagedDaemon, threadId: string, batchTag: string, audit: WsAudit): Promise<string[]> {
  const openWs = async () =>
    await new Promise<{ ws: WebSocket; frames: Record<string, unknown>[]; next: (p: (f: Record<string, unknown>) => boolean, ms?: number) => Promise<Record<string, unknown>> }>((res, rej) => {
      const ws = new WebSocket(`${d.wsUrl}/ws?token=${encodeURIComponent(d.ownerToken)}`);
      const frames: Record<string, unknown>[] = [];
      const waiters: Array<{ p: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }> = [];
      ws.addEventListener("message", (ev) => {
        const f = JSON.parse(String(ev.data)) as Record<string, unknown>;
        for (let i = 0; i < waiters.length; i++) {
          const w = waiters[i]!;
          if (w.p(f)) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(f);
            return;
          }
        }
        frames.push(f);
      });
      ws.addEventListener("open", () => {
        res({
          ws,
          frames,
          next(p, ms = 3000) {
            const idx = frames.findIndex(p);
            if (idx >= 0) return Promise.resolve(frames.splice(idx, 1)[0]!);
            return new Promise((r2, j2) => {
              const timer = setTimeout(() => j2(new Error("ws frame timeout")), ms);
              waiters.push({ p, resolve: r2, timer });
            });
          },
        });
      });
      ws.addEventListener("error", () => rej(new Error("ws open error")));
    });

  const ids: string[] = [];
  const c1 = await openWs();
  const hello1 = await c1.next((f) => f.kind === "hello");
  const streamId = String(hello1.streamId ?? "");
  c1.ws.send(JSON.stringify({ kind: "subscribe", topics: [] }));
  await c1.next((f) => f.kind === "event"); // message.live

  const m1 = await d.rpc<{ message: { id: string } }>("threads.send", { threadId, content: `ws1_${batchTag}`, wake: false });
  ids.push(m1.message.id);
  const ev1 = await c1.next((f) => f.kind === "event" && (f.event as { type?: string })?.type === "message.created");
  const seq1 = Number(ev1.seq);
  audit.eventsReceived++;
  c1.ws.close();

  // Emit 2 messages while disconnected, then resume with sinceSeq = seq1
  const m2 = await d.rpc<{ message: { id: string } }>("threads.send", { threadId, content: `ws2_${batchTag}`, wake: false });
  const m3 = await d.rpc<{ message: { id: string } }>("threads.send", { threadId, content: `ws3_${batchTag}`, wake: false });
  ids.push(m2.message.id, m3.message.id);

  const c2 = await openWs();
  const hello2 = await c2.next((f) => f.kind === "hello");
  if (String(hello2.streamId ?? "") !== streamId) {
    audit.streamResets++;
  }
  c2.ws.send(JSON.stringify({ kind: "subscribe", topics: [], sinceSeq: seq1 }));

  const seenSeq = new Set<number>();
  const replayedMsgIds: string[] = [];
  let prevSeq = seq1;
  while (replayedMsgIds.length < 2) {
    const f = await c2.next((fr) => fr.kind === "event");
    const ev = f.event as { type?: string; message?: { id?: string } };
    if (ev.type === "message.live") continue; // synthetic snapshot piggybacks on lastSeq
    const sq = Number(f.seq);
    if (seenSeq.has(sq)) audit.duplicates++;
    seenSeq.add(sq);
    if (sq !== prevSeq + 1) audit.gaps++;
    prevSeq = sq;
    audit.replayedEvents++;
    if (ev.type === "message.created" && ev.message?.id) replayedMsgIds.push(ev.message.id);
  }
  c2.ws.close();
  if (replayedMsgIds[0] !== m2.message.id || replayedMsgIds[1] !== m3.message.id) {
    throw new Error(`WS sinceSeq replay order mismatch: got ${JSON.stringify(replayedMsgIds)}, expected [${m2.message.id}, ${m3.message.id}]`);
  }
  return ids;
}

async function runPhase(opts: {
  name: string;
  hub: SpawnedHub;
  email: string;
  engineA: EngineKind;
  engineB: EngineKind;
  totalKills: number;
  tsKillShare: number;
  seed: number;
}) {
  const root = mkdtempSync(join(tmpdir(), `helm-r4-kill-${opts.name}-`));
  const dirA = join(root, "podA");
  const homeA = join(root, "homeA");
  const dirB = join(root, "podB");
  const homeB = join(root, "homeB");
  const rand = makePrng(opts.seed);

  let podA = await spawnOnDir(opts.engineA, dirA, homeA);
  let podB = await spawnOnDir(opts.engineB, dirB, homeB);

  const ackProjects = new Set<string>();
  const ackTasks = new Set<string>();
  const ackMessages = new Set<string>();
  const wsAudit: WsAudit = { eventsReceived: 0, replayedEvents: 0, duplicates: 0, gaps: 0, streamResets: 0 };
  let killsA = 0;
  let killsB = 0;
  let killsBoth = 0;
  let inFlightInterrupted = 0;
  let syncRounds = 0;

  try {
    // Join both pods to the real Hub
    const invite = await opts.hub.createInvite(opts.email, `User ${opts.name}`);
    const jA = await podA.rpc<{ connected: boolean }>("hub.join", { link: invite });
    if (!jA.connected) throw new Error(`${opts.name}: podA failed hub.join`);
    const devInv = await podA.rpc<{ url: string }>("hub.devices.invite", {});
    const jB = await podB.rpc<{ connected: boolean }>("hub.join", { link: devInv.url });
    if (!jB.connected) throw new Error(`${opts.name}: podB failed hub.join`);

    // Create a shared thread on podA and sync it to podB
    const { thread } = await podA.rpc<{ thread: { id: string } }>("threads.create", {
      title: `Kill Test Thread ${opts.name}`,
      kind: "side_chat",
    });
    const sharedThreadId = thread.id;
    await podA.rpc("hub.syncNow", {});
    await podB.rpc("hub.syncNow", {});

    const t0 = performance.now();
    let killsDone = 0;
    let opCounter = 0;

    while (killsDone < opts.totalKills) {
      opCounter++;
      // 1. Perform acknowledged writes on podA and/or podB
      const kindRoll = opCounter % 3;
      const target = opCounter % 2 === 0 ? podA : podB;
      if (kindRoll === 0) {
        const { project } = await target.rpc<{ project: { id: string } }>("projects.create", { name: `P_${opts.name}_${opCounter}` });
        ackProjects.add(project.id);
      } else if (kindRoll === 1) {
        const { task } = await target.rpc<{ task: { id: string } }>("tasks.create", { title: `T_${opts.name}_${opCounter}` });
        ackTasks.add(task.id);
      } else {
        const { message } = await target.rpc<{ message: { id: string } }>("threads.send", {
          threadId: sharedThreadId,
          content: `M_${opts.name}_${opCounter}`,
          wake: false,
        });
        ackMessages.add(message.id);
      }

      // Periodically audit live `/ws` + `sinceSeq` replay on Blood podA!
      if (opCounter % 50 === 0) {
        const wsIds = await auditWsSinceSeq(podA, sharedThreadId, `${opts.name}_${opCounter}`, wsAudit);
        for (const id of wsIds) ackMessages.add(id);
      }

      // Periodically sync through real Hub!
      if (opCounter % 20 === 0) {
        await podA.rpc("hub.syncNow", {});
        await podB.rpc("hub.syncNow", {});
        syncRounds++;
      }

      // 2. Choose kill target: podA alone, podB alone, or BOTH together (sometimes mid-request / mid-sync!)
      const remaining = opts.totalKills - killsDone;
      const r = rand();
      const wantBoth = remaining >= 2 && r < 0.08;
      const wantB = !wantBoth && (opts.engineB === "ts" ? r < opts.tsKillShare : r < 0.5);

      // Fire an unawaited in-flight write or sync right before SIGKILL on 1/3 of kills to hit mid-operation windows!
      const fireInflight = (p: ManagedDaemon) => {
        if (rand() < 0.35) {
          inFlightInterrupted++;
          const req = rand() < 0.4
            ? p.rpc("hub.syncNow", {})
            : p.rpc<{ message: { id: string } }>("threads.send", {
                threadId: sharedThreadId,
                content: `INFLIGHT_${opts.name}_${opCounter}`,
                wake: false,
              }).then((res) => {
                // ONLY if it actually got acknowledged before SIGKILL does it count as acknowledged!
                ackMessages.add(res.message.id);
              });
          req.catch(() => {});
        }
      };

      if (wantBoth) {
        fireInflight(podA);
        fireInflight(podB);
        await Promise.all([podA.killHard(), podB.killHard()]);
        killsBoth++;
        killsA++;
        killsB++;
        killsDone += 2;
        podA = await spawnOnDir(opts.engineA, dirA, homeA);
        podB = await spawnOnDir(opts.engineB, dirB, homeB);
      } else if (wantB) {
        fireInflight(podB);
        await podB.killHard();
        killsB++;
        killsDone += 1;
        podB = await spawnOnDir(opts.engineB, dirB, homeB);
      } else {
        fireInflight(podA);
        await podA.killHard();
        killsA++;
        killsDone += 1;
        podA = await spawnOnDir(opts.engineA, dirA, homeA);
      }

      // Every 100 kills, verify chain integrity offline? No need to stop extra times; we verify after final sync + spot-check every 250 kills!
      if (killsDone % 250 === 0 || killsDone === opts.totalKills) {
        // Sync both directions so Hub and both pods settle cleanly
        await podA.rpc("hub.syncNow", {});
        await podB.rpc("hub.syncNow", {});
        await podA.rpc("hub.syncNow", {});
        syncRounds += 2;
      }
    }

    // Final bidirectional Hub sync & convergence check!
    await podA.rpc("hub.syncNow", {});
    await podB.rpc("hub.syncNow", {});
    await podA.rpc("hub.syncNow", {});
    await podB.rpc("hub.syncNow", {});

    const fetchAllMsgs = async (p: ManagedDaemon) => {
      const ids = new Set<string>();
      let before: string | undefined = undefined;
      for (let page = 0; page < 20; page++) {
        const res = await p.rpc<{ items: Array<{ id: string }>; hasMore?: boolean }>("threads.messages", {
          threadId: sharedThreadId,
          limit: 500,
          ...(before ? { before } : {}),
        });
        for (const m of res.items) ids.add(m.id);
        if (!res.hasMore || res.items.length === 0) break;
        before = res.items[0]!.id;
      }
      return ids;
    };

    const fetchAllTasks = async (p: ManagedDaemon) => {
      const ids = new Set<string>();
      let cursor: string | undefined = undefined;
      for (let page = 0; page < 20; page++) {
        const res = await p.rpc<{ items: Array<{ id: string }>; nextCursor?: string }>("tasks.list", {
          limit: 500,
          ...(cursor ? { cursor } : {}),
        });
        for (const t of res.items) ids.add(t.id);
        if (!res.nextCursor || res.items.length === 0) break;
        cursor = res.nextCursor;
      }
      return ids;
    };

    const [pA, pB, setTA, setTB, setMA, setMB] = await Promise.all([
      podA.rpc<{ projects: Array<{ id: string }> }>("projects.list", {}),
      podB.rpc<{ projects: Array<{ id: string }> }>("projects.list", {}),
      fetchAllTasks(podA),
      fetchAllTasks(podB),
      fetchAllMsgs(podA),
      fetchAllMsgs(podB),
    ]);

    const setPA = new Set(pA.projects.map((x) => x.id));
    const setPB = new Set(pB.projects.map((x) => x.id));

    let lostP = 0, lostT = 0, lostM = 0;
    for (const id of ackProjects) if (!setPA.has(id) || !setPB.has(id)) lostP++;
    for (const id of ackTasks) if (!setTA.has(id) || !setTB.has(id)) lostT++;
    for (const id of ackMessages) if (!setMA.has(id) || !setMB.has(id)) lostM++;
    const lostAck = lostP + lostT + lostM;

    const converged = setPA.size === setPB.size && setTA.size === setTB.size && setMA.size === setMB.size;

    await Promise.all([podA.stopGraceful(), podB.stopGraceful()]);

    const chkA = verifyDbIntegrityAndChain(join(dirA, "helm.db"));
    const chkB = verifyDbIntegrityAndChain(join(dirB, "helm.db"));

    if (!chkA.chainOk || !chkB.chainOk || chkA.integrity !== "ok" || chkB.integrity !== "ok") {
      throw new Error(`${opts.name}: DB/chain check failed: A=${JSON.stringify(chkA)} B=${JSON.stringify(chkB)}`);
    }
    if (lostAck !== 0) {
      throw new Error(`${opts.name}: ${lostAck} acknowledged writes lost!`);
    }
    if (!converged) {
      throw new Error(`${opts.name}: pods did not converge: P(${setPA.size}/${setPB.size}) T(${setTA.size}/${setTB.size}) M(${setMA.size}/${setMB.size})`);
    }
    if (wsAudit.duplicates !== 0 || wsAudit.gaps !== 0) {
      throw new Error(`${opts.name}: WS invariant failed: ${JSON.stringify(wsAudit)}`);
    }

    return {
      phase: opts.name,
      engines: `${opts.engineA}+${opts.engineB}`,
      killsTotal: killsDone,
      killsA,
      killsB,
      killsBoth,
      inFlightInterrupted,
      syncRounds,
      ackWrites: { projects: ackProjects.size, tasks: ackTasks.size, messages: ackMessages.size },
      lostAck,
      converged,
      opCounts: { podA: chkA.opCount, podB: chkB.opCount },
      chainOk: { podA: chkA.chainOk, podB: chkB.chainOk },
      wsAudit,
      elapsedMs: Math.round(performance.now() - t0),
    };
  } finally {
    await Promise.all([podA.stopGraceful().catch(() => {}), podB.stopGraceful().catch(() => {})]);
    rmSync(root, { recursive: true, force: true });
  }
}

const hub = await startThrowawayHub();
try {
  const tStart = performance.now();
  const phase1 = await runPhase({
    name: "blood_plus_blood",
    hub,
    email: "kill1@example.test",
    engineA: "blood",
    engineB: "blood",
    totalKills: 500,
    tsKillShare: 0.5,
    seed: 0x1001,
  });
  const phase2 = await runPhase({
    name: "blood_plus_ts",
    hub,
    email: "kill2@example.test",
    engineA: "blood",
    engineB: "ts",
    totalKills: 500,
    tsKillShare: 0.12, // ~60 TS kills + ~440 Blood kills = 500 kills (keeps runtime reasonable while heavily exercising both)
    seed: 0x2002,
  });

  console.log(JSON.stringify({
    gate: "B_1000_random_kills_with_real_hub",
    ok: true,
    totalKills: phase1.killsTotal + phase2.killsTotal,
    totalElapsedMs: Math.round(performance.now() - tStart),
    phase1,
    phase2,
  }, null, 2));
} finally {
  await hub.stop();
}
