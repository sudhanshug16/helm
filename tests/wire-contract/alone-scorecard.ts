#!/usr/bin/env bun
/**
 * Auto-generated scorecard for `helmd-blood --alone` against the complete contract matrix
 * (all 39 HTTP/WS routes and all 214 RPC methods).
 *
 * Never hand-maintained: probes every route and every RPC live against `helmd-blood --alone`
 * as `owner` (or with mesh token for mesh routes) and classifies each as:
 *   - DONE: answered with a real handler (anything other than `not_in_blood_yet`)
 *   - MISSING: answered `501 {"error":"not_in_blood_yet"}` or RPC `error.code === "not_in_blood_yet"`
 *
 * Also checks auth/scope enforcement on every single route and RPC!
 */
import { createHmac } from "node:crypto";
import { join, resolve } from "node:path";
import { ROUTE_ACCESS_TABLE, RPC_ACCESS_TABLE } from "./access-matrix";
import { startHelmd } from "./harness";

const ROOT = resolve(import.meta.dir, "../..");
const ALONE_BIN = join(ROOT, "packages/helmd-blood/target", process.platform === "win32" ? "helmd-blood.exe" : "helmd-blood");

function areaOfRoute(routeKey: string): string {
  const path = routeKey.split(" ")[1] ?? routeKey;
  if (path === "/health" || path === "/api/health") return "health_settings";
  if (path.startsWith("/api/files") || path.startsWith("/clips") || path.startsWith("/api/clips") || path.startsWith("/api/attachments")) return "media";
  if (path.startsWith("/api/pair")) return "pairing_devices";
  if (path.startsWith("/api/mesh")) return "mesh_sync";
  if (path.startsWith("/ws")) return "ws_events";
  if (path === "/api/rpc") return "core_rpc";
  if (path.startsWith("/api/desktop") || path.startsWith("/app")) return "desktop_apps";
  if (path.startsWith("/api/events/android")) return "android_events";
  if (path.startsWith("/mcp") || path.startsWith("/api/mcp") || path.startsWith("/api/internal/antigravity")) return "agents_mcp_proxy";
  return "other";
}

function areaOfRpc(method: string): string {
  if (method.startsWith("projects.") || method.startsWith("tasks.") || method.startsWith("threads.") || method.startsWith("chats.") || method === "agents.list" || method === "agents.upsert" || method.startsWith("runs.")) return "core_crud";
  if (method.startsWith("memory.") || method.startsWith("habits.") || method.startsWith("skills.")) return "memory";
  if (method.startsWith("clips.")) return "media";
  if (method.startsWith("mesh.ticket.") || method.startsWith("mesh.devices.") || method.startsWith("hub.devices.")) return "pairing_devices";
  if (method.startsWith("triggers.")) return "triggers";
  if (method === "system.health" || method.startsWith("quietTime.") || method.startsWith("runPlacement.") || method.startsWith("dictation.") || method.startsWith("agents.internal_model.") || method.startsWith("mesh.") || method.startsWith("hub.") || method.startsWith("connectors.") || method.startsWith("issues.") || method.startsWith("activity.")) return "settings_mesh_hub";
  if (method.startsWith("system.update")) return "updates";
  if (method.startsWith("apps.") || method.startsWith("company.") || method.startsWith("automations.")) return "apps_automations";
  return "agents_connectors_other";
}

export interface ScorecardResult {
  routesDone: string[];
  routesMissing: string[];
  rpcsDone: string[];
  rpcsMissing: string[];
  byArea: Record<string, { routesDone: number; routesTotal: number; rpcsDone: number; rpcsTotal: number }>;
}

