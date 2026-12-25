import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_FLAGSHIP_MODEL, type ModelConfig } from "@helm/protocol";
import { CHAT_TITLE_SYSTEM } from "../agents/chat-titler";
import { AnthropicProvider } from "../llm/providers/anthropic";
import { estimateCostUsd, type LlmBlock, type LlmMessage, type LlmToolDef } from "../llm/router";
import { cleanupDirs, startDaemon } from "./helpers";

afterAll(() => cleanupDirs());

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

const CACHE = { cache_control: { type: "ephemeral" } };
const TOOLS: LlmToolDef[] = [
  { name: "a", description: "A", inputSchema: { type: "object" } },
  { name: "b", description: "B", inputSchema: { type: "object" } },
];

const user = (...content: LlmBlock[]): LlmMessage => ({ role: "user", content });
const assistant = (...content: LlmBlock[]): LlmMessage => ({ role: "assistant", content });
const text = (t: string): LlmBlock => ({ type: "text", text: t });
const thinking = (signature: string): LlmBlock => ({ type: "opaque", provider: "anthropic", raw: { type: "thinking", thinking: "", signature } });
const use = (id: string): LlmBlock => ({ type: "tool_use", id, name: "a", input: { id } });
const result = (id: string, content = `result ${id}`): LlmBlock => ({ type: "tool_result", toolUseId: id, toolName: "a", content });

/** Shared history and tool schemas must never be written to. */
function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    Object.values(v).forEach(deepFreeze);
  }
  return v;
}

/** The JSON body the provider puts on the wire. */
async function wire(messages: LlmMessage[], opts: { tools?: LlmToolDef[]; config?: Partial<ModelConfig> } = {}): Promise<any> {
  let body: any;
  await new AnthropicProvider().complete(deepFreeze({ config: { ...DEFAULT_FLAGSHIP_MODEL, ...opts.config }, system: "sys", messages, tools: opts.tools ?? TOOLS }), {
    apiKey: "k",
    fetch: (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return sse([]);
    }) as unknown as typeof fetch,
  });
  return body;
}

const blocks = (body: any): any[] => body.messages.flatMap((m: any) => m.content);
const marked = (body: any): number[] => blocks(body).flatMap((b, i) => (b.cache_control ? [i] : []));
const unmarked = (body: any): any[] => blocks(body).map(({ cache_control: _c, ...b }) => b);
const breakpoints = (body: any): number => JSON.stringify(body).split('"cache_control"').length - 1;

