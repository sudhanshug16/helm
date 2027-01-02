#!/usr/bin/env bun
/**
 * Wire verification for `WS /ws/desktop` + `/api/desktop/status`, `/api/desktop/call`, `/api/desktop/shown`
 * against `helmd-blood --alone`.
 */
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { startHelmd } from "./harness.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

async function nextWsJson(ws: WebSocket, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("WS message timeout")), timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      clearTimeout(t);
      ws.removeEventListener("message", onMsg);
      resolve(JSON.parse(String(ev.data)));
    };
    ws.addEventListener("message", onMsg);
  });
}

async function waitClose(ws: WebSocket, timeoutMs = 4000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("WS close timeout")), timeoutMs);
    ws.addEventListener("close", (ev) => {
      clearTimeout(t);
      resolve({ code: ev.code, reason: ev.reason });
    }, { once: true });
  });
}

async function main() {
  const helmd = await startHelmd({ cmdOverride: [BLOOD_BIN, "--alone"] });
  try {
    const base = helmd.baseUrl;
    const host = new URL(base).host;
    const wsUrl = base.replace(/^http/, "ws");
    const authHeaders = { Authorization: `Bearer ${helmd.ownerToken}` };

    // 1. Disconnected status
    const st0 = await fetch(`${base}/api/desktop/status`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(st0.connected, false);

    // 2. Bad token closes with 4004
    const badWs = new WebSocket(`${wsUrl}/ws/desktop`);
    await new Promise<void>((res, rej) => { badWs.addEventListener("open", () => res(), { once: true }); badWs.addEventListener("error", rej, { once: true }); });
    const badCloseP = waitClose(badWs);
    badWs.send(JSON.stringify({ type: "hello", token: "wrong_token", version: "0.2.29", platform: "darwin" }));
    const badClose = await badCloseP;
    assert.equal(badClose.code, 4004);

    // 3. Valid owner hello -> ready + browser(false)
    const deskWs = new WebSocket(`${wsUrl}/ws/desktop`);
    const frames: any[] = [];
    deskWs.addEventListener("message", (ev) => frames.push(JSON.parse(String(ev.data))));
    await new Promise<void>((res, rej) => { deskWs.addEventListener("open", () => res(), { once: true }); deskWs.addEventListener("error", rej, { once: true }); });
    deskWs.send(JSON.stringify({ type: "hello", token: helmd.ownerToken, version: "0.2.29", platform: "darwin" }));
    const deadline = Date.now() + 3000;
    while (frames.length < 2 && Date.now() < deadline) await Bun.sleep(10);
    assert.equal(frames[0]?.type, "ready");
    assert.equal(frames[1]?.type, "browser");
    assert.equal(frames[1]?.connected, false);

    // 4. Connected status reflects version + platform
    const st1 = await fetch(`${base}/api/desktop/status`, { headers: authHeaders }).then((r) => r.json());
    assert.deepEqual(st1, { connected: true, version: "0.2.29", platform: "darwin" });

    // 5. Security gates on /api/desktop/call: wrong origin -> 403, unknown call -> 400, missing app key -> 403
    const badOrig = await fetch(`${base}/api/desktop/call`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", Origin: "http://evil.example", "x-helm-app-key": "k1" },
      body: JSON.stringify({ method: "app.status", params: {} }),
    });
    assert.equal(badOrig.status, 403);

    const badMethod = await fetch(`${base}/api/desktop/call`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", Origin: `http://${host}`, "x-helm-app-key": "k1" },
      body: JSON.stringify({ method: "shell.exec", params: {} }),
    });
    assert.equal(badMethod.status, 400);

    const noKey = await fetch(`${base}/api/desktop/call`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", Origin: `http://${host}` },
      body: JSON.stringify({ method: "app.status", params: {} }),
    });
    assert.equal(noKey.status, 403);

    // 6. Live call relay over /ws/desktop (< 50 ms roundtrip!)
    const t0 = performance.now();
    const callP = fetch(`${base}/api/desktop/call`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", Origin: `http://${host}`, "x-helm-app-key": "app_key_99" },
      body: JSON.stringify({ method: "app.status", params: {} }),
    });
    const d2 = Date.now() + 3000;
    while (!frames.some((f) => f.type === "call") && Date.now() < d2) await Bun.sleep(5);
    const callFrame = frames.find((f) => f.type === "call");
    assert.ok(callFrame, "expected call frame on /ws/desktop");
    assert.equal(callFrame.method, "app.status");
    assert.equal(callFrame.key, "app_key_99");
    deskWs.send(JSON.stringify({ type: "result", id: callFrame.id, ok: true, result: { alive: true, version: "0.2.29" } }));
    const callResp = await callP;
    const relayMs = Math.round((performance.now() - t0) * 100) / 100;
    assert.equal(callResp.status, 200);
    assert.deepEqual(await callResp.json(), { result: { alive: true, version: "0.2.29" } });

    // 7. Browser plugin subscribes to `desktop` -> desktop gets browser:true; show_chat -> event -> /api/desktop/shown -> shown frame!
    const plugWs = new WebSocket(`${wsUrl}/ws?token=${encodeURIComponent(helmd.ownerToken)}`);
    const plugFrames: any[] = [];
    plugWs.addEventListener("message", (ev) => plugFrames.push(JSON.parse(String(ev.data))));
    await new Promise<void>((res, rej) => { plugWs.addEventListener("open", () => res(), { once: true }); plugWs.addEventListener("error", rej, { once: true }); });
    plugWs.send(JSON.stringify({ kind: "subscribe", topics: ["desktop"] }));
    const d3 = Date.now() + 3000;
    while (!frames.some((f) => f.type === "browser" && f.connected === true) && Date.now() < d3) await Bun.sleep(5);
    assert.ok(frames.some((f) => f.type === "browser" && f.connected === true), "desktop should hear browser:true");

    deskWs.send(JSON.stringify({ type: "show_chat", id: "sh_1", threadId: "thr_01TESTTHREAD00000000000000" }));
    const d3b = Date.now() + 3000;
    while (!plugFrames.some((f) => f.kind === "event" && f.event?.type === "desktop.show_chat") && Date.now() < d3b) await Bun.sleep(5);
    const showEv = plugFrames.find((f) => f.kind === "event" && f.event?.type === "desktop.show_chat")?.event;
    assert.ok(showEv, "expected desktop.show_chat event on /ws");
    assert.equal(showEv.threadId, "thr_01TESTTHREAD00000000000000");
    assert.ok(typeof showEv.requestId === "string" && showEv.requestId.length > 0);

    const shownResp = await fetch(`${base}/api/desktop/shown`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: showEv.requestId }),
    }).then((r) => r.json());
    assert.equal(shownResp.ok, true);
    const d4 = Date.now() + 3000;
    while (!frames.some((f) => f.type === "shown" && f.id === "sh_1") && Date.now() < d4) await Bun.sleep(5);
    assert.ok(frames.some((f) => f.type === "shown" && f.id === "sh_1"), "desktop should receive shown ack");

    // 8. Second desktop socket replaces first (4006)
    const replacedP = waitClose(deskWs);
    const deskWs2 = new WebSocket(`${wsUrl}/ws/desktop`);
    await new Promise<void>((res, rej) => { deskWs2.addEventListener("open", () => res(), { once: true }); deskWs2.addEventListener("error", rej, { once: true }); });
    const ready2P = nextWsJson(deskWs2);
    deskWs2.send(JSON.stringify({ type: "hello", token: helmd.ownerToken, version: "0.2.30", platform: "darwin" }));
    assert.equal((await ready2P).type, "ready");
    assert.equal((await replacedP).code, 4006);

    plugWs.close();
    deskWs2.close();
    await Bun.sleep(50);
    const st2 = await fetch(`${base}/api/desktop/status`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(st2.connected, false);

    console.log(JSON.stringify({ ok: true, desktopWsVerified: true, callRelayMs: relayMs }, null, 2));
  } finally {
    await helmd.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
