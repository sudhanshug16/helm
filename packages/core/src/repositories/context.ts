import type { PodId } from "@helm/protocol";
import type { HelmDatabase } from "../db/database";
import type { OpLogEngine } from "../oplog/sync";
import type { Clock } from "../util/clock";

/** Shared handles every repository needs. */
export interface CoreContext {
  db: HelmDatabase;
  oplog: OpLogEngine;
  clock: Clock;
  podId: PodId;
}

export const nowOf = (ctx: CoreContext): string => ctx.clock().toISOString();
