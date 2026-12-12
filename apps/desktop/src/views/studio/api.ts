import type { AppId, DaemonSystemInput, DaemonSystemOutput, PageId, StudioOp } from "@helm/protocol";
import type { CallSystemFn } from "../../lib/helm-client";

/**
 * Typed `studio.*` client. Studio views build one from the store's `callSystem`; tests pass a stub with
 * the same shape. Every method maps to exactly one daemon RPC and never touches records on its own: the
 * only methods that reach a backend are `metadata` (tools/list + schema, explicit refresh only),
 * `livePage` and `liveAction` (published copy, Live mode only) and `suggest` (design context only).
 */
export function studioApi(callSystem: CallSystemFn) {
  return {
    list: (signal?: AbortSignal) => callSystem("studio.list", {}, signal),
    get: (appId: AppId, signal?: AbortSignal) => callSystem("studio.get", { appId }, signal),
    create: (input: DaemonSystemInput<"studio.create">, signal?: AbortSignal) => callSystem("studio.create", input, signal),
    save: (appId: AppId, baseRevision: number, ops: StudioOp[], signal?: AbortSignal) =>
      callSystem("studio.save", { appId, baseRevision, ops }, signal),
    publish: (appId: AppId, revision: number, signal?: AbortSignal) => callSystem("studio.publish", { appId, revision }, signal),
    history: (appId: AppId, limit = 50, signal?: AbortSignal) => callSystem("studio.history", { appId, limit }, signal),
    restore: (appId: AppId, revision: number, baseRevision: number, signal?: AbortSignal) =>
      callSystem("studio.restore", { appId, revision, baseRevision }, signal),
    remove: (appId: AppId, signal?: AbortSignal) => callSystem("studio.delete", { appId }, signal),
    metadata: (input: DaemonSystemInput<"studio.metadata">, signal?: AbortSignal) => callSystem("studio.metadata", input, signal),
    livePage: (input: DaemonSystemInput<"studio.live.page">, signal?: AbortSignal) => callSystem("studio.live.page", input, signal),
    liveAction: (input: DaemonSystemInput<"studio.live.action">, signal?: AbortSignal) => callSystem("studio.live.action", input, signal),
    suggest: (input: DaemonSystemInput<"studio.suggest">, signal?: AbortSignal) => callSystem("studio.suggest", input, signal),
  };
}
export type StudioApi = ReturnType<typeof studioApi>;

export type StudioGetResult = DaemonSystemOutput<"studio.get">;
export type StudioLivePageInputT = DaemonSystemInput<"studio.live.page">;

/** Where a Studio view is: the library, or one App open on a page. */
export type StudioRoute = { kind: "library" } | { kind: "app"; appId: AppId; pageId?: PageId };
