import {
  type AppDoc,
  applyStudioOps,
  type StudioAppSummary,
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

type Batch = { ops: StudioOp[]; label: string; replays: number };

const MAX_REPLAYS = 3;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class DraftController {
  private state: DraftState;
  private readonly listeners = new Set<() => void>();
  private queue: Batch[] = [];
  private running = false;
  private disposed = false;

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

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }

  private set(patch: Partial<DraftState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Recompute the visible draft from the confirmed revision plus everything still queued. */
  private project(confirmed: AppDoc, queue: readonly Batch[]): { draft: AppDoc; queue: Batch[]; dropped: Batch[] } {
    let draft = confirmed;
    const kept: Batch[] = [];
    const dropped: Batch[] = [];
    for (const batch of queue) {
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
    this.queue.push({ ops, label: label ?? describeOps(this.state.draft, ops), replays: 0 });
    this.set({ draft: applied.doc, pending: this.queue.length, notice: undefined });
    void this.flush();
    return true;
  }

  /** Wait until every queued save settled (tests and Publish use this). */
  async settled(): Promise<void> {
    while (this.running || (this.queue.length > 0 && !this.state.offline)) {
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
    if (this.running || this.disposed) return;
    this.running = true;
    this.set({ saving: true });
    try {
      while (this.queue.length > 0 && !this.disposed) {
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
            draft: batch.replays > MAX_REPLAYS ? this.project(result.draft, this.queue).draft : draft,
            pending: this.queue.length,
            epoch: this.state.epoch + 1,
            undo: [],
            notice: lostFirst
              ? { tone: "warn", text: `This App changed in another window. ${dropped.length ? `“${dropped.map((b) => b.label).join("”, “")}” no longer applies and was not saved.` : "Your last change was not saved."}` }
              : { tone: "info", text: "This App changed in another window. Your edits were applied on top of the newer draft." },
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
    const ok = await this.restore(last.revision, `Undid “${last.label}”.`);
    if (ok) this.set({ undo: this.state.undo.filter((entry) => entry !== last) });
    return ok;
  }

  /** History: save the content of `revision` as a new draft revision. */
  async restore(revision: number, message?: string): Promise<boolean> {
    await this.settled();
    const base = this.state.confirmed;
    let result;
    try {
      result = await this.api.restore(base.id, revision, base.revision);
    } catch (error) {
      this.set({ notice: { tone: "bad", text: `Couldn’t restore: ${errorText(error)}` } });
      return false;
    }
    if (result.ok) {
      this.set({
        summary: result.summary,
        confirmed: result.draft,
        draft: result.draft,
        issues: result.issues,
        epoch: this.state.epoch + 1,
        notice: { tone: "info", text: message ?? `Restored revision ${revision}.` },
      });
      return true;
    }
    if (result.reason === "stale_revision") {
      this.set({
        confirmed: result.draft,
        draft: result.draft,
        undo: [],
        epoch: this.state.epoch + 1,
        notice: { tone: "warn", text: "This App changed in another window, so nothing was restored. Review the newer draft and try again." },
      });
      return false;
    }
    this.set({ notice: { tone: "bad", text: `Couldn’t restore: ${result.message}` } });
    return false;
  }

  /** Publish the confirmed draft. Live runs only what this promotes. */
  async publish(): Promise<StudioPublishResult | { ok: false; reason: "error"; message: string }> {
    await this.settled();
    if (this.state.offline || this.queue.length) return { ok: false, reason: "error", message: "Save your changes before publishing." };
    const base = this.state.confirmed;
    try {
      const result = await this.api.publish(base.id, base.revision);
      if (result.ok) this.set({ summary: result.summary, published: result.published });
      else if (result.reason === "stale_revision") await this.reload("This App changed in another window. Review the newer draft, then publish again.");
      return result;
    } catch (error) {
      return { ok: false, reason: "error", message: errorText(error) };
    }
  }

  /** Re-read the App from helmd, dropping anything not yet saved. */
  async reload(message?: string): Promise<void> {
    try {
      const fresh = await this.api.get(this.state.confirmed.id);
      this.queue = [];
      this.set({
        summary: fresh.summary,
        confirmed: fresh.draft,
        draft: fresh.draft,
        published: fresh.published,
        pending: 0,
        offline: undefined,
        epoch: this.state.epoch + 1,
        ...(message ? { notice: { tone: "warn" as const, text: message } } : {}),
      });
    } catch (error) {
      this.set({ notice: { tone: "bad", text: `Couldn’t reload: ${errorText(error)}` } });
    }
  }
}
