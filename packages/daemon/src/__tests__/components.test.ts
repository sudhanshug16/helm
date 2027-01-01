import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_FLAGSHIP_MODEL, type ModelConfig } from "@helm/protocol";
import { cronMatches, parseCron } from "../events/connectors/cron";
import { estimateCostUsd, LlmRouter, lookupPrice } from "../llm/router";
import { SecretStore } from "../secrets";
import { CliRunner } from "../tools/cli-runner";
import { McpClientManager } from "../tools/mcp-client";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, startDaemon, until } from "./helpers";

afterAll(() => cleanupDirs());

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

describe("LLM router adapters (native fetch, streaming)", () => {
  const secrets = new SecretStore(undefined, { ANTHROPIC_API_KEY: "sk-test", OPENROUTER_API_KEY: "or-test" });

  test("anthropic: SSE tool use + thinking replay + cache usage + effort + fallbacks", async () => {
    let sent: any;
    let headers: Headers | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      headers = new Headers(init.headers);
      return sse([
        { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig123" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Checking " } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "tasks." } },
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "helm_task_list", input: {} } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"limit":' } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "5}" } },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 80 } },
        { type: "message_stop" },
      ]);
    }) as typeof fetch;
    const router = new LlmRouter({ secrets, fetch: fetchImpl });
    const deltas: string[] = [];
    const r = await router.complete({
      config: { ...DEFAULT_FLAGSHIP_MODEL, effort: "xhigh" },
      system: "sys",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "helm_task_list", description: "List", inputSchema: { type: "object", properties: {} } }],
      onTextDelta: (d) => deltas.push(d),
    });
    expect(headers!.get("x-api-key")).toBe("sk-test");
    expect(headers!.get("anthropic-beta")).toBe("server-side-fallback-2026-07-01");
    expect(sent.fallbacks).toBe("default");
    expect(sent.thinking).toEqual({ type: "adaptive" });
    expect(sent.output_config).toEqual({ effort: "xhigh" });
    expect(sent.temperature).toBeUndefined();
    expect(sent.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(sent.tools[0].cache_control).toEqual({ type: "ephemeral" });
    expect(sent.tools[0].eager_input_streaming).toBe(true);
    expect(deltas.join("")).toBe("Checking tasks.");
    expect(r.stopReason).toBe("tool_use");
    expect(r.content[0]).toEqual({ type: "opaque", provider: "anthropic", raw: { type: "thinking", thinking: "", signature: "sig123" } });
    expect(r.content[2]).toEqual({ type: "tool_use", id: "toolu_1", name: "helm_task_list", input: { limit: 5 } });
    expect(r.usage).toEqual({ inputTokens: 1000, outputTokens: 80, cacheReadTokens: 5000, cacheWriteTokens: 200 });
    expect(r.costUsd).toBeCloseTo((1000 * 4 + 80 * 20 + 5000 * 0.2 + 200 * 5) / 1e6, 10);

    // Replaying the assistant turn sends the thinking block back verbatim.
    await router.complete({
      config: DEFAULT_FLAGSHIP_MODEL,
      system: "sys",
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: r.content },
        { role: "user", content: [{ type: "tool_result", toolUseId: "toolu_1", toolName: "helm_task_list", content: "[]" }] },
      ],
      tools: [],
    });
    expect(sent.messages[1].content[0]).toEqual({ type: "thinking", thinking: "", signature: "sig123" });
    expect(sent.messages[2].content[0]).toEqual({ type: "tool_result", tool_use_id: "toolu_1", content: "[]" });
  });

  test("an answer that broke off is not begun again at another provider of the Hub, for its first part is shown already", async () => {
    for (const [before, asked] of [["", ["one", "two"]], ["Half", ["one"]]] as const) {
      let slug = "one";
      const urls: string[] = [];
      const router = new LlmRouter({
        secrets: new SecretStore(undefined, {}),
        hub: {
          agentMode: () => "hub_first", isHubKey: () => false,
          llmRoute: () => ({ ready: true, baseUrl: `https://hub.test/p/${slug}`, apiKey: "hk" }),
          refreshLlm: async (maxAgeMs) => { if (!maxAgeMs) slug = "two"; },
        },
        providers: { anthropic: { id: "anthropic", complete: async (req) => {
          const at = req.config.baseUrl!.split("/").at(-1)!;
          urls.push(at);
          if (at === "one") { if (before) req.onTextDelta?.(before); throw new Error("HTTP 403"); }
          req.onTextDelta?.("All of it");
          return { content: [{ type: "text", text: "All of it" }], stopReason: "end_turn", model: req.config.model, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } } as any;
        } } },
      });
      const shown: string[] = [];
      const answer = router.complete({ config: DEFAULT_FLAGSHIP_MODEL, system: "", messages: [], tools: [], onTextDelta: (d) => shown.push(d) });
      if (before) await expect(answer).rejects.toThrow("HTTP 403");
      else await answer;
      expect(urls).toEqual([...asked]);
      expect(shown).toEqual([before || "All of it"]);
    }
  });

  test("anthropic: missing credential fails without leaking anything", async () => {
    const router = new LlmRouter({ secrets: new SecretStore(undefined, {}) });
    await expect(router.complete({ config: DEFAULT_FLAGSHIP_MODEL, system: "", messages: [], tools: [] })).rejects.toThrow("missing credential env:ANTHROPIC_API_KEY");
    const raw = { ...DEFAULT_FLAGSHIP_MODEL, apiKeyEnvOrRef: "sk-raw-key" } as ModelConfig;
    await expect(router.complete({ config: raw, system: "", messages: [], tools: [] })).rejects.toThrow("env:VAR or secret:name");
  });

  test("openrouter / openai-compatible: chat-completions streaming tool calls + reported cost", async () => {
    let url = "";
    const fetchImpl = (async (u: string) => {
      url = u;
      return sse([
        { model: "anthropic/claude-sonnet-5-5", choices: [{ delta: { content: "On it" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "helm_task_get", arguments: '{"task":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"T-1"}' } }] }, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 20 }, cost: 0.0123 } },
        "[DONE]",
      ]);
    }) as typeof fetch;
    const router = new LlmRouter({ secrets, fetch: fetchImpl });
    const r = await router.complete({
      config: { provider: "openrouter", model: "anthropic/claude-sonnet-5-5", apiKeyEnvOrRef: "env:OPENROUTER_API_KEY", effort: "high" },
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
      tools: [{ name: "helm_task_get", description: "", inputSchema: { type: "object" } }],
    });
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(r.content).toEqual([
      { type: "text", text: "On it" },
      { type: "tool_use", id: "call_1", name: "helm_task_get", input: { task: "T-1" } },
    ]);
    expect(r.usage).toMatchObject({ inputTokens: 30, cacheReadTokens: 20, outputTokens: 10 });
    expect(r.costUsd).toBe(0.0123);
  });

  test("openai: Responses API streaming with reasoning effort + encrypted reasoning replay", async () => {
    let sent: any;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return sse([
        { type: "response.output_text.delta", delta: "Hi" },
        { type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", encrypted_content: "enc" } },
        { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: "Hi" }] } },
        { type: "response.output_item.done", item: { type: "function_call", call_id: "fc_1", name: "helm_task_list", arguments: "{}" } },
        { type: "response.completed", response: { model: "gpt-5.2", usage: { input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 40 } } } },
      ]);
    }) as typeof fetch;
    const router = new LlmRouter({ secrets: new SecretStore(undefined, { OPENAI_API_KEY: "k" }), fetch: fetchImpl });
    const r = await router.complete({
      config: { provider: "openai", model: "gpt-5.2", apiKeyEnvOrRef: "env:OPENAI_API_KEY", effort: "high" },
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
      tools: [{ name: "helm_task_list", description: "", inputSchema: { type: "object" } }],
    });
    expect(sent.reasoning).toEqual({ effort: "high" });
    expect(sent.store).toBe(false);
    expect(r.stopReason).toBe("tool_use");
    expect(r.content.map((b) => b.type)).toEqual(["opaque", "text", "tool_use"]);
    expect(r.usage).toMatchObject({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 7 });
  });

  test("gemini: streamGenerateContent function calls keep thought signatures", async () => {
    let url = "";
    const fetchImpl = (async (u: string) => {
      url = u;
      return sse([
        { candidates: [{ content: { parts: [{ text: "Looking" }] } }] },
        { candidates: [{ content: { parts: [{ functionCall: { name: "helm_task_get", args: { task: "T-2" } }, thoughtSignature: "ts1" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, thoughtsTokenCount: 6 } },
      ]);
    }) as typeof fetch;
    const router = new LlmRouter({ secrets: new SecretStore(undefined, { GEMINI_API_KEY: "g" }), fetch: fetchImpl });
    const r = await router.complete({
      config: { provider: "gemini", model: "gemini-3-pro-preview", apiKeyEnvOrRef: "env:GEMINI_API_KEY", effort: "high" },
      system: "s",
      messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
      tools: [{ name: "helm_task_get", description: "", inputSchema: { type: "object" } }],
    });
    expect(url).toContain("/models/gemini-3-pro-preview:streamGenerateContent?alt=sse");
    const call = r.content.find((b) => b.type === "tool_use") as any;
    expect(call).toMatchObject({ name: "helm_task_get", input: { task: "T-2" }, meta: { thoughtSignature: "ts1" } });
    expect(r.stopReason).toBe("tool_use");
    expect(r.usage.outputTokens).toBe(10);
  });

  test("effort none disables thinking across providers", async () => {
    const bodies: { url: string; body: any }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      bodies.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return url.includes("generativelanguage") ? sse([{ candidates: [{ content: { parts: [{ text: "YES" }] }, finishReason: "STOP" }] }]) : sse([]);
    }) as typeof fetch;
    const router = new LlmRouter({ secrets: new SecretStore(undefined, { K: "k" }), fetch: fetchImpl });
    const ask = (config: Partial<ModelConfig> & Pick<ModelConfig, "provider" | "model">) =>
      router.complete({ config: { apiKeyEnvOrRef: "env:K", effort: "none", ...config } as ModelConfig, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "q" }] }], tools: [] });

    await ask({ provider: "openai", model: "gpt-6-luna" });
    expect(bodies.at(-1)!.body.reasoning).toEqual({ effort: "none" });
    expect(bodies.at(-1)!.body.include).toBeUndefined();
    await ask({ provider: "openrouter", model: "openai/gpt-6-luna" });
    expect(bodies.at(-1)!.body.reasoning).toEqual({ effort: "none" });
    await ask({ provider: "openai-compatible", model: "gpt-6-luna", baseUrl: "http://127.0.0.1:9/v1" });
    expect(bodies.at(-1)!.body.reasoning_effort).toBe("none");
    await ask({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(bodies.at(-1)!.body.thinking).toBeUndefined();
    expect(bodies.at(-1)!.body.output_config).toBeUndefined();
    await ask({ provider: "gemini", model: "gemini-2.5-flash" });
    expect(bodies.at(-1)!.body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    await ask({ provider: "gemini", model: "gemini-3-flash" });
    expect(bodies.at(-1)!.body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
    expect(lookupPrice("gpt-6-luna")).toBeDefined();
  });

  test("pricing table: prefix + vendor-prefixed lookups", () => {
    expect(lookupPrice("anthropic/claude-opus-5-5")?.input).toBe(4);
    expect(lookupPrice("gpt-5-mini-2026-01-01")?.input).toBe(0.25);
    expect(lookupPrice("unknown-model")).toBeUndefined();
    expect(estimateCostUsd("claude-haiku-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(0.6, 8);
  });
});

describe("cron", () => {
  test("5-field parsing, ranges, steps, names, dom/dow OR semantics", () => {
    const at = (iso: string) => new Date(iso);
    expect(cronMatches("*/15 9-17 * * mon-fri", at("2026-12-07T09:30:00Z"))).toBe(true); // Monday
    expect(cronMatches("*/15 9-17 * * mon-fri", at("2026-12-06T09:30:00Z"))).toBe(false); // Sunday
    expect(cronMatches("0 0 1 * 0", at("2026-12-06T00:00:00Z"))).toBe(true); // Sunday, not the 1st
    expect(cronMatches("@daily", at("2026-12-07T00:00:00Z"))).toBe(true);
    expect(cronMatches("0 9 * * *", at("2026-12-07T14:00:00Z"), "America/New_York")).toBe(true);
    expect(() => parseCron("61 * * * *")).toThrow();
    expect(() => parseCron("* * *")).toThrow();
  });

  test("scheduler emits one deduped cron event per tick on the anchor; rules decide what happens", async () => {
    const t = await startDaemon({ coreOptions: { seedDefaults: true } });
    try {
      await t.rpc("cron.jobs.upsert", { name: "daily-digest", schedule: "0 9 * * *", summary: "digest" });
      const { roles } = await t.rpc("agents.list");
      const orch = roles[0]; // Helm, the one agent
      await t.rpc("routing.rules.upsert", { rule: { name: "digest", source: "cron", matchPattern: "daily-digest:**", targetRoleId: orch.id, action: "create_task" } });
      expect((await t.rpc("cron.tick", { at: "2026-12-07T08:59:10Z" })).fired).toEqual([]);
      expect((await t.rpc("cron.tick", { at: "2026-12-07T09:00:05Z" })).fired).toEqual(["daily-digest"]);
      expect((await t.rpc("cron.tick", { at: "2026-12-07T09:00:40Z" })).fired).toEqual([]);
      const tasks = (await t.rpc("tasks.list", {})).items.filter((x: { title: string }) => x.title === "digest");
      expect(tasks.length).toBe(1);
    } finally {
      await t.stop();
    }
  });
});

describe("MCP client + CLI discovery", () => {
  test("registers an HTTP MCP server (another helmd), discovers and calls its tools", async () => {
    const remote = await startDaemon();
    try {
      const mgr = new McpClientManager(new SecretStore(undefined, {}));
      mgr.register({ id: "remote-helm", transport: "http", url: `${remote.url}/mcp` });
      expect(() => mgr.register({ id: "bad", transport: "http", url: `${remote.url}/mcp`, headers: { Authorization: "Bearer raw" } })).toThrow("reference");
      const tools = await mgr.discoverTools("remote-helm");
      expect(tools.some((x) => x.name === "helm_task_create")).toBe(true);
      const res = await mgr.callTool("remote-helm", "helm_task_create", { title: "Via MCP client" });
      expect(res.isError).toBe(false);
      expect((await remote.rpc("tasks.list", { query: "MCP client" })).items.length).toBe(1);
      mgr.close();
    } finally {
      await remote.stop();
    }
  });

  test("stdio MCP server round trip", async () => {
    const script = `
      const rl = require("readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const m = JSON.parse(line);
        if (m.id === undefined) return;
        const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
        if (m.method === "initialize") reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } });
        else if (m.method === "tools/list") reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });
        else if (m.method === "tools/call") reply({ content: [{ type: "text", text: "echo:" + m.params.arguments.text }] });
      });`;
    const mgr = new McpClientManager(new SecretStore(undefined, {}));
    mgr.register({ id: "echo", transport: "stdio", command: process.execPath, args: ["-e", script] });
    expect((await mgr.discoverTools("echo")).map((x) => x.name)).toEqual(["echo"]);
    const out = await mgr.callTool("echo", "echo", { text: "hi" });
    expect(out.content[0]!.text).toBe("echo:hi");
    mgr.close();
  });

  test("CLI discovery and argv-only execution", async () => {
    const cli = new CliRunner();
    const found = cli.discover().map((c) => c.name);
    expect(found).toContain("bun");
    const r = await cli.run({ cli: "bun", args: ["--version"] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+/);
    await expect(cli.run({ cli: "definitely-not-a-cli" })).rejects.toThrow("not installed on this pod");
    // A runaway build is killed before helmd and its chats. Only Linux has this.
    cli.register({ name: "sh", path: "/bin/sh" });
    if (process.platform === "linux") expect((await cli.run({ cli: "sh", args: ["-c", "sleep 0.2; cat /proc/$$/oom_score_adj"] })).stdout).toBe("500\n");
  });
});

describe("Slack Socket Mode", () => {
  test("connects via apps.connections.open, acks envelopes, ingests events", async () => {
    const acks: string[] = [];
    const slackWs = Bun.serve({
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("no");
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ type: "hello" }));
          ws.send(
            JSON.stringify({
              envelope_id: "env-1",
              type: "events_api",
              payload: { type: "event_callback", event_id: "EvS1", event: { type: "app_mention", user: "UTEAM", text: "<@UB> status?", channel: "C-OPS", ts: "1.0001" } },
            }),
          );
        },
        message(_ws, msg) {
          acks.push(JSON.parse(String(msg)).envelope_id);
        },
      },
    });
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/apps.connections.open")) {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer xapp-test");
        return Response.json({ ok: true, url: `ws://127.0.0.1:${slackWs.port}/` });
      }
      return fetch(url, init);
    }) as typeof fetch;
    const t = await startDaemon({ fetch: fakeFetch, background: true, config: { slack: { appToken: "xapp-test", botUserId: "UB", apiBaseUrl: "https://slack.test/api" } } });
    try {
      await until(() => acks.includes("env-1"));
      const ev = await until(async () => (await t.rpc("events.list", { source: "slack" })).items[0]);
      expect(ev).toMatchObject({ actorId: "UTEAM", channelOrRepo: "C-OPS", summary: "@helm status?" });
    } finally {
      await t.stop();
      slackWs.stop(true);
    }
  });
});

