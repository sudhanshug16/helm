import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, FlatList, Platform, Text, View } from "react-native";
import { PendingId, type MessageId, type ThreadId, type ThreadMessage } from "@helm/protocol";
import {
  ActiveRunBar, LiveMessageBubble, MessageBubble, RunFailedBanner, SecretRequestCard, VoiceComposer,
} from "./ThreadPrimitives";
import { Banner, Button, EmptyState, useUi } from "./ui";
import { errorText, streamStore, useHelm, usePodNames, useThreadLive } from "../lib/helm";
import { resolveMobilePodLabel, type LiveStream } from "../lib/stream-store";
import { useThemeColors } from "../lib/theme";
import { mergeMessages, messageDetails, messagePage } from "../lib/tool-preview";

type Row = { kind: "live"; key: string; live: LiveStream } | { kind: "message"; key: string; message: ThreadMessage };

/**
 * Live conversation for one thread on the canonical agent runtime: paged history (`threads.messages`),
 * streaming bubble + live tool calls, run status with Stop (`runs.cancel`), Retry (`run.dispatch`),
 * inline secret cards and a voice composer that posts with `threads.send({ wake: true })`.
 * Shared by the Chat thread screen and the Task Detail thread tab.
 */
export function ThreadConversation({ threadId, roleName, topContent, readOnly = false }: {
  threadId: ThreadId;
  roleName?: string;
  /** Rendered above the oldest message (scrolls with the history). */
  topContent?: ReactNode;
  /** Archived threads can be read but not posted to. */
  readOnly?: boolean;
}) {
  const c = useThemeColors();
  const s = useUi();
  const { pod, connection, pods } = useHelm();
  const podNamesById = usePodNames();
  const machineLabelFor = useCallback((podId?: string) => resolveMobilePodLabel(podId, podNamesById, pods), [podNamesById, pods]);
  const live = connection.state === "online";
  const threadLive = useThreadLive(threadId);
  const initial = pod.cached("threads.messages", messagePage(threadId));
  const [messages, setMessages] = useState<ThreadMessage[]>(() => initial?.items ?? []);
  const [cursor, setCursor] = useState<string | undefined>(initial?.nextCursor);
  const [loaded, setLoaded] = useState(Boolean(initial));
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string>();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [dismissedRunId, setDismissedRunId] = useState<string>();
  const pagedOlder = useRef(false);
  const posting = useRef(false);
  const [pendingSend] = useState(() => new PendingId("message"));
  const detailLoads = useRef(new Map<string, Promise<void>>());

  useEffect(() => {
    const cached = pod.cached("threads.messages", messagePage(threadId));
    setMessages(cached?.items ?? []);
    setCursor(cached?.nextCursor);
    setLoaded(Boolean(cached));
    pagedOlder.current = false;
    setDraft("");
    pendingSend.clear();
    setError(undefined);
  }, [pendingSend, pod, threadId]);

  useEffect(() => {
    if (!live) return;
    let active = true;
    void pod.rpc("threads.messages", messagePage(threadId)).then((page) => {
      if (!active) return;
      setMessages((current) => mergeMessages(current, page.items));
      if (!pagedOlder.current) setCursor(page.nextCursor);
      setLoaded(true);
    }).catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [connection.revision, connection.streaming, live, pod, threadId]);

  useEffect(() => pod.onEvent((event) => {
    if (event.type === "message.created" && event.message.threadId === threadId) {
      const message = event.message;
      setMessages((current) => mergeMessages(current, [message]));
    }
  }), [pod, threadId]);

  const newestId = messages[0]?.id;
  useEffect(() => {
    if (!live) return;
    const timer = setTimeout(() => void pod.rpc("threads.markRead", { threadId }).catch(() => undefined), 400);
    return () => clearTimeout(timer);
  }, [live, newestId, pod, threadId]);

  const loadOlder = useCallback(async () => {
    if (!cursor || loadingOlder || !live) return;
    setLoadingOlder(true);
    try {
      const page = await pod.rpc("threads.messages", messagePage(threadId, cursor));
      pagedOlder.current = true;
      setMessages((current) => mergeMessages(current, page.items));
      setCursor(page.nextCursor);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoadingOlder(false);
    }
  }, [cursor, live, loadingOlder, pod, threadId]);

  /** Loads the tool values the page left out of one message. Rows opened meanwhile share the request. */
  const loadDetails = useCallback((messageId: MessageId) => {
    const loads = detailLoads.current;
    const load = loads.get(messageId) ?? pod.rpc("threads.message", messageDetails(threadId, messageId)).then(({ message }) => {
      // Not `mergeMessages` alone: the chat may have changed, and must not gain another chat's message.
      setMessages((current) => current.some((known) => known.id === messageId) ? mergeMessages(current, [message]) : current);
    }).finally(() => loads.delete(messageId));
    loads.set(messageId, load);
    return load;
  }, [pod, threadId]);

  function editDraft(text: string) {
    // Thrown away: the same words typed later are another message.
    if (!text.trim()) pendingSend.clear();
    setDraft(text);
  }

  async function send() {
    const content = draft.trim();
    // The ref also stops a second tap that lands before `sending` is on screen.
    if (!content || posting.current || !live || readOnly) return;
    posting.current = true;
    setSending(true);
    setError(undefined);
    try {
      const messageId = pendingSend.for(threadId, content);
      const message = await pod.sendMessage({ threadId, messageId, content, wake: true });
      pendingSend.clear(messageId);
      setMessages((current) => mergeMessages(current, [message]));
      setDraft("");
      streamStore.scheduleRefresh();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      posting.current = false;
      setSending(false);
    }
  }

  async function cancelRun() {
    const run = threadLive.activeRun;
    if (!run || cancelling) return;
    setCancelling(true);
    try { await streamStore.cancelRun(run.id); } catch (failure) { setError(errorText(failure)); } finally { setCancelling(false); }
  }

  async function retry() {
    if (retrying) return;
    setRetrying(true);
    setError(undefined);
    try { await streamStore.retryThread(threadId); } catch (failure) { setError(errorText(failure)); } finally { setRetrying(false); }
  }

  const liveStream = threadLive.live;
  const rows = useMemo<Row[]>(() => {
    const list: Row[] = messages.map((message) => ({ kind: "message", key: message.id, message }));
    if (liveStream && !messages.some((message) => message.id === liveStream.messageId)) {
      list.unshift({ kind: "live", key: `live-${liveStream.messageId}`, live: liveStream });
    }
    return list;
  }, [liveStream, messages]);

  const activeRun = threadLive.activeRun;
  const lastRun = threadLive.lastRun;
  const failedRun = !activeRun && lastRun?.status === "failed" && lastRun.id !== dismissedRunId ? lastRun : undefined;

  const bottomOfHistory = threadLive.pendingSecrets.length > 0 ? (
    <View style={{ gap: 10, paddingTop: 6 }}>
      {threadLive.pendingSecrets.map((request) => (
        <SecretRequestCard
          key={request.id} request={request}
          onSubmit={(values) => streamStore.submitSecret(request.id, values)}
          onCancel={() => streamStore.cancelSecret(request.id)}
        />
      ))}
    </View>
  ) : null;

  const topOfHistory = (
    <View style={{ gap: 12, paddingBottom: 8 }}>
      {topContent}
      {cursor ? (
        <View style={{ alignItems: "center" }}>
          <Button label={loadingOlder ? "Loading…" : "Load older messages"} size="sm" loading={loadingOlder} disabled={!live} onPress={() => void loadOlder()} />
        </View>
      ) : loaded && messages.length > 0 ? (
        <Text style={[s.muted, { textAlign: "center", fontSize: 12 }]}>Beginning of conversation</Text>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        inverted
        data={rows}
        keyExtractor={(row) => row.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        contentContainerStyle={{ paddingHorizontal: 14, paddingVertical: 12, gap: 14 }}
        ListHeaderComponent={bottomOfHistory}
        ListFooterComponent={topOfHistory}
        ListEmptyComponent={
          loaded || !live
            ? <EmptyState title={live ? "No messages yet" : "Offline"} body={live ? `Say hello${roleName ? ` to ${roleName}` : ""} — replies stream in live.` : "Messages will load when the pod reconnects."} />
            : <View style={{ paddingVertical: 32, alignItems: "center" }}><ActivityIndicator color={c.muted} /></View>
        }
        renderItem={({ item }) => item.kind === "live"
          ? <LiveMessageBubble live={item.live} roleName={roleName} />
          : <MessageBubble message={item.message} roleName={item.message.authorType === "agent" ? roleName : undefined}
              machineLabel={machineLabelFor(item.message.podId)} onLoadDetails={loadDetails} />}
        initialNumToRender={16}
        windowSize={11}
      />
      <View style={{ paddingHorizontal: 12, gap: 8, paddingBottom: activeRun || failedRun || error || !live || readOnly ? 8 : 0 }}>
        {activeRun && (
          <ActiveRunBar run={activeRun} activeToolName={threadLive.activeToolName} machineLabel={machineLabelFor(activeRun.podId)} cancelling={cancelling} onCancel={() => void cancelRun()} />
        )}
        {failedRun && (
          <RunFailedBanner run={failedRun} machineLabel={machineLabelFor(failedRun.podId)} retrying={retrying} onRetry={() => void retry()} onDismiss={() => setDismissedRunId(failedRun.id)} />
        )}
        {error && <Banner tone="red" title="Something went wrong" body={error} onDismiss={() => setError(undefined)} />}
        {!live && <Banner tone="gold" title="Pod offline" body={connection.state === "unpaired" ? "Pair a pod to chat." : "Your draft stays in the box. Send it once the pod reconnects."} />}
        {live && readOnly && <Banner tone="neutral" title="This chat is archived" body="Unarchive it to keep talking." />}
      </View>
      <VoiceComposer
        value={draft}
        onChangeText={editDraft}
        onSend={() => void send()}
        sending={sending}
        disabled={!live || readOnly}
        placeholder={roleName ? `Message ${roleName}` : "Message"}
      />
    </View>
  );
}
