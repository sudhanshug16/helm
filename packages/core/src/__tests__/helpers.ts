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