describe("anchor failover", () => {
  test("when the anchor pod stops heartbeating, the survivor takes the anchor lease", async () => {
    const p1 = await startDaemon({ coreOptions: { podOfflineAfterMs: 250 } });
    const p2 = await startDaemon({ config: { peers: [p1.url] }, coreOptions: { podOfflineAfterMs: 250, seedDefaults: false } });
    try {
      await p2.rpc("mesh.sync");
      await p1.rpc("mesh.sync");
      const anchor = [p1.daemon.core.podId, p2.daemon.core.podId].sort()[0];
      expect((await p1.rpc("mesh.status")).anchorPodId).toBe(anchor);
      expect((await p2.rpc("mesh.status")).anchorPodId).toBe(anchor);
      const [dead, survivor] = anchor === p1.daemon.core.podId ? [p1, p2] : [p2, p1];
      await dead.stop();
      await Bun.sleep(300);
      await survivor.rpc("mesh.sync");
      const status = await survivor.rpc("mesh.status");
      expect(status.anchorPodId).toBe(survivor.daemon.core.podId);
      expect(status.isAnchor).toBe(true);
    } finally {
      await p1.stop().catch(() => undefined);
      await p2.stop().catch(() => undefined);
    }
  });
});

describe("Slack signature helper", () => {
  test("hmac matches Slack's documented v0 scheme", () => {
    expect(hmacSha256Hex("8f742231b10e8888abcd99yyyzzz85a5", "v0:1531420618:token=xyz")).toBe("7d1e505747e16b2e9a5cb99318cbd784d12290a7129487637e0b023164e4aafb");
  });
});
