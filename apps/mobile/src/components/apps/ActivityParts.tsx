import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import {
  readField,
  type AppRecordCommentsComponent, type AppRecordHistoryComponent, type ComponentId, type StudioLinkValue,
} from "@helm/protocol";
import { useDraft } from "../../lib/drafts";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, ErrorLine, Field, StatusDot, Text } from "../kit";
import { displayValue, present, shortClockTime, sourceRows, type MobileAppHost } from "./types";

function findPageGetState(
  host: MobileAppHost,
  connection: string,
  resource: string,
  preferredQueryId?: AppRecordHistoryComponent["query"],
) {
  if (preferredQueryId) return host.pageData?.sources[preferredQueryId];
  const queries = host.doc?.queries ?? {};
  const pageId = host.entry?.pageId;
  for (const [qid, q] of Object.entries(queries)) {
    if (q.pageId === pageId && q.kind === "get" && q.connection === connection && q.resource === resource) {
      return host.pageData?.sources[qid];
    }
  }
  for (const [qid, q] of Object.entries(queries)) {
    if (q.pageId === pageId && q.kind === "get") {
      return host.pageData?.sources[qid];
    }
  }
  return undefined;
}

function readParamFallback(params: Record<string, string | number> | undefined): string | undefined {
  if (!params) return undefined;
  const direct = params.id ?? params.recordId ?? params.record_id;
  if (present(direct)) return String(direct);
  const entries = Object.entries(params).filter(([, v]) => present(v));
  const idLike = entries.find(([k]) => /(?:^id$|_id$|Id$)/.test(k));
  if (idLike) return String(idLike[1]);
  if (entries.length === 1) return String(entries[0]![1]);
  return undefined;
}

function resolveRecordId(
  host: MobileAppHost,
  connection: string,
  resource: string,
  queryId: AppRecordHistoryComponent["query"],
  recordId: StudioLinkValue | undefined,
): { recordId?: string; recordErrored: boolean } {
  const pageGet = findPageGetState(host, connection, resource, queryId);
  const row = sourceRows(pageGet)?.[0];
  const recordErrored = Boolean(pageGet && pageGet.status === "error" && !row);

  if (recordId) {
    if ("const" in recordId && present(recordId.const)) return { recordId: String(recordId.const), recordErrored };
    if ("param" in recordId) {
      const p = host.params[recordId.param];
      if (present(p)) return { recordId: String(p), recordErrored };
    }
    if ("row" in recordId && row) {
      const r = readField(row, recordId.row);
      if (present(r)) return { recordId: String(r), recordErrored };
    }
  }
  const fromRow = row ? readField(row, "id") : undefined;
  if (present(fromRow)) return { recordId: String(fromRow), recordErrored };
  const fromAuto = host.entry?.auto?.recordId;
  if (present(fromAuto)) return { recordId: String(fromAuto), recordErrored };
  const fromParam = readParamFallback(host.params);
  return { ...(fromParam ? { recordId: fromParam } : {}), recordErrored };
}

