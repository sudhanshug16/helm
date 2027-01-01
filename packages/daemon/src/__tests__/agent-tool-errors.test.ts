import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";
import type { ToolContext } from "../agents/tool-registry";
import type { McpCallResult, McpToolInfo } from "../tools/mcp-client";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

afterAll(cleanupDirs);

/** Failures seen again and again in real chats: each reply must carry what the agent needs to get it right next time. */
describe("tool errors agents can act on", () => {
  let t: TestDaemon;
  let ctx: ToolContext;
  let sent: Record<string, unknown>[];
  const QUERY: McpToolInfo = { name: "records_query", inputSchema: { type: "object", required: ["resource"], properties: {
    resource: { type: "string" },
    filters: { type: "array", items: { type: "object", required: ["field", "op"], properties: { field: { type: "string" }, op: { enum: ["eq", "in"] }, value: {} } } },
  } } };

  beforeEach(async () => {
    t = await startDaemon();
    await t.rpc("mcp.servers.register", { id: "records", name: "Records", transport: "http", url: "https://records.test/mcp" });
    sent = [];
    const mcp = t.daemon.mcpClients as unknown as { callTool: unknown; discoverTools: unknown; cachedTools: unknown };
    mcp.discoverTools = async () => [QUERY];
    mcp.cachedTools = () => [QUERY];
    mcp.callTool = async (_s: string, tool: string, args: Record<string, unknown>): Promise<McpCallResult> => {
      sent.push(args);
      if (tool !== "records_query") throw new Error(`MCP tools/call failed: Tool not found: ${tool}`);
      if (args.filters && !Array.isArray(args.filters)) throw new Error("MCP tools/call failed: The property '#/filters' of type object did not match the following type: array");
      return { content: [{ type: "text", text: '{"rows":[]}' }] };
    };
    const role = t.daemon.core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    ctx = { requester: { type: "agent", id: role.id, name: "Helm" }, roleId: role.id };
  });
  afterEach(() => t.stop());

  const call = (args: unknown, tool = "records_query") => t.daemon.tools.invoke("mcp_call", { server: "records", tool, arguments: args }, ctx) as Promise<{ status: string; error?: string }>;

  test("mcp_call accepts arguments sent as a JSON string or null", async () => {
    expect((await call('{"resource":"orders"}')).status).toBe("ok");
    expect((await call(null)).status).toBe("ok");
    expect(sent).toEqual([{ resource: "orders" }, {}]);
    expect((await call("not json")).status).toBe("error");
  });

  test("a rejected argument comes back with the tool's signature", async () => {
    const r = await call({ resource: "orders", filters: { id: 1 } });
    expect(r.error).toContain("did not match the following type: array");
    expect(r.error).toContain("Usage: records_query(resource*, filters: [{field*, op*: eq|in, value}])");
  });

  test("an unknown tool comes back with the tools that exist; an outage keeps its own message", async () => {
    expect((await call({}, "record_query")).error).toContain('No tool "record_query" on records. Tools: records_query');
    (t.daemon.mcpClients as unknown as { callTool: unknown }).callTool = async () => { throw new Error("ECONNREFUSED"); };
    expect((await call({ resource: "orders" })).error).toBe("ECONNREFUSED");
  });

  test("an agent shows a file of this computer in its chat, and is told when it can't", async () => {
    const { core, tools, attachments } = t.daemon;
    const thread = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, title: "x" });
    const dir = mkdtempSync(join(tmpdir(), "helm-show-"));
    const reply = (path: string) => tools.invoke("helm_thread_reply", { threadId: thread.id, content: "The new page", files: [path] }, ctx) as Promise<{ status: string; error?: string }>;
    try {
      writeFileSync(join(dir, "phone.png"), "a picture");
      expect((await reply(join(dir, "phone.png"))).status).toBe("ok");
      const [message] = core.threads.transcript(thread.id);
      expect(message).toMatchObject({ authorType: "agent", content: "The new page", attachments: [{ kind: "image", name: "phone.png", mimeType: "image/png" }] });
      expect(readFileSync(attachments.resolve(message!.attachments[0]!)!.path, "utf8")).toBe("a picture");
      expect((await reply("phone.png")).error).toContain("not a full path");
      expect((await reply(join(dir, "gone.png"))).error).toContain("ENOENT");
      // Reading this would never end, and helmd with it.
      Bun.spawnSync(["mkfifo", join(dir, "pipe.png")]);
      expect((await reply(join(dir, "pipe.png"))).error).toContain("is not a file");
      expect((await reply(dir)).error).toContain("is not a file");
      expect(core.threads.transcript(thread.id)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("a missing CLI names the installed ones, an unregistered one points to the shell, and the prompt lists the missing ones", async () => {
    const r = (await t.daemon.tools.invoke("cli_run", { cli: "no-such-cli" }, ctx)) as { error?: string };
    expect(r.error).toContain("not installed on this pod");
    // `ls` exists but is not a CLI Helm knows: never tell the agent it is missing.
    const known = (await t.daemon.tools.invoke("cli_run", { cli: "ls" }, ctx)) as { error?: string };
    expect(known.error).toContain("run it in your shell instead");
    const { core, runtime, cli } = t.daemon;
    (cli as unknown as { missing: unknown }).missing = { at: Date.now(), names: ["gh", "kubectl"] };
    const thread = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, title: "x" });
    const prompt = runtime.systemPrompt(core.getRole(DEFAULT_MAIN_AGENT_ID)!, thread).volatile;
    expect(prompt).toContain("Not installed on this pod, in cli_run or the shell: gh, kubectl.");
  });
});

test("NO_REPLY ends the run without posting anything; any other text is posted", async () => {
  const t = await startDaemon({ script: [{ text: "NO_REPLY" }, { text: "There is NO_REPLY needed, but here is why." }] });
  try {
    const { core, runtime } = t.daemon;
    const first = runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "[slack C1] ohh okay" });
    await runtime.waitForRun(first.runId);
    expect(core.runs.get(first.runId)).toMatchObject({ status: "completed", summary: "No reply needed" });
    expect(core.threads.transcript(first.threadId).filter((m) => m.authorType === "agent")).toHaveLength(0);
    const second = runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "and?" });
    await runtime.waitForRun(second.runId);
    await until(() => core.threads.transcript(second.threadId).some((m) => m.content.startsWith("There is NO_REPLY")));
  } finally {
    await t.stop();
  }
});
