import { ulid } from "@helm/protocol";
import type { HelmCore } from "../core";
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

/** An op for an approval, as Helm before v0.1.75 wrote it. */
export function commitApproval(core: HelmCore, input: { roleId: string; summary: string; taskId?: string; runId?: string }): string {
  const id = `dec_${ulid()}`;
  core.oplog.commit("decisions", id, "upsert", {
    id, task_id: input.taskId ?? null, project_id: null, thread_id: null, run_id: input.runId ?? null,
    role_id: input.roleId, requester_type: "owner", requester_name: "Owner", action_tool: "review", action_target: "",
    action_digest: `digest-${id}`, risk_class: "low_write", summary: input.summary, preview_payload_json: "{}",
    urgent_bypass: 0, status: "pending", created_at: core.clock().toISOString(), expires_at: null,
    resolved_at: null, resolved_by: null, resolution_note: null, allowance_id: null, consumed_at: null,
  });
  return id;
}

/** An op for a standing permission, as Helm before v0.1.75 wrote it. */
export function commitAllowance(core: HelmCore, toolPattern: string): string {
  const id = `alw_${ulid()}`;
  core.oplog.commit("allowances", id, "upsert", {
    id, granted_by: "owner", requester_match_json: "{}", role_id: null, tool_pattern: toolPattern, target_pattern: "**", arg_constraints_json: null,
    max_uses_per_day: null, uses_today: 0, uses_day: null, expires_at: null, revoked_at: null, source_decision_id: null,
    created_at: core.clock().toISOString(), note: "",
  });
  return id;
}
