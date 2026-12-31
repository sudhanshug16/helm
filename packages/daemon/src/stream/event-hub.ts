import { streamTopicOf, type HelmServerFrame, type HelmStreamEvent } from "@helm/protocol";

/** Live-only frames: sequenced and fanned out, never kept for replay. */
const EPHEMERAL: ReadonlySet<HelmStreamEvent["type"]> = new Set(["message.delta", "message.tool_call", "system.update.client_command", "desktop.show_chat", "desktop.show_page", "desktop.show_tab"]);

const RING_CAPACITY = 5000;

export type EventFrame = Extract<HelmServerFrame, { kind: "event" }>;

/** `json()` is the frame's wire text, serialised on first use and shared by every subscriber of that publish. */
export type EventListener = (frame: EventFrame, json: () => string) => void;

/**
 * Sequenced fan-out of `HelmStreamEvent`s to WebSocket subscribers with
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
  private readonly listeners = new Set<EventListener>();

  get lastSeq(): number {
    return this.seq;
  }

  publish(event: HelmStreamEvent): EventFrame {
    const heartbeat = event.type === "heartbeat";
    const frame: EventFrame = {
      kind: "event",
      seq: heartbeat ? this.seq : ++this.seq,
      at: new Date().toISOString(),
      event,
    };
    if (!heartbeat && !EPHEMERAL.has(event.type)) {
      this.ring.push(frame);
      if (this.ring.length > RING_CAPACITY) this.ring.splice(0, this.ring.length - RING_CAPACITY);
    }
    // Scoped to this call, so the replay ring keeps frames only, never their text.
    let text: string | undefined;
    const json = () => (text ??= JSON.stringify(frame));
    for (const fn of this.listeners) {
      try {
        fn(frame, json);
      } catch {
        // a broken subscriber never affects others
      }
    }
    return frame;
  }

  subscribe(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Retained frames after `sinceSeq` matching `topics` (empty = all). */
  replay(sinceSeq: number, topics?: ReadonlySet<string>): EventFrame[] {
    return this.ring.filter((f) => f.seq > sinceSeq && matchesTopics(f.event, topics));
  }
}

export function matchesTopics(event: HelmStreamEvent, topics?: ReadonlySet<string>): boolean {
  // Older clients that take every topic do not know this one.
  if (event.type === "desktop.show_chat" || event.type === "desktop.show_page" || event.type === "desktop.show_tab") return !!topics?.has("desktop");
  if (!topics || topics.size === 0 || event.type === "heartbeat") return true;
  return topics.has(streamTopicOf(event)) || topics.has(event.type);
}
