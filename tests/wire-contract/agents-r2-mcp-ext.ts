#!/usr/bin/env bun
/**
 * Round 2 Pillar 2 & 3 E2E Verification against `helmd-blood --alone`:
 *   - External stdio MCP server (register, discover, call)
 *   - External HTTP Streamable MCP server (Mcp-Session-Id + SSE response)
 *   - OAuth 2.1 + PKCE (`S256`) discovery, dynamic registration, callback, 0600 token file, refresh, disconnect
 *   - Per-app permission check & dangerous-tool confirmation gate (MCP Door)
 *   - CLI runner (`cli.list`, `cli_run`), built-in skills (`skill_list`, `skill_read`), worker thread scope
 *   - Antigravity Hub local proxy (streaming forward, Hub-key injection only in proxy, Hub-leave & key-rotation revocation)
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");
const BUN_BIN = process.execPath;

let failed = 0;
let passed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS: ${name}`);
  } else {
    failed++;
    console.error(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function getFreePort(): Promise<number> {
  const s = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function startBlood(home: string, port: number, token: string) {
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
        HELM_TOKEN: token,
        HELM_TAILSCALE: "0",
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

async function rpc(base: string, token: string, method: string, params: Record<string, unknown> = {}) {
  const r = await fetch(`${base}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ id: "1", method, params }),
  });
  return (await r.json()) as any;
}

async function main() {
  const home = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-r2-ext-"));
  const token = "r2_ext_token_0123456789abcdef";

  // 1. Write a real local stdio MCP server script
  const stdioScript = join(home, "mock-stdio-mcp.ts");
  writeFileSync(
    stdioScript,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stdio-mock", version: "1.0" } } }));
  } else if (msg.method === "tools/list") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "stdio_echo", description: "Echo input safely", inputSchema: { type: "object", properties: { msg: { type: "string" } } }, annotations: { readOnlyHint: true } },
      { name: "stdio_nuke", description: "Destructive action", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
    ] } }));
  } else if (msg.method === "tools/call") {
    const args = msg.params?.arguments ?? {};
    const leaked = Boolean(process.env.HELM_TOKEN);
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ echoed: args.msg ?? "", envSecretLeaked: leaked, customSecret: process.env.MY_EXT_KEY ?? "" }) }] } }));
  }
});
`,
  );

  // 2. Local HTTP Streamable MCP + OAuth 2.1 AS mock server
  let lastCodeChallenge = "";
  let issuedAccessToken = "oauth_tok_v1_abc";
  let issuedRefreshToken = "oauth_ref_v1_xyz";
  let mcpAuthHeaderSeen = "";
  const mockOAuthMcp = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const origin = `http://127.0.0.1:${mockOAuthMcp.port}`;
      if (u.pathname === "/.well-known/oauth-protected-resource") {
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["read"] });
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
        });
      }
      if (u.pathname === "/register" && req.method === "POST") {
        return Response.json({ client_id: "dyn_client_123" }, { status: 201 });
      }
      if (u.pathname === "/token" && req.method === "POST") {
        const body = await req.text();
        const fp = new URLSearchParams(body);
        const gt = fp.get("grant_type");
        if (gt === "authorization_code") {
          const verifier = fp.get("code_verifier") ?? "";
          const expected = createHash("sha256").update(verifier).digest("base64url");
          if (expected !== lastCodeChallenge) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          return Response.json({ access_token: issuedAccessToken, refresh_token: issuedRefreshToken, expires_in: 3600 });
        }
        if (gt === "refresh_token" && fp.get("refresh_token") === issuedRefreshToken) {
          issuedAccessToken = "oauth_tok_v2_rotated";
          issuedRefreshToken = "oauth_ref_v2_rotated";
          return Response.json({ access_token: issuedAccessToken, refresh_token: issuedRefreshToken, expires_in: 3600 });
        }
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (u.pathname === "/mcp" && req.method === "POST") {
        mcpAuthHeaderSeen = req.headers.get("authorization") ?? "";
        if (mcpAuthHeaderSeen !== `Bearer ${issuedAccessToken}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        const msg = (await req.json()) as any;
        if (msg.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "http-oauth-mcp", version: "1.0" } } }),
            { headers: { "content-type": "application/json", "mcp-session-id": "sess-http-42" } },
          );
        }
        if (msg.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (msg.method === "tools/list") {
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                { name: "read_orders", description: "Read orders", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
                { name: "delete_order", description: "Delete order", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
              ],
            },
          });
          // Return as SSE `text/event-stream` to prove SSE response parsing!
          return new Response(`event: message\ndata: ${payload}\n\n`, { headers: { "content-type": "text/event-stream" } });
        }
        if (msg.method === "tools/call") {
          const sid = req.headers.get("mcp-session-id") ?? "";
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify({ tool: msg.params.name, sessionId: sid, authOk: true }) }] },
          });
        }
      }
      return new Response("not found", { status: 404 });
    },
  });

  // 3. Local mock Helm Hub for Antigravity Proxy E2E (including live piece-by-piece SSE streaming!)
  let hubKeyExpected = "hub_real_secret_key_999888777";
  let hubSeenAuth = "";
  let hubSeenPath = "";
  let hubSeenQuery = "";
  let hubReturn401 = false;
  let releaseChunk2: (() => void) | null = null;
  let chunk2Gate = new Promise<void>((r) => { releaseChunk2 = r; });
  const mockHub = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      hubSeenAuth = req.headers.get("authorization") ?? "";
      hubSeenPath = u.pathname;
      hubSeenQuery = u.search;
      if (hubReturn401 || hubSeenAuth !== `Bearer ${hubKeyExpected}`) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (u.searchParams.get("alt") === "sse") {
        // Piece-by-piece SSE stream: emit chunk 1 immediately, HOLD open until client proves it received chunk 1, then emit chunk 2!
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "CHUNK_ONE_LIVE" }] } }] })}\n\n`));
            await Promise.race([chunk2Gate, Bun.sleep(4000)]);
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "CHUNK_TWO_AFTER_GATE" }] } }] })}\n\n`));
            controller.close();
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      return new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hello from Hub Gemini" }] } }] })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const port = await getFreePort();
  const daemon = await startBlood(home, port, token);

  try {
    console.log("=== Pillar 2 & 3: External MCP (stdio+HTTP+OAuth+MCP Door), CLI, Skills, Antigravity Proxy ===");

    // Store a secret ref for stdio server env
    await rpc(daemon.base, token, "secrets.set", { name: "ext_demo_key", value: "demo_secret_val_42" });

    // A. Stdio MCP server
    const regStdio = await rpc(daemon.base, token, "mcp.servers.register", {
      id: "stdio-mock",
      name: "Stdio Mock",
      transport: "stdio",
      command: BUN_BIN,
      args: [stdioScript],
      env: { MY_EXT_KEY: "secret:ext_demo_key" },
    });
    check("Stdio MCP server registered (secret ref preserved)", regStdio.result?.server?.env?.MY_EXT_KEY === "secret:ext_demo_key", JSON.stringify(regStdio));
    const listStdio = await rpc(daemon.base, token, "tools.call", { name: "mcp_list_tools", arguments: { server: "stdio-mock", full: true } });
    const listStdioObj = listStdio.result?.output ?? {};
    check("Stdio MCP discovers tools via initialize + tools/list", Array.isArray(listStdioObj.servers?.["stdio-mock"]) && listStdioObj.servers["stdio-mock"].length === 2, JSON.stringify(listStdioObj));

    const callStdio = await rpc(daemon.base, token, "tools.call", { name: "mcp_call", arguments: { server: "stdio-mock", tool: "stdio_echo", arguments: { msg: "ping" } } });
    const callStdioText = JSON.stringify(callStdio.result?.output ?? {});
    check("Stdio MCP tools/call works, resolves secret: ref, and strips HELM_TOKEN", callStdioText.includes("demo_secret_val_42") && callStdioText.includes("envSecretLeaked") && callStdioText.includes("false"), callStdioText);

    // B. HTTP MCP server + OAuth 2.1 + PKCE S256
    const regHttp = await rpc(daemon.base, token, "mcp.servers.register", {
      id: "http-oauth",
      name: "HTTP OAuth Mock",
      transport: "http",
      url: `http://127.0.0.1:${mockOAuthMcp.port}/mcp`,
      oauthScopes: ["read"],
    });
    check("HTTP MCP server registered", regHttp.result?.server?.id === "http-oauth");

    const oauthStart = await rpc(daemon.base, token, "mcp.oauth.start", { serverId: "http-oauth" });
    const authUrlStr = oauthStart.result?.authorizeUrl ?? "";
    const authUrl = new URL(authUrlStr);
    lastCodeChallenge = authUrl.searchParams.get("code_challenge") ?? "";
    const oauthState = authUrl.searchParams.get("state") ?? "";
    check("OAuth start performs discovery + DCR + PKCE S256", authUrl.searchParams.get("code_challenge_method") === "S256" && lastCodeChallenge.length > 20 && authUrl.searchParams.get("client_id") === "dyn_client_123", authUrlStr);

    // Hit loopback callback
    const cbResp = await fetch(`${daemon.base}/api/mcp/oauth/callback?code=auth_code_1&state=${encodeURIComponent(oauthState)}`);
    const cbJson = (await cbResp.json()) as any;
    check("OAuth loopback callback exchanges PKCE code and stores tokens", cbResp.status === 200 && cbJson.ok === true, JSON.stringify(cbJson));
    // Replay of same one-time state must fail!
    const cbReplay = await fetch(`${daemon.base}/api/mcp/oauth/callback?code=auth_code_1&state=${encodeURIComponent(oauthState)}`);
    check("OAuth callback rejects replayed one-time state", cbReplay.status === 400);
    // Token file must be 0600!
    const tokFile = join(daemon.dataDir, "mcp-oauth-tokens.json");
    const mode = existsSync(tokFile) ? statSync(tokFile).mode & 0o777 : 0;
    check("OAuth token store file is mode 0600", mode === 0o600, `mode=0o${mode.toString(8)}`);

    const oauthSt = await rpc(daemon.base, token, "mcp.oauth.status", { serverId: "http-oauth" });
    check("mcp.oauth.status reports connected without leaking tokens", oauthSt.result?.state === "connected" && !JSON.stringify(oauthSt).includes(issuedAccessToken));

    // Call HTTP MCP (with SSE tools/list + Mcp-Session-Id propagation)
    const listHttp = await rpc(daemon.base, token, "tools.call", { name: "mcp_list_tools", arguments: { server: "http-oauth" } });
    check("HTTP MCP parses SSE tools/list with OAuth Bearer token", JSON.stringify(listHttp.result?.output ?? {}).includes("read_orders"), JSON.stringify(listHttp));

    // Refresh token rotation
    const refRes = await rpc(daemon.base, token, "mcp.oauth.refresh", { serverId: "http-oauth" });
    check("mcp.oauth.refresh rotates token cleanly", refRes.result?.ok === true, JSON.stringify(refRes));

    // C. Per-App Permissions & Dangerous-Tool Confirmation (MCP Door)
    const deniedApp = await rpc(daemon.base, token, "tools.call", { name: "mcp_call", arguments: { server: "http-oauth", tool: "read_orders", appId: "app_unapproved", arguments: {} } });
    check("MCP Door denies unpermitted appId", JSON.stringify(deniedApp).includes("app_permission_denied"), JSON.stringify(deniedApp));

    await rpc(daemon.base, token, "mcp.permissions.grant", { appId: "app_sales", serverId: "http-oauth", allowedTools: ["read_*", "delete_order"] });
    const okApp = await rpc(daemon.base, token, "tools.call", { name: "mcp_call", arguments: { server: "http-oauth", tool: "read_orders", appId: "app_sales", arguments: {} } });
    check("MCP Door allows granted appId read tool with Mcp-Session-Id & rotated OAuth token", JSON.stringify(okApp.result?.output ?? {}).includes("sess-http-42") && mcpAuthHeaderSeen === "Bearer oauth_tok_v2_rotated", JSON.stringify(okApp));

    const needConf = await rpc(daemon.base, token, "tools.call", { name: "mcp_call", arguments: { server: "http-oauth", tool: "delete_order", appId: "app_sales", arguments: { id: 1 } } });
    const needConfErr = needConf.result?.error ?? needConf.error?.message ?? "";
    check("MCP Door blocks destructive tool until owner confirms", needConfErr.includes("confirmation_required"), JSON.stringify(needConf));
    const confId = JSON.parse(needConfErr).confirmationId;
    const clist = await rpc(daemon.base, token, "mcp.confirmations.list", {});
    check("mcp.confirmations.list exposes pending confirmation", (clist.result?.confirmations ?? []).some((c: any) => c.id === confId));
    await rpc(daemon.base, token, "mcp.confirmations.resolve", { id: confId, approve: true });
    const okConf = await rpc(daemon.base, token, "tools.call", { name: "mcp_call", arguments: { server: "http-oauth", tool: "delete_order", appId: "app_sales", confirmationId: confId, arguments: { id: 1 } } });
    check("Approved destructive tool executes cleanly once", JSON.stringify(okConf.result?.output ?? {}).includes("delete_order"), JSON.stringify(okConf));
    const replayConf = await rpc(daemon.base, token, "tools.call", { name: "mcp_call", arguments: { server: "http-oauth", tool: "delete_order", appId: "app_sales", confirmationId: confId, arguments: { id: 1 } } });
    const replayErr = replayConf.result?.error ?? replayConf.error?.message ?? "";
    check("Replaying consumed confirmationId is blocked", replayErr.includes("confirmation_required"), JSON.stringify(replayConf));

    await rpc(daemon.base, token, "mcp.oauth.disconnect", { serverId: "http-oauth" });
    const oauthAfterDisc = await rpc(daemon.base, token, "mcp.oauth.status", { serverId: "http-oauth" });
    check("mcp.oauth.disconnect removes stored tokens", oauthAfterDisc.result?.state === "disconnected");

    // D. CLI Runner & Built-in Skills & Browser Worker Scope
    const cliRun = await rpc(daemon.base, token, "tools.call", { name: "cli_run", arguments: { cli: "git", args: ["--version"] } });
    check("cli_run executes git --version without shell", JSON.stringify(cliRun.result?.output ?? {}).includes("git version"), JSON.stringify(cliRun));

    const skList = await rpc(daemon.base, token, "tools.call", { name: "skill_list", arguments: {} });
    check("skill_list includes built-in build-an-app & browser-automation skills", JSON.stringify(skList.result?.output ?? {}).includes("build-an-app") && JSON.stringify(skList.result?.output ?? {}).includes("browser-automation"));
    const skRead = await rpc(daemon.base, token, "tools.call", { name: "skill_read", arguments: { slug: "build-an-app" } });
    check("skill_read returns built-in skill instructions", JSON.stringify(skRead.result?.output ?? {}).includes("helm_app_connections"));

    // Create a browser_worker thread and verify `/mcp` restricts its tool scope!
    const bwThr = await rpc(daemon.base, token, "threads.create", { title: "Browser Worker", kind: "browser_worker" });
    const bwTid = bwThr.result.thread.id;
    const mcpBwBlocked = await fetch(`${daemon.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-helm-thread": bwTid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "helm_task_create", arguments: { title: "nope" } } }),
    });
    const mcpBwJson = (await mcpBwBlocked.json()) as any;
    check("Browser worker thread blocked from calling helm_task_create on /mcp", Boolean(mcpBwJson.error?.message?.includes("not allowed")), JSON.stringify(mcpBwJson));

    // E. Antigravity Hub Local Proxy (Pillar 3)
    await rpc(daemon.base, token, "hub.configure", { url: `http://127.0.0.1:${mockHub.port}`, apiKey: hubKeyExpected, enabled: true });

    const g1 = await rpc(daemon.base, token, "antigravity.proxy.issue_grant", { threadId: "thr_ag_1" });
    const grant1 = g1.result?.grant ?? "";
    check("antigravity.proxy.issue_grant returns 32-byte agp_ grant (not real Hub key)", grant1.startsWith("agp_") && grant1.length >= 68 && grant1 !== hubKeyExpected, JSON.stringify(g1));

    const agResp = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${encodeURIComponent(grant1)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }),
    });
    const reader = agResp.body!.getReader();
    const dec = new TextDecoder();
    let seenChunk1Live = false;
    let agText = "";
    const t0Stream = Date.now();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const piece = dec.decode(value, { stream: true });
      agText += piece;
      if (!seenChunk1Live && agText.includes("CHUNK_ONE_LIVE") && !agText.includes("CHUNK_TWO_AFTER_GATE")) {
        seenChunk1Live = Date.now() - t0Stream < 2000;
        // Prove chunk 1 arrived BEFORE upstream even emitted chunk 2!
        releaseChunk2?.();
      }
    }
    check("Antigravity proxy streams SSE chunk-by-chunk live before upstream closes", seenChunk1Live && agText.includes("CHUNK_TWO_AFTER_GATE"), `live=${seenChunk1Live} elapsed=${Date.now() - t0Stream}ms body=${agText}`);
    check("Antigravity proxy forwards streaming Gemini request with real Hub key & strips ?key=", agResp.status === 200 && agText.includes("CHUNK_ONE_LIVE") && hubSeenAuth === `Bearer ${hubKeyExpected}` && hubSeenPath === "/p/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent" && hubSeenQuery === "?alt=sse", `st=${agResp.status} path=${hubSeenPath} q=${hubSeenQuery} body=${agText}`);

    // Rotating hub_api_key immediately revokes grant1!
    hubKeyExpected = "hub_real_secret_key_ROTATED";
    await rpc(daemon.base, token, "secrets.set", { name: "hub_api_key", value: hubKeyExpected, localOnly: true });
    const agAfterRotate = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, {
      headers: { "x-goog-api-key": grant1 },
    });
    check("Rotating hub_api_key immediately revokes active Antigravity proxy grants (401)", agAfterRotate.status === 401, `status=${agAfterRotate.status}`);

    // Issue fresh grant2, verify upstream 401 revokes it!
    const g2 = await rpc(daemon.base, token, "antigravity.proxy.issue_grant", {});
    const grant2 = g2.result?.grant ?? "";
    hubReturn401 = true;
    const agUp401 = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, {
      headers: { "x-goog-api-key": grant2 },
    });
    hubReturn401 = false;
    const agAfterUp401 = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, {
      headers: { "x-goog-api-key": grant2 },
    });
    check("Upstream Hub 401 immediately revokes Antigravity proxy grant", agUp401.status === 401 && agAfterUp401.status === 401);

    // Issue grant3, then disconnect Hub (hub.configure enabled:false) -> grant3 immediately revoked!
    const g3 = await rpc(daemon.base, token, "antigravity.proxy.issue_grant", {});
    const grant3 = g3.result?.grant ?? "";
    await rpc(daemon.base, token, "hub.configure", { url: "", enabled: false });
    const agAfterLeave = await fetch(`${daemon.base}/api/internal/antigravity-proxy/v1beta/models`, {
      headers: { "x-goog-api-key": grant3 },
    });
    check("Leaving Hub immediately revokes Antigravity proxy grants (401)", agAfterLeave.status === 401, `status=${agAfterLeave.status}`);

    // F. Round 3 Tools: Clips (transcribe + summarize) & android_command
    const sttStub = Bun.serve({
      port: 0,
      async fetch(req) {
        const j = (await req.json()) as any;
        if (!j.audioBase64) return Response.json({ error: "missing audio" }, { status: 400 });
        return Response.json({ text: "We shipped the Blood runtime today. We need to run the CI matrix tomorrow. Make sure Windows builds cleanly." });
      },
    });
    try {
      await rpc(daemon.base, token, "dictation.set", { config: { enabled: true, url: `http://127.0.0.1:${sttStub.port}/transcribe`, model: "whisper-local" } });
      const clipForm = new FormData();
      clipForm.append("meta", JSON.stringify({ title: "Clip", durationMs: 4200, mimeType: "video/webm", hasAudio: true }));
      clipForm.append("video", new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], { type: "video/webm" }), "clip.webm");
      const upClip = await fetch(`${daemon.base}/api/clips/upload`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: clipForm,
      });
      const upClipJson = (await upClip.json()) as any;
      const clipId = upClipJson.clip?.id ?? "";
      check("Uploaded clip with audio track for transcribe/summarize", upClip.status === 201 && clipId.startsWith("clp_"), JSON.stringify(upClipJson));

      const trRes = await rpc(daemon.base, token, "tools.call", { name: "helm_clips_transcribe", arguments: { id: clipId } });
      const trClip = trRes.result?.output?.clip;
      check("helm_clips_transcribe transcribes clip via STT and marks ready", trClip?.transcriptStatus === "ready" && String(trClip?.transcript ?? "").includes("Blood runtime"), JSON.stringify(trRes));

      const sumRes = await rpc(daemon.base, token, "tools.call", { name: "helm_clips_summarize", arguments: { id: clipId } });
      const sumClip = sumRes.result?.output?.clip;
      check("helm_clips_summarize generates title, summary, and actionItems", Boolean(sumClip?.summary?.includes("Blood runtime")) && Array.isArray(sumClip?.actionItems) && sumClip.actionItems.length >= 2 && sumClip.title !== "Clip", JSON.stringify(sumRes));

      // android_command validation + queue + pickup via GET /api/events/android/commands
      const badAnd = await rpc(daemon.base, token, "tools.call", { name: "android_command", arguments: { command: { type: "sms_send", to: "1", body: "" } } });
      check("android_command rejects invalid sms_send payload", badAnd.result?.status === "error", JSON.stringify(badAnd));

      const okAnd = await rpc(daemon.base, token, "tools.call", { name: "android_command", arguments: { command: { type: "sms_send", to: "+15551234567", body: "On my way" } } });
      const cmdId = okAnd.result?.output?.commandId ?? "";
      check("android_command queues sms_send with acmd_ id and pending status", okAnd.result?.status === "ok" && cmdId.startsWith("acmd_") && okAnd.result?.output?.status === "pending", JSON.stringify(okAnd));

      const pickup = await fetch(`${daemon.base}/api/events/android/commands`, { headers: { authorization: `Bearer ${token}` } });
      const pickupJson = (await pickup.json()) as any;
      check("GET /api/events/android/commands returns queued android_command", pickup.status === 200 && pickupJson.commandId === cmdId && pickupJson.command?.body === "On my way", JSON.stringify(pickupJson));
    } finally {
      sttStub.stop(true);
    }

    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    daemon.proc.kill("SIGTERM");
    await Bun.sleep(200);
    daemon.proc.kill("SIGKILL");
    mockOAuthMcp.stop(true);
    mockHub.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

await main();
