/** Helm's system notifications: what each one is about, where a click goes, and when it goes away by itself. */
import { parsePlaceHash, placeHash, placeSection, type HelmPlace } from "../src/lib/places-url";

export interface ShownNotice { on(event: "click", run: () => void): unknown; show(): void; close(): void }

export interface NoticesOptions {
  /** Undefined where the system has no notifications. */
  make: (body: string) => ShownNotice | undefined;
  /** Goes to the place. Without one, only brings Ardia to the front. */
  open: (at?: HelmPlace) => void;
  /** Whether Ardia is the app in front; undefined where that can't be told. */
  ardiaInFront: () => boolean | undefined;
}

/** Held at once. A notification nothing holds may be collected, and then its click goes nowhere. */
const HELD = 40;

/** The hidden page may only name one of Helm's places. What doesn't lead back to the same place is dropped. */
export function noticePlace(value: unknown): HelmPlace | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { place, ...rest } = value as Record<string, unknown>;
  if (typeof place !== "string" || Object.values(rest).some((item) => typeof item !== "string" || !/^[\w-]{1,100}$/.test(item))) return undefined;
  const at = value as HelmPlace, section: unknown = placeSection(at);
  const back = typeof section === "string" && parsePlaceHash(section, placeHash(at));
  const plain = (item: object) => JSON.stringify(Object.entries(item).sort());
  return back && plain(back) === plain(at) ? back : undefined;
}

const keyOf = (at: HelmPlace) => `${at.place}:${placeHash(at)}`;

export class Notices {
  private readonly held = new Map<string, ShownNotice & { asks?: boolean }>();
  constructor(private readonly opts: NoticesOptions) {}

  /** `read`: the page of its chat has just shown it, which is enough when the person is looking at Ardia. `asks`: an agent waits for an answer there. */
  show(text: string, at?: HelmPlace, read = false, asks = false): void {
    if (!text.trim() || (read && this.opts.ardiaInFront() !== false)) return;
    const body = text.slice(0, 400), notice = this.opts.make(body);
    if (!notice) return;
    // A newer one about the same thing takes the place of the older.
    const key = at ? keyOf(at) : body;
    this.drop(key);
    this.held.set(key, Object.assign(notice, { asks }));
    for (const old of [...this.held.keys()].slice(0, -HELD)) this.held.delete(old);
    notice.on("click", () => {
      if (this.held.get(key) === notice) this.drop(key);
      this.opts.open(at);
    });
    notice.show();
  }

  /** A question stays until it is answered. */
  chatRead(threadId: string): void {
    const key = keyOf({ place: "chat", id: threadId });
    if (!this.held.get(key)?.asks) this.drop(key);
  }

  /** Nothing waits in that chat any more; without one, in the settings. */
  answered(threadId?: string): void {
    const key = keyOf(threadId ? { place: "chat", id: threadId } : { place: "settings", tab: "secrets" });
    if (this.held.get(key)?.asks) this.drop(key);
  }

  /** Never on "close": a system may say that when it only moves one from the corner to its list, where it can still be clicked. */
  private drop(key: string): void {
    const notice = this.held.get(key);
    this.held.delete(key);
    notice?.close();
  }
}
