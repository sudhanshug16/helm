import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Expected access-control decision per caller for every HTTP/WS route and RPC method:
 * - "allow": caller passes auth/scope gate (may still return 400/404/426/bad_request for dummy params, NEVER 401/403/unauthorized/forbidden)
 * - "401": rejected as unauthenticated (HTTP 401 or WS 401)
 * - "403": rejected as forbidden by caller scope / origin (HTTP 403 or RPC error.code === "forbidden")
 * - "ticket": public endpoint gated by one-time pairing ticket (400/401/404 on dummy payload, 403 on bad origin, 415 on non-JSON)
 * - "oauth_state": public callback gated by OAuth state parameter
 * - "frame_auth": WebSocket upgrade allowed on valid origin/loopback; auth enforced in first WS `hello` frame
 * - "mesh": authenticated with `x-helm-mesh-token` or Bearer mesh/owner token (401 without token or with phone/agent token)
 */
export type ExpectedAccess = "allow" | "401" | "403" | "ticket" | "oauth_state" | "frame_auth" | "mesh" | "loopback_proxy";

export interface RouteAccessExpectation {
  readonly owner: ExpectedAccess;
  readonly computer: ExpectedAccess;
  readonly phone: ExpectedAccess;
  readonly agent: ExpectedAccess;
  readonly no_key: ExpectedAccess;
  /** Sample HTTP request path used for live wire probing (for HTTP routes). */
  readonly probePath?: string;
}

export interface RpcAccessExpectation {
  readonly owner: "allow";
  readonly computer: "allow" | "403";
  readonly phone: "allow" | "403";
  readonly agent: "401";
  readonly no_key: "401";
}

const PUB_ROUTE: RouteAccessExpectation = { owner: "allow", computer: "allow", phone: "allow", agent: "allow", no_key: "allow" };
const OWNER_ONLY_ROUTE: RouteAccessExpectation = { owner: "allow", computer: "403", phone: "403", agent: "401", no_key: "401" };
const COMPUTERS_ROUTE: RouteAccessExpectation = { owner: "allow", computer: "allow", phone: "403", agent: "401", no_key: "401" };
const ALL_DEVICES_ROUTE: RouteAccessExpectation = { owner: "allow", computer: "allow", phone: "allow", agent: "401", no_key: "401" };
const ANDROID_ROUTE: RouteAccessExpectation = { owner: "allow", computer: "allow", phone: "allow", agent: "401", no_key: "401" };
const MESH_ROUTE: RouteAccessExpectation = { owner: "mesh", computer: "401", phone: "401", agent: "401", no_key: "401" };

/**
 * Complete table of EVERY HTTP and WebSocket route on `helmd`.
 * The completeness gate fails if `server.ts` or `rpc/access.ts` defines any route not listed here.
 */
