import type { HelmCore } from "@helm/core";
import { matchRoutingRule, type DiagnosticIssue, type DiagnosticsResult, type McpServerConfig } from "@helm/protocol";
import { redactTokens } from "../agents/self-config-tools";
import type { T3CodeIntegration } from "../integrations/t3-code";
import { SecretStore } from "../secrets";

interface DiagnosticsServices {
  core: HelmCore;
  secrets: SecretStore;
  mcpServers: () => McpServerConfig[];
  t3Code?: T3CodeIntegration;
  memoryProblems?: readonly string[];
}

export async function diagnostics({ core, secrets, mcpServers, t3Code, memoryProblems = [] }: DiagnosticsServices): Promise<DiagnosticsResult> {
  const issues: DiagnosticIssue[] = memoryProblems.map((cause) => ({
    kind: "memory_copy_failed", target: "Memory",
    message: "Helm could not copy everything it remembered in an older version. Nothing is lost: the older data is unchanged, and Helm tries again at the next start.",
    cause: redactTokens(cause),
  }));
  if (t3Code?.isEnabled()) {
    const status = await t3Code.status();
    if (!status.connected) {
      issues.push({
        kind: "connector_unavailable", target: "T3 Code",
        message: status.serverName ? `T3 Code is enabled but its MCP server ${status.serverName} is not answering.` : "T3 Code is enabled but no T3 Code MCP server is connected.",
        cause: status.error ? redactTokens(status.error) : undefined,
      });
    }
  }
  function checkRefs(target: string, value: unknown): string[] {
    const missing = new Set<string>();
    function visit(entry: unknown): void {
      if (SecretStore.isRef(entry) && !secrets.resolveRef(entry)) missing.add(entry);
      if (entry && typeof entry === "object") Object.values(entry).forEach(visit);
    }
    visit(value);
    for (const ref of missing) issues.push({ kind: "missing_secret", target, message: `${target} needs the credential ${ref} on this pod.` });
    return [...missing];
  }

  for (const connector of core.listConnectors().connectors) {
    if (!connector.enabled) continue;
    const target = `Connector ${connector.name}`;
    const missing = checkRefs(target, connector.config);
    if (connector.status === "error" || connector.status === "disconnected") {
      issues.push({
        kind: "connector_unavailable", target,
        message: `${target} is ${connector.status}${connector.statusMessage ? `: ${redactTokens(connector.statusMessage)}` : "."}`,
        cause: missing.length ? `Missing credentials: ${missing.join(", ")}` : undefined,
      });
    }
  }
  const roles = core.listRoles();
  for (const role of roles) checkRefs(`Agent ${role.name}`, role.modelConfig.apiKeyEnvOrRef);
  for (const server of mcpServers()) {
    if (server.enabled) checkRefs(`MCP server ${server.name || server.id}`, [server.env, server.headers]);
  }

  const rules = core.listRoutingRules().rules.filter((rule) => rule.action === "ignore" || core.getRole(rule.targetRoleId));
  const events = core.listEvents({ status: "pending", limit: 30 }).items;
  for (const event of events) {
    if (event.source === "internal" && !rules.some((rule) => rule.enabled && rule.source === "internal")) continue;
    const rule = matchRoutingRule(rules, event);
    issues.push({
      kind: "pending_event", target: event.id,
      message: `A ${event.source} event from ${event.channelOrRepo || "(no channel)"} is waiting to be routed.`,
      cause: rule ? `The rule "${rule.name}" matches this event now.` : "No enabled rule matches this source and channel.",
    });
  }
  if (!core.getDefaultRoleId()) issues.push({ kind: "missing_default_agent", target: core.podId, message: "Helm is not set up on this pod: choose Helm's model to receive general requests." });
  if (core.listEvents({ limit: 50 }).items.some((event) => event.source !== "internal") &&
      !rules.some((rule) => rule.enabled && rule.source === "all" && rule.matchPattern === "**" && core.getRole(rule.targetRoleId))) {
    issues.push({ kind: "missing_catch_all", target: core.podId, message: "Events are arriving without a catch-all routing rule." });
  }

  const recent = core.clock().getTime() - 24 * 60 * 60_000;
  for (const run of core.listRuns({ status: ["failed"], limit: 20 }).items) {
    if (run.finishedAt && Date.parse(run.finishedAt) < recent) continue;
    const error = redactTokens(run.error ?? run.summary ?? "No error details recorded.");
    const cause = /model.*(?:invalid|unknown|not found|does not exist|unsupported)|(?:invalid|unknown|unsupported).*model/i.test(error)
      ? "The configured model may be unavailable or its ID may be invalid."
      : /(?:missing|unset).*(?:credential|key|token)|(?:key|credential).*not (?:set|found)/i.test(error)
        ? "A credential is missing on the pod that ran the agent."
        : /auth|401|403|log.?in/i.test(error) ? "The agent may need to sign in or renew its credentials." : undefined;
    issues.push({ kind: "failed_run", target: run.id, message: error, cause });
  }
  return {
    ok: issues.length === 0,
    summary: issues.length ? `Found ${issues.length} ${issues.length === 1 ? "issue" : "issues"} with this pod's configuration or recent activity.` : "No issues found.",
    issues,
  };
}
