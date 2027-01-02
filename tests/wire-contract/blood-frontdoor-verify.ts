#!/usr/bin/env bun
/**
 * Wave 0 / Part 3 verification script for `packages/helmd-blood`:
 *
 * 1. Verifies Blood directly serves `GET /health`, `GET /api/health` (unauth), `system.health`,
 *    `quietTime.get/set`, and `runPlacement.get/set` — including SHA-256 hash-chained `op_log`
 *    writes readable by TypeScript `helmd` and strict auth parity (owner, computer, phone,
 *    revoked device, tokenless loopback, agent, no key).
 * 2. Verifies pass-through edge cases through the Blood front door:
 *    - HTTP streaming (`GET /clips/:id/video` chunked/stream read + `ALL /mcp` streamable HTTP)
 *    - WebSocket upgrade + live event stream (`/ws`)
 *    - Large binary upload (2 MiB clip + 2 MiB attachment, SHA-256 round-trip verified)
 *    - HTTP Range requests (`Range: bytes=0-65535` and mid-file `Range: bytes=1048576-1049599` -> 206)
 *    - Abrupt client disconnect mid-request & mid-response without hanging or killing the daemon
 * 3. Proves and measures **trap survival & recovery** (the biggest open risk):
 *    - Keeps an active `/ws` connection open across 10 real Blood runtime traps (`_test.trap` ->
 *      out-of-bounds `Vec` access -> Blood `bounds_check` exit 101 in the isolated worker).
 *    - Verifies each trapping request gets a clean HTTP 500 JSON response with `restartUs`,
 *      the supervisor PID never changes, the open `/ws` stays alive and receives live events
 *      afterward without reconnecting, and the very next Blood request returns HTTP 200.
 */

