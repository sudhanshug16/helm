import type { RpcContext } from "@helm/core";
import type { z } from "zod";
import type { CallerKind } from "../auth";
import type { HelmDaemon } from "../server";

/** `local`: the call comes from this computer itself. */
export type DaemonRpcContext = RpcContext & {
  updateClientId?: string;
  signal?: AbortSignal;
  local?: boolean;
  callerKind?: CallerKind;
  deviceId?: string;
  /** In-flight AbortController for this HTTP request, so rotating the main key never aborts its own response. */
  requestController?: AbortController;
};

export interface DaemonMethod<I extends z.ZodType = z.ZodType> {
  input: I;
  description: string;
  handler: (params: z.output<I>, d: HelmDaemon, ctx: DaemonRpcContext) => Promise<unknown> | unknown;
}

export const m = <I extends z.ZodType>(input: I, description: string, handler: DaemonMethod<I>["handler"]): DaemonMethod<I> => ({ input, description, handler });
/** A method of the protocol's `DaemonSystemMethods`. */
export const system = <I extends z.ZodType, O extends z.ZodType>(
  spec: { input: I; output: O; description: string },
  handler: (params: z.output<I>, daemon: HelmDaemon, ctx: DaemonRpcContext) => z.output<O> | Promise<z.output<O>>,
) => m(spec.input, spec.description, async (params, daemon, ctx) => spec.output.parse(await handler(params, daemon, ctx)));
