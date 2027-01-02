import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ChevronDown, ChevronRight, Clock, MessageSquare, RefreshCw, Send } from "lucide-react";
import {
  appActionId,
  readField,
  stripBidiControls,
  type AppRecordCommentsComponent,
  type AppRecordHistoryComponent,
  type ComponentId,
  type StudioLinkValue,
} from "@helm/protocol";
import { cx, Spinner } from "../../../components/ui";
import { clearSentDraft, useDraft } from "../../../lib/drafts";
import { cleanPlainError, formatDateTimeHuman, formatFreshness, initialsOf } from "./format";
import { SkeletonBar } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Record activity parts for record detail pages:
 * - `RecordHistoryPart`: chronological audit history with actor, human timestamp, plain summary, expandable details
 * - `RecordCommentsPart`: live comment thread with inline composer (`Cmd+Enter`), error preservation, and long-list paging
 */

interface HistoryEntry {
  id: string;
  at: string;
  by: string;
  summary: string;
  details?: Record<string, unknown>;
}

interface CommentEntry {
  id: string;
  at: string;
  by: string;
  text: string;
}

function findPageGetQuery(
  ctx: AppPageContext,
  connection: string,
  resource: string,
  preferredQueryId?: AppRecordHistoryComponent["query"],
) {
  if (preferredQueryId) return { queryId: preferredQueryId, source: ctx.getSource(preferredQueryId) };
  const queries = ctx.doc?.queries ?? {};
  for (const [qid, q] of Object.entries(queries)) {
    if (q.pageId === ctx.pageId && q.kind === "get" && q.connection === connection && q.resource === resource) {
      return { queryId: qid as AppRecordHistoryComponent["query"], source: ctx.getSource(qid as NonNullable<AppRecordHistoryComponent["query"]>) };
    }
  }
  for (const [qid, q] of Object.entries(queries)) {
    if (q.pageId === ctx.pageId && q.kind === "get") {
      return { queryId: qid as AppRecordHistoryComponent["query"], source: ctx.getSource(qid as NonNullable<AppRecordHistoryComponent["query"]>) };
    }
  }
  return undefined;
}

function readParamFallback(params: Record<string, string | number | boolean> | undefined): string | undefined {
  if (!params) return undefined;
  const direct = params.id ?? params.recordId ?? params.record_id;
  if (direct !== undefined && direct !== "") return String(direct);
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== "");
  const idLike = entries.find(([k]) => /(?:^id$|_id$|Id$)/.test(k));
  if (idLike) return String(idLike[1]);
  if (entries.length === 1) return String(entries[0]![1]);
  return undefined;
}

function resolveRecordId(
  ctx: AppPageContext,
  spec: StudioLinkValue | undefined,
  connection: string,
  resource: string,
  queryId?: AppRecordHistoryComponent["query"],
): { recordId?: string; waitingForRecord: boolean; recordErrored: boolean } {
  const pageGet = findPageGetQuery(ctx, connection, resource, queryId);
  const row = pageGet?.source.rows[0];
  const waitingForRecord = Boolean(pageGet?.source.firstLoading);
  const recordErrored = Boolean(pageGet?.source.error && !row);

  if (spec) {
    if ("const" in spec) {
      const val = spec.const === null || spec.const === "" ? undefined : String(spec.const);
      if (val) return { recordId: val, waitingForRecord, recordErrored };
    } else if ("param" in spec) {
      const p = ctx.params[spec.param];
      if (p !== undefined && p !== "") return { recordId: String(p), waitingForRecord, recordErrored };
    } else if ("row" in spec && row) {
      const v = readField(row, spec.row);
      if (v !== undefined && v !== null && v !== "") return { recordId: String(v), waitingForRecord, recordErrored };
    }
  }
  if (row) {
    const id = readField(row, "id");
    if (id !== undefined && id !== null && id !== "") return { recordId: String(id), waitingForRecord, recordErrored };
  }
  const paramId = readParamFallback(ctx.params);
  return { ...(paramId ? { recordId: paramId } : {}), waitingForRecord, recordErrored };
}

// ---------------------------------------------------------------------------
// Record History
// ---------------------------------------------------------------------------

