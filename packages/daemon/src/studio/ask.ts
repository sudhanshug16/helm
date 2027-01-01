import { HelmError } from "@helm/core";
import {
  type AppDoc,
  type AppId,
  type StudioAskInput,
  type StudioAskTurn,
  type StudioChatInput,
  type StudioConnectionMetadata,
  type StudioProposal,
  type StudioSuggestAnchor,
  pageOfComponent,
  studioAskPage,
  studioAttachedIds,
  ulid,
} from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";
import { untilStored } from "../util/until-stored";
import { withStudioTrace, type StudioLiveTracker } from "./live";
import { sameAnchor, type StudioStore } from "./store";
import { checkAnchor, StudioSuggestError } from "./suggest";

export type StudioConnection = { id: string; name: string };

export interface StudioAssistant {
  connections(): StudioConnection[];
  suggest(doc: AppDoc, input: StudioAskInput, metadata: StudioConnectionMetadata[], previous: StudioAskTurn[], signal: AbortSignal): Promise<StudioProposal>;
}

const MAX_PENDING = 10;
const MAX_CONTEXT_TURNS = 6;
const STALE = "The draft changed while this edit was pending. Review the latest draft and send your request again.";

/** Only author-facing errors go to disk. Never store raw provider or MCP errors. */
function failure(e: unknown): string {
  if (e instanceof StudioSuggestError && e.reason === "model_unavailable") {
    return "App Builder is unavailable. Check your agent’s model and sign-in, then retry or make the change in the editor.";
  }
  if (e instanceof HelmError) return e.message.slice(0, 500);
  return "Helm couldn’t save the edit. Check your draft and try again.";
}

type BuildDraft = (draft: AppDoc, input: StudioAskInput, previous: StudioAskTurn[], signal: AbortSignal) =>
  Promise<(current: AppDoc) => { doc: AppDoc; summary: string }>;

/** A component edit can survive an unrelated drop. Recheck scope and ownership
 * on the latest draft too, since the new component may now share its query. */
function unchanged(before: AppDoc | undefined, current: AppDoc, anchor: StudioSuggestAnchor): boolean {
  if (!before || anchor.kind === "app") return false;
  const page = anchor.kind === "page" ? anchor.pageId : pageOfComponent(before, anchor.componentId);
  if (!page || !current.pages[page]) return false;
  const context = (doc: AppDoc) => {
    const p = doc.pages[page];
    const ids = anchor.kind === "page" ? p?.components ?? [] : studioAttachedIds(anchor);
    return JSON.stringify({
      page: { ...p, components: undefined },
      components: ids.map((id) => [id, doc.components[id]]),
      definitions: doc.definitions,
      queries: Object.entries(doc.queries).filter(([, q]) => q.pageId === page),
    });
  };
  return (anchor.kind === "page" || studioAttachedIds(anchor).every((id) => pageOfComponent(current, id) === page)) && context(before) === context(current);
}

/** A single worker per App, independent of HTTP requests and editor lifetimes. */
export class StudioAskJobs {
  private readonly workers = new Map<AppId, AbortController>();
  private stopped = false;

  constructor(
    private readonly store: StudioStore,
    private readonly clock: () => Date,
    private readonly build: BuildDraft,
    private readonly logger?: Logger,
    /** Live phase tracing for chat debug links (observes only). */
    private readonly live?: StudioLiveTracker,
  ) {}

  chat({ appId, anchor }: StudioChatInput) {
    const record = this.store.get(appId);
    if (!record) throw new HelmError("not_found", `App not found: ${appId}`);
    const items = record.turns.filter((t) => !anchor || (anchor.kind === "page"
      ? t.pageId === anchor.pageId : sameAnchor(t.anchor, anchor)));
    return { items, revision: record.draft.revision };
  }

