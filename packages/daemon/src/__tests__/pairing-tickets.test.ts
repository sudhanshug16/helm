import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonSystemMethods,
  PairExchangeResult,
  parsePairCode,
  parsePhonePairInput,
} from "@helm/protocol";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

async function startPod(name: string, opts: Parameters<typeof startDaemon>[0] = {}) {
  const d = await startDaemon({
    ...opts,
    config: { podName: name, meshToken: undefined, ...opts.config },
  });
  started.push(d);
  return d;
}

async function exchange(baseUrl: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/pair/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => undefined);
  return { status: res.status, headers: res.headers, json };
}

describe("one-time pairing tickets and per-device access tokens", () => {
  test("used twice: phone exchanges once for its own revocable token (never meshToken); second use fails", async () => {
    const d = await startPod("macbook", {
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });

    const created = DaemonSystemMethods["mesh.ticket.create"].output.parse(
      await d.rpc("mesh.ticket.create", { kind: "phone" }),
    );
    expect(created.code.startsWith("helm-pair:")).toBe(true);
    expect(created.uri.startsWith("helm://pair?code=")).toBe(true);
    // Long-lived mesh token is NEVER in the QR/link/code.
    expect(created.code).not.toContain(d.daemon.config.meshToken);
    expect(created.uri).not.toContain(d.daemon.config.meshToken);
    expect(created.code).not.toContain(d.daemon.config.ownerToken);

    const parsed = parsePhonePairInput(created.uri)!;
    expect(parsed.url).toBe(d.url);
    expect(parsed.podName).toBe("macbook");
    expect(parsed.ticket.startsWith("pt_")).toBe(true);

    // Pending before exchange.
    expect(await d.rpc("mesh.ticket.status", { ticketId: created.ticketId })).toMatchObject({
      ticketId: created.ticketId,
      status: "pending",
    });

    // First exchange succeeds and issues a unique per-device token (no meshToken for phones!).
    const first = await exchange(d.url, { ticket: parsed.ticket, deviceName: "Pixel 9", kind: "phone" });
    expect(first.status).toBe(201);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const result = PairExchangeResult.parse(first.json);
    expect(result.token.startsWith("hp_")).toBe(true);
    expect(result.token).not.toBe(d.daemon.config.meshToken);
    expect(result.token).not.toBe(d.daemon.config.ownerToken);
    expect(result.meshToken).toBeUndefined();
    expect(result.deviceName).toBe("Pixel 9");

    // Ticket status now reports the connected device's name.
    expect(await d.rpc("mesh.ticket.status", { ticketId: created.ticketId })).toMatchObject({
      ticketId: created.ticketId,
      status: "used",
      deviceName: "Pixel 9",
      deviceId: result.deviceId,
    });

    // Second exchange with the same ticket fails (410 Gone).
    const second = await exchange(d.url, { ticket: parsed.ticket, deviceName: "Thief Phone", kind: "phone" });
    expect(second.status).toBe(410);
    expect(String((second.json as { error?: string })?.error)).toContain("already used");

    // The phone's own token authenticates RPC & WS calls.
    const authed = await d.rpcRaw("mesh.status", {}, { authorization: `Bearer ${result.token}` });
    expect(authed.status).toBe(200);
    expect(authed.body.ok).toBe(true);

    // Phone appears in Settings › Computers (`mesh.devices.list`).
    const list = DaemonSystemMethods["mesh.devices.list"].output.parse(await d.rpc("mesh.devices.list"));
    expect(list.devices).toContainEqual(expect.objectContaining({ id: result.deviceId, name: "Pixel 9", kind: "phone" }));

    // Open a WebSocket as the paired phone, then remove it in Settings › Computers: WS closes and token returns 401.
    const ws = new WebSocket(`ws://127.0.0.1:${d.daemon.port}/ws?token=${encodeURIComponent(result.token)}`);
    const wsClosed = new Promise<number>((resolve) => { ws.onclose = (ev) => resolve(ev.code); });
    await new Promise<void>((resolve, reject) => {
      ws.onmessage = () => resolve();
      ws.onerror = reject;
    });

    const removed = DaemonSystemMethods["mesh.devices.remove"].output.parse(
      await d.rpc("mesh.devices.remove", { id: result.deviceId }),
    );
    expect(removed.removed).toBe(true);
    expect(removed.devices.find((dev) => dev.id === result.deviceId)).toBeUndefined();
    expect(await wsClosed).toBe(4001);

    const revoked = await d.rpcRaw("mesh.status", {}, { authorization: `Bearer ${result.token}` });
    expect(revoked.status).toBe(401);
  });

  test("expired: tickets older than 10 minutes are rejected", async () => {
    let clockMs = Date.parse("2027-01-02T10:00:00.000Z");
    const d = await startPod("mac-expire", {
      coreOptions: { clock: () => new Date(clockMs) },
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });

    const created = await d.rpc("mesh.ticket.create", { kind: "phone" });
    expect(Date.parse(created.expiresAt) - clockMs).toBe(10 * 60_000);
    const { ticket } = parsePairCode(created.code);

    // Advance past 10 minutes.
    clockMs += 10 * 60_000 + 1_000;
    expect(await d.rpc("mesh.ticket.status", { ticketId: created.ticketId })).toMatchObject({ status: "expired" });

    const res = await exchange(d.url, { ticket, deviceName: "Late Phone", kind: "phone" });
    expect(res.status).toBe(410);
    expect(String((res.json as { error?: string })?.error)).toContain("expired");
  });

  test("guessed: wrong guesses are slowed down progressively and blocked with 429", async () => {
    const d = await startPod("mac-guess", {
      pairingRateLimit: { baseDelayMs: 30, maxDelayMs: 240, maxFailuresPerIp: 4, windowMs: 60_000 },
    });

    const timings: number[] = [];
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const res = await exchange(d.url, { ticket: `pt_wrong_guess_${i}_${"x".repeat(20)}`, deviceName: "Guesser" });
      timings.push(performance.now() - t0);
      statuses.push(res.status);
    }

    // First 3 attempts return 401 with exponentially increasing delay (30ms, 60ms, 120ms); 4th & 5th are 429.
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses[3]).toBe(429);
    expect(statuses[4]).toBe(429);
    // 3rd attempt (120ms backoff) is measurably slower than 1st attempt (30ms backoff).
    expect(timings[2]!).toBeGreaterThanOrEqual(90);
    expect(timings[2]!).toBeGreaterThan(timings[0]!);
  });

  test("cancelled: closing the dialog cancels the ticket so it can never be redeemed", async () => {
    const d = await startPod("mac-cancel", {
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });

    const created = await d.rpc("mesh.ticket.create", { kind: "phone" });
    const { ticket } = parsePairCode(created.code);

    const cancel = DaemonSystemMethods["mesh.ticket.cancel"].output.parse(
      await d.rpc("mesh.ticket.cancel", { ticketId: created.ticketId }),
    );
    expect(cancel).toEqual({ ok: true, cancelled: true });
    expect(await d.rpc("mesh.ticket.status", { ticketId: created.ticketId })).toMatchObject({ status: "cancelled" });

    const res = await exchange(d.url, { ticket, deviceName: "After Close", kind: "phone" });
    expect(res.status).toBe(410);
    expect(String((res.json as { error?: string })?.error)).toContain("cancelled");
  });

  test("two phones at once: atomic single-use guarantees exactly one succeeds and one fails", async () => {
    const d = await startPod("mac-race", {
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });

    const created = await d.rpc("mesh.ticket.create", { kind: "phone" });
    const { ticket } = parsePairCode(created.code);

    const [a, b] = await Promise.all([
      exchange(d.url, { ticket, deviceName: "Pixel 9", kind: "phone" }),
      exchange(d.url, { ticket, deviceName: "iPhone 16", kind: "phone" }),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 410]);

    const winner = a.status === 201 ? a : b;
    const winnerName = PairExchangeResult.parse(winner.json).deviceName;
    const devices = (await d.rpc("mesh.devices.list")).devices as { name: string }[];
    expect(devices.map((x) => x.name)).toEqual([winnerName]);
  });

  test("helmd restarted in between: unused ticket works after restart, used/cancelled stay rejected, and paired token survives", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helmd-pair-restart-"));
    let d = await startPod("mac-restart", {
      config: { dataDir },
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });

    const tUnused = await d.rpc("mesh.ticket.create", { kind: "phone" });
    const tUsed = await d.rpc("mesh.ticket.create", { kind: "phone" });
    const tCancelled = await d.rpc("mesh.ticket.create", { kind: "phone" });

    // Redeem tUsed and cancel tCancelled before restarting helmd.
    const usedRes = await exchange(d.url, { ticket: parsePairCode(tUsed.code).ticket, deviceName: "Pixel 9", kind: "phone" });
    expect(usedRes.status).toBe(201);
    const pixelToken = PairExchangeResult.parse(usedRes.json).token;
    const pixelId = PairExchangeResult.parse(usedRes.json).deviceId;

    await d.rpc("mesh.ticket.cancel", { ticketId: tCancelled.ticketId });
    await d.stop();

    // Restart helmd on the same dataDir.
    d = await startPod("mac-restart", {
      config: { dataDir },
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });

    // Already-used and cancelled tickets stay rejected after restart.
    const replayUsed = await exchange(d.url, { ticket: parsePairCode(tUsed.code).ticket, deviceName: "Replay", kind: "phone" });
    expect(replayUsed.status).toBe(410);
    const replayCancelled = await exchange(d.url, { ticket: parsePairCode(tCancelled.code).ticket, deviceName: "Replay", kind: "phone" });
    expect(replayCancelled.status).toBe(410);

    // Unused ticket still works once after restart.
    const freshAfterRestart = await exchange(d.url, { ticket: parsePairCode(tUnused.code).ticket, deviceName: "iPad", kind: "phone" });
    expect(freshAfterRestart.status).toBe(201);

    // Previously paired Pixel 9 token still authenticates after restart.
    expect((await d.rpcRaw("mesh.status", {}, { authorization: `Bearer ${pixelToken}` })).status).toBe(200);

    // Removing Pixel 9 persists across another restart.
    await d.rpc("mesh.devices.remove", { id: pixelId });
    await d.stop();
    d = await startPod("mac-restart", { config: { dataDir } });
    expect((await d.rpcRaw("mesh.status", {}, { authorization: `Bearer ${pixelToken}` })).status).toBe(401);
  });

  test("phone ticket refuses computer exchange so a phone QR can never leak meshToken", async () => {
    const d = await startPod("mac-kind", {
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });
    const phoneTicket = await d.rpc("mesh.ticket.create", { kind: "phone" });
    const res = await exchange(d.url, { ticket: parsePairCode(phoneTicket.code).ticket, deviceName: "Sneaky Laptop", kind: "computer" });
    expect(res.status).toBe(403);
    expect((res.json as { meshToken?: string })?.meshToken).toBeUndefined();
  });

  test("v0.2.25 compatibility: a phone and a computer already holding the mesh token stay connected without pairing again", async () => {
    const sharedMeshToken = "hmt_legacy_v0225_mesh_token_kept_across_upgrade_123456";
    const host = await startPod("mac-upgraded", {
      config: { meshToken: sharedMeshToken },
    });
    const peer = await startPod("linux-upgraded", {
      config: { meshToken: sharedMeshToken },
    });

    // 1. Phone paired under v0.2.25 holds only `sharedMeshToken` (no per-device `hp_` token):
    //    both HTTP RPC and WebSocket still authenticate seamlessly.
    const phoneRpc = await host.rpcRaw("mesh.status", {}, { authorization: `Bearer ${sharedMeshToken}` });
    expect(phoneRpc.status).toBe(200);
    expect(phoneRpc.body.ok).toBe(true);

    const ws = new WebSocket(`ws://127.0.0.1:${host.daemon.port}/ws?token=${encodeURIComponent(sharedMeshToken)}`);
    const firstMsg = await new Promise<string>((resolve, reject) => {
      ws.onmessage = (ev) => resolve(String(ev.data));
      ws.onerror = reject;
    });
    expect(firstMsg).toContain("hello");
    ws.close();

    // 2. Computer paired under v0.2.25 already has `sharedMeshToken` and the peer URL saved:
    //    real computer-to-computer mesh sync (signed heartbeat + op pull/push) and cross-pod RPC
    //    keep working after the update without re-pairing.
    const createdTask = await host.rpc("tasks.create", { title: "Paired under v0.2.25" });
    const createdId = createdTask.task?.id ?? createdTask.id;
    const added = await peer.rpc("mesh.add_peer", { url: host.url });
    expect(added).toBeDefined();
    let found = false;
    for (let i = 0; i < 30; i++) {
      const peerTasks = await peer.rpc("tasks.list", {});
      if (peerTasks.items.some((t: { id: string; title: string }) => t.id === createdId || t.title === "Paired under v0.2.25")) {
        found = true;
        break;
      }
      await Bun.sleep(25);
    }
    expect(found).toBe(true);
    const peerRpc = await peer.rpcRaw("mesh.status", {}, { authorization: `Bearer ${sharedMeshToken}` });
    expect(peerRpc.status).toBe(200);
    expect(peerRpc.body.ok).toBe(true);
  });
});
