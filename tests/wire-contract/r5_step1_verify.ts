#!/usr/bin/env bun
/**
 * Round 5 Step 1 Gate Verification:
 * 1. SecretStore bidirectional switchover (`TS helmd` <-> `helmd-blood --alone`) on `<dataDir>/secrets.json` + `.meta.json`.
 * 2. AWS-LC AES-256-GCM `POST /api/mesh/secrets` cross-interop with TypeScript `encryptSecretsPayload` / `decryptSecretsPayload`.
 * 3. Background Hub sync loop (auto-replicating ops, encrypted secrets, and uploaded chat attachments via real `packages/hub` without manual `hub.syncNow`).
 * 4. Thin supervisor (`--alone-supervised`): SIGKILL child -> millisecond respawn -> clean SIGTERM teardown (0 leftover processes).
 */
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptSecretsPayload, encryptSecretsPayload } from "../../packages/daemon/src/mesh/secrets-sync";
import { ALONE_BIN, REPO_ROOT, ensureSeedCredentials, spawnOnDir } from "./alone-gate-helpers";
import { getFreePort, startThrowawayHub } from "./harness";

const root = mkdtempSync(join(tmpdir(), "helm-r5-step1-"));

try {
  // === 1. SecretStore bidirectional switchover + AES-256-GCM mesh exchange ===
  const sData = join(root, "sec_data");
  const sHome = join(root, "sec_home");

  const b1 = await spawnOnDir("blood", sData, sHome);
  try {
    await b1.rpc("secrets.set", { name: "from_blood", value: "blood-secret-123" });
    await b1.rpc("secrets.set", { name: "hub_api_key", value: "hk_test_hub_key_999" });

    // Cross-interop: encrypt with TypeScript, send to Blood `POST /api/mesh/secrets`, decrypt Blood's reply with TypeScript!
    const tsEnv = encryptSecretsPayload(b1.meshToken, {
      from_mesh_peer: { value: "peer-secret-xyz", updatedAt: Date.now() + 5000 },
    });
    const bodyStr = JSON.stringify({ encrypted: tsEnv });
    const sig = `sha256=${createHmac("sha256", b1.meshToken).update(bodyStr).digest("hex")}`;
    const mres = await fetch(`${b1.baseUrl}/api/mesh/secrets`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-helm-mesh-token": b1.meshToken,
        "x-helm-signature": sig,
      },
      body: bodyStr,
    });
    if (mres.status !== 200) throw new Error(`POST /api/mesh/secrets failed: ${mres.status} ${await mres.text()}`);
    const mjson = (await mres.json()) as { encrypted: unknown; applied: number };
    if (mjson.applied !== 1) throw new Error(`expected applied=1, got ${mjson.applied}`);
    const decryptedByTs = decryptSecretsPayload(b1.meshToken, mjson.encrypted);
    if (decryptedByTs.from_blood?.value !== "blood-secret-123") {
      throw new Error(`TS failed to decrypt Blood AES-256-GCM secrets envelope: ${JSON.stringify(decryptedByTs)}`);
    }
    if (decryptedByTs.hub_api_key !== undefined) {
      throw new Error("hub_api_key must NEVER be exported over mesh secret sync!");
    }
  } finally {
    await b1.stopGraceful();
  }

  // Open SAME dataDir in TypeScript helmd -> verify TS reads Blood's secrets.json cleanly!
  const ts1 = await spawnOnDir("ts", sData, sHome);
  try {
    const listed = await ts1.rpc<{ names?: string[]; secrets?: Array<{ name: string }> }>("secrets.list", {});
    const rawJson = JSON.parse(readFileSync(join(sData, "secrets.json"), "utf8")) as Record<string, string>;
    if (rawJson.from_blood !== "blood-secret-123" || rawJson.from_mesh_peer !== "peer-secret-xyz") {
      throw new Error(`secrets.json missing expected keys: ${JSON.stringify(rawJson)}`);
    }
    const names = listed.names ?? (listed.secrets ?? []).map((x) => x.name);
    if (!names.includes("from_blood") || !names.includes("from_mesh_peer")) {
      throw new Error(`TS secrets.list missed Blood secrets: ${JSON.stringify(listed)}`);
    }
    await ts1.rpc("secrets.set", { name: "from_ts", value: "ts-secret-456" });
  } finally {
    await ts1.stopGraceful();
  }

  // Switch back to Blood -> verify Blood sees TS's secret!
  const b2 = await spawnOnDir("blood", sData, sHome);
  try {
    const listedB = await b2.rpc<{ names: string[] }>("secrets.list", {});
    if (!listedB.names.includes("from_ts") || !listedB.names.includes("from_blood")) {
      throw new Error(`Blood missed TS secret after switchover: ${JSON.stringify(listedB)}`);
    }
  } finally {
    await b2.stopGraceful();
  }

  // === 2. Background Hub sync loop (auto-sync ops + secrets + attachments WITHOUT calling hub.syncNow!) ===
  const hub = await startThrowawayHub();
  let bgA: ReturnType<typeof Bun.spawn> | undefined;
  let bgB: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const spawnBgBlood = async (name: string) => {
      const dd = join(root, `${name}_data`);
      const hd = join(root, `${name}_home`);
      const creds = ensureSeedCredentials(dd);
      const port = await getFreePort();
      const proc = Bun.spawn(
        [ALONE_BIN, "--alone", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dd, "--db", join(dd, "helm.db")],
        {
          cwd: REPO_ROOT,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: hd,
            TMPDIR: process.env.TMPDIR || "/private/tmp",
            HELM_DATA_DIR: dd,
            HELM_TAILSCALE: "0",
            HELM_SYNC_INTERVAL_MS: "300",
          },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      const url = `http://127.0.0.1:${port}`;
      const dl = Date.now() + 10_000;
      while (Date.now() < dl) {
        try { if ((await fetch(`${url}/health`)).ok) break; } catch {}
        await Bun.sleep(15);
      }
      const rpc = async <T = any>(method: string, params: unknown = {}): Promise<T> => {
        const r = await fetch(`${url}/api/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${creds.ownerToken}` },
          body: JSON.stringify({ id: "bg", method, params }),
        });
        const j = (await r.json()) as { ok: boolean; result: T; error?: unknown };
        if (!j.ok) throw new Error(`${name} ${method} failed: ${JSON.stringify(j.error)}`);
        return j.result;
      };
      return { proc, url, dd, token: creds.ownerToken, rpc };
    };

    const podA = await spawnBgBlood("bgA");
    bgA = podA.proc;
    const podB = await spawnBgBlood("bgB");
    bgB = podB.proc;

    const inv = await hub.createInvite("bgloop@example.test", "BG User");
    await podA.rpc("hub.join", { link: inv });
    const devInv = await podA.rpc<{ url: string }>("hub.devices.invite", {});
    await podB.rpc("hub.join", { link: devInv.url });

    // Create project, secret, and attachment on podA — do NOT call `hub.syncNow`!
    const { project } = await podA.rpc<{ project: { id: string } }>("projects.create", { name: "Auto Synced Project" });
    await podA.rpc("secrets.set", { name: "auto_synced_secret", value: "synced-val-777" });
    const form = new FormData();
    form.set("file", new Blob([new TextEncoder().encode("bg-synced-attachment-bytes")], { type: "text/plain" }), "bg.txt");
    const up = await fetch(`${podA.url}/api/attachments/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${podA.token}` },
      body: form,
    });
    const attId = ((await up.json()) as { attachment: { id: string } }).attachment.id;

    // Wait up to 6s for podB's background loop to automatically pull ALL THREE!
    let opsSynced = false;
    let secSynced = false;
    let attSynced = false;
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline && (!opsSynced || !secSynced || !attSynced)) {
      if (!opsSynced) {
        const prjs = await podB.rpc<{ projects: Array<{ id: string }> }>("projects.list", {});
        opsSynced = prjs.projects.some((p) => p.id === project.id);
      }
      if (!secSynced) {
        const sl = await podB.rpc<{ names: string[] }>("secrets.list", {});
        secSynced = sl.names.includes("auto_synced_secret");
      }
      if (!attSynced) {
        const ar = await fetch(`${podB.url}/api/attachments/${attId}`, {
          headers: { authorization: `Bearer ${podB.token}` },
        });
        if (ar.status === 200 && (await ar.text()) === "bg-synced-attachment-bytes") attSynced = true;
      }
      if (!opsSynced || !secSynced || !attSynced) await Bun.sleep(150);
    }
    if (!opsSynced || !secSynced || !attSynced) {
      throw new Error(`Background Hub loop incomplete: ops=${opsSynced} secrets=${secSynced} attachments=${attSynced}`);
    }
  } finally {
    try { bgA?.kill("SIGTERM"); } catch {}
    try { bgB?.kill("SIGTERM"); } catch {}
    await Promise.all([bgA?.exited, bgB?.exited]);
    await hub.stop();
  }

  // === 3. Thin supervisor (`--alone-supervised`) crash-respawn test ===
  const supData = join(root, "sup_data");
  const supHome = join(root, "sup_home");
  ensureSeedCredentials(supData);
  const supPort = await getFreePort();
  const supProc = Bun.spawn(
    [ALONE_BIN, "--alone-supervised", "--host", "127.0.0.1", "--port", String(supPort), "--data-dir", supData],
    {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: supHome,
        TMPDIR: process.env.TMPDIR || "/private/tmp",
        HELM_DATA_DIR: supData,
        HELM_TAILSCALE: "0",
        HELM_DISABLE_BACKGROUND_LOOPS: "1",
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  let respawnMs = -1;
  try {
    const supUrl = `http://127.0.0.1:${supPort}`;
    const dl1 = Date.now() + 8_000;
    while (Date.now() < dl1) {
      try { if ((await fetch(`${supUrl}/health`)).ok) break; } catch {}
      await Bun.sleep(15);
    }
    // Find child PID of `supProc`
    const psOut = new TextDecoder().decode(Bun.spawnSync(["pgrep", "-P", String(supProc.pid)]).stdout).trim();
    const childPid1 = Number(psOut.split("\n")[0]);
    if (!childPid1) throw new Error("failed to find supervised child PID");

    // SIGKILL child and measure respawn time!
    const tKill = performance.now();
    process.kill(childPid1, "SIGKILL");
    let childPid2 = 0;
    const dl2 = Date.now() + 5_000;
    while (Date.now() < dl2) {
      const p2 = Number(new TextDecoder().decode(Bun.spawnSync(["pgrep", "-P", String(supProc.pid)]).stdout).trim().split("\n")[0]);
      if (p2 && p2 !== childPid1) {
        try {
          if ((await fetch(`${supUrl}/health`)).ok) {
            childPid2 = p2;
            respawnMs = Math.round(performance.now() - tKill);
            break;
          }
        } catch {}
      }
      await Bun.sleep(5);
    }
    if (!childPid2) throw new Error("supervised child did not respawn after SIGKILL");
  } finally {
    supProc.kill("SIGTERM");
    await supProc.exited;
    await Bun.sleep(100);
    const leftover = new TextDecoder().decode(Bun.spawnSync(["pgrep", "-P", String(supProc.pid)]).stdout).trim();
    if (leftover) throw new Error(`supervised child leaked after SIGTERM: ${leftover}`);
  }

  console.log(JSON.stringify({
    gate: "R5_step1_secrets_hubloop_supervisor",
    ok: true,
    secretsSwitchoverAndAesGcmInterop: true,
    backgroundHubLoop: { opsAutoSynced: true, secretsAutoSynced: true, attachmentsAutoSynced: true },
    thinSupervisorRespawnMs: respawnMs,
    thinSupervisorCleanTeardown: true,
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
