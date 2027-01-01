import {
  CHECKPOINT_MAX_CHARS,
  CHECKPOINT_VALUE_CHARS,
  previewToolCall,
  toolInputLine,
  type HelmStreamEvent,
  type MessageId,
  type RunCheckpoint,
  type RunStep,
  type ToolCall,
} from "@helm/protocol";
import { OrderTracker } from "../agents/tool-call-stream";

const LEFT_OUT = "[left out: this turn did too much to keep all of it]";

const sizeOf = (step: RunStep): number => (step.kind === "text" ? step.text.length : JSON.stringify(step.call).length) + 100;

/**
 * What one run did so far, built from the live events every harness publishes. The values it holds are bounded: a tool
 * value by CHECKPOINT_VALUE_CHARS, everything by CHECKPOINT_MAX_CHARS (then the oldest results go first, and the oldest
 * texts last). A long text becomes several steps, so nothing of it is lost.
 */
export class RunRecorder {
  rev = 0;
  chars = 0;
  private base = 0;
  private readonly steps = new Map<string, RunStep>();
  private readonly sizes = new Map<string, number>();
  private lastId?: string;
  private texts = 0;

  constructor(readonly of: Pick<RunCheckpoint, "runId" | "threadId" | "podId" | "epoch">) {}

  /** Returns true when a tool just started or ended: worth telling others at once. */
  add(e: Extract<HelmStreamEvent, { type: "message.delta" | "message.tool_call" }>): boolean {
    this.rev++;
    if (e.type === "message.tool_call") {
      const id = `tool:${e.toolCall.id}`;
      const known = this.steps.get(id);
      this.put({ kind: "tool", id, messageId: e.messageId, rev: this.rev, call: previewToolCall(e.toolCall, CHECKPOINT_VALUE_CHARS) });
      return known?.kind !== "tool" || known.call.status !== e.toolCall.status;
    }
    for (let rest = e.delta; rest;) {
      const last = this.lastId ? this.steps.get(this.lastId) : undefined;
      const open = last?.kind === "text" && last.messageId === e.messageId && last.text.length < CHECKPOINT_VALUE_CHARS ? last : undefined;
      const room = CHECKPOINT_VALUE_CHARS - (open?.text.length ?? 0);
      const text = (open?.text ?? "") + rest.slice(0, room);
      this.put({ kind: "text", id: open?.id ?? `text:${++this.texts}`, messageId: e.messageId, rev: this.rev, text });
      rest = rest.slice(room);
    }
    return false;
  }

  snapshot(): RunCheckpoint {
    return { ...this.of, rev: this.rev, base: this.base, after: 0, steps: [...this.steps.values()] };
  }

  private put(step: RunStep): void {
    if (!this.steps.has(step.id)) this.lastId = step.id;
    this.set(step);
    if (this.chars > CHECKPOINT_MAX_CHARS) this.shrink();
  }

  private set(step: RunStep): void {
    const size = sizeOf(step);
    this.chars += size - (this.sizes.get(step.id) ?? 0);
    this.sizes.set(step.id, size);
    this.steps.set(step.id, step);
  }

  /** Down to nine tenths, so that this does not run again for every word. */
  private shrink(): void {
    const enough = () => this.chars <= CHECKPOINT_MAX_CHARS * 0.9;
    for (const step of [...this.steps.values()]) {
      if (enough()) return;
      if (step.kind !== "tool" || step.id === this.lastId) continue;
      const smaller = { ...step, rev: this.rev, call: withoutValues(step.call) };
      if (sizeOf(smaller) < sizeOf(step)) this.set(smaller);
    }
    for (const step of [...this.steps.values()]) {
      if (enough()) return;
      if (step.id === this.lastId) continue;
      this.base = this.rev;
      this.chars -= this.sizes.get(step.id) ?? 0;
      this.sizes.delete(step.id);
      this.steps.delete(step.id);
    }
  }
}

function withoutValues(call: ToolCall): ToolCall {
  return {
    ...call,
    input: toolInputLine(call.input, 200),
    ...(call.output !== undefined && { output: LEFT_OUT }),
    ...(call.error !== undefined && { error: call.error.slice(0, 200) }),
  };
}

/** What changed from `before` to `after`, as the live events that show it. */
export function liveDifference(before: RunCheckpoint | undefined, after: RunCheckpoint): Extract<HelmStreamEvent, { type: "message.delta" | "message.tool_call" }>[] {
  const old = new Map(before?.epoch === after.epoch && before.podId === after.podId ? before.steps.map((s) => [s.id, s]) : []);
  const { threadId, runId } = after;
  const trackers = new Map<MessageId, OrderTracker>();
  const trackerFor = (messageId: MessageId): OrderTracker => {
    let t = trackers.get(messageId);
    if (!t) trackers.set(messageId, t = new OrderTracker());
    return t;
  };
  const events: Extract<HelmStreamEvent, { type: "message.delta" | "message.tool_call" }>[] = [];
  for (const step of after.steps) {
    const tracker = trackerFor(step.messageId);
    const was = old.get(step.id);
    if (step.kind === "tool") {
      const { at, partIndex } = tracker.addTool(step.call.id);
      if (!(was?.kind === "tool" && JSON.stringify(was.call) === JSON.stringify(step.call))) {
        events.push({ type: "message.tool_call", threadId, runId, messageId: step.messageId, toolCall: step.call, at, partIndex });
      }
      continue;
    }
    const prevLen = was?.kind === "text" ? was.text.length : 0;
    if (prevLen > 0) tracker.addText(step.text.slice(0, prevLen));
    const delta = step.text.slice(prevLen);
    if (delta) {
      const { offset, partIndex } = tracker.addText(delta);
      events.push({ type: "message.delta", threadId, runId, messageId: step.messageId, delta, offset, partIndex });
    }
  }
  return events;
}
