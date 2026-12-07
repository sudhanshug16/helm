import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Hidden `helmd` subcommand that runs the embedded stdio⇄HTTP MCP bridge (see `src/bin.ts`). */
export const MCP_STDIO_PROXY_COMMAND = "mcp-stdio-proxy";

/** True inside a `bun build --compile` executable, whose modules live in Bun's embedded FS. */
export const isCompiledBinary = (moduleUrl: string): boolean => /[/\\](?:\$bunfs|~BUN)[/\\]/.test(decodeURIComponent(moduleUrl));

/** How to launch the stdio MCP bridge: a script beside this module, or the compiled binary's subcommand. */
export function mcpStdioProxyLaunch(moduleUrl: string = import.meta.url, execPath: string = process.execPath): { command: string; args: string[] } | undefined {
  if (isCompiledBinary(moduleUrl)) return { command: execPath, args: [MCP_STDIO_PROXY_COMMAND] };
  for (const name of ["./mcp-stdio-proxy.ts", "./mcp-stdio-proxy.js", "./acp/mcp-stdio-proxy.js"]) {
    try {
      const p = fileURLToPath(new URL(name, moduleUrl));
      if (existsSync(p)) return { command: execPath, args: [p] };
    } catch {
      // not a file URL
    }
  }
  return undefined;
}