export function RecordHistoryPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppRecordHistoryComponent;
}) {
  const { recordId, waitingForRecord, recordErrored } = resolveRecordId(
    ctx,
    component.recordId,
    component.connection,
    component.resource,
    component.query,
  );
  const connMatch = ctx.pageResult?.connections.find((c) => c.slot === component.connection);
  const connPending = Boolean(connMatch && connMatch.state !== "matched");
  const [items, setItems] = useState<HistoryEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [visibleCount, setVisibleCount] = useState(15);

  const load = useCallback(async () => {
    if (!recordId || !ctx.api || ctx.offline || connPending) return;
    setLoading(true);
    setError(null);
    try {
      const res = await ctx.api.recordHistory({
        appId: ctx.appId,
        connection: component.connection,
        resource: component.resource,
        recordId,
        limit: 50,
      });
      setItems(res.items);
    } catch (err) {
      setError(cleanPlainError(err instanceof Error ? err.message : String(err), "Couldn’t load history."));
    } finally {
      setLoading(false);
    }
  }, [component.connection, component.resource, connPending, ctx.api, ctx.appId, ctx.offline, recordId]);

  useEffect(() => {
    setItems(null);
    setError(null);
    void load();
  }, [load]);

  const title = component.label ?? "History";
  const initialPending = Boolean(recordId && ctx.api && !ctx.offline && !connPending && items === null && !error);

  return (
    <section
      aria-label={title}
      data-app-part="recordHistory"
      data-part-id={componentId}
      className="flex min-h-[120px] flex-col gap-2.5 rounded-xl border border-line bg-surface p-4 shadow-card"
    >
      <header className="flex items-center gap-2">
        <Clock size={14} className="text-fg-3" aria-hidden />
        <h3 className="text-[13px] font-semibold text-fg">{title}</h3>
        {items && <span className="text-xs text-fg-3 tnum">{items.length}</span>}
        <button
          type="button"
          className="icon-btn ml-auto size-7"
          aria-label="Refresh history"
          disabled={loading || !recordId || ctx.offline}
          onClick={() => void load()}
        >
          {loading ? <Spinner size={12} /> : <RefreshCw size={12} />}
        </button>
      </header>

      {connPending ? (
        <p className="py-4 text-center text-xs text-fg-3">Waiting for {connMatch?.name ?? component.connection}.</p>
      ) : waitingForRecord || (loading && items === null) || initialPending ? (
        <div className="flex flex-col gap-3 py-1" aria-busy="true" aria-label="Loading history">
          {[140, 180, 120].map((w, i) => (
            <div key={i} className="flex items-center gap-2.5">
              <SkeletonBar w={20} h={20} className="rounded-full" />
              <SkeletonBar w={w} h={9} />
            </div>
          ))}
        </div>
      ) : !recordId ? (
        recordErrored ? (
          <p className="py-4 text-center text-xs text-fg-3">History isn’t available until this record loads.</p>
        ) : (
          <p className="py-4 text-center text-xs text-fg-3">Open a record to see its history.</p>
        )
      ) : ctx.offline && items === null ? (
        <p className="py-4 text-center text-xs text-fg-3">You’re offline — reconnect to load history.</p>
      ) : error && items === null ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-bad-soft/60 px-3 py-2 text-xs text-fg">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" className="btn h-6 px-2 text-2xs" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : !items || items.length === 0 ? (
        <p className="py-4 text-center text-xs text-fg-3">
          {component.emptyText ?? "No history yet."}
        </p>
      ) : (
        <ol className={cx("flex flex-col gap-2.5 transition-opacity", loading && "opacity-60")}>
          {items.slice(0, visibleCount).map((entry) => {
            const dt = formatDateTimeHuman(entry.at, ctx.now);
            const detailKeys = entry.details ? Object.keys(entry.details) : [];
            const isOpen = Boolean(expanded[entry.id]);
            return (
              <li key={entry.id} className="flex items-start gap-2.5 text-xs">
                <span
                  aria-hidden
                  className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-field text-[10px] font-semibold text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)]"
                >
                  {initialsOf(entry.by)}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="font-medium text-fg">{stripBidiControls(entry.by)}</span>
                    <span className="text-fg-2">{stripBidiControls(entry.summary)}</span>
                    <time
                      dateTime={entry.at}
                      title={dt?.full}
                      className="ml-auto text-[11px] text-fg-3 tnum"
                    >
                      {formatFreshness(entry.at, ctx.now)}
                    </time>
                  </div>
                  {detailKeys.length > 0 && (
                    <div className="mt-0.5">
                      <button
                        type="button"
                        className="-ml-1.5 inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] text-fg-3 transition-colors hover:bg-hover hover:text-fg"
                        onClick={() => setExpanded((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                      >
                        {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                        {detailKeys.length} {detailKeys.length === 1 ? "field" : "fields"} changed
                      </button>
                      {isOpen && entry.details && (
                        <dl className="mt-1.5 grid grid-cols-[minmax(80px,130px)_minmax(0,1fr)] gap-x-2 gap-y-1 rounded-lg bg-field px-2.5 py-2 text-[11px] shadow-[inset_0_0_0_1px_var(--c-line)]">
                          {Object.entries(entry.details).map(([k, v]) => (
                            <div key={k} className="contents">
                              <dt className="truncate text-fg-3">{k}</dt>
                              <dd className="min-w-0 break-words font-mono text-fg-2">
                                {typeof v === "object" ? JSON.stringify(v) : String(v ?? "—")}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
          {items.length > visibleCount && (
            <li>
              <button
                type="button"
                className="btn btn-ghost h-7 px-2 text-xs text-fg-2"
                onClick={() => setVisibleCount((c) => c + 20)}
              >
                Show {Math.min(20, items.length - visibleCount)} more
              </button>
            </li>
          )}
        </ol>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Record Comments
// ---------------------------------------------------------------------------

function boundConnectionNameForSlot(ctx: AppPageContext, slot: string): string | undefined {
  const connections = ctx.pageResult?.connections ?? ctx.previousResult?.connections;
  const match = connections?.find((c) => c.slot === slot);
  if (!match || match.state !== "matched" || !match.boundConnectionId) return undefined;
  const bound = match.candidates.find((c) => c.id === match.boundConnectionId);
  return bound?.name?.trim() || match.boundConnectionId;
}

export function RecordCommentsPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppRecordCommentsComponent;
}) {
  const { recordId, waitingForRecord, recordErrored } = resolveRecordId(
    ctx,
    component.recordId,
    component.connection,
    component.resource,
    component.query,
  );
  const connMatch = ctx.pageResult?.connections.find((c) => c.slot === component.connection);
  const connPending = Boolean(connMatch && connMatch.state !== "matched");
  const commentDraftKey = recordId ? `app.comment.${ctx.doc.id}.${componentId}.${recordId}` : undefined;
  const [items, setItems] = useState<CommentEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useDraft(commentDraftKey, "", {
    appId: ctx.doc.id,
    ...(ctx.company ? { company: ctx.company } : {}),
  });
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!recordId || !ctx.api || ctx.offline || connPending) return;
    setLoading(true);
    setError(null);
    try {
      const res = await ctx.api.recordComments({
        appId: ctx.appId,
        connection: component.connection,
        resource: component.resource,
        recordId,
      });
      setItems(res.items);
    } catch (err) {
      setError(cleanPlainError(err instanceof Error ? err.message : String(err), "Couldn’t load comments."));
    } finally {
      setLoading(false);
    }
  }, [component.connection, component.resource, connPending, ctx.api, ctx.appId, ctx.offline, recordId]);

  useEffect(() => {
    setItems(null);
    setError(null);
    void load();
  }, [load]);

  // Always display the person's own bound connection name, never the app author's slot label.
  const boundConnectionName = boundConnectionNameForSlot(ctx, component.connection);

  const submitComment = async (e?: FormEvent) => {
    e?.preventDefault();
    const submittedRaw = draft;
    const text = submittedRaw.trim();
    if (!text || !recordId || posting) return;
    const actionKey = appActionId({ kind: "recordComment", componentId });
    if (!actionKey) return;
    setPosting(true);
    setPostError(null);
    try {
      // Always start unconfirmed: the daemon skips the second dialog ONLY when the tool is
      // non-destructive, asks for no confirmation itself, the person's own bound connection name
      // was shown on this button, and the record is the one on this page.
      const res = await ctx.runAction({
        actionKey,
        label: "Add comment",
        anchor: `comment:${componentId}`,
        componentId,
        args: { recordId, text },
        ...(boundConnectionName ? { shownConnectionName: boundConnectionName } : {}),
        confirmHint: {
          title: `Add comment on ${component.resource} ${recordId}?`,
          message: `Posts "${text.slice(0, 120)}" to ${component.resource} #${recordId}.`,
          confirmLabel: "Add comment",
        },
      });
      if (!res) {
        // Person cancelled the confirmation sheet — keep the draft intact.
        return;
      }
      if (res.status === "dry_run") {
        return;
      }
      if (res.status === "uncertain") {
        setPostError(
          cleanPlainError(
            res.message ?? "We don't know whether your comment was posted. Refresh to check before trying again.",
          ),
        );
        return;
      }
      if (!res.ok || res.status !== "done") {
        setPostError(cleanPlainError(res.message ?? "Couldn’t post comment."));
        return;
      }
      if (commentDraftKey) clearSentDraft(commentDraftKey, submittedRaw);
      else setDraft("");
      await load();
    } catch (err) {
      // Preserve draft so the user never loses what they typed!
      setPostError(cleanPlainError(err instanceof Error ? err.message : String(err), "Couldn’t post comment."));
    } finally {
      setPosting(false);
    }
  };

  const title = component.label ?? "Comments";
  const allowAdd = component.allowAdd !== false;
  const initialPending = Boolean(recordId && ctx.api && !ctx.offline && !connPending && items === null && !error);

  return (
    <section
      aria-label={title}
      data-app-part="recordComments"
      data-part-id={componentId}
      className="flex min-h-[140px] flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-card"
    >
      <header className="flex items-center gap-2">
        <MessageSquare size={14} className="text-fg-3" aria-hidden />
        <h3 className="text-[13px] font-semibold text-fg">{title}</h3>
        {items && <span className="text-xs text-fg-3 tnum">{items.length}</span>}
        <button
          type="button"
          className="icon-btn ml-auto size-7"
          aria-label="Refresh comments"
          disabled={loading || !recordId || ctx.offline}
          onClick={() => void load()}
        >
          {loading ? <Spinner size={12} /> : <RefreshCw size={12} />}
        </button>
      </header>

      {connPending ? (
        <p className="py-4 text-center text-xs text-fg-3">Waiting for {connMatch?.name ?? component.connection}.</p>
      ) : waitingForRecord || (loading && items === null) || initialPending ? (
        <div className="flex flex-col gap-3 py-1" aria-busy="true" aria-label="Loading comments">
          {[160, 210].map((w, i) => (
            <div key={i} className="flex items-start gap-2.5">
              <SkeletonBar w={24} h={24} className="rounded-full" />
              <div className="flex flex-col gap-1.5">
                <SkeletonBar w={80} h={8} />
                <SkeletonBar w={w} h={10} />
              </div>
            </div>
          ))}
        </div>
      ) : !recordId ? (
        recordErrored ? (
          <p className="py-4 text-center text-xs text-fg-3">Comments aren’t available until this record loads.</p>
        ) : (
          <p className="py-4 text-center text-xs text-fg-3">Open a record to see comments.</p>
        )
      ) : ctx.offline && items === null ? (
        <p className="py-4 text-center text-xs text-fg-3">You’re offline — reconnect to load comments.</p>
      ) : error && items === null ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-bad-soft/60 px-3 py-2 text-xs text-fg">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" className="btn h-6 px-2 text-2xs" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : (
        <>
          {!items || items.length === 0 ? (
            <p className="py-3 text-center text-xs text-fg-3">
              {component.emptyText ?? "No comments yet."}
            </p>
          ) : (
            <ul className={cx("flex flex-col gap-3 transition-opacity", loading && "opacity-60")}>
              {items.map((c) => {
                const dt = formatDateTimeHuman(c.at, ctx.now);
                return (
                  <li key={c.id} className="flex items-start gap-2.5 text-xs">
                    <span
                      aria-hidden
                      className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-active text-[10px] font-semibold text-fg-2"
                    >
                      {initialsOf(c.by)}
                    </span>
                    <div className="min-w-0 flex-1 rounded-lg bg-field px-3 py-2 shadow-[inset_0_0_0_1px_var(--c-line)]">
                      <div className="flex items-baseline gap-2">
                        <span className="font-medium text-fg">{stripBidiControls(c.by)}</span>
                        <time dateTime={c.at} title={dt?.full} className="ml-auto text-[10.5px] text-fg-3 tnum">
                          {formatFreshness(c.at, ctx.now)}
                        </time>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-fg-2 selectable">
                        {stripBidiControls(c.text)}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {allowAdd && (
            <form onSubmit={(e) => void submitComment(e)} className="flex flex-col gap-2 border-t border-line pt-3">
              <div className="flex items-end gap-2">
                <textarea
                  rows={2}
                  aria-label="Add a comment"
                  placeholder="Write a comment…"
                  className="field min-h-[56px] flex-1 py-1.5 text-xs"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void submitComment();
                    }
                  }}
                />
                <button
                  type="submit"
                  className="btn btn-primary h-8 shrink-0 px-3 text-xs"
                  disabled={!draft.trim() || posting}
                >
                  {posting ? <Spinner size={12} /> : <Send size={12} aria-hidden />}
                  {boundConnectionName ? `Send comment to ${boundConnectionName}` : "Send comment"}
                </button>
              </div>
              {postError && (
                <p role="alert" className="text-xs font-medium text-bad">
                  {postError}
                </p>
              )}
            </form>
          )}
        </>
      )}
    </section>
  );
}
