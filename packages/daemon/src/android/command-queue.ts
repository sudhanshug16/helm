import { AndroidCommand, newId, ulidTime, type AndroidControlEvent } from "@helm/protocol";

export type AndroidCommandStatus = "pending" | "delivered" | "succeeded" | "failed" | "expired";

export interface AndroidCommandRecord {
  command: AndroidCommand;
  status: AndroidCommandStatus;
  createdAt: string;
  deliveredAt?: string;
  deliveries: number;
  completedAt?: string;
  error?: string;
  /** Latest accessibility snapshot reported for this command. */
  snapshot?: { packageName: string; tree: string };
  requestedBy: string;
}

/** Commands expire on the device after 10 minutes; mirror that here. */
const EXPIRE_MS = 10 * 60_000;
/** A delivered command without a result is offered again after this long (device dedupes by commandId). */
const REDELIVER_MS = 60_000;

type AndroidCommandInput = AndroidCommand extends infer C ? (C extends unknown ? Omit<C, "commandId"> : never) : never;

/**
 * Owner-authorized outbound command queue for the Android Control Bridge.
 * Agents enqueue through the policy gate (`device_private`); the phone picks
 * up one command per poll on `GET /api/events/android/commands` and reports
 * `command_result` / `accessibility_snapshot` on `POST /api/events/android`.
 */
export class AndroidCommandQueue {
  private readonly records = new Map<string, AndroidCommandRecord>();
  private readonly waiters = new Map<string, ((r: AndroidCommandRecord) => void)[]>();

  constructor(private readonly clock: () => Date = () => new Date()) {}

  enqueue(input: AndroidCommandInput | AndroidCommand, requestedBy = "owner"): AndroidCommandRecord {
    const command = AndroidCommand.parse({ ...input, commandId: (input as { commandId?: string }).commandId ?? newId("command") });
    const rec: AndroidCommandRecord = {
      command,
      status: "pending",
      createdAt: this.clock().toISOString(),
      deliveries: 0,
      requestedBy,
    };
    this.records.set(command.commandId, rec);
    return rec;
  }

  private expire(now: number): void {
    for (const rec of this.records.values()) {
      if ((rec.status === "pending" || rec.status === "delivered") && now - ulidTime(rec.command.commandId) > EXPIRE_MS) {
        rec.status = "expired";
        rec.error = "Command expired before the device reported a result";
        this.settle(rec);
      }
    }
  }

  /** Next command for the device, or undefined (→ HTTP 204). */
  pickup(): AndroidCommand | undefined {
    const now = this.clock().getTime();
    this.expire(now);
    const next = [...this.records.values()]
      .filter(
        (r) =>
          r.status === "pending" ||
          (r.status === "delivered" && r.deliveredAt !== undefined && now - Date.parse(r.deliveredAt) > REDELIVER_MS),
      )
      .sort((a, b) => a.command.commandId.localeCompare(b.command.commandId))[0];
    if (!next) return undefined;
    next.status = "delivered";
    next.deliveredAt = new Date(now).toISOString();
    next.deliveries++;
    return next.command;
  }

  /** Apply a device report. Returns false when the command is unknown. */
  report(event: Extract<AndroidControlEvent, { type: "command_result" | "accessibility_snapshot" }>): boolean {
    const rec = this.records.get(event.commandId);
    if (!rec) return false;
    if (event.type === "accessibility_snapshot") {
      rec.snapshot = { packageName: event.packageName, tree: event.tree };
      return true;
    }
    if (rec.status === "succeeded" || rec.status === "failed") return true;
    rec.status = event.ok ? "succeeded" : "failed";
    rec.error = event.error;
    rec.completedAt = this.clock().toISOString();
    this.settle(rec);
    return true;
  }

  private settle(rec: AndroidCommandRecord): void {
    const ws = this.waiters.get(rec.command.commandId) ?? [];
    this.waiters.delete(rec.command.commandId);
    for (const w of ws) w(rec);
  }

  get(commandId: string): AndroidCommandRecord | undefined {
    return this.records.get(commandId);
  }

  list(): AndroidCommandRecord[] {
    this.expire(this.clock().getTime());
    return [...this.records.values()].sort((a, b) => b.command.commandId.localeCompare(a.command.commandId));
  }

  /** Resolve once the command reaches a terminal state (or `timeoutMs` passes). */
  waitFor(commandId: string, timeoutMs = 30_000): Promise<AndroidCommandRecord | undefined> {
    const rec = this.records.get(commandId);
    if (!rec) return Promise.resolve(undefined);
    if (["succeeded", "failed", "expired"].includes(rec.status)) return Promise.resolve(rec);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.records.get(commandId)), timeoutMs);
      const list = this.waiters.get(commandId) ?? [];
      list.push((r) => (clearTimeout(timer), resolve(r)));
      this.waiters.set(commandId, list);
    });
  }
}
