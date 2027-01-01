import type { RpcInput, ThreadId, ThreadMessage } from "@helm/protocol";
import { HelmRpcError, PodUnreachableError, type HelmTransport } from "./helm-client";
import { localTimezone } from "./presentation";
import { waitForConnection } from "./when-live";
import { useHelmStore } from "../store/useHelmStore";

/** How long to look for a message whose reply was lost, before saying that sending failed. */
const CHECK_TIMEOUT_MS = 3_000;

/** The pod may have done it: the request or its reply got lost. An answer from the pod, even a refusal, is clear. */
export const isUnclearFailure = (error: unknown): boolean => !(error instanceof HelmRpcError);

/** The id of the chat that a first message creates, so sending that message again finds the same chat. */
export const chatIdFor = (messageId: string): ThreadId => `thr_${messageId.slice("msg_".length)}` as ThreadId;

/** Thrown when the person clicks "Take back" while a message is waiting to reconnect. */
export class MessageTakenBackError extends Error {
  constructor() { super("Message taken back"); this.name = "MessageTakenBackError"; }
}

/**
 * `threads.send`. When the computer isn't answering yet, waits for it to reconnect and sends then.
 * When it is unclear whether the message arrived, asks before failing.
 */
export async function postMessage(call: HelmTransport["call"], input: RpcInput<"threads.send">): Promise<ThreadMessage> {
  const timezone = input.timezone ?? localTimezone();
  const payload = timezone ? { ...input, timezone } : input;
  const attempt = async (): Promise<ThreadMessage> => {
    try {
      return (await call("threads.send", payload)).message;
    } catch (error) {
      const { threadId, messageId } = payload;
      if (!messageId || !isUnclearFailure(error)) throw error;
      const found = await call("threads.message", { threadId, messageId }, AbortSignal.timeout(CHECK_TIMEOUT_MS)).catch(() => undefined);
      if (!found) throw error;
      return found.message;
    }
  };
  if (useHelmStore.getState().streamDisconnected) {
    const ok = await waitForConnection();
    if (!ok) throw new MessageTakenBackError();
  }
  try {
    return await attempt();
  } catch (error) {
    if (error instanceof PodUnreachableError && useHelmStore.getState().streamDisconnected) {
      const ok = await waitForConnection();
      if (!ok) throw new MessageTakenBackError();
      return attempt();
    }
    throw error;
  }
}