export const ROUTE_ACCESS_TABLE: Record<string, RouteAccessExpectation> = {
  "POST /api/pair/exchange": { owner: "ticket", computer: "ticket", phone: "ticket", agent: "ticket", no_key: "ticket", probePath: "/api/pair/exchange" },
  "GET /health": { ...PUB_ROUTE, probePath: "/health" },
  "GET /api/health": { ...PUB_ROUTE, probePath: "/api/health" },
  "POST /api/clips/upload": { ...COMPUTERS_ROUTE, probePath: "/api/clips/upload" },
  "POST /api/attachments/upload": { ...ALL_DEVICES_ROUTE, probePath: "/api/attachments/upload" },
  "GET /api/attachments/:id": { ...ALL_DEVICES_ROUTE, probePath: "/api/attachments/att_nonexistent_probe" },
  "GET /api/files/list": { ...ALL_DEVICES_ROUTE, probePath: "/api/files/list" },
  "GET /api/files/content": { ...ALL_DEVICES_ROUTE, probePath: "/api/files/content?path=nonexistent.txt" },
  "PUT /api/files/content": { ...ALL_DEVICES_ROUTE, probePath: "/api/files/content?path=.." },
  "POST /api/files/mkdir": { ...ALL_DEVICES_ROUTE, probePath: "/api/files/mkdir" },
  "DELETE /api/files/entry": { ...ALL_DEVICES_ROUTE, probePath: "/api/files/entry?path=nonexistent.txt" },
  "GET /clips/:id": { ...COMPUTERS_ROUTE, probePath: "/clips/clp_nonexistent_probe" },
  "GET /clips/:id/video": { ...COMPUTERS_ROUTE, probePath: "/clips/clp_nonexistent_probe/video" },
  "GET /clips/:id/thumb": { ...COMPUTERS_ROUTE, probePath: "/clips/clp_nonexistent_probe/thumb" },
  "GET /api/mcp/oauth/callback": { owner: "oauth_state", computer: "oauth_state", phone: "oauth_state", agent: "oauth_state", no_key: "oauth_state", probePath: "/api/mcp/oauth/callback" },
  "GET /app": { ...PUB_ROUTE, probePath: "/app" },
  "GET /app/*": { ...PUB_ROUTE, probePath: "/app/index.html" },
  "GET /api/desktop/status": { ...OWNER_ONLY_ROUTE, probePath: "/api/desktop/status" },
  "POST /api/desktop/call": { ...OWNER_ONLY_ROUTE, probePath: "/api/desktop/call" },
  "POST /api/desktop/shown": { ...OWNER_ONLY_ROUTE, probePath: "/api/desktop/shown" },
  "POST /api/rpc": { ...ALL_DEVICES_ROUTE, probePath: "/api/rpc" },
  "GET /v1/debug/chat": { ...COMPUTERS_ROUTE, probePath: "/v1/debug/chat" },
  "ALL /mcp": { ...COMPUTERS_ROUTE, probePath: "/mcp" },
  "POST /api/events/android": { ...ANDROID_ROUTE, probePath: "/api/events/android" },
  "GET /api/events/android/commands": { ...ANDROID_ROUTE, probePath: "/api/events/android/commands" },
  "GET /api/mesh/update-status": { ...MESH_ROUTE, probePath: "/api/mesh/update-status" },
  "POST /api/mesh/update": { ...MESH_ROUTE, probePath: "/api/mesh/update" },
  "GET /api/mesh/ops": { ...MESH_ROUTE, probePath: "/api/mesh/ops" },
  "POST /api/mesh/ops": { ...MESH_ROUTE, probePath: "/api/mesh/ops" },
  "POST /api/mesh/heartbeat": { ...MESH_ROUTE, probePath: "/api/mesh/heartbeat" },
  "POST /api/mesh/secrets": { ...MESH_ROUTE, probePath: "/api/mesh/secrets" },
  "POST /api/mesh/browser/action": { ...MESH_ROUTE, probePath: "/api/mesh/browser/action" },
  "POST /api/mesh/mcp/proxy": { ...MESH_ROUTE, probePath: "/api/mesh/mcp/proxy" },
  "ALL /api/internal/antigravity-proxy/*": { owner: "loopback_proxy", computer: "loopback_proxy", phone: "loopback_proxy", agent: "loopback_proxy", no_key: "loopback_proxy", probePath: "/api/internal/antigravity-proxy/v1/models" },
  "WS /ws": { ...ALL_DEVICES_ROUTE, probePath: "/ws" },
  "WS /ws/events": { ...ALL_DEVICES_ROUTE, probePath: "/ws/events" },
  "WS /ws/chrome-ext": { owner: "frame_auth", computer: "frame_auth", phone: "frame_auth", agent: "frame_auth", no_key: "frame_auth", probePath: "/ws/chrome-ext" },
  "WS /ws/desktop": { owner: "frame_auth", computer: "frame_auth", phone: "frame_auth", agent: "frame_auth", no_key: "frame_auth", probePath: "/ws/desktop" },
};

const R_OWNER: RpcAccessExpectation = { owner: "allow", computer: "403", phone: "403", agent: "401", no_key: "401" };
const R_COMP: RpcAccessExpectation = { owner: "allow", computer: "allow", phone: "403", agent: "401", no_key: "401" };
const R_ALL: RpcAccessExpectation = { owner: "allow", computer: "allow", phone: "allow", agent: "401", no_key: "401" };

