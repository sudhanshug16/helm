#!/usr/bin/env bun
/**
 * A real ACP agent process for tests: JSON-RPC 2.0 over NDJSON on stdio.
 * Every inbound frame is appended to $MOCK_ACP_LOG. Prompt keywords drive
 * behavior: MCPCHECK, PERMISSION:<kind>, SLOW, SLOWTOOLS (text + tool calls, then
 * waits for cancel), SLOWSTOP (takes a while to stop), SILENT (first turn: no output until cancel), FSWRITE:<abs path>, WORK:<abs path> (a background
 * command that is done once that file exists; THENWRITE keeps writing after it, until cancel), FETCH:<abs path> (the same with
 * a real command, which writes a line to that file every 0.1 s and is done after 600, or once <abs path>.end exists),
 * BREAKS (a text and a tool call, and then it fails once it was stopped for a while, as a dead connection does),
 * SHELL:<command>:END (a tool that runs it in a process group of its own); a prompt that goes on with a turn
 * (<helm-go-on>) only says so;
 * anything else streams a greeting with thought/tool/plan/usage updates.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

type Msg = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any; result?: any; error?: any };

const LOG = process.env.MOCK_ACP_LOG;
const log = (dir: "in" | "out", m: unknown) => {
  if (LOG) appendFileSync(LOG, `${JSON.stringify({ dir, m })}\n`);
};
const send = (m: Msg) => {
  log("out", m);
  process.stdout.write(`${JSON.stringify(m)}\n`);
};

const sessions = new Map<string, { turns: number; mcpServers: any[]; cancelled: boolean; onCancel?: () => void; work?: Promise<void>; progress?: () => number; handOver?: () => void }>();
/** How it takes a message for a running turn: `ext` (OpenCode), `prompt` (Antigravity), else not at all. */
const STEER = process.argv.find((arg) => arg.startsWith("--steer="))?.split("=")[1];
const pending = new Map<number, (m: Msg) => void>();
let nextOut = 1000;
let nextSession = 1;

