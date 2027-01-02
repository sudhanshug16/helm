import type { RpcMethod } from "@helm/protocol";
import type { CallerKind, OwnerAuthResult } from "../auth";
import type { DaemonMethodName } from "./daemon-rpc";

export type CallerScope = readonly CallerKind[];

/** Only the person directly at this computer. */
export const OWNER_ONLY: CallerScope = ["owner"];
/** This computer's person or another computer of the person — never a phone. */
export const COMPUTERS: CallerScope = ["owner", "computer"];
/** This computer, another computer of the person, or a paired phone. */
export const ALL_DEVICES: CallerScope = ["owner", "computer", "phone"];

/** Default scope for any new or undeclared method: never the phone. */
export const DEFAULT_UNDECLARED_RPC_SCOPE: CallerScope = COMPUTERS;

export type AllRpcMethodName = RpcMethod | DaemonMethodName;

/**
 * Single authoritative caller-scope table for EVERY RPC method on `helmd`.
 *
 * Every method MUST declare who may call it (`OWNER_ONLY`, `COMPUTERS`, or `ALL_DEVICES`).
 * A unit test fails if any method in `RpcMethods` or `DaemonMethods` is missing here.
 *
 * Phones may use what their pages use (chats, tasks, apps, schedules, synced files,
 * approvals, dictation, status, setting a secret, and removing themselves) and NEVER
 * methods that mint or reveal access (tickets, other devices, tokens, readable secrets,
 * browser pairing, running programs directly, registering MCP servers, updates, peers).
 */
