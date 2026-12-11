#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { displayCliProxyUrl } from "./cliproxy";
import { delegatesToCliProxy, HUB_VERSION, PROXY_PROVIDERS } from "./context";
import { installHubErrorReporting } from "./observability";
import { createHubServer } from "./server";

const HELP = `helm-hub ${HUB_VERSION} — Helm's self-hosted team server

Usage: helm-hub [--port N] [--host H] [--data-dir DIR] [--public-url URL] [--version]

Environment:
  HELM_HUB_PORT (4343)  HELM_HUB_HOST (127.0.0.1)  HELM_HUB_DATA_DIR (~/.helm-hub)
  HELM_HUB_PUBLIC_URL (default http://<host>:<port>; set this when behind a proxy / TLS)
  HELM_HUB_ADMIN_KEY (otherwise generated into <data>/admin-key.txt, mode 0600)
  HELM_HUB_ORG_HOOK_TOKEN (otherwise generated into <data>/org-hook-token.txt)
  HELM_HUB_MAX_CLIP_BYTES (max shared clip upload, default 1073741824 = 1 GiB)
  ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY OPENROUTER_API_KEY SARVAM_API_KEY GROQ_API_KEY (proxy upstreams)

  CLIProxyAPI upstream (optional; router-for-me/CLIProxyAPI):
  HELM_HUB_CLIPROXY_URL             e.g. http://cliproxyapi:8317 — delegate LLM calls to CLIProxyAPI
  HELM_HUB_CLIPROXY_KEY             a client key from CLIProxyAPI's api-keys list
  HELM_HUB_CLIPROXY_MANAGEMENT_KEY  plaintext management key (status checks via /v0/management)
  HELM_HUB_CLIPROXY_PROVIDERS       LLM providers to delegate (default anthropic,openai,gemini);
                                    the rest, and all dictation, use the vendor keys above

  Crash & error reporting (optional; events are scrubbed and rate-limited):
  HELM_SENTRY_DSN / SENTRY_DSN      Sentry / Bugsink DSN    HELM_TELEMETRY=0  opt out
`;

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
};

if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`${HUB_VERSION}\n`);
  process.exit(0);
}

const expandHome = (p: string): string => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

const port = Number.parseInt(flag("--port") ?? process.env.HELM_HUB_PORT ?? "4343", 10);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`invalid port: ${flag("--port") ?? process.env.HELM_HUB_PORT}\n`);
  process.exit(2);
}
const host = flag("--host") ?? process.env.HELM_HUB_HOST ?? "127.0.0.1";
const dataDir = resolve(expandHome(flag("--data-dir") ?? process.env.HELM_HUB_DATA_DIR ?? "~/.helm-hub"));
const publicUrl = flag("--public-url") ?? process.env.HELM_HUB_PUBLIC_URL;

const reporter = installHubErrorReporting();
const hub = createHubServer({
  dataDir,
  ...(reporter.active ? { reportError: (error: unknown, context: { method: string; path: string }) => {
    reporter.captureException(error, { tags: { kind: "http_5xx", method: context.method }, extra: { path: context.path } });
  } } : {}),
  ...(publicUrl ? { publicUrl } : {}),
  ...(process.env.HELM_HUB_ADMIN_KEY ? { adminKey: process.env.HELM_HUB_ADMIN_KEY } : {}),
  ...(process.env.HELM_HUB_ORG_HOOK_TOKEN ? { orgHookToken: process.env.HELM_HUB_ORG_HOOK_TOKEN } : {}),
});
const server = hub.listen(port, host);

const cp = hub.ctx.cliProxy;
const viaCliProxy = PROXY_PROVIDERS.filter((p) => delegatesToCliProxy(hub.ctx, "llm", p));
const providers = PROXY_PROVIDERS.filter((p) => hub.ctx.upstreamKeys[p]);
const lines = [
  `helm-hub ${HUB_VERSION} listening on http://${host.includes(":") ? `[${host}]` : host}:${server.port}`,
  `  public URL:  ${hub.ctx.publicUrl}`,
  `  dashboard:   ${hub.ctx.publicUrl}/dashboard`,
  `  data dir:    ${dataDir}`,
  `  proxy:       ${providers.length ? `direct keys for ${providers.join(", ")}` : "no direct upstream provider keys configured"}`,
  cp.url
    ? `  cliproxyapi: ${displayCliProxyUrl(cp.url)} for llm/${viaCliProxy.join(", llm/") || "(no providers)"}${cp.apiKey ? "" : " (no HELM_HUB_CLIPROXY_KEY set)"}`
    : "  cliproxyapi: disabled (set HELM_HUB_CLIPROXY_URL to delegate LLM calls)",
  hub.adminKeyPath
    ? `  admin key:   ${hub.adminKeyGenerated ? "generated and saved to" : "read from"} ${hub.adminKeyPath} (mode 0600)`
    : "  admin key:   from HELM_HUB_ADMIN_KEY",
];
process.stdout.write(`${lines.join("\n")}\n`);

const shutdown = async () => {
  await hub.close();
  await reporter.flush(1000);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