const request = (method: string, params: unknown) =>
  new Promise<Msg>((resolve) => {
    const id = nextOut++;
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
const update = (sessionId: string, u: Record<string, unknown>) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const chunk = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const MODEL_OPTION = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "mock-small",
  options: [{ value: "mock-small", name: "Small" }, { value: "mock-large", name: "Large" }],
};

async function prompt(id: Msg["id"], params: any): Promise<void> {
  const sid = String(params.sessionId);
  const s = sessions.get(sid);
  if (!s) return send({ jsonrpc: "2.0", id, error: { code: -32002, message: "unknown session" } });
  s.turns++;
  s.cancelled = false;
  const text: string = (params.prompt ?? []).map((b: any) => (b.type === "text" ? b.text : "")).join("\n");
  const done = (stopReason: string, extra: Record<string, unknown> = {}) => send({ jsonrpc: "2.0", id, result: { stopReason, ...extra } });

  if (text.includes("<helm-go-on>")) {
    chunk(sid, "Went on and finished.");
    return done("end_turn");
  }

  const shell = text.match(/SHELL:(.+?):END/s)?.[1];
  if (shell) {
    chunk(sid, "Running it.");
    const toolCallId = `sh-${s.turns}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "Bash", kind: "execute", status: "in_progress", rawInput: { command: shell } });
    // As Claude Code and Codex do: the shell leads a group of its own.
    await Bun.spawn(["/bin/sh", "-c", shell], { detached: true, stdout: "ignore" }).exited;
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: { exitCode: 0 } });
    chunk(sid, "The shell is done.");
    return done("end_turn");
  }

  if (text.includes("BREAKS")) {
    chunk(sid, "A long report so far.");
    const toolCallId = `report-${s.turns}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: "Read", kind: "read", status: "in_progress", rawInput: { path: "a.txt" } });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: { ok: true } });
    for (let last = Date.now(); Date.now() - last < 400; await Bun.sleep(20)) last = Date.now();
    return send({ jsonrpc: "2.0", id, error: { code: -32000, message: "API Error: the connection was closed" } });
  }

  if (text.includes("MCPCHECK")) {
    const http = s.mcpServers.find((m) => m.type === "http");
    const headers = Object.fromEntries((http?.headers ?? []).map((h: any) => [h.name, h.value]));
    const call = async (body: unknown, sessionHeader?: string) => {
      const res = await fetch(http.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers, ...(sessionHeader ? { "mcp-session-id": sessionHeader } : {}) },
        body: JSON.stringify(body),
      });
      return { res, body: (await res.json()) as any };
    };
    const init = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock", version: "1" } } });
    const sess = init.res.headers.get("mcp-session-id") ?? undefined;
    const list = await call({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sess);
    const names: string[] = list.body.result.tools.map((t: any) => t.name);
    const created = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "helm_task_create", arguments: { title: "Filed by ACP agent" } } }, sess);
    chunk(sid, `mcp tools: ${names.length}; has helm_task_create: ${names.includes("helm_task_create")}; task created: ${!created.body.result.isError}`);
    return done("end_turn");
  }

  const perm = text.match(/PERMISSION:(\w+)/);
  if (perm) {
    const kind = perm[1];
    const toolCallId = `tc-${s.turns}`;
    // FORCEPUSH: a high-impact command (force-push a feature branch) instead of the in-workspace cleanup.
    const command = text.includes("FORCEPUSH") ? "git push --force origin feat/login" : "rm -rf build";
    update(sid, { sessionUpdate: "tool_call", toolCallId, title: `Run ${command} (${kind})`, kind, status: "pending", rawInput: { command } });
    const options = [
      { optionId: "opt-allow-once", name: "Allow", kind: "allow_once" },
      { optionId: "opt-allow-always", name: "Always allow", kind: "allow_always" },
      { optionId: "opt-reject-once", name: "Reject", kind: "reject_once" },
      { optionId: "opt-reject-always", name: "Always reject", kind: "reject_always" },
    ];
    const res = await request("session/request_permission", { sessionId: sid, toolCall: { toolCallId }, options });
    const outcome = res.result?.outcome;
    if (outcome?.outcome === "cancelled" || s.cancelled) {
      update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      return done("cancelled");
    }
    const chosen = options.find((o) => o.optionId === outcome?.optionId)?.kind ?? "unknown";
    const allowed = chosen.startsWith("allow");
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "completed" : "failed", rawOutput: allowed ? { exitCode: 0 } : undefined });
    chunk(sid, `permission:${chosen}`);
    return done("end_turn");
  }

  const fsw = text.match(/FSWRITE:(\S+)/);
  if (fsw) {
    const res = await request("fs/write_text_file", { sessionId: sid, path: fsw[1], content: "written by mock acp\n" });
    chunk(sid, res.error ? `fs error: ${res.error.message}` : "fs ok");
    return done("end_turn");
  }

  if (text.includes("PARAGRAPHS")) {
    chunk(sid, "Checking the page.");
    update(sid, { sessionUpdate: "tool_call", toolCallId: `para-a-${s.turns}`, title: "Snapshot", kind: "fetch", status: "in_progress" });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: `para-a-${s.turns}`, status: "completed" });
    chunk(sid, "Found the order.");
    chunk(sid, " Opening it.");
    update(sid, { sessionUpdate: "tool_call", toolCallId: `para-b-${s.turns}`, title: "Click", kind: "fetch", status: "completed" });
    chunk(sid, "\nDone.");
    return done("end_turn");
  }

  const waitCancel = () => new Promise<void>((r) => {
    s.onCancel = r;
    if (s.cancelled) r();
  });

  // Antigravity: a prompt during a turn takes that turn over, with its commands.
  if (STEER === "prompt" && s.work && !/(WORK|FETCH):/.test(text)) {
    s.handOver?.();
    chunk(sid, s.progress ? `It has ${s.progress()} of 600 parts, and goes on.` : `answer to: ${text}`);
    await Promise.race([s.work, waitCancel()]);
    if (!s.cancelled) chunk(sid, "the command is done");
    return done(s.cancelled ? "cancelled" : "end_turn", { usage: { inputTokens: 1, outputTokens: 1 } });
  }

  const work = text.match(/(WORK|FETCH):(\S+)/);
  if (work) {
    const file = work[2]!;
    const fetching = work[1] === "FETCH"
      ? Bun.spawn(["sh", "-c", 'i=0; while [ $i -lt 600 ] && [ ! -e "$1.end" ]; do i=$((i+1)); echo "part $i of 600" >> "$1"; sleep 0.1; done', "fetch", file])
      : undefined;
    const written = () => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    s.progress = fetching && (() => written().length);
    const call = { sessionUpdate: "tool_call_update", toolCallId: `work-${s.turns}` };
    const settle = (status: string) => update(sid, { ...call, status });
    s.work = (async () => {
      let shown = "";
      while ((fetching ? fetching.exitCode === null : !existsSync(file)) && !s.cancelled) {
        const line = fetching && written().at(-1);
        if (line && line !== shown) update(sid, { ...call, content: [{ type: "content", content: { type: "text", text: (shown = line) } }] });
        await new Promise((r) => setTimeout(r, fetching ? 200 : 20));
      }
      fetching?.kill();
      // Like the real ones, it calls what a cancel ended "failed".
      settle(s.cancelled ? "failed" : "completed");
      s.work = undefined;
    })();
    update(sid, { ...call, sessionUpdate: "tool_call", title: "fetch-model big", kind: "execute", status: "in_progress", rawInput: { CommandLine: "fetch-model big", toolSummary: "Download the big model" } });
    chunk(sid, "Download started.");
    const handedOver = new Promise<void>((r) => (s.handOver = r));
    await Promise.race([s.work, handedOver]);
    if (!s.cancelled && text.includes("THENWRITE")) {
      chunk(sid, "Writing it all down");
      await waitCancel();
    }
    return done(s.cancelled ? "cancelled" : "end_turn", { usage: { inputTokens: 1, outputTokens: 1 } });
  }

  if (text.includes("SILENT") && s.turns === 1) {
    // First turn only: no output at all until cancelled.
    await waitCancel();
    return done("cancelled");
  }

  if (text.includes("SLOWTOOLS")) {
    // Commentary, one finished tool call, one still running, then wait for cancel.
    chunk(sid, "Driving the browser.");
    update(sid, { sessionUpdate: "tool_call", toolCallId: `bt-a-${s.turns}`, title: "helm_browser_action click", kind: "fetch", status: "in_progress" });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: `bt-a-${s.turns}`, status: "completed", rawOutput: { ok: true } });
    update(sid, { sessionUpdate: "tool_call", toolCallId: `bt-b-${s.turns}`, title: "helm_browser_action snapshot", kind: "fetch", status: "in_progress" });
    await waitCancel();
    return done("cancelled");
  }

  if (text.includes("SLOW")) {
    chunk(sid, "working…");
    await waitCancel();
    if (text.includes("SLOWSTOP")) await new Promise((r) => setTimeout(r, 300));
    return done("cancelled");
  }

  update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering" } });
  update(sid, { sessionUpdate: "plan", entries: [{ content: "Greet", priority: "high", status: "in_progress" }] });
  update(sid, { sessionUpdate: "tool_call", toolCallId: `read-${s.turns}`, title: "Read README.md", kind: "read", status: "in_progress", locations: [{ path: "/tmp/README.md" }] });
  update(sid, { sessionUpdate: "tool_call_update", toolCallId: `read-${s.turns}`, status: "completed", rawOutput: { bytes: 42 } });
  for (const part of ["Hello", " from", " mock ACP", ` (turn ${s.turns}, session ${sid})`]) chunk(sid, part);
  update(sid, { sessionUpdate: "usage_update", used: 100, size: 1000, cost: { amount: 0.01 * s.turns, currency: "USD" } });
  return done("end_turn", { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedReadTokens: 2 } });
}

