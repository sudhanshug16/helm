import {
  isToolCallGoing,
  newId,
  normalizeMessageOrder,
  trimOrderedText,
  type AgentRun,
  type HelmStreamEvent,
  type MessageId,
  type MessageOrder,
  type MessageOrderEntry,
  type ThreadId,
  type ToolCall,
  type ToolCallStatus,
} from "@helm/protocol";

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

export interface ToolCallPlace {
  at?: number;
  partIndex?: number;
}

/**
 * Tracks the exact interleaved order of streamed text and tool calls within one message,
 * so live stream events (`offset`/`at`/`partIndex`) and the stored `MessageOrder` agree by construction.
 */
export class OrderTracker {
  private entries: MessageOrderEntry[] = [];
  private textLen = 0;
  private readonly toolPositions = new Map<string, { at: number; partIndex: number }>();

  /** Record streamed text and return its `{ offset, partIndex }` for `message.delta`. */
  addText(delta: string): { offset: number; partIndex: number } {
    const offset = this.textLen;
    if (!delta) return { offset, partIndex: Math.max(0, this.entries.length - 1) };
    const last = this.entries.at(-1);
    if (last && "text" in last) {
      last.text += delta.length;
    } else {
      this.entries.push({ text: delta.length });
    }
    this.textLen += delta.length;
    return { offset, partIndex: this.entries.length - 1 };
  }

  /**
   * Record a tool call's place in the stream (idempotent by tool call id: later status updates
   * keep the call's original `{ at, partIndex }`).
   */
  addTool(id: string): { at: number; partIndex: number } {
    const existing = this.toolPositions.get(id);
    if (existing) return existing;
    const place = { at: this.textLen, partIndex: this.entries.length };
    this.entries.push({ tool: id });
    this.toolPositions.set(id, place);
    return place;
  }

  /** Return a tool call's recorded place, recording it at the current cursor if not yet seen. */
  placeOf(id: string): { at: number; partIndex: number } {
    return this.addTool(id);
  }

  /** Total characters of raw text tracked so far. */
  get length(): number {
    return this.textLen;
  }

  /** Normalized snapshot of the current order entries. */
  snapshot(): MessageOrder {
    return normalizeMessageOrder(this.entries);
  }

  /** Clone the tracker state (e.g. when a Claude CLI process passes on to the next run). */
  clone(): OrderTracker {
    const copy = new OrderTracker();
    copy.entries = this.entries.map((e) => ({ ...e }));
    copy.textLen = this.textLen;
    for (const [id, pos] of this.toolPositions) copy.toolPositions.set(id, { ...pos });
    return copy;
  }

  /** Reset for a new message, optionally seeding tool calls that carry over at the start. */
  reset(initialToolIds: readonly string[] = []): void {
    this.entries = [];
    this.textLen = 0;
    this.toolPositions.clear();
    for (const id of initialToolIds) this.addTool(id);
  }

  /**
   * Produce trimmed `{ content, order }` for storage, reconciling any tool filtering or
   * non-streamed text length difference so `sum({ text }) === content.length`.
   */
  finalize(rawText: string, keepToolIds?: readonly string[]): { content: string; order: MessageOrder } {
    const allowed = keepToolIds ? new Set(keepToolIds) : undefined;
    const base: MessageOrderEntry[] = [];
    const seen = new Set<string>();
    let trackedText = 0;
    for (const entry of this.entries) {
      if ("text" in entry) {
        base.push({ text: entry.text });
        trackedText += entry.text;
      } else if (!allowed || allowed.has(entry.tool)) {
        if (!seen.has(entry.tool)) {
          base.push({ tool: entry.tool });
          seen.add(entry.tool);
        }
      }
    }
    if (keepToolIds) {
      for (const id of keepToolIds) {
        if (!seen.has(id)) {
          base.push({ tool: id });
          seen.add(id);
        }
      }
    }
    if (rawText.length > trackedText) {
      base.push({ text: rawText.length - trackedText });
    } else if (rawText.length < trackedText) {
      let excess = trackedText - rawText.length;
      for (let i = base.length - 1; i >= 0 && excess > 0; i--) {
        const entry = base[i]!;
        if ("text" in entry) {
          const drop = Math.min(entry.text, excess);
          entry.text -= drop;
          excess -= drop;
        }
      }
    }
    return trimOrderedText(rawText, base);
  }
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
export function publishToolCall(hub: ToolCallHub, target: ToolCallStreamTarget, call: ToolCall | undefined, place?: ToolCallPlace): void {
  if (!call) return;
  try {
    hub.publish({
      type: "message.tool_call",
      threadId: target.threadId as ThreadId,
      runId: target.runId as AgentRun["id"],
      messageId: target.messageId as MessageId,
      toolCall: liveToolCall(call),
      ...(place?.at !== undefined ? { at: place.at } : {}),
      ...(place?.partIndex !== undefined ? { partIndex: place.partIndex } : {}),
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

/** What a turn wrote before a message came into it. */
export interface ReplyPart {
  text: string;
  messageId: MessageId;
  toolCalls: ToolCall[];
  order?: MessageOrder;
}

/**
 * End a live reply where a message came in: `store` gets its text and its finished calls. What still runs goes on, and is
 * announced again with `publish`, under a new message id, as does what the turn writes from now on.
 */
export function cutReply(
  turn: { messageId: MessageId; toolCalls: Map<string, ToolCall>; order?: OrderTracker },
  text: string,
  store: (part: ReplyPart) => void,
  publish: (id: string) => void,
): void {
  const toolCalls = [...turn.toolCalls.values()].filter((call) => !isToolCallGoing(call));
  const trimmed = text.trim();
  if (!trimmed && !toolCalls.length) return;
  const finalized = turn.order ? turn.order.finalize(text, toolCalls.map((c) => c.id)) : { content: trimmed, order: [] as MessageOrder };
  const order = toolCalls.length && finalized.order.length ? finalized.order : undefined;
  const { messageId } = turn;
  turn.messageId = newId("message") as MessageId;
  for (const call of toolCalls) turn.toolCalls.delete(call.id);
  turn.order?.reset([...turn.toolCalls.keys()]);
  store({ text: finalized.content, messageId, toolCalls, ...(order ? { order } : {}) });
  for (const id of turn.toolCalls.keys()) publish(id);
}

/** A harness reports the calls it cut off for a cancelled turn as failed. They did not fail. */
export function statusAfterCancel(status: ToolCallStatus, prev: ToolCallStatus | undefined): ToolCallStatus {
  return status === "failed" && prev !== "failed" ? "stopped" : status;
}
