#!/usr/bin/env bun
/**
 * Round 3 Item 3: Real Installed CLIs (`claude`, `codex`, `agy`) End-to-End through `helmd-blood --alone`
 * against Local Fake AI Servers (throwaway HOME, zero real AI calls, zero logins).
 *
 * For EACH installed CLI (`claude`, `codex`, `agy`), verifies through `helmd-blood --alone`:
 *   1. A 3-turn chat on one thread (turn 1 -> turn 2 -> turn 3)
 *   2. Mid-turn steering (`threads.send` with `steer: true` while a turn is streaming)
 *   3. Stop (`runs.cancel` mid-stream -> `cancelled`)
 *   4. Resume after a full restart of `helmd-blood --alone` on the same `dataDir` (turn 4 succeeds)
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(label: string, cond: boolean, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS: ${label}`);
  } else {
    failed++;
    const msg = `${label}${detail ? ` — ${detail}` : ""}`;
    failures.push(msg);
    console.error(`  FAIL: ${msg}`);
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => res(port));
    });
    s.on("error", rej);
  });
}

function resolveNativeCodexBin(): string | null {
  const shim = Bun.which("codex");
  if (!shim) return null;
  try {
    const real = realpathSync(shim);
    const nmOpenai = dirname(dirname(dirname(real)));
    const candidate = join(nmOpenai, `codex-${process.platform}-${process.arch}`, "vendor", "aarch64-apple-darwin", "bin", "codex");
    if (existsSync(candidate)) return candidate;
  } catch {
    // ignore
  }
  return shim;
}

interface DaemonHandle {
  proc: ReturnType<typeof Bun.spawn>;
  base: string;
  port: number;
  stop: () => Promise<void>;
}

async function startBlood(dataDir: string, homeDir: string, token: string, extraEnv: Record<string, string>): Promise<DaemonHandle> {
  const port = await getFreePort();
  const proc = Bun.spawn(
    [BLOOD_BIN, "--alone", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir],
    {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: homeDir,
        TMPDIR: tmpdir(),
        HELM_DATA_DIR: dataDir,
        HELM_TOKEN: token,
        HELM_TAILSCALE: "0",
        HELM_NO_BROWSER: "1",
        HELM_DISABLE_CLOUD_SYNC: "1",
        HELM_DISABLE_AUTO_UPDATE: "1",
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) {
        return {
          proc,
          base,
          port,
          stop: async () => {
            try { proc.kill("SIGTERM"); } catch {}
            const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(2500).then(() => false)]);
            if (!exited) {
              try { proc.kill("SIGKILL"); } catch {}
              await proc.exited;
            }
          },
        };
      }
    } catch {}
    await Bun.sleep(60);
  }
  const errOut = await new Response(proc.stderr).text().catch(() => "");
  throw new Error(`helmd-blood failed to start on ${port}: ${errOut.slice(0, 600)}`);
}

async function rpc(base: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const r = await fetch(`${base}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ id: "1", method, params }),
  });
  return r.json();
}

async function waitForRunTerminal(base: string, token: string, runId: string, timeoutMs = 35_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await rpc(base, token, "runs.get", { runId });
    const run = res?.result?.run;
    if (run && ["completed", "failed", "cancelled", "skipped"].includes(run.status)) {
      return run;
    }
    await Bun.sleep(80);
  }
  const last = await rpc(base, token, "runs.get", { runId });
  throw new Error(`Run ${runId} did not finish within ${timeoutMs}ms (last=${JSON.stringify(last)})`);
}

async function waitForRunStatus(base: string, token: string, runId: string, wanted: string[], timeoutMs = 20_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await rpc(base, token, "runs.get", { runId });
    const run = res?.result?.run;
    if (run && wanted.includes(run.status)) return run;
    await Bun.sleep(50);
  }
  return (await rpc(base, token, "runs.get", { runId }))?.result?.run;
}

function extractLastUserText(body: any): string {
  // Anthropic messages
  if (Array.isArray(body?.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const m = body.messages[i];
      if (m?.role === "user") {
        if (typeof m.content === "string") return m.content;
        if (Array.isArray(m.content)) {
          const texts = m.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text);
          if (texts.length) return texts.join("\n");
        }
      }
    }
  }
  // OpenAI Responses input
  if (Array.isArray(body?.input)) {
    for (let i = body.input.length - 1; i >= 0; i--) {
      const item = body.input[i];
      if (item?.role === "user") {
        if (typeof item.content === "string") return item.content;
        if (Array.isArray(item.content)) {
          const texts = item.content.filter((b: any) => typeof b?.text === "string").map((b: any) => b.text);
          if (texts.length) return texts.join("\n");
        }
      }
    }
  }
  // Gemini contents
  if (Array.isArray(body?.contents)) {
    for (let i = body.contents.length - 1; i >= 0; i--) {
      const c = body.contents[i];
      if (c?.role === "user" || !c?.role) {
        const parts = Array.isArray(c?.parts) ? c.parts : [];
        const texts = parts.filter((p: any) => typeof p?.text === "string").map((p: any) => p.text);
        if (texts.length) return texts.join("\n");
      }
    }
  }
  return JSON.stringify(body).slice(0, 120);
}

// ---------------------------------------------------------------------------
// 1. Fake Local Anthropic Server for real `claude` CLI
// ---------------------------------------------------------------------------
function startFakeAnthropicServer() {
  let reqCount = 0;
  let sawSteer = false;
  let holdRelease: (() => void) | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/count_tokens")) {
        return Response.json({ input_tokens: 12 });
      }
      if (u.pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "claude-sonnet-4-6", type: "model" }] });
      }
      if (req.method !== "POST" || !u.pathname.includes("/messages")) {
        return Response.json({ ok: true });
      }
      const body = (await req.json().catch(() => ({}))) as any;
      reqCount++;
      const n = reqCount;
      const prompt = extractLastUserText(body);
      const isSlow = prompt.includes("HOLD_SLOW_TURN");
      if (prompt.includes("STEER_PIVOT")) sawSteer = true;
      const replyText = prompt.includes("STEER_PIVOT")
        ? `CLAUDE_STEERED_OK[${n}]`
        : `CLAUDE_TURN_OK[${n}]: ${prompt.replace(/\s+/g, " ").slice(0, 60)}`;
      const msgId = `msg_stub_${n}_${Date.now()}`;
      const enc = new TextEncoder();

      if (body.stream === false) {
        return Response.json({
          id: msgId,
          type: "message",
          role: "assistant",
          model: body.model ?? "claude-sonnet-4-6",
          content: [{ type: "text", text: replyText }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 15, output_tokens: 10 },
        });
      }

      const stream = new ReadableStream({
        async start(controller) {
          const ev = (name: string, data: unknown) => {
            controller.enqueue(enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
          };
          ev("message_start", {
            type: "message_start",
            message: {
              id: msgId,
              type: "message",
              role: "assistant",
              model: body.model ?? "claude-sonnet-4-6",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 15, output_tokens: 1 },
            },
          });
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          if (isSlow) {
            ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Starting slow work... " } });
            await new Promise<void>((resolve) => {
              holdRelease = resolve;
              const timer = setTimeout(resolve, 6000);
              req.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
            if (req.signal.aborted) {
              try { controller.close(); } catch {}
              return;
            }
            ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "slow part done." } });
          } else {
            ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: replyText } });
          }
          ev("content_block_stop", { type: "content_block_stop", index: 0 });
          ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 12 } });
          ev("message_stop", { type: "message_stop" });
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
  });
  return {
    port: server.port,
    getReqCount: () => reqCount,
    getSawSteer: () => sawSteer,
    releaseHold: () => { holdRelease?.(); holdRelease = null; },
    stop: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// 2. Fake Local OpenAI Responses Server for real `codex app-server`
// ---------------------------------------------------------------------------
function startFakeCodexServer() {
  let reqCount = 0;
  let sawSteer = false;
  let holdRelease: (() => void) | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/models")) {
        return Response.json({ object: "list", data: [{ id: "gpt-5.4", object: "model" }] });
      }
      if (req.method !== "POST") return Response.json({ ok: true });
      const body = (await req.json().catch(() => ({}))) as any;
      reqCount++;
      const n = reqCount;
      const prompt = extractLastUserText(body);
      const isSlow = prompt.includes("HOLD_SLOW_TURN");
      if (prompt.includes("STEER_PIVOT")) sawSteer = true;
      const replyText = prompt.includes("STEER_PIVOT")
        ? `CODEX_STEERED_OK[${n}]`
        : `CODEX_TURN_OK[${n}]: ${prompt.replace(/\s+/g, " ").slice(0, 60)}`;
      const respId = `resp_stub_${n}_${Date.now()}`;
      const itemId = `msg_stub_${n}`;
      const enc = new TextEncoder();

      const stream = new ReadableStream({
        async start(controller) {
          const ev = (type: string, data: Record<string, unknown>) => {
            controller.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
          };
          const baseResp = {
            id: respId,
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            status: "in_progress",
            model: body.model ?? "gpt-5.4",
            output: [],
          };
          ev("response.created", { response: baseResp });
          ev("response.in_progress", { response: baseResp });
          ev("response.output_item.added", {
            output_index: 0,
            item: { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
          });
          ev("response.content_part.added", {
            item_id: itemId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });
          let fullText = replyText;
          if (isSlow) {
            fullText = "Codex slow start... ";
            ev("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: fullText });
            await new Promise<void>((resolve) => {
              holdRelease = resolve;
              const timer = setTimeout(resolve, 6000);
              req.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
            if (req.signal.aborted) {
              try { controller.close(); } catch {}
              return;
            }
            ev("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: "done." });
            fullText += "done.";
          } else {
            ev("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: replyText });
          }
          ev("response.output_text.done", { item_id: itemId, output_index: 0, content_index: 0, text: fullText });
          ev("response.content_part.done", {
            item_id: itemId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: fullText, annotations: [] },
          });
          const doneItem = {
            id: itemId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: fullText, annotations: [] }],
          };
          ev("response.output_item.done", { output_index: 0, item: doneItem });
          ev("response.completed", {
            response: {
              ...baseResp,
              status: "completed",
              output: [doneItem],
              usage: { input_tokens: 18, output_tokens: 11, total_tokens: 29 },
            },
          });
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
  });
  return {
    port: server.port,
    getReqCount: () => reqCount,
    getSawSteer: () => sawSteer,
    releaseHold: () => { holdRelease?.(); holdRelease = null; },
    stop: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// 3. Fake Local Gemini Server for real `agy acp`
// ---------------------------------------------------------------------------
function startFakeGeminiServer() {
  let reqCount = 0;
  let sawSteer = false;
  let holdRelease: (() => void) | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname.includes("/models")) {
        return Response.json({
          models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", supportedGenerationMethods: ["generateContent", "streamGenerateContent"] }],
        });
      }
      const body = (await req.json().catch(() => ({}))) as any;
      reqCount++;
      const n = reqCount;
      const prompt = extractLastUserText(body);
      const isSlow = prompt.includes("HOLD_SLOW_TURN");
      if (prompt.includes("STEER_PIVOT")) sawSteer = true;
      const replyText = prompt.includes("STEER_PIVOT")
        ? `AGY_STEERED_OK[${n}]`
        : `AGY_TURN_OK[${n}]: ${prompt.replace(/\s+/g, " ").slice(0, 60)}`;

      const isSse = u.searchParams.get("alt") === "sse" || u.pathname.includes("streamGenerateContent");
      if (!isSse) {
        return Response.json({
          candidates: [{ content: { role: "model", parts: [{ text: replyText }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 9, totalTokenCount: 23 },
        });
      }

      const enc = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const sendChunk = (obj: unknown) => {
            controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
          };
          if (isSlow) {
            sendChunk({ candidates: [{ content: { role: "model", parts: [{ text: "Agy slow start... " }] } }] });
            await new Promise<void>((resolve) => {
              holdRelease = resolve;
              const timer = setTimeout(resolve, 6000);
              req.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
            if (req.signal.aborted) {
              try { controller.close(); } catch {}
              return;
            }
            sendChunk({
              candidates: [{ content: { role: "model", parts: [{ text: "done." }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 10, totalTokenCount: 24 },
            });
          } else {
            sendChunk({
              candidates: [{ content: { role: "model", parts: [{ text: replyText }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 9, totalTokenCount: 23 },
            });
          }
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
  });
  return {
    port: server.port,
    getReqCount: () => reqCount,
    getSawSteer: () => sawSteer,
    releaseHold: () => { holdRelease?.(); holdRelease = null; },
    stop: () => server.stop(true),
  };
}

async function runCliScenario(opts: {
  name: string;
  modelConfig: Record<string, unknown>;
  extraEnv: Record<string, string>;
  expectedReplyPrefix: string;
  stub: { getReqCount: () => number; getSawSteer: () => boolean; releaseHold: () => void };
}) {
  console.log(`\n=== Real CLI E2E: ${opts.name} via helmd-blood --alone ===`);
  const root = mkdtempSync(join(tmpdir(), `helm-real-${opts.name.toLowerCase()}-`));
  const homeDir = join(root, "home");
  const dataDir = join(root, "data");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const token = `tok_real_${opts.name.toLowerCase()}_123456`;

  let daemon = await startBlood(dataDir, homeDir, token, opts.extraEnv);
  try {
    // Configure the main agent role to use this real CLI
    const listed = await rpc(daemon.base, token, "agents.list", {});
    const roleId = listed.result?.defaultRoleId ?? listed.result?.roles?.[0]?.id;
    await rpc(daemon.base, token, "agents.upsert", {
      id: roleId,
      role: {
        slug: "helm",
        name: "Helm",
        description: `Real ${opts.name} E2E`,
        kind: "permanent",
        defaultDomain: "engineering",
        systemInstructions: "Reply concisely.",
        modelConfig: { ...opts.modelConfig, acpCwd: root },
        allowedTools: ["*"],
        allowedMcpServers: ["*"],
        policyProfile: { allowHighImpactAutonomy: false, askBeforeExternalSend: false },
      },
    });

    const thr = await rpc(daemon.base, token, "threads.create", { title: `Real ${opts.name} 3-turn + steer + stop + resume`, roleId });
    const tid = thr.result?.thread?.id;
    check(`${opts.name}: created thread`, Boolean(tid));

    // --- 1. Three-turn chat on the same thread ---
    for (let turn = 1; turn <= 3; turn++) {
      const sent = await rpc(daemon.base, token, "threads.send", { threadId: tid, content: `Turn ${turn} hello for ${opts.name}`, wake: true });
      const rid = sent.result?.runId ?? sent.result?.run?.id;
      if (!rid) throw new Error(`threads.send returned no runId: ${JSON.stringify(sent)}`);
      const fin = await waitForRunTerminal(daemon.base, token, rid, 45_000);
      const msgs = (await rpc(daemon.base, token, "threads.messages", { threadId: tid }))?.result?.items ?? [];
      const agentMsgs = msgs.filter((m: any) => m.authorType === "agent");
      const lastReply = agentMsgs[agentMsgs.length - 1]?.content ?? "";
      check(
        `${opts.name}: turn ${turn}/3 completed with stub reply`,
        fin.status === "completed" && lastReply.includes(opts.expectedReplyPrefix),
        `status=${fin.status} err=${fin.error ?? ""} reply=${lastReply.slice(0, 120)}`,
      );
    }

    // --- 2. Mid-turn steering ---
    const steerStart = await rpc(daemon.base, token, "threads.send", { threadId: tid, content: `HOLD_SLOW_TURN for ${opts.name} steer`, wake: true });
    const steerRid = steerStart.result?.runId ?? steerStart.result?.run?.id;
    if (!steerRid) throw new Error(`steer start returned no runId: ${JSON.stringify(steerStart)}`);
    await waitForRunStatus(daemon.base, token, steerRid, ["running", "completed", "failed"], 15_000);
    await Bun.sleep(400);
    await rpc(daemon.base, token, "threads.send", { threadId: tid, content: `STEER_PIVOT now for ${opts.name}`, steer: true, wake: true });
    await Bun.sleep(300);
    opts.stub.releaseHold();
    const steerFin = await waitForRunTerminal(daemon.base, token, steerRid, 45_000);
    // Drain any follow-up run queued if CLI finished before steer arrived
    const allRunsAfterSteer = (await rpc(daemon.base, token, "runs.list", { threadId: tid }))?.result?.items ?? [];
    for (const r of allRunsAfterSteer) {
      if (r.status === "queued" || r.status === "running") {
        await waitForRunTerminal(daemon.base, token, r.id, 35_000);
      }
    }
    const msgsAfterSteer = (await rpc(daemon.base, token, "threads.messages", { threadId: tid }))?.result?.items ?? [];
    const sawSteerInMsgs = msgsAfterSteer.some((m: any) => String(m.content ?? "").includes("STEERED_OK"));
    check(
      `${opts.name}: mid-turn steering completed cleanly`,
      steerFin.status === "completed" && (opts.stub.getSawSteer() || sawSteerInMsgs),
      `status=${steerFin.status} stubSawSteer=${opts.stub.getSawSteer()} sawInMsgs=${sawSteerInMsgs}`,
    );

    // --- 3. Stop (`runs.cancel`) mid-stream ---
    const stopStart = await rpc(daemon.base, token, "threads.send", { threadId: tid, content: `HOLD_SLOW_TURN for ${opts.name} cancel`, wake: true });
    const stopRid = stopStart.result?.runId ?? stopStart.result?.run?.id;
    if (!stopRid) throw new Error(`stop start returned no runId: ${JSON.stringify(stopStart)}`);
    await waitForRunStatus(daemon.base, token, stopRid, ["running", "completed", "failed"], 15_000);
    await Bun.sleep(400);
    const cancelRes = await rpc(daemon.base, token, "runs.cancel", { runId: stopRid });
    opts.stub.releaseHold();
    const stopFin = await waitForRunTerminal(daemon.base, token, stopRid, 20_000);
    check(
      `${opts.name}: stop (runs.cancel) cancels active run cleanly`,
      cancelRes.ok === true && stopFin.status === "cancelled",
      `cancelOk=${cancelRes.ok} status=${stopFin.status}`,
    );

    // --- 4. Restart `helmd-blood --alone` on the SAME dataDir and resume on the SAME thread ---
    await daemon.stop();
    daemon = await startBlood(dataDir, homeDir, token, opts.extraEnv);
    const beforeResumeMsgs = (await rpc(daemon.base, token, "threads.messages", { threadId: tid }))?.result?.items ?? [];
    const resumeSend = await rpc(daemon.base, token, "threads.send", { threadId: tid, content: `Turn 4 resume after helmd restart for ${opts.name}`, wake: true });
    const resumeRid = resumeSend.result?.runId ?? resumeSend.result?.run?.id;
    if (!resumeRid) throw new Error(`resume send returned no runId: ${JSON.stringify(resumeSend)}`);
    const resumeFin = await waitForRunTerminal(daemon.base, token, resumeRid, 45_000);
    const afterResumeMsgs = (await rpc(daemon.base, token, "threads.messages", { threadId: tid }))?.result?.items ?? [];
    const lastAfterResume = afterResumeMsgs.filter((m: any) => m.authorType === "agent").pop()?.content ?? "";
    check(
      `${opts.name}: resume after helmd-blood restart preserves thread & completes turn 4`,
      beforeResumeMsgs.length >= 6 && resumeFin.status === "completed" && lastAfterResume.includes(opts.expectedReplyPrefix),
      `beforeMsgs=${beforeResumeMsgs.length} status=${resumeFin.status} err=${resumeFin.error ?? ""} reply=${lastAfterResume.slice(0, 120)}`,
    );
  } finally {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const claudeBin = Bun.which("claude");
  const codexBin = resolveNativeCodexBin();
  const agyBin = Bun.which("agy");

  console.log(`Detected local CLIs: claude=${claudeBin ?? "missing"}, codex=${codexBin ?? "missing"}, agy=${agyBin ?? "missing"}`);

  if (claudeBin) {
    const stub = startFakeAnthropicServer();
    try {
      await runCliScenario({
        name: "Claude",
        modelConfig: { provider: "acp", acpPreset: "claude-acp", acpCommand: claudeBin, model: "claude-sonnet-4-6" },
        extraEnv: {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${stub.port}`,
          ANTHROPIC_API_KEY: "sk-ant-api03-dummy-local-test",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        expectedReplyPrefix: "CLAUDE_TURN_OK",
        stub,
      });
    } finally {
      stub.stop();
    }
  } else {
    console.log("SKIP: claude CLI not installed");
  }

  if (codexBin) {
    const stub = startFakeCodexServer();
    const codexHome = mkdtempSync(join(tmpdir(), "helm-real-codex-home-"));
    writeFileSync(
      join(codexHome, "config.toml"),
      `model_provider = "stub"\nmodel = "gpt-5.4"\n\n[model_providers.stub]\nname = "Stub"\nbase_url = "http://127.0.0.1:${stub.port}/v1"\nwire_api = "responses"\nenv_key = "OPENAI_API_KEY"\n`,
      "utf8",
    );
    try {
      await runCliScenario({
        name: "Codex",
        modelConfig: {
          provider: "acp",
          acpPreset: "codex-acp",
          acpCommand: codexBin,
          acpArgs: ["app-server", "--stdio"],
          model: "gpt-5.4",
        },
        extraEnv: {
          CODEX_HOME: codexHome,
          OPENAI_API_KEY: "sk-dummy-local-codex",
        },
        expectedReplyPrefix: "CODEX_TURN_OK",
        stub,
      });
    } finally {
      stub.stop();
      rmSync(codexHome, { recursive: true, force: true });
    }
  } else {
    console.log("SKIP: codex CLI not installed");
  }

  if (agyBin) {
    const stub = startFakeGeminiServer();
    const agyGeminiDir = mkdtempSync(join(tmpdir(), "helm-real-agy-gdir-"));
    mkdirSync(join(agyGeminiDir, "antigravity-cli"), { recursive: true });
    writeFileSync(join(agyGeminiDir, "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "gemini" }), { mode: 0o600 });
    try {
      await runCliScenario({
        name: "Agy",
        modelConfig: {
          provider: "acp",
          acpPreset: "antigravity-acp",
          acpCommand: agyBin,
          acpArgs: ["acp", "--gemini-dir", agyGeminiDir],
          model: "Gemini 3.1 Pro (Low)",
        },
        extraEnv: {
          GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${stub.port}`,
          GEMINI_API_KEY: "dummy-local-gemini-key",
        },
        expectedReplyPrefix: "AGY_TURN_OK",
        stub,
      });
    } finally {
      stub.stop();
      rmSync(agyGeminiDir, { recursive: true, force: true });
    }
  } else {
    console.log("SKIP: agy CLI not installed");
  }

  console.log(`\nReal CLI E2E Summary: ${passed} passed, ${failed} failed`);
  if (failures.length > 0) {
    console.error("FAILURES:");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

await main();
