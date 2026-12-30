import {
  dispatchRpc,
  HelmError,
  importHelmV1FromJson,
  importHelmV1FromSqlite,
  importMuseBundle,
  importMuseBundleFromDir,
  type RpcContext,
} from "@helm/core";
import { DaemonSystemMethods, RpcMethods, TaskStatus, type RpcResponse } from "@helm/protocol";
import { z } from "zod";
import type { HelmDaemon } from "../server";
import { BrowserRouteRequest } from "../browser/router";
import { toolJsonSchema } from "../agents/tool-registry";
import { automationSummary } from "../agents/automation-tools";
import { localOs, MeshPeerError } from "../mesh/sync-manager";
import { listMeshTabs, publishMeshTabs } from "../browser/mesh-tabs";
import { McpOAuthError } from "../tools/mcp-oauth";
import { suggestStudioEdit } from "../studio/suggest";
import { inspectChat, publishChatDebug } from "../debug/chat-debug";
import { SlackSessionError } from "../slack/session";

type DaemonRpcContext = RpcContext & { updateClientId?: string; signal?: AbortSignal };

interface DaemonMethod<I extends z.ZodType = z.ZodType> {
  input: I;
  description: string;
  handler: (params: z.output<I>, d: HelmDaemon, ctx: DaemonRpcContext) => Promise<unknown> | unknown;
}

const m = <I extends z.ZodType>(input: I, description: string, handler: DaemonMethod<I>["handler"]): DaemonMethod<I> => ({ input, description, handler });
const Empty = z.object({}).default({});

/** The registered MCP server `id`, or a `not_found` error. */
const mcpServer = (d: HelmDaemon, id: string) => {
  const cfg = d.mcpClients.get(id);
  if (!cfg) throw new HelmError("not_found", `unknown MCP server ${id}`);
  return cfg;
};
/** Map OAuth failures to RPC errors (discovery / token endpoint trouble is `unavailable`). */
const oauthRpc = async <T>(fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof McpOAuthError) {
      throw new HelmError(e.code === "discovery" || e.code === "registration" || e.code === "token" ? "unavailable" : "bad_request", e.message);
    }
    throw e;
  }
};
const system = <I extends z.ZodType, O extends z.ZodType>(
  spec: { input: I; output: O; description: string },
  handler: (params: z.output<I>, daemon: HelmDaemon, ctx: DaemonRpcContext) => z.output<O> | Promise<z.output<O>>,
) => m(spec.input, spec.description, async (params, daemon, ctx) => spec.output.parse(await handler(params, daemon, ctx)));

/**
 * Daemon-level RPC methods (beyond the protocol's `RpcMethods`): agent
 * dispatch, browser routing, MCP / CLI management, importer, Android
 * command queue, mesh and cron control. Same envelope as protocol methods.
 */
