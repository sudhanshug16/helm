/**
 * Round 7 Defensive Security Review — Part 3: Computers Page, Phones & Main-Key Rotation
 * Target: commit 488fc0c0 (xd/release-28)
 *
 * Daemon & Protocol tests (R7-F1..R7-F6 failing proofs + D-Sound 1..4 soundness proofs).
 * Rules:
 * - No product code modified.
 * - Throwaway temp dirs, explicit `dataDir`, random free ports (`port: 0`), `HELM_TAILSCALE: "0"`.
 * - Failing proofs assert the required security invariant and FAIL against 488fc0c0.
 * - Soundness proofs assert invariants that HOLD and PASS against 488fc0c0.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ARDIA_PROTOCOL_VERSION, HELM_ARDIA_BROWSER, mergePhoneDevices } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../config";
import { PairingStore, REPLICATED_DEVICE_PREFIX } from "../mesh/pairing";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

function makeWorkDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Boot a daemon whose ownerToken comes from `<dataDir>/credentials.json` (unpinned, like a real Mac/PC). */
async function startUnpinnedDaemon(name: string, opts: {
  dataDir?: string;
  extraConfig?: Record<string, unknown>;
  extraEnv?: Record<string, string>;
} = {}): Promise<{ t: TestDaemon; dataDir: string }> {
  const work = makeWorkDir(`helm-r7-${name}-`);
  const dataDir = opts.dataDir ?? join(work, "data");
  mkdirSync(dataDir, { recursive: true });
  const t = await startDaemon({
    config: {
      podName: name,
      dataDir,
      dbPath: join(dataDir, "helm.db"),
      ownerToken: undefined,
      chromeToken: undefined,
      ...opts.extraConfig,
    },
    env: {
      HOME: work,
      HELM_DATA_DIR: dataDir,
      HELM_TAILSCALE: "0",
      ...(opts.extraEnv ?? {}),
    },
  });
  cleanups.push(() => t.stop());
  return { t, dataDir };
}

function rawTcpRequest(port: number, payload: string, timeoutMs = 1500): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(payload);
    });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    }, timeoutMs);
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      if (chunks.length) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(err);
    });
  });
}

/* ========================================================================== */
/*                     FAILING SECURITY PROOFS (DAEMON)                       */
/* ========================================================================== */

