#!/usr/bin/env bun
/**
 * Round 4 Gate A: Bidirectional Switchover Proof (`TS helmd` <-> `helmd-blood --alone`).
 *
 * 1. Opens the SAME throwaway `dataDir` across 20 switches in deterministic pseudo-random order
 *    starting with TS -> Blood -> TS -> ..., performing mixed writes in every turn (settings,
 *    projects, tasks, threads/messages/edits, memory matters, triggers, paired devices).
 * 2. After EVERY switch:
 *    - Reads back every previously created entity through the OTHER engine over RPC and asserts
 *      exact equality (including FTS5 `threads.search` and `memory.matters.search`!).
 *    - Verifies `PRAGMA integrity_check === "ok"` on `helm.db` and `pairing.sqlite`.
 *    - Verifies `HelmCore.verifyChain().ok === true` across the entire interleaved op_log!
 * 3. Proves mutual exclusion via `<dataDir>/helmd.lock` in BOTH directions:
 *    - Blood holds `helmd.lock` -> second Blood process refuses to start (and TS refuses too!).
 *    - TS holds `helmd.lock` -> Blood refuses to start!
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALONE_BIN, BUN_BIN, REPO_ROOT, spawnOnDir, verifyDbIntegrityAndChain, type EngineKind } from "./alone-gate-helpers";
import { getFreePort } from "./harness";

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

async function expectLockRefused(engine: EngineKind, dataDir: string, homeDir: string): Promise<boolean> {
  const port = await getFreePort();
  const dbPath = join(dataDir, "helm.db");
  const cmd =
    engine === "blood"
      ? [ALONE_BIN, "--alone", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir, "--db", dbPath]
      : [BUN_BIN, join(REPO_ROOT, "packages/daemon/src/cli.ts"), "daemon", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir, "--db", dbPath];

  const winEnv: Record<string, string> = {};
  if (process.platform === "win32") {
    for (const k of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "OS", "LOCALAPPDATA", "APPDATA"]) {
      const v = process.env[k];
      if (v) winEnv[k] = v;
    }
  }
  const tmp = process.env.TMPDIR || tmpdir();
  const proc = Bun.spawn(cmd, {
    cwd: REPO_ROOT,
    env: {
      ...winEnv,
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: homeDir,
      USERPROFILE: homeDir,
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      HELM_DATA_DIR: dataDir,
      HELM_HOST: "127.0.0.1",
      HELM_PORT: String(port),
      HELM_TAILSCALE: "0",
      HELM_NO_BROWSER: "1",
      HELM_DISABLE_BACKGROUND_LOOPS: "1",
      HELM_DISABLE_CLOUD_SYNC: "1",
      HELM_DISABLE_AUTO_UPDATE: "1",
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  // Both TS and Blood wait up to 10s on PRAGMA busy_timeout=10000 before failing cleanly.
  const code = await Promise.race([proc.exited, Bun.sleep(15_000).then(() => -999)]);
  if (code === -999) {
    try { proc.kill("SIGKILL"); } catch {}
    await proc.exited;
    return false;
  }
  const stderr = await new Response(proc.stderr).text();
  return code !== 0 || stderr.includes("locked") || stderr.includes("already running");
}

const root = mkdtempSync(join(tmpdir(), "helm-r4-switchover-"));
const dataDir = join(root, "data");
const homeDir = join(root, "home");

try {
  // Deterministic random schedule of 20 turns, starting TS -> Blood -> TS -> ...
  const rand = makePrng(0x20270102);
  const schedule: EngineKind[] = ["ts", "blood", "ts", "blood"];
  while (schedule.length < 20) {
    schedule.push(rand() < 0.5 ? "blood" : "ts");
  }

  const expectedProjects = new Map<string, string>();
  const expectedTasks = new Map<string, string>();
  const expectedThreads = new Map<string, { title: string; needle: string }>();
  const expectedMatters = new Map<string, string>();
  const expectedTriggers = new Map<string, string>();
  const expectedDevices = new Map<string, { name: string; token: string }>();
  let lastQuietStartHour = -1;
  let sharedPodId = "";

  const t0 = performance.now();
  for (let turn = 0; turn < schedule.length; turn++) {
    const engine = schedule[turn]!;
    const d = await spawnOnDir(engine, dataDir, homeDir);
    try {
      const h = await d.rpc<{ podId: string }>("system.health");
      if (!sharedPodId) sharedPodId = h.podId;
      else if (h.podId !== sharedPodId) {
        throw new Error(`turn ${turn} (${engine}): podId drifted from ${sharedPodId} to ${h.podId}`);
      }

      // 1. Verify EVERY entity written by ALL previous turns is readable identically!
      if (turn > 0) {
        const prjs = await d.rpc<{ projects: Array<{ id: string; name: string }> }>("projects.list", {});
        const prjMap = new Map(prjs.projects.map((p) => [p.id, p.name]));
        for (const [id, name] of expectedProjects) {
          if (prjMap.get(id) !== name) throw new Error(`turn ${turn} (${engine}): project ${id} mismatch`);
        }

        const tks = await d.rpc<{ items: Array<{ id: string; title: string }> }>("tasks.list", {});
        const tkMap = new Map(tks.items.map((t) => [t.id, t.title]));
        for (const [id, title] of expectedTasks) {
          if (tkMap.get(id) !== title) throw new Error(`turn ${turn} (${engine}): task ${id} mismatch`);
        }

        for (const [tid, info] of expectedThreads) {
          const hits = await d.rpc<{ items: Array<{ threadId: string }> }>("threads.search", { query: info.needle });
          if (!hits.items.some((x) => x.threadId === tid)) {
            throw new Error(`turn ${turn} (${engine}): FTS5 threads.search missed ${info.needle} in ${tid}`);
          }
        }

        for (const [mid, needle] of expectedMatters) {
          const mh = await d.rpc<{ matters: Array<{ id: string }> }>("memory.matters.search", { query: needle });
          if (!mh.matters.some((m) => m.id === mid)) {
            throw new Error(`turn ${turn} (${engine}): memory.matters.search missed ${mid} (${needle})`);
          }
        }

        const trgs = await d.rpc<{ items: Array<{ id: string; name: string }> }>("triggers.list", {});
        const trgMap = new Map(trgs.items.map((x) => [x.id, x.name]));
        for (const [id, name] of expectedTriggers) {
          if (trgMap.get(id) !== name) throw new Error(`turn ${turn} (${engine}): trigger ${id} mismatch`);
        }

        const qt = await d.rpc<{ config: { startHour: number } }>("quietTime.get");
        if (lastQuietStartHour >= 0 && qt.config.startHour !== lastQuietStartHour) {
          throw new Error(`turn ${turn} (${engine}): quietTime.startHour mismatch (${qt.config.startHour} vs ${lastQuietStartHour})`);
        }

        const devs = await d.rpc<{ devices: Array<{ id: string; name: string }> }>("mesh.devices.list");
        const devMap = new Map(devs.devices.map((x) => [x.id, x.name]));
        for (const [did, info] of expectedDevices) {
          if (devMap.get(did) !== info.name) throw new Error(`turn ${turn} (${engine}): paired device ${did} mismatch`);
          // Also verify the paired phone token actually authenticates on this engine!
          const dh = await d.rpc<{ ok: boolean }>("system.health", {}, info.token);
          if (!dh.ok) throw new Error(`turn ${turn} (${engine}): paired phone token failed auth`);
        }
      }

      // 2. Write fresh rows across all core entity classes on this engine!
      const tag = `sw_${turn}_${engine}`;
      const startHour = (18 + turn) % 24;
      const endHour = (startHour + 8) % 24;
      await d.rpc("quietTime.set", {
        config: { enabled: true, startHour, endHour, timezone: "UTC" },
      });
      lastQuietStartHour = startHour;

      const { project } = await d.rpc<{ project: { id: string; name: string } }>("projects.create", {
        name: `Project ${tag}`,
        description: `Created on ${engine} turn ${turn}`,
      });
      expectedProjects.set(project.id, project.name);

      const { task } = await d.rpc<{ task: { id: string; title: string } }>("tasks.create", {
        title: `Task ${tag}`,
        projectId: project.id,
      });
      await d.rpc("tasks.comment", { id: task.id, text: `Comment from ${tag}` });
      expectedTasks.set(task.id, task.title);

      const { thread } = await d.rpc<{ thread: { id: string; title: string } }>("threads.create", {
        title: `Thread ${tag}`,
        kind: "side_chat",
        projectId: project.id,
      });
      const needle = `switchtoken_${turn}_${engine}`;
      const sent = await d.rpc<{ message: { id: string } }>("threads.send", {
        threadId: thread.id,
        content: `Initial message ${tag}`,
        wake: false,
      });
      await d.rpc("threads.editMessage", {
        threadId: thread.id,
        messageId: sent.message.id,
        content: `Edited message with ${needle}`,
      });
      expectedThreads.set(thread.id, { title: thread.title, needle });

      const mNeedle = `matterkey_${turn}_${engine}`;
      const { matter } = await d.rpc<{ matter: { id: string } }>("memory.matters.create", {
        title: `Matter ${tag}`,
        summary: `Summary containing ${mNeedle}`,
        body: `Body ${mNeedle}`,
      });
      expectedMatters.set(matter.id, mNeedle);

      const { item: trg } = await d.rpc<{ item: { id: string; name: string } }>("triggers.save", {
        name: `Trigger ${tag}`,
        when: { kind: "repeat", cron: "15 8 * * 1-5", timezone: "UTC" },
        say: `Ping ${tag}`,
        threadId: thread.id,
        enabled: false,
      });
      expectedTriggers.set(trg.id, trg.name);

      // Pair a phone on turn 0 (TS) and turn 1 (Blood) to prove cross-engine pairing.sqlite compatibility!
      if (turn === 0 || turn === 1) {
        const tk = await d.rpc<{ code: string }>("mesh.ticket.create", { kind: "phone" });
        const b64 = tk.code.replace(/^helm-pair:/, "").replace(/-/g, "+").replace(/_/g, "/");
        const rawTicket = (JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as { ticket: string }).ticket;
        const ex = await fetch(`${d.baseUrl}/api/pair/exchange`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticket: rawTicket, deviceName: `Phone ${tag}`, kind: "phone" }),
        });
        if (ex.status !== 201) throw new Error(`pair exchange failed on ${engine}: ${ex.status}`);
        const paired = (await ex.json()) as { deviceId: string; deviceName: string; token: string };
        expectedDevices.set(paired.deviceId, { name: paired.deviceName, token: paired.token });
      }
    } finally {
      await d.stopGraceful();
    }

    // 3. After stopping, verify DB integrity + hash chain!
    const chk = verifyDbIntegrityAndChain(join(dataDir, "helm.db"));
    if (chk.integrity !== "ok" || !chk.chainOk || chk.brokenCount !== 0) {
      throw new Error(`turn ${turn} (${engine}) DB check failed: ${JSON.stringify(chk)}`);
    }
    const pdb = new Database(join(dataDir, "pairing.sqlite"));
    const pic = (pdb.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
    pdb.close();
    if (pic !== "ok") throw new Error(`turn ${turn} (${engine}) pairing.sqlite integrity_check: ${pic}`);
  }

  const switchMs = Math.round(performance.now() - t0);
  const finalChk = verifyDbIntegrityAndChain(join(dataDir, "helm.db"));

  // 4. Prove mutual exclusion on `<dataDir>/helmd.lock` in BOTH directions!
  let bloodBlocksTs = false;
  let tsBlocksBlood = false;
  let bloodBlocksBlood = false;

  const bHolder = await spawnOnDir("blood", dataDir, homeDir);
  try {
    bloodBlocksBlood = await expectLockRefused("blood", dataDir, homeDir);
    bloodBlocksTs = await expectLockRefused("ts", dataDir, homeDir);
  } finally {
    await bHolder.stopGraceful();
  }

  const tsHolder = await spawnOnDir("ts", dataDir, homeDir);
  try {
    tsBlocksBlood = await expectLockRefused("blood", dataDir, homeDir);
  } finally {
    await tsHolder.stopGraceful();
  }

  if (!bloodBlocksBlood || !bloodBlocksTs || !tsBlocksBlood) {
    throw new Error(`helmd.lock mutual exclusion failed: blood->blood=${bloodBlocksBlood} blood->ts=${bloodBlocksTs} ts->blood=${tsBlocksBlood}`);
  }

  console.log(JSON.stringify({
    gate: "A_bidirectional_switchover",
    ok: true,
    switches: schedule.length,
    schedule: schedule.join(","),
    sharedPodId,
    opCount: finalChk.opCount,
    chainOk: finalChk.chainOk,
    brokenLinks: finalChk.brokenCount,
    integrity: finalChk.integrity,
    userVersion: finalChk.userVersion,
    entitiesVerified: {
      projects: expectedProjects.size,
      tasks: expectedTasks.size,
      threadsWithFts5: expectedThreads.size,
      mattersWithSearch: expectedMatters.size,
      triggers: expectedTriggers.size,
      pairedPhones: expectedDevices.size,
    },
    lockMutualExclusion: { bloodBlocksBlood, bloodBlocksTs, tsBlocksBlood },
    switchElapsedMs: switchMs,
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
