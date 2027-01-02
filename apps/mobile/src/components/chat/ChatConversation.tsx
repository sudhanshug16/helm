import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator, AppState, Platform, Pressable, StyleSheet, TextInput, View,
  type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent,
} from "react-native";
import { KeyboardAwareLegendList, useKeyboardScrollToEnd } from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import { KeyboardController, KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import Animated, { useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter, type Href } from "expo-router";
import {
  callsInTheWay, NOBODY, runningCommands, timeline, toolCallName, whoWaits,
  type AgentRun, type ChatUi, type LiveMessage, type MessageDelivery, type MessageId, type RunOn, type ThreadId, type ThreadMessage,
} from "@helm/protocol";
import { RunOnSheet } from "../ComposerSheets";
import { EmptyState, ErrorLine, Icon, Text } from "../kit";
import { canUseFiles, MAX_ATTACHMENT_BYTES, pickFiles } from "../../lib/device-files";
import { useDraft } from "../../lib/drafts";
import { hapticSelection, hapticSuccess, hapticWarning } from "../../lib/haptics";
import {
  chats, chatSync, outbox, streamStore,
  useActiveRuns, useHelm, useOutbox, usePendingSecrets, usePodNames, useRunPause, useThreadList, useThreadRunOn,
} from "../../lib/helm";
import type { LocalFile, OutboxEntry } from "../../lib/outbox";
import { resolveMobilePodLabel } from "../../lib/stream-store";
import { space, useReducedMotion, useThemeColors } from "../../lib/theme";
import { mergeMessages, mergeRuns, messageDetails, messagePage, runPage } from "../../lib/tool-preview";
import { ActiveRunBar } from "./ActiveRunBar";
import { BackgroundWork } from "./BackgroundWork";
import { VoiceComposer } from "./Composer";
import {
  CHAT_MAINTAIN_SCROLL_AT_END,
  CHAT_MAINTAIN_SCROLL_AT_END_THRESHOLD,
  getThreadScrollPosition,
  INITIAL_HISTORY_AUTO_LOAD_STATE,
  resolveAnchoredEndSpace,
  resolveChatReflowAnchor,
  resolveSubmissionAnchor,
  resolveThreadInitialScroll,
  sameMessages,
  sameRuns,
  saveThreadScrollPosition,
  transitionHistoryAutoLoad,
  type ChatReflowAnchor,
  type HistoryAutoLoadState,
} from "./feed-scroll";
import { useThreadMetaLive } from "./live-selectors";
import { appendDraftFromView } from "./sandbox-gate";
import { PendingSecretJumpBar } from "./SecretRequestCard";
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

function getTranscriptItemType(item: TranscriptItem): string {
  if (item.kind === "message") return `message:${item.message.authorType}`;
  return item.kind;
}

const EMPTY_THREADS: never[] = [];
const REFLOW_ANCHOR_TTL_MS = 400;
const SPINNER_DELAY_MS = 300;
const HISTORY_HEADER_HEIGHT = 28;
const ESTIMATED_COMPOSER_HEIGHT = 64;
const FEED_END_GAP = 10;

/**
 * Unified mobile conversation view backed by `packages/protocol/src/chat-view.ts` (`timeline`).
 * Uses `KeyboardAwareLegendList` with end-anchoring, visible content stabilization, session scroll
 * restoration, disclosure anchoring, and automatic older-history prefetching.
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
  const reducedMotion = useReducedMotion();
  const insets = useSafeAreaInsets();
  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  // Freeze bottom inset while keyboard is transitioning/visible so the composer never bounces on close.
  const frozenBottomInsetRef = useRef(insets.bottom);
  if (!isKeyboardVisible) frozenBottomInsetRef.current = insets.bottom;
  const bottomInset = isKeyboardVisible ? frozenBottomInsetRef.current : insets.bottom;
  // Android background IME-hide bug guard (T3 Code): avoid stale keyboardHeight trapping the composer on resume.
  const composerFocusedRef = useRef(false);
  const [keyboardStateSuspect, setKeyboardStateSuspect] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    let prev = AppState.currentState;
    const sub = AppState.addEventListener("change", (next) => {
      if (prev !== "active" && next === "active" && !composerFocusedRef.current) {
        setKeyboardStateSuspect(true);
      }
      prev = next;
    });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (keyboardStateSuspect && !isKeyboardVisible) setKeyboardStateSuspect(false);
  }, [isKeyboardVisible, keyboardStateSuspect]);
  const keyboardStickyEnabled = Platform.OS !== "android" || !keyboardStateSuspect;
  const { pod, connection, pods } = useHelm();
  const podNamesById = usePodNames();
  const pauseFor = useRunPause();
  const machineLabelFor = useCallback((podId?: string) => resolveMobilePodLabel(podId, podNamesById, pods), [podNamesById, pods]);
  const online = connection.state === "online";
  const threadLive = useThreadMetaLive(threadId);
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
  const [showSpinner, setShowSpinner] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<unknown>();
  const [error, setError] = useState<unknown>();
  const [draft, setDraft, clearComposerDraft] = useDraft(`composer:thread:${threadId}`, "");
  const [draftNote, setDraftNote] = useState<string>();
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [choice, setChoice] = useState<RunOn | null>();
  const [runOnSheetOpen, setRunOnSheetOpen] = useState(false);
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(ESTIMATED_COMPOSER_HEIGHT);
  const contentInsetEndAdjustment = useSharedValue(ESTIMATED_COMPOSER_HEIGHT + FEED_END_GAP);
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
  const [isAtEnd, setIsAtEnd] = useState(true);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [loadedListKey, setLoadedListKey] = useState<string | null>(null);
  const [landedListKey, setLandedListKey] = useState<string | null>(null);
  const [anchorMessageId, setAnchorMessageId] = useState<string | null>(null);
  const [sendingWithKeyboard, setSendingWithKeyboard] = useState(false);
  if (sendingWithKeyboard && !isKeyboardVisible) {
    setSendingWithKeyboard(false);
  }

  const listRef = useRef<LegendListRef | null>(null);
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef });
  const threadIdRef = useRef<string>(threadId);
  threadIdRef.current = threadId;
  const composerInputRef = useRef<TextInput>(null);
  const pagedOlder = useRef(false);
  const pagedOlderRuns = useRef(false);
  const latest = useRef({ draft, files });
  latest.current = { draft, files };
  const detailLoads = useRef(new Map<string, Promise<void>>());
  const activeRunRef = useRef<AgentRun | undefined>(undefined);
  const landingFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDraggingRef = useRef(false);
  const historyAutoLoadRef = useRef<HistoryAutoLoadState>(INITIAL_HISTORY_AUTO_LOAD_STATE);
  const autoLoadThreadRef = useRef<string>(threadId);
  const autoLoadSettleFrameRef = useRef<number | null>(null);
  const reflowAnchorRef = useRef<(ChatReflowAnchor & { readonly rowTopOffset: number }) | null>(null);
  const reflowFrameRef = useRef<number | null>(null);
  const reflowScrollPendingRef = useRef(false);
  const reflowSettleFrameRef = useRef<number | null>(null);
  const previousViewportWidthRef = useRef(0);
  const rowsRef = useRef<TranscriptItem[]>([]);

  // Capture saved scroll position once per threadId for initial mount/switch restoration.
  const [savedScrollForThread, setSavedScrollForThread] = useState(() => ({
    threadId,
    saved: getThreadScrollPosition(threadId),
  }));
  if (savedScrollForThread.threadId !== threadId) {
    setSavedScrollForThread({ threadId, saved: getThreadScrollPosition(threadId) });
  }

  const persistScrollPosition = useCallback((forThreadId: string) => {
    const list = listRef.current;
    if (!list) return;
    const state = list.getState();
    if (!state || state.data.length === 0) return;
    const atEnd = state.isAtEnd || state.isFollowingEnd;
    if (atEnd) {
      saveThreadScrollPosition(forThreadId, { atEnd: true, offset: state.scroll });
      return;
    }
    const anchor = list.anchorVisibleContent({ hold: false });
    saveThreadScrollPosition(forThreadId, {
      atEnd: false,
      offset: state.scroll,
      ...(anchor ? { anchorKey: anchor.key, anchorOffset: anchor.offset } : {}),
    });
  }, []);

  useEffect(() => {
    setMessages(chats.messages(threadId));
    setCursor(undefined);
    setRuns(chats.threadRuns(threadId));
    setRunsCursor(undefined);
    setStoredUis(chats.uis(threadId));
    setLoaded(false);
    setShowSpinner(false);
    setLoadingOlder(false);
    setOlderError(undefined);
    pagedOlder.current = false;
    pagedOlderRuns.current = false;
    setIsAtEnd(true);
    setDraftNote(undefined);
    setFiles([]);
    setChoice(undefined);
    setError(undefined);
    setDismissedRunId(undefined);
    setAnchorMessageId(null);
    setSendingWithKeyboard(false);
    if (landingFallbackRef.current !== null) {
      clearTimeout(landingFallbackRef.current);
      landingFallbackRef.current = null;
    }
    return () => {
      persistScrollPosition(threadId);
    };
  }, [persistScrollPosition, threadId]);

  useEffect(
    () => () => {
      if (landingFallbackRef.current !== null) clearTimeout(landingFallbackRef.current);
      if (autoLoadSettleFrameRef.current !== null) cancelAnimationFrame(autoLoadSettleFrameRef.current);
      if (reflowFrameRef.current !== null) cancelAnimationFrame(reflowFrameRef.current);
      if (reflowSettleFrameRef.current !== null) cancelAnimationFrame(reflowSettleFrameRef.current);
    },
    [],
  );

  useEffect(() => {
    if (loaded || !online || messages.length > 0) {
      setShowSpinner(false);
      return;
    }
    const timer = setTimeout(() => setShowSpinner(true), SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loaded, messages.length, online]);

  useEffect(() => {
    if (!online) return;
    let active = true;
    void pod.rpc("threads.messages", messagePage(threadId)).then((page) => {
      chats.savePage(threadId, page.items);
      if (!active) return;
      setMessages((current) => {
        const merged = mergeMessages(current, page.items);
        return sameMessages(current, merged) ? current : merged;
      });
      if (!pagedOlder.current) setCursor(page.nextCursor);
      setLoaded(true);
    }).catch((failure) => { if (active) setError(failure); });
    void pod.rpc("runs.list", runPage(threadId)).then((page) => {
      chats.saveRuns(page.items);
      if (!active) return;
      setRuns((current) => {
        const merged = mergeRuns(current, page.items);
        return sameRuns(current, merged) ? current : merged;
      });
      if (!pagedOlderRuns.current) setRunsCursor(page.nextCursor);
    }).catch(() => undefined);
    void pod.callSystem("chats.uis", { threadId, includePayloads: true }).then((result) => {
      chats.saveUis(result.items);
      if (!active) return;
      setStoredUis((current) => {
        if (current.length === result.items.length && current.every((u, i) => u.id === result.items[i]?.id && u.createdAt === result.items[i]?.createdAt)) {
          return current;
        }
        return result.items;
      });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [connection.revision, connection.streaming, online, pod, threadId]);

  useEffect(() => chatSync.onMessages((arrived) => {
    const here = arrived.filter((message) => message.threadId === threadId);
    if (here.length) {
      setMessages((current) => {
        const merged = mergeMessages(current, here);
        return sameMessages(current, merged) ? current : merged;
      });
    }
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

  const { liveMeta, activeRun, queuedRuns, lastRun } = threadLive;
  activeRunRef.current = activeRun;

  // Haptics on run done / failed while this chat is open (never on initial mount or thread switch).
  const observedRunRef = useRef<{ threadId: string; activeRunId?: string }>({ threadId });
  useEffect(() => {
    const prev = observedRunRef.current;
    if (prev.threadId !== threadId) {
      observedRunRef.current = { threadId, activeRunId: activeRun?.id };
      return;
    }
    if (prev.activeRunId && !activeRun && lastRun?.id === prev.activeRunId) {
      if (lastRun.status === "completed") hapticSuccess();
      else if (lastRun.status === "failed") hapticWarning();
    }
    observedRunRef.current = { threadId, activeRunId: activeRun?.id };
  }, [activeRun, lastRun, threadId]);

  const loadOlder = useCallback(async () => {
    if (!cursor || loadingOlder || !online) return;
    setLoadingOlder(true);
    setOlderError(undefined);
    try {
      const [page, olderRuns] = await Promise.all([
        pod.rpc("threads.messages", messagePage(threadId, cursor)),
        runsCursor ? pod.rpc("runs.list", runPage(threadId, runsCursor)).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      pagedOlder.current = true;
      setMessages((current) => {
        const merged = mergeMessages(current, page.items);
        return sameMessages(current, merged) ? current : merged;
      });
      setCursor(page.nextCursor);
      if (olderRuns) {
        chats.saveRuns(olderRuns.items);
        pagedOlderRuns.current = true;
        setRuns((current) => {
          const merged = mergeRuns(current, olderRuns.items);
          return sameRuns(current, merged) ? current : merged;
        });
        setRunsCursor(olderRuns.nextCursor);
      }
    } catch (failure) {
      setOlderError(failure);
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

  function send(deliveryMode?: MessageDelivery) {
    const { draft: text, files: attached } = latest.current;
    const content = text.trim();
    if ((!content && !attached.length) || readOnly) return;
    const targetThreadId = threadId;
    const hasUserMessage =
      messages.some((message) => message.authorType === "owner") || threadOutbox.length > 0;
    const hasStartedTurn = runs.length > 0 || Boolean(activeRun || lastRun);
    const keyboardVisible = KeyboardController.isVisible();
    try {
      const submitted = outbox.send({
        threadId,
        content,
        files: attached,
        ...(choice !== undefined && { runOn: choice }),
        ...(activeRun && { delivery: deliveryMode ?? "steer" }),
      });
      latest.current = { draft: "", files: [] };
      clearComposerDraft();
      setDraftNote(undefined);
      setFiles([]);
      setChoice(undefined);
      setError(undefined);

      const nextAnchor = resolveSubmissionAnchor({
        currentAnchorMessageId: anchorMessageId,
        submittedMessageId: submitted.id,
        hasStartedTurn,
        hasUserMessage,
        deliveryDeferred: !online,
        queuedMessageCount: threadOutbox.length,
      });
      setAnchorMessageId(nextAnchor);

      if (keyboardVisible) {
        // Hold maintainScrollAtEnd off while the keyboard closes so dismissal and end-scroll never fight.
        setSendingWithKeyboard(true);
        composerInputRef.current?.blur();
        requestAnimationFrame(() => {
          if (threadIdRef.current !== targetThreadId) return;
          void KeyboardController.dismiss()
            .then(() => {
              if (threadIdRef.current !== targetThreadId) return;
              return scrollMessageToEnd({ animated: !reducedMotion, closeKeyboard: false });
            })
            .catch(() => {
              freeze.set(false);
            });
        });
      } else {
        requestAnimationFrame(() => {
          if (threadIdRef.current !== targetThreadId) return;
          void scrollMessageToEnd({ animated: !reducedMotion, closeKeyboard: false }).catch(() => {
            freeze.set(false);
          });
        });
      }
    } catch (failure) {
      setError(failure);
    }
  }

  const pickAttachmentKind = useCallback(async (kind: "photos" | "files") => {
    try {
      const picked = await pickFiles(kind);
      const large = picked.filter((file) => (file.sizeBytes ?? 0) > MAX_ATTACHMENT_BYTES);
      if (large.length) {
        setError(`${large.map((file) => file.name).join(", ")}: attachments can be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
      }
      const valid = picked.filter((file) => !large.includes(file));
      if (valid.length) setFiles((current) => [...current, ...valid]);
    } catch (failure) {
      setError(failure);
    }
  }, []);

  async function cancelRun() {
    const run = threadLive.activeRun;
    if (!run || cancelling) return;
    setCancelling(true);
    try { await streamStore.cancelRun(run.id); } catch (failure) { setError(failure); } finally { setCancelling(false); }
  }

  async function continueRun() {
    const run = threadLive.activeRun;
    if (!run || continuing) return;
    setContinuing(true);
    try { await streamStore.continueRunHere(run.id); } catch (failure) { setError(failure); } finally { setContinuing(false); }
  }

  const retry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    setError(undefined);
    try { await streamStore.retryThread(threadId); } catch (failure) { setError(failure); } finally { setRetrying(false); }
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
      setError(failure);
    } finally {
      setRetrying(false);
    }
  }, [pod, retrying, threadId]);

  const liveToolCalls = useMemo(() => liveMeta?.tools.map((t) => t.call) ?? [], [liveMeta?.tools]);
  const commandsRunning = runningCommands(liveToolCalls).length > 0;
  const waits = useMemo(() => {
    if (activeRun?.status !== "running" || !queuedRuns?.length || !liveMeta || liveMeta.runId !== activeRun.id) return undefined;
    const who = whoWaits(queuedRuns, threadId, messages);
    const what = who && callsInTheWay(liveToolCalls).map(toolCallName).join(", ");
    return who && what ? { who, what } : undefined;
  }, [activeRun, liveMeta, liveToolCalls, messages, queuedRuns, threadId]);

  // Keep references stable during streaming so `timeline()` hits its WeakMap history cache on every delta.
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
    if (!liveMeta || messages.some((message) => message.id === liveMeta.messageId)) return undefined;
    // Keep text empty here: `LiveMessageRow` subscribes directly to the throttled stream text so
    // `timeline()` and `ChatConversation` never re-run on text deltas.
    return [{
      threadId,
      runId: liveMeta.runId as LiveMessage["runId"],
      messageId: liveMeta.messageId as MessageId,
      text: "",
      tools: liveMeta.tools,
      ...(liveMeta.uis?.length && { uis: liveMeta.uis }),
    }];
  }, [liveMeta, messages, threadId]);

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
    const pendingSecretRows: TranscriptItem[] = threadLive.pendingSecrets.map((request) => ({
      kind: "secret",
      key: `secret:${request.id}`,
      request,
    }));
    if (!threadOutbox.length && !pendingSecretRows.length) return timelineRows;
    return [
      ...timelineRows,
      ...threadOutbox.map((entry): TranscriptItem => ({ kind: "unsent", key: `unsent:${entry.id}`, entry })),
      ...pendingSecretRows,
    ];
  }, [threadLive.pendingSecrets, threadOutbox, timelineRows]);
  rowsRef.current = rows;

  // Distinguish empty vs populated dataset so opening an uncached chat still triggers initialScrollAtEnd
  // once its first page arrives.
  const feedDataKey = rows.length > 0 ? threadId : `${threadId}:empty`;
  const settling = rows.length > 0 && landedListKey !== feedDataKey;
  const initialScroll = useMemo(
    () => resolveThreadInitialScroll(rows, savedScrollForThread.saved),
    // Resolve once for the initial rows of this thread; later updates use MVCP/end-following.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feedDataKey, savedScrollForThread],
  );

  const reportMetrics = useCallback((ready: boolean) => {
    const state = listRef.current?.getState();
    if (!state) return;
    if (
      settling &&
      ready &&
      (!initialScroll.initialScrollAtEnd || state.distanceFromEnd <= 2 || !state.isFollowingEnd)
    ) {
      setLandedListKey(feedDataKey);
      if (landingFallbackRef.current !== null) {
        clearTimeout(landingFallbackRef.current);
        landingFallbackRef.current = null;
      }
    }
    const nextAtEnd = settling || state.isAtEnd || state.isFollowingEnd;
    setIsAtEnd((prev) => (prev === nextAtEnd ? prev : nextAtEnd));
  }, [feedDataKey, initialScroll.initialScrollAtEnd, settling]);

  const reportMetricsRef = useRef(reportMetrics);
  reportMetricsRef.current = reportMetrics;
  const loadedListKeyRef = useRef(loadedListKey);
  loadedListKeyRef.current = loadedListKey;
  const feedDataKeyRef = useRef(feedDataKey);
  feedDataKeyRef.current = feedDataKey;

  const anchoredEndSpace = useMemo(
    () =>
      resolveAnchoredEndSpace(rows, anchorMessageId, (row) =>
        row.kind === "message" ? row.message.id : row.kind === "unsent" ? row.entry.id : null,
      ),
    [anchorMessageId, rows],
  );

  const historyHasMore = Boolean(cursor) && online;
  const historyLeadingItemId = rows[0]?.key ?? null;
  const historyAutoLoadSuppressed =
    settling ||
    loadedListKey !== feedDataKey ||
    anchoredEndSpace !== undefined ||
    reflowAnchorRef.current !== null ||
    reflowScrollPendingRef.current;

  const historySnapshotRef = useRef({
    hasMore: historyHasMore,
    loading: loadingOlder,
    error: olderError ? String(olderError) : null,
    cursor: cursor ?? null,
    leadingItemId: historyLeadingItemId,
    suppressed: historyAutoLoadSuppressed,
    loadOlder,
  });
  historySnapshotRef.current = {
    hasMore: historyHasMore,
    loading: loadingOlder,
    error: olderError ? String(olderError) : null,
    cursor: cursor ?? null,
    leadingItemId: historyLeadingItemId,
    suppressed: historyAutoLoadSuppressed,
    loadOlder,
  };

  const dispatchHistoryAutoLoad = useCallback(
    (type: "scroll" | "intent-up" | "sync" | "layout-settled", nativeEvent?: NativeScrollEvent) => {
      const snap = historySnapshotRef.current;
      if (!snap.hasMore && historyAutoLoadRef.current.phase === "idle") return;
      const listState = listRef.current?.getState();
      if (!listState || (listState.dataKey !== undefined && listState.dataKey !== feedDataKeyRef.current)) return;
      const scrollOffset = nativeEvent?.contentOffset.y ?? listState.scroll;
      const viewportSize = Math.max(0, nativeEvent?.layoutMeasurement.height ?? listState.scrollLength);
      const contentSize = nativeEvent?.contentSize.height ?? listState.contentLength;
      const next = transitionHistoryAutoLoad(historyAutoLoadRef.current, {
        type,
        viewport: {
          scrollOffset,
          viewportSize,
          contentSize,
          timestampMs: Date.now(),
          suppressed: snap.suppressed || reflowAnchorRef.current !== null || reflowScrollPendingRef.current,
        },
        boundary: {
          hasMore: snap.hasMore,
          loading: snap.loading,
          error: snap.error,
          cursor: snap.cursor,
          leadingItemId: snap.leadingItemId,
        },
      });
      historyAutoLoadRef.current = next.state;
      if (next.shouldLoad) {
        void snap.loadOlder();
      }
    },
    [],
  );

  const scheduleHistorySettle = useCallback(() => {
    if (historyAutoLoadRef.current.phase !== "settling") return;
    if (autoLoadSettleFrameRef.current !== null) cancelAnimationFrame(autoLoadSettleFrameRef.current);
    autoLoadSettleFrameRef.current = requestAnimationFrame(() => {
      autoLoadSettleFrameRef.current = null;
      if (historyAutoLoadRef.current.phase === "settling") {
        dispatchHistoryAutoLoad("layout-settled");
      }
    });
  }, [dispatchHistoryAutoLoad]);

  // Subscribe to LegendList's end state and size updates to report metrics and settle history loads.
  useLayoutEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    const onMetric = () => reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current);
    const onTotalSize = () => {
      onMetric();
      scheduleHistorySettle();
    };
    onMetric();
    const stops = [
      state.listen("isAtEnd", onMetric),
      state.listen("isFollowingEnd", onMetric),
      state.listen("totalSize", onTotalSize),
      state.listen("footerSize", onMetric),
      state.listen("headerSize", onMetric),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [feedDataKey, scheduleHistorySettle]);

  // Sync history auto-loader with thread switches, cursor changes, load completion, and layout settle.
  useEffect(() => {
    if (autoLoadThreadRef.current !== threadId) {
      autoLoadThreadRef.current = threadId;
      isDraggingRef.current = false;
      reflowScrollPendingRef.current = false;
      if (autoLoadSettleFrameRef.current !== null) {
        cancelAnimationFrame(autoLoadSettleFrameRef.current);
        autoLoadSettleFrameRef.current = null;
      }
      if (reflowSettleFrameRef.current !== null) {
        cancelAnimationFrame(reflowSettleFrameRef.current);
        reflowSettleFrameRef.current = null;
      }
      historyAutoLoadRef.current = transitionHistoryAutoLoad(historyAutoLoadRef.current, { type: "reset" }).state;
    }
    dispatchHistoryAutoLoad("sync");
    if (historyAutoLoadRef.current.phase === "settling") {
      scheduleHistorySettle();
    } else if (autoLoadSettleFrameRef.current !== null) {
      cancelAnimationFrame(autoLoadSettleFrameRef.current);
      autoLoadSettleFrameRef.current = null;
    }
  }, [cursor, dispatchHistoryAutoLoad, historyAutoLoadSuppressed, historyHasMore, historyLeadingItemId, loadingOlder, olderError, scheduleHistorySettle, threadId]);

  // Anchor reading line across viewport width reflows (orientation / split resize).
  useLayoutEffect(() => {
    const prevWidth = previousViewportWidthRef.current;
    if (viewportWidth <= 0 || prevWidth === viewportWidth) {
      if (viewportWidth > 0) previousViewportWidthRef.current = viewportWidth;
      return;
    }
    previousViewportWidthRef.current = viewportWidth;
    if (prevWidth <= 0) return;
    const list = listRef.current;
    if (!list) return;
    reflowAnchorRef.current = null;
    const state = list.getState();
    const first =
      state.isFollowingEnd || state.isAtEnd || state.isAtStart
        ? undefined
        : list.anchorVisibleContent({ hold: false });
    const firstPosition = first && state.positionByKey(first.key);
    if (!first || firstPosition === undefined) return;
    const readingLine = state.scrollLength / 2;
    const reflowAnchor = resolveChatReflowAnchor(rowsRef.current, state, firstPosition + first.offset + readingLine);
    if (!reflowAnchor) return;
    list.anchorVisibleContent({ key: reflowAnchor.key });
    const position = state.positionByKey(reflowAnchor.key);
    if (position === undefined) return;
    const anchor = { ...reflowAnchor, rowTopOffset: state.scroll - position };
    reflowAnchorRef.current = anchor;
    setTimeout(() => {
      if (reflowAnchorRef.current === anchor) reflowAnchorRef.current = null;
    }, REFLOW_ANCHOR_TTL_MS);
  }, [viewportWidth]);

  const handleItemSizeChanged = useCallback((info: { readonly itemKey: string; readonly size: number }) => {
    const reflowAnchor = reflowAnchorRef.current;
    if (reflowAnchor?.key !== info.itemKey) return;
    if (reflowFrameRef.current !== null) cancelAnimationFrame(reflowFrameRef.current);
    reflowFrameRef.current = requestAnimationFrame(() => {
      reflowFrameRef.current = null;
      const list = listRef.current;
      if (reflowAnchorRef.current !== reflowAnchor || !list) return;
      reflowAnchorRef.current = null;
      const state = list.getState();
      const position = state.positionByKey(reflowAnchor.key);
      const size = state.sizes.get(reflowAnchor.key);
      if (position === undefined || size === undefined) return;
      reflowScrollPendingRef.current = true;
      dispatchHistoryAutoLoad("sync");
      void Promise.resolve(
        list.scrollToOffset({
          offset: Math.max(0, position + reflowAnchor.rowTopOffset + reflowAnchor.ratio * (size - reflowAnchor.size)),
          animated: false,
        }),
      ).finally(() => {
        if (!reflowScrollPendingRef.current) return;
        reflowSettleFrameRef.current = requestAnimationFrame(() => {
          reflowSettleFrameRef.current = null;
          if (!reflowScrollPendingRef.current) return;
          reflowScrollPendingRef.current = false;
          if (historyAutoLoadRef.current.phase === "idle") {
            dispatchHistoryAutoLoad("sync");
          }
        });
      });
    });
  }, [dispatchHistoryAutoLoad]);

  const handleViewportLayout = useCallback((event: LayoutChangeEvent) => {
    const nextW = Math.round(event.nativeEvent.layout.width);
    const nextH = Math.round(event.nativeEvent.layout.height);
    setViewportWidth((current) => (Math.abs(current - nextW) > 1 ? nextW : current));
    setViewportHeight((current) => (Math.abs(current - nextH) > 1 ? nextH : current));
  }, []);

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current);
    const { nativeEvent } = event;
    if (historySnapshotRef.current.hasMore || historyAutoLoadRef.current.phase !== "idle") {
      dispatchHistoryAutoLoad(
        isDraggingRef.current && nativeEvent.contentOffset.y <= 2 ? "intent-up" : "scroll",
        nativeEvent,
      );
    }
    if (!settling) {
      persistScrollPosition(threadId);
    }
  }, [dispatchHistoryAutoLoad, persistScrollPosition, settling, threadId]);

  const preserveDisclosurePosition = useCallback((anchorKey: string, pauseLiveFollow = false) => {
    const list = listRef.current;
    if (!list) return;
    const state = list.getState();
    const working = Boolean(activeRunRef.current);
    if (pauseLiveFollow || !(working && state.isFollowingEnd)) {
      list.cancelScroll();
      list.anchorVisibleContent({ key: anchorKey });
    }
  }, []);

  const scrollToBottom = useCallback((animated: boolean) => {
    void listRef.current?.scrollToEnd({ animated });
    setIsAtEnd(true);
  }, []);

  const openThread = useCallback((targetId: ThreadId) => {
    router.push(`/thread/${targetId}` as Href);
  }, [router]);

  const jumpToMessage = useCallback((messageId: string) => {
    const index = rowsRef.current.findIndex(
      (row) => (row.kind === "message" && row.message.id === messageId)
        || (row.kind === "tools" && row.group.anchorIds.includes(messageId as MessageId)),
    );
    if (index < 0) return;
    void listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.3 }).catch(() => undefined);
  }, []);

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
  }, [readOnly, setDraft]);

  const lastAssistantKey = useMemo(() => {
    if (activeRun) return undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.kind === "message" && row.message.authorType === "agent") return row.key;
    }
    return undefined;
  }, [activeRun, rows]);

  const submitSecret = useCallback(
    (id: string, values: Record<string, string>) => streamStore.submitSecret(id, values),
    [],
  );
  const cancelSecret = useCallback((id: string) => streamStore.cancelSecret(id), []);

  const callbacks = useMemo<TranscriptRowCallbacks>(() => ({
    roleName,
    commandsRunning,
    retrying,
    dismissedRunId,
    lastAssistantKey,
    uis: mergedUis,
    machineLabelFor,
    retryLabelFor,
    onLoadDetails: loadDetails,
    onPreservePosition: preserveDisclosurePosition,
    onRetryRun: () => void retry(),
    onRunMissed: (run) => void runMissed(run),
    onDismissRun: setDismissedRunId,
    onRetryOutbox: retryOutbox,
    onDiscardOutbox: discardOutbox,
    onSubmitSecret: submitSecret,
    onCancelSecret: cancelSecret,
    onOpenThread: openThread,
    onJumpToMessage: jumpToMessage,
    onDraftMessage: draftFromView,
  }), [
    cancelSecret, commandsRunning, discardOutbox, dismissedRunId, draftFromView, jumpToMessage, lastAssistantKey, loadDetails,
    machineLabelFor, mergedUis, openThread, preserveDisclosurePosition, retry, retryLabelFor, retryOutbox, retrying, roleName, runMissed, submitSecret,
  ]);

  const renderItem = useCallback(
    ({ item }: { item: TranscriptItem }) => (
      <View style={{ paddingBottom: 14 }}>
        <TranscriptRowView item={item} callbacks={callbacks} />
      </View>
    ),
    [callbacks],
  );

  const keyExtractor = useCallback((row: TranscriptItem) => row.key, []);

  // Fixed-height history header so toggling the loading indicator never shifts content below.
  const topOfHistory = (
    <View style={{ gap: 12, paddingBottom: 8 }}>
      {topContent}
      {cursor || (loaded && messages.length > 0) ? (
        <View style={{ minHeight: HISTORY_HEADER_HEIGHT, alignItems: "center", justifyContent: "center" }}>
          {olderError ? (
            <ErrorLine error={olderError} onRetry={() => void loadOlder()} retrying={loadingOlder} />
          ) : loadingOlder ? (
            <ActivityIndicator size="small" color={c.muted} />
          ) : !cursor && loaded && messages.length > 0 ? (
            <Text variant="caption" tone="subtle" align="center">Beginning of conversation</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  // Quiet running state & active background work live at the end of the feed (never as cards above the composer).
  const feedFooter = activeRun || childHandoffs.length > 0 ? (
    <View style={{ gap: 8, paddingBottom: 6 }}>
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
      {childHandoffs.length > 0 ? (
        <BackgroundWork
          parentThreadId={threadId}
          threads={allActiveThreads}
          runs={allRunsForHandoffs}
          pendingSecrets={allPendingSecrets}
          onOpenThread={openThread}
        />
      ) : null}
    </View>
  ) : null;

  const handleComposerOverlayLayout = useCallback((event: LayoutChangeEvent) => {
    const height = Math.round(event.nativeEvent.layout.height);
    if (height <= 0) return;
    contentInsetEndAdjustment.set(height + bottomInset + FEED_END_GAP);
    setComposerOverlayHeight((current) => (Math.abs(current - height) > 1 ? height : current));
  }, [bottomInset, contentInsetEndAdjustment]);

  const attachList = useCallback((list: LegendListRef | null) => {
    listRef.current = list;
    const bottom = contentInsetEndAdjustment.get();
    if (list && bottom > 0) list.reportContentInset({ bottom });
  }, [contentInsetEndAdjustment]);

  const activePause = activeRun ? pauseFor(activeRun) : undefined;
  const composerPlaceholder = activeRun && !activePause && !readOnly
    ? commandsRunning
      ? "Message Helm… commands go on"
      : "Steer Helm…"
    : commandsRunning
      ? "Message Helm… commands go on"
      : readOnly
        ? "This chat is archived"
        : "Message Helm…";

  const showJumpLatest = !isAtEnd && !settling && rows.length > 0;
  const showSecretJumpBar = !isAtEnd && !settling && threadLive.pendingSecrets.length > 0;

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flex: 1 }} onLayout={handleViewportLayout}>
        <KeyboardAwareLegendList
          ref={attachList}
          dataKey={feedDataKey}
          style={settling ? { flex: 1, opacity: 0 } : { flex: 1 }}
          data={rows}
          extraData={callbacks}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          getItemType={getTranscriptItemType}
          applyWorkaroundForContentInsetHitTestBug
          contentInsetAdjustmentBehavior="never"
          contentInsetEndAdjustment={contentInsetEndAdjustment}
          keyboardOffset={bottomInset}
          keyboardLiftBehavior={sendingWithKeyboard ? "persistent" : "whenAtEnd"}
          freeze={freeze}
          {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
          alignItemsAtEnd
          initialScrollAtEnd={initialScroll.initialScrollAtEnd}
          {...(initialScroll.initialScrollIndex ? { initialScrollIndex: initialScroll.initialScrollIndex } : {})}
          {...(initialScroll.initialScrollOffset !== undefined ? { initialScrollOffset: initialScroll.initialScrollOffset } : {})}
          maintainScrollAtEnd={sendingWithKeyboard ? false : CHAT_MAINTAIN_SCROLL_AT_END}
          maintainScrollAtEndThreshold={CHAT_MAINTAIN_SCROLL_AT_END_THRESHOLD}
          maintainVisibleContentPosition
          drawDistance={500}
          estimatedItemSize={120}
          {...(viewportHeight > 0 && viewportWidth > 0
            ? { estimatedListSize: { height: viewportHeight, width: viewportWidth } }
            : {})}
          {...({ scrollsChildToFocus: false } as object)}
          keyboardShouldPersistTaps="always"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "none"}
          scrollToOverflowEnabled
          scrollEventThrottle={16}
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: Platform.OS === "web" ? composerOverlayHeight + bottomInset + FEED_END_GAP : 6,
          }}
          ListHeaderComponent={topOfHistory}
          ListFooterComponent={feedFooter}
          onReady={() => {
            setLoadedListKey(feedDataKey);
            reportMetricsRef.current(true);
            if (landingFallbackRef.current !== null) clearTimeout(landingFallbackRef.current);
            landingFallbackRef.current = setTimeout(() => {
              setLandedListKey(feedDataKey);
              landingFallbackRef.current = null;
            }, 1000);
          }}
          onLayout={() => reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current)}
          onItemSizeChanged={handleItemSizeChanged}
          onScroll={handleScroll}
          onScrollBeginDrag={() => {
            isDraggingRef.current = true;
            // Cancel any in-flight programmatic scroll immediately on touch so end-following never fights the finger.
            listRef.current?.cancelScroll();
            reflowAnchorRef.current = null;
            reflowScrollPendingRef.current = false;
            if (reflowSettleFrameRef.current !== null) {
              cancelAnimationFrame(reflowSettleFrameRef.current);
              reflowSettleFrameRef.current = null;
            }
          }}
          onScrollEndDrag={() => {
            isDraggingRef.current = false;
            if (!settling) persistScrollPosition(threadId);
          }}
        />

        {rows.length === 0 ? (
          <View
            pointerEvents="box-none"
            style={[
              StyleSheet.absoluteFill,
              { justifyContent: "center", paddingHorizontal: 16, paddingBottom: composerOverlayHeight + bottomInset },
            ]}
          >
            {loaded || !online ? (
              <EmptyState
                title={online ? "No messages yet" : "Offline"}
                body={
                  online
                    ? `Say hello${roleName ? ` to ${roleName}` : ""} — replies stream in live.`
                    : "Messages will load when Helm reconnects."
                }
              />
            ) : showSpinner ? (
              <View style={{ paddingVertical: 36, alignItems: "center" }}>
                <ActivityIndicator color={c.muted} />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      <KeyboardStickyView
        enabled={keyboardStickyEnabled}
        pointerEvents="box-none"
        style={StyleSheet.absoluteFill}
        offset={{ closed: 0, opened: bottomInset }}
      >
        <Animated.View
          pointerEvents="box-none"
          style={{ position: "absolute", left: 0, right: 0, bottom: bottomInset }}
        >
          {showSecretJumpBar ? (
            <PendingSecretJumpBar
              requests={threadLive.pendingSecrets}
              onJump={() => {
                hapticSelection();
                scrollToBottom(true);
              }}
            />
          ) : showJumpLatest ? (
            <View pointerEvents="box-none" style={{ alignItems: "center", paddingBottom: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Jump to latest messages"
                onPress={() => {
                  hapticSelection();
                  scrollToBottom(true);
                }}
                style={({ pressed }) => ({
                  width: 40,
                  height: 40,
                  borderRadius: 20,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: c.lineStrong,
                  backgroundColor: pressed ? c.press : c.surface,
                })}
              >
                <Icon name="arrow-down" size={18} color={c.text} />
              </Pressable>
            </View>
          ) : null}

          <View onLayout={handleComposerOverlayLayout} style={{ backgroundColor: c.canvas }}>
            {error ? (
              <View style={{ paddingHorizontal: space.md, paddingTop: 4 }}>
                <ErrorLine error={error} onDismiss={() => setError(undefined)} />
              </View>
            ) : null}
            {!online ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: space.gutter,
                  paddingTop: 6,
                }}
              >
                <Icon name="wifi-off" size={13} color={c.warn} />
                <Text variant="caption" tone="muted" numberOfLines={2} style={{ flex: 1 }}>
                  {connection.state === "unpaired"
                    ? "Connect a computer to chat."
                    : "Messages wait on this phone and are sent when Helm reconnects."}
                </Text>
              </View>
            ) : null}
            {online && readOnly ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: space.gutter,
                  paddingTop: 6,
                }}
              >
                <Icon name="archive" size={13} color={c.muted} />
                <Text variant="caption" tone="muted">
                  This chat is archived. Unarchive it to keep talking.
                </Text>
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
              onStop={activeRun ? () => void cancelRun() : undefined}
              cancelling={cancelling}
              disabled={readOnly || connection.state === "unpaired"}
              offline={!online}
              running={Boolean(activeRun) && !activePause}
              placeholder={composerPlaceholder}
              files={files}
              onRemoveFile={(file) => setFiles((current) => current.filter((other) => other !== file))}
              onAttachPhotos={canUseFiles ? () => void pickAttachmentKind("photos") : undefined}
              onAttachFiles={canUseFiles ? () => void pickAttachmentKind("files") : undefined}
              onFocus={() => {
                composerFocusedRef.current = true;
                setKeyboardStateSuspect(false);
              }}
              onBlur={() => {
                composerFocusedRef.current = false;
              }}
              runOn={runOn ? `${machineLabelFor(runOn.podId) ?? runOn.podId}${runOn.only ? "" : " (first)"}` : "Auto"}
              onRunOn={Object.keys(podNamesById).length > 1 || runOn ? () => setRunOnSheetOpen(true) : undefined}
            />
          </View>
        </Animated.View>
      </KeyboardStickyView>

      <RunOnSheet visible={runOnSheetOpen} value={runOn} onPick={setChoice} onClose={() => setRunOnSheetOpen(false)} />
    </View>
  );
}