describe("Round 7 Daemon — Failing Security Proofs (Computers, Phones & Main-Key Rotation)", () => {
  test("R7-F1 [CRITICAL]: retired ownerToken stays valid forever on loopback /mcp with full owner privileges, mints new permanent sessions, and skips Host/Sec-Fetch-Site checks", async () => {
    const { t } = await startUnpinnedDaemon("mcp-retired");
    const oldToken = t.daemon.config.ownerToken;

    // 1. Before sign-out, a local client / tunneled phone opens a loopback /mcp session with the old ownerToken.
    const init1 = await fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    });
    expect(init1.status).toBe(200);
    const sid1 = init1.headers.get("mcp-session-id")!;
    expect(sid1).toBeTruthy();

    // Record an old full-access phone and sign it out -> rotates `ownerToken`!
    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_old_1" });
    const legacyId = t.daemon.listPairedDevices().find((d) => d.legacyFullAccess)!.id;
    await t.rpc("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${oldToken}` });
    expect(t.daemon.config.ownerToken).not.toBe(oldToken);

    // Confirm old token is rejected on /api/rpc...
    const rpcAfter = await fetch(`${t.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({ id: "1", method: "system.health", params: {} }),
    });
    expect(rpcAfter.status).toBe(401);

    // 2. Attack (a): Retired ownerToken + pre-rotation sid1 STILL gets FULL OWNER MCP access (NO X-Helm-Thread)!
    const ownerToolsCall = await fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oldToken}`,
        "mcp-session-id": sid1,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });

    // 3. Attack (b): Retired ownerToken + sid1 can call `initialize` to MINT a brand-new permanent session `sid2`!
    const mintRes = await fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oldToken}`,
        "mcp-session-id": sid1,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    });
    const sid2 = mintRes.headers.get("mcp-session-id");
    let sid2Works = false;
    if (sid2) {
      const check2 = await fetch(`${t.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${oldToken}`,
          "mcp-session-id": sid2,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
      });
      sid2Works = check2.status === 200;
    }

    // 4. Attack (c): Retired-token /mcp fallback ignores Host (DNS rebinding) and Sec-Fetch-Site!
    const dnsRebindBody = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping", params: {} });
    const dnsRebindResp = await rawTcpRequest(
      t.daemon.port,
      [
        `POST /mcp HTTP/1.1`,
        `Host: evil.example:${t.daemon.port}`,
        `Authorization: Bearer ${oldToken}`,
        `mcp-session-id: ${sid1}`,
        `Sec-Fetch-Site: cross-site`,
        `Content-Type: application/json`,
        `Content-Length: ${Buffer.byteLength(dnsRebindBody)}`,
        `Connection: close`,
        ``,
        dnsRebindBody,
      ].join("\r\n"),
    );

    // Security invariants:
    // - Retired ownerToken MUST NOT keep unbounded full-owner MCP sessions alive forever or mint new sessions.
    // - Retired /mcp fallback MUST enforce own loopback Host and reject Sec-Fetch-Site: cross-site.
    expect({
      ownerToolsStatus: ownerToolsCall.status,
      mintedNewSessionWorks: sid2Works,
      dnsRebindAccepted: dnsRebindResp.startsWith("HTTP/1.1 200"),
    }).toEqual({
      ownerToolsStatus: 401,
      mintedNewSessionWorks: false,
      dnsRebindAccepted: false,
    });
  });

  test("R7-F2 [HIGH]: mesh.devices.remove rotates ownerToken repeatedly on the SAME already-revoked legacy id AND on a forged replicated legacy record via meshToken", async () => {
    const { t } = await startUnpinnedDaemon("rotate-dos");
    const meshToken = t.daemon.config.meshToken;
    const tok0 = t.daemon.config.ownerToken;

    // Part (a): Record one legacy pairing and revoke it ONCE.
    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_once" });
    const legacyId = t.daemon.listPairedDevices().find((d) => d.legacyFullAccess)!.id;

    const r1 = await t.rpc("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${meshToken}` });
    expect(r1.removed).toBe(true);
    const tok1 = t.daemon.config.ownerToken;
    expect(tok1).not.toBe(tok0);

    // Replay `mesh.devices.remove` with the EXACT SAME already-revoked legacy id (2nd and 3rd time)!
    const r2 = await t.rpc("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${meshToken}` });
    const tok2 = t.daemon.config.ownerToken;
    const r3 = await t.rpc("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${meshToken}` });
    const tok3 = t.daemon.config.ownerToken;

    // Part (b): Even on a pod with ZERO local legacy pairings, a replicated `mesh.pairedDevice.fake_legacy`
    // pointing at this podId lets any mesh peer trigger main-key rotation on demand!
    t.daemon.core.settings.set(`${REPLICATED_DEVICE_PREFIX}fake_legacy_injected`, {
      id: "fake_legacy_injected",
      name: "Forged Legacy",
      kind: "phone",
      podId: t.daemon.core.podId,
      legacyFullAccess: true,
      createdAt: new Date().toISOString(),
    });
    await t.rpc("mesh.devices.remove", { id: "fake_legacy_injected" }, { authorization: `Bearer ${meshToken}` });
    const tok4 = t.daemon.config.ownerToken;

    // Security invariants:
    // - Signing out an ALREADY-revoked legacy id MUST be a no-op (MUST NOT rotate ownerToken again!).
    // - A forged replicated record with no matching unrevoked local legacy row MUST NOT trigger rotation!
    expect({
      rotatedOnReplay2: tok2 !== tok1,
      rotatedOnReplay3: tok3 !== tok2,
      replay2ReportedRemoved: r2.removed,
      replay3ReportedRemoved: r3.removed,
      rotatedOnForgedReplicatedRecord: tok4 !== tok3,
    }).toEqual({
      rotatedOnReplay2: false,
      rotatedOnReplay3: false,
      replay2ReportedRemoved: false,
      replay3ReportedRemoved: false,
      rotatedOnForgedReplicatedRecord: false,
    });
  });

  test("R7-F3 [HIGH]: in-flight file upload (PUT /api/files/content) authenticated with old ownerToken is NOT aborted by main-key rotation and finishes writing after sign-out", async () => {
    const { t, dataDir } = await startUnpinnedDaemon("inflight-file");
    const oldToken = t.daemon.config.ownerToken;

    // Configure a local cloud workspace folder inside throwaway temp dir.
    const cloudDir = join(dataDir, "cloud-files");
    mkdirSync(cloudDir, { recursive: true });
    t.daemon.core.settings.set("hub.config", {
      url: "http://127.0.0.1:1",
      enabled: true,
      syncData: false,
      cloudFolderEnabled: true,
      cloudFolderPath: cloudDir,
    });

    // Record an old legacy phone so we can rotate the main key mid-upload.
    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_upload" });
    const legacyId = t.daemon.listPairedDevices().find((d) => d.legacyFullAccess)!.id;

    let releaseSecondChunk!: () => void;
    const gate = new Promise<void>((r) => (releaseSecondChunk = r));
    let firstChunkSent!: () => void;
    const firstSent = new Promise<void>((r) => (firstChunkSent = r));

    const enc = new TextEncoder();
    const slowBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(enc.encode("part-1-before-signout\n"));
        firstChunkSent();
        await gate;
        controller.enqueue(enc.encode("part-2-AFTER-MAIN-KEY-ROTATION\n"));
        controller.close();
      },
    });

    // Start streaming PUT /api/files/content authenticated with `oldToken`.
    const uploadPromise = fetch(`${t.url}/api/files/content?path=stolen-upload.txt`, {
      method: "PUT",
      headers: { authorization: `Bearer ${oldToken}`, "content-type": "text/plain" },
      body: slowBody,
      duplex: "half",
    } as RequestInit);

    await firstSent;
    await new Promise((r) => setTimeout(r, 40));

    // Owner signs out the old pairing -> rotates `ownerToken`!
    await t.rpc("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${oldToken}` });
    expect(t.daemon.config.ownerToken).not.toBe(oldToken);

    // Release the rest of the upload body AFTER rotation.
    releaseSecondChunk();
    let uploadStatus = 0;
    try {
      const res = await uploadPromise;
      uploadStatus = res.status;
    } catch {
      uploadStatus = 0; // Aborted — expected!
    }
    const targetFile = join(t.daemon.hubSync.getCloudFolderPath(), "stolen-upload.txt");
    const writtenAfterRotation = existsSync(targetFile) && readFileSync(targetFile, "utf8").includes("AFTER-MAIN-KEY-ROTATION");

    // Security invariant: rotating ownerToken MUST abort in-flight file uploads/downloads
    // authenticated with the old ownerToken so they cannot finish reading/writing after sign-out!
    expect({ uploadStatus, writtenAfterRotation }).toEqual({
      uploadStatus: 0,
      writtenAfterRotation: false,
    });
  });

  test("R7-F4 [HIGH]: rogue paired phone spoofs victim phone's clientId via mesh.devices.rename to hide in its row, overwrite its name, and hijack Sign out", async () => {
    const { t } = await startUnpinnedDaemon("clientid-spoof");
    const ownerToken = t.daemon.config.ownerToken;

    // 1. Victim Phone A pairs honestly with a generic name ("iPhone") and its own clientId.
    const tktA = t.daemon.pairingStore.createTicket("phone");
    const victimA = t.daemon.pairingStore.exchangeTicket(tktA.ticket, "iPhone", "phone", undefined, "mob_victim_aaa");
    expect(victimA.ok).toBe(true);
    if (!victimA.ok) throw new Error("victimA failed");

    // 2. Rogue Phone B pairs with its own ticket and different initial clientId.
    const tktB = t.daemon.pairingStore.createTicket("phone");
    const rogueB = t.daemon.pairingStore.exchangeTicket(tktB.ticket, "Rogue Android", "phone", undefined, "mob_rogue_bbb");
    expect(rogueB.ok).toBe(true);
    if (!rogueB.ok) throw new Error("rogueB failed");

    // 3. Rogue Phone B calls `mesh.devices.rename` with `id: "self"` and VICTIM's `clientId`!
    const spoofRes = await t.rpcRaw(
      "mesh.devices.rename",
      { id: "self", name: "Owner's Work iPhone", clientId: "mob_victim_aaa" },
      { authorization: `Bearer ${rogueB.token}` },
    );

    const devices = t.daemon.listPairedDevices();
    const { phones } = mergePhoneDevices({
      directDevices: devices,
      selfPodId: t.daemon.core.podId,
      selfPodName: "MacBook Pro",
    });

    // Security invariants:
    // - A phone MUST NOT be allowed to claim a `clientId` already belonging to another paired device!
    // - Two distinct paired devices MUST remain 2 separate rows in `mergePhoneDevices` (rogue cannot hide inside victim's row).
    expect({
      spoofRpcOk: spoofRes.body?.ok,
      visiblePhoneRowCount: phones.length,
      victimNameHijacked: phones[0]?.name === "Owner's Work iPhone",
      mergedWaysCount: phones[0]?.ways.length,
    }).toEqual({
      spoofRpcOk: false,
      visiblePhoneRowCount: 2,
      victimNameHijacked: false,
      mergedWaysCount: 1,
    });
  });

  test("R7-F5 [MEDIUM]: paired device names accept raw control characters (CRLF, ANSI escapes, BiDi RLO, NUL)", async () => {
    const { t } = await startUnpinnedDaemon("ctrl-chars");
    const ownerToken = t.daemon.config.ownerToken;
    const tkt = t.daemon.pairingStore.createTicket("phone");

    const hostileName = "iPhone\r\n\x1b[31mFAKE\x1b[0m\u202egnp.exe\x00";
    const exchanged = t.daemon.pairingStore.exchangeTicket(tkt.ticket, hostileName, "phone", undefined, "mob_ctrl_1");
    expect(exchanged.ok).toBe(true);
    if (!exchanged.ok) throw new Error("exchange failed");

    const listed = t.daemon.listPairedDevices().find((d) => d.id === exchanged.deviceId)!;
    const hasControlChars = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(listed.name);

    // Security invariant: device names MUST strip or reject ASCII control chars, ANSI escapes, NUL, and BiDi overrides!
    expect(hasControlChars).toBe(false);
  });

  test("R7-F6 [MEDIUM]: storeOwnerToken regenerates random chromeToken and meshToken when credentials.json is absent, silently diverging from running daemon tokens", async () => {
    const { t, dataDir } = await startUnpinnedDaemon("missing-creds");
    const origChrome = t.daemon.config.chromeToken;
    const origMesh = t.daemon.config.meshToken;
    const credsFile = join(dataDir, "credentials.json");
    expect(existsSync(credsFile)).toBe(true);

    // Simulate `credentials.json` missing (e.g. deleted externally, or daemon started with env tokens).
    unlinkSync(credsFile);

    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_missing_creds" });
    t.daemon.rotateOwnerTokenForLegacySignOut();

    const stored = JSON.parse(readFileSync(credsFile, "utf8")) as {
      ownerToken: string;
      chromeToken: string;
      meshToken: string;
    };

    // Security invariant: rotating ownerToken MUST preserve the running daemon's `chromeToken` and `meshToken`
    // in `credentials.json` (never invent new random tokens that break Ardia and mesh peers on restart)!
    expect({
      chromeTokenPreserved: stored.chromeToken === origChrome,
      meshTokenPreserved: stored.meshToken === origMesh,
    }).toEqual({
      chromeTokenPreserved: true,
      meshTokenPreserved: true,
    });
  });
});

