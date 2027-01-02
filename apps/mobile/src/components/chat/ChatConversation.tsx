import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator, FlatList, Platform, Pressable, Text, TextInput, View,
  type NativeScrollEvent, type NativeSyntheticEvent,
} from "react-native";
import { useRouter, type Href } from "expo-router";
import {
  callsInTheWay, NOBODY, runningCommands, timeline, toolCallName, whoWaits,
  type AgentRun, type ChatUi, type LiveMessage, type MessageDelivery, type MessageId, type RunOn, type ThreadId, type ThreadMessage,
} from "@helm/protocol";
import { AttachSheet, RunOnSheet } from "../ComposerSheets";
import { Banner, Button, EmptyState, useUi } from "../ui";
import { canUseFiles } from "../../lib/device-files";
import { useDraft } from "../../lib/drafts";
import {
  chats, chatSync, errorText, outbox, streamStore,
  useActiveRuns, useHelm, useOutbox, usePendingSecrets, usePodNames, useRunPause, useThreadList, useThreadLive, useThreadRunOn,
} from "../../lib/helm";
import type { LocalFile, OutboxEntry } from "../../lib/outbox";
import { resolveMobilePodLabel } from "../../lib/stream-store";
import { useThemeColors } from "../../lib/theme";
import { mergeMessages, mergeRuns, messageDetails, messagePage, runPage } from "../../lib/tool-preview";
import { ActiveRunBar } from "./ActiveRunBar";
import { BackgroundWork } from "./BackgroundWork";
import { VoiceComposer } from "./Composer";
import { appendDraftFromView } from "./sandbox-gate";
import { PinnedSecretsDock } from "./SecretRequestCard";
import { TranscriptRowView, type TranscriptItem, type TranscriptRowCallbacks } from "./Transcript";

function retryLabel(entry: OutboxEntry, online: boolean): string | undefined {
  if (entry.state === "failed") return "Retry";
  if (entry.state === "sending" || !online || !entry.triedPodUrl) return undefined;
  return outbox.mayBeElsewhere(entry) ? "Send anyway" : "Send now";
}

function mergeUiRecords(stored: readonly ChatUi[], live: readonly ChatUi[]): ChatUi[] {
  if (!live.length) return stored as ChatUi[];
  if (!stored.length) return live as ChatUi[];
  const byId = new Map<string, ChatUi>();
  for (const ui of stored) byId.set(ui.id, ui);
  for (const ui of live) byId.set(ui.id, ui);
  return [...byId.values()];
}

const EMPTY_THREADS: never[] = [];

/**
 * Unified mobile conversation view backed by `packages/protocol/src/chat-view.ts` (`timeline`).
 * - Borderless editorial prose for agents, soft tinted bubbles for owner
 * - Real GFM Markdown (tables, tasks, strike, images, helm:// links)
 * - Collapsed step groups with repeat folding (`×N`)
 * - Context & citation chips, inline UI parts (`UiPart`), moved/missed/failed/waiting/usage notes
 * - Active background work & pending questions pinned above the composer (outside FlatList)
 * - Non-inverted chronological `FlatList` (nothing upside down) with zero re-parsing of history per streamed word
 * - "Send now" and "Wait" delivery choice while a turn is running
 */
