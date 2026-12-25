import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalCase, MockMcp, World } from "./types";

/** Minimal JSON-Schema check with the error wording real MCP servers use, so the agent sees realistic failures. */
export function schemaError(schema: any, value: any, path = "#/"): string | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  const want: string[] | undefined = schema.type ? [schema.type].flat() : undefined;
  const matches = (t: string) => t === kind || (t === "integer" && Number.isInteger(value));
  if (want && !want.some(matches)) return `The property '${path}' of type ${kind} did not match the following type: ${want.join(" or ")}`;
  if (schema.enum && !schema.enum.includes(value)) return `The property '${path}' value ${JSON.stringify(value)} did not match one of the following values: ${schema.enum.join(", ")}`;
  if (kind === "object") {
    for (const k of schema.required ?? []) if (!(k in value)) return `The property '${path}' did not contain a required property of '${k}'`;
    const props = schema.properties ?? {};
    const extra = Object.keys(value).filter((k) => !(k in props));
    if (schema.additionalProperties === false && extra.length) return `The property '${path}' contains additional properties ${JSON.stringify(extra)} outside of the schema when none are allowed`;
    for (const [k, v] of Object.entries(value)) {
      const e = schemaError(props[k], v, `${path === "#/" ? path : `${path}/`}${k}`);
      if (e) return e;
    }
  }
  if (kind === "array") for (const [i, v] of value.entries()) {
    const e = schemaError(schema.items, v, `${path}/${i}`);
    if (e) return e;
  }
  return undefined;
}

/** One HTTP server hosting every mock MCP server (`/mcp/<id>`) and CLI (`/cli/<name>`). */
export function startWorld(c: EvalCase, world: World, binDir: string) {
  const servers = new Map((c.mcp ?? []).map((m) => [m.id, m]));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const [, kind, id = ""] = new URL(req.url).pathname.split("/");
      if (kind === "cli") {
        const { args, stdin } = (await req.json()) as { args: string[]; stdin: string };
        const r = (await c.cli?.[id]?.(args, world, stdin)) ?? { stderr: `${id}: not mocked`, code: 127 };
        world.calls.push({ kind: "cli", name: id, args, ok: !r.code, result: r.stdout || r.stderr, at: Date.now() });
        return Response.json({ stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.code ?? 0 });
      }
      const mcp = servers.get(id);
      if (kind !== "mcp" || !mcp) return new Response("not found", { status: 404 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const msg = (await req.json()) as any;
      if (msg.id === undefined) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: msg.id, ...answer(mcp, msg, world) });
    },
  });
  mkdirSync(binDir, { recursive: true });
  for (const name of Object.keys(c.cli ?? {})) {
    const file = join(binDir, name);
    writeFileSync(file, [
      "#!/opt/bun/bun",
      `const stdin = process.stdin.isTTY || ${JSON.stringify(name)} !== "psql" ? "" : await Bun.stdin.text();`,
      `const r = await (await fetch(${JSON.stringify(`${server.url}cli/${name}`)}, { method: "POST", body: JSON.stringify({ args: process.argv.slice(2), stdin }) })).json();`,
      "process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.code;",
      "",
    ].join("\n"));
    chmodSync(file, 0o755);
  }
  return { url: String(server.url), stop: () => server.stop(true) };
}

function answer(mcp: MockMcp, msg: any, world: World): Record<string, unknown> {
  if (msg.method === "initialize") return { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: mcp.id, version: "1.0.0" } } };
  if (msg.method === "tools/list") return { result: { tools: mcp.tools } };
  if (msg.method !== "tools/call") return { error: { code: -32601, message: `Method not found: ${msg.method}` } };
  const { name, arguments: args = {} } = msg.params ?? {};
  const log = (ok: boolean, result: unknown) => world.calls.push({ kind: "mcp", name: `${mcp.id}.${name}`, args, ok, result, at: Date.now() });
  const tool = mcp.tools.find((t) => t.name === name);
  const invalid = !tool ? `Tool not found: ${name}` : mcp.strict === false ? undefined : schemaError(tool.inputSchema, args);
  if (invalid) {
    log(false, invalid);
    return { error: { code: -32602, message: invalid } };
  }
  try {
    const out = mcp.call(name, args, world);
    log(true, out);
    return { result: { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out) }], ...(out && typeof out === "object" && !Array.isArray(out) ? { structuredContent: out } : {}) } };
  } catch (e) {
    const text = (e as Error).message;
    log(false, text);
    return { result: { isError: true, content: [{ type: "text", text }] } };
  }
}
