import type { AppId, DaemonSystemInput, DaemonSystemOutput, StudioOp } from "@helm/protocol";
import type { CallSystemFn } from "../../lib/helm-client";

/**
 * Typed `studio.*` client. Studio views build one from the store's `callSystem`; tests pass a stub with
 * the same shape. Every method maps to exactly one daemon RPC and never touches records on its own. Only
 * `livePage` and `liveAction` read or write real records, from the published copy in Live mode.
 */
export function studioApi(callSystem: CallSystemFn) {
  return {
    list: () => callSystem("studio.list", {}),
    get: (appId: AppId) => callSystem("studio.get", { appId }),
    create: (input: DaemonSystemInput<"studio.create">) => callSystem("studio.create", input),
    save: (appId: AppId, baseRevision: number, ops: StudioOp[]) => callSystem("studio.save", { appId, baseRevision, ops }),
    publish: (appId: AppId, revision: number) => callSystem("studio.publish", { appId, revision }),
    history: (appId: AppId, limit: number) => callSystem("studio.history", { appId, limit }),
    restore: (appId: AppId, revision: number, baseRevision: number) => callSystem("studio.restore", { appId, revision, baseRevision }),
    remove: (appId: AppId) => callSystem("studio.delete", { appId }),
    metadata: (input: DaemonSystemInput<"studio.metadata">) => callSystem("studio.metadata", input),
    livePage: (input: DaemonSystemInput<"studio.live.page">) => callSystem("studio.live.page", input),
    liveAction: (input: DaemonSystemInput<"studio.live.action">) => callSystem("studio.live.action", input),
    ask: (input: DaemonSystemInput<"studio.ask">) => callSystem("studio.ask", input),
    chat: (appId: AppId, signal?: AbortSignal) => callSystem("studio.chat", { appId }, signal),
  };
}
export type StudioApi = ReturnType<typeof studioApi>;

export type StudioGetResult = DaemonSystemOutput<"studio.get">;