export const RPC_METHOD_SCOPES: Record<AllRpcMethodName, CallerScope> = {
  /* ------------------------------ Core RPCs ------------------------------ */
  "system.health": ALL_DEVICES,

  "skills.list": ALL_DEVICES,
  "skills.get": ALL_DEVICES,
  "skills.upsert": ALL_DEVICES,
  "skills.archive": ALL_DEVICES,

  "habits.list": ALL_DEVICES,
  "habits.upsert": ALL_DEVICES,
  "habits.delete": ALL_DEVICES,

  "projects.list": ALL_DEVICES,
  "projects.create": ALL_DEVICES,
  "projects.update": ALL_DEVICES,
  "projects.archive": ALL_DEVICES,
  "projects.thread": ALL_DEVICES,

  "tasks.list": ALL_DEVICES,
  "tasks.get": ALL_DEVICES,
  "tasks.create": ALL_DEVICES,
  "tasks.update": ALL_DEVICES,
  "tasks.comment": ALL_DEVICES,

  "threads.list": ALL_DEVICES,
  "threads.get": ALL_DEVICES,
  "threads.create": ALL_DEVICES,
  "threads.messages": ALL_DEVICES,
  "threads.changes": ALL_DEVICES,
  "threads.message": ALL_DEVICES,
  "threads.send": ALL_DEVICES,
  "threads.search": ALL_DEVICES,
  "threads.find": ALL_DEVICES,
  "threads.editMessage": ALL_DEVICES,
  "threads.markRead": ALL_DEVICES,
  "threads.markUnread": ALL_DEVICES,
  "threads.rename": ALL_DEVICES,
  "threads.archive": ALL_DEVICES,
  "threads.unarchive": ALL_DEVICES,
  "threads.setPod": ALL_DEVICES,
  "threads.linkTask": ALL_DEVICES,
  "threads.bulk": ALL_DEVICES,
  "threads.links.list": ALL_DEVICES,
  "threads.links.attach": ALL_DEVICES,
  "threads.links.update": ALL_DEVICES,
  "threads.links.remove": ALL_DEVICES,

  "agents.list": ALL_DEVICES,
  "agents.upsert": COMPUTERS,

  "runs.list": ALL_DEVICES,
  "runs.cancel": ALL_DEVICES,

  "runPlacement.get": ALL_DEVICES,
  "runPlacement.set": COMPUTERS,
  "quietTime.get": ALL_DEVICES,
  "quietTime.set": ALL_DEVICES,

  "memory.matters.list": ALL_DEVICES,
  "memory.matters.get": ALL_DEVICES,
  "memory.matters.search": ALL_DEVICES,
  "memory.matters.create": ALL_DEVICES,
  "memory.matters.update": ALL_DEVICES,
  "memory.matters.archive": ALL_DEVICES,

  "connectors.list": COMPUTERS,
  "connectors.upsert": COMPUTERS,
  "connectors.delete": COMPUTERS,

  "mesh.pods.list": ALL_DEVICES,
  "mesh.cursor": ALL_DEVICES,

  /* ----------------------------- Daemon RPCs ----------------------------- */
  "triggers.list": ALL_DEVICES,
  "triggers.draft": ALL_DEVICES,
  "triggers.save": ALL_DEVICES,
  "triggers.delete": ALL_DEVICES,
  "triggers.runNow": ALL_DEVICES,

  "board.dispatch": ALL_DEVICES,
  "run.dispatch": ALL_DEVICES,
  "runs.get": ALL_DEVICES,
  "runs.continue_here": OWNER_ONLY,
  "power.sleeping": OWNER_ONLY,
  "power.woke": OWNER_ONLY,

  "system.update_status": COMPUTERS,
  "system.update_check": COMPUTERS,
  "system.update_apply": COMPUTERS,
  "system.update_config": COMPUTERS,
  "system.diagnostics": ALL_DEVICES,
  "system.diagnostics_bundle": COMPUTERS,

  "tools.list": COMPUTERS,
  "tools.call": COMPUTERS,

  "browser.status": COMPUTERS,
  "browser.stop_all": COMPUTERS,
  "browser.apps.list": ALL_DEVICES,
  "browser.apps.upsert": COMPUTERS,
  "browser.apps.delete": COMPUTERS,
  "browser.tabs.list": COMPUTERS,
  "browser.pairing": OWNER_ONLY,

  "mcp.servers.list": COMPUTERS,
  "mcp.servers.register": COMPUTERS,
  "mcp.servers.remove": COMPUTERS,
  "mcp.oauth.start": COMPUTERS,
  "mcp.oauth.status": COMPUTERS,
  "mcp.oauth.refresh": COMPUTERS,
  "mcp.oauth.disconnect": COMPUTERS,

  "cli.list": COMPUTERS,
  "cli.register": COMPUTERS,
  "cli.run": COMPUTERS,

  "acp.discover": COMPUTERS,
  "ai.readiness": ALL_DEVICES,
  "acp.models": COMPUTERS,

  "mesh.status": ALL_DEVICES,
  "mesh.sync": ALL_DEVICES,
  "mesh.sync_status": ALL_DEVICES,
  "mesh.ticket.create": COMPUTERS,
  "mesh.ticket.status": COMPUTERS,
  "mesh.ticket.cancel": COMPUTERS,
  "mesh.devices.list": COMPUTERS,
  // Phone is allowed ONLY for its own deviceId (enforced in handler).
  "mesh.devices.remove": ALL_DEVICES,
  "mesh.devices.rename": ALL_DEVICES,
  "mesh.add_peer": COMPUTERS,
  "mesh.remove_peer": COMPUTERS,

  "agents.internal_model.get": COMPUTERS,
  "agents.internal_model.set": COMPUTERS,
  "agents.stand_in": ALL_DEVICES,

  "integrations.t3_code.get": COMPUTERS,
  "integrations.t3_code.set": COMPUTERS,
  "integrations.t3_code.connect": COMPUTERS,
  "integrations.t3_code.watches.list": COMPUTERS,
  "integrations.github.get": COMPUTERS,
  "integrations.github.set": COMPUTERS,
  "integrations.github.test": COMPUTERS,
  "integrations.github.poll": COMPUTERS,

  "dictation.get": ALL_DEVICES,
  "dictation.set": ALL_DEVICES,
  "dictation.transcribe": ALL_DEVICES,
  "dictation.finalize": ALL_DEVICES,
  "dictation.prewarm": ALL_DEVICES,
  "dictation.retry": ALL_DEVICES,
  "dictation.history.clear": ALL_DEVICES,

  "clips.list": COMPUTERS,
  "clips.get": COMPUTERS,
  "clips.update": COMPUTERS,
  "clips.delete": COMPUTERS,
  "clips.transcribe": COMPUTERS,
  "clips.summarize": COMPUTERS,
  "clips.publishToHub": COMPUTERS,

  "secrets.requests.list": ALL_DEVICES,
  "secrets.requests.submit": ALL_DEVICES,
  "secrets.requests.cancel": ALL_DEVICES,
  "secrets.set": ALL_DEVICES,
  "secrets.list": ALL_DEVICES,
  "secrets.delete": COMPUTERS,

  "debug.inspectChat": COMPUTERS,
  "debug.publishChat": COMPUTERS,

  "chats.uis": ALL_DEVICES,
  "chats.uiAction": ALL_DEVICES,
  "chats.export": ALL_DEVICES,

  "hub.status": ALL_DEVICES,
  "hub.configure": COMPUTERS,
  "hub.account": COMPUTERS,
  "hub.devices.list": COMPUTERS,
  "hub.devices.signOut": COMPUTERS,
  "hub.devices.rename": COMPUTERS,
  "hub.devices.invite": COMPUTERS,
  "hub.test": ALL_DEVICES,
  "hub.syncNow": ALL_DEVICES,
  "hub.invite": COMPUTERS,
  "hub.join": COMPUTERS,
  "hub.webhooks.list": COMPUTERS,
  "hub.webhooks.create": COMPUTERS,
  "hub.webhooks.update": COMPUTERS,
  "hub.webhooks.newSecret": COMPUTERS,
  "hub.webhooks.delete": COMPUTERS,
  "hub.cloud.status": COMPUTERS,
  "hub.cloud.ensure": COMPUTERS,
  "hub.cloud.restart": COMPUTERS,
  "hub.files.status": ALL_DEVICES,
  "hub.sync.fleetStatus": ALL_DEVICES,
  "hub.files.syncNow": ALL_DEVICES,

  "issues.list": ALL_DEVICES,
  "issues.create": ALL_DEVICES,
  "issues.updateStatus": ALL_DEVICES,

  "automations.list": COMPUTERS,
  "automations.get": COMPUTERS,
  "automations.save": COMPUTERS,
  "automations.delete": COMPUTERS,
  "automations.toggle": COMPUTERS,
  "automations.run": COMPUTERS,
  "automations.renderUi": COMPUTERS,
  "automations.runUiAction": COMPUTERS,
  "automations.runs": COMPUTERS,
  "automations.publish": COMPUTERS,

  "apps.list": ALL_DEVICES,
  "apps.get": ALL_DEVICES,
  "apps.create": ALL_DEVICES,
  "apps.edit": ALL_DEVICES,
  "apps.saveDoc": ALL_DEVICES,
  "apps.delete": ALL_DEVICES,
  "apps.history": ALL_DEVICES,
  "apps.version": ALL_DEVICES,
  "apps.undo": ALL_DEVICES,
  "apps.goBack": ALL_DEVICES,
  "apps.bindSlot": ALL_DEVICES,
  "apps.dismissNews": ALL_DEVICES,
  "apps.dismissNotice": ALL_DEVICES,
  "apps.keep": ALL_DEVICES,
  "apps.page": ALL_DEVICES,
  "apps.action": ALL_DEVICES,
  "apps.autoPage": ALL_DEVICES,
  "apps.promoteAutoPage": ALL_DEVICES,
  "apps.check": ALL_DEVICES,
  "apps.connections": ALL_DEVICES,
  "apps.recordHistory": ALL_DEVICES,
  "apps.recordComments": ALL_DEVICES,
  "apps.flagIssue": ALL_DEVICES,
  "apps.catalogue": ALL_DEVICES,
  "apps.install": ALL_DEVICES,
  "apps.sharePreview": ALL_DEVICES,
  "apps.share": ALL_DEVICES,
  "apps.updateCheck": ALL_DEVICES,
  "apps.resolveConflict": ALL_DEVICES,

  "company.setup.status": ALL_DEVICES,
  // Phone cannot approve new local commands/scripts (`agreed` rejected in handler).
  "company.setup.sync": ALL_DEVICES,
  "company.setup.goBack": ALL_DEVICES,
  "company.setup.resolveConflict": ALL_DEVICES,
  "company.setup.give": ALL_DEVICES,
  "company.setup.releases": ALL_DEVICES,
  "company.approvals.list": ALL_DEVICES,
  "company.approvals.decide": ALL_DEVICES,

  "activity.record": COMPUTERS,
  "activity.list": COMPUTERS,
  "activity.clear": COMPUTERS,

  "slack.session.sync": OWNER_ONLY,
  "slack.session.status": COMPUTERS,
  "slack.session.test": COMPUTERS,
  "slack.session.clear": COMPUTERS,
};

