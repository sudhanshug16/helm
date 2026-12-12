import {
  type AppDoc,
  applyStudioOps,
  type StudioAppSummary,
  type StudioAskTurn,
  type StudioIssue,
  type StudioOp,
  type StudioPublishResult,
} from "@helm/protocol";
import type { StudioApi, StudioGetResult } from "./api";
import { describeOps } from "./model";

/**
 * One open App's draft, kept in step with helmd.
 *
 * Every author action is one batch of typed ops. It applies locally at once (so the canvas never
 * waits on the network) and is saved with `studio.save` against the last confirmed revision. Saves
 * run one at a time in order. When another window saved first (`stale_revision`), the pending ops are
 * replayed onto the newer draft; if they no longer apply, the newer draft wins and the author is told
 * which change was dropped. Rejected ops (`op_failed`, `invalid`) roll back with the server's reason.
 * Undo restores the revision before the last save this session made (`studio.restore`).
 */

export type DraftNotice = { tone: "info" | "warn" | "bad"; text: string };

export type DraftState = {
  summary: StudioAppSummary;
  /** Last revision helmd confirmed. */
  confirmed: AppDoc;
  /** What the author sees: `confirmed` plus pending ops. */
  draft: AppDoc;
  published: AppDoc | null;
  /** Validation issues helmd returned with the last accepted save. */
  issues: StudioIssue[];
  saving: boolean;
  pending: number;
  /** A save that failed for a transport reason; `retry()` sends it again. */
  offline?: string;
  notice?: DraftNotice;
  undo: { revision: number; label: string }[];
  /** Bumps on every external replacement of the draft (restore, conflict, reload). */
  epoch: number;
};

type Batch = {
  ops: StudioOp[];
  label: string;
  replays: number;
  replay?: (draft: AppDoc) => StudioOp[] | undefined;
};

/**
 * A local title/text edit is represented on the wire by a whole component. Replaying that
 * snapshot after Ask bound a table would silently erase the query, columns and row actions.
 * Keep just the author's changed properties when the same kind of component still exists.
 */
function componentReplay(doc: AppDoc, ops: StudioOp[]): Batch["replay"] {
  const op = ops[0];
  if (ops.length !== 1 || op?.op !== "updateComponent") return;
  const original = doc.components[op.componentId];
  if (!original || original.type !== op.component.type) return;
  const values = Object.entries(op.component);
  const old = new Map(Object.entries(original));
  const changed = values.filter(([k, v]) => JSON.stringify(old.get(k)) !== JSON.stringify(v));
  const removed = Object.keys(original).filter((k) => !(k in op.component));
  return (draft) => {
    const current = draft.components[op.componentId];
    if (!current || current.type !== original.type) return;
    if (current.type === "widget" && original.type === "widget" && current.kind !== original.kind) return;
    const component = { ...current, ...Object.fromEntries(changed) };
    for (const key of removed) Reflect.deleteProperty(component, key);
    return [{ ...op, component }];
  };
}

