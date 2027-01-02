import { dispatchRpc, HelmError } from "@helm/core";
import { chatPreview, DaemonSystemMethods, exportChatMarkdown, RpcMethods, type RpcResponse } from "@helm/protocol";
import { z } from "zod";
import type { HelmDaemon } from "../server";
import { modelForTurn } from "../agents/default-agent";
import { toolJsonSchema } from "../agents/tool-registry";
import { automationSummary } from "../agents/automation-tools";
import { executeChatUiAction, resolveChatUiPayload } from "../agents/chat-ui-tools";
import { keepChatUiAsApp } from "../agents/app-tools";
import { dispatchTask } from "../triggers/board";
import { TriggerMethods } from "../triggers/rpc";
import { MeshPeerError } from "../mesh/sync-manager";
import { McpOAuthError } from "../tools/mcp-oauth";
import { inspectChat, publishChatDebug } from "../debug/chat-debug";
import { SlackSessionError } from "../slack/session";
import { isCallerAllowedForRpc } from "./access";
import { m, system, type DaemonMethod, type DaemonRpcContext } from "./method";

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
/** Only for the Helm app on this computer: another one cannot know when this one sleeps. */
const localOnly = (ctx: DaemonRpcContext): void => {
  if (!ctx.local) throw new HelmError("forbidden", "Only from this computer.");
};

/**
 * Daemon-level RPC methods (beyond the protocol's `RpcMethods`): agent
 * dispatch, triggers, browser status and Sites, MCP / CLI management, and
 * mesh control. Same envelope as protocol methods.
 */
