import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatDebugSnapshotSchema, formatChatDebugUri, type ChatDebugInspectResult, type StudioAskTurn, type StudioOp, helmAgentTemplate } from "@helm/protocol";
import { z } from "zod";
// A real Helm Hub, imported by path so the daemon keeps no package dependency on @helm/hub.
import { createHubServer } from "../../../hub/src/server";
import { matchingLogLines } from "../debug/chat-debug";
import { cleanupDirs, OWNER_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

const SECRET_KEY = "sk-live-abcdefghijklmnopqrstuvwxyz0123";
const BEARER = "Bearer abcdefghijklmnopqrstuvwxyz";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

async function daemon(opts: Parameters<typeof startDaemon>[0] = {}): Promise<TestDaemon> {
  const t = await startDaemon(opts);
  cleanups.push(() => t.stop());
  return t;
}

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { release, pending };
}

/** A thread whose run is stuck inside a slow tool call, with secrets sprinkled everywhere. */
async function stuckThread(t: TestDaemon) {
  const hang = gate();
  const entered = gate();
  t.daemon.tools.register({
    name: "test_debug_hang",
    title: "Hang",
    description: "Waits until the test releases it.",
    input: z.object({ query: z.string(), apiKey: z.string().optional() }),
    policyName: "helm.test.hang",
    riskClass: "read",
    readOnly: true,
    run: async () => {
      entered.release();
      await hang.pending;
      return { rows: 3 };
    },
  });
  t.daemon.core.upsertRole({ role: { ...HELM_ROLE, slug: "debug-builder", name: "Debug Builder" } });
  t.llm.setScript((req) => JSON.stringify(req.messages).includes("tool_result")
    ? { text: "All done." }
    : { text: `Checking orders (key ${SECRET_KEY}).`, toolCalls: [{ id: "toolu_hang", name: "test_debug_hang", input: { query: "orders", apiKey: SECRET_KEY } }] });
  const { runId, threadId } = await t.rpc("run.dispatch", { agent: "debug-builder", content: `Find orders. Authorization: ${BEARER}` });
  await entered.pending;
  return { runId: runId as string, threadId: threadId as string, release: hang.release };
}

