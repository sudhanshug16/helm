#!/usr/bin/env bun
import { createHelmDaemon } from "./server";
import { HELMD_VERSION, resolveConfig } from "./config";

const HELP = `helmd ${HELMD_VERSION} — Helm's local-first daemon

Usage: helmd [--port N] [--host H] [--db PATH] [--data-dir DIR] [--peers URL,URL] [--print-token] [--version]

Environment:
  HELM_PORT (4242)  HELM_HOST (127.0.0.1)  HELM_DATA_DIR (~/.helm)  HELM_DB_PATH (<data>/helm.db)
  HELM_TOKEN / HELM_CHROME_TOKEN / HELM_MESH_TOKEN (auto-generated, stored in <data>/credentials.json)
  HELM_PEERS (comma-separated peer URLs)  HELM_TAILSCALE (1)  HELM_ADVERTISE_URL  HELM_POD_NAME
  SLACK_SIGNING_SECRET SLACK_BOT_TOKEN SLACK_APP_TOKEN HELM_SLACK_OWNER_ID  GITHUB_WEBHOOK_SECRET
  ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY (referenced by role modelConfig)
`;

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq?.slice(name.length + 1);
};

if (args.includes("--help") || args.includes("-h")) {
  console.log(HELP);
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  console.log(HELMD_VERSION);
  process.exit(0);
}

const overrides = {
  ...(flag("--port") ? { port: Number(flag("--port")) } : {}),
  ...(flag("--host") ? { host: flag("--host") } : {}),
  ...(flag("--db") ? { dbPath: flag("--db") } : {}),
  ...(flag("--data-dir") ? { dataDir: flag("--data-dir") } : {}),
  ...(flag("--peers") ? { peers: (flag("--peers") ?? "").split(",").filter(Boolean) } : {}),
};

if (args.includes("--print-token")) {
  const cfg = resolveConfig(overrides);
  console.log(JSON.stringify({ ownerToken: cfg.ownerToken, chromeToken: cfg.chromeToken }, null, 2));
  process.exit(0);
}

const daemon = await createHelmDaemon({ config: overrides });
console.log(`helmd ${HELMD_VERSION} on ${daemon.url} (pod ${daemon.core.podId}); pairing tokens in ${daemon.config.dataDir}/credentials.json`);

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`helmd: ${signal}, shutting down`);
  await daemon.stop();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
