#!/usr/bin/env bun
/**
 * Round 2 Pillar 1 E2E Verification against `helmd-blood --alone`:
 *   1. Direct-API multi-turn tool loop over local TLS (`helm_task_create` -> tool_result -> final reply)
 *   2. `helm_request_secret` parking run in `waiting_input` -> `secrets.requests.submit` -> resumed to `completed`
 *   3. `board.dispatch` (`requestId` idempotency, task status -> `working`, task thread created)
 *   4. `message.live` snapshot on `/ws` reconnect during active streaming turn
 *   5. Stand-in system note (`authorType: "system"`, `authorId: "helm-continuity"`) posted once per stretch
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");
const MOCK_ACP = join(ROOT, "packages/daemon/src/__tests__/fixtures/mock-acp-agent.ts");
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

function generateCaAndLeafCert(dir: string) {
  const caKey = join(dir, "ca.key");
  const caCert = join(dir, "ca.pem");
  const srvKey = join(dir, "srv.key");
  const srvCsr = join(dir, "srv.csr");
  const srvCert = join(dir, "srv.pem");
  const extFile = join(dir, "srv.ext");
  const run = (args: string[]) => {
    const r = spawnSync("openssl", args, { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  };
  run(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", caKey, "-out", caCert, "-days", "1", "-nodes", "-subj", "/CN=Helm R2 CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
  run(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", srvKey, "-out", srvCsr, "-nodes", "-subj", "/CN=localhost"]);
  writeFileSync(extFile, "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n");
  run(["x509", "-req", "-in", srvCsr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial", "-out", srvCert, "-days", "1", "-extfile", extFile]);
  return { caPath: caCert, keyPem: readFileSync(srvKey, "utf8"), certPem: readFileSync(srvCert, "utf8") };
}

async function getFreePort(): Promise<number> {
  const s = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function startBlood(home: string, port: number, token: string, extraEnv: Record<string, string> = {}) {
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
        HELM_DELTA_BATCH_MS: "20",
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

async function rpc(base: string, token: string, method: string, params: Record<string, unknown> = {}) {
  const r = await fetch(`${base}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ id: "1", method, params }),
  });
  return (await r.json()) as any;
}

async function waitRunTerminal(base: string, token: string, runId: string, timeoutMs = 15000) {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    const res = await rpc(base, token, "runs.get", { runId });
    const st = res?.result?.run?.status;
    if (st === "completed" || st === "failed" || st === "cancelled") return res.result.run;
    await Bun.sleep(40);
  }
  throw new Error(`Run ${runId} timed out`);
}

async function main() {
  const home = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-r2-rt-"));
  const { caPath, keyPem, certPem } = generateCaAndLeafCert(home);
  const token = "r2_owner_token_0123456789abcdef";

  // Local HTTPS fake Anthropic server that drives:
  //   - Turn 1 on "CREATE_TASK" -> tool_use `helm_task_create`, Turn 2 -> final text confirming task created
  //   - Turn 1 on "ASK_SECRET"  -> tool_use `helm_request_secret`, Turn 2 -> final text confirming secret stored
  let lastToolResultsSeen: any[] = [];
  const fakeAnthropic = Bun.serve({
    port: 0,
    tls: { key: keyPem, cert: certPem },
    async fetch(req) {
      const body = (await req.json()) as any;
      const msgs: any[] = body.messages ?? [];
      const flat = JSON.stringify(msgs);
      const hasToolResult = msgs.some((m) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "tool_result"));
      if (hasToolResult) {
        lastToolResultsSeen = msgs;
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 40 } } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All done after tool execution!" } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } })}\n\n`,
          `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        ].join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      if (flat.includes("ASK_SECRET")) {
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 20 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_sec_1", name: "helm_request_secret", input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ name: "stripe_test_key", label: "Stripe Key", reason: "Needed for test" }) } })}\n\n`,
          `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } })}\n\n`,
          `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        ].join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      // Default: CREATE_TASK tool loop
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 25 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_task_1", name: "helm_task_create", input: {} } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ title: "Tool Loop Task", priority: "high" }) } })}\n\n`,
        `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 18 } })}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });

  const port = await getFreePort();
  const daemon = await startBlood(home, port, token, {
    HELM_TEST_CA_PEM: caPath,
  });

  try {
    console.log("=== Pillar 1 Runtime Completeness E2E ===");

    // 1. Direct-API multi-turn tool loop over local TLS (configure the single canonical Helm agent `agt_00000000000000000000000001`)
    const up1 = await rpc(daemon.base, token, "agents.upsert", {
      role: {
        id: "agt_00000000000000000000000001",
        name: "Helm",
        slug: "helm",
        modelConfig: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          baseUrl: `https://127.0.0.1:${fakeAnthropic.port}`,
          apiKey: "test-local-key",
          standInNote: "Answered by API Loop Stand-In on this computer.",
        },
      },
    });
    const apiAgentId = up1.result?.role?.id ?? "agt_00000000000000000000000001";
    const t1 = await rpc(daemon.base, token, "threads.create", { title: "Tool Loop Test" });
    const tid1 = t1.result.thread.id;
    await rpc(daemon.base, token, "threads.send", { threadId: tid1, content: "CREATE_TASK please", wake: false });
    const d1 = await rpc(daemon.base, token, "run.dispatch", { threadId: tid1, agentId: apiAgentId });
    const rid1 = d1.result?.run?.id ?? d1.result?.runId;
    if (!rid1) throw new Error(`d1 failed: up1=${JSON.stringify(up1)} d1=${JSON.stringify(d1)}`);
    const run1 = await waitRunTerminal(daemon.base, token, rid1);
    check("Direct-API tool loop completes", run1.status === "completed", JSON.stringify(run1));
    const tasksRes = await rpc(daemon.base, token, "tasks.list", {});
    const createdTask = (tasksRes.result?.items ?? []).find((t: any) => t.title === "Tool Loop Task");
    check("Direct-API tool loop persisted helm_task_create in SQLite op-log", Boolean(createdTask), JSON.stringify(tasksRes.result));
    const msgs1 = (await rpc(daemon.base, token, "threads.messages", { threadId: tid1 })).result?.items ?? [];
    const agentMsg1 = msgs1.find((m: any) => m.authorType === "agent");
    check("Direct-API tool loop posted final answer after tool_result", agentMsg1?.content?.includes("All done after tool execution!"), JSON.stringify(agentMsg1));
    check("Direct-API tool loop recorded toolCalls on reply", Array.isArray(agentMsg1?.toolCalls) && agentMsg1.toolCalls.length === 1 && agentMsg1.toolCalls[0].tool === "helm_task_create", JSON.stringify(agentMsg1?.toolCalls));

    // 5. Stand-in system note posted ONCE per stretch
    const sysNotes1 = msgs1.filter((m: any) => m.authorType === "system" && m.authorId === "helm-continuity");
    check("Stand-in note posted on first stand-in reply", sysNotes1.length === 1 && sysNotes1[0].content.includes("Answered by API Loop Stand-In"), JSON.stringify(sysNotes1));
    // Send a 2nd turn in the SAME stand-in stretch -> must NOT duplicate the stand-in note!
    await rpc(daemon.base, token, "threads.send", { threadId: tid1, content: "CREATE_TASK second turn", wake: false });
    const d1b = await rpc(daemon.base, token, "run.dispatch", { threadId: tid1, agentId: apiAgentId });
    await waitRunTerminal(daemon.base, token, d1b.result?.run?.id ?? d1b.result?.runId);
    const msgs1b = (await rpc(daemon.base, token, "threads.messages", { threadId: tid1 })).result?.items ?? [];
    const sysNotes1b = msgs1b.filter((m: any) => m.authorType === "system" && m.authorId === "helm-continuity");
    check("Stand-in note posted ONCE per continuous stretch (not duplicated)", sysNotes1b.length === 1, `count=${sysNotes1b.length}`);

    // 2. `helm_request_secret` parks run in `waiting_input`, resumes cleanly on `secrets.requests.submit`
    const t2 = await rpc(daemon.base, token, "threads.create", { title: "Secret Park Test" });
    const tid2 = t2.result.thread.id;
    await rpc(daemon.base, token, "threads.send", { threadId: tid2, content: "ASK_SECRET now", wake: false });
    const d2 = await rpc(daemon.base, token, "run.dispatch", { threadId: tid2, agentId: apiAgentId });
    const rid2 = d2.result?.run?.id ?? d2.result?.runId;

    let parkedStatus = "";
    let pendingReqId = "";
    for (let i = 0; i < 100; i++) {
      const rget = await rpc(daemon.base, token, "runs.get", { runId: rid2 });
      const reqs = await rpc(daemon.base, token, "secrets.requests.list", {});
      const list = reqs.result?.requests ?? [];
      if (rget.result?.run?.status === "waiting_input" && list.length > 0) {
        parkedStatus = rget.result.run.status;
        pendingReqId = list[0].id;
        break;
      }
      await Bun.sleep(40);
    }
    check("helm_request_secret parks run in waiting_input", parkedStatus === "waiting_input" && pendingReqId.length > 0, `status=${parkedStatus} reqId=${pendingReqId}`);

    const secretSentinel = "sk_test_never_leak_99887766";
    const subRes = await rpc(daemon.base, token, "secrets.requests.submit", { requestId: pendingReqId, value: secretSentinel });
    check("secrets.requests.submit succeeds", subRes.result?.ok === true, JSON.stringify(subRes));
    const run2 = await waitRunTerminal(daemon.base, token, rid2);
    check("Parked run resumes and completes after secret submission", run2.status === "completed", JSON.stringify(run2));
    // Verify secret value is NOT leaked in thread messages!
    const msgs2 = (await rpc(daemon.base, token, "threads.messages", { threadId: tid2 })).result?.items ?? [];
    check("Submitted secret value never appears in thread messages", !JSON.stringify(msgs2).includes(secretSentinel));
    const secList = await rpc(daemon.base, token, "secrets.list", {});
    check("Submitted secret is stored in SecretStore", JSON.stringify(secList).includes("stripe_test_key"), JSON.stringify(secList));

    // 3. `board.dispatch` (`requestId` idempotency, task thread creation, status -> `working`)
    const tkRes = await rpc(daemon.base, token, "tasks.create", { title: "Board Dispatch Target", status: "queued" });
    const tkId = tkRes.result.task.id;
    const bd1 = await rpc(daemon.base, token, "board.dispatch", { taskId: tkId, requestId: "req-idem-1", agentId: apiAgentId });
    const bd2 = await rpc(daemon.base, token, "board.dispatch", { taskId: tkId, requestId: "req-idem-1", agentId: apiAgentId });
    check("board.dispatch starts run & transitions task to working", Boolean(bd1.result?.runId) && Boolean(bd1.result?.threadId), JSON.stringify(bd1));
    check("board.dispatch requestId is idempotent", bd1.result?.runId === bd2.result?.runId, `1=${bd1.result?.runId} 2=${bd2.result?.runId}`);
    if (bd1.result?.runId) await waitRunTerminal(daemon.base, token, bd1.result.runId);
    const tkAfter = await rpc(daemon.base, token, "tasks.get", { id: tkId });
    check("board.dispatch transitioned task status to working", tkAfter.result?.task?.status === "working", JSON.stringify(tkAfter.result?.task));

    // 4. `message.live` snapshot on `/ws` reconnect during active slow streaming turn
    const up4 = await rpc(daemon.base, token, "agents.upsert", {
      role: {
        id: "agt_00000000000000000000000001",
        name: "Helm",
        slug: "helm",
        modelConfig: {
          provider: "acp",
          acpPreset: "custom",
          acpCommand: BUN_BIN,
          acpArgs: [MOCK_ACP],
          acpCwd: home,
        },
      },
    });
    const slowAgentId = up4.result?.role?.id ?? "agt_00000000000000000000000001";
    const t4 = await rpc(daemon.base, token, "threads.create", { title: "Live Reconnect Test" });
    const tid4 = t4.result.thread.id;
    await rpc(daemon.base, token, "threads.send", { threadId: tid4, content: "SLOW please", wake: false });
    const d4 = await rpc(daemon.base, token, "run.dispatch", { threadId: tid4, agentId: slowAgentId });
    const rid4 = d4.result?.run?.id ?? d4.result?.runId;

    // Wait until agents.live_messages shows streamed chunk ("working…")
    let liveReady = false;
    for (let i = 0; i < 100; i++) {
      const lm = await rpc(daemon.base, token, "agents.live_messages", {});
      if ((lm.result?.messages ?? []).some((m: any) => m.runId === rid4 && String(m.text ?? m.content ?? "").includes("working"))) {
        liveReady = true;
        break;
      }
      await Bun.sleep(40);
    }
    check("agents.live_messages tracks active streaming message", liveReady);

    // Connect a FRESH WebSocket mid-run and assert `message.live` contains the live streaming text!
    const liveSnap = await new Promise<any>((resolveWs, rejectWs) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
      const timer = setTimeout(() => { ws.close(); rejectWs(new Error("ws timeout")); }, 5000);
      ws.onopen = () => {
        ws.send(JSON.stringify({ kind: "subscribe", topics: ["threads", "runs"], afterSeq: 0 }));
      };
      ws.onmessage = (ev) => {
        const frame = JSON.parse(String(ev.data));
        if (frame?.event?.type === "message.live") {
          clearTimeout(timer);
          ws.close();
          resolveWs(frame.event.messages);
        }
      };
      ws.onerror = (e) => { clearTimeout(timer); rejectWs(e); };
    });
    check("Reconnecting /ws receives populated message.live snapshot", Array.isArray(liveSnap) && liveSnap.some((m: any) => m.runId === rid4 && String(m.text ?? m.content ?? "").includes("working")), JSON.stringify(liveSnap));

    // Cancel the slow run cleanly & verify live trace clears
    await rpc(daemon.base, token, "runs.cancel", { runId: rid4 });
    await waitRunTerminal(daemon.base, token, rid4);
    const lmAfter = await rpc(daemon.base, token, "agents.live_messages", {});
    check("message.live clears after run finishes", !(lmAfter.result?.messages ?? []).some((m: any) => m.runId === rid4), JSON.stringify(lmAfter.result));

    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    daemon.proc.kill("SIGTERM");
    await Bun.sleep(200);
    daemon.proc.kill("SIGKILL");
    fakeAnthropic.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

await main();