export const DaemonMethods = {
  "board.dispatch": system(DaemonSystemMethods["board.dispatch"], (p, d) => d.bus.dispatchBoardTask(p.taskId, p.body, p.requestId)),
  "system.update_status": system(DaemonSystemMethods["system.update_status"], (_p, d) => d.updates.status()),
  "system.update_check": system(DaemonSystemMethods["system.update_check"], (_p, d) => d.updates.check()),
  "system.update_apply": system(DaemonSystemMethods["system.update_apply"], (p, d, ctx) => d.updates.apply(p, ctx.updateClientId)),
  "system.update_config": system(DaemonSystemMethods["system.update_config"], (p, d) => {
    d.updates.config(p);
    return d.updates.configChanged();
  }),
  "run.dispatch": system(DaemonSystemMethods["run.dispatch"], (p, d) => d.runtime.dispatch(p)),
  "runs.get": m(z.object({ runId: z.string() }), "Fetch one run.", (p, d) => {
    const run = d.core.runs.get(p.runId);
    if (!run) throw new HelmError("not_found", `run not found: ${p.runId}`);
    return { run };
  }),
  "runs.stats": m(z.object({ since: z.string().optional(), until: z.string().optional() }).default({}), "Token / cost accounting.", (p, d) => d.core.getRunStats(p)),
  "tasks.move": m(z.object({ id: z.string(), status: TaskStatus, note: z.string().optional() }), "Validated status transition.", (p, d, ctx) =>
    d.core.moveTaskStatus(p.id, p.status, ctx.actorId ?? "owner", p.note),
  ),

  "tools.list": m(Empty, "Canonical Helm tool surface (same as /mcp and agents).", (_p, d) => ({
    tools: d.tools.list().map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: toolJsonSchema(t),
      readOnly: !!t.readOnly,
      ownerOnly: !!t.ownerOnly,
    })),
  })),
  "tools.call": m(
    z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}), asRole: z.string().optional() }),
    "Invoke a canonical tool as the owner, or gated as a role (`asRole`).",
    async (p, d, ctx) => {
      const role = p.asRole ? d.core.getRole(p.asRole) : undefined;
      if (p.asRole && !role) throw new HelmError("not_found", `unknown role ${p.asRole}`);
      return d.tools.invoke(p.name, p.arguments, {
        ...(role ? { roleId: role.id } : {}),
        signal: p.name === "helm_request_secret" ? ctx.signal : undefined,
        requester: { type: "owner", id: "owner", name: "Owner" },
      });
    },
  ),

  "browser.status": system(DaemonSystemMethods["browser.status"], async (_p, d) => {
    const [cdp, playwright] = await Promise.all([d.cdpBrowser.detect(), d.playwright.detect()]);
    return {
      podId: d.core.podId,
      capabilities: d.browser.localCapabilities(),
      chrome: d.extHub.status(),
      tabs: d.extHub.tabs(),
      managed: { available: cdp.available || playwright, running: d.cdpBrowser.running || d.playwright.running },
      peers: d.mesh.browserPeers(),
    };
  }),
  "browser.tabs": m(z.object({ refresh: z.boolean().default(false) }).default({ refresh: false }), "Delegated Chrome tabs.", async (p, d) => ({
    tabs: p.refresh ? await d.extHub.refreshTabs() : d.extHub.tabs(),
  })),
  "browser.action": m(BrowserRouteRequest, "Route a browser action (local first, then mesh failover).", (p, d) => d.browser.route(p)),
  "browser.takeover": m(z.object({ tabId: z.number().int(), reason: z.string().default("Agent requested help") }), "Ask the human to take over a tab.", (p, d) => {
    d.browser.requestTakeover(p.tabId, p.reason);
    return { ok: true };
  }),
  "browser.revoke": m(z.object({ tabId: z.number().int(), reason: z.string().optional() }), "Release a delegated tab.", (p, d) => {
    d.extHub.revoke(p.tabId, p.reason);
    return { ok: true };
  }),
  "browser.stop_all": system(DaemonSystemMethods["browser.stop_all"], async (p, d) => {
    d.extHub.stopAll(p.reason);
    await d.cdpBrowser.stopAll();
    return { ok: true as const };
  }),
  "browser.apps.list": system(DaemonSystemMethods["browser.apps.list"], (_p, d) => ({ apps: d.webApps.listApps() })),
  "browser.apps.upsert": system(DaemonSystemMethods["browser.apps.upsert"], (p, d) => d.webApps.upsertApp(p.app)),
  "browser.apps.delete": system(DaemonSystemMethods["browser.apps.delete"], (p, d) => d.webApps.deleteApp(p.id)),
  "browser.tabs.list": system(DaemonSystemMethods["browser.tabs.list"], async (_p, d) => ({
    ...await d.cdpBrowser.detect(), tabs: await d.cdpBrowser.listTabs(), running: d.cdpBrowser.running,
  })),
  "browser.tabs.open": system(DaemonSystemMethods["browser.tabs.open"], (p, d) => d.cdpBrowser.openTab(p)),
  "browser.tabs.close": system(DaemonSystemMethods["browser.tabs.close"], (p, d) => d.cdpBrowser.closeTab(p.tabId)),
  "browser.tabs.update": system(DaemonSystemMethods["browser.tabs.update"], (p, d) => d.cdpBrowser.updateTab(p)),
  "browser.tabs.navigate": system(DaemonSystemMethods["browser.tabs.navigate"], async (p, d) => ({
    tab: await d.cdpBrowser.navigateTab(p),
  })),
  "browser.mesh_tabs.publish": system(DaemonSystemMethods["browser.mesh_tabs.publish"], (p, d) => ({
    ok: true as const,
    snapshot: publishMeshTabs(d.core, { podId: d.core.podId, podName: d.config.podName, os: localOs() }, p.tabs, d.core.clock()),
  })),
  "browser.mesh_tabs.list": system(DaemonSystemMethods["browser.mesh_tabs.list"], (p, d) => listMeshTabs(d.core, d.core.podId, p.includeSelf)),
  "browser.pairing": system(DaemonSystemMethods["browser.pairing"], (_p, d) => ({
    token: d.config.chromeToken,
    endpoint: `${d.url.replace(/^http/, "ws")}/ws/chrome-ext`,
  })),

  "mcp.servers.list": system(DaemonSystemMethods["mcp.servers.list"], (_p, d) => ({ servers: d.mcpClients.list() })),
  "mcp.servers.register": system(DaemonSystemMethods["mcp.servers.register"], (p, d) => ({ server: d.mcpClients.register(p) })),
  "mcp.servers.remove": system(DaemonSystemMethods["mcp.servers.remove"], (p, d) => ({ ok: d.mcpClients.remove(p.id) })),
  "mcp.oauth.start": system(DaemonSystemMethods["mcp.oauth.start"], (p, d) => oauthRpc(() => d.mcpOAuth.startAuth(mcpServer(d, p.serverId), p.scopes))),
  "mcp.oauth.status": system(DaemonSystemMethods["mcp.oauth.status"], (p, d) => {
    if (p.serverId) mcpServer(d, p.serverId);
    return { statuses: d.mcpOAuth.statuses(p.serverId) };
  }),
  "mcp.oauth.refresh": system(DaemonSystemMethods["mcp.oauth.refresh"], (p, d) => oauthRpc(async () => {
    mcpServer(d, p.serverId);
    return { status: await d.mcpOAuth.refreshNow(p.serverId) };
  })),
  "mcp.oauth.disconnect": system(DaemonSystemMethods["mcp.oauth.disconnect"], (p, d) => oauthRpc(async () => {
    await d.mcpOAuth.disconnect(p.serverId);
    return { ok: true as const };
  })),
  "mcp.tools.list": m(z.object({ server: z.string(), refresh: z.boolean().default(false) }), "Discover an MCP server's tools.", async (p, d) => ({
    tools: await d.mcpClients.discoverTools(p.server, { refresh: p.refresh }),
  })),
  "mcp.tools.call": m(
    z.object({ server: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()).default({}) }),
    "Call an MCP tool as the owner.",
    (p, d) => d.mcpClients.callTool(p.server, p.tool, p.arguments),
  ),

  "cli.list": system(DaemonSystemMethods["cli.list"], (_p, d) => ({ clis: d.cli.discover() })),
  "cli.register": m(z.object({ name: z.string(), path: z.string().optional(), description: z.string().optional() }), "Register a custom CLI.", (p, d) => ({
    cli: d.cli.register(p),
  })),
  "cli.run": m(
    z.object({ cli: z.string(), args: z.array(z.string()).default([]), cwd: z.string().optional(), timeoutMs: z.number().int().positive().optional() }),
    "Run a CLI as the owner.",
    (p, d) => d.cli.run(p),
  ),

  "importer.helm_v1": system(DaemonSystemMethods["importer.helm_v1"],
    (p, d) => ({ report: "path" in p ? importHelmV1FromSqlite(d.core, p.path) : importHelmV1FromJson(d.core, p.data) }),
  ),

  "importer.muse_bundle": system(DaemonSystemMethods["importer.muse_bundle"],
    async (p, d) => {
      const summary = await ("dirPath" in p ? importMuseBundleFromDir(d.core, p.dirPath) : importMuseBundle(d.core, p.bundle));
      // Imported facts / blocks become Matters; any legacy guide:* blocks become skills (SKILL.md files already import as skills).
      d.core.matters.migrateLegacy();
      d.core.skills.migrateLegacyGuides();
      return summary;
    },
  ),

  "acp.discover": system(DaemonSystemMethods["acp.discover"], async (p, d) => ({ agents: await d.discoverAcp(p.refresh) })),
  "acp.models": system(DaemonSystemMethods["acp.models"], (p, d) => d.acpModels.get(p)),

  "android.commands.enqueue": m(z.object({ command: z.record(z.string(), z.unknown()) }), "Queue a command for the owner's phone.", (p, d) => ({
    record: d.android.enqueue(p.command as never, "owner"),
  })),
  "android.commands.list": m(Empty, "Android command queue.", (_p, d) => ({ commands: d.android.list() })),

  "mesh.status": system(DaemonSystemMethods["mesh.status"], (_p, d) => ({
    podId: d.core.podId,
    podName: d.config.podName,
    advertiseUrl: d.advertisedUrl,
    mode: d.mesh.mode,
    anchorPodId: d.mesh.anchorPodId(),
    isAnchor: d.mesh.isAnchor(),
    peers: d.mesh.peerStates(),
    pods: d.core.listPods().pods,
  })),
  "mesh.sync": system(DaemonSystemMethods["mesh.sync"], async (_p, d) => ({ results: await d.mesh.syncNow() })),
  "mesh.sync_status": system(DaemonSystemMethods["mesh.sync_status"], (_p, d) => d.mesh.syncStatus()),
  "mesh.join_info": system(DaemonSystemMethods["mesh.join_info"], (_p, d) => d.meshJoinInfo()),
  "mesh.add_peer": system(DaemonSystemMethods["mesh.add_peer"], (p, d) => d.addMeshPeer(p)),
  "mesh.remove_peer": system(DaemonSystemMethods["mesh.remove_peer"], (p, d) => d.removeMeshPeer(p)),
  /** @deprecated use `mesh.add_peer` (kept for older clients). */
  "mesh.peers.add": m(z.object({ baseUrl: z.url() }), "Add a peer pod URL (pairs live, like mesh.add_peer).", async (p, d) => {
    await d.addMeshPeer({ url: p.baseUrl });
    return { peers: d.mesh.peerStates() };
  }),

  "cron.jobs.list": m(Empty, "Scheduled jobs.", (_p, d) => ({ jobs: d.cron.list() })),
  "cron.jobs.upsert": m(z.record(z.string(), z.unknown()), "Create / update a cron job.", (p, d) => ({ job: d.cron.upsert(p) })),
  "cron.jobs.remove": m(z.object({ name: z.string() }), "Remove a cron job.", (p, d) => ({ ok: d.cron.remove(p.name) })),
  "cron.tick": m(z.object({ at: z.string().optional() }).default({}), "Evaluate cron jobs for a minute now.", async (p, d) => ({
    fired: await d.cron.tick(p.at ? new Date(p.at) : undefined),
  })),

  "agents.internal_model.get": system(DaemonSystemMethods["agents.internal_model.get"], (_p, d) => {
    const config = d.runtime.getInternalModel();
    return { config, ...d.runtime.internalModelStatus(config) };
  }),
  "agents.internal_model.set": system(DaemonSystemMethods["agents.internal_model.set"], (p, d) => ({ config: d.runtime.setInternalModel(p.config) })),

  "integrations.t3_code.get": system(DaemonSystemMethods["integrations.t3_code.get"], async (p, d) => ({
    config: d.t3Code.getConfig(), status: await d.t3Code.status(p.refresh),
  })),
  "integrations.t3_code.set": system(DaemonSystemMethods["integrations.t3_code.set"], async (p, d) => {
    const config = d.t3Code.setConfig(p.config);
    return { config, status: await d.t3Code.status(true) };
  }),
  "integrations.t3_code.connect": system(DaemonSystemMethods["integrations.t3_code.connect"], (p, d) => d.t3Code.connect(p)),
  "integrations.t3_code.watches.list": system(DaemonSystemMethods["integrations.t3_code.watches.list"], async (p, d) => ({
    items: d.t3McpWatcher.listProtocol(p),
  })),
  "integrations.github.get": system(DaemonSystemMethods["integrations.github.get"], async (p, d) => ({
    config: d.githubPrWatcher.getConfig(),
    status: await d.githubPrWatcher.status(p.refresh),
  })),
  "integrations.github.set": system(DaemonSystemMethods["integrations.github.set"], (p, d) =>
    d.githubPrWatcher.setConfig(p.config, p.pat),
  ),
  "integrations.github.test": system(DaemonSystemMethods["integrations.github.test"], (p, d) =>
    d.githubPrWatcher.testConnection(p),
  ),
  "integrations.github.poll": system(DaemonSystemMethods["integrations.github.poll"], (p, d) =>
    d.githubPrWatcher.pollNow(p.linkId),
  ),
  "dictation.get": system(DaemonSystemMethods["dictation.get"], (_p, d) => ({
    config: d.dictation.getConfig(),
    status: d.dictation.getStatus(),
    history: d.dictation.getHistory(),
  })),
  "dictation.set": system(DaemonSystemMethods["dictation.set"], (p, d) => d.dictation.setConfig(p.config)),
  "dictation.transcribe": system(DaemonSystemMethods["dictation.transcribe"], (p, d) => d.dictation.transcribe(p)),
  "dictation.finalize": system(DaemonSystemMethods["dictation.finalize"], (p, d) => d.dictation.finalizeStreamedTranscript(p)),
  "dictation.prewarm": system(DaemonSystemMethods["dictation.prewarm"], async (_p, d) => {
    await d.dictation.prewarm();
    return { ok: true as const };
  }),
  "dictation.retry": system(DaemonSystemMethods["dictation.retry"], (p, d) => d.dictation.retry(p.id, { rawOnly: p.rawOnly, provider: p.provider })),
  "dictation.history.clear": system(DaemonSystemMethods["dictation.history.clear"], (_p, d) => d.dictation.clearHistory()),
  "clips.list": system(DaemonSystemMethods["clips.list"], (_p, d) => ({ clips: d.clips.list() })),
  "clips.get": system(DaemonSystemMethods["clips.get"], (p, d) => ({ clip: d.clips.get(p.id) })),
  "clips.update": system(DaemonSystemMethods["clips.update"], (p, d) => ({ clip: d.clips.update(p) })),
  "clips.delete": system(DaemonSystemMethods["clips.delete"], (p, d) => ({ deleted: d.clips.delete(p.id) })),
  "clips.transcribe": system(DaemonSystemMethods["clips.transcribe"], async (p, d) => ({ clip: await d.clips.transcribe(p) })),
  "clips.summarize": system(DaemonSystemMethods["clips.summarize"], async (p, d) => ({ clip: await d.clips.summarize(p.id) })),
  "clips.publishToHub": system(DaemonSystemMethods["clips.publishToHub"], async (p, d) => ({ clip: await d.clips.publishToHub(p.id) })),
  "system.diagnostics": system(DaemonSystemMethods["system.diagnostics"], (_p, d) => d.diagnostics()),
  "system.diagnostics_bundle": system(DaemonSystemMethods["system.diagnostics_bundle"], (p, d) => d.diagnosticsBundle(p.limit)),
  "secrets.requests.list": system(DaemonSystemMethods["secrets.requests.list"], (p, d) => ({ items: d.secretRequests.list(p) })),
  "secrets.requests.submit": system(DaemonSystemMethods["secrets.requests.submit"], (p, d) => {
    const request = d.secretRequests.submit(p.id, p.values);
    if (request.delivery === "secretRef") d.reloadConnectors();
    return { request };
  }),
  "secrets.requests.cancel": system(DaemonSystemMethods["secrets.requests.cancel"], (p, d) => ({ request: d.secretRequests.cancel(p.id, p.reason) })),
  "secrets.set": system(DaemonSystemMethods["secrets.set"], (p, d) => {
    d.secrets.set(p.name, p.value);
    d.reloadConnectors();
    return { ref: `secret:${p.name}` };
  }),
  "debug.inspectChat": system(DaemonSystemMethods["debug.inspectChat"], (p, d) => inspectChat(d, p.ref)),
  "debug.publishChat": system(DaemonSystemMethods["debug.publishChat"], (p, d) => publishChatDebug(d, p.ref)),
  "hub.status": system(DaemonSystemMethods["hub.status"], (_p, d) => d.hubClient.getStatus()),
  "hub.configure": system(DaemonSystemMethods["hub.configure"], async (p, d) => {
    const status = await d.hubClient.configure(p.config);
    if (status.configured && status.config.enabled) {
      void d.hubSync.announceMesh().catch(() => undefined);
    }
    return status;
  }),
  "hub.test": system(DaemonSystemMethods["hub.test"], (p, d) => d.hubClient.testConnection(p.config)),
  "hub.syncNow": system(DaemonSystemMethods["hub.syncNow"], (_p, d) => d.hubClient.syncNow()),
  "hub.template.get": system(DaemonSystemMethods["hub.template.get"], (_p, d) => d.hubTemplateGet()),
  "hub.template.apply": system(DaemonSystemMethods["hub.template.apply"], async (p, d) => ({ result: await d.hubTemplateApply(p) })),
  "hub.template.export": system(DaemonSystemMethods["hub.template.export"], (p, d) => d.hubTemplateExport(p)),
  "hub.template.publish": system(DaemonSystemMethods["hub.template.publish"], async (p, d) => ({ template: await d.hubTemplatePublish(p.template) })),
  "hub.webhooks.list": system(DaemonSystemMethods["hub.webhooks.list"], (_p, d) => d.hubClient.listWebhooks()),
  "hub.webhooks.create": system(DaemonSystemMethods["hub.webhooks.create"], (p, d) => d.hubClient.createWebhook(p)),
  "hub.webhooks.update": system(DaemonSystemMethods["hub.webhooks.update"], (p, d) => d.hubClient.updateWebhook(p)),
  "hub.webhooks.newSecret": system(DaemonSystemMethods["hub.webhooks.newSecret"], (p, d) => d.hubClient.newWebhookSecret(p)),
  "hub.webhooks.delete": system(DaemonSystemMethods["hub.webhooks.delete"], (p, d) => d.hubClient.deleteWebhook(p.id)),
  "hub.cloud.status": system(DaemonSystemMethods["hub.cloud.status"], (_p, d) => d.hubClient.getCloudPodStatus()),
  "hub.cloud.ensure": system(DaemonSystemMethods["hub.cloud.ensure"], (p, d) => d.hubClient.ensureCloudPod(p)),
  "hub.cloud.restart": system(DaemonSystemMethods["hub.cloud.restart"], (_p, d) => d.hubClient.restartCloudPod()),
  "hub.files.status": system(DaemonSystemMethods["hub.files.status"], (_p, d) => d.hubSync.getStatus()),
  "hub.sync.fleetStatus": system(DaemonSystemMethods["hub.sync.fleetStatus"], (_p, d) => d.hubSync.getFleetStatus()),
  "hub.files.syncNow": system(DaemonSystemMethods["hub.files.syncNow"], (_p, d) => d.hubSync.syncNow()),
  "issues.list": system(DaemonSystemMethods["issues.list"], (p, d) => ({ items: d.core.issues.list(p) })),
  "issues.create": system(DaemonSystemMethods["issues.create"], async (p, d) => ({ issue: await d.hubClient.createIssue(p) })),
  "issues.updateStatus": system(DaemonSystemMethods["issues.updateStatus"], (p, d) => ({ issue: d.core.issues.updateStatus(p.id, p.status) })),
  "automations.list": system(DaemonSystemMethods["automations.list"], (p, d) => ({
    items: d.automationStore.list(p).map((source) => automationSummary(d.core, source)),
  })),
  "automations.get": system(DaemonSystemMethods["automations.get"], (p, d) => {
    const source = d.automationStore.require(p.id);
    return { source, summary: automationSummary(d.core, source) };
  }),
  "automations.save": system(DaemonSystemMethods["automations.save"], (p, d) => ({ source: d.automationStore.save(p).source })),
  "automations.delete": system(DaemonSystemMethods["automations.delete"], (p, d) => ({ deleted: d.automationStore.delete(p.id) })),
  "automations.toggle": system(DaemonSystemMethods["automations.toggle"], (p, d) => ({ manifest: d.automationStore.toggle(p.id, p.enabled) })),
  "automations.run": system(DaemonSystemMethods["automations.run"], async (p, d) => ({ run: await d.automationRunner.run(p.id, { input: p.input }) })),
  "automations.renderUi": system(DaemonSystemMethods["automations.renderUi"], (p, d) => d.automationRunner.renderUi(p.id, p.params)),
  "automations.runUiAction": system(DaemonSystemMethods["automations.runUiAction"], (p, d) => d.automationRunner.runUiAction(p.id, p.action, p.payload, p.params)),
  "automations.runs": system(DaemonSystemMethods["automations.runs"], (p, d) => ({ items: d.core.automationRuns.list(p) })),
  "automations.publish": system(DaemonSystemMethods["automations.publish"], async (p, d) => {
    // A failed push is retried by the next hub git sync; the local publish commit stands.
    const res = await d.automationStore.publishToShared(p.id, d.hubClient.gitSync(), p.message);
    if (res.error) d.logger.warn("automation publish push failed; will retry on next hub sync", { automationId: p.id, error: res.error });
    return { manifest: res.manifest, ...(res.commitSha ? { commitSha: res.commitSha } : {}) };
  }),
  "studio.list": system(DaemonSystemMethods["studio.list"], (_p, d) => ({ items: d.studio.list() })),
  "studio.get": system(DaemonSystemMethods["studio.get"], (p, d) => d.studio.get(p.appId)),
  "studio.create": system(DaemonSystemMethods["studio.create"], (p, d) => d.studio.create(p)),
  "studio.save": system(DaemonSystemMethods["studio.save"], (p, d) => d.studio.save(p)),
  "studio.publish": system(DaemonSystemMethods["studio.publish"], (p, d, ctx) => d.studio.publish(p, ctx.signal)),
  "studio.history": system(DaemonSystemMethods["studio.history"], (p, d) => ({ items: d.studio.history(p.appId, p.limit) })),
  "studio.restore": system(DaemonSystemMethods["studio.restore"], (p, d) => d.studio.restore(p)),
  "studio.delete": system(DaemonSystemMethods["studio.delete"], (p, d) => ({ deleted: d.studio.delete(p.appId) })),
  "studio.metadata": system(DaemonSystemMethods["studio.metadata"], (p, d, ctx) => d.studio.metadata(p, ctx.signal)),
  "studio.live.page": system(DaemonSystemMethods["studio.live.page"], (p, d, ctx) => d.studio.livePage(p, ctx.signal)),
  "studio.live.action": system(DaemonSystemMethods["studio.live.action"], (p, d, ctx) => d.studio.liveAction(p, ctx.signal)),
  "studio.ask": system(DaemonSystemMethods["studio.ask"], (p, d) => ({ turn: d.studio.jobs.ask(p) })),
  "studio.chat": system(DaemonSystemMethods["studio.chat"], (p, d) => d.studio.jobs.chat(p)),
  "studio.suggest": system(DaemonSystemMethods["studio.suggest"], async (p, d, ctx) => ({
    proposal: await suggestStudioEdit(d, d.studio.draft(p.appId), p, ctx.signal),
  })),
  "activity.record": system(DaemonSystemMethods["activity.record"], (p, d) => ({
    ok: true as const,
    ...d.core.activity.record(p.entries, p.current),
  })),
  "activity.list": system(DaemonSystemMethods["activity.list"], (p, d) => {
    const current = d.core.activity.current();
    return { ...(current ? { current } : {}), entries: d.core.activity.list(p) };
  }),
  "activity.clear": system(DaemonSystemMethods["activity.clear"], (_p, d) => ({ ok: true as const, cleared: d.core.activity.clear() })),
  "slack.session.sync": system(DaemonSystemMethods["slack.session.sync"], (p, d) => {
    try {
      const { workspaces, updatedAt } = d.slackSession.sync(p);
      d.logger.info("slack session synced", { source: p.source, workspaces: workspaces.map((w) => w.name ?? w.domain ?? w.teamId), count: workspaces.length });
      return { ok: true as const, workspaces, updatedAt };
    } catch (e) {
      if (e instanceof SlackSessionError) throw new HelmError("bad_request", e.message);
      throw e;
    }
  }),
  "slack.session.status": system(DaemonSystemMethods["slack.session.status"], (_p, d) => d.slackSession.status()),
  "slack.session.test": system(DaemonSystemMethods["slack.session.test"], async (p, d) => {
    try {
      return await d.slackWorkspace.testAll(p.workspace);
    } catch (e) {
      if (e instanceof SlackSessionError) throw new HelmError("bad_request", e.message);
      throw e;
    }
  }),
  "slack.session.clear": system(DaemonSystemMethods["slack.session.clear"], (_p, d) => {
    d.slackSession.clear();
    d.logger.info("slack session cleared");
    return { ok: true as const };
  }),
  "secrets.list": system(DaemonSystemMethods["secrets.list"], (_p, d) => ({ names: d.secrets.names() })),
  "secrets.delete": system(DaemonSystemMethods["secrets.delete"], (p, d) => {
    const existed = d.secrets.names().includes(p.name);
    if (existed) d.secrets.delete(p.name);
    return { deleted: existed };
  }),
} satisfies Record<string, DaemonMethod<any>>;

