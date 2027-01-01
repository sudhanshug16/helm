#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { createCloudAgentServer, memoryForPods, PODS_SLICE, podsThatFit } from "./server";

const region = process.env.HELM_CLOUD_REGION?.trim() || "us-east-1";
const port = Number(process.env.HELM_CLOUD_AGENT_PORT ?? 4444);
const host = process.env.HELM_CLOUD_AGENT_HOST?.trim() || "127.0.0.1";
const stateDir = process.env.HELM_CLOUD_AGENT_STATE_DIR?.trim() || "/var/lib/helm-cloud-agent";
const podsRootDir = process.env.HELM_CLOUD_PODS_ROOT?.trim() || "/srv/helm/pods";
const workspacesRootDir = process.env.HELM_CLOUD_WORKSPACES_ROOT?.trim() || podsRootDir;
const podImage = process.env.HELM_CLOUD_POD_IMAGE?.trim() || "helm-cloud-pod:latest";
/** What one pod counts for, with its public browser, when this says how many the machine takes. They may use more, up to their limits. */
const room = process.env.HELM_CLOUD_POD_ROOM?.trim() || "2560m";
const maxPods = Number(process.env.HELM_CLOUD_MAX_PODS) || podsThatFit(totalmem(), room);
const dns = process.env.HELM_CLOUD_POD_DNS?.split(/\s+/).filter(Boolean);
const hubIp = process.env.HELM_CLOUD_HUB?.trim().split(":")[0]; // setup-host.sh has it with its port.
const memoryLimit = process.env.HELM_CLOUD_POD_MEMORY?.trim() || "4g";
const cpuLimit = process.env.HELM_CLOUD_POD_CPUS?.trim() || "2";
const diskLimit = process.env.HELM_CLOUD_POD_DISK?.trim() || "50g";
const systemDiskLimit = process.env.HELM_CLOUD_POD_SYSTEM_DISK?.trim() || "20g";

mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const tokenFile = join(stateDir, "agent-token.txt");
let agentToken = process.env.HELM_CLOUD_AGENT_TOKEN?.trim() || "";
if (!agentToken) {
  if (existsSync(tokenFile)) {
    agentToken = readFileSync(tokenFile, "utf8").trim();
  } else {
    agentToken = `hca_${randomBytes(32).toString("base64url")}`;
    writeFileSync(tokenFile, `${agentToken}\n`, { mode: 0o600 });
    console.error(`[helm-cloud-agent] generated agent token at ${tokenFile}`);
  }
}

// All pods together stop here, before the machine itself is short: then Linux kills in them, and in nothing else. Here and not in a file,
// because a machine can come back with more memory. Without it no pod starts.
const limited = Bun.spawnSync(["systemctl", "set-property", "--runtime", PODS_SLICE, `MemoryMax=${memoryForPods(totalmem())}`]);
if (!limited.success) throw new Error(`could not limit the memory of all pods: ${limited.stderr}`);

const agent = createCloudAgentServer({
  region,
  agentToken,
  stateDir,
  podsRootDir,
  workspacesRootDir,
  podImage,
  maxPods,
  memoryLimit,
  cpuLimit,
  diskLimit,
  systemDiskLimit,
  dns,
  hubIp,
});

agent.listen(port, host);
console.error(`[helm-cloud-agent] listening on http://${host}:${port} (region=${region}, image=${podImage}, workspaces=${workspacesRootDir})`);

process.on("SIGINT", () => {
  void agent.close().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void agent.close().finally(() => process.exit(0));
});