function onMessage(m: Msg): void {
  log("in", m);
  if (m.method === undefined) {
    if (typeof m.id === "number") pending.get(m.id)?.(m);
    return;
  }
  const { id, method, params } = m;
  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false, mcpCapabilities: { http: process.env.MOCK_ACP_HTTP !== "0", sse: false }, promptCapabilities: {} },
          authMethods: [],
          agentInfo: { name: "mock-acp", version: "9.9.9" },
          ...(STEER === "ext" && { _meta: { steering: { supported: true } } }),
        },
      });
    case "session/new": {
      const sessionId = `mock-sess-${nextSession++}`;
      sessions.set(sessionId, { turns: 0, mcpServers: params?.mcpServers ?? [], cancelled: false });
      const modeFixture = process.argv.find((arg) => arg.startsWith("--test-modes="))?.split("=")[1];
      const defaults = [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }];
      const modeOptions = modeFixture === "config" ? [...defaults, { id: "full-access", name: "Full access" }] : defaults;
      const configOptions = [MODEL_OPTION, ...(modeFixture === "config" ? [{
        id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: modeOptions.map(({ id, name }) => ({ value: id, name })),
      }] : [])];
      const modes = modeFixture === "legacy" ? { currentModeId: "default", availableModes: modeOptions } : undefined;
      return send({ jsonrpc: "2.0", id, result: { sessionId, configOptions, modes } });
    }
    case "session/set_config_option":
      return send({ jsonrpc: "2.0", id, result: { configOptions: [{ ...MODEL_OPTION, currentValue: params.value }] } });
    case "session/set_mode":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "session/prompt":
      void prompt(id, params);
      return;
    case "_session/steering": {
      const running = STEER === "ext" && sessions.get(String(params?.sessionId))?.work;
      if (STEER !== "ext") return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      send({ jsonrpc: "2.0", id, result: running ? { outcome: "injected" } : { outcome: "promptRequired", reason: "noRunningTurn" } });
      if (running) chunk(String(params.sessionId), `answer to: ${params.prompt[0].text}`);
      return;
    }
    case "session/cancel": {
      const s = sessions.get(String(params?.sessionId));
      if (s) {
        s.cancelled = true;
        s.onCancel?.();
      }
      return;
    }
    default:
      if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buf = "";
process.stdin.on("data", (c: Buffer) => {
  buf += c.toString("utf8");
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) onMessage(JSON.parse(line) as Msg);
  }
});
process.stdin.on("end", () => process.exit(0));