export type DaemonMethodName = keyof typeof DaemonMethods;

/** Dispatch any RPC (protocol or daemon-level) into an `RpcResponse` envelope. */
export async function handleRpc(daemon: HelmDaemon, raw: unknown, ctx: DaemonRpcContext): Promise<RpcResponse> {
  const req = raw as { id?: unknown; method?: unknown; params?: unknown };
  const id = typeof req?.id === "string" && req.id ? req.id : "";
  if (!id || typeof req.method !== "string") {
    return { id, ok: false, error: { code: "bad_request", message: "request needs string id and method" } };
  }
  if (Object.prototype.hasOwnProperty.call(RpcMethods, req.method)) {
    return dispatchRpc(daemon.rpcHandlers, { id, method: req.method, params: req.params }, ctx);
  }
  if (!Object.hasOwn(DaemonMethods, req.method)) {
    return { id, ok: false, error: { code: "not_found", message: `unknown method ${req.method}` } };
  }
  const method = DaemonMethods[req.method as DaemonMethodName] as DaemonMethod;
  try {
    const params = method.input.parse(req.params ?? {});
    const result = await method.handler(params, daemon, ctx);
    return { id, ok: true, result: result ?? null };
  } catch (e) {
    if (e instanceof MeshPeerError) {
      const code = e.reason === "unreachable" ? "unavailable" : e.reason === "unauthorized" ? "forbidden" : "bad_request";
      return { id, ok: false, error: { code, message: e.message, data: { reason: e.reason } } };
    }
    if (e instanceof HelmError) return { id, ok: false, error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) } };
    if ((e as { name?: string })?.name === "ZodError") return { id, ok: false, error: { code: "bad_request", message: (e as Error).message } };
    const code = (e as { code?: string })?.code === "unavailable" ? "unavailable" : "internal";
    return { id, ok: false, error: { code, message: (e as Error)?.message ?? String(e) } };
  }
}
