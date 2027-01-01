import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, FlatList, Platform, Switch, Text, View } from "react-native";
import { cutShortText, runningCommands, waitingMessages, type MessageId, type RunComputer, type RunOn, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { AttachSheet } from "./ComposerSheets";
import {
  ActiveRunBar, LiveMessageBubble, MessageBubble, MessageNote, RunFailedBanner, RunMissedBanner, SecretRequestCard, UnsentMessage, VoiceComposer,
} from "./ThreadPrimitives";
import { Banner, Button, EmptyState, Feedback, ListRow, ModalSheet, StatusDot, useUi } from "./ui";
import { canUseFiles } from "../lib/device-files";
import { chats, chatSync, errorText, outbox, streamStore, useHelm, useOutbox, usePodNames, useRunWaitsFor, useThreadLive, useThreadRunOn } from "../lib/helm";
import type { LocalFile, OutboxEntry } from "../lib/outbox";
import { resolveMobilePodLabel, type LiveStream } from "../lib/stream-store";
import { useThemeColors } from "../lib/theme";
import { mergeMessages, messageDetails, messagePage } from "../lib/tool-preview";

type Row = { kind: "unsent"; key: string; entry: OutboxEntry } | { kind: "live"; key: string; live: LiveStream } | { kind: "message"; key: string; message: ThreadMessage; note?: string; waits?: boolean };

/** What the button of an unsent message does now. Offline, a waiting one can only wait. */
function retryLabel(entry: OutboxEntry, online: boolean): string | undefined {
  if (entry.state === "failed") return "Retry";
  if (entry.state === "sending" || !online || !entry.triedPodUrl) return undefined;
  return outbox.mayBeElsewhere(entry) ? "Send anyway" : "Send now";
}

/** Picks the computer this chat, task or schedule runs on, with "Only this computer" on or off. */
export function RunOnPickerSheet({ visible, value, onPick, onClose, noun = "chat" }: {
  visible: boolean; value?: RunOn; onPick: (runOn: RunOn | null) => void; onClose: () => void; noun?: "chat" | "task" | "schedule";
}) {
  const c = useThemeColors();
  const s = useUi();
  const { pod, connection, pods } = useHelm();
  const names = usePodNames();
  const live = connection.state === "online";
  const [computers, setComputers] = useState<RunComputer[]>(() => pod.cached("mesh.pods.list", {})?.computers ?? []);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible || !live) return;
    let active = true;
    void pod.rpc("mesh.pods.list", {}).then((result) => { if (active) { setComputers(result.computers); setError(undefined); } })
      .catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [connection.revision, live, pod, visible]);
  const pick = (next: RunOn | null, close = true) => { onPick(next); if (close) onClose(); };
  const mark = (chosen: boolean) => <Text style={{ color: c.accent, fontSize: 16, fontWeight: "800" }}>{chosen ? "✓" : ""}</Text>;
  const strict = value?.only ?? true;
  return (
    <ModalSheet visible={visible} onClose={onClose} title="Run on">
      <ListRow title="Auto" subtitle="Helm picks the computer, and another one goes on when it sleeps" right={mark(!value)} onPress={() => pick(null)} />
      {computers.filter(({ podId, off }) => !off || podId === value?.podId).map(({ podId, online, off }) => (
        <ListRow
          key={podId} title={resolveMobilePodLabel(podId, names, pods)!} left={<StatusDot tone={online ? "green" : "neutral"} />}
          subtitle={
            off ? "Runs no agents now. Choose another computer."
            : online ? undefined
            : strict ? `Offline. The ${noun} waits for this computer.`
            : "Offline. Another computer starts if this one is offline."
          }
          right={mark(value?.podId === podId)} onPress={() => pick({ podId, only: strict })}
        />
      ))}
      {value ? (
        <View style={[s.spread, s.divider, { paddingTop: 10 }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={s.label}>Only this computer</Text>
            <Text style={s.muted}>{value.only ? "Waits for it when it is offline." : "Starts here when online; another computer takes over if offline."}</Text>
          </View>
          <Switch
            accessibilityLabel="Only this computer" value={value.only}
            onValueChange={(only) => pick({ podId: value.podId, only }, false)}
            thumbColor={value.only ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
          />
        </View>
      ) : null}
      <Feedback text={error} error />
    </ModalSheet>
  );
}

/**
 * Live conversation for one thread on the canonical agent runtime: history from the phone's disk, then from the pod
 * (`threads.messages`), streaming bubble + live tool calls, run status with Stop (`runs.cancel`), Retry (`run.dispatch`),
 * inline secret cards and a voice composer whose messages go through the outbox, so they can be written offline.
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
  const waitsFor = useRunWaitsFor();
  const machineLabelFor = useCallback((podId?: string) => resolveMobilePodLabel(podId, podNamesById, pods), [podNamesById, pods]);
  const live = connection.state === "online";
  const threadLive = useThreadLive(threadId);
  const entries = useOutbox();
  const [messages, setMessages] = useState<ThreadMessage[]>(() => chats.messages(threadId));
  const [cursor, setCursor] = useState<string>();
  /** The pod answered: before that, older messages may exist that the phone does not have. */
  const [loaded, setLoaded] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string>();
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<LocalFile[]>([]);
  /** Where the chat runs from the next message on (`null`: wherever Helm picks), if the owner just chose. */
  const [choice, setChoice] = useState<RunOn | null>();
  const [sheet, setSheet] = useState<"attach" | "runOn">();
  const threadRunOn = useThreadRunOn(threadId);
  const pendingEntry = entries.findLast((entry) => entry.threadId === threadId && entry.state !== "failed" && (entry.runOn !== undefined || entry.pinnedPodId !== undefined));
  const pendingRunOn: RunOn | null | undefined = pendingEntry
    ? (pendingEntry.runOn !== undefined ? pendingEntry.runOn : pendingEntry.pinnedPodId ? { podId: pendingEntry.pinnedPodId, only: true } : null)
    : undefined;
  const chosen = choice !== undefined ? choice : pendingRunOn;
  const runOn: RunOn | undefined = (chosen === undefined ? threadRunOn : chosen) ?? undefined;
  const [cancelling, setCancelling] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [dismissedRunId, setDismissedRunId] = useState<string>();
  const pagedOlder = useRef(false);
  /** What Send takes. A second tap can land before the emptied field is on screen. */
  const latest = useRef({ draft, files });
  latest.current = { draft, files };
  const detailLoads = useRef(new Map<string, Promise<void>>());

  useEffect(() => {
    setMessages(chats.messages(threadId));
    setCursor(undefined);
    setLoaded(false);
    pagedOlder.current = false;
    setDraft("");
    setFiles([]);
    setChoice(undefined);
    setError(undefined);
  }, [threadId]);

  useEffect(() => {
    if (!live) return;
    let active = true;
    void pod.rpc("threads.messages", messagePage(threadId)).then((page) => {
      chats.savePage(threadId, page.items); // Shown also when the phone has no room for it.
      if (!active) return;
      setMessages((current) => mergeMessages(current, page.items));
      if (!pagedOlder.current) setCursor(page.nextCursor);
      setLoaded(true);
    }).catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [connection.revision, connection.streaming, live, pod, threadId]);

  useEffect(() => chatSync.onMessages((arrived) => {
    const here = arrived.filter((message) => message.threadId === threadId);
    if (here.length) setMessages((current) => mergeMessages(current, here));
  }), [threadId]);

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

  function send() {
    const { draft: text, files: attached } = latest.current;
    const content = text.trim();
    if ((!content && !attached.length) || readOnly) return;
    try {
      outbox.send({ threadId, content, files: attached, ...(choice !== undefined && { runOn: choice }) });
      latest.current = { draft: "", files: [] };
      setDraft("");
      setFiles([]);
      setChoice(undefined);
      setError(undefined);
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

  async function retry() {
    if (retrying) return;
    setRetrying(true);
    setError(undefined);
    try { await streamStore.retryThread(threadId); } catch (failure) { setError(errorText(failure)); } finally { setRetrying(false); }
  }

  const { live: liveStream, activeRun, queuedRuns, lastRun } = threadLive;
  const commands = runningCommands(liveStream?.toolCalls ?? []).length > 0;
  const rows = useMemo<Row[]>(() => {
    const later = waitingMessages(activeRun && queuedRuns || [], threadId);
    // A reply can be in several parts, with messages between them: the note is under the last.
    const noted = new Set<string>();
    const rows = messages.map((message, index): Row & { kind: "message" } => {
      const ends = message.authorType === "agent" && !(message.runId && noted.has(message.runId));
      if (message.runId) noted.add(message.runId);
      const note = ends ? cutShortText(message.toolCalls, lastRun?.id === message.runId ? lastRun : undefined, messages[index - 1]?.authorType === "owner") : undefined;
      return { kind: "message", key: message.id, message, ...(note && { note }) };
    });
    // Newest first: what waits for a later run stands below the reply that goes on.
    const waiting = rows.filter(({ message }) => later.has(message.id));
    if (waiting[0]) {
      waiting[0].note = commands ? "Waits while commands run" : "Waits until Helm is done";
      waiting[0].waits = waiting.some(({ message }) => message.authorType === "owner");
    }
    const list: Row[] = [...waiting, ...rows.filter(({ message }) => !later.has(message.id))];
    if (liveStream && !messages.some((message) => message.id === liveStream.messageId)) {
      list.splice(waiting.length, 0, { kind: "live", key: `live-${liveStream.messageId}`, live: liveStream });
    }
    for (const entry of entries) {
      if (entry.threadId === threadId && !messages.some((message) => message.id === entry.id)) list.unshift({ kind: "unsent", key: entry.id, entry });
    }
    return list;
  }, [activeRun, commands, entries, lastRun, liveStream, messages, queuedRuns, threadId]);

  const failedRun = !activeRun && lastRun?.status === "failed" && lastRun.id !== dismissedRunId ? lastRun : undefined;
  const missedRun = !activeRun && lastRun?.status === "skipped" && Boolean(lastRun.error?.trim()) && lastRun.id !== dismissedRunId ? lastRun : undefined;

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
        renderItem={({ item }) => item.kind === "unsent"
          ? <UnsentMessage entry={item.entry} retryLabel={retryLabel(item.entry, live)} onRetry={() => outbox.retry(item.entry.id)} onDiscard={() => outbox.discard(item.entry.id)} />
          : item.kind === "live"
          ? <LiveMessageBubble live={item.live} roleName={roleName} />
          : <View>
              <MessageBubble message={item.message} roleName={item.message.authorType === "agent" ? roleName : undefined}
                machineLabel={machineLabelFor(item.message.podId)} onLoadDetails={loadDetails} />
              {item.note ? <MessageNote text={item.note} mine={item.message.authorType !== "agent"} onSendNow={item.waits ? () => void cancelRun() : undefined} busy={cancelling} /> : null}
            </View>}
        initialNumToRender={16}
        windowSize={11}
      />
      <View style={{ paddingHorizontal: 12, gap: 8, paddingBottom: activeRun || failedRun || missedRun || error || !live || readOnly ? 8 : 0 }}>
        {activeRun && (
          <ActiveRunBar run={activeRun} doing={threadLive.doing} waitsFor={waitsFor(activeRun)} machineLabel={machineLabelFor(activeRun.podId)} cancelling={cancelling} onCancel={() => void cancelRun()} />
        )}
        {failedRun && (
          <RunFailedBanner run={failedRun} machineLabel={machineLabelFor(failedRun.podId)} retrying={retrying} onRetry={() => void retry()} onDismiss={() => setDismissedRunId(failedRun.id)} />
        )}
        {missedRun && (
          <RunMissedBanner run={missedRun} retrying={retrying} onRetry={() => void retry()} onDismiss={() => setDismissedRunId(missedRun.id)} />
        )}
        {error && <Banner tone="red" title="Something went wrong" body={error} onDismiss={() => setError(undefined)} />}
        {!live && <Banner tone="gold" title="Pod offline" body={connection.state === "unpaired" ? "Pair a pod to chat." : "Messages wait on this phone and are sent when a pod answers."} />}
        {live && readOnly && <Banner tone="neutral" title="This chat is archived" body="Unarchive it to keep talking." />}
      </View>
      <VoiceComposer
        value={draft}
        onChangeText={setDraft}
        onSend={send}
        disabled={readOnly || connection.state === "unpaired"}
        offline={!live}
        placeholder={commands ? "Message… commands go on" : roleName ? `Message ${roleName}` : "Message"}
        files={files}
        onRemoveFile={(file) => setFiles((current) => current.filter((other) => other !== file))}
        onAttach={canUseFiles ? () => setSheet("attach") : undefined}
        runOn={runOn ? `${machineLabelFor(runOn.podId) ?? runOn.podId}${runOn.only ? "" : " (first)"}` : "Auto"}
        onRunOn={Object.keys(podNamesById).length > 1 || runOn ? () => setSheet("runOn") : undefined}
      />
      <RunOnPickerSheet visible={sheet === "runOn"} value={runOn} onPick={setChoice} onClose={() => setSheet(undefined)} />
      <AttachSheet visible={sheet === "attach"} onFiles={(picked) => setFiles((current) => [...current, ...picked])} onError={setError} onClose={() => setSheet(undefined)} />
    </View>
  );
}