/**
 * Complete table of EVERY RPC method on `helmd` (all 211 methods).
 * The completeness gate fails if any method in `protocol/src/rpc.ts`, `daemon/src/rpc/daemon-rpc.ts`,
 * or `daemon/src/rpc/access.ts` is missing from this table.
 */
export const RPC_ACCESS_TABLE: Record<string, RpcAccessExpectation> = {
  "system.health": R_ALL,

  "skills.list": R_ALL,
  "skills.get": R_ALL,
  "skills.upsert": R_ALL,
  "skills.archive": R_ALL,

  "habits.list": R_ALL,
  "habits.upsert": R_ALL,
  "habits.delete": R_ALL,

  "projects.list": R_ALL,
  "projects.create": R_ALL,
  "projects.update": R_ALL,
  "projects.archive": R_ALL,
  "projects.thread": R_ALL,

  "tasks.list": R_ALL,
  "tasks.get": R_ALL,
  "tasks.create": R_ALL,
  "tasks.update": R_ALL,
  "tasks.comment": R_ALL,

  "threads.list": R_ALL,
  "threads.get": R_ALL,
  "threads.create": R_ALL,
  "threads.messages": R_ALL,
  "threads.changes": R_ALL,
  "threads.message": R_ALL,
  "threads.send": R_ALL,
  "threads.search": R_ALL,
  "threads.find": R_ALL,
  "threads.editMessage": R_ALL,
  "threads.markRead": R_ALL,
  "threads.markUnread": R_ALL,
  "threads.rename": R_ALL,
  "threads.archive": R_ALL,
  "threads.unarchive": R_ALL,
  "threads.setPod": R_ALL,
  "threads.linkTask": R_ALL,
  "threads.bulk": R_ALL,
  "threads.links.list": R_ALL,
  "threads.links.attach": R_ALL,
  "threads.links.update": R_ALL,
  "threads.links.remove": R_ALL,

  "agents.list": R_ALL,
  "agents.upsert": R_COMP,

  "runs.list": R_ALL,
  "runs.cancel": R_ALL,

  "runPlacement.get": R_ALL,
  "runPlacement.set": R_COMP,
  "quietTime.get": R_ALL,
  "quietTime.set": R_ALL,

  "memory.matters.list": R_ALL,
  "memory.matters.get": R_ALL,
  "memory.matters.search": R_ALL,
  "memory.matters.create": R_ALL,
  "memory.matters.update": R_ALL,
  "memory.matters.archive": R_ALL,

  "connectors.list": R_COMP,
  "connectors.upsert": R_COMP,
  "connectors.delete": R_COMP,

  "mesh.pods.list": R_ALL,
  "mesh.cursor": R_ALL,

  "triggers.list": R_ALL,
  "triggers.draft": R_ALL,
  "triggers.save": R_ALL,
  "triggers.delete": R_ALL,
  "triggers.runNow": R_ALL,

  "board.dispatch": R_ALL,
  "run.dispatch": R_ALL,
  "runs.get": R_ALL,
  "runs.continue_here": R_OWNER,
  "power.sleeping": R_OWNER,
  "power.woke": R_OWNER,

  "system.update_status": R_COMP,
  "system.update_check": R_COMP,
  "system.update_apply": R_COMP,
  "system.update_config": R_COMP,
  "system.diagnostics": R_ALL,
  "system.diagnostics_bundle": R_COMP,

  "tools.list": R_COMP,
  "tools.call": R_COMP,

  "browser.status": R_COMP,
  "browser.stop_all": R_COMP,
  "browser.apps.list": R_ALL,
  "browser.apps.upsert": R_COMP,
  "browser.apps.delete": R_COMP,
  "browser.tabs.list": R_COMP,
  "browser.pairing": R_OWNER,

  "mcp.servers.list": R_COMP,
  "mcp.servers.register": R_COMP,
  "mcp.servers.remove": R_COMP,
  "mcp.oauth.start": R_COMP,
  "mcp.oauth.status": R_COMP,
  "mcp.oauth.refresh": R_COMP,
  "mcp.oauth.disconnect": R_COMP,

  "cli.list": R_COMP,
  "cli.register": R_COMP,
  "cli.run": R_COMP,

  "acp.discover": R_COMP,
  "ai.readiness": R_ALL,
  "acp.models": R_COMP,

  "mesh.status": R_ALL,
  "mesh.sync": R_ALL,
  "mesh.sync_status": R_ALL,
  "mesh.ticket.create": R_COMP,
  "mesh.ticket.status": R_COMP,
  "mesh.ticket.cancel": R_COMP,
  "mesh.devices.list": R_COMP,
  "mesh.devices.remove": R_ALL,
  "mesh.devices.rename": R_ALL,
  "mesh.add_peer": R_COMP,
  "mesh.remove_peer": R_COMP,

  "agents.internal_model.get": R_COMP,
  "agents.internal_model.set": R_COMP,
  "agents.stand_in": R_ALL,

  "integrations.t3_code.get": R_COMP,
  "integrations.t3_code.set": R_COMP,
  "integrations.t3_code.connect": R_COMP,
  "integrations.t3_code.watches.list": R_COMP,
  "integrations.github.get": R_COMP,
  "integrations.github.set": R_COMP,
  "integrations.github.test": R_COMP,
  "integrations.github.poll": R_COMP,

  "dictation.get": R_ALL,
  "dictation.set": R_ALL,
  "dictation.transcribe": R_ALL,
  "dictation.finalize": R_ALL,
  "dictation.prewarm": R_ALL,
  "dictation.retry": R_ALL,
  "dictation.history.clear": R_ALL,

  "clips.list": R_COMP,
  "clips.get": R_COMP,
  "clips.update": R_COMP,
  "clips.delete": R_COMP,
  "clips.transcribe": R_COMP,
  "clips.summarize": R_COMP,
  "clips.publishToHub": R_COMP,

  "secrets.requests.list": R_ALL,
  "secrets.requests.submit": R_ALL,
  "secrets.requests.cancel": R_ALL,
  "secrets.set": R_ALL,
  "secrets.list": R_ALL,
  "secrets.delete": R_COMP,

  "debug.inspectChat": R_COMP,
  "debug.publishChat": R_COMP,

  "chats.uis": R_ALL,
  "chats.uiAction": R_ALL,
  "chats.export": R_ALL,

  "hub.status": R_ALL,
  "hub.configure": R_COMP,
  "hub.account": R_COMP,
  "hub.devices.list": R_COMP,
  "hub.devices.signOut": R_COMP,
  "hub.devices.rename": R_COMP,
  "hub.devices.invite": R_COMP,
  "hub.test": R_ALL,
  "hub.syncNow": R_ALL,
  "hub.invite": R_COMP,
  "hub.join": R_COMP,
  "hub.webhooks.list": R_COMP,
  "hub.webhooks.create": R_COMP,
  "hub.webhooks.update": R_COMP,
  "hub.webhooks.newSecret": R_COMP,
  "hub.webhooks.delete": R_COMP,
  "hub.cloud.status": R_COMP,
  "hub.cloud.ensure": R_COMP,
  "hub.cloud.restart": R_COMP,
  "hub.files.status": R_ALL,
  "hub.sync.fleetStatus": R_ALL,
  "hub.files.syncNow": R_ALL,

  "issues.list": R_ALL,
  "issues.create": R_ALL,
  "issues.updateStatus": R_ALL,

  "automations.list": R_COMP,
  "automations.get": R_COMP,
  "automations.save": R_COMP,
  "automations.delete": R_COMP,
  "automations.toggle": R_COMP,
  "automations.run": R_COMP,
  "automations.renderUi": R_COMP,
  "automations.runUiAction": R_COMP,
  "automations.runs": R_COMP,
  "automations.publish": R_COMP,

  "apps.list": R_ALL,
  "apps.get": R_ALL,
  "apps.create": R_ALL,
  "apps.edit": R_ALL,
  "apps.saveDoc": R_ALL,
  "apps.delete": R_ALL,
  "apps.history": R_ALL,
  "apps.version": R_ALL,
  "apps.undo": R_ALL,
  "apps.goBack": R_ALL,
  "apps.bindSlot": R_ALL,
  "apps.dismissNews": R_ALL,
  "apps.dismissNotice": R_ALL,
  "apps.keep": R_ALL,
  "apps.page": R_ALL,
  "apps.action": R_ALL,
  "apps.autoPage": R_ALL,
  "apps.promoteAutoPage": R_ALL,
  "apps.check": R_ALL,
  "apps.connections": R_ALL,
  "apps.recordHistory": R_ALL,
  "apps.recordComments": R_ALL,
  "apps.flagIssue": R_ALL,
  "apps.catalogue": R_ALL,
  "apps.install": R_ALL,
  "apps.sharePreview": R_ALL,
  "apps.share": R_ALL,
  "apps.updateCheck": R_ALL,
  "apps.resolveConflict": R_ALL,

  "company.setup.status": R_ALL,
  "company.setup.sync": R_ALL,
  "company.setup.goBack": R_ALL,
  "company.setup.resolveConflict": R_ALL,
  "company.setup.give": R_ALL,
  "company.setup.releases": R_ALL,
  "company.approvals.list": R_ALL,
  "company.approvals.decide": R_ALL,

  "activity.record": R_COMP,
  "activity.list": R_COMP,
  "activity.clear": R_COMP,

  "slack.session.sync": R_OWNER,
  "slack.session.status": R_COMP,
  "slack.session.test": R_COMP,
  "slack.session.clear": R_COMP,
};

