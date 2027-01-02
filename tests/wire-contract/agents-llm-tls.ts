#!/usr/bin/env bun
/**
 * Step 5 E2E verification: Direct API providers (Anthropic, OpenAI Responses, Gemini,
 * OpenAI-compatible/OpenRouter) + Helm Hub proxy routing (`/proxy/llm/<provider>` and
 * `/p/<slug>` with `x-helm-chat: <threadId>`) over real local HTTPS/TLS 1.3 with streaming SSE.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { getFreePort, startHelmd, type SpawnedHelmd, type WireWsClient } from "./harness";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");

function assertEq(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`MISMATCH [${label}]:\n  actual:   ${a}\n  expected: ${b}`);
}

function assertTrue(label: string, cond: boolean, detail?: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED [${label}]${detail ? `: ${detail}` : ""}`);
}

function generateTestTlsChain(dir: string): { caPath: string; certPem: string; keyPem: string } {
  const caKey = join(dir, "ca.key");
  const caCert = join(dir, "ca.pem");
  const srvKey = join(dir, "srv.key");
  const srvCsr = join(dir, "srv.csr");
  const srvCert = join(dir, "srv.pem");
  const extFile = join(dir, "srv.ext");

  const run = (args: string[]) => {
    const r = spawnSync("openssl", args, { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`openssl ${args[0]} failed: ${r.stderr}`);
  };
  // 1. Root CA (CA:TRUE)
  run([
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-keyout", caKey, "-out", caCert, "-days", "1", "-nodes",
    "-subj", "/CN=Helm Test Root CA",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  // 2. Leaf server cert (CA:FALSE, signed by Root CA)
  run([
    "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-keyout", srvKey, "-out", srvCsr, "-nodes",
    "-subj", "/CN=localhost",
  ]);
  const { writeFileSync } = require("node:fs");
  writeFileSync(
    extFile,
    "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n",
  );
  run([
    "x509", "-req", "-in", srvCsr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial",
    "-out", srvCert, "-days", "1", "-extfile", extFile,
  ]);
  return {
    caPath: caCert,
    certPem: readFileSync(srvCert, "utf8"),
    keyPem: readFileSync(srvKey, "utf8"),
  };
}

function sseResponse(chunks: string[], delayMs = 20): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for (const ch of chunks) {
        controller.enqueue(enc.encode(ch));
        await new Promise((r) => setTimeout(r, delayMs));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

interface RecordedReq {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function openWs(d: SpawnedHelmd): Promise<WireWsClient> {
  const ws = await d.connectWs("/ws", { caller: "owner" });
  await ws.nextFrame((f) => f.kind === "hello", 5000);
  ws.send({ kind: "subscribe", topics: [] });
  await ws.nextFrame((f) => f.kind === "event" && (f.event as Record<string, unknown>)?.type === "message.live", 5000);
  return ws;
}

async function setModel(d: SpawnedHelmd, modelConfig: Record<string, unknown>): Promise<void> {
  const listed = await d.rpc<{ roles: { id: string }[]; defaultRoleId?: string }>("agents.list");
  const id = listed.defaultRoleId ?? listed.roles[0]?.id;
  await d.rpc("agents.upsert", {
    id,
    role: {
      slug: "helm",
      name: "Helm",
      description: "TLS direct-API test role",
      kind: "permanent",
      defaultDomain: "engineering",
      systemInstructions: "You are Helm.",
      modelConfig,
      allowedTools: ["*"],
      allowedMcpServers: ["*"],
      policyProfile: { allowHighImpactAutonomy: false, askBeforeExternalSend: false },
    },
  });
}

async function runDirectTurn(d: SpawnedHelmd, ws: WireWsClient, prompt: string) {
  const { thread } = await d.rpc<{ thread: { id: string } }>("threads.create", { title: prompt });
  const startIdx = ws.frames.length;
  const disp = await d.rpc<{ runId: string; threadId: string }>("run.dispatch", { threadId: thread.id, content: prompt });
  await ws.nextFrame((f) => {
    if (f.kind !== "event") return false;
    const ev = f.event as Record<string, unknown>;
    return ev?.type === "run.finished" && (ev.run as Record<string, unknown>)?.id === disp.runId;
  }, 15_000);
  await new Promise((r) => setTimeout(r, 80));
  const { run } = await d.rpc<{ run: Record<string, unknown> }>("runs.get", { runId: disp.runId });
  const { items: messages } = await d.rpc<{ items: Record<string, unknown>[] }>("threads.messages", { threadId: disp.threadId });
  const deltas = ws.frames
    .slice(startIdx)
    .filter((f) => f.kind === "event" && (f.event as Record<string, unknown>)?.type === "message.delta" && (f.event as Record<string, unknown>)?.runId === disp.runId)
    .map((f) => String((f.event as Record<string, unknown>).delta ?? ""));
  return { threadId: disp.threadId, runId: disp.runId, run, messages, deltas };
}

async function main(): Promise<void> {
  const tlsDir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-tls-"));
  const { caPath, certPem, keyPem } = generateTestTlsChain(tlsDir);
  const httpsPort = await getFreePort();
  const recorded: RecordedReq[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: httpsPort,
    tls: { cert: certPem, key: keyPem },
    async fetch(req) {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      recorded.push({ path: url.pathname + url.search, headers, body });

      // Anthropic Messages API (direct or via Hub `/proxy/llm/anthropic/v1/messages` or `/p/my-claude/v1/messages`)
      if (url.pathname.endsWith("/v1/messages")) {
        return sseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-sonnet-4-6", usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "from Anthropic TLS!" } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 400 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      }

      // OpenAI Responses API (`/responses` or `/proxy/llm/openai/v1/responses`)
      if (url.pathname.endsWith("/responses")) {
        return sseResponse([
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello " })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "from OpenAI TLS!" })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-5.4", status: "completed", usage: { input_tokens: 2000, output_tokens: 300, input_tokens_details: { cached_tokens: 500 } } } })}\n\n`,
        ]);
      }

      // Gemini `:streamGenerateContent?alt=sse`
      if (url.pathname.includes(":streamGenerateContent")) {
        return sseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hello " }] } }] })}\n\n`,
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "from Gemini TLS!" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 250, cachedContentTokenCount: 100 } })}\n\n`,
        ]);
      }

      // OpenAI-compatible / OpenRouter `/chat/completions`
      if (url.pathname.endsWith("/chat/completions")) {
        return sseResponse([
          `data: ${JSON.stringify({ model: "gpt-4o-mini", choices: [{ delta: { content: "Hello " } }] })}\n\n`,
          `data: ${JSON.stringify({ model: "gpt-4o-mini", choices: [{ delta: { content: "from Compat TLS!" }, finish_reason: "stop" }], usage: { prompt_tokens: 800, completion_tokens: 150 } })}\n\n`,
          `data: [DONE]\n\n`,
        ]);
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  const httpsBase = `https://localhost:${httpsPort}`;
  console.log(`Local HTTPS TLS fake LLM + Hub server listening on ${httpsBase}`);

  const bloodDaemon = await startHelmd({
    cmdOverride: [BLOOD_BIN, "--alone"],
    extraEnv: {
      HELM_TAILSCALE: "0",
      HELM_TEST_CA_PEM: caPath,
      HELM_HUB_URL: httpsBase,
      HELM_HUB_API_KEY: "hub_secret_key_test",
      HELM_DELTA_BATCH_MS: "0",
    },
  });

  const ws = await openWs(bloodDaemon);
  try {
    // 1. Direct Anthropic over TLS
    console.log("1. Direct Anthropic over TLS...");
    await setModel(bloodDaemon, { provider: "anthropic", model: "claude-sonnet-4-6", baseUrl: httpsBase, apiKey: "anth_direct_key" });
    const r1 = await runDirectTurn(bloodDaemon, ws, "Say hi Anthropic");
    if (r1.run.error) console.error("  r1 error:", r1.run.error);
    assertEq("Anthropic status", r1.run.status, "completed");
    assertEq("Anthropic content", r1.messages[0]?.content, "Hello from Anthropic TLS!");
    assertEq("Anthropic streamed deltas", r1.deltas.join(""), "Hello from Anthropic TLS!");
    assertEq("Anthropic inputTokens (1000+500)", r1.run.inputTokens, 1500);
    assertEq("Anthropic outputTokens", r1.run.outputTokens, 400);
    assertEq("Anthropic cachedTokens", r1.run.cachedTokens, 2000);
    assertTrue("Anthropic costUsd > 0", Number(r1.run.estimatedCostUsd) > 0);
    assertEq("Anthropic x-api-key header", recorded[recorded.length - 1]?.headers["x-api-key"], "anth_direct_key");

    // 2. Direct OpenAI Responses over TLS
    console.log("2. Direct OpenAI Responses over TLS...");
    await setModel(bloodDaemon, { provider: "openai", model: "gpt-5.4", baseUrl: `${httpsBase}/v1`, apiKey: "oai_direct_key" });
    const r2 = await runDirectTurn(bloodDaemon, ws, "Say hi OpenAI");
    assertEq("OpenAI status", r2.run.status, "completed");
    assertEq("OpenAI content", r2.messages[0]?.content, "Hello from OpenAI TLS!");
    assertEq("OpenAI inputTokens", r2.run.inputTokens, 2000);
    assertEq("OpenAI outputTokens", r2.run.outputTokens, 300);
    assertEq("OpenAI cachedTokens", r2.run.cachedTokens, 500);
    assertEq("OpenAI Bearer auth", recorded[recorded.length - 1]?.headers["authorization"], "Bearer oai_direct_key");

    // 3. Direct Gemini over TLS
    console.log("3. Direct Gemini over TLS...");
    await setModel(bloodDaemon, { provider: "gemini", model: "gemini-2.5-pro", baseUrl: `${httpsBase}/v1beta`, apiKey: "gem_direct_key" });
    const r3 = await runDirectTurn(bloodDaemon, ws, "Say hi Gemini");
    assertEq("Gemini status", r3.run.status, "completed");
    assertEq("Gemini content", r3.messages[0]?.content, "Hello from Gemini TLS!");
    assertEq("Gemini inputTokens", r3.run.inputTokens, 1200);
    assertEq("Gemini outputTokens", r3.run.outputTokens, 250);
    assertEq("Gemini x-goog-api-key", recorded[recorded.length - 1]?.headers["x-goog-api-key"], "gem_direct_key");

    // 4. Direct OpenAI-compatible over TLS
    console.log("4. Direct OpenAI-compatible over TLS...");
    await setModel(bloodDaemon, { provider: "openai-compatible", model: "gpt-4o-mini", baseUrl: `${httpsBase}/v1`, apiKey: "compat_key" });
    const r4 = await runDirectTurn(bloodDaemon, ws, "Say hi Compat");
    assertEq("Compat status", r4.run.status, "completed");
    assertEq("Compat content", r4.messages[0]?.content, "Hello from Compat TLS!");
    assertEq("Compat inputTokens", r4.run.inputTokens, 800);
    assertEq("Compat outputTokens", r4.run.outputTokens, 150);

    // 5. Hub Proxy Routing (`/proxy/llm/anthropic/v1/messages`) with `x-helm-chat: <threadId>`
    console.log("5. Hub proxy routing (/proxy/llm/anthropic) with x-helm-chat...");
    await setModel(bloodDaemon, { provider: "anthropic", model: "claude-sonnet-4-6" });
    const r5 = await runDirectTurn(bloodDaemon, ws, "Route via Hub");
    const req5 = recorded[recorded.length - 1]!;
    assertEq("Hub Anthropic status", r5.run.status, "completed");
    assertEq("Hub Anthropic path", req5.path, "/proxy/llm/anthropic/v1/messages");
    assertEq("Hub Anthropic key", req5.headers["x-api-key"], "hub_secret_key_test");
    assertEq("Hub Anthropic x-helm-chat", req5.headers["x-helm-chat"], r5.threadId);

    // 6. Hub Proxy Routing (`/proxy/llm/openai/v1/responses`) with `x-helm-chat: <threadId>`
    console.log("6. Hub proxy routing (/proxy/llm/openai/v1) with x-helm-chat...");
    await setModel(bloodDaemon, { provider: "openai", model: "gpt-5.4" });
    const r6 = await runDirectTurn(bloodDaemon, ws, "Route OpenAI via Hub");
    const req6 = recorded[recorded.length - 1]!;
    assertEq("Hub OpenAI status", r6.run.status, "completed");
    assertEq("Hub OpenAI path", req6.path, "/proxy/llm/openai/v1/responses");
    assertEq("Hub OpenAI Bearer key", req6.headers["authorization"], "Bearer hub_secret_key_test");
    assertEq("Hub OpenAI x-helm-chat", req6.headers["x-helm-chat"], r6.threadId);

    // 7. Hub Proxy Routing (`/proxy/llm/gemini/v1beta/...`) with `x-helm-chat: <threadId>`
    console.log("7. Hub proxy routing (/proxy/llm/gemini/v1beta) with x-helm-chat...");
    await setModel(bloodDaemon, { provider: "gemini", model: "gemini-2.5-pro" });
    const r7 = await runDirectTurn(bloodDaemon, ws, "Route Gemini via Hub");
    const req7 = recorded[recorded.length - 1]!;
    assertEq("Hub Gemini status", r7.run.status, "completed");
    assertTrue("Hub Gemini path", req7.path.startsWith("/proxy/llm/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent"));
    assertEq("Hub Gemini x-goog-api-key", req7.headers["x-goog-api-key"], "hub_secret_key_test");
    assertEq("Hub Gemini x-helm-chat", req7.headers["x-helm-chat"], r7.threadId);

    console.log("\nALL 7 DIRECT-API TLS + HUB ROUTING SCENARIOS PASSED!");
  } finally {
    await ws.close();
    await bloodDaemon.stop();
    server.stop(true);
    rmSync(tlsDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\nDIRECT-API TLS TEST FAILED:", err);
  process.exit(1);
});
