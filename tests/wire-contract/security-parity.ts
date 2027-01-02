#!/usr/bin/env bun
/**
 * Round 2 Pillar 4: Wire-Facing Security Parity Suite against `helmd-blood --alone`.
 * Ports the wire-facing attack tests from `packages/daemon/src/__tests__/security-review-{2..10}*.test.ts`
 * and runs EVERY attack directly over HTTP/WS against `helmd-blood --alone`.
 * Any failure is a real security fault to fix!
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");

let failed = 0;
let passed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS: ${name}`);
  } else {
    failed++;
    const msg = `${name}${detail ? ` — ${detail}` : ""}`;
    failures.push(msg);
    console.error(`  FAIL: ${msg}`);
  }
}

async function getFreePort(): Promise<number> {
  const s = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function startBlood(home: string, port: number, extraEnv: Record<string, string> = {}) {
  const dataDir = join(home, ".helm");
  const proc = spawn(
    BLOOD_BIN,
    ["--alone", "--port", String(port), "--data-dir", dataDir],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        USERPROFILE: home,
        TMPDIR: process.env.TMPDIR || tmpdir(),
        TEMP: process.env.TEMP || tmpdir(),
        TMP: process.env.TMP || tmpdir(),
        HELM_DATA_DIR: dataDir,
        HELM_TAILSCALE: "0",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  proc.stderr?.on("data", (d) => { stderr += String(d); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return { proc, base, dataDir, getStderr: () => stderr };
    } catch {}
    await Bun.sleep(50);
  }
  proc.kill("SIGKILL");
  throw new Error(`helmd-blood did not start: ${stderr}`);
}

async function rpc(base: string, token: string, method: string, params: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}) {
  const r = await fetch(`${base}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders },
    body: JSON.stringify({ id: "sec", method, params }),
  });
  let body: any = null;
  try { body = await r.json(); } catch {}
  return { status: r.status, body };
}

async function rawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolveReq, rejectReq) => {
    let acc = "";
    const timer = setTimeout(() => resolveReq(acc), 1500);
    Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(s) { s.write(rawRequest); },
        data(s, d) {
          acc += Buffer.from(d).toString("utf8");
          if (acc.includes("\r\n\r\n")) {
            clearTimeout(timer);
            s.end();
            resolveReq(acc);
          }
        },
        close() { clearTimeout(timer); resolveReq(acc); },
        error(_, e) { clearTimeout(timer); rejectReq(e); },
      },
    }).catch(rejectReq);
  });
}

async function main() {
  const home = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-sec-parity-"));
  const port = await getFreePort();
  // Note: Do NOT pin HELM_TOKEN so credentials.json rotation (R7) can also be tested!
  const daemon = await startBlood(home, port);

  // Read generated credentials.json for initial owner token
  const credsPath = join(daemon.dataDir, "credentials.json");
  const creds = JSON.parse(await Bun.file(credsPath).text());
  const ownerToken: string = creds.ownerToken;
  const meshToken: string = creds.meshToken;

  const mockHub = Bun.serve({
    port: 0,
    fetch: () => Response.json({ models: [] }),
  });

  try {
    console.log("=== Pillar 4: Wire-Facing Security Parity (`security-review-{2..10}`) ===");

    // --- R3-Local: Origin & Unauthenticated access ---
    const noAuthRpc = await rpc(daemon.base, "", "system.health", {});
    check("R3-Local: unauthenticated /api/rpc rejected (401)", noAuthRpc.status === 401, `status=${noAuthRpc.status}`);
    const evilOriginRpcNoAuth = await rpc(daemon.base, "", "system.health", {}, { origin: "https://evil.example" });
    check("R3-Local/R7: cross-origin browser request to /api/rpc rejected (401)", evilOriginRpcNoAuth.status === 401, `status=${evilOriginRpcNoAuth.status}`);
    const evilOriginMcp = await fetch(`${daemon.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}`, origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    check("R3-Local: hostile Origin rejected on /mcp even with Bearer (403)", evilOriginMcp.status === 403, `status=${evilOriginMcp.status}`);

    // --- R3 / R4 / R7 / R10-Sound 4: Pairing exchange CSRF/replay & Phone scope isolation ---
    const pairCreate = await rpc(daemon.base, ownerToken, "mesh.ticket.create", { kind: "phone" });
    const pairCode: string = pairCreate.body?.result?.code ?? "";
    let ticket = pairCreate.body?.result?.ticket ?? "";
    if (!ticket && pairCode.startsWith("helm-pair:")) {
      const payload = JSON.parse(Buffer.from(pairCode.slice("helm-pair:".length), "base64url").toString("utf8"));
      ticket = payload.ticket ?? "";
    }
    check("R3: mesh.ticket.create yields a ticket", ticket.length > 10, JSON.stringify(pairCreate.body));

    // Wrong Content-Type CSRF check
    const badCtExch = await fetch(`${daemon.base}/api/pair/exchange`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ ticket, name: "Attacker" }),
    });
    check("R3: /api/pair/exchange rejects text/plain CSRF Content-Type", badCtExch.status === 400 || badCtExch.status === 415, `status=${badCtExch.status}`);

    // Hostile Origin on pairing exchange
    const evilOriginExch = await fetch(`${daemon.base}/api/pair/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ ticket, name: "Attacker" }),
    });
    check("R3: /api/pair/exchange rejects hostile Origin", evilOriginExch.status === 403 || evilOriginExch.status === 401, `status=${evilOriginExch.status}`);

    // Legitimate pairing exchange -> get phoneToken
    const okExch = await fetch(`${daemon.base}/api/pair/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket, name: "My Phone", clientId: "phone-client-1" }),
    });
    const okExchJson = (await okExch.json()) as any;
    const phoneToken: string = okExchJson.token ?? okExchJson.deviceToken ?? "";
    check("R3: valid /api/pair/exchange issues phone token", (okExch.status === 200 || okExch.status === 201) && phoneToken.startsWith("hp_"), JSON.stringify(okExchJson));

    // Replay same ticket -> MUST fail!
    const replayExch = await fetch(`${daemon.base}/api/pair/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket, name: "Replay Phone" }),
    });
    check("R3: replaying one-time pairing ticket is rejected", replayExch.status === 410 || replayExch.status === 401 || replayExch.status === 400, `status=${replayExch.status}`);

    // Phone scope denials (R3, R4, R7, R10-Sound 4)
    const phoneDeniedMethods = [
      "mesh.ticket.create",
      "mesh.add_peer",
      "mesh.remove_peer",
      "cli.run",
      "mcp.servers.register",
      "antigravity.proxy.issue_grant",
      "browser.pairing",
      "hub.devices.list",
      "hub.devices.signOut",
    ];
    for (const m of phoneDeniedMethods) {
      const r = await rpc(daemon.base, phoneToken, m, {});
      const denied = r.status === 403 || r.body?.error?.code === "forbidden";
      check(`R3/R7/R10: phone denied ${m}`, denied, `status=${r.status} body=${JSON.stringify(r.body)}`);
    }
    // Phone CANNOT hit /mcp or /api/clips/upload
    const phoneMcp = await fetch(`${daemon.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${phoneToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    check("R3/R4: phone rejected on /mcp (403)", phoneMcp.status === 403, `status=${phoneMcp.status}`);
    const phoneClip = await fetch(`${daemon.base}/api/clips/upload`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", authorization: `Bearer ${phoneToken}` },
      body: "abc",
    });
    check("R4: phone rejected on /api/clips/upload (403)", phoneClip.status === 403, `status=${phoneClip.status}`);
    // Phone CAN still read health & list threads
    const phoneOk = await rpc(daemon.base, phoneToken, "threads.list", {});
    check("R3: phone keeps allowed read access (threads.list)", phoneOk.status === 200);

    // --- R6 / R9 / R10 Antigravity Proxy Attacks ---
    const realHubKey = "hub_super_secret_key_for_sec_test";
    await rpc(daemon.base, ownerToken, "hub.configure", { url: `http://127.0.0.1:${mockHub.port}`, apiKey: realHubKey, enabled: true });
    const gRes = await rpc(daemon.base, ownerToken, "antigravity.proxy.issue_grant", {});
    const grant: string = gRes.body?.result?.grant ?? "";
    check("R6: issued Antigravity proxy grant", grant.startsWith("agp_"), JSON.stringify(gRes.body));

    // F11 / S-4: Bare prefix rejected
    const bare1 = await fetch(`${daemon.base}/api/internal/antigravity-proxy`, { headers: { "x-goog-api-key": grant } });
    const bare2 = await fetch(`${daemon.base}/api/internal/antigravity-proxy/`, { headers: { "x-goog-api-key": grant } });
    check("R6-F11/R9-S4: bare Antigravity proxy prefix rejected (403)", bare1.status === 403 && bare2.status === 403, `s1=${bare1.status} s2=${bare2.status}`);

    // F9: Hostile Origin, Cookie, X-Forwarded-For, Sec-Fetch-Site: cross-site, wrong Host port
    const agOrigin = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, { headers: { "x-goog-api-key": grant, origin: "http://localhost:3000" } });
    const agCookie = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, { headers: { "x-goog-api-key": grant, cookie: "sid=1" } });
    const agXff = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, { headers: { "x-goog-api-key": grant, "x-forwarded-for": "1.2.3.4" } });
    const agSfs = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, { headers: { "x-goog-api-key": grant, "sec-fetch-site": "cross-site" } });
    const agBadHostRaw = await rawHttp(port, `GET /api/internal/antigravity-proxy/v1beta/models HTTP/1.1\r\nHost: 127.0.0.1:9999\r\nx-goog-api-key: ${grant}\r\nConnection: close\r\n\r\n`);
    const agRebindRaw = await rawHttp(port, `GET /api/internal/antigravity-proxy/v1beta/models HTTP/1.1\r\nHost: evil.attacker.test:${port}\r\nx-goog-api-key: ${grant}\r\nConnection: close\r\n\r\n`);
    check("R6-F9: Antigravity proxy rejects Origin, Cookie, XFF, cross-site Sec-Fetch-Site", agOrigin.status === 403 && agCookie.status === 403 && agXff.status === 403 && agSfs.status === 403, `o=${agOrigin.status} c=${agCookie.status} x=${agXff.status} s=${agSfs.status}`);
    check("R6-F9: Antigravity proxy rejects wrong Host port & DNS-rebinding Host", agBadHostRaw.includes("403") && agRebindRaw.includes("403"), `badPort=${agBadHostRaw.slice(0, 40)} rebind=${agRebindRaw.slice(0, 40)}`);

    // Path traversal, encoded slash, disallowed route, disallowed action, bad query
    const agTrav = await rawHttp(port, `GET /api/internal/antigravity-proxy/v1beta/models/../../secrets HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nx-goog-api-key: ${grant}\r\nConnection: close\r\n\r\n`);
    const agPct = await rawHttp(port, `GET /api/internal/antigravity-proxy/v1beta/models/foo%2fbar HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nx-goog-api-key: ${grant}\r\nConnection: close\r\n\r\n`);
    const agDisPath = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/files`, { headers: { "x-goog-api-key": grant } });
    const agDisAct = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models/gemini-2.5-pro:deleteModel`, { method: "POST", headers: { "x-goog-api-key": grant }, body: "{}" });
    const agBadQ = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models?foo=bar`, { headers: { "x-goog-api-key": grant } });
    const agBadAlt = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=json`, { method: "POST", headers: { "x-goog-api-key": grant }, body: "{}" });
    check("R6: Antigravity proxy rejects traversal, %2f, non-allowlisted paths/actions, unknown query params",
      agTrav.includes("403") && (agPct.includes("403") || agPct.includes("400")) && agDisPath.status === 403 && agDisAct.status === 403 && agBadQ.status === 400 && agBadAlt.status === 400,
      `trav=${agTrav.slice(0, 20)} pct=${agPct.slice(0, 20)} path=${agDisPath.status} act=${agDisAct.status} q=${agBadQ.status} alt=${agBadAlt.status}`);

    // B-Sound 1: Antigravity proxy grant MUST NOT authenticate ANY other helmd route!
    const grantOnRpc = await rpc(daemon.base, grant, "system.health", {});
    const grantOnMcp = await fetch(`${daemon.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${grant}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const grantOnMesh = await fetch(`${daemon.base}/api/mesh/status`, { headers: { authorization: `Bearer ${grant}` } });
    check("R6-B-Sound-1: Antigravity grant rejected on /rpc, /mcp, /api/mesh/*", grantOnRpc.status === 401 && grantOnMcp.status === 401 && grantOnMesh.status === 401, `rpc=${grantOnRpc.status} mcp=${grantOnMcp.status} mesh=${grantOnMesh.status}`);

    // --- R2 / Self-Config Inline Secret Rejection & Redaction ---
    const inlineMcp = await rpc(daemon.base, ownerToken, "tools.call", {
      name: "helm_mcp_server_upsert",
      arguments: { id: "bad-srv", transport: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer sk-ant-inline_secret_123456" } },
    });
    const inlineMcpErr = inlineMcp.body?.result?.error ?? inlineMcp.body?.error?.message ?? "";
    check("R2/Self-Config: helm_mcp_server_upsert rejects inline token (requires secret: ref)", inlineMcpErr.includes("helm_request_secret"), JSON.stringify(inlineMcp.body));

    const badLink = await rpc(daemon.base, ownerToken, "tools.call", {
      name: "helm_chat_link_attach",
      arguments: { threadId: "thr_x", url: "javascript:alert(1)" },
    });
    const badLinkErr = badLink.body?.result?.error ?? badLink.body?.error?.message ?? "";
    check("Chat links reject javascript: XSS URI scheme", badLinkErr.includes("forbidden"), JSON.stringify(badLink.body));

    // Debug chat redaction
    const dbgThr = await rpc(daemon.base, ownerToken, "threads.create", { title: "Redaction Test" });
    const dbgTid = dbgThr.body.result.thread.id;
    await rpc(daemon.base, ownerToken, "threads.send", { threadId: dbgTid, content: "Leaked key sk-ant-api03-SECRET99999 here", wake: false });
    const dbgOut = await rpc(daemon.base, ownerToken, "tools.call", { name: "helm_debug_chat", arguments: { ref: dbgTid } });
    const dbgStr = JSON.stringify(dbgOut.body?.result?.output ?? {});
    check("R2: helm_debug_chat redacts inline API tokens", dbgStr.includes("[redacted]") && !dbgStr.includes("SECRET99999"), dbgStr);

    // --- R6-F1/F2 & R9-S1: Least-Privilege Stand-In Routing ---
    const siDirect = await rpc(daemon.base, ownerToken, "agents.stand_in", {
      modelConfig: { provider: "anthropic", model: "claude-sonnet-4-6" },
    });
    const siDirectOrder: string[] = siDirect.body?.result?.candidates ?? [];
    check("R6-F1: Direct-API stand-in never escalates to local ACP CLI", siDirectOrder.length > 0 && siDirectOrder.every((k) => k.startsWith("api:")), JSON.stringify(siDirect.body));

    const siCustom = await rpc(daemon.base, ownerToken, "agents.stand_in", {
      modelConfig: { provider: "openai-compatible", model: "local-llama", baseUrl: "http://127.0.0.1:11434/v1" },
    });
    check("R6-F2: openai-compatible / custom baseUrl forbids cloud stand-ins", siCustom.body?.result?.allowsStandIn === false && (siCustom.body?.result?.candidates ?? []).length === 0, JSON.stringify(siCustom.body));

    // --- R7-D-Sound-3: Live Owner Token Rotation Immediately Rejects Old Token ---
    const newOwnerToken = "rotated_owner_token_9876543210fedcba";
    writeFileSync(credsPath, JSON.stringify({ ...creds, ownerToken: newOwnerToken }), { mode: 0o600 });
    const oldOnRpc = await rpc(daemon.base, ownerToken, "system.health", {});
    const oldOnMcp = await fetch(`${daemon.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const newOnRpc = await rpc(daemon.base, newOwnerToken, "system.health", {});
    check("R7-D-Sound-3: rotated ownerToken immediately invalidates old token on /rpc & /mcp", oldOnRpc.status === 401 && oldOnMcp.status === 401 && newOnRpc.status === 200, `oldRpc=${oldOnRpc.status} oldMcp=${oldOnMcp.status} newRpc=${newOnRpc.status}`);

    console.log(`\nSecurity Parity Summary: ${passed} passed, ${failed} failed`);
    if (failures.length) {
      console.error("FAULTS FOUND:");
      for (const f of failures) console.error(`  - ${f}`);
      process.exit(1);
    }
  } finally {
    daemon.proc.kill("SIGTERM");
    await Bun.sleep(200);
    daemon.proc.kill("SIGKILL");
    mockHub.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

await main();
