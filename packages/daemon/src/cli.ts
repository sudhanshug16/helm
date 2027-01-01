#!/usr/bin/env bun
import { createHelmDaemon } from "./server";
import { HELMD_VERSION, resolveConfig } from "./config";
import { DAEMON_HELP, HELM_HELP, isInvokedAsHelmd, resolveCliCommand, runHubCli } from "./hub/cli-hub";
import { JOIN_USAGE, runJoin } from "./mesh/join-cli";
import { installDaemonErrorReporting } from "./observability";
import { runUpdateCli } from "./updates/update-cli";

const rawArgs = process.argv.slice(2);
const invokedAsHelmd = isInvokedAsHelmd(process.argv, process.argv0);
const command = resolveCliCommand(rawArgs, invokedAsHelmd);

const makeFlagReader = (args: string[]) => (name: string): string | undefined => {
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq?.slice(name.length + 1);
};

const parseDaemonOverrides = (args: string[]) => {
  const flag = makeFlagReader(args);
  return {
    ...(flag("--port") ? { port: Number(flag("--port")) } : {}),
    ...(flag("--host") ? { host: flag("--host") } : {}),
    ...(flag("--db") ? { dbPath: flag("--db") } : {}),
    ...(flag("--data-dir") ? { dataDir: flag("--data-dir") } : {}),
    ...(flag("--peers") ? { peers: (flag("--peers") ?? "").split(",").filter(Boolean) } : {}),
  };
};

if (command.kind === "version") {
  console.log(HELMD_VERSION);
  process.exit(0);
}

if (command.kind === "help") {
  console.log(command.topic === "daemon" ? DAEMON_HELP : HELM_HELP);
  process.exit(0);
}

if (command.kind === "unknown") {
  console.error(`helm: unknown command '${command.arg}'. Run 'helm --help' for usage.`);
  process.exit(1);
}

if (command.kind === "hub") {
  const code = await runHubCli(command.args);
  process.exit(code);
}

if (command.kind === "update") {
  const code = await runUpdateCli(command.args);
  process.exit(code);
}

if (command.kind === "join") {
  const joinArgs = command.args;
  const flag = makeFlagReader(joinArgs);
  const target = joinArgs[0];
  if (!target || target.startsWith("--") || joinArgs.includes("--help") || joinArgs.includes("-h")) {
    console.log(JOIN_USAGE);
    process.exit(target ? 0 : 1);
  }
  try {
    const r = await runJoin(target, { token: flag("--token"), config: parseDaemonOverrides(joinArgs) });
    const ops = r.syncedOps ? ` · pulled ${r.syncedOps.pulled}, pushed ${r.syncedOps.pushed} ops` : "";
    const who = r.podName ? `${r.podName} (${r.peerUrl})` : r.peerUrl;
    console.log(
      r.mode === "live"
        ? `Joined ${who} live${ops}${r.meshTokenChanged ? " · adopted its mesh token" : ""}.`
        : `Saved ${who} to the mesh peers${r.meshTokenChanged ? " and adopted its mesh token" : ""}. Start helm d (or helmd) to connect.`,
    );
    if (r.meshTokenChanged && process.env.HELM_MESH_TOKEN) {
      console.warn("Note: HELM_MESH_TOKEN is set and overrides credentials.json at startup — update it to the joined mesh's token.");
    }
    process.exit(0);
  } catch (e) {
    console.error(`helm join: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

const daemonArgs = command.args;
const overrides = parseDaemonOverrides(daemonArgs);

if (daemonArgs.includes("--print-token")) {
  const cfg = resolveConfig(overrides);
  console.log(JSON.stringify({ ownerToken: cfg.ownerToken, chromeToken: cfg.chromeToken }, null, 2));
  process.exit(0);
}

const reporter = installDaemonErrorReporting();
let daemon: Awaited<ReturnType<typeof createHelmDaemon>>;
try {
  daemon = await createHelmDaemon({
    config: overrides,
    probeHarnesses: true,
    ...(reporter.active
      ? {
          reportError: (error: unknown, context: { method: string; path: string }) => {
            reporter.captureException(error, { tags: { kind: "http_5xx", method: context.method }, extra: { path: context.path } });
          },
        }
      : {}),
  });
} catch (error) {
  reporter.captureException(error, { level: "fatal", tags: { kind: "startup" }, mechanism: { type: "helmd.startup", handled: false } });
  await reporter.flush(2000);
  console.error(`helmd: failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
}
console.log(
  `helmd ${HELMD_VERSION} listening on ${daemon.listenSummary} (pod ${daemon.core.podId}); pairing tokens in ${daemon.config.dataDir}/credentials.json`,
);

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
