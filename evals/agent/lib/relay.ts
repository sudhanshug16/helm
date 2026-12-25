import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The sandbox's only way out: a unix socket that forwards model requests to the endpoint your own
 * Claude Code is configured to use, and adds your credential on this side. The agent under test
 * never sees the credential and cannot reach anything else.
 */
export function startRelay(socket: string) {
  const settings = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8")) as { env?: Record<string, string> };
  const env = { ...process.env, ...settings.env };
  const base = (env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(/\/$/, "");
  const token = env.ANTHROPIC_AUTH_TOKEN ?? env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) throw new Error("No Claude Code credential: set ANTHROPIC_AUTH_TOKEN (settings.json env) or CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`).");
  const stats = { requests: 0, errors: 0, rateLimited: 0 };
  const server = Bun.serve({
    unix: socket,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/v1/messages") && !url.pathname.startsWith("/v1/models")) return new Response("blocked by eval relay", { status: 403 });
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("x-api-key");
      headers.set("authorization", `Bearer ${token}`);
      stats.requests++;
      const res = await fetch(base + url.pathname + url.search, { method: req.method, headers, body: req.body, signal: req.signal, decompress: false } as RequestInit);
      if (res.status === 429) stats.rateLimited++;
      if (res.status >= 400) stats.errors++;
      return new Response(res.body, { status: res.status, headers: res.headers });
    },
  });
  return { stats, stop: () => server.stop(true) };
}
