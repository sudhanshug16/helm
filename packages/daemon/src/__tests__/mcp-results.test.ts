import { describe, expect, test } from "bun:test";
import type { HelmCore } from "@helm/core";
import type { ToolRegistry } from "../agents/tool-registry";
import { McpServer, okResult } from "../mcp/server";

const PNG = "iVBORw0KGgoAAAANSUhEUg==";

function server(outputs: Record<string, unknown>) {
  const tools = {
    get: (name: string) => (name in outputs ? { name } : undefined),
    invoke: async (name: string) => ({ status: "ok", output: outputs[name] }),
  } as unknown as ToolRegistry;
  const mcp = new McpServer({} as HelmCore, tools);
  return async (name: string) => {
    const res = await mcp.handle(new Request("http://helmd/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
    }));
    return ((await res.json()) as { result: { content: Record<string, unknown>[]; structuredContent: Record<string, unknown>; isError: boolean } }).result;
  };
}

describe("MCP tools/call results", () => {
  test("a screenshot comes back as an MCP image block next to metadata without the base64", async () => {
    const call = server({ shot: { requestId: "r1", ok: true, tabId: 3, url: "https://example.com/", screenshot: { mimeType: "image/png", base64: PNG } } });
    const result = await call("shot");
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(2);
    expect(result.content[1]).toEqual({ type: "image", data: PNG, mimeType: "image/png" });
    const text = String(result.content[0]!.text);
    expect(result.content[0]!.type).toBe("text");
    expect(text).not.toContain(PNG);
    expect(JSON.parse(text)).toMatchObject({ ok: true, tabId: 3, url: "https://example.com/", screenshot: { mimeType: "image/png", bytes: 16 } });
    expect(JSON.stringify(result.structuredContent)).not.toContain(PNG);
  });

  test("an output reporting ok:false is a tool error", async () => {
    const call = server({ fail: { requestId: "r2", ok: false, error: "Error: Element cannot be focused." }, fine: { ok: true, tabs: [] } });
    const failed = await call("fail");
    expect(failed.isError).toBe(true);
    expect(failed.content).toEqual([{ type: "text", text: JSON.stringify({ requestId: "r2", ok: false, error: "Error: Element cannot be focused." }) }]);
    expect(failed.structuredContent).toMatchObject({ ok: false });
    expect((await call("fine")).isError).toBe(false);
  });

  test("plain outputs are unchanged", () => {
    expect(okResult("hi")).toEqual({ content: [{ type: "text", text: "hi" }], structuredContent: { result: "hi" }, isError: false });
    expect(okResult([1, 2])).toMatchObject({ structuredContent: { result: [1, 2] }, isError: false });
    // A malformed screenshot field is not turned into an image block.
    expect(okResult({ screenshot: { mimeType: "image/png" } }).content).toHaveLength(1);
  });
});
