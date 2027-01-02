import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Text, TextInput, View } from "react-native";
import {
  readField,
  type AppRecordCommentsComponent, type AppRecordHistoryComponent, type ComponentId, type StudioLinkValue,
} from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { useDraft } from "../../lib/drafts";
import { Banner, Button, EmptyState, Feedback, StatusDot, useUi } from "../ui";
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
  const s = useUi();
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
    <View style={[s.panel, { padding: 14, gap: 10 }]}>
      <View style={s.spread}>
        <Text style={[s.label, { fontSize: 15 }]}>{title}</Text>
        {!host.offline && recordId ? (
          <Button size="sm" tone="ghost" label="Refresh" loading={loading} onPress={() => void load()} />
        ) : null}
      </View>

      {connPending ? (
        <Text style={s.muted}>Waiting for {connMatch?.name ?? component.connection}.</Text>
      ) : !recordId ? (
        host.loading ? (
          <View style={s.row}>
            <ActivityIndicator size="small" color={c.muted} />
            <Text style={s.muted}>Loading history…</Text>
          </View>
        ) : recordErrored ? (
          <Text style={s.muted}>History isn't available until this record loads.</Text>
        ) : (
          <Text style={s.muted}>Open a record to see its history.</Text>
        )
      ) : null}

      {recordId && host.offline && !items ? (
        <Text style={s.muted}>You're offline. History loads when your computer reconnects.</Text>
      ) : null}

      {error ? (
        <Banner
          tone="red"
          title={`Couldn't load ${title.toLowerCase()}`}
          body={error}
          action={!host.offline ? <Button size="sm" label="Try again" onPress={() => void load()} /> : undefined}
        />
      ) : null}

      {loading && !items ? (
        <View style={s.row}>
          <ActivityIndicator size="small" color={c.muted} />
          <Text style={s.muted}>Loading history…</Text>
        </View>
      ) : items && items.length === 0 ? (
        <EmptyState title="No history yet" body={component.emptyText ?? "Changes to this record will appear here."} />
      ) : items ? (
        <View style={{ gap: 10 }}>
          {items.map((entry, idx) => (
            <View key={entry.id || idx} style={[{ flexDirection: "row", gap: 10, alignItems: "flex-start" }, idx > 0 ? s.divider : null]}>
              <View style={{ paddingTop: 6 }}>
                <StatusDot tone="accent" />
              </View>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.body}>{entry.summary}</Text>
                <Text style={s.muted}>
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
  const s = useUi();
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
  // Always display the person's own bound connection name, never the app author's slot label.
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
    <View style={[s.panel, { padding: 14, gap: 10 }]}>
      <View style={s.spread}>
        <Text style={[s.label, { fontSize: 15 }]}>{title}</Text>
        {items ? <Text style={s.muted}>{items.length}</Text> : null}
      </View>

      {error ? <Feedback text={error} error /> : null}

      {connPending ? (
        <Text style={s.muted}>Waiting for {connMatch?.name ?? component.connection}.</Text>
      ) : !recordId ? (
        host.loading ? (
          <View style={s.row}>
            <ActivityIndicator size="small" color={c.muted} />
            <Text style={s.muted}>Loading comments…</Text>
          </View>
        ) : recordErrored ? (
          <Text style={s.muted}>Comments aren't available until this record loads.</Text>
        ) : (
          <Text style={s.muted}>Open a record to see comments.</Text>
        )
      ) : loading && !items ? (
        <View style={s.row}>
          <ActivityIndicator size="small" color={c.muted} />
          <Text style={s.muted}>Loading comments…</Text>
        </View>
      ) : items && items.length === 0 ? (
        <Text style={s.muted}>{component.emptyText ?? "No comments yet."}</Text>
      ) : items ? (
        <View style={{ gap: 10 }}>
          {items.map((comment, idx) => (
            <View key={comment.id || idx} style={[{ gap: 3 }, idx > 0 ? s.divider : null]}>
              <View style={s.spread}>
                <Text style={s.label}>{comment.by}</Text>
                <Text style={s.muted}>{shortClockTime(comment.at)}</Text>
              </View>
              <Text style={s.body}>{displayValue(comment.text)}</Text>
            </View>
          ))}
        </View>
      ) : host.offline ? (
        <Text style={s.muted}>You're offline. Comments load when your computer reconnects.</Text>
      ) : null}

      {canAdd && recordId ? (
        <View style={[s.divider, { gap: 8 }]}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={host.offline ? "Offline — can't post comments right now" : "Write a comment…"}
            placeholderTextColor={c.muted}
            editable={!host.offline && !sending}
            multiline
            accessibilityLabel="Add comment"
            style={[s.input, { minHeight: 46 }]}
          />
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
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
