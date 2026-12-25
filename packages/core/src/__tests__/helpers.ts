import { newId, type DecisionRequest } from "@helm/protocol";
import { HelmCore, type HelmCoreOptions } from "../core";
import { SYNCED_TABLES } from "../oplog/sync";

/** A controllable clock for deterministic tests. */
export function testClock(startIso = "2026-12-07T12:00:00.000Z") {
  let now = Date.parse(startIso);
  const clock = () => new Date(now);
  return {
    clock,
    set(iso: string) {
      now = Date.parse(iso);
    },
    advance(ms: number) {
      now += ms;
    },
    iso: () => new Date(now).toISOString(),
  };
}

export function makeCore(opts: HelmCoreOptions = {}): HelmCore {
  return new HelmCore({ ...opts });
}

/** Snapshot of every replicated table (minus pod-local settings) for convergence checks. */
export function replicatedSnapshot(core: HelmCore): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const [table, pk] of Object.entries(SYNCED_TABLES)) {
    const where = table === "settings" ? "WHERE key NOT LIKE 'local.%'" : "";
    out[table] = core.db.all(`SELECT * FROM ${table} ${where} ORDER BY ${pk}`);
  }
  return out;
}

/** Pull in both directions until neither side learns anything new. */
export function syncPair(a: HelmCore, b: HelmCore): void {
  for (let i = 0; i < 5; i++) {
    const x = a.pullFrom(b);
    const y = b.pullFrom(a);
    if (x.rejected.length || y.rejected.length) {
      throw new Error(`sync rejected ops: ${JSON.stringify([...x.rejected, ...y.rejected])}`);
    }
    if (x.applied === 0 && y.applied === 0) return;
  }
}

/** Store a pending decision the way a pod before v0.1.75 did, including its effect on the linked task. */
export function seedDecision(core: HelmCore, input: { roleId: string; summary: string; actionTool?: string; taskId?: string; projectId?: string; runId?: string; urgent?: boolean; expiresAt?: string }): DecisionRequest {
  const id = newId("decision");
  core.oplog.commit("decisions", id, "upsert", {
    id, task_id: input.taskId ?? null, project_id: input.projectId ?? null, thread_id: null, run_id: input.runId ?? null,
    role_id: input.roleId, requester_type: "owner", requester_name: "Owner", action_tool: input.actionTool ?? "test", action_target: "",
    action_digest: `digest-${id}`, risk_class: "low_write", summary: input.summary, preview_payload_json: "{}",
    urgent_bypass: input.urgent ? 1 : 0, status: "pending", created_at: core.clock().toISOString(), expires_at: input.expiresAt ?? null,
    resolved_at: null, resolved_by: null, resolution_note: null, allowance_id: null, consumed_at: null,
  });
  if (input.taskId && core.tasks.get(input.taskId)?.status === "working") core.moveTaskStatus(input.taskId, "needs_decision", input.roleId);
  return core.decisions.getDecision(id) as DecisionRequest;
}