export const DaemonMethods = {
  ...TriggerMethods,
  "board.dispatch": system(DaemonSystemMethods["board.dispatch"], (p, d) => dispatchTask(d.core, p)),
  "system.update_status": system(DaemonSystemMethods["system.update_status"], (_p, d) => d.updates.status()),
  "system.update_check": system(DaemonSystemMethods["system.update_check"], (_p, d) => d.updates.check()),
  "system.update_apply": system(DaemonSystemMethods["system.update_apply"], (p, d, ctx) => d.updates.apply(p, ctx.updateClientId)),
  "system.update_config": system(DaemonSystemMethods["system.update_config"], (p, d) => {
    d.updates.config(p);
    return d.updates.configChanged();
  }),
  "run.dispatch": system(DaemonSystemMethods["run.dispatch"], (p, d) => {
    if (p.threadId) d.core.threads.requireVisible(p.threadId);
    if (p.timezone) d.core.noteTimezone(p.timezone);
    return d.runtime.dispatch({ ...p, fromPhone: p.from === "phone" });
  }),
  "runs.get": m(z.object({ runId: z.string() }), "Fetch one run.", (p, d) => {
    const run = d.core.runs.get(p.runId);
    if (!run) throw new HelmError("not_found", `run not found: ${p.runId}`);
    return { run };
  }),
  "runs.continue_here": system(DaemonSystemMethods["runs.continue_here"], async (p, d, ctx) => {
    localOnly(ctx);
    if (!(await d.continuity.continueHereAsync(p.runId))) throw new HelmError("conflict", "This run is not held still or waiting for an offline computer.");
    return {};
  }),
  "power.sleeping": system(DaemonSystemMethods["power.sleeping"], async (_p, d, ctx) => {
    localOnly(ctx);
    await d.continuity.sleeping();
    return {};
  }),
  "power.woke": system(DaemonSystemMethods["power.woke"], (_p, d, ctx) => {
    localOnly(ctx);
    d.continuity.woke();
    return {};
  }),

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
    const { available } = await d.cdpBrowser.detect();
    return {
      podId: d.core.podId,
      capabilities: d.browser.localCapabilities(),
      ardia: d.ardiaHub.status(),
      tabs: d.ardiaHub.tabs(),
      managed: { available, running: d.cdpBrowser.running },
      peers: d.mesh.browserPeers(),
    };
  }),
  "browser.stop_all": system(DaemonSystemMethods["browser.stop_all"], async (p, d) => {
    d.ardiaHub.stopAll(p.reason);
    await Promise.all([d.cdpBrowser.stopAll(p.reason), d.publicBrowser?.stopAll(p.reason)]);
    return { ok: true as const };
  }),
  "browser.apps.list": system(DaemonSystemMethods["browser.apps.list"], (_p, d) => ({ apps: d.webApps.listApps() })),
  "browser.apps.upsert": system(DaemonSystemMethods["browser.apps.upsert"], (p, d) => d.webApps.upsertApp(p.app)),
  "browser.apps.delete": system(DaemonSystemMethods["browser.apps.delete"], (p, d) => d.webApps.deleteApp(p.id)),
  "browser.tabs.list": system(DaemonSystemMethods["browser.tabs.list"], async (_p, d) => ({
    ...await d.cdpBrowser.detect(), tabs: await d.cdpBrowser.listTabs(), running: d.cdpBrowser.running,
  })),
  "browser.pairing": system(DaemonSystemMethods["browser.pairing"], (_p, d) => ({ token: d.config.chromeToken })),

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

  "cli.list": system(DaemonSystemMethods["cli.list"], (_p, d) => ({ clis: d.cli.discover() })),
  "cli.register": m(z.object({ name: z.string(), path: z.string().optional(), description: z.string().optional() }), "Register a custom CLI.", (p, d) => ({
    cli: d.cli.register(p),
  })),
  "cli.run": m(
    z.object({ cli: z.string(), args: z.array(z.string()).default([]), cwd: z.string().optional(), timeoutMs: z.number().int().positive().optional() }),
    "Run a CLI as the owner.",
    (p, d) => d.cli.run(p),
  ),

  "acp.discover": system(DaemonSystemMethods["acp.discover"], async (p, d) => ({ agents: await d.discoverAcp(p.refresh) })),
  "ai.readiness": system(DaemonSystemMethods["ai.readiness"], async (p, d) => d.aiReadiness(p.refresh)),
  "acp.models": system(DaemonSystemMethods["acp.models"], (p, d) => d.acpModels.get(p)),

  "mesh.status": system(DaemonSystemMethods["mesh.status"], (_p, d) => ({
    podId: d.core.podId,
    podName: d.config.podName,
    advertiseUrl: d.advertisedUrl,
    mode: d.mesh.mode,
    peers: d.mesh.peerStates(),
    pods: d.core.listPods().pods,
    computerFacts: d.computerFacts(),
  })),
  "mesh.sync": system(DaemonSystemMethods["mesh.sync"], async (_p, d) => ({ results: await d.mesh.syncNow() })),
  "mesh.sync_status": system(DaemonSystemMethods["mesh.sync_status"], (_p, d) => d.mesh.syncStatus()),
  "mesh.ticket.create": system(DaemonSystemMethods["mesh.ticket.create"], (p, d) => d.createPairingTicket(p.kind)),
  "mesh.ticket.status": system(DaemonSystemMethods["mesh.ticket.status"], (p, d) => d.getPairingTicketStatus(p.ticketId)),
  "mesh.ticket.cancel": system(DaemonSystemMethods["mesh.ticket.cancel"], (p, d) => d.cancelPairingTicket(p.ticketId)),
  "mesh.devices.list": system(DaemonSystemMethods["mesh.devices.list"], (_p, d) => ({ devices: d.listPairedDevices() })),
  "mesh.devices.remove": system(DaemonSystemMethods["mesh.devices.remove"], (p, d, ctx) => {
    if (ctx.callerKind === "phone") {
      if (d.pairingStore.getDeviceMeta(p.id).legacyFullAccess) {
        throw new HelmError("forbidden", "Only a computer can sign out old pairings.");
      }
      if (!ctx.deviceId || p.id !== ctx.deviceId) {
        throw new HelmError("forbidden", "A phone can only remove itself.");
      }
    }
    return d.removePairedDevice(p.id, ctx.requestController);
  }),
  "mesh.devices.rename": system(DaemonSystemMethods["mesh.devices.rename"], (p, d, ctx) => {
    if (ctx.callerKind === "phone") {
      if (!ctx.deviceId || (p.id !== "self" && p.id !== ctx.deviceId)) {
        throw new HelmError("forbidden", "A phone can only rename itself.");
      }
      return d.renamePairedDevice(ctx.deviceId, p.name, { auto: p.auto, clientId: p.clientId, clientProof: p.clientProof, isSelf: true });
    }
    return d.renamePairedDevice(p.id, p.name, { auto: p.auto });
  }),
  "mesh.add_peer": system(DaemonSystemMethods["mesh.add_peer"], (p, d) => d.addMeshPeer(p)),
  "mesh.remove_peer": system(DaemonSystemMethods["mesh.remove_peer"], (p, d) => d.removeMeshPeer(p)),

  "agents.internal_model.get": system(DaemonSystemMethods["agents.internal_model.get"], (_p, d) => {
    const config = d.runtime.getInternalModel();
    return { config, ...d.runtime.internalModelStatus(config) };
  }),
  "agents.internal_model.set": system(DaemonSystemMethods["agents.internal_model.set"], (p, d) => ({ config: d.runtime.setInternalModel(p.config) })),

  "agents.stand_in": system(DaemonSystemMethods["agents.stand_in"], async (p, d) => {
    const saved = d.core.getRole(p.id)?.modelConfig;
    const model = saved && await modelForTurn(saved, d.llm);
    return { model: model && model !== saved ? model : null };
  }),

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
  "secrets.set": system(DaemonSystemMethods["secrets.set"], (p, d, ctx) => {
    if (ctx.callerKind === "phone" && d.secrets.isProtectedFromPhone(p.name)) {
      throw new HelmError(
        "forbidden",
        "A phone cannot change the company sign-in key or secrets kept only on this computer.",
      );
    }
    const opts = p.localOnly !== undefined ? { localOnly: p.localOnly } : undefined;
    d.secrets.set(p.name, p.value, opts);
    d.reloadConnectors();
    return { ref: `secret:${p.name}` };
  }),
  "debug.inspectChat": system(DaemonSystemMethods["debug.inspectChat"], (p, d) => inspectChat(d, p.ref)),
  "debug.publishChat": system(DaemonSystemMethods["debug.publishChat"], (p, d) => publishChatDebug(d, p.ref)),
  "chats.uis": system(DaemonSystemMethods["chats.uis"], async (p, d) => {
    if (p.threadId) d.core.threads.requireVisible(p.threadId);
    const raw = (p.ids?.length
      ? d.core.chatUis.listByIds(p.ids).filter((ui) => !p.threadId || ui.threadId === p.threadId)
      : p.threadId
        ? d.core.chatUis.listByThread(p.threadId)
        : []
    ).filter((ui) => {
      const th = d.core.getThread(ui.threadId);
      return th !== undefined && th.kind !== "system_internal";
    });
    if (p.includePayloads) {
      await Promise.all(
        raw.map((ui) => {
          const blobId = ui.payload.blob?.attachmentId;
          if (!blobId || d.attachments.get(blobId)) return Promise.resolve();
          return d.hubSync.pullAttachmentOnDemand(blobId).catch(() => undefined);
        }),
      );
    }
    const items = p.includePayloads ? raw.map((ui) => resolveChatUiPayload(ui, d.attachments)) : raw;
    return { items };
  }),
  "chats.uiAction": system(DaemonSystemMethods["chats.uiAction"], async (p, d) => {
    const rawUi = d.core.chatUis.get(p.uiId);
    const blobId = rawUi?.payload.blob?.attachmentId;
    if (blobId && !d.attachments.get(blobId)) {
      await d.hubSync.pullAttachmentOnDemand(blobId).catch(() => undefined);
    }
    return executeChatUiAction(p, {
      core: d.core,
      attachments: d.attachments,
      tools: d.tools,
      mcpClients: d.mcpClients,
    });
  }),
  "chats.export": system(DaemonSystemMethods["chats.export"], (p, d) => {
    const thread = d.core.threads.requireVisible(p.threadId);
    const task = thread.taskId ? d.core.tasks.get(thread.taskId) : undefined;
    const messages = d.core.threads.transcript(thread.id);
    const uis = d.core.chatUis.listByThread(thread.id);
    const title = chatPreview({ thread, ...(task && { task }), messages, uis }).title;
    const markdown = exportChatMarkdown({ title, messages, uis, includeTools: p.includeTools, redact: p.redact });
    return { threadId: thread.id, title, markdown };
  }),
  "hub.status": system(DaemonSystemMethods["hub.status"], (_p, d) => d.hubClient.getStatus()),
  "hub.configure": system(DaemonSystemMethods["hub.configure"], async (p, d) => {
    const status = await d.hubClient.configure(p.config, p.apiKey);
    if (status.configured && status.config.enabled) {
      void d.hubSync.announceMesh().catch(() => undefined);
    }
    return status;
  }),
  "hub.account": system(DaemonSystemMethods["hub.account"], (_p, d) => d.hubClient.account()),
  "hub.devices.list": system(DaemonSystemMethods["hub.devices.list"], (_p, d) => d.hubClient.listDevices()),
  "hub.devices.signOut": system(DaemonSystemMethods["hub.devices.signOut"], (p, d) => d.hubClient.signOutDevice(p.id)),
  "hub.devices.rename": system(DaemonSystemMethods["hub.devices.rename"], (p, d) => d.hubClient.renameDevice(p.id, p.label)),
  "hub.devices.invite": system(DaemonSystemMethods["hub.devices.invite"], (_p, d) => d.hubClient.inviteDevice()),
  "hub.test": system(DaemonSystemMethods["hub.test"], (p, d) => d.hubClient.testConnection(p.config, p.apiKey)),
  "hub.syncNow": system(DaemonSystemMethods["hub.syncNow"], (_p, d) => d.hubClient.syncNow()),
  "hub.invite": system(DaemonSystemMethods["hub.invite"], (p, d) => d.hubClient.readJoinLink(p.link)),
  "hub.join": system(DaemonSystemMethods["hub.join"], (p, d) => d.hubJoin(p.link, p.agreed)),
  "hub.webhooks.list": system(DaemonSystemMethods["hub.webhooks.list"], (_p, d) => d.hubClient.listWebhooks()),
  "hub.webhooks.create": system(DaemonSystemMethods["hub.webhooks.create"], async (p, d) => {
    const res = await d.hubClient.createWebhook(p);
    if (p.kind === "slack") d.core.seedSlackTrigger();
    return res;
  }),
  "hub.webhooks.update": system(DaemonSystemMethods["hub.webhooks.update"], (p, d) => d.hubClient.updateWebhook(p)),
  "hub.webhooks.newSecret": system(DaemonSystemMethods["hub.webhooks.newSecret"], (p, d) => d.hubClient.newWebhookSecret(p)),
  "hub.webhooks.delete": system(DaemonSystemMethods["hub.webhooks.delete"], (p, d) => d.hubClient.deleteWebhook(p.id)),
  "hub.cloud.status": system(DaemonSystemMethods["hub.cloud.status"], (_p, d) => d.hubClient.getCloudPodStatus()),
  "hub.cloud.ensure": system(DaemonSystemMethods["hub.cloud.ensure"], (p, d) => d.hubClient.ensureCloudPod(p)),
  "hub.cloud.restart": system(DaemonSystemMethods["hub.cloud.restart"], (_p, d) => d.hubClient.restartCloudPod()),
  "hub.files.status": system(DaemonSystemMethods["hub.files.status"], (_p, d) => d.hubSync.getStatus()),
  "hub.sync.fleetStatus": system(DaemonSystemMethods["hub.sync.fleetStatus"], (_p, d) => d.hubSync.getFleetStatus()),
  "hub.files.syncNow": system(DaemonSystemMethods["hub.files.syncNow"], (p, d) => d.hubSync.syncNow(p)),
  "issues.list": system(DaemonSystemMethods["issues.list"], async (p, d) => {
    const local = d.core.issues.list(p);
    if (!p.includeHub || !d.hubClient.isConfigured()) return { items: local };
    const statusFilter = p.status?.length === 1 ? p.status[0] : undefined;
    const remote = await d.hubClient.listHubIssues({ status: statusFilter, limit: p.limit });
    const byId = new Map(local.map((i) => [i.id, i]));
    for (const item of remote) {
      if (p.status?.length && !p.status.includes(item.status)) continue;
      if (p.kind && item.kind !== p.kind) continue;
      if (p.automationId && item.automationId !== p.automationId) continue;
      const existing = byId.get(item.id);
      if (!existing || item.updatedAt >= existing.updatedAt) {
        byId.set(item.id, item);
      }
    }
    const items = [...byId.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, p.limit);
    return { items };
  }),
  "issues.create": system(DaemonSystemMethods["issues.create"], async (p, d) => ({ issue: await d.hubClient.createIssue(p) })),
  "issues.updateStatus": system(DaemonSystemMethods["issues.updateStatus"], async (p, d) => {
    const local = d.core.issues.get(p.id);
    if (local) {
      const updated = d.core.issues.updateStatus(p.id, p.status);
      if (d.hubClient.isConfigured()) {
        await d.hubClient.updateHubIssueStatus(p.id, p.status).catch(() => null);
      }
      return { issue: updated };
    }
    const remote = await d.hubClient.updateHubIssueStatus(p.id, p.status);
    if (remote) return { issue: remote };
    return { issue: d.core.issues.updateStatus(p.id, p.status) };
  }),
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
    const source = d.automationStore.require(p.id);
    await d.apps.sync.setupGive({ kind: "automation", itemId: p.id, ...(p.message ? { words: p.message } : {}) });
    return { manifest: { ...source.manifest, scope: "shared" as const } };
  }),

  /* unified apps & company setup */
  "apps.list": system(DaemonSystemMethods["apps.list"], (p, d) => ({
    items: d.apps.store.list(p),
    notices: d.apps.sync.listRemovedNotices(),
  })),
  "apps.get": system(DaemonSystemMethods["apps.get"], (p, d) => d.apps.store.get(p.appId)),
  "apps.create": system(DaemonSystemMethods["apps.create"], (p, d) => d.apps.store.create(p)),
  "apps.edit": system(DaemonSystemMethods["apps.edit"], (p, d) => d.apps.store.edit(p)),
  "apps.saveDoc": system(DaemonSystemMethods["apps.saveDoc"], (p, d) => d.apps.store.saveDoc(p)),
  "apps.delete": system(DaemonSystemMethods["apps.delete"], (p, d) => d.apps.store.delete(p.appId)),
  "apps.history": system(DaemonSystemMethods["apps.history"], (p, d) => ({ items: d.apps.store.history(p.appId, p.limit) })),
  "apps.version": system(DaemonSystemMethods["apps.version"], (p, d) => d.apps.store.version(p.appId, p.versionId)),
  "apps.undo": system(DaemonSystemMethods["apps.undo"], (p, d) => d.apps.store.undo(p.appId)),
  "apps.goBack": system(DaemonSystemMethods["apps.goBack"], (p, d) => d.apps.store.goBack(p.appId, p.versionId, p.words)),
  "apps.bindSlot": system(DaemonSystemMethods["apps.bindSlot"], (p, d) => d.apps.store.bindSlot(p.appId, p.slot, p.connectionId)),
  "apps.dismissNews": system(DaemonSystemMethods["apps.dismissNews"], (p, d) => d.apps.store.dismissNews(p.appId)),
  "apps.dismissNotice": system(DaemonSystemMethods["apps.dismissNotice"], (p, d) => {
    d.apps.sync.dismissRemovedNotice(p.noticeId);
    return { ok: true as const };
  }),
  "apps.keep": system(DaemonSystemMethods["apps.keep"], async (p, d) => {
    if (p.chatUiId) {
      const rawUi = d.core.chatUis.get(p.chatUiId);
      const blobId = rawUi?.payload.blob?.attachmentId;
      if (blobId && !d.attachments.get(blobId)) {
        await d.hubSync.pullAttachmentOnDemand(blobId).catch(() => undefined);
      }
      const kept = keepChatUiAsApp(
        { core: d.core, apps: d.apps, attachments: d.attachments, mcpClients: d.mcpClients },
        { chatUiId: p.chatUiId, name: p.name, description: p.description },
      );
      return { summary: kept.summary, doc: kept.doc, version: kept.version };
    }
    return d.apps.store.keep({ name: p.name!, description: p.description, doc: p.doc! });
  }),
  "apps.page": system(DaemonSystemMethods["apps.page"], (p, d, ctx) => d.apps.runtime.page(p, ctx.signal)),
  "apps.action": system(DaemonSystemMethods["apps.action"], (p, d, ctx) => d.apps.runtime.action(p, ctx.signal)),
  "apps.autoPage": system(DaemonSystemMethods["apps.autoPage"], (p, d, ctx) => d.apps.runtime.autoPage(p, ctx.signal)),
  "apps.promoteAutoPage": system(DaemonSystemMethods["apps.promoteAutoPage"], (p, d) => d.apps.runtime.promoteAutoPage(p)),
  "apps.check": system(DaemonSystemMethods["apps.check"], (p, d, ctx) => d.apps.runtime.check(p, ctx.signal)),
  "apps.connections": system(DaemonSystemMethods["apps.connections"], (p, d) => d.apps.runtime.connections(p)),
  "apps.recordHistory": system(DaemonSystemMethods["apps.recordHistory"], (p, d, ctx) => d.apps.runtime.recordHistory(p, ctx.signal)),
  "apps.recordComments": system(DaemonSystemMethods["apps.recordComments"], (p, d, ctx) => d.apps.runtime.recordComments(p, ctx.signal)),
  "apps.flagIssue": system(DaemonSystemMethods["apps.flagIssue"], (p, d) => d.apps.runtime.flagIssue(p)),
  "apps.catalogue": system(DaemonSystemMethods["apps.catalogue"], (_p, d, ctx) => d.apps.sync.catalogue(ctx.signal)),
  "apps.install": system(DaemonSystemMethods["apps.install"], (p, d, ctx) => d.apps.sync.install(p, ctx.signal)),
  "apps.sharePreview": system(DaemonSystemMethods["apps.sharePreview"], async (p, d, ctx) => {
    const res = await d.appLook.sharePreview({ appId: p.appId, ...(p.pageId ? { pageId: p.pageId } : {}), theme: "light" }, ctx.signal);
    if (!res) return { preview: null, synthetic: true as const };
    return { preview: res.dataUri, width: res.width, height: res.height, synthetic: true as const };
  }),
  "apps.share": system(DaemonSystemMethods["apps.share"], (p, d, ctx) => d.apps.sync.share(p, ctx.signal)),
  "apps.updateCheck": system(DaemonSystemMethods["apps.updateCheck"], (p, d, ctx) => d.apps.sync.updateCheck(p, ctx.signal)),
  "apps.resolveConflict": system(DaemonSystemMethods["apps.resolveConflict"], (p, d) => d.apps.sync.resolveConflict(p)),
  "company.setup.status": system(DaemonSystemMethods["company.setup.status"], (_p, d, ctx) => d.apps.sync.setupStatus(ctx.signal)),
  "company.setup.sync": system(DaemonSystemMethods["company.setup.sync"], (p, d, ctx) => {
    if (ctx.callerKind === "phone" && p.agreed && p.agreed.length > 0) {
      throw new HelmError("forbidden", "Allowing local programs on this computer must be done from a computer.");
    }
    return d.apps.sync.setupSync(p, ctx.signal);
  }),
  "company.setup.goBack": system(DaemonSystemMethods["company.setup.goBack"], (p, d, ctx) => {
    if (ctx.callerKind === "phone" && p.agreed && p.agreed.length > 0) {
      throw new HelmError("forbidden", "Allowing local programs on this computer must be done from a computer.");
    }
    return d.apps.sync.setupGoBack(p, ctx.signal);
  }),
  "company.setup.resolveConflict": system(DaemonSystemMethods["company.setup.resolveConflict"], (p, d, ctx) => {
    if (ctx.callerKind === "phone" && p.agreed && p.agreed.length > 0) {
      throw new HelmError("forbidden", "Allowing local programs on this computer must be done from a computer.");
    }
    return d.apps.sync.setupResolveConflict(p);
  }),
  "company.setup.give": system(DaemonSystemMethods["company.setup.give"], (p, d, ctx) => d.apps.sync.setupGive(p, ctx.signal)),
  "company.setup.releases": system(DaemonSystemMethods["company.setup.releases"], (p, d, ctx) => d.apps.sync.setupReleases(p, ctx.signal)),
  "company.approvals.list": system(DaemonSystemMethods["company.approvals.list"], (_p, d, ctx) => d.apps.sync.approvalsList(ctx.signal)),
  "company.approvals.decide": system(DaemonSystemMethods["company.approvals.decide"], (p, d, ctx) => d.apps.sync.approvalsDecide(p, ctx.signal)),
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
      if (workspaces.length > 0) d.core.seedSlackTrigger();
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
  "secrets.list": system(DaemonSystemMethods["secrets.list"], (_p, d) => ({ names: d.secrets.names(), localOnly: d.secrets.localOnlyNames() })),
  "secrets.delete": system(DaemonSystemMethods["secrets.delete"], (p, d) => {
    const existed = d.secrets.names().includes(p.name);
    if (existed) {
      d.secrets.delete(p.name);
      if (d.hubClient.getConfig().apiKeyRef === `secret:${p.name}`) {
        d.antigravityProxy.revokeAll();
        void d.refreshHarnesses();
      }
    }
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
  const callerKind = ctx.callerKind ?? "owner";
  if (!isCallerAllowedForRpc(req.method, callerKind)) {
    return {
      id,
      ok: false,
      error: {
        code: "forbidden",
        message: callerKind === "phone" ? "A paired phone cannot do this." : "Only from this computer.",
      },
    };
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