const REPO_ROOT = resolve(import.meta.dir, "../..");

/**
 * Scans the source definitions of HTTP/WS routes and RPC methods so that adding ANY new route
 * or RPC method without adding its access expectation to `ROUTE_ACCESS_TABLE` / `RPC_ACCESS_TABLE`
 * fails the contract suite immediately.
 */
export function auditRouteAndRpcCompleteness(): {
  missingRoutes: string[];
  extraRoutes: string[];
  missingRpcs: string[];
  extraRpcs: string[];
} {
  const accessSrc = readFileSync(join(REPO_ROOT, "packages/daemon/src/rpc/access.ts"), "utf8");
  const serverSrc = readFileSync(join(REPO_ROOT, "packages/daemon/src/server.ts"), "utf8");
  const protoRpcSrc = readFileSync(join(REPO_ROOT, "packages/protocol/src/rpc.ts"), "utf8");

  // 1. Routes declared in HTTP_ROUTE_SCOPES + literal app.<verb>("...") in server.ts
  const declaredRoutes = new Set<string>();
  const httpScopesBlock = accessSrc.slice(accessSrc.indexOf("export const HTTP_ROUTE_SCOPES"));
  for (const m of httpScopesBlock.matchAll(/"((?:GET|POST|PUT|PATCH|DELETE|ALL|WS) [^"]+)"\s*:/g)) {
    declaredRoutes.add(m[1]!);
  }
  for (const m of serverSrc.matchAll(/app\.(get|post|put|patch|delete|all)\(\s*"([^"]+)"/g)) {
    declaredRoutes.add(`${m[1]!.toUpperCase()} ${m[2]!}`);
  }

  const missingRoutes = [...declaredRoutes].filter((r) => !(r in ROUTE_ACCESS_TABLE)).sort();
  const extraRoutes = Object.keys(ROUTE_ACCESS_TABLE).filter((r) => !declaredRoutes.has(r)).sort();

  // 2. RPC methods declared in RPC_METHOD_SCOPES + protocol/src/rpc.ts
  const declaredRpcs = new Set<string>();
  const rpcScopesBlock = accessSrc.slice(
    accessSrc.indexOf("export const RPC_METHOD_SCOPES"),
    accessSrc.indexOf("export function scopeForRpcMethod"),
  );
  for (const m of rpcScopesBlock.matchAll(/"([a-z][a-zA-Z0-9_.]*)"\s*:/g)) {
    declaredRpcs.add(m[1]!);
  }
  for (const m of protoRpcSrc.matchAll(/^\s+"([a-z][a-zA-Z0-9_.]*)"\s*:\s*method\(/gm)) {
    declaredRpcs.add(m[1]!);
  }

  const missingRpcs = [...declaredRpcs].filter((r) => !(r in RPC_ACCESS_TABLE)).sort();
  const extraRpcs = Object.keys(RPC_ACCESS_TABLE).filter((r) => !declaredRpcs.has(r)).sort();

  return { missingRoutes, extraRoutes, missingRpcs, extraRpcs };
}
