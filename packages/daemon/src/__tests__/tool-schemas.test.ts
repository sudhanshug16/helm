import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { toolJsonSchema, ToolRegistry, type HelmTool } from "../agents/tool-registry";
import { AnthropicProvider } from "../llm/providers/anthropic";
import { GeminiProvider } from "../llm/providers/gemini";
import { ChatCompletionsProvider, OpenAIResponsesProvider } from "../llm/providers/openai";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

let t: TestDaemon;
beforeAll(async () => {
  t = await startDaemon();
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

/** The conversion without the cache, as every caller did it before. */
const convert = (tool: HelmTool<any>): Record<string, unknown> => {
  const { $schema: _, ...schema } = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return schema;
};

const isDeepFrozen = (value: unknown): boolean =>
  !value || typeof value !== "object" || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));

const tool = (input: z.ZodType<any>): HelmTool<any> => ({ name: "demo", title: "Demo", description: "", input, policyName: "demo", run: async () => ({}) });

describe("tool schemas", () => {
  test("every registered tool's schema is converted once, matches a fresh conversion byte for byte, and is frozen", () => {
    const tools = t.daemon.tools.list();
    expect(tools.length).toBeGreaterThan(50);
    for (const x of tools) {
      const schema = toolJsonSchema(x);
      expect(JSON.stringify(schema)).toBe(JSON.stringify(convert(x)));
      expect(toolJsonSchema(x)).toBe(schema);
      expect(isDeepFrozen(schema)).toBe(true);
    }
  });

  test("a tool replaced under the same name, or given another input, never keeps the old schema", () => {
    const reg = new ToolRegistry(t.daemon.core);
    const listed = () => Object.keys(toolJsonSchema(reg.list()[0]!).properties as object);
    reg.register(tool(z.object({ before: z.string() })));
    expect(listed()).toEqual(["before"]);
    reg.register(tool(z.object({ after: z.string() })));
    expect(listed()).toEqual(["after"]);
    reg.get("demo")!.input = z.object({ edited: z.string() });
    expect(listed()).toEqual(["edited"]);
  });

  test("a schema that cannot be converted still falls back to an open object", () => {
    const broken = tool({} as z.ZodType);
    expect(toolJsonSchema(broken)).toEqual({ type: "object", additionalProperties: true });
  });

  test("MCP tools/list and every provider send the shared schemas unchanged", async () => {
    const tools = t.daemon.tools.list();
    const want = JSON.stringify(tools.map(convert));
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${t.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const { result } = (await res.json()) as any;
      expect(JSON.stringify(result.tools.map((x: any) => x.inputSchema))).toBe(want);
    }

    const defs = tools.map((x) => ({ name: x.name, description: x.description, inputSchema: toolJsonSchema(x) }));
    const cases = [
      [new AnthropicProvider(), (b: any) => b.tools.map((x: any) => x.input_schema)],
      [new OpenAIResponsesProvider(), (b: any) => b.tools.map((x: any) => x.parameters)],
      [new ChatCompletionsProvider("openrouter"), (b: any) => b.tools.map((x: any) => x.function.parameters)],
      [new GeminiProvider(), (b: any) => b.tools[0].functionDeclarations.map((x: any) => x.parametersJsonSchema)],
    ] as const;
    for (const [provider, schemasOf] of cases) {
      let body: any;
      const send = (async (_url: unknown, init: RequestInit) => {
        body = JSON.parse(String(init.body));
        return new Response("no", { status: 400 });
      }) as unknown as typeof fetch;
      const request = { system: "s", messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }], tools: defs, config: { provider: provider.id as any, model: "m" } };
      await provider.complete(request, { apiKey: "k", fetch: send }).catch(() => {});
      expect(JSON.stringify(schemasOf(body))).toBe(want);
    }
  });
});
