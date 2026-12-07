#!/usr/bin/env bun
/**
 * Minimal stdio ⇄ Streamable-HTTP MCP bridge. ACP agents must support stdio
 * MCP servers but HTTP is optional; for those, Helm launches this script so
 * the agent still reaches helmd's `/mcp` with the role/thread headers.
 *
 * Env: HELM_MCP_URL, HELM_MCP_HEADERS (JSON `{name: value}`).
 */
export {};

const url = process.env.HELM_MCP_URL;
if (!url) {
  process.stderr.write("HELM_MCP_URL is required\n");
  process.exit(2);
}
const baseHeaders: Record<string, string> = (() => {
  try {
    return JSON.parse(process.env.HELM_MCP_HEADERS ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
})();
let sessionId: string | undefined;

const send = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function forward(line: string): Promise<void> {
  let id: unknown = null;
  try {
    id = (JSON.parse(line) as { id?: unknown }).id ?? null;
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  try {
    const res = await fetch(url as string, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...baseHeaders,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: line,
    });
    sessionId = res.headers.get("mcp-session-id") ?? sessionId;
    if (res.status === 202 || res.status === 204) return;
    const text = await res.text();
    if (!text.trim()) return;
    if (!res.ok && id !== null) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: `helmd /mcp HTTP ${res.status}: ${text.slice(0, 300)}` } });
      return;
    }
    const body = JSON.parse(text) as unknown;
    for (const m of Array.isArray(body) ? body : [body]) send(m);
  } catch (e) {
    if (id !== null) send({ jsonrpc: "2.0", id, error: { code: -32603, message: `helmd unreachable: ${(e as Error).message}` } });
  }
}

let buf = "";
let chain = Promise.resolve();
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) chain = chain.then(() => forward(line));
  }
});
process.stdin.on("end", () => void chain.then(() => process.exit(0)));