/** Change history timeline of one record (`apps.recordHistory`). */
export function RecordHistoryPart({
  host,
  component,
}: {
  host: MobileAppHost;
  component: AppRecordHistoryComponent;
}) {
  const c = useThemeColors();
  const { recordId, recordErrored } = resolveRecordId(host, component.connection, component.resource, component.query, component.recordId);
  const connMatch = host.pageData?.connections.find((x) => x.slot === component.connection);
  const connPending = Boolean(connMatch && connMatch.state !== "matched");
  const effectiveConnection = connMatch?.boundConnectionId ?? component.connection;
  const [items, setItems] = useState<{ id: string; at: string; by: string; summary: string }[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    if (!recordId || host.offline || connPending) return;
    setLoading(true);
    setError(undefined);
    try {
      const list = await host.loadRecordHistory({
        connection: effectiveConnection,
        resource: component.resource,
        recordId,
      });
      setItems(list);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : component.errorText ?? "Couldn't load history.");
    } finally {
      setLoading(false);
    }
  }, [component.errorText, component.resource, connPending, effectiveConnection, host, recordId]);

  useEffect(() => {
    setItems(undefined);
    setError(undefined);
    void load();
  }, [load]);

  const title = component.label ?? "History";

  return (
    <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
      <View style={styles.spread}>
        <Text variant="row" weight="semibold">{title}</Text>
        {!host.offline && recordId ? (
          <Button size="sm" tone="ghost" label="Refresh" loading={loading} onPress={() => void load()} />
        ) : null}
      </View>

      {connPending ? (
        <Text variant="meta" tone="muted">Waiting for {connMatch?.name ?? component.connection}.</Text>
      ) : !recordId ? (
        host.loading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={c.subtle} />
            <Text variant="meta" tone="muted">Loading history…</Text>
          </View>
        ) : recordErrored ? (
          <Text variant="meta" tone="muted">History isn&apos;t available until this record loads.</Text>
        ) : (
          <Text variant="meta" tone="muted">Open a record to see its history.</Text>
        )
      ) : null}

      {recordId && host.offline && !items ? (
        <Text variant="meta" tone="muted">You&apos;re offline. History loads when your computer reconnects.</Text>
      ) : null}

      {error ? (
        <ErrorLine error={error} onRetry={!host.offline ? () => void load() : undefined} />
      ) : null}

      {loading && !items ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={c.subtle} />
          <Text variant="meta" tone="muted">Loading history…</Text>
        </View>
      ) : items && items.length === 0 ? (
        <Text variant="meta" tone="muted">{component.emptyText ?? "Changes to this record will appear here."}</Text>
      ) : items ? (
        <View style={styles.list}>
          {items.map((entry, idx) => (
            <View
              key={entry.id || idx}
              style={[
                styles.entryRow,
                idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, paddingTop: space.sm } : null,
              ]}
            >
              <View style={styles.dotCol}>
                <StatusDot tone="accent" size={7} />
              </View>
              <View style={styles.entryBody}>
                <Text variant="body">{entry.summary}</Text>
                <Text variant="caption" tone="muted">
                  {entry.by} · {shortClockTime(entry.at)}
                </Text>
              </View>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function boundConnectionNameForSlot(host: MobileAppHost, slot: string): string | undefined {
  const match = host.pageData?.connections?.find((c) => c.slot === slot);
  if (!match || match.state !== "matched" || !match.boundConnectionId) return undefined;
  const bound = match.candidates.find((c) => c.id === match.boundConnectionId);
  return bound?.name?.trim() || match.boundConnectionId;
}

/** Comments thread on one record (`apps.recordComments` read + confirmed `apps.action` write). */
export function RecordCommentsPart({
  host,
  cid,
  component,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  component: AppRecordCommentsComponent;
}) {
  const c = useThemeColors();
  const { recordId, recordErrored } = resolveRecordId(host, component.connection, component.resource, component.query, component.recordId);
  const connMatch = host.pageData?.connections.find((x) => x.slot === component.connection);
  const connPending = Boolean(connMatch && connMatch.state !== "matched");
  const effectiveConnection = connMatch?.boundConnectionId ?? component.connection;
  const [items, setItems] = useState<{ id: string; at: string; by: string; text: string }[]>();
  const [draft, setDraft, clearCommentDraft] = useDraft(
    recordId ? `app.comment.${host.appId}.${component.resource}.${recordId}` : undefined,
    "",
    { appId: host.appId, ...(host.company ? { company: host.company } : {}) },
  );
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const boundConnectionName = boundConnectionNameForSlot(host, component.connection);

  const load = useCallback(async () => {
    if (!recordId || host.offline || connPending) return;
    setLoading(true);
    setError(undefined);
    try {
      const list = await host.loadRecordComments({
        connection: effectiveConnection,
        resource: component.resource,
        recordId,
      });
      setItems(list);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : component.errorText ?? "Couldn't load comments.");
    } finally {
      setLoading(false);
    }
  }, [component.errorText, component.resource, connPending, effectiveConnection, host, recordId]);

  useEffect(() => {
    setItems(undefined);
    setError(undefined);
    void load();
  }, [load]);

  async function postComment() {
    const text = draft.trim();
    if (!text || !recordId || host.offline || sending || !host.postRecordComment) return;
    setSending(true);
    setError(undefined);
    try {
      const res = await host.postRecordComment({
        componentId: cid,
        recordId,
        text,
        ...(boundConnectionName ? { shownConnectionName: boundConnectionName } : {}),
      });
      if (res.status === "uncertain") {
        setError(res.message ?? "We don't know whether your comment was posted. Refresh to check before trying again.");
        return;
      }
      if (!res.ok || res.status !== "done") {
        if (res.message) setError(res.message);
        return;
      }
      clearCommentDraft();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't post comment.");
    } finally {
      setSending(false);
    }
  }

  const title = component.label ?? "Comments";
  const canAdd = component.allowAdd !== false;

  return (
    <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
      <View style={styles.spread}>
        <Text variant="row" weight="semibold">{title}</Text>
        {items ? <Text variant="meta" tone="muted" tabular>{items.length}</Text> : null}
      </View>

      {error ? <ErrorLine error={error} /> : null}

      {connPending ? (
        <Text variant="meta" tone="muted">Waiting for {connMatch?.name ?? component.connection}.</Text>
      ) : !recordId ? (
        host.loading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={c.subtle} />
            <Text variant="meta" tone="muted">Loading comments…</Text>
          </View>
        ) : recordErrored ? (
          <Text variant="meta" tone="muted">Comments aren&apos;t available until this record loads.</Text>
        ) : (
          <Text variant="meta" tone="muted">Open a record to see comments.</Text>
        )
      ) : loading && !items ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={c.subtle} />
          <Text variant="meta" tone="muted">Loading comments…</Text>
        </View>
      ) : items && items.length === 0 ? (
        <Text variant="meta" tone="muted">{component.emptyText ?? "No comments yet."}</Text>
      ) : items ? (
        <View style={styles.list}>
          {items.map((comment, idx) => (
            <View
              key={comment.id || idx}
              style={[
                styles.commentItem,
                idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, paddingTop: space.sm } : null,
              ]}
            >
              <View style={styles.spread}>
                <Text variant="meta" weight="semibold">{comment.by}</Text>
                <Text variant="caption" tone="subtle">{shortClockTime(comment.at)}</Text>
              </View>
              <Text variant="body">{displayValue(comment.text)}</Text>
            </View>
          ))}
        </View>
      ) : host.offline ? (
        <Text variant="meta" tone="muted">You&apos;re offline. Comments load when your computer reconnects.</Text>
      ) : null}

      {canAdd && recordId ? (
        <View style={[styles.composer, { borderTopColor: c.line }]}>
          <Field
            value={draft}
            onChangeText={setDraft}
            placeholder={host.offline ? "Offline — can't post comments right now" : "Write a comment…"}
            editable={!host.offline && !sending}
            multiline
            accessibilityLabel="Add comment"
            inputContainerStyle={{ backgroundColor: c.canvas }}
          />
          <View style={styles.endRow}>
            <Button
              size="sm"
              tone="primary"
              label={boundConnectionName ? `Send comment to ${boundConnectionName}` : "Send comment"}
              loading={sending}
              disabled={host.offline || !draft.trim()}
              onPress={() => void postComment()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  surface: {
    padding: space.gutter,
    gap: space.md,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  list: {
    gap: space.sm,
  },
  entryRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
  },
  dotCol: {
    paddingTop: 7,
  },
  entryBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  commentItem: {
    gap: 3,
  },
  composer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.md,
    gap: space.sm,
  },
  endRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
});
