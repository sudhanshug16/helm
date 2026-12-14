import type { AgentRun, HelmStreamEvent, MessageId, ThreadId, ToolCall } from "@helm/protocol";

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

/** Error recorded on a tool call that was still in flight when its run was cancelled. */
export const CANCELLED_TOOL_CALL_ERROR = "Cancelled: the run was stopped before this call finished.";

/**
 * Settle the tool calls of a cancelled run for persistence. Finished calls (`succeeded` / `failed` /
 * `blocked`) keep their outcome; calls still `pending` / `running` become `failed` with a
 * cancellation note and a finish time, so the transcript never shows a spinner for a dead run.
 * (`ToolCallStatus` has no `cancelled` member; reusing `failed` keeps every client schema valid.)
 */
export function finalizeCancelledToolCalls(calls: ToolCall[], at = new Date().toISOString()): ToolCall[] {
  return calls.map((c) =>
    c.status === "pending" || c.status === "running"
      ? { ...c, status: "failed", error: c.error ?? CANCELLED_TOOL_CALL_ERROR, finishedAt: c.finishedAt ?? at }
      : c);
}