describe("chat debug: Agent threads", () => {
  test("inspects a running thread with its exact in-flight tool call, everything redacted", async () => {
    const t = await daemon();
    const { runId, threadId, release } = await stuckThread(t);
    t.daemon.diag.warn("harness", "tool call slow", { threadId, runId, token: "raw-token-value", detail: `retry with ${BEARER}` });
    t.daemon.diag.info("app", "unrelated line", { threadId: "thr_someoneelse" });

    const result = await t.rpc<ChatDebugInspectResult>("debug.inspectChat", { ref: formatChatDebugUri({ kind: "thread", threadId }) });
    const snap = ChatDebugSnapshotSchema.parse(result.snapshot);
    expect(result.uri).toBe(`helm://chat/thread/${threadId}`);
    expect(snap.target).toEqual({ kind: "thread", threadId });
    expect(snap.model).toMatchObject({ roleSlug: "helm", provider: "anthropic", harness: "direct-api:anthropic" });

    // The live run: status, streamed text and the tool call that is hanging right now.
    expect(snap.activeRun?.run).toMatchObject({ id: runId, status: "running" });
    expect(snap.activeRun?.harness).toBe("direct-api:anthropic");
    expect(snap.activeRun?.text).toContain("Checking orders");
    const inflight = snap.activeRun?.toolCalls.find((c) => c.id === "toolu_hang");
    expect(inflight).toMatchObject({ tool: "test_debug_hang", status: "running", input: { query: "orders" } });
    expect((inflight?.input as { apiKey: string }).apiKey).toMatch(/^\[redacted \d+ chars\]$/);
    expect(result.markdown).toContain("**In-flight tool call:**");
    expect(result.markdown).toContain("- ⏳ `test_debug_hang` · **running**");

    // Transcript + logs.
    expect(snap.messages.some((m) => m.authorType === "owner" && m.content.includes("Find orders"))).toBe(true);
    expect(snap.logs.map((l) => l.msg)).toContain("tool call slow");
    expect(snap.logs.map((l) => l.msg)).not.toContain("unrelated line");

    // Nothing secret anywhere: snapshot or Markdown.
    const everything = JSON.stringify(result);
    for (const secret of [SECRET_KEY, "abcdefghijklmnopqrstuvwxyz", "raw-token-value"]) expect(everything).not.toContain(secret);

    // Raw thread id and run id refs resolve to the same chat; the run id keeps its focus.
    expect((await t.rpc<ChatDebugInspectResult>("debug.inspectChat", { ref: threadId })).uri).toBe(result.uri);
    expect((await t.rpc<ChatDebugInspectResult>("debug.inspectChat", { ref: runId })).uri).toBe(`helm://chat/thread/${threadId}?run=${runId}`);

    // After the run finishes the live trace is gone and the persisted message carries the tool call.
    release();
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    const done = await t.rpc<ChatDebugInspectResult>("debug.inspectChat", { ref: threadId });
    expect(done.snapshot.activeRun).toBeUndefined();
    expect(done.snapshot.runs.at(-1)).toMatchObject({ id: runId, status: "completed" });
    const final = done.snapshot.messages.find((m) => m.content === "All done.");
    expect(final?.toolCalls[0]).toMatchObject({ id: "toolu_hang", status: "succeeded", output: { rows: 3 } });
    expect(final?.toolCalls[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(done.markdown).toContain(`Idle. Last run \`${runId}\` completed`);

    // Prompt-cache hits are reported per run, in the snapshot and the runs table.
    t.daemon.core.updateRunTokens(runId, { inputTokens: 1000, outputTokens: 50, cachedTokens: 800 });
    const cached = await t.rpc<ChatDebugInspectResult>("debug.inspectChat", { ref: threadId });
    const run = ChatDebugSnapshotSchema.parse(cached.snapshot).runs.find((r) => r.id === runId);
    expect(run?.cachedTokens).toBe(800);
    expect(run?.inputTokens).toBeGreaterThanOrEqual(1000);
    expect(cached.markdown).toContain("(800 cached)");
  });

  test("bad and unknown refs fail cleanly", async () => {
    const t = await daemon();
    const bad = await t.rpcRaw("debug.inspectChat", { ref: "helm://chat/unknown/x" });
    expect(bad.body.error.code).toBe("bad_request");
    const missing = await t.rpcRaw("debug.inspectChat", { ref: "thr_doesnotexist" });
    expect(missing.body.error.code).toBe("not_found");
    const goneThread = await t.rpcRaw("debug.inspectChat", { ref: "helm://chat/thread/thr_doesnotexist" });
    expect(goneThread.body.error.code).toBe("not_found");
  });

  test("GET /v1/debug/chat serves JSON and Markdown", async () => {
    const t = await daemon();
    const { threadId, release } = await stuckThread(t);
    const url = (q: string) => `${t.url}/v1/debug/chat?${q}`;
    const auth = { authorization: `Bearer ${OWNER_TOKEN}` };
    const md = await fetch(url(`ref=${encodeURIComponent(`helm://chat/thread/${threadId}`)}&format=md`), { headers: auth });
    expect(md.status).toBe(200);
    expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const text = await md.text();
    expect(text).toStartWith("# Helm chat debug:");
    expect(text).toContain("test_debug_hang");
    expect(text).not.toContain(SECRET_KEY);

    const json = await fetch(url(`ref=${threadId}`), { headers: auth });
    expect(json.headers.get("content-type")).toContain("application/json");
    expect(((await json.json()) as ChatDebugInspectResult).snapshot.thread?.id).toBe(threadId);

    expect((await fetch(url(""), { headers: auth })).status).toBe(400);
    expect((await fetch(url(`ref=${threadId}&format=xml`), { headers: auth })).status).toBe(400);
    expect((await fetch(url("ref=thr_nope"), { headers: auth })).status).toBe(404);
    expect((await fetch(url(`ref=${threadId}`), { headers: { authorization: "Bearer wrong", origin: "https://evil.example" } })).status).toBe(401);
    release();
  });

  test("helm_debug_chat MCP tool returns the Markdown report (or JSON)", async () => {
    const t = await daemon();
    const { threadId, release } = await stuckThread(t);
    const mcp = async (body: unknown) => (await (await fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${OWNER_TOKEN}` },
      body: JSON.stringify(body),
    })).json()) as any;
    const list = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tool = list.result.tools.find((x: { name: string }) => x.name === "helm_debug_chat");
    expect(tool.inputSchema.required).toEqual(["ref"]);
    expect(tool.annotations?.readOnlyHint ?? true).toBe(true);

    const md = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "helm_debug_chat", arguments: { ref: `helm://chat/thread/${threadId}` } } });
    expect(md.result.isError).toBe(false);
    expect(md.result.content[0].text).toContain("- ⏳ `test_debug_hang` · **running**");
    expect(md.result.content[0].text).not.toContain(SECRET_KEY);

    const json = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "helm_debug_chat", arguments: { ref: threadId, format: "json" } } });
    // Large outputs travel once, as text (no structuredContent duplicate).
    expect(json.result.structuredContent).toBeUndefined();
    expect(JSON.parse(json.result.content[0].text).snapshot.activeRun.toolCalls.some((c: { id: string }) => c.id === "toolu_hang")).toBe(true);
    release();
  });
});

describe("chat debug: Studio App Editor", () => {
  test("shows the live phase, model and elapsed time while Working, then the redacted underlying error", async () => {
    const t = await daemon();
    const { draft } = t.daemon.studio.create({ name: "Orders" });
    const { id: appId, homePageId: pageId } = draft;
    const add: StudioOp = { op: "addComponent", componentId: "cmp_title", pageId, component: { type: "text", text: "Untitled" } };
    t.daemon.studio.save({ appId, baseRevision: draft.revision, ops: [add] });

    const hang = gate();
    t.llm.setScript(async () => {
      await hang.pending;
      throw new Error(`upstream 502 from provider (${BEARER})`);
    });
    const { turn } = await t.rpc<{ turn: StudioAskTurn }>("studio.ask", {
      appId, prompt: "Make the title say Orders", anchor: { kind: "component", componentId: "cmp_title" }, baseRevision: t.daemon.studio.draft(appId).revision,
    });

    const uri = formatChatDebugUri({ kind: "studio", appId, pageId });
    const live = await until(async () => {
      const r = await t.rpc<ChatDebugInspectResult>("debug.inspectChat", { ref: uri });
      return r.snapshot.studio?.live?.phase === "waiting_llm" ? r : undefined;
    });
    const trace = live.snapshot.studio!.live!;
    expect(trace).toMatchObject({ appId, turnId: turn.id, outcome: "running", provider: "anthropic", harness: "direct-api:anthropic" });
    expect(trace.phases.map((p) => p.phase)).toEqual(["queued", "loading_sources", "waiting_llm"]);
    expect(live.snapshot.studio).toMatchObject({ name: "Orders", pageId });
    expect(live.snapshot.model).toMatchObject({ provider: "anthropic", harness: "direct-api:anthropic" });
    expect(live.snapshot.messages.find((m) => m.id === turn.id)?.status).toBe("running");
    expect(live.markdown).toContain(`**Studio request \`${turn.id}\` is in phase \`waiting_llm\`**`);

    hang.release();
    await until(() => t.daemon.studio.jobs.chat({ appId }).items.find((x) => x.id === turn.id && x.status === "failed"));
    const failed = await t.rpc<ChatDebugInspectResult>("debug.inspectChat", { ref: appId });
    const end = failed.snapshot.studio!.live!;
    expect(end.outcome).toBe("failed");
    expect(end.phase).toBe("waiting_llm");
    expect(end.rawError).toContain("upstream 502 from provider");
    expect(JSON.stringify(failed)).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(failed.markdown).toContain(`**Last Studio request \`${turn.id}\` failed** in phase \`waiting_llm\``);
    expect(failed.snapshot.logs.some((l) => l.area === "studio" && l.msg === "studio ask failed")).toBe(true);
    // The author-facing turn error is in the transcript too.
    expect(failed.snapshot.messages.find((m) => m.id === turn.id)).toMatchObject({ status: "failed", authorName: "App Builder" });
  });
});

describe("chat debug: Hub publishing", () => {
  test("publishChat needs a configured Hub, then returns shareable links that serve the redacted report", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "helm-hub-debug-e2e-"));
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {} });
    hub.listen(0);
    cleanups.push(async () => {
      await hub.close();
      rmSync(hubDir, { recursive: true, force: true });
    });
    const created = await fetch(`${hub.ctx.publicUrl}/api/admin/users`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ email: "dbg@acme.test", name: "Dbg" }),
    });
    const memberKey = ((await created.json()) as { apiKey: { key: string } }).apiKey.key;

    const t = await daemon({ env: { HUB_KEY: memberKey } });
    const { threadId, release } = await stuckThread(t);

    const offline = await t.rpcRaw("debug.publishChat", { ref: threadId });
    expect(offline.body.ok).toBe(false);
    expect(offline.body.error.code).toBe("precondition_failed");
    expect(offline.body.error.message).toContain("not configured");

    await t.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true } });
    const published = await t.rpc("debug.publishChat", { ref: `helm://chat/thread/${threadId}` });
    expect(published.uri).toBe(`helm://chat/thread/${threadId}`);
    expect(published.hubUrl).toBe(`${hub.ctx.publicUrl}/d/${published.token}`);
    expect(published.mdUrl).toBe(`${published.hubUrl}.md`);
    expect(published.jsonUrl).toBe(`${published.hubUrl}.json`);
    expect(Date.parse(published.expiresAt)).toBeGreaterThan(Date.now());

    // Public link, no key: anyone (another agent, another machine) can read it.
    const md = await (await fetch(published.mdUrl)).text();
    expect(md).toContain("test_debug_hang");
    expect(md).toContain(`helm://chat/thread/${threadId}`);
    expect(md).not.toContain(SECRET_KEY);
    const json = (await (await fetch(published.jsonUrl)).json()) as { snapshot: unknown };
    expect(ChatDebugSnapshotSchema.parse(json.snapshot).thread?.id).toBe(threadId);
    release();
  });
});

describe("matchingLogLines", () => {
  test("matches ids anywhere in a line and untagged lines of an area, newest 80", () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({ ts: `t${i}`, level: "info" as const, area: "app" as const, msg: `line ${i}`, data: { appId: "app_target" } }));
    expect(matchingLogLines(entries, ["app_target"])).toHaveLength(80);
    expect(matchingLogLines([{ ts: "t", level: "warn", area: "studio", msg: "generic" }], ["app_x"], { area: "studio", untaggedKey: "appId" })).toHaveLength(1);
    expect(matchingLogLines([{ ts: "t", level: "warn", area: "studio", msg: "other app", data: { appId: "app_y" } }], ["app_x"], { area: "studio", untaggedKey: "appId" })).toHaveLength(0);
  });
});
