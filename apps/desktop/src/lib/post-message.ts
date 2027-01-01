import type { RpcInput, ThreadId, ThreadMessage } from "@helm/protocol";
import { HelmRpcError, type HelmTransport } from "./helm-client";
import { localTimezone } from "./presentation";

/** How long to look for a message whose reply was lost, before saying that sending failed. */
const CHECK_TIMEOUT_MS = 3_000;

/** The pod may have done it: the request or its reply got lost. An answer from the pod, even a refusal, is clear. */
export const isUnclearFailure = (error: unknown): boolean => !(error instanceof HelmRpcError);

/** The id of the chat that a first message creates, so sending that message again finds the same chat. */
export const chatIdFor = (messageId: string): ThreadId => `thr_${messageId.slice("msg_".length)}` as ThreadId;

/**
 * `threads.send`. When it is unclear whether the message arrived, ask the pod before failing. A pod that predates
 * `messageId` never finds it, and the failure stands.
 */
export async function postMessage(call: HelmTransport["call"], input: RpcInput<"threads.send">): Promise<ThreadMessage> {
  const timezone = input.timezone ?? localTimezone();
  const payload = timezone ? { ...input, timezone } : input;
  try {
    return (await call("threads.send", payload)).message;
  } catch (error) {
    const { threadId, messageId } = payload;
    if (!messageId || !isUnclearFailure(error)) throw error;
    const found = await call("threads.message", { threadId, messageId }, AbortSignal.timeout(CHECK_TIMEOUT_MS)).catch(() => undefined);
    if (!found) throw error;
    return found.message;
  }
}
