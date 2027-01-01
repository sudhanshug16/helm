import { isToolCallGoing, type AgentRun, type HelmStreamEvent, type MessageId, type ThreadId, type ToolCall, type ToolCallStatus } from "@helm/protocol";

/** Largest serialized input / output carried by one live `message.tool_call` frame. */
export const LIVE_TOOL_FIELD_CHARS = 16_000;

interface ToolCallHub {
  publish(event: HelmStreamEvent): unknown;
}

export interface ToolCallStreamTarget {
  threadId: string;
  runId: string;
  messageId: MessageId | string;
}

function bounded(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === "number" || typeof value === "boolean") return value;
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      return String(value).slice(0, LIVE_TOOL_FIELD_CHARS);
    }
  }
  if (text.length <= LIVE_TOOL_FIELD_CHARS) return value;
  return `${text.slice(0, LIVE_TOOL_FIELD_CHARS)}\n…[truncated ${text.length - LIVE_TOOL_FIELD_CHARS} chars]`;
}

/** A copy of `call` with input / output / error bounded so one live frame never carries megabytes. */
export function liveToolCall(call: ToolCall): ToolCall {
  const out: ToolCall = { ...call, input: bounded(call.input) };
  if (call.output !== undefined) out.output = bounded(call.output);
  if (call.error !== undefined && call.error.length > LIVE_TOOL_FIELD_CHARS) out.error = `${call.error.slice(0, LIVE_TOOL_FIELD_CHARS)}…`;
  return out;
}

/**
 * Stream one tool call's current state as `message.tool_call` under the same message id the
 * turn's `message.delta` frames use, so clients render it live inside the streaming reply.
 * Never throws: live telemetry must not break a run.
 */
export function publishToolCall(hub: ToolCallHub, target: ToolCallStreamTarget, call: ToolCall | undefined): void {
  if (!call) return;
  try {
    hub.publish({
      type: "message.tool_call",
      threadId: target.threadId as ThreadId,
      runId: target.runId as AgentRun["id"],
      messageId: target.messageId as MessageId,
      toolCall: liveToolCall(call),
    });
  } catch {
    // live telemetry only
  }
}

/**
 * Settle the tool calls of a cancelled run for persistence. Finished calls keep their outcome; calls still
 * `pending` / `running` become `stopped` with a finish time, so the transcript never shows a spinner for a dead run.
 */
export function finalizeCancelledToolCalls(calls: ToolCall[], at = new Date().toISOString()): ToolCall[] {
  return calls.map((c) => isToolCallGoing(c) ? { ...c, status: "stopped", finishedAt: c.finishedAt ?? at } : c);
}

/** A harness reports the calls it cut off for a cancelled turn as failed. They did not fail. */
export function statusAfterCancel(status: ToolCallStatus, prev: ToolCallStatus | undefined): ToolCallStatus {
  return status === "failed" && prev !== "failed" ? "stopped" : status;
}
