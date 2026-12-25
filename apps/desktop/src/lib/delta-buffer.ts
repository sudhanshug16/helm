import type { HelmStreamEvent } from "@helm/protocol";

type MessageDelta = Extract<HelmStreamEvent, { type: "message.delta" }>;

/** Long enough to merge a burst of tokens, short enough that streaming text still looks continuous. */
export const DELTA_FLUSH_MS = 80;

/**
 * Merges streamed text deltas so the UI re-renders (and re-parses the reply's markdown) a few times a
 * second instead of once per token. Callers must `flush()` before applying any other event, which keeps
 * deltas ordered against tool calls, final messages and run status.
 */
export class DeltaBuffer {
  private readonly pending = new Map<string, MessageDelta>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly apply: (deltas: MessageDelta[]) => void, private readonly flushMs = DELTA_FLUSH_MS) {}

  push(event: MessageDelta): void {
    const queued = this.pending.get(event.messageId);
    this.pending.set(event.messageId, queued ? { ...queued, delta: queued.delta + event.delta } : event);
    // A plain timer (not requestAnimationFrame): it keeps running, slowed down, while the window is hidden.
    this.timer ??= setTimeout(() => this.flush(), this.flushMs);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.size) return;
    const deltas = [...this.pending.values()];
    this.pending.clear();
    this.apply(deltas);
  }

  /** Drop buffered text (the connection it came from is gone). */
  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }
}