/* ========================================================================== */
/*                     SOUNDNESS PROOFS (DAEMON)                              */
/* ========================================================================== */

describe("Round 7 Daemon — Soundness Proofs (Verified Controls)", () => {
  test("D-Sound 1: HELM_TOKEN-pinned computer ignores old pairings, clears pre-existing legacy rows at startup, and refuses rotation", async () => {
    const work = makeWorkDir("helm-r7-ds1-");
    const dataDir = join(work, "data");
    mkdirSync(dataDir, { recursive: true });

    const preStore = new PairingStore({ dataDir, now: () => Date.now() });
    preStore.recordLegacyFullAccessPhone({ name: "Stale Container Row", clientId: "mob_stale" });
    preStore.close();

    const pinned = "hcp_pinned_container_secret_01";
    const t = await startDaemon({
      config: { podName: "cloud-pod", dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: pinned },
      env: { HOME: work, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0" },
    });
    cleanups.push(() => t.stop());

    expect(t.daemon.listPairedDevices()).toEqual([]);
    const res = await fetch(`${t.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${pinned}`, "x-helm-client-id": "mob_hub_phone" },
      body: JSON.stringify({ id: "mobile-1-1", method: "system.health", params: {} }),
    });
    expect(res.status).toBe(200);
    expect(t.daemon.listPairedDevices()).toEqual([]);
    expect(() => t.daemon.rotateOwnerTokenForLegacySignOut()).toThrow("HELM_TOKEN");
    expect(t.daemon.config.ownerToken).toBe(pinned);
  });

  test("D-Sound 2: paired phone cannot trigger main-key rotation, remove/rename other phones, or call hub.devices.*; cross-origin browser is rejected", async () => {
    const { t } = await startUnpinnedDaemon("phone-scope");
    const ownerToken = t.daemon.config.ownerToken;
    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_legacy" });
    const legacyId = t.daemon.listPairedDevices().find((d) => d.legacyFullAccess)!.id;

    const tktA = t.daemon.pairingStore.createTicket("phone");
    const phoneA = t.daemon.pairingStore.exchangeTicket(tktA.ticket, "Phone A", "phone", undefined, "mob_a");
    const tktB = t.daemon.pairingStore.createTicket("phone");
    const phoneB = t.daemon.pairingStore.exchangeTicket(tktB.ticket, "Phone B", "phone", undefined, "mob_b");
    if (!phoneA.ok || !phoneB.ok) throw new Error("pair failed");

    // Phone A cannot remove legacy pairing (would rotate main key).
    const rLegacy = await t.rpcRaw("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${phoneA.token}` });
    expect(rLegacy.body.ok).toBe(false);
    expect(rLegacy.body.error.code).toBe("forbidden");
    expect(t.daemon.config.ownerToken).toBe(ownerToken);

    // Phone A cannot remove or rename Phone B.
    const rOther = await t.rpcRaw("mesh.devices.remove", { id: phoneB.deviceId }, { authorization: `Bearer ${phoneA.token}` });
    expect(rOther.body.ok).toBe(false);
    expect(rOther.body.error.code).toBe("forbidden");

    const rRename = await t.rpcRaw("mesh.devices.rename", { id: phoneB.deviceId, name: "Hacked" }, { authorization: `Bearer ${phoneA.token}` });
    expect(rRename.body.ok).toBe(false);
    expect(rRename.body.error.code).toBe("forbidden");

    // Phone A cannot call hub.devices.* RPCs.
    for (const method of ["hub.devices.list", "hub.devices.signOut", "hub.devices.rename", "hub.devices.invite"]) {
      const r = await t.rpcRaw(method, { id: "key_1", label: "x" }, { authorization: `Bearer ${phoneA.token}` });
      expect(r.body.ok, method).toBe(false);
      expect(r.body.error.code, method).toBe("forbidden");
    }

    // Cross-origin browser request to /api/rpc is rejected.
    const evilOrigin = await fetch(`${t.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ id: "1", method: "mesh.devices.remove", params: { id: legacyId } }),
    });
    expect(evilOrigin.status).toBe(401);
    expect(t.daemon.config.ownerToken).toBe(ownerToken);
  });

  test("D-Sound 3: after rotation, old ownerToken fails on /api/rpc, /ws, /api/events/android, /mcp (no session); /ws & /ws/desktop close; chromeToken Ardia survives; CLI reads new token", async () => {
    const { t, dataDir } = await startUnpinnedDaemon("post-rot");
    const oldToken = t.daemon.config.ownerToken;
    const chromeToken = t.daemon.config.chromeToken;

    // Open a /ws socket authenticated with oldToken + a /ws/desktop socket + an Ardia chromeToken socket.
    const wsUrl = t.url.replace(/^http/, "ws");
    let ownerWsReady!: () => void;
    const ownerReady = new Promise<void>((r) => (ownerWsReady = r));
    const ownerWsClosed = new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsUrl}/ws?token=${encodeURIComponent(oldToken)}`);
      ws.addEventListener("message", (ev) => {
        if (String(ev.data).includes('"hello"')) ownerWsReady();
      });
      ws.addEventListener("close", (ev) => resolve(ev.code));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
    });
    let desktopReadyResolve!: () => void;
    const desktopReady = new Promise<void>((r) => (desktopReadyResolve = r));
    const desktopClosed = new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsUrl}/ws/desktop`);
      ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "hello", token: oldToken, version: "0.2.28", platform: "macos" })));
      ws.addEventListener("message", (ev) => {
        if (String(ev.data).includes('"ready"')) desktopReadyResolve();
      });
      ws.addEventListener("close", (ev) => resolve(ev.code));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
    });
    let ardiaClosed = false;
    const ardiaReady = new Promise<void>((resolve) => {
      const ws = new WebSocket(`${wsUrl}/ws/chrome-ext`);
      ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "hello", protocolVersion: ARDIA_PROTOCOL_VERSION, extensionVersion: "0.2.28", browser: HELM_ARDIA_BROWSER, token: chromeToken })));
      ws.addEventListener("message", (ev) => {
        if (String(ev.data).includes('"auth_ok"')) resolve();
      });
      ws.addEventListener("close", () => { ardiaClosed = true; });
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
    });
    await Promise.all([ownerReady, desktopReady, ardiaReady]);

    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_post_rot" });
    const legacyId = t.daemon.listPairedDevices().find((d) => d.legacyFullAccess)!.id;
    await t.rpc("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${oldToken}` });
    const newToken = t.daemon.config.ownerToken;
    expect(newToken).not.toBe(oldToken);

    expect(await ownerWsClosed).toBe(4001);
    expect(await desktopClosed).toBe(4007);
    expect(ardiaClosed).toBe(false);

    // Old token rejected on /api/rpc, /api/events/android, /mcp (without session).
    const oldAuth = { authorization: `Bearer ${oldToken}` };
    expect((await fetch(`${t.url}/api/rpc`, { method: "POST", headers: { ...oldAuth, "content-type": "application/json" }, body: JSON.stringify({ id: "1", method: "system.health", params: {} }) })).status).toBe(401);
    expect((await fetch(`${t.url}/api/events/android/commands`, { headers: oldAuth })).status).toBe(401);
    expect((await fetch(`${t.url}/mcp`, { method: "POST", headers: { ...oldAuth, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) })).status).toBe(401);

    // `resolveConfig({ dataDir })` (used by `helm` CLI) immediately sees the rotated token from credentials.json.
    const cliCfg = resolveConfig({ dataDir }, { HOME: dataDir, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0" });
    expect(cliCfg.ownerToken).toBe(newToken);
  });

  test("D-Sound 4: read-only dataDir keeps existing ownerToken intact (never leaves daemon without a working key)", async () => {
    const { t, dataDir } = await startUnpinnedDaemon("ro-dir");
    const oldToken = t.daemon.config.ownerToken;
    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_ro" });

    chmodSync(dataDir, 0o500);
    try {
      expect(() => t.daemon.rotateOwnerTokenForLegacySignOut()).toThrow();
    } finally {
      chmodSync(dataDir, 0o700);
    }

    // Old token STILL works on disk and in memory — computer is never locked out!
    expect(t.daemon.config.ownerToken).toBe(oldToken);
    const health = await t.rpc("system.health", {}, { authorization: `Bearer ${oldToken}` });
    expect(health.ok).toBe(true);
    const stored = JSON.parse(readFileSync(join(dataDir, "credentials.json"), "utf8")) as { ownerToken: string };
    expect(stored.ownerToken).toBe(oldToken);
  });
});