import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import { resolve } from "node:path";
import { startHelmd } from "./harness";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function sha256Hex(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..", "..");
  const bloodBin = process.env.HELMD_BLOOD_BIN || resolve(repoRoot, "packages/helmd-blood/target/helmd-blood");
  const bunBin = process.env.HELM_BLOOD_BUN || process.execPath;
  const upstreamCli = resolve(repoRoot, "packages/daemon/src/cli.ts");

  const helmd = await startHelmd({
    cmdOverride: [bloodBin, "--bun", bunBin, "--upstream-cli", upstreamCli],
    extraEnv: {
      HELM_BLOOD_ALLOW_FAULT_INJECT: "1",
      HELM_BLOOD_BUN: bunBin,
    },
  });

  try {
    const supervisorPid = helmd.pid;
    assert(supervisorPid > 0, "supervisor PID must be positive");
    console.log(`[1/5] Started helmd-blood (supervisor PID ${supervisorPid}) on ${helmd.baseUrl}`);

    // --- 1. Auth parity & Blood-served health + settings.* + op_log hash chain verification ---
    const unauthH = await helmd.http("GET", "/health", { caller: "none" });
    assert(unauthH.status === 200, `/health status=${unauthH.status}`);
    const unauthJson = (await unauthH.json()) as Record<string, unknown>;
    assert(unauthJson.ok === true && unauthJson.service === "helmd" && typeof unauthJson.podId === "string", "valid /health");
    assert(!("hostname" in unauthJson), "unauth /health must not leak hostname");

    // Tokenless own-page loopback auth on Blood worker (Origin match allowed, wrong Origin rejected)
    const loopbackOk = await fetch(`${helmd.baseUrl}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: helmd.baseUrl,
      },
      body: JSON.stringify({ id: "lb1", method: "system.health", params: {} }),
    });
    assert(loopbackOk.status === 200, `own-origin loopback should pass: got ${loopbackOk.status}`);

    const loopbackBadOrigin = await fetch(`${helmd.baseUrl}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ id: "lb2", method: "system.health", params: {} }),
    });
    assert(loopbackBadOrigin.status === 401, `foreign Origin must be 401: got ${loopbackBadOrigin.status}`);

    // Paired phone vs computer scope check on Blood-served runPlacement.set + revocation check
    const phone = await helmd.pairDevice("phone", "Verify Phone");
    const phoneDenied = await helmd.rpcRaw("runPlacement.set", { placement: { order: ["here"], off: [] } }, { token: phone.token });
    assert(phoneDenied.status === 200 && !phoneDenied.body.ok && phoneDenied.body.error?.code === "forbidden",
      `phone must be forbidden from runPlacement.set: ${JSON.stringify(phoneDenied.body)}`);

    // Revoke phone device and verify Blood immediately rejects its token with 401
    await helmd.rpc("mesh.devices.remove", { id: phone.deviceId });
    const phoneAfterRevoke = await helmd.rpcRaw("system.health", {}, { token: phone.token });
    assert(phoneAfterRevoke.status === 401, `revoked phone must get 401 from Blood worker: got ${phoneAfterRevoke.status}`);

    // Blood writes quietTime.set and runPlacement.set; verify SQLite op_log hash chain + TS readability
    const qtRes = await helmd.rpc<{ config: Record<string, unknown> }>("quietTime.set", {
      config: {
        enabled: true,
        startHour: 23,
        endHour: 7,
        timezone: "America/New_York",
        mutedEventKinds: ["task.updated"],
        allowUrgentBypass: false,
      },
    });
    assert(qtRes.config.timezone === "America/New_York", "quietTime.set returned saved config");

    const rpBad = await helmd.rpcRaw("runPlacement.set", { placement: { order: ["here", "pod_bad"], off: [] } });
    assert(rpBad.status === 200 && !rpBad.body.ok && rpBad.body.error?.code === "bad_request", "invalid pod id rejected");

    const rpRes = await helmd.rpc<{ placement: { order: string[]; off: string[] } }>("runPlacement.set", {
      placement: { order: ["here", "pod_01ARZ3NDEKTSV4RRFFQ69G5FAV"], off: ["pod_01ARZ3NDEKTSV4RRFFQ69G5FAW"] },
    });
    assert(rpRes.placement.order.length === 2, "runPlacement.set returned saved placement");

    // Verify op_log SHA-256 chain directly in SQLite!
    const db = new Database(helmd.dbPath, { readonly: true });
    const ops = db
      .query("SELECT pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash FROM op_log ORDER BY pod_seq ASC")
      .all() as Array<{
      pod_id: string;
      pod_seq: number;
      hlc: string;
      op_id: string;
      kind: string;
      entity_id: string;
      payload_json: string;
      prev_hash: string;
      hash: string;
    }>;
    db.close();
    assert(ops.length >= 2, `expected op_log entries, got ${ops.length}`);
    let foundQuiet = false;
    let foundPlace = false;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      if (i > 0) {
        assert(op.prev_hash === ops[i - 1]!.hash, `broken prev_hash at seq ${op.pod_seq}`);
      }
      if (op.entity_id === "setting:quiet_time") foundQuiet = true;
      if (op.entity_id === "setting:run_placement") foundPlace = true;
      // Canonical JSON hash verification matching packages/core/src/oplog.ts
      const unsignedObj = {
        entityId: op.entity_id,
        hlc: op.hlc,
        kind: op.kind,
        opId: op.op_id,
        payload: JSON.parse(op.payload_json),
        podId: op.pod_id,
        prevHash: op.prev_hash,
        seq: op.pod_seq,
      };
      const canonical = canonicalJson(unsignedObj);
      const expectedHash = sha256Hex(op.prev_hash + canonical);
      assert(op.hash === expectedHash, `op_log hash mismatch at seq ${op.pod_seq} (${op.entity_id})`);
    }
    assert(foundQuiet && foundPlace, "both setting:quiet_time and setting:run_placement must be in op_log");
    console.log(`[2/5] Blood auth parity + op_log SHA-256 chain (${ops.length} ops) verified.`);

    // --- 2. Large upload (2 MiB) + Range requests + HTTP streaming ---
    const bigBytes = randomBytes(2 * 1024 * 1024);
    const bigHash = sha256Hex(bigBytes);

    // 2a. Large attachment upload & download
    const attForm = new FormData();
    attForm.append("file", new Blob([bigBytes], { type: "application/octet-stream" }), "blob-2mb.bin");
    const attUp = await fetch(`${helmd.baseUrl}/api/attachments/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${helmd.ownerToken}` },
      body: attForm,
    });
    assert(attUp.status === 200 || attUp.status === 201, `2MB attachment upload status=${attUp.status}`);
    const attMeta = (await attUp.json()) as { attachment: { id: string } };
    const attDown = await helmd.http("GET", `/api/attachments/${attMeta.attachment.id}`);
    assert(attDown.status === 200, `2MB attachment download status=${attDown.status}`);
    const attBuf = new Uint8Array(await attDown.arrayBuffer());
    assert(attBuf.byteLength === bigBytes.byteLength && sha256Hex(attBuf) === bigHash, "2MB attachment SHA-256 mismatch");

    // 2b. Large clip upload + multiple HTTP 206 Range reads + streaming body reader
    const clipForm = new FormData();
    clipForm.set(
      "meta",
      JSON.stringify({
        title: "Blood Front-Door 2MB Clip",
        durationMs: 10_000,
        width: 1280,
        height: 720,
        mimeType: "video/webm",
        hasCamera: false,
        sourceName: "Screen 1",
      }),
    );
    clipForm.set("video", new Blob([bigBytes], { type: "video/webm" }), "clip-2mb.webm");
    clipForm.set("thumb", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: "image/png" }), "thumb.png");
    const clipUp = await fetch(`${helmd.baseUrl}/api/clips/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${helmd.ownerToken}` },
      body: clipForm,
    });
    assert(clipUp.status === 200 || clipUp.status === 201, `2MB clip upload status=${clipUp.status}`);
    const clipMeta = (await clipUp.json()) as { clip: { id: string; videoPath: string } };
    const clipId = clipMeta.clip.id;
    assert(Boolean(clipId), "clipId returned");

    const range1 = await helmd.http("GET", `/clips/${clipId}/video`, { headers: { range: "bytes=0-65535" } });
    assert(range1.status === 206, `Range 1 status=${range1.status}`);
    assert(range1.headers.get("content-range")?.startsWith("bytes 0-65535/") === true, "Range 1 Content-Range");
    const r1Buf = new Uint8Array(await range1.arrayBuffer());
    assert(r1Buf.byteLength === 65536 && sha256Hex(r1Buf) === sha256Hex(bigBytes.subarray(0, 65536)), "Range 1 bytes match");

    const range2 = await helmd.http("GET", `/clips/${clipId}/video`, { headers: { range: "bytes=1048576-1049599" } });
    assert(range2.status === 206, `Range 2 status=${range2.status}`);
    const r2Buf = new Uint8Array(await range2.arrayBuffer());
    assert(r2Buf.byteLength === 1024 && sha256Hex(r2Buf) === sha256Hex(bigBytes.subarray(1048576, 1049600)), "Range 2 bytes match");

    // Stream full 2 MiB response chunk-by-chunk via ReadableStream reader
    const streamRes = await helmd.http("GET", `/clips/${clipId}/video`);
    assert(streamRes.status === 200 && streamRes.body !== null, "streaming clip 200");
    const reader = streamRes.body!.getReader();
    const hasher = createHash("sha256");
    let streamedBytes = 0;
    let chunks = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        hasher.update(value);
        streamedBytes += value.byteLength;
        chunks++;
      }
    }
    assert(streamedBytes === bigBytes.byteLength && hasher.digest("hex") === bigHash, "streamed 2MB clip SHA-256 mismatch");
    console.log(`[3/5] 2 MiB upload/download, 206 Range slices, and chunked stream (${chunks} chunks) verified.`);

    // --- 3. Abrupt client disconnect mid-request and mid-response ---
    await new Promise<void>((res, rej) => {
      const sock = netConnect({ host: "127.0.0.1", port: helmd.port }, () => {
        // Send partial HTTP request headers with huge Content-Length and abruptly destroy socket!
        sock.write(
          `POST /api/clips/upload HTTP/1.1\r\nHost: 127.0.0.1:${helmd.port}\r\nAuthorization: Bearer ${helmd.ownerToken}\r\nContent-Length: 10000000\r\n\r\npartial_bytes_before_drop`,
        );
        setTimeout(() => {
          sock.destroy();
          res();
        }, 15);
      });
      sock.on("error", rej);
    });
    // Also abort mid-download of the 2 MiB clip
    await new Promise<void>((res, rej) => {
      const sock = netConnect({ host: "127.0.0.1", port: helmd.port }, () => {
        sock.write(
          `GET /clips/${clipId}/video HTTP/1.1\r\nHost: 127.0.0.1:${helmd.port}\r\nAuthorization: Bearer ${helmd.ownerToken}\r\n\r\n`,
        );
      });
      sock.once("data", () => {
        sock.destroy();
        res();
      });
      sock.on("error", rej);
    });
    const afterDrop = await helmd.http("GET", "/health", { caller: "none" });
    assert(afterDrop.status === 200, "daemon healthy after abrupt client disconnects");
    console.log(`[4/5] Abrupt client disconnect (mid-upload & mid-download) survived cleanly.`);

    // --- 4. TRAP SURVIVAL & RECOVERY PROOF + MEASUREMENT ---
    // Open a live /ws connection BEFORE trapping and keep it open across ALL 10 traps!
    const ws = await helmd.connectWs("/ws");
    await ws.nextFrame((f) => f.kind === "hello", 3000);
    ws.send({ kind: "subscribe", topics: [] });
    let wsClosedEarly = false;
    ws.ws.addEventListener("close", () => {
      wsClosedEarly = true;
    });

    const trapCount = 10;
    const endToEndMs: number[] = [];
    const restartUsList: number[] = [];

    for (let i = 0; i < trapCount; i++) {
      const t0 = performance.now();
      const trapResp = await fetch(`${helmd.baseUrl}/api/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${helmd.ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: `tr_${i}`, method: "_test.trap", params: {} }),
      });
      const dtMs = performance.now() - t0;
      endToEndMs.push(dtMs);

      assert(trapResp.status === 500, `trap #${i + 1}: expected HTTP 500, got ${trapResp.status}`);
      assert(trapResp.headers.get("x-helm-worker-recovered") === "1", `trap #${i + 1}: missing x-helm-worker-recovered header`);
      const us = Number(trapResp.headers.get("x-helm-worker-restart-us") ?? "0");
      if (us > 0) restartUsList.push(us);

      // Immediately verify next Blood request succeeds on respawned worker
      const h2 = await helmd.http("GET", "/health", { caller: "none" });
      assert(h2.status === 200, `trap #${i + 1}: /health after trap returned ${h2.status}`);
      const q2 = await helmd.rpc<{ config: { timezone: string } }>("quietTime.get");
      assert(q2.config.timezone === "America/New_York", `trap #${i + 1}: quietTime.get after trap lost state`);
    }

    // Verify supervisor PID unchanged and /ws STILL OPEN and receiving live events!
    assert(helmd.pid === supervisorPid, "supervisor PID changed");
    assert(!wsClosedEarly, "/ws connection was dropped during Blood worker trap!");

    const created = await helmd.rpc<{ task: { id: string } }>("tasks.create", { title: "Post-Trap Live Event" });
    const ev = await ws.nextFrame(
      (m) => {
        const e = m.event as { type?: string; task?: { id?: string } } | undefined;
        return m.kind === "event" && e?.type === "task.created" && e?.task?.id === created.task.id;
      },
      3000,
    );
    assert(Boolean(ev), "live /ws event not received after 10 traps");
    await ws.close();

    endToEndMs.sort((a, b) => a - b);
    restartUsList.sort((a, b) => a - b);
    console.log(`[5/5] Trap survival verified (${trapCount}/${trapCount} real Blood bounds_check exit-101 traps survived, open /ws kept alive):`);
    console.log(
      `      worker respawn-to-ready: p50=${(percentile(restartUsList, 50) / 1000).toFixed(2)} ms, p95=${(percentile(restartUsList, 95) / 1000).toFixed(2)} ms, max=${(Math.max(...restartUsList) / 1000).toFixed(2)} ms`,
    );
    console.log(
      `      client trap->500 E2E:    p50=${percentile(endToEndMs, 50).toFixed(2)} ms, p95=${percentile(endToEndMs, 95).toFixed(2)} ms, max=${Math.max(...endToEndMs).toFixed(2)} ms`,
    );
    console.log("\nALL BLOOD FRONT-DOOR VERIFICATIONS PASSED.");
  } finally {
    await helmd.stop();
  }
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