/** Return the declared caller scope for an RPC method (defaults to `COMPUTERS` — never the phone). */
export function scopeForRpcMethod(method: string): CallerScope {
  if (Object.hasOwn(RPC_METHOD_SCOPES, method)) {
    return RPC_METHOD_SCOPES[method as AllRpcMethodName];
  }
  return DEFAULT_UNDECLARED_RPC_SCOPE;
}

export function isCallerAllowedForRpc(method: string, callerKind: CallerKind): boolean {
  return scopeForRpcMethod(method).includes(callerKind);
}

export type RouteAccessPolicy =
  | { kind: "caller"; allowed: CallerScope }
  | { kind: "mesh" }
  | { kind: "public" }
  | { kind: "ticket" }
  | { kind: "oauth_state" }
  | { kind: "frame_auth" }
  | { kind: "loopback_proxy" };

/** Authoritative caller-scope declaration for every HTTP and WebSocket route served by `helmd`. */
export const HTTP_ROUTE_SCOPES = {
  "POST /api/pair/exchange": { kind: "ticket" },
  "GET /health": { kind: "public" },
  "GET /api/health": { kind: "public" },
  "POST /api/clips/upload": { kind: "caller", allowed: COMPUTERS },
  "POST /api/attachments/upload": { kind: "caller", allowed: ALL_DEVICES },
  "GET /api/attachments/:id": { kind: "caller", allowed: ALL_DEVICES },
  "GET /api/files/list": { kind: "caller", allowed: ALL_DEVICES },
  "GET /api/files/content": { kind: "caller", allowed: ALL_DEVICES },
  "PUT /api/files/content": { kind: "caller", allowed: ALL_DEVICES },
  "POST /api/files/mkdir": { kind: "caller", allowed: ALL_DEVICES },
  "DELETE /api/files/entry": { kind: "caller", allowed: ALL_DEVICES },
  "GET /clips/:id": { kind: "caller", allowed: COMPUTERS },
  "GET /clips/:id/video": { kind: "caller", allowed: COMPUTERS },
  "GET /clips/:id/thumb": { kind: "caller", allowed: COMPUTERS },
  "GET /api/mcp/oauth/callback": { kind: "oauth_state" },
  "GET /app": { kind: "public" },
  "GET /app/*": { kind: "public" },
  "GET /api/desktop/status": { kind: "caller", allowed: OWNER_ONLY },
  "POST /api/desktop/call": { kind: "caller", allowed: OWNER_ONLY },
  "POST /api/desktop/shown": { kind: "caller", allowed: OWNER_ONLY },
  "POST /api/rpc": { kind: "caller", allowed: ALL_DEVICES },
  "GET /v1/debug/chat": { kind: "caller", allowed: COMPUTERS },
  "ALL /mcp": { kind: "caller", allowed: COMPUTERS },
  "POST /api/events/android": { kind: "caller", allowed: ALL_DEVICES },
  "GET /api/events/android/commands": { kind: "caller", allowed: ALL_DEVICES },
  "GET /api/mesh/update-status": { kind: "mesh" },
  "POST /api/mesh/update": { kind: "mesh" },
  "GET /api/mesh/ops": { kind: "mesh" },
  "POST /api/mesh/ops": { kind: "mesh" },
  "POST /api/mesh/heartbeat": { kind: "mesh" },
  "POST /api/mesh/secrets": { kind: "mesh" },
  "POST /api/mesh/browser/action": { kind: "mesh" },
  "POST /api/mesh/mcp/proxy": { kind: "mesh" },
  "ALL /api/internal/antigravity-proxy/*": { kind: "loopback_proxy" },
  "WS /ws": { kind: "caller", allowed: ALL_DEVICES },
  "WS /ws/events": { kind: "caller", allowed: ALL_DEVICES },
  "WS /ws/chrome-ext": { kind: "frame_auth" },
  "WS /ws/desktop": { kind: "frame_auth" },
} as const satisfies Record<string, RouteAccessPolicy>;

export type DeclaredRouteKey = keyof typeof HTTP_ROUTE_SCOPES;

export function isCallerAllowedForRoute(route: DeclaredRouteKey, callerKind: CallerKind): boolean {
  const policy = HTTP_ROUTE_SCOPES[route];
  if (policy.kind !== "caller") return false;
  return policy.allowed.includes(callerKind);
}

/**
 * Single enforcement function checking any caller-scoped HTTP or WebSocket route
 * against its declared policy in `HTTP_ROUTE_SCOPES`.
 */
export function checkCallerRouteAccess(
  route: DeclaredRouteKey,
  auth: OwnerAuthResult,
): { ok: true; auth: OwnerAuthResult } | { ok: false; status: 401 | 403; error: string } {
  if (!auth.ok || !auth.callerKind) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  if (!isCallerAllowedForRoute(route, auth.callerKind)) {
    return {
      ok: false,
      status: 403,
      error: auth.callerKind === "phone" ? "A paired phone cannot do this." : "Only from this computer.",
    };
  }
  return { ok: true, auth };
}
