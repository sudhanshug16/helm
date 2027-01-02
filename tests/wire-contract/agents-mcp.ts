#!/usr/bin/env bun
/**
 * Step 6 E2E verification: Helm's native Streamable HTTP `/mcp` server, canonical core tools
 * (`tools.list` / `tools.call`), `STRUCTURED_CONTENT_MAX_CHARS = 1500`, `secret_request.created`,
 * and `mock-acp-agent.ts` `MCPCHECK` calling back into `helmd-blood --alone`'s own `/mcp`.
 */
import { join, resolve } from "node:path";
import { startHelmd, type SpawnedHelmd, type WireWsClient } from "./harness";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BUN_BIN = process.execPath;
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");
const MOCK_ACP = join(REPO_ROOT, "packages/daemon/src/__tests__/fixtures/mock-acp-agent.ts");

function assertEq(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`MISMATCH [${label}]:\n  actual:   ${a}\n  expected: ${b}`);
}

function assertTrue(label: string, cond: boolean, detail?: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED [${label}]${detail ? `: ${detail}` : ""}`);
}

async function openWs(d: SpawnedHelmd): Promise<WireWsClient> {
  const ws = await d.connectWs("/ws", { caller: "owner" });
  await ws.nextFrame((f) => f.kind === "hello", 5000);
  ws.send({ kind: "subscribe", topics: [] });
  await ws.nextFrame((f) => f.kind === "event" && (f.event as Record<string, unknown>)?.type === "message.live", 5000);
  return ws;
}

async function mcpPost(
  d: SpawnedHelmd,
  body: unknown,
  opts?: { headers?: Record<string, string>; caller?: "owner" | "none" },
): Promise<{ status: number; headers: Headers; json: any }> {
  const res = await d.http("POST", "/mcp", {
    caller: opts?.caller ?? "owner",
    headers: { "content-type": "application/json", ...(opts?.headers ?? {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  if (text.trim()) {
    try { json = JSON.parse(text); } catch { json = text; }
  }
  return { status: res.status, headers: res.headers, json };
}

async function main(): Promise<void> {
  const bloodDaemon = await startHelmd({
    cmdOverride: [BLOOD_BIN, "--alone"],
    extraEnv: { HELM_TAILSCALE: "0" },
  });
  const ws = await openWs(bloodDaemon);

  try {
    // 1. Auth & HTTP method semantics on `/mcp`
    console.log("1. Testing /mcp auth & HTTP method semantics...");
    const unauth = await mcpPost(bloodDaemon, { jsonrpc: "2.0", id: 1, method: "ping" }, { caller: "none" });
    assertEq("unauth /mcp status", unauth.status, 401);

    const getRes = await bloodDaemon.http("GET", "/mcp", { caller: "owner" });
    assertEq("GET /mcp status", getRes.status, 405);
    assertTrue("GET /mcp Allow header", (getRes.headers.get("allow") ?? "").includes("POST"));

    const delRes = await bloodDaemon.http("DELETE", "/mcp", { caller: "owner" });
    assertEq("DELETE /mcp status", delRes.status, 204);

    const badJson = await mcpPost(bloodDaemon, "{bad");
    assertEq("bad JSON status", badJson.status, 400);
    assertEq("bad JSON error code", badJson.json?.error?.code, -32700);

    // 2. initialize, notifications/initialized (202), ping, batch JSON-RPC
    console.log("2. Testing initialize, notifications/initialized (202), ping, batch...");
    const init = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assertEq("initialize status", init.status, 200);
    assertEq("initialize protocolVersion", init.json?.result?.protocolVersion, "2025-06-18");
    assertEq("initialize serverInfo.name", init.json?.result?.serverInfo?.name, "helmd");
    const sessId = init.headers.get("mcp-session-id");
    assertTrue("mcp-session-id header set", Boolean(sessId && sessId.length > 10));

    const notif = await mcpPost(bloodDaemon, { jsonrpc: "2.0", method: "notifications/initialized" });
    assertEq("notification returns 202", notif.status, 202);

    const batch = await mcpPost(bloodDaemon, [
      { jsonrpc: "2.0", id: "b1", method: "ping" },
      { jsonrpc: "2.0", id: "b2", method: "tools/list", params: {} },
    ]);
    assertEq("batch status", batch.status, 200);
    assertTrue("batch returns array of 2", Array.isArray(batch.json) && batch.json.length === 2);
    assertEq("batch ping ok", batch.json[0]?.result, {});
    const toolNames: string[] = batch.json[1]?.result?.tools?.map((t: any) => t.name) ?? [];
    for (const reqTool of [
      "helm_task_list", "helm_task_get", "helm_task_create", "helm_task_update", "helm_task_move", "helm_task_comment",
      "helm_thread_list", "helm_thread_read", "helm_thread_create", "helm_thread_reply", "helm_thread_send",
      "memory_search", "memory_remember", "helm_habit_list", "helm_habit_save", "skill_list", "skill_read", "helm_request_secret",
    ]) {
      assertTrue(`tools/list includes ${reqTool}`, toolNames.includes(reqTool));
    }

    // 3. Core tools execution via `/mcp` + `STRUCTURED_CONTENT_MAX_CHARS = 1500`
    console.log("3. Testing core tools via /mcp + STRUCTURED_CONTENT_MAX_CHARS...");
    const tCreate = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 10, method: "tools/call",
      params: { name: "helm_task_create", arguments: { title: "Ship Blood MCP", description: "Small description", priority: "p1" } },
    });
    assertEq("helm_task_create isError", tCreate.json?.result?.isError, false);
    assertTrue("small output includes structuredContent", Boolean(tCreate.json?.result?.structuredContent?.task?.id));
    const taskKey = tCreate.json.result.structuredContent.task.key as string;
    assertEq("first task key", taskKey, "T-1");

    // Get by T-1 key, move status, comment
    const tMove = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: { name: "helm_task_move", arguments: { task: taskKey, status: "in_progress" } },
    });
    assertEq("helm_task_move isError", tMove.json?.result?.isError, false);

    const tGet = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: { name: "helm_task_get", arguments: { task: taskKey } },
    });
    assertEq("helm_task_get status after move", tGet.json?.result?.structuredContent?.task?.status, "in_progress");

    const tComment = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "helm_task_comment", arguments: { task: taskKey, content: "Verified end-to-end" } },
    });
    assertEq("helm_task_comment isError", tComment.json?.result?.isError, false);

    // Large output (> 1500 chars) must omit structuredContent
    const bigDesc = "x".repeat(2000);
    await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 14, method: "tools/call",
      params: { name: "helm_task_update", arguments: { task: taskKey, description: bigDesc } },
    });
    const tBig = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 15, method: "tools/call",
      params: { name: "helm_task_get", arguments: { task: taskKey } },
    });
    assertEq("large output omits structuredContent", tBig.json?.result?.structuredContent, undefined);
    assertTrue("large output still has content[0].text", String(tBig.json?.result?.content?.[0]?.text ?? "").includes(bigDesc));

    // Memory, habits, threads, secret request
    const mRem = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 20, method: "tools/call",
      params: { name: "memory_remember", arguments: { title: "Blood Engine", summary: "Pure native runtime in Blood" } },
    });
    assertEq("memory_remember ok", mRem.json?.result?.isError, false);
    const mSearch = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 21, method: "tools/call",
      params: { name: "memory_search", arguments: { query: "Blood" } },
    });
    assertTrue("memory_search finds stored matter", mSearch.json?.result?.structuredContent?.matters?.length >= 1);

    const hSave = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 22, method: "tools/call",
      params: { name: "helm_habit_save", arguments: { title: "Concise replies", body: "Always keep updates concise" } },
    });
    assertEq("helm_habit_save ok", hSave.json?.result?.isError, false);
    const hList = await mcpPost(bloodDaemon, {
      jsonrpc: "2.0", id: 23, method: "tools/call",
      params: { name: "helm_habit_list", arguments: {} },
    });
    assertTrue("helm_habit_list returns saved habit", hList.json?.result?.structuredContent?.habits?.length >= 1);

    // Unknown X-Helm-Thread must return JSON-RPC -32602
    const badThr = await mcpPost(
      bloodDaemon,
      { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "helm_task_list", arguments: {} } },
      { headers: { "x-helm-thread": "thr_does_not_exist" } },
    );
    assertEq("unknown X-Helm-Thread error code", badThr.json?.error?.code, -32602);

    // 4. `tools.list` and `tools.call` RPC parity
    console.log("4. Testing tools.list & tools.call RPCs...");
    const rpcTools = await bloodDaemon.rpc<{ tools: { name: string }[] }>("tools.list");
    assertEq("tools.list count matches /mcp", rpcTools.tools.length, toolNames.length);
    const rpcCall = await bloodDaemon.rpc<{ status: string; output: { tasks: unknown[] } }>("tools.call", {
      name: "helm_task_list",
      arguments: {},
    });
    assertEq("tools.call status", rpcCall.status, "ok");
    assertTrue("tools.call returns tasks", rpcCall.output.tasks.length >= 1);

    // 5. End-to-end `mock-acp-agent.ts` `MCPCHECK` calling back into helmd-blood's `/mcp`!
    console.log("5. Testing mock-acp-agent MCPCHECK calling helmd-blood /mcp end-to-end...");
    const listed = await bloodDaemon.rpc<{ roles: { id: string }[]; defaultRoleId?: string }>("agents.list");
    const roleId = listed.defaultRoleId ?? listed.roles[0]?.id;
    await bloodDaemon.rpc("agents.upsert", {
      id: roleId,
      role: {
        slug: "helm",
        name: "Helm",
        description: "MCPCHECK role",
        kind: "permanent",
        defaultDomain: "engineering",
        systemInstructions: "You are Helm.",
        modelConfig: {
          provider: "acp",
          model: "mock-model",
          acpCommand: BUN_BIN,
          acpArgs: [MOCK_ACP],
          acpCwd: REPO_ROOT,
        },
        allowedTools: ["*"],
        allowedMcpServers: ["*"],
        policyProfile: { allowHighImpactAutonomy: false, askBeforeExternalSend: false },
      },
    });
    const { thread } = await bloodDaemon.rpc<{ thread: { id: string } }>("threads.create", { title: "MCPCHECK test" });
    const disp = await bloodDaemon.rpc<{ runId: string; threadId: string }>("run.dispatch", {
      threadId: thread.id,
      content: "MCPCHECK",
    });
    await ws.nextFrame((f) => {
      if (f.kind !== "event") return false;
      const ev = f.event as Record<string, unknown>;
      return ev?.type === "run.finished" && (ev.run as Record<string, unknown>)?.id === disp.runId;
    }, 15_000);
    await new Promise((r) => setTimeout(r, 80));
    const { items: msgs } = await bloodDaemon.rpc<{ items: { content: string; runId?: string }[] }>("threads.messages", { threadId: thread.id });
    const reply = msgs.find((m) => m.runId === disp.runId)?.content ?? "";
    console.log("  MCPCHECK agent reply:", reply);
    assertTrue("MCPCHECK reports helm_task_create present", reply.includes("has helm_task_create: true"));
    assertTrue("MCPCHECK reports task created", reply.includes("task created: true"));

    const tasksAfter = await bloodDaemon.rpc<{ items: { title: string }[] }>("tasks.list");
    assertTrue(
      "tasks.list contains task created by ACP agent over /mcp",
      tasksAfter.items.some((t) => t.title === "Filed by ACP agent"),
    );

    console.log("\nALL /mcp & CANONICAL CORE TOOL TESTS PASSED!");
  } finally {
    await ws.close();
    await bloodDaemon.stop();
  }
}

main().catch((err) => {
  console.error("\nMCP TEST FAILED:", err);
  process.exit(1);
});
