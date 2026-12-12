import { streamTopicOf, type HelmServerFrame, type HelmStreamEvent } from "@helm/protocol";

/** Live-only frames: sequenced and fanned out, never kept for replay. */
const EPHEMERAL: ReadonlySet<HelmStreamEvent["type"]> = new Set(["message.delta", "message.tool_call", "system.update.client_command"]);

export type EventFrame = Extract<HelmServerFrame, { kind: "event" }>;

/**
 * Sequenced fan-out of `HelmStreamEvent`s to WebSocket / SSE subscribers with
 * a bounded replay ring, so reconnecting clients resume from `sinceSeq`.
 *
 * - Durable events get the next sequence number and are retained for replay.
 * - `message.delta` / `message.tool_call` get a sequence number but are not retained (finalized by
 *   `message.created`; a busy run's tool updates would otherwise flush durable frames from the ring).
 * - `heartbeat` reuses the current sequence (never advances the cursor, never retained).
 */
export class EventHub {
  private seq = 0;
  private readonly ring: EventFrame[] = [];
  private readonly listeners = new Set<(frame: EventFrame) => void>();

  constructor(
    private readonly capacity = 5000,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get lastSeq(): number {
    return this.seq;
  }

  publish(event: HelmStreamEvent): EventFrame {
    const heartbeat = event.type === "heartbeat";
    const frame: EventFrame = {
      kind: "event",
      seq: heartbeat ? this.seq : ++this.seq,
      at: this.clock().toISOString(),
      event,
    };
    if (!heartbeat && !EPHEMERAL.has(event.type)) {
      this.ring.push(frame);
      if (this.ring.length > this.capacity) this.ring.splice(0, this.ring.length - this.capacity);
    }
    for (const fn of this.listeners) {
      try {
        fn(frame);
      } catch {
        // a broken subscriber never affects others
      }
    }
    return frame;
  }

  subscribe(fn: (frame: EventFrame) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Retained frames after `sinceSeq` matching `topics` (empty = all). */
  replay(sinceSeq: number, topics?: ReadonlySet<string>): EventFrame[] {
    return this.ring.filter((f) => f.seq > sinceSeq && matchesTopics(f.event, topics));
  }
}

export function matchesTopics(event: HelmStreamEvent, topics?: ReadonlySet<string>): boolean {
  if (!topics || topics.size === 0 || event.type === "heartbeat") return true;
  return topics.has(streamTopicOf(event)) || topics.has(event.type);
}
