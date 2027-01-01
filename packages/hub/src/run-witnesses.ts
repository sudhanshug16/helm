import { RunWitness, type AgentRunStatus, type OpLogEntry, type RunBeatRequest, type RunBeatResponse, type RunClaimRequest, type RunClaimResponse, type RunHolder } from "@helm/protocol";
import type { HubStore } from "./db";

const SWEEP_MS = 60_000;
/** Per user: 15 computers that beat every 2 s need 75 in this time; the rest is for tools that start in quick succession. */
const WINDOW_MS = 10_000;
export const MAX_BEATS_PER_WINDOW = 400;

/** One `RunWitness` for each user. In memory only: after a restart the next beats fill it again. */
export class RunWitnesses {
  private readonly users = new Map<string, RunWitness>();
  private readonly beats = new Map<string, number>();
  private windowStart = 0;
  private sweptAt = 0;

  constructor(
    private readonly store: HubStore,
    /** Only grows. If it followed a clock that is set forward, every computer would look silent at once. */
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** False when this user asks too often. */
  admit(userId: string): boolean {
    if (this.now() - this.windowStart >= WINDOW_MS) {
      this.beats.clear();
      this.windowStart = this.now();
    }
    const count = (this.beats.get(userId) ?? 0) + 1;
    this.beats.set(userId, count);
    return count <= MAX_BEATS_PER_WINDOW;
  }

  beat(userId: string, req: RunBeatRequest): RunBeatResponse {
    return this.use(userId, (w) => w.beat({ ...req, podName: req.podName?.slice(0, 120) }));
  }

  claim(userId: string, req: RunClaimRequest): RunClaimResponse {
    return this.use(userId, (w) => w.claim(req));
  }

  /** Ops tell which runs ended, and which moved while the Hub could not be asked. */
  learnFromOps(userId: string, ops: readonly OpLogEntry[]): void {
    const runOps = ops.filter((op) => op.payload.table === "agent_runs");
    if (!runOps.length) return;
    this.use(userId, (w) => {
      for (const op of runOps) {
        const { epoch, pod_id, status } = (op.payload.fields ?? {}) as { epoch?: number; pod_id?: string; status?: AgentRunStatus };
        w.learn({ runId: op.entityId, epoch: epoch ?? 1, podId: pod_id ?? op.podId } as RunHolder, status);
      }
    });
  }

  private use<T>(userId: string, fn: (witness: RunWitness) => T): T {
    this.sweep();
    let witness = this.users.get(userId);
    if (!witness) this.users.set(userId, witness = new RunWitness(this.now));
    const out = fn(witness);
    witness.prune();
    return out;
  }

  /** Users who went away keep nothing here. */
  private sweep(): void {
    if (this.now() - this.sweptAt < SWEEP_MS) return;
    this.sweptAt = this.now();
    for (const [userId, witness] of this.users) {
      witness.prune();
      const user = this.store.getUser(userId);
      if (witness.empty || !user || user.disabled) this.users.delete(userId);
    }
  }
}