const MAX_REPLAYS = 3;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class DraftController {
  private state: DraftState;
  private readonly listeners = new Set<() => void>();
  private queue: Batch[] = [];
  private running = false;
  private changingRevision = false;

  constructor(private readonly api: StudioApi, initial: StudioGetResult) {
    this.state = {
      summary: initial.summary,
      confirmed: initial.draft,
      draft: initial.draft,
      published: initial.published,
      issues: [],
      saving: false,
      pending: 0,
      undo: [],
      epoch: 0,
    };
  }

  get appId() {
    return this.state.confirmed.id;
  }

  getSnapshot = (): DraftState => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<DraftState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Recompute the visible draft from the confirmed revision plus everything still queued. */
  private project(confirmed: AppDoc, queue: readonly Batch[]): { draft: AppDoc; queue: Batch[]; dropped: Batch[] } {
    let draft = confirmed;
    const kept: Batch[] = [];
    const dropped: Batch[] = [];
    for (const batch of queue) {
      if (batch.replay) {
        const ops = batch.replay(draft);
        if (!ops) { dropped.push(batch); continue; }
        batch.ops = ops;
      }
      const applied = applyStudioOps(draft, batch.ops);
      if (applied.ok) {
        draft = applied.doc;
        kept.push(batch);
      } else dropped.push(batch);
    }
    return { draft, queue: kept, dropped };
  }

  /**
   * Apply one author action. Returns false (with a notice) when the ops cannot apply to the current
   * draft, e.g. a component another window removed.
   */
  apply(ops: StudioOp[], label?: string): boolean {
    if (ops.length === 0) return true;
    const applied = applyStudioOps(this.state.draft, ops);
    if (!applied.ok) {
      this.set({ notice: { tone: "bad", text: applied.message } });
      return false;
    }
    this.queue.push({ ops, label: label ?? describeOps(this.state.draft, ops), replays: 0, replay: componentReplay(this.state.draft, ops) });
    this.set({ draft: applied.doc, pending: this.queue.length, notice: undefined });
    void this.flush();
    return true;
  }

  /** Wait until every queued save settled (tests and Publish use this). */
  async settled(): Promise<void> {
    while (this.running || this.changingRevision || (this.queue.length > 0 && !this.state.offline)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  retry() {
    if (!this.state.offline) return;
    this.set({ offline: undefined });
    void this.flush();
  }

  dismissNotice() {
    this.set({ notice: undefined });
  }

  private async flush(): Promise<void> {
    if (this.running || this.changingRevision || !this.queue.length) return;
    this.running = true;
    this.set({ saving: true, offline: undefined });
    try {
      while (this.queue.length > 0) {
        const batch = this.queue[0] as Batch;
        const base = this.state.confirmed;
        let result;
        try {
          result = await this.api.save(base.id, base.revision, batch.ops);
        } catch (error) {
          this.set({ offline: `Couldn’t save: ${errorText(error)}`, pending: this.queue.length });
          return;
        }
        if (result.ok) {
          this.queue.shift();
          const { draft, queue } = this.project(result.draft, this.queue);
          this.queue = queue;
          this.set({
            summary: result.summary,
            confirmed: result.draft,
            draft,
            issues: result.issues,
            pending: this.queue.length,
            undo: [...this.state.undo, { revision: base.revision, label: batch.label }].slice(-50),
          });
          continue;
        }
        if (result.reason === "stale_revision") {
          // Another window saved first: replay everything pending onto the newer draft.
          batch.replays += 1;
          const { draft, queue, dropped } = this.project(result.draft, this.queue);
          const lostFirst = batch.replays > MAX_REPLAYS || dropped.length > 0;
          this.queue = batch.replays > MAX_REPLAYS ? queue.filter((b) => b !== batch) : queue;
          this.set({
            confirmed: result.draft,
            summary: { ...this.state.summary, name: result.draft.name, draftRevision: result.draft.revision, hasUnpublishedChanges: result.draft.revision !== this.state.published?.revision },
            draft: batch.replays > MAX_REPLAYS ? this.project(result.draft, this.queue).draft : draft,
            pending: this.queue.length,
            epoch: this.state.epoch + 1,
            undo: [],
            notice: lostFirst
              ? { tone: "warn", text: `The draft changed while you were editing. ${dropped.length ? `“${dropped.map((b) => b.label).join("”, “")}” no longer applies and was not saved.` : "Your last change was not saved."}` }
              : { tone: "info", text: "The draft changed while you were editing. Your edits were applied on top of the newer draft." },
          });
          continue;
        }
        // op_failed / invalid: this batch is refused; roll it back and keep the rest.
        this.queue.shift();
        const { draft, queue } = this.project(this.state.confirmed, this.queue);
        this.queue = queue;
        this.set({
          draft,
          pending: this.queue.length,
          notice: { tone: "bad", text: `${batch.label} wasn’t saved: ${result.message}` },
        });
      }
    } finally {
      this.running = false;
      this.set({ saving: false, pending: this.queue.length });
    }
  }

  /** Undo the last save this session made by restoring the revision before it. */
  async undo(): Promise<boolean> {
    await this.settled();
    const last = this.state.undo.at(-1);
    if (!last) return false;
    return this.restore(last.revision, `Undid “${last.label}”.`);
  }

  /** History: save the content of `revision` as a new draft revision. */
  async restore(revision: number, message?: string): Promise<boolean> {
    await this.settled();
    if (this.state.offline || this.queue.length || this.changingRevision) return false;
    this.changingRevision = true;
    try {
      return await this.restoreSaved(revision, message);
    } finally {
      this.changingRevision = false;
      void this.flush();
    }
  }

  private async restoreSaved(revision: number, message?: string): Promise<boolean> {
    const base = this.state.confirmed;
    let result;
    try {
      result = await this.api.restore(base.id, revision, base.revision);
    } catch (error) {
      this.set({ notice: { tone: "bad", text: `Couldn’t restore: ${errorText(error)}` } });
      return false;
    }
    if (result.ok) {
      this.replaceBase(result.draft, {
        summary: result.summary,
        issues: result.issues,
        undo: message ? this.state.undo.slice(0, -1) : [{ revision: base.revision, label: "Restore" }],
        notice: { tone: "info", text: message ?? `Restored revision ${revision}.` },
      });
      return true;
    }
    if (result.reason === "stale_revision") {
      this.replaceBase(result.draft, {
        undo: [],
        notice: { tone: "warn", text: "The draft changed before it could be restored. Review the newer draft and try again." },
      });
      return false;
    }
    this.set({ notice: { tone: "bad", text: `Couldn’t restore: ${result.message}` } });
    return false;
  }

  /** Restore, Publish and Ask may replace the base while the author is still editing. */
  private replaceBase(confirmed: AppDoc, patch: Partial<DraftState>) {
    const { draft, queue, dropped } = this.project(confirmed, this.queue);
    this.queue = queue;
    this.set({
      confirmed, draft, pending: queue.length, epoch: this.state.epoch + 1,
      ...patch,
      ...(dropped.length ? { notice: { tone: "warn" as const, text: `These edits no longer apply to the draft: ${dropped.map((b) => b.label).join(", ")}.` } } : {}),
    });
  }

  /** Publish the confirmed draft. The pod may create a revision when it binds sample queries. */
  async publish(): Promise<StudioPublishResult | { ok: false; reason: "error"; message: string }> {
    await this.settled();
    if (this.state.offline || this.queue.length || this.changingRevision) return { ok: false, reason: "error", message: "Save your changes before publishing." };
    this.changingRevision = true;
    const base = this.state.confirmed;
    try {
      const result = await this.api.publish(base.id, base.revision);
      if (result.ok) {
        if (result.published.revision === base.revision) this.set({ summary: result.summary, published: result.published });
        else this.replaceBase(result.published, {
          summary: result.summary, published: result.published, issues: result.issues,
          undo: [...this.state.undo, { revision: base.revision, label: "Connect live data" }].slice(-50),
        });
      } else if (result.reason === "stale_revision") {
        const fresh = await this.api.get(base.id);
        this.replaceBase(fresh.draft, {
          summary: fresh.summary, published: fresh.published, undo: [],
          notice: { tone: "warn", text: "The draft changed. Review the newer draft, then publish again." },
        });
      }
      return result;
    } catch (error) {
      return { ok: false, reason: "error", message: errorText(error) };
    } finally {
      this.changingRevision = false;
      void this.flush();
    }
  }

  /**
   * A chat poll is a hint, never a replacement for the save queue. A local save racing a job
   * uses the normal stale-revision replay. Defer refresh while offline or saving and ignore
   * late GETs. Reconstruct only contiguous Ask revisions so Undo cannot skip someone else's save.
   */
  async syncAsk(revision: number, turns: readonly StudioAskTurn[]) {
    await this.settled();
    const idle = () => !this.running && !this.changingRevision && !this.queue.length;
    if (!idle()) return;
    const base = this.state.confirmed;
    const fresh = revision > base.revision ? await this.api.get(base.id) : undefined;
    if (!idle() || base !== this.state.confirmed || (fresh && fresh.draft.revision < revision)) return;
    const ask = new Map(turns.filter((t) => t.status === "applied" && t.revision).map((t) => [t.revision, t]));
    const chain = (end: number, min: number) => {
      const entries = [];
      for (let rev = end; rev > min && entries.length < 50; rev--) {
        const turn = ask.get(rev);
        if (!turn) break;
        entries.unshift({ revision: rev - 1, label: (turn.summary || turn.prompt).slice(0, 100) });
      }
      return entries;
    };
    const prior = this.state.undo;
    const before = chain(prior[0]?.revision ?? base.revision, 0);
    const after = fresh ? chain(fresh.draft.revision, base.revision) : [];
    const undo = (fresh && after[0]?.revision !== base.revision ? after : [...before, ...prior, ...after]).slice(-50);
    if (fresh) {
      this.replaceBase(fresh.draft, { summary: fresh.summary, published: fresh.published, undo });
    } else if (undo.length !== prior.length) this.set({ undo });
  }
}