export function ThreadConversation({
  threadId,
  roleName,
  topContent,
  readOnly = false,
}: {
  threadId: ThreadId;
  roleName?: string;
  /** Rendered above the oldest message (scrolls with the history). */
  topContent?: ReactNode;
  /** Archived threads can be read but not posted to. */
  readOnly?: boolean;
}) {
  const router = useRouter();
  const c = useThemeColors();
  const s = useUi();
  const { pod, connection, pods } = useHelm();
  const podNamesById = usePodNames();
  const pauseFor = useRunPause();
  const machineLabelFor = useCallback((podId?: string) => resolveMobilePodLabel(podId, podNamesById, pods), [podNamesById, pods]);
  const online = connection.state === "online";
  const threadLive = useThreadLive(threadId);
  const allActiveThreads = useThreadList("active").items ?? EMPTY_THREADS;
  const activeRunsMap = useActiveRuns();
  const allPendingSecrets = usePendingSecrets();
  const entries = useOutbox();

  const [messages, setMessages] = useState<ThreadMessage[]>(() => chats.messages(threadId));
  const [cursor, setCursor] = useState<string>();
  const [runs, setRuns] = useState<AgentRun[]>(() => chats.threadRuns(threadId));
  const [runsCursor, setRunsCursor] = useState<string>();
  const [storedUis, setStoredUis] = useState<ChatUi[]>(() => chats.uis(threadId));
  const [loaded, setLoaded] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string>();
  const [draft, setDraft, clearComposerDraft] = useDraft(`composer:thread:${threadId}`, "");
  const [draftNote, setDraftNote] = useState<string>();
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [delivery, setDelivery] = useState<MessageDelivery>("steer");
  const [choice, setChoice] = useState<RunOn | null>();
  const [sheet, setSheet] = useState<"attach" | "runOn">();
  const threadRunOn = useThreadRunOn(threadId);
  const pendingEntry = entries.findLast(
    (entry) => entry.threadId === threadId && entry.state !== "failed" && (entry.runOn !== undefined || entry.pinnedPodId !== undefined),
  );
  const pendingRunOn: RunOn | null | undefined = pendingEntry
    ? (pendingEntry.runOn !== undefined ? pendingEntry.runOn : pendingEntry.pinnedPodId ? { podId: pendingEntry.pinnedPodId, only: true } : null)
    : undefined;
  const chosen = choice !== undefined ? choice : pendingRunOn;
  const runOn: RunOn | undefined = (chosen === undefined ? threadRunOn : chosen) ?? undefined;

  const [cancelling, setCancelling] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [dismissedRunId, setDismissedRunId] = useState<string>();
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  const listRef = useRef<FlatList<TranscriptItem>>(null);
  const composerInputRef = useRef<TextInput>(null);
  const nearBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const pagedOlder = useRef(false);
  const pagedOlderRuns = useRef(false);
  const latest = useRef({ draft, files, delivery });
  latest.current = { draft, files, delivery };
  const detailLoads = useRef(new Map<string, Promise<void>>());

  useEffect(() => {
    setMessages(chats.messages(threadId));
    setCursor(undefined);
    setRuns(chats.threadRuns(threadId));
    setRunsCursor(undefined);
    setStoredUis(chats.uis(threadId));
    setLoaded(false);
    pagedOlder.current = false;
    pagedOlderRuns.current = false;
    didInitialScrollRef.current = false;
    nearBottomRef.current = true;
    setShowJumpLatest(false);
    setDraftNote(undefined);
    setFiles([]);
    setDelivery("steer");
    setChoice(undefined);
    setError(undefined);
    setDismissedRunId(undefined);
  }, [threadId]);

  useEffect(() => {
    if (!online) return;
    let active = true;
    void pod.rpc("threads.messages", messagePage(threadId)).then((page) => {
      chats.savePage(threadId, page.items);
      if (!active) return;
      setMessages((current) => mergeMessages(current, page.items));
      if (!pagedOlder.current) setCursor(page.nextCursor);
      setLoaded(true);
    }).catch((failure) => { if (active) setError(errorText(failure)); });
    void pod.rpc("runs.list", runPage(threadId)).then((page) => {
      chats.saveRuns(page.items);
      if (!active) return;
      setRuns((current) => mergeRuns(current, page.items));
      if (!pagedOlderRuns.current) setRunsCursor(page.nextCursor);
    }).catch(() => undefined);
    void pod.callSystem("chats.uis", { threadId, includePayloads: true }).then((result) => {
      chats.saveUis(result.items);
      if (!active) return;
      setStoredUis(result.items);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [connection.revision, connection.streaming, online, pod, threadId]);

  useEffect(() => chatSync.onMessages((arrived) => {
    const here = arrived.filter((message) => message.threadId === threadId);
    if (here.length) setMessages((current) => mergeMessages(current, here));
  }), [threadId]);

  useEffect(() => pod.onEvent((event) => {
    if ((event.type === "run.started" || event.type === "run.updated" || event.type === "run.finished") && event.run.threadId === threadId) {
      setRuns((current) => {
        const prev = current.find((run) => run.id === event.run.id);
        if (prev && prev.status === event.run.status && prev.summary === event.run.summary && prev.podId === event.run.podId) return current;
        return mergeRuns(current, [event.run]);
      });
    }
  }), [pod, threadId]);

  const newestId = messages[0]?.id;
  useEffect(() => {
    if (!online) return;
    const timer = setTimeout(() => void pod.rpc("threads.markRead", { threadId }).catch(() => undefined), 400);
    return () => clearTimeout(timer);
  }, [online, newestId, pod, threadId]);

  const { live: liveStream, activeRun, queuedRuns, lastRun } = threadLive;

  // Reset delivery back to "steer" when idle.
  useEffect(() => {
    if (!activeRun && delivery !== "steer") setDelivery("steer");
  }, [activeRun, delivery]);

  const loadOlder = useCallback(async () => {
    if (!cursor || loadingOlder || !online) return;
    setLoadingOlder(true);
    try {
      const [page, olderRuns] = await Promise.all([
        pod.rpc("threads.messages", messagePage(threadId, cursor)),
        runsCursor ? pod.rpc("runs.list", runPage(threadId, runsCursor)).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      pagedOlder.current = true;
      setMessages((current) => mergeMessages(current, page.items));
      setCursor(page.nextCursor);
      if (olderRuns) {
        chats.saveRuns(olderRuns.items);
        pagedOlderRuns.current = true;
        setRuns((current) => mergeRuns(current, olderRuns.items));
        setRunsCursor(olderRuns.nextCursor);
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoadingOlder(false);
    }
  }, [cursor, loadingOlder, online, pod, runsCursor, threadId]);

  const loadDetails = useCallback((messageId: MessageId) => {
    const loads = detailLoads.current;
    const load = loads.get(messageId) ?? pod.rpc("threads.message", messageDetails(threadId, messageId)).then(({ message }) => {
      setMessages((current) => current.some((known) => known.id === messageId) ? mergeMessages(current, [message]) : current);
    }).finally(() => loads.delete(messageId));
    loads.set(messageId, load);
    return load;
  }, [pod, threadId]);

  function send() {
    const { draft: text, files: attached, delivery: mode } = latest.current;
    const content = text.trim();
    if ((!content && !attached.length) || readOnly) return;
    try {
      outbox.send({
        threadId,
        content,
        files: attached,
        ...(choice !== undefined && { runOn: choice }),
        ...(activeRun && { delivery: mode }),
      });
      latest.current = { draft: "", files: [], delivery: "steer" };
      clearComposerDraft();
      setDraftNote(undefined);
      setFiles([]);
      setChoice(undefined);
      setError(undefined);
      nearBottomRef.current = true;
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function cancelRun() {
    const run = threadLive.activeRun;
    if (!run || cancelling) return;
    setCancelling(true);
    try { await streamStore.cancelRun(run.id); } catch (failure) { setError(errorText(failure)); } finally { setCancelling(false); }
  }

  async function continueRun() {
    const run = threadLive.activeRun;
    if (!run || continuing) return;
    setContinuing(true);
    try { await streamStore.continueRunHere(run.id); } catch (failure) { setError(errorText(failure)); } finally { setContinuing(false); }
  }

  const retry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    setError(undefined);
    try { await streamStore.retryThread(threadId); } catch (failure) { setError(errorText(failure)); } finally { setRetrying(false); }
  }, [retrying, threadId]);

  const runMissed = useCallback(async (run: AgentRun) => {
    if (retrying) return;
    setRetrying(true);
    setError(undefined);
    try {
      if (run.triggerId) {
        await pod.callSystem("triggers.runNow", { id: run.triggerId });
      } else {
        await streamStore.retryThread(threadId);
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setRetrying(false);
    }
  }, [pod, retrying, threadId]);

  const commandsRunning = runningCommands(liveStream?.toolCalls ?? []).length > 0;
  const waits = useMemo(() => {
    if (activeRun?.status !== "running" || !queuedRuns?.length || !liveStream || liveStream.runId !== activeRun.id) return undefined;
    const who = whoWaits(queuedRuns, threadId, messages);
    const what = who && callsInTheWay(liveStream.toolCalls).map(toolCallName).join(", ");
    return who && what ? { who, what } : undefined;
  }, [activeRun, liveStream, messages, queuedRuns, threadId]);

  // Keep references stable during streaming so `timeline()` hits its WeakMap history cache on every delta!
  const knownRuns = useMemo(
    () => mergeRuns(runs, [lastRun, activeRun, ...(queuedRuns ?? [])].filter((run): run is AgentRun => Boolean(run))),
    [activeRun, lastRun, queuedRuns, runs],
  );
  const allRunsForHandoffs = useMemo(
    () => mergeRuns(knownRuns, Object.values(activeRunsMap)),
    [activeRunsMap, knownRuns],
  );
  const childHandoffs = useMemo(
    () => allActiveThreads.filter((t) => t.parentThreadId === threadId && Boolean(t.handoff)),
    [allActiveThreads, threadId],
  );
  const mergedUis = useMemo(
    () => mergeUiRecords(storedUis, threadLive.uis),
    [storedUis, threadLive.uis],
  );
  const liveList = useMemo<LiveMessage[] | undefined>(() => {
    if (!liveStream || messages.some((message) => message.id === liveStream.messageId)) return undefined;
    return [{
      threadId,
      runId: liveStream.runId as LiveMessage["runId"],
      messageId: liveStream.messageId as MessageId,
      text: liveStream.text,
      tools: liveStream.tools,
      ...(liveStream.order?.length && { order: liveStream.order }),
      ...(liveStream.uis?.length && { uis: liveStream.uis }),
    }];
  }, [liveStream, messages, threadId]);

  const timelineRows = useMemo(
    () => timeline({
      threadId,
      messages,
      runs: allRunsForHandoffs,
      live: liveList,
      uis: mergedUis,
      handoffs: childHandoffs,
      secretRequests: allPendingSecrets,
      moved: threadLive.moved,
      hasOlder: Boolean(cursor),
    }),
    [allPendingSecrets, allRunsForHandoffs, childHandoffs, cursor, liveList, mergedUis, messages, threadId, threadLive.moved],
  );

  const threadOutbox = useMemo(
    () => entries.filter((entry) => entry.threadId === threadId && !messages.some((message) => message.id === entry.id)),
    [entries, messages, threadId],
  );

  const rows = useMemo<TranscriptItem[]>(() => {
    if (!threadOutbox.length) return timelineRows;
    return [
      ...timelineRows,
      ...threadOutbox.map((entry): TranscriptItem => ({ kind: "unsent", key: `unsent:${entry.id}`, entry })),
    ];
  }, [threadOutbox, timelineRows]);

  const scrollToBottom = useCallback((animated: boolean) => {
    listRef.current?.scrollToEnd({ animated });
    nearBottomRef.current = true;
    setShowJumpLatest(false);
  }, []);

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
    const distance = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    const near = distance <= 96;
    nearBottomRef.current = near;
    setShowJumpLatest(!near && rows.length > 4);
  }, [rows.length]);

  const handleContentSizeChange = useCallback(() => {
    if (rows.length === 0) return;
    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      listRef.current?.scrollToEnd({ animated: false });
      return;
    }
    if (nearBottomRef.current) {
      listRef.current?.scrollToEnd({ animated: false });
    }
  }, [rows.length]);

  const openThread = useCallback((targetId: ThreadId) => {
    router.push(`/thread/${targetId}` as Href);
  }, [router]);

  const jumpToMessage = useCallback((messageId: string) => {
    const index = rows.findIndex(
      (row) => (row.kind === "message" && row.message.id === messageId)
        || (row.kind === "tools" && row.group.anchorIds.includes(messageId as MessageId)),
    );
    if (index < 0) return;
    try {
      listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.3 });
    } catch {
      // Safe no-op if list measurement isn't ready yet.
    }
  }, [rows]);

  const retryLabelFor = useCallback((entry: OutboxEntry) => retryLabel(entry, online), [online]);
  const retryOutbox = useCallback((id: MessageId) => outbox.retry(id), []);
  const discardOutbox = useCallback((id: MessageId) => outbox.discard(id), []);

  const draftFromView = useCallback((text: string) => {
    const clean = text.trim();
    if (!clean || readOnly) return;
    setDraft((current) => appendDraftFromView(current, clean));
    setDraftNote("From the view above");
    setError(undefined);
    composerInputRef.current?.focus();
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [readOnly]);

  const callbacks = useMemo<TranscriptRowCallbacks>(() => ({
    roleName,
    commandsRunning,
    retrying,
    dismissedRunId,
    machineLabelFor,
    retryLabelFor,
    onLoadDetails: loadDetails,
    onRetryRun: () => void retry(),
    onRunMissed: (run) => void runMissed(run),
    onDismissRun: setDismissedRunId,
    onRetryOutbox: retryOutbox,
    onDiscardOutbox: discardOutbox,
    onOpenThread: openThread,
    onJumpToMessage: jumpToMessage,
    onDraftMessage: draftFromView,
  }), [
    commandsRunning, discardOutbox, dismissedRunId, draftFromView, jumpToMessage, loadDetails,
    machineLabelFor, openThread, retry, retryLabelFor, retryOutbox, retrying, roleName, runMissed,
  ]);

  const renderItem = useCallback(
    ({ item }: { item: TranscriptItem }) => <TranscriptRowView item={item} callbacks={callbacks} />,
    [callbacks],
  );

  const keyExtractor = useCallback((row: TranscriptItem) => row.key, []);

  const topOfHistory = (
    <View style={{ gap: 12, paddingBottom: 8 }}>
      {topContent}
      {cursor ? (
        <View style={{ alignItems: "center" }}>
          <Button
            label={loadingOlder ? "Loading…" : "Load older messages"}
            size="sm"
            loading={loadingOlder}
            disabled={!online}
            onPress={() => void loadOlder()}
          />
        </View>
      ) : loaded && messages.length > 0 ? (
        <Text style={[s.muted, { textAlign: "center", fontSize: 12 }]}>Beginning of conversation</Text>
      ) : null}
    </View>
  );

  const activePause = activeRun ? pauseFor(activeRun) : undefined;
  const composerPlaceholder = activeRun && !activePause && !readOnly
    ? delivery === "followup"
      ? "Wait until this turn finishes…"
      : commandsRunning
        ? "Message Helm… commands go on"
        : "Steer Helm…"
    : commandsRunning
      ? "Message Helm… commands go on"
      : readOnly
        ? "This chat is archived"
        : "Message Helm…";

  const hasDockContent = Boolean(
    childHandoffs.length > 0
    || threadLive.pendingSecrets.length > 0
    || activeRun
    || error
    || !online
    || readOnly,
  );

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flex: 1 }}>
        <FlatList
          ref={listRef}
          data={rows}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          contentContainerStyle={{
            paddingHorizontal: 14,
            paddingTop: 12,
            paddingBottom: 18,
            gap: 14,
            flexGrow: 1,
          }}
          ListHeaderComponent={topOfHistory}
          ListEmptyComponent={
            loaded || !online ? (
              <View style={{ flex: 1, justifyContent: "center" }}>
                <EmptyState
                  title={online ? "No messages yet" : "Offline"}
                  body={
                    online
                      ? `Say hello${roleName ? ` to ${roleName}` : ""} — replies stream in live.`
                      : "Messages will load when Helm reconnects."
                  }
                />
              </View>
            ) : (
              <View style={{ paddingVertical: 36, alignItems: "center" }}>
                <ActivityIndicator color={c.muted} />
              </View>
            )
          }
          onScroll={handleScroll}
          scrollEventThrottle={64}
          onContentSizeChange={handleContentSizeChange}
          onScrollToIndexFailed={() => undefined}
          initialNumToRender={16}
          maxToRenderPerBatch={12}
          windowSize={11}
          removeClippedSubviews={Platform.OS !== "web"}
        />

        {showJumpLatest ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Jump to latest messages"
            onPress={() => scrollToBottom(true)}
            style={({ pressed }) => ({
              position: "absolute",
              right: 14,
              bottom: 12,
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: c.line,
              backgroundColor: c.panel,
              opacity: pressed ? 0.72 : 0.96,
            })}
          >
            <Text style={{ color: c.text, fontSize: 12, fontWeight: "700" }}>↓ Latest</Text>
          </Pressable>
        ) : null}
      </View>

      {hasDockContent ? (
        <View style={{ paddingHorizontal: 12, paddingTop: 6, paddingBottom: 8, gap: 8 }}>
          <BackgroundWork
            parentThreadId={threadId}
            threads={allActiveThreads}
            runs={allRunsForHandoffs}
            pendingSecrets={allPendingSecrets}
            onOpenThread={openThread}
          />
          <PinnedSecretsDock
            requests={threadLive.pendingSecrets}
            roleName={roleName}
            onSubmit={(id, values) => streamStore.submitSecret(id, values)}
            onCancel={(id) => streamStore.cancelSecret(id)}
          />
          {activeRun ? (
            <ActiveRunBar
              run={activeRun}
              doing={threadLive.doing}
              pause={pauseFor(activeRun)}
              waits={waits}
              machineLabel={machineLabelFor(activeRun.podId)}
              cancelling={cancelling}
              onCancel={() => void cancelRun()}
              continuing={continuing}
              onContinue={activeRun.podId !== NOBODY ? () => void continueRun() : undefined}
            />
          ) : null}
          {error ? <Banner tone="red" title="Something went wrong" body={error} onDismiss={() => setError(undefined)} /> : null}
          {!online ? (
            <Banner
              tone="gold"
              title="Offline"
              body={connection.state === "unpaired" ? "Connect a computer to chat." : "Messages wait on this phone and are sent when Helm reconnects."}
            />
          ) : null}
          {online && readOnly ? (
            <Banner tone="neutral" title="This chat is archived" body="Unarchive it to keep talking." />
          ) : null}
        </View>
      ) : null}

      <VoiceComposer
        inputRef={composerInputRef}
        value={draft}
        onChangeText={(next) => {
          setDraft(next);
          if (!next.trim()) setDraftNote(undefined);
        }}
        draftNote={draftNote}
        onDismissDraftNote={() => setDraftNote(undefined)}
        onSend={send}
        disabled={readOnly || connection.state === "unpaired"}
        offline={!online}
        running={Boolean(activeRun) && !activePause}
        delivery={delivery}
        onDeliveryChange={setDelivery}
        placeholder={composerPlaceholder}
        files={files}
        onRemoveFile={(file) => setFiles((current) => current.filter((other) => other !== file))}
        onAttach={canUseFiles ? () => setSheet("attach") : undefined}
        runOn={runOn ? `${machineLabelFor(runOn.podId) ?? runOn.podId}${runOn.only ? "" : " (first)"}` : "Auto"}
        onRunOn={Object.keys(podNamesById).length > 1 || runOn ? () => setSheet("runOn") : undefined}
      />
      <RunOnSheet visible={sheet === "runOn"} value={runOn} onPick={setChoice} onClose={() => setSheet(undefined)} />
      <AttachSheet
        visible={sheet === "attach"}
        onFiles={(picked) => setFiles((current) => [...current, ...picked])}
        onError={setError}
        onClose={() => setSheet(undefined)}
      />
    </View>
  );
}