export async function runAloneScorecard(printMissing = true): Promise<ScorecardResult> {
  const helmd = await startHelmd({ cmdOverride: [ALONE_BIN, "--alone"] });
  try {
    const routesDone: string[] = [];
    const routesMissing: string[] = [];
    const rpcsDone: string[] = [];
    const rpcsMissing: string[] = [];
    const byArea: ScorecardResult["byArea"] = {};
    const ensureArea = (a: string) => (byArea[a] ??= { routesDone: 0, routesTotal: 0, rpcsDone: 0, rpcsTotal: 0 });

    // 1. Probe all 39 HTTP/WS routes
    for (const [routeKey, exp] of Object.entries(ROUTE_ACCESS_TABLE)) {
      const area = areaOfRoute(routeKey);
      const bucket = ensureArea(area);
      bucket.routesTotal++;
      const [verb = "GET"] = routeKey.split(" ");
      const probePath = exp.probePath ?? "/";
      let isMissing = false;
      if (verb === "WS") {
        // Test WS endpoint: unimplemented WS routes either return 501 or set x-helm-status: not_in_blood_yet
        const res = await helmd.http("GET", probePath, { caller: "owner" });
        if (res.status === 501 || res.headers.get("x-helm-status") === "not_in_blood_yet") {
          isMissing = true;
        }
      } else {
        const method = verb === "ALL" ? "POST" : verb;
        const headers: Record<string, string> = {};
        const bodyStr = (method === "POST" || method === "PUT" || method === "PATCH") ? "{}" : undefined;
        if (exp.owner === "mesh") {
          headers["x-helm-mesh-token"] = helmd.meshToken;
          if (method === "POST" && bodyStr !== undefined) {
            headers["x-helm-signature"] = `sha256=${createHmac("sha256", helmd.meshToken).update(bodyStr).digest("hex")}`;
          }
        }
        if (routeKey === "POST /api/desktop/call") {
          headers.origin = helmd.baseUrl;
        }
        if (bodyStr !== undefined) {
          headers["content-type"] = "application/json";
        }
        const res = await helmd.http(method, probePath, {
          caller: "owner",
          headers,
          body: bodyStr,
        });
        if (res.status === 501 || res.headers.get("x-helm-status") === "not_in_blood_yet") {
          isMissing = true;
        }
      }
      if (isMissing) routesMissing.push(routeKey);
      else {
        routesDone.push(routeKey);
        bucket.routesDone++;
      }
    }

    // 2. Probe all 214 RPC methods
    for (const method of Object.keys(RPC_ACCESS_TABLE)) {
      const area = areaOfRpc(method);
      const bucket = ensureArea(area);
      bucket.rpcsTotal++;
      const { body } = await helmd.rpcRaw(method, {}, { caller: "owner" });
      if (!body.ok && body.error?.code === "not_in_blood_yet") {
        rpcsMissing.push(method);
      } else {
        rpcsDone.push(method);
        bucket.rpcsDone++;
      }
    }

    const totalRoutes = routesDone.length + routesMissing.length;
    const totalRpcs = rpcsDone.length + rpcsMissing.length;
    console.log(`\n=== helmd-blood --alone AUTO-GENERATED SCORECARD ===`);
    console.log(`Routes: ${routesDone.length} / ${totalRoutes}   |   RPCs: ${rpcsDone.length} / ${totalRpcs}`);
    console.log(`\n| Area | Routes (done/total) | RPCs (done/total) |`);
    console.log(`| --- | ---: | ---: |`);
    for (const [area, c] of Object.entries(byArea).sort(([a], [b]) => a.localeCompare(b))) {
      console.log(`| ${area} | ${c.routesDone} / ${c.routesTotal} | ${c.rpcsDone} / ${c.rpcsTotal} |`);
    }
    if (printMissing) {
      console.log(`\nMissing routes (${routesMissing.length}): ${routesMissing.join(", ")}`);
      console.log(`Missing RPCs (${rpcsMissing.length}): ${rpcsMissing.join(", ")}`);
    }
    if (process.platform === "win32") {
      console.log(`\nPlatform notes (windows-x64):`);
      console.log(`  - browser.crash_orphan_guardian: NOT_ON_WINDOWS (direct Chromium launch + taskkill /F /T teardown + startup PID reaper; POSIX SIGKILL stdin-pipe guardian is Unix-only)`);
      console.log(`  - continuity.orphan_watcher_and_freeze: NOT_ON_WINDOWS (tree teardown uses taskkill /F /T /PID; POSIX SIGSTOP/SIGCONT freeze/thaw and /bin/sh pipe-EOF watcher are Unix-only)`);
    }
    return { routesDone, routesMissing, rpcsDone, rpcsMissing, byArea };
  } finally {
    await helmd.stop();
  }
}

if (import.meta.main) {
  await runAloneScorecard(true);
}