describe("anthropic: conversation caching", () => {
  const first = [user(text("old question")), assistant(text("old answer")), user(text("question"))];
  const second = [...first, assistant(thinking("s1"), text("Looking."), use("t1")), user(result("t1"))];
  const third = [...second, assistant(thinking("s2"), use("t2")), user(result("t2"))];

  test("exact messages of each step of a tool loop", async () => {
    expect((await wire(first)).messages).toEqual([
      { role: "user", content: [{ type: "text", text: "old question", ...CACHE }] },
      { role: "assistant", content: [{ type: "text", text: "old answer" }] },
      { role: "user", content: [{ type: "text", text: "question", ...CACHE }] },
    ]);
    const body = await wire(third);
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "old question" }] },
      { role: "assistant", content: [{ type: "text", text: "old answer" }] },
      { role: "user", content: [{ type: "text", text: "question" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s1" }, { type: "text", text: "Looking." }, { type: "tool_use", id: "t1", name: "a", input: { id: "t1" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "result t1", ...CACHE }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s2" }, { type: "tool_use", id: "t2", name: "a", input: { id: "t2" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "result t2", ...CACHE }] },
    ]);
    expect(body.tools.map((t: any) => t.cache_control)).toEqual([undefined, CACHE.cache_control]);
    expect(body.system).toEqual([{ type: "text", text: "sys", ...CACHE }]);
    expect(breakpoints(body)).toBe(4);
  });

  test("every step repeats the previous request unchanged and marks the block it ended on", async () => {
    const bodies = [await wire(first), await wire(second), await wire(third)];
    for (let i = 1; i < bodies.length; i++) {
      const before = unmarked(bodies[i - 1]);
      expect(unmarked(bodies[i]).slice(0, before.length)).toEqual(before);
      expect(marked(bodies[i])).toContain(before.length - 1);
      expect(marked(bodies[i]).at(-1)).toBe(blocks(bodies[i]).length - 1);
    }
  });

  test("a step that adds more blocks than the 20-block lookback still marks where the previous request ended", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `p${i}`);
    // Thinking between the calls: these runs do not collapse into one lookback position.
    const body = await wire([...first, assistant(...ids.flatMap((id) => [thinking(id), use(id)])), user(...ids.map((id) => result(id)))]);
    expect(marked(body)).toEqual([2, blocks(body).length - 1]);
    expect(blocks(body).length - 1 - 2).toBeGreaterThan(20);
    expect(breakpoints(body)).toBe(4);
  });

  test("steering added after the tool results moves the breakpoint to it", async () => {
    const body = await wire([...first, assistant(use("t1")), user(result("t1"), text("[owner] stop"), { type: "image", mimeType: "image/png", data: "AA==" })]);
    expect(blocks(body).at(-1)).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" }, ...CACHE });
    expect(breakpoints(body)).toBe(4);
  });

  test("never marks thinking, replayed opaque blocks or empty content", async () => {
    const raw = { type: "redacted_thinking", data: "opaque" };
    const opaque: LlmBlock = { type: "opaque", provider: "anthropic", raw };
    const skipped = await wire([...first, assistant(opaque, use("t1"), use("t2")), user(result("t1"), result("t2", ""))]);
    expect(blocks(skipped).slice(3)).toEqual([
      raw,
      { type: "tool_use", id: "t1", name: "a", input: { id: "t1" } },
      { type: "tool_use", id: "t2", name: "a", input: { id: "t2" } },
      { type: "tool_result", tool_use_id: "t1", content: "result t1", ...CACHE },
      { type: "tool_result", tool_use_id: "t2", content: "" },
    ]);
    // Nothing markable in the newest message: the older breakpoint stays and no other block is touched.
    expect(marked(await wire([...first, assistant(opaque, use("t1")), user(result("t1", ""))]))).toEqual([2]);
    expect(marked(await wire([user(opaque)]))).toEqual([]);
  });

  test("a request without tools is a one-shot and does not pay to cache its message", async () => {
    const body = await wire([user(text("title this chat"))], { tools: [] });
    expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "title this chat" }] }]);
    expect(breakpoints(body)).toBe(1);
  });

  test("a custom base URL gets the same breakpoints as the first-party API", async () => {
    const body = await wire(third, { config: { baseUrl: "https://gateway.example/anthropic" } });
    expect(body.fallbacks).toBeUndefined();
    expect(body.messages).toEqual((await wire(third)).messages);
  });

  test("run totals add up cache writes, reads and cost over a tool turn", async () => {
    const steps = [
      { input_tokens: 0, cache_creation_input_tokens: 9000, cache_read_input_tokens: 0, output_tokens: 40 },
      { input_tokens: 3, cache_creation_input_tokens: 700, cache_read_input_tokens: 9000, output_tokens: 50 },
      { input_tokens: 5, cache_creation_input_tokens: 600, cache_read_input_tokens: 9700, output_tokens: 60 },
    ];
    const bodies: any[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const title = String(body.system[0].text).startsWith(CHAT_TITLE_SYSTEM.slice(0, 40));
      const n = title ? -1 : bodies.push(body) - 1;
      const u = steps[n] ?? { input_tokens: 1, output_tokens: 1 };
      const block = n >= 0 && n < 2 ? { type: "tool_use", id: `toolu_${n}`, name: "helm_task_list", input: {} } : { type: "text", text: title ? '{"title":"T"}' : "done" };
      return sse([
        { type: "message_start", message: { model: "claude-opus-5-5", usage: { ...u, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: block },
        // `null` = not reported in this event; it must not erase the counts above.
        { type: "message_delta", delta: { stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn" }, usage: { input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: u.output_tokens } },
      ]);
    }) as unknown as typeof fetch;
    const t = await startDaemon({ coreOptions: { seedDefaults: true }, llmProviders: { anthropic: new AnthropicProvider() }, fetch: fakeFetch, env: { ANTHROPIC_API_KEY: "k" } });
    try {
      const { core, runtime } = t.daemon;
      const thread = core.createThread({ roleId: core.getDefaultRoleId()!, kind: "side_chat", title: "Cache" });
      const { runId } = runtime.dispatch({ threadId: thread.id, content: "which tasks are open?" });
      const run = await runtime.waitForRun(runId);
      expect(run.status).toBe("completed");
      expect(bodies.length).toBe(3);
      for (const b of bodies) expect(breakpoints(b)).toBeLessThanOrEqual(4);
      expect(unmarked(bodies[2]).slice(0, blocks(bodies[1]).length)).toEqual(unmarked(bodies[1]));
      // `inputTokens` counts uncached + written tokens, `cachedTokens` the reads (same as the CLI harnesses).
      expect(run.inputTokens).toBe(0 + 3 + 5 + 9000 + 700 + 600);
      expect(run.cachedTokens).toBe(9000 + 9700);
      expect(run.outputTokens).toBe(150);
      expect(run.estimatedCostUsd).toBeCloseTo((8 * 4 + 10_300 * 5 + 18_700 * 0.2 + 150 * 20) / 1e6, 7);
    } finally {
      await t.stop();
    }
  });

  test("cache reads and writes are priced per model", () => {
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 };
    expect(estimateCostUsd("claude-opus-5-6", usage)).toBeCloseTo(0.2 + 5, 8);
    expect(estimateCostUsd("claude-opus-5-5", usage)).toBeCloseTo(0.2 + 5, 8);
    expect(estimateCostUsd("claude-sonnet-5-6", usage)).toBeCloseTo(0.1 + 2.5, 8);
    expect(estimateCostUsd("claude-fable-5-1", usage)).toBeCloseTo(0.25 + 12.5, 8);
    expect(estimateCostUsd("claude-opus-5", usage)).toBeCloseTo(0.5 + 6.25, 8);
  });
});
