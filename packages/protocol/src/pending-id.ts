import { newId, type IdKind, type ID_PREFIXES, type PrefixedId } from "./ids";

/**
 * The id a client gives to something it is about to create (`threads.send`, `run.dispatch`, `tasks.create`), kept while
 * the outcome is unknown. A pod answers a repeated id with what it already stored, so sending the same draft again
 * after a lost reply does nothing twice. Another draft, or the same text after a success, is a new id.
 */
export class PendingId<K extends IdKind> {
  private pending?: { key: string; id: PrefixedId<(typeof ID_PREFIXES)[K]> };

  constructor(private readonly kind: K) {}

  /** The id for exactly this draft (text, chat, options): the one from its last failed attempt, or a new one. */
  for(...draft: unknown[]): PrefixedId<(typeof ID_PREFIXES)[K]> {
    const key = JSON.stringify(draft);
    if (this.pending?.key !== key) this.pending = { key, id: newId(this.kind) };
    return this.pending.id;
  }

  /** It was created, or the draft was thrown away. With `id`, only while that one is still pending. */
  clear(id?: string): void {
    if (id === undefined || this.pending?.id === id) this.pending = undefined;
  }
}