  ask(input: StudioAskInput): StudioAskTurn {
    if (this.stopped) throw new HelmError("unavailable", "Helm is restarting. Please try again.");
    const record = this.store.get(input.appId);
    if (!record) throw new HelmError("not_found", `App not found: ${input.appId}`);
    if (record.draft.revision !== input.baseRevision) throw new HelmError("conflict", STALE);
    checkAnchor(record.draft, input.anchor);
    if (record.turns.filter((t) => t.status === "queued" || t.status === "running").length >= MAX_PENDING) {
      throw new HelmError("unavailable", "This App has ten pending edits. Wait for one to finish, then retry.");
    }
    const now = this.clock().toISOString();
    const pageId = studioAskPage(record.draft, input.anchor);
    const turn: StudioAskTurn = { ...input, pageId, id: ulid(), status: "queued", createdAt: now, updatedAt: now };
    this.store.putTurn(turn);
    this.live?.begin(input.appId, turn.id);
    if (!this.workers.has(input.appId)) {
      const controller = new AbortController();
      this.workers.set(input.appId, controller);
      void this.drain(input.appId, controller).catch(() => {
        this.logger?.warn("studio: unable to persist Ask job", { area: "studio", appId: input.appId });
      });
    }
    return turn;
  }

  /** Apps with an edit queued or running. */
  get working(): number {
    return this.workers.size;
  }

  cancel(appId: string): void {
    this.workers.get(appId as AppId)?.abort();
  }

  stop(): void {
    this.stopped = true;
    for (const worker of this.workers.values()) worker.abort();
  }

  /** Nobody else works on this App's edits: one whose end is not stored would look at work until a restart. */
  private keep(turn: StudioAskTurn, signal: AbortSignal): Promise<void> {
    return untilStored(() => this.store.putTurn(turn), () => !signal.aborted, this.logger);
  }

  private async drain(appId: AppId, worker: AbortController): Promise<void> {
    const { signal } = worker;
    try {
      while (!signal.aborted) {
        const record = this.store.get(appId);
        const turn = record?.turns.find((t) => t.status === "queued");
        if (!record || !turn) return;
        turn.status = "running";
        turn.updatedAt = this.clock().toISOString();
        await this.keep(turn, signal);
        const { anchor, prompt, baseRevision } = turn;
        const trace = this.live?.begin(appId, turn.id);
        trace?.phase("loading_sources");
        this.logger?.info("studio ask started", { area: "studio", appId, turnId: turn.id });
        try {
          if (record.draft.revision !== baseRevision && !unchanged(this.store.revision(appId, baseRevision), record.draft, anchor)) {
            throw new HelmError("conflict", STALE);
          }
          checkAnchor(record.draft, anchor);
          const previous = record.turns.slice(0, record.turns.indexOf(turn))
            .filter((t) => (t.status === "applied" || t.status === "failed") &&
              (turn.pageId ? t.pageId === turn.pageId : sameAnchor(t.anchor, anchor)))
            .slice(-MAX_CONTEXT_TURNS);
          const apply = await withStudioTrace(trace, () => this.build(record.draft, { appId, anchor, prompt, baseRevision: record.draft.revision }, previous, signal));
          if (signal.aborted) {
            trace?.finish("cancelled");
            return;
          }
          trace?.phase("applying");
          const current = this.store.require(appId).draft;
          if (current.revision !== record.draft.revision && !unchanged(record.draft, current, anchor)) throw new HelmError("conflict", STALE);
          const result = apply(current);
          this.store.commitDraft(appId, current.revision, result.doc, { kind: "save", summary: result.summary, turnId: turn.id });
          trace?.finish("applied");
          this.logger?.info("studio ask applied", { area: "studio", appId, turnId: turn.id });
        } catch (e) {
          if (signal.aborted) {
            trace?.finish("cancelled");
            return;
          }
          trace?.error(e);
          trace?.finish("failed");
          this.logger?.warn("studio ask failed", { area: "studio", appId, turnId: turn.id, phase: trace?.trace.phase, error: errorMessage(e) });
          await this.keep({ ...turn, status: "failed", error: failure(e), updatedAt: this.clock().toISOString() }, signal);
        }
      }
    } finally {
      this.workers.delete(appId);
    }
  }
}
