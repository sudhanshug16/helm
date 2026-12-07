#!/usr/bin/env bun
/**
 * Entry point for the standalone `helmd` binary (`bun build --compile`).
 * A compiled binary cannot spawn a sibling script, so the ACP stdio⇄HTTP MCP
 * bridge is embedded here and reached via `helmd mcp-stdio-proxy`.
 */
import { MCP_STDIO_PROXY_COMMAND } from "./acp/proxy-launch";

if (process.argv[2] === MCP_STDIO_PROXY_COMMAND) await import("./acp/mcp-stdio-proxy");
else await import("./cli");
