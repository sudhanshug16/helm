#!/usr/bin/env bun
import { createHelmDaemon } from "./server";
import { HELMD_VERSION, resolveConfig } from "./config";
import { JOIN_USAGE, runJoin } from "./mesh/join-cli";
import { installDaemonErrorReporting } from "./observability";

const HELP = `helmd ${HELMD_VERSION} — Helm's local-first daemon

Usage: helmd [--port N] [--host H] [--db PATH] [--data-dir DIR] [--peers URL,URL] [--print-token] [--version]
       helmd join <helm-mesh:...|http://host:4242> [--token MESH_TOKEN]   pair with another pod's mesh

Environment:
  HELM_PORT (4242)  HELM_DATA_DIR (~/.helm)  HELM_DB_PATH (<data>/helm.db)
  HELM_HOST (auto: 127.0.0.1 plus the Tailscale IPv4 when Tailscale is up; any other value binds only that address)
  HELM_TOKEN / HELM_CHROME_TOKEN / HELM_MESH_TOKEN (auto-generated, stored in <data>/credentials.json)
  HELM_PEERS (comma-separated peer URLs)  HELM_TAILSCALE (1)  HELM_ADVERTISE_URL  HELM_POD_NAME
  HELM_UPDATE_REPO (sudhanshug16/helm)  HELM_UPDATE_CHECK_MS (1800000; 0 disables scheduled checks)
  HELM_GITHUB_TOKEN / GITHUB_TOKEN (optional GitHub Releases authentication)
  SLACK_SIGNING_SECRET SLACK_BOT_TOKEN SLACK_APP_TOKEN HELM_SLACK_OWNER_ID  GITHUB_WEBHOOK_SECRET
  ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY (referenced by role modelConfig)
  HELM_SENTRY_DSN / SENTRY_DSN (optional crash & error reporting; scrubbed, rate-limited)  HELM_TELEMETRY=0 (opt out)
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

if (args[0] === "join") {
  const target = args[1];
  if (!target || target.startsWith("--") || args.includes("--help")) {
    console.log(JOIN_USAGE);
    process.exit(target ? 0 : 1);
  }
  try {
    const r = await runJoin(target, { token: flag("--token"), config: overrides });
    const ops = r.syncedOps ? ` · pulled ${r.syncedOps.pulled}, pushed ${r.syncedOps.pushed} ops` : "";
    const who = r.podName ? `${r.podName} (${r.peerUrl})` : r.peerUrl;
    console.log(
      r.mode === "live"
        ? `Joined ${who} live${ops}${r.meshTokenChanged ? " · adopted its mesh token" : ""}.`
        : `Saved ${who} to the mesh peers${r.meshTokenChanged ? " and adopted its mesh token" : ""}. Start helmd to connect.`,
    );
    if (r.meshTokenChanged && process.env.HELM_MESH_TOKEN) {
      console.warn("Note: HELM_MESH_TOKEN is set and overrides credentials.json at startup — update it to the joined mesh's token.");
    }
    process.exit(0);
  } catch (e) {
    console.error(`helmd join: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

if (args.includes("--print-token")) {
  const cfg = resolveConfig(overrides);
  console.log(JSON.stringify({ ownerToken: cfg.ownerToken, chromeToken: cfg.chromeToken }, null, 2));
  process.exit(0);
}

const reporter = installDaemonErrorReporting();
let daemon: Awaited<ReturnType<typeof createHelmDaemon>>;
try {
  daemon = await createHelmDaemon({
    config: overrides,
    ...(reporter.active ? { reportError: (error: unknown, context: { method: string; path: string }) => {
      reporter.captureException(error, { tags: { kind: "http_5xx", method: context.method }, extra: { path: context.path } });
    } } : {}),
  });
} catch (error) {
  reporter.captureException(error, { level: "fatal", tags: { kind: "startup" }, mechanism: { type: "helmd.startup", handled: false } });
  await reporter.flush(2000);
  console.error(`helmd: failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
}
console.log(`helmd ${HELMD_VERSION} listening on ${daemon.listenSummary} (pod ${daemon.core.podId}); pairing tokens in ${daemon.config.dataDir}/credentials.json`);

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`helmd: ${signal}, shutting down`);
  await daemon.stop();
  await reporter.flush(1000);
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
