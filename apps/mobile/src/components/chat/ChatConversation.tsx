import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ActivityIndicator, AppState, InteractionManager, Keyboard, PixelRatio, Platform, Pressable, StyleSheet, TextInput, View,
  type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { KeyboardAwareLegendList, useKeyboardScrollToEnd } from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import { KeyboardController, KeyboardStickyView, useKeyboardHandler } from "react-native-keyboard-controller";
import Animated, { measure, runOnJS, runOnUI, useAnimatedRef, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter, type Href } from "expo-router";
import {
  callsInTheWay, NOBODY, runningCommands, timeline, toolCallName, whoWaits,
  type AgentRun, type ChatUi, type LiveMessage, type MessageDelivery, type MessageId, type RunOn, type ThreadId,
} from "@helm/protocol";
import { RunOnSheet } from "../ComposerSheets";
import { EmptyState, ErrorLine, Icon, Text } from "../kit";
import { canUseFiles, MAX_ATTACHMENT_BYTES, pickFiles } from "../../lib/device-files";
import { useDraft } from "../../lib/drafts";
import { hapticSelection, hapticSuccess, hapticWarning } from "../../lib/haptics";
import {
  outbox, pod, streamStore,
  useActiveRuns, useOnline, usePendingSecrets, usePodNames, usePodState, useRunPause,
  useSavedPods, useStreamingMessageId, useThreadData, useThreadHandoffs, useThreadOutbox,
  useThreadRun, useThreadRunOn, useThreadSecrets,
} from "../../lib/helm";
import type { LocalFile, OutboxEntry } from "../../lib/outbox";
import { resolveMobilePodLabel } from "../../lib/stream-store";
import { space, useReducedMotion, useThemeColors } from "../../lib/theme";
import { mergeRuns } from "../../lib/tool-preview";
import { ActiveRunBar } from "./ActiveRunBar";
import { BackgroundWork } from "./BackgroundWork";
import { VoiceComposer } from "./Composer";
import {
  computeLiveCommittedLayout,
  expandTranscriptRows,
  feedRowMatchesMessageId,
  type AssistantMessageMeta,
  type FeedRow,
  type LiveCommittedLayout,
} from "./feed-blocks";
import {
  CHAT_MAINTAIN_SCROLL_AT_END,
  CHAT_MAINTAIN_SCROLL_AT_END_THRESHOLD,
  getThreadScrollPosition,
  INITIAL_FEED_TRANSCRIPT_ITEMS,
  INITIAL_HISTORY_AUTO_LOAD_STATE,
  resolveAnchoredEndSpace,
  resolveChatFixedItemSize,
  resolveChatReflowAnchor,
  resolveClampedEndOffset,
  resolveFeedRowSpacing,
  resolveSubmissionAnchor,
  resolveThreadInitialScroll,
  saveThreadScrollPosition,
  sliceInitialFeedRows,
  transitionHistoryAutoLoad,
  type ChatReflowAnchor,
  type HistoryAutoLoadState,
} from "./feed-scroll";
import { useLiveToolCalls } from "./live-selectors";
import { appendDraftFromView } from "./sandbox-gate";
import { PendingSecretJumpBar } from "./SecretRequestCard";
import { AssistantMessageMenu, FeedRowView, type TranscriptItem, type TranscriptRowCallbacks } from "./Transcript";

function retryLabel(entry: OutboxEntry, online: boolean): string | undefined {
  if (entry.state === "failed") return "Retry";
  if (entry.state === "sending" || !online || !entry.triedPodUrl) return undefined;
  return outbox.mayBeElsewhere(entry) ? "Send anyway" : "Send now";
}

function getFeedItemType(row: FeedRow): string {
  switch (row.kind) {
    case "assistant_block":
      return `assistant_block:${row.blockKind}`;
    case "live_tail":
      // Share the exact same container type as the settled block that replaces it on the same key.
      return row.blockKind === "typing" ? "live_tail:typing" : `assistant_block:${row.blockKind}`;
    case "assistant_part":
      return `assistant_part:${row.block.kind}`;
    case "assistant_footer":
      return "assistant_footer";
    case "timeline":
      if (row.item.kind === "message") return `message:${row.item.message.authorType}`;
      return row.item.kind;
  }
}

/**
 * Subscribes to the active stream's committed block prefix only: returns the exact same
 * object reference while tokens stream inside the current tail block so `ChatConversation`,
 * `LegendList`, and all finished block rows do 0 re-renders per token.
 */
function useStreamingCommittedLayout(
  threadId: ThreadId | undefined,
  uis?: readonly ChatUi[],
): LiveCommittedLayout | undefined {
  const prevRef = useRef<LiveCommittedLayout | undefined>(undefined);
  const uisRef = useRef(uis);
  uisRef.current = uis;
  const subscribe = useCallback(
    (listener: () => void) => (threadId ? streamStore.subscribeThreadStream(threadId, listener) : () => undefined),
    [threadId],
  );
  const read = useCallback(() => {
    if (!threadId) return undefined;
    const live = streamStore.getStreamingMessage(threadId);
    if (!live) {
      prevRef.current = undefined;
      return undefined;
    }
    const next = computeLiveCommittedLayout(live, uisRef.current);
    if (prevRef.current && prevRef.current.signature === next.signature) {
      return prevRef.current;
    }
    prevRef.current = next;
    return next;
  }, [threadId]);
  return useSyncExternalStore(subscribe, read, read);
}

const REFLOW_ANCHOR_TTL_MS = 400;
const SPINNER_DELAY_MS = 300;
const HISTORY_HEADER_HEIGHT = 28;
const ESTIMATED_COMPOSER_HEIGHT = 64;
const FEED_END_GAP = 10;
const COMPOSER_FADE_HEIGHT = 20;
const JUMP_LATEST_DISTANCE_PX = 48;

const feedStyles = StyleSheet.create({
  gap0: { paddingTop: 0, paddingBottom: 0 },
  gap6: { paddingTop: 0, paddingBottom: 6 },
  gap12: { paddingTop: 0, paddingBottom: 12 },
  gap14: { paddingTop: 0, paddingBottom: 14 },
  headingGap6: { paddingTop: 6, paddingBottom: 6 },
  headingGap14: { paddingTop: 6, paddingBottom: 14 },
});

function rowSpacingStyle(item: FeedRow) {
  const { paddingTop, paddingBottom } = resolveFeedRowSpacing(item);
  if (paddingTop === 6) {
    return paddingBottom === 6 ? feedStyles.headingGap6 : feedStyles.headingGap14;
  }
  if (paddingBottom === 0) return feedStyles.gap0;
  if (paddingBottom === 6) return feedStyles.gap6;
  if (paddingBottom === 12) return feedStyles.gap12;
  return feedStyles.gap14;
}

/**
 * Unified mobile conversation view backed by `@helm/protocol`'s `timeline()` and `xd/phone-data`'s
 * fine-grained hooks (`useThreadData`, `useThreadRun`, `useStreamingMessageId`, `useThreadSecrets`,
 * `useThreadOutbox`, `useThreadHandoffs`).
 *
 * `KeyboardAwareLegendList` + `KeyboardStickyView` provide zero-jump open-at-end, visible-content
 * stabilization, session scroll restoration, disclosure anchoring, automatic history prefetching,
 * and isolated ~50 ms streaming inside the single `LiveMessageRow` leaf.
 */
export function ThreadConversation({
  threadId,
  roleName,
  topContent,
  readOnly = false,
  autoFocus = false,
  onCreateThread,
}: {
  threadId?: ThreadId;
  roleName?: string;
  /** Rendered above the oldest message (scrolls with the history). */
  topContent?: ReactNode;
  /** Archived threads can be read but not posted to. */
  readOnly?: boolean;
  /** Focus the composer on mount (used by New chat so the keyboard comes up immediately). */
  autoFocus?: boolean;
  /** Creates a new thread on the first send when `threadId` is not set yet. */
  onCreateThread?: (runOn?: RunOn | null) => Promise<ThreadId>;
}) {
  const threadKey = threadId ?? "__new__";
  const router = useRouter();
  const c = useThemeColors();
  const reducedMotion = useReducedMotion();
  const insets = useSafeAreaInsets();
  const bottomInset = insets.bottom;
  // Android background IME-hide bug guard (T3 Code): avoid stale keyboardHeight trapping the composer on resume.
  // Never subscribes to useKeyboardState so keyboard open/close triggers ZERO React re-renders.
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
    if (!keyboardStateSuspect || !Keyboard?.addListener) return;
    if (!KeyboardController.isVisible()) {
      setKeyboardStateSuspect(false);
      return;
    }
    const sub = Keyboard.addListener("keyboardDidHide", () => setKeyboardStateSuspect(false));
    return () => sub.remove();
  }, [keyboardStateSuspect]);
  const keyboardStickyEnabled = Platform.OS !== "android" || !keyboardStateSuspect;

  const online = useOnline();
  const podState = usePodState();
  const pods = useSavedPods();
  const podNamesById = usePodNames();
  const pauseFor = useRunPause();
  const machineLabelFor = useCallback((podId?: string) => resolveMobilePodLabel(podId, podNamesById, pods), [podNamesById, pods]);

  // Fine-grained data hooks from xd/phone-data: single synchronous cache read + combined network commit,
  // zero re-renders on streamed text deltas or unrelated threads.
  const threadData = useThreadData(threadId);
  const { messages, runs, uis: storedUis, cursor, loaded, loadingOlder, loadOlder, loadDetails } = threadData;
  const runState = useThreadRun(threadId);
  const { activeRun, queuedRuns, lastRun, doing, moved } = runState;
  const streamingMessageId = useStreamingMessageId(threadId);
  const liveToolCalls = useLiveToolCalls(threadId);
  const pendingSecrets = useThreadSecrets(threadId);
  const childHandoffs = useThreadHandoffs(threadId);
  const activeRunsMap = useActiveRuns();
  const allPendingSecrets = usePendingSecrets();
  const threadOutboxAll = useThreadOutbox(threadId);
  const threadRunOn = useThreadRunOn(threadId);

  const [showSpinner, setShowSpinner] = useState(false);
  const [actionError, setActionError] = useState<unknown>();
  const [draft, setDraft, clearComposerDraft] = useDraft(threadId ? `composer:thread:${threadId}` : "composer:new-chat", "");
  const [draftNote, setDraftNote] = useState<string>();
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [choice, setChoice] = useState<RunOn | null>();
  const [runOnSheetOpen, setRunOnSheetOpen] = useState(false);
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(ESTIMATED_COMPOSER_HEIGHT + bottomInset);
  const contentInsetEndAdjustment = useSharedValue(ESTIMATED_COMPOSER_HEIGHT + bottomInset + FEED_END_GAP);
  const composerOverlayRef = useAnimatedRef<Animated.View>();
  const measureComposerOverlay = () => {
    "worklet";
    const overlay = measure(composerOverlayRef);
    if (overlay === null || overlay.height <= 0) return;
    contentInsetEndAdjustment.set(overlay.height + FEED_END_GAP);
  };
  const pendingEntry = threadOutboxAll.findLast(
    (entry) => entry.state !== "failed" && (entry.runOn !== undefined || entry.pinnedPodId !== undefined),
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
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [loadedListKey, setLoadedListKey] = useState<string | null>(null);
  const [landedListKey, setLandedListKey] = useState<string | null>(null);
  const [fullHistoryReadyKey, setFullHistoryReadyKey] = useState<string | null>(null);
  const [anchorMessageId, setAnchorMessageId] = useState<string | null>(null);
  const [sendingWithKeyboard, setSendingWithKeyboard] = useState(false);
  const [activeAssistantMenu, setActiveAssistantMenu] = useState<AssistantMessageMeta | null>(null);
  const composerFadeId = `composer-fade-${useId().replaceAll(":", "")}`;
  const expandedToolKeysRef = useRef<Set<string>>(new Set());

  const listRef = useRef<LegendListRef | null>(null);
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef });
  const threadIdRef = useRef<string>(threadKey);
  threadIdRef.current = threadKey;
  const creatingThreadRef = useRef(false);
  const composerInputRef = useRef<TextInput>(null);
  useEffect(() => {
    if (!autoFocus) return;
    const timer = setTimeout(() => composerInputRef.current?.focus(), 60);
    return () => clearTimeout(timer);
  }, [autoFocus]);
  const latest = useRef({ draft, files });
  latest.current = { draft, files };
  const activeRunRef = useRef<AgentRun | undefined>(undefined);
  activeRunRef.current = activeRun;
  const landingFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDraggingRef = useRef(false);
  const isAtEndRef = useRef(true);
  const suppressJumpUntilRef = useRef(0);
  const historyAutoLoadRef = useRef<HistoryAutoLoadState>(INITIAL_HISTORY_AUTO_LOAD_STATE);
  const autoLoadThreadRef = useRef<string>(threadKey);
  const autoLoadSettleFrameRef = useRef<number | null>(null);
  const reflowAnchorRef = useRef<(ChatReflowAnchor & { readonly rowTopOffset: number }) | null>(null);
  const reflowFrameRef = useRef<number | null>(null);
  const reflowScrollPendingRef = useRef(false);
  const reflowSettleFrameRef = useRef<number | null>(null);
  const previousViewportWidthRef = useRef(0);
  const rowsRef = useRef<FeedRow[]>([]);

  // Capture saved scroll position once per threadId for initial mount/switch restoration.
  const [savedScrollForThread, setSavedScrollForThread] = useState(() => ({
    threadId: threadKey,
    saved: threadId ? getThreadScrollPosition(threadId) : undefined,
  }));
  if (savedScrollForThread.threadId !== threadKey) {
    setSavedScrollForThread({ threadId: threadKey, saved: threadId ? getThreadScrollPosition(threadId) : undefined });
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
    setShowSpinner(false);
    setIsAtEnd(true);
    setShowJumpButton(false);
    setDraftNote(undefined);
    setFiles([]);
    setChoice(undefined);
    setActionError(undefined);
    setDismissedRunId(undefined);
    setAnchorMessageId(null);
    setSendingWithKeyboard(false);
    setActiveAssistantMenu(null);
    expandedToolKeysRef.current = new Set();
    if (landingFallbackRef.current !== null) {
      clearTimeout(landingFallbackRef.current);
      landingFallbackRef.current = null;
    }
    return () => {
      if (threadId) persistScrollPosition(threadId);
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
    if (!threadId || loaded || !online || messages.length > 0) {
      setShowSpinner(false);
      return;
    }
    const timer = setTimeout(() => setShowSpinner(true), SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loaded, messages.length, online, threadId]);

  const refreshThread = threadData.refresh;
  useEffect(() => {
    if (!online) return;
    let prevStreaming = pod.getSnapshot().streaming;
    return pod.subscribeState(() => {
      const snap = pod.getSnapshot();
      if (snap.state === "online" && snap.streaming !== prevStreaming) {
        prevStreaming = snap.streaming;
        void refreshThread();
      } else {
        prevStreaming = snap.streaming;
      }
    });
  }, [online, refreshThread, threadId]);

  const newestId = messages[0]?.id;
  useEffect(() => {
    if (!online || !threadId) return;
    const timer = setTimeout(() => void pod.rpc("threads.markRead", { threadId }).catch(() => undefined), 400);
    return () => clearTimeout(timer);
  }, [online, newestId, threadId]);

  // Haptics on run done / failed while this chat is open (never on initial mount or thread switch).
  const observedRunRef = useRef<{ threadId: string; activeRunId?: string }>({ threadId: threadKey });
  useEffect(() => {
    const prev = observedRunRef.current;
    if (prev.threadId !== threadKey) {
      observedRunRef.current = { threadId: threadKey, activeRunId: activeRun?.id };
      return;
    }
    if (prev.activeRunId && !activeRun && lastRun?.id === prev.activeRunId) {
      if (lastRun.status === "completed") hapticSuccess();
      else if (lastRun.status === "failed") hapticWarning();
    }
    observedRunRef.current = { threadId: threadKey, activeRunId: activeRun?.id };
  }, [activeRun, lastRun, threadKey]);

  async function send(deliveryMode?: MessageDelivery) {
    const { draft: text, files: attached } = latest.current;
    const content = text.trim();
    if ((!content && !attached.length) || readOnly || creatingThreadRef.current) return;
    let targetThreadId = threadId;
    if (!targetThreadId) {
      if (!onCreateThread) return;
      if (!online) return; // The line above the composer says why, and the arrow is off.
      creatingThreadRef.current = true;
      try {
        targetThreadId = await onCreateThread(choice);
        threadIdRef.current = targetThreadId;
      } catch (failure) {
        setActionError(failure);
        return;
      } finally {
        creatingThreadRef.current = false;
      }
    }
    const hasUserMessage =
      messages.some((message) => message.authorType === "owner") || threadOutbox.length > 0;
    const hasStartedTurn = runs.length > 0 || Boolean(activeRun || lastRun);
    const keyboardVisible = KeyboardController.isVisible();
    try {
      const submitted = outbox.send({
        threadId: targetThreadId,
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
      setActionError(undefined);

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
        // Hold maintainScrollAtEnd off during keyboard close only on iOS (T3 Code ThreadDetailScreen.tsx:1769):
        // on Android, disabling maintainScrollAtEnd drops end-following when ActiveRunBar mounts right after send.
        const useIosKeyboardHandshake = Platform.OS === "ios" && hasUserMessage && isAtEnd;
        if (useIosKeyboardHandshake) {
          setSendingWithKeyboard(true);
        } else {
          composerInputRef.current?.blur();
        }
        requestAnimationFrame(() => {
          if (threadIdRef.current !== targetThreadId) return;
          void KeyboardController.dismiss()
            .then(() => {
              if (useIosKeyboardHandshake) setSendingWithKeyboard(false);
              if (threadIdRef.current !== targetThreadId) return;
              // On Android, animated scrollToEnd triggers PlatformAdjustBreaksScroll in LegendList
              // which stalls live streaming growth adjustments if tokens arrive during the animation.
              return scrollMessageToEnd({
                animated: Platform.OS === "ios" && !reducedMotion,
                closeKeyboard: false,
              });
            })
            .catch(() => {
              if (useIosKeyboardHandshake) setSendingWithKeyboard(false);
              freeze.set(false);
            });
        });
      } else {
        requestAnimationFrame(() => {
          if (threadIdRef.current !== targetThreadId) return;
          void scrollMessageToEnd({
            animated: Platform.OS === "ios" && !reducedMotion,
            closeKeyboard: false,
          }).catch(() => {
            freeze.set(false);
          });
        });
      }
    } catch (failure) {
      setActionError(failure);
    }
  }

  const pickAttachmentKind = useCallback(async (kind: "photos" | "files") => {
    try {
      const picked = await pickFiles(kind);
      const large = picked.filter((file) => (file.sizeBytes ?? 0) > MAX_ATTACHMENT_BYTES);
      if (large.length) {
        setActionError(`${large.map((file) => file.name).join(", ")}: attachments can be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
      }
      const valid = picked.filter((file) => !large.includes(file));
      if (valid.length) setFiles((current) => [...current, ...valid]);
    } catch (failure) {
      setActionError(failure);
    }
  }, []);

  async function cancelRun() {
    if (!activeRun || cancelling) return;
    setCancelling(true);
    try { await streamStore.cancelRun(activeRun.id); } catch (failure) { setActionError(failure); } finally { setCancelling(false); }
  }

  async function continueRun() {
    if (!activeRun || continuing) return;
    setContinuing(true);
    try { await streamStore.continueRunHere(activeRun.id); } catch (failure) { setActionError(failure); } finally { setContinuing(false); }
  }

  const retry = useCallback(async () => {
    if (retrying || !threadId) return;
    setRetrying(true);
    setActionError(undefined);
    try { await streamStore.retryThread(threadId); } catch (failure) { setActionError(failure); } finally { setRetrying(false); }
  }, [retrying, threadId]);

  const runMissed = useCallback(async (run: AgentRun) => {
    if (retrying || !threadId) return;
    setRetrying(true);
    setActionError(undefined);
    try {
      if (run.triggerId) {
        await pod.callSystem("triggers.runNow", { id: run.triggerId });
      } else {
        await streamStore.retryThread(threadId);
      }
    } catch (failure) {
      setActionError(failure);
    } finally {
      setRetrying(false);
    }
  }, [retrying, threadId]);

  const commandsRunning = runningCommands(liveToolCalls).length > 0;
  const waits = useMemo(() => {
    if (!threadId || activeRun?.status !== "running" || !queuedRuns?.length) return undefined;
    const live = streamStore.getStreamingMessage(threadId);
    if (!live || live.runId !== activeRun.id) return undefined;
    const who = whoWaits(queuedRuns, threadId, messages);
    const what = who && callsInTheWay(liveToolCalls).map(toolCallName).join(", ");
    return who && what ? { who, what } : undefined;
  }, [activeRun, liveToolCalls, messages, queuedRuns, threadId]);

  // Keep references stable during streaming so `timeline()` hits its WeakMap history cache.
  const knownRuns = useMemo(
    () => mergeRuns(runs, [lastRun, activeRun, ...(queuedRuns ?? [])].filter((run): run is AgentRun => Boolean(run))),
    [activeRun, lastRun, queuedRuns, runs],
  );
  const allRunsForHandoffs = useMemo(
    () => mergeRuns(knownRuns, Object.values(activeRunsMap)),
    [activeRunsMap, knownRuns],
  );
  const liveList = useMemo<LiveMessage[] | undefined>(() => {
    if (!threadId || !streamingMessageId || messages.some((message) => message.id === streamingMessageId)) return undefined;
    const snap = streamStore.getStreamingMessage(threadId);
    if (!snap || snap.messageId !== streamingMessageId) return undefined;
    // Keep text empty here: `LiveMessageRow` subscribes directly to `useStreamingMessage(threadId)` so
    // `timeline()` and `ChatConversation` do 0 re-renders on streamed text deltas.
    return [{
      threadId,
      runId: snap.runId as LiveMessage["runId"],
      messageId: snap.messageId as MessageId,
      text: "",
      tools: snap.tools,
      ...(snap.uis?.length && { uis: snap.uis }),
    }];
  }, [liveToolCalls, messages, streamingMessageId, threadId]);

  const timelineRows = useMemo(
    () => threadId ? timeline({
      threadId,
      messages,
      runs: allRunsForHandoffs,
      live: liveList,
      uis: storedUis,
      handoffs: childHandoffs,
      secretRequests: allPendingSecrets,
      moved,
      hasOlder: Boolean(cursor),
    }) : [],
    [allPendingSecrets, allRunsForHandoffs, childHandoffs, cursor, liveList, moved, messages, storedUis, threadId],
  );

  const liveCommittedLayout = useStreamingCommittedLayout(threadId, storedUis);

  const threadOutbox = useMemo(
    () => threadOutboxAll.filter((entry) => !messages.some((message) => message.id === entry.id)),
    [messages, threadOutboxAll],
  );

  const transcriptItems = useMemo<TranscriptItem[]>(() => {
    const pendingSecretRows: TranscriptItem[] = pendingSecrets.map((request) => ({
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
  }, [pendingSecrets, threadOutbox, timelineRows]);

  const lastAssistantMessageId = useMemo<MessageId | undefined>(() => {
    if (activeRun) return undefined;
    for (let i = transcriptItems.length - 1; i >= 0; i--) {
      const row = transcriptItems[i]!;
      if (row.kind === "message" && row.message.authorType === "agent") return row.message.id;
    }
    return undefined;
  }, [activeRun, transcriptItems]);

  // On native route transitions opening at the end, expand & mount only the newest first-screen window
  // on frame 1 (avoids splitting & inflating all 40 cached messages during the slide-in transition);
  // remaining cached rows expand and prepend cleanly with MVCP once the transition settles.
  const canStageHistory = Platform.OS !== "web" && typeof InteractionManager?.runAfterInteractions === "function";
  const openingAtEnd = !savedScrollForThread.saved || savedScrollForThread.saved.atEnd;
  const fullHistoryReady = !canStageHistory || fullHistoryReadyKey === threadKey || !openingAtEnd;

  const stagedTranscriptItems = useMemo(
    () =>
      !fullHistoryReady && transcriptItems.length > INITIAL_FEED_TRANSCRIPT_ITEMS
        ? transcriptItems.slice(transcriptItems.length - INITIAL_FEED_TRANSCRIPT_ITEMS)
        : transcriptItems,
    [fullHistoryReady, transcriptItems],
  );

  const rows = useMemo<FeedRow[]>(
    () =>
      expandTranscriptRows(stagedTranscriptItems, {
        lastAssistantMessageId,
        liveLayout: liveCommittedLayout,
        uis: storedUis,
      }),
    [lastAssistantMessageId, liveCommittedLayout, stagedTranscriptItems, storedUis],
  );
  rowsRef.current = rows;

  // Distinguish empty vs populated dataset so opening an uncached chat still triggers initialScrollAtEnd
  // once its first page arrives.
  const feedDataKey = rows.length > 0 ? threadKey : `${threadKey}:empty`;
  const settling = rows.length > 0 && landedListKey !== feedDataKey;
  const initialScroll = useMemo(
    () => resolveThreadInitialScroll(rows, savedScrollForThread.saved),
    // Resolve once for the initial rows of this thread; later updates use MVCP/end-following.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feedDataKey, savedScrollForThread],
  );

  const visibleRows = useMemo(
    () => sliceInitialFeedRows(rows, fullHistoryReady, initialScroll.initialScrollAtEnd),
    [fullHistoryReady, initialScroll.initialScrollAtEnd, rows],
  );
  rowsRef.current = visibleRows as FeedRow[];

  useEffect(() => {
    if (fullHistoryReady || rows.length === 0) return;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setFullHistoryReadyKey(threadKey);
    };
    const handle = InteractionManager.runAfterInteractions(finish);
    const timer = setTimeout(finish, 360);
    return () => {
      done = true;
      handle.cancel();
      clearTimeout(timer);
    };
  }, [fullHistoryReady, rows.length, threadKey]);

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
    isAtEndRef.current = nextAtEnd;
    setIsAtEnd((prev) => (prev === nextAtEnd ? prev : nextAtEnd));
    const suppressJump = !isDraggingRef.current && Date.now() < suppressJumpUntilRef.current;
    const nextShowJump =
      !settling && !suppressJump && !state.isAtEnd && !state.isFollowingEnd && state.distanceFromEnd > JUMP_LATEST_DISTANCE_PX;
    setShowJumpButton((prev) => (prev === nextShowJump ? prev : nextShowJump));
  }, [feedDataKey, initialScroll.initialScrollAtEnd, settling]);

  const reportMetricsRef = useRef(reportMetrics);
  reportMetricsRef.current = reportMetrics;
  const settlingRef = useRef(settling);
  settlingRef.current = settling;
  const showJumpButtonRef = useRef(showJumpButton);
  showJumpButtonRef.current = showJumpButton;
  const loadedListKeyRef = useRef(loadedListKey);
  loadedListKeyRef.current = loadedListKey;
  const feedDataKeyRef = useRef(feedDataKey);
  feedDataKeyRef.current = feedDataKey;

  const anchoredEndSpace = useMemo(
    () =>
      resolveAnchoredEndSpace(rows, anchorMessageId, (row) => row.messageId ?? null),
    [anchorMessageId, rows],
  );

  const olderError = loaded && cursor ? threadData.error : undefined;
  const composerError = actionError ?? (!loaded ? threadData.error : undefined);

  const historyHasMore = Boolean(cursor) && online;
  const historyLeadingItemId = rows[0]?.key ?? null;
  const historyAutoLoadSuppressed =
    settling ||
    !fullHistoryReady ||
    loadedListKey !== feedDataKey ||
    anchoredEndSpace !== undefined ||
    reflowAnchorRef.current !== null ||
    reflowScrollPendingRef.current;

  const historySnapshotRef = useRef({
    hasMore: historyHasMore,
    loading: loadingOlder,
    error: olderError ?? null,
    cursor: cursor ?? null,
    leadingItemId: historyLeadingItemId,
    suppressed: historyAutoLoadSuppressed,
    loadOlder,
  });
  historySnapshotRef.current = {
    hasMore: historyHasMore,
    loading: loadingOlder,
    error: olderError ?? null,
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

  const clampAndroidEndOvershoot = useCallback(() => {
    if (Platform.OS !== "android" || isDraggingRef.current || settlingRef.current) return;
    const list = listRef.current;
    const state = list?.getState();
    if (!list || !state) return;
    const clamped = resolveClampedEndOffset({
      scroll: state.scroll,
      contentLength: state.contentLength,
      scrollLength: state.scrollLength,
    });
    if (clamped === null) return;
    // Never call scrollToOffset while following end (it disarms isFollowingEnd); use scrollToEnd instead.
    if (state.isFollowingEnd || state.isAtEnd) {
      void list.scrollToEnd({ animated: false });
    } else {
      void list.scrollToOffset({ offset: clamped, animated: false });
    }
  }, []);

  // Suppress the transient "↓" button flash while the keyboard opens from the end of the chat,
  // and settle any leftover gap from Android IME suggestion bars once the keyboard finishes opening.
  const handleKeyboardOpening = useCallback(() => {
    if (isDraggingRef.current || settlingRef.current) return;
    const state = listRef.current?.getState();
    const atEndNow = isAtEndRef.current || Boolean(state?.isAtEnd || state?.isFollowingEnd);
    if (!atEndNow) return;
    suppressJumpUntilRef.current = Date.now() + 550;
    setShowJumpButton(false);
  }, []);

  const handleKeyboardOpened = useCallback(() => {
    if (isDraggingRef.current || settlingRef.current) return;
    if (Date.now() > suppressJumpUntilRef.current) return;
    const list = listRef.current;
    const state = list?.getState();
    if (list && state && state.distanceFromEnd > 2) {
      void list.scrollToEnd({ animated: false });
    }
    setShowJumpButton(false);
  }, []);

  useKeyboardHandler(
    {
      onStart: (event) => {
        "worklet";
        if (event.height > 0) runOnJS(handleKeyboardOpening)();
      },
      onEnd: (event) => {
        "worklet";
        if (event.height > 0) runOnJS(handleKeyboardOpened)();
      },
    },
    [handleKeyboardOpened, handleKeyboardOpening],
  );

  // Re-clamp on foreground resume and keyboard show/hide on Android so ScrollView/LegendList never drift past real end.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const onForeground = AppState?.addEventListener?.("change", (next) => {
      if (next === "active") {
        requestAnimationFrame(() => {
          const list = listRef.current;
          const state = list?.getState();
          if (list && state && (state.isFollowingEnd || state.isAtEnd)) {
            void list.scrollToEnd({ animated: false });
          } else {
            clampAndroidEndOvershoot();
          }
        });
      }
    });
    const onKeyboardShow = Keyboard?.addListener?.("keyboardDidShow", () => {
      requestAnimationFrame(handleKeyboardOpened);
    });
    const onKeyboardHide = Keyboard?.addListener?.("keyboardDidHide", () => {
      requestAnimationFrame(clampAndroidEndOvershoot);
    });
    return () => {
      onForeground?.remove();
      onKeyboardShow?.remove();
      onKeyboardHide?.remove();
    };
  }, [clampAndroidEndOvershoot, handleKeyboardOpened]);

  // Subscribe to LegendList's end state and size updates to report metrics and settle history loads.
  useLayoutEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    const onMetric = () => reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current);
    const onTotalSize = () => {
      clampAndroidEndOvershoot();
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
  }, [clampAndroidEndOvershoot, feedDataKey, scheduleHistorySettle]);

  // Sync history auto-loader with thread switches, cursor changes, load completion, and layout settle.
  useEffect(() => {
    if (autoLoadThreadRef.current !== threadKey) {
      autoLoadThreadRef.current = threadKey;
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
    const { nativeEvent } = event;
    if (settlingRef.current) {
      reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current);
      return;
    }
    const distanceFromEnd = Math.max(
      0,
      nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height - nativeEvent.contentOffset.y,
    );
    if ((distanceFromEnd > JUMP_LATEST_DISTANCE_PX) !== showJumpButtonRef.current) {
      reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current);
    }
    const nearTop = nativeEvent.contentOffset.y <= Math.max(nativeEvent.layoutMeasurement.height * 3.5, 2200);
    if (historyAutoLoadRef.current.phase !== "idle" || (historySnapshotRef.current.hasMore && nearTop)) {
      dispatchHistoryAutoLoad(
        isDraggingRef.current && nativeEvent.contentOffset.y <= 2 ? "intent-up" : "scroll",
        nativeEvent,
      );
    }
  }, [dispatchHistoryAutoLoad]);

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
    setShowJumpButton(false);
  }, []);

  const openThread = useCallback((targetId: ThreadId) => {
    router.push(`/thread/${targetId}` as Href);
  }, [router]);

  const jumpToMessage = useCallback((messageId: string) => {
    const index = rowsRef.current.findIndex((row) => feedRowMatchesMessageId(row, messageId));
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
    setActionError(undefined);
    composerInputRef.current?.focus();
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [readOnly, setDraft]);

  const submitSecret = useCallback(
    (id: string, values: Record<string, string>) => streamStore.submitSecret(id, values),
    [],
  );
  const cancelSecret = useCallback((id: string) => streamStore.cancelSecret(id), []);

  const handleToolExpandedChange = useCallback((key: string, expanded: boolean) => {
    if (expanded) expandedToolKeysRef.current.add(key);
    else expandedToolKeysRef.current.delete(key);
  }, []);

  const openAssistantMenu = useCallback(
    (meta: AssistantMessageMeta, anchorKey: string) => {
      preserveDisclosurePosition(anchorKey, true);
      setActiveAssistantMenu(meta);
    },
    [preserveDisclosurePosition],
  );

  const getFixedItemSize = useCallback((item: FeedRow) => {
    return resolveChatFixedItemSize(item, expandedToolKeysRef.current, PixelRatio.getFontScale());
  }, []);

  const callbacks = useMemo<TranscriptRowCallbacks>(() => ({
    roleName,
    commandsRunning,
    retrying,
    dismissedRunId,
    lastAssistantKey: lastAssistantMessageId,
    uis: storedUis,
    machineLabelFor,
    retryLabelFor,
    onLoadDetails: loadDetails,
    onPreservePosition: preserveDisclosurePosition,
    onToolExpandedChange: handleToolExpandedChange,
    onRetryRun: () => void retry(),
    onRunMissed: (run) => void runMissed(run),
    onDismissRun: setDismissedRunId,
    onRetryOutbox: retryOutbox,
    onDiscardOutbox: discardOutbox,
    onSubmitSecret: submitSecret,
    onCancelSecret: cancelSecret,
    onOpenThread: openThread,
    onOpenAssistantMenu: openAssistantMenu,
    onJumpToMessage: jumpToMessage,
    onDraftMessage: draftFromView,
  }), [
    cancelSecret, commandsRunning, discardOutbox, dismissedRunId, draftFromView, handleToolExpandedChange, jumpToMessage, lastAssistantMessageId, loadDetails,
    machineLabelFor, openAssistantMenu, openThread, preserveDisclosurePosition, retry, retryLabelFor, retryOutbox, retrying, roleName, runMissed, storedUis, submitSecret,
  ]);

  const renderItem = useCallback(
    ({ item }: { item: FeedRow }) => (
      <View style={rowSpacingStyle(item)}>
        <FeedRowView row={item} callbacks={callbacks} />
      </View>
    ),
    [callbacks],
  );

  const keyExtractor = useCallback((row: FeedRow) => row.key, []);

  // Fixed-height history header so toggling the loading indicator never shifts content below.
  const topOfHistory = topContent || cursor || olderError || loadingOlder ? (
    <View style={{ gap: 12, paddingBottom: 8 }}>
      {topContent}
      {cursor || olderError || loadingOlder ? (
        <View style={{ minHeight: HISTORY_HEADER_HEIGHT, alignItems: "center", justifyContent: "center" }}>
          {olderError ? (
            <ErrorLine error={olderError} onRetry={() => void loadOlder()} retrying={loadingOlder} />
          ) : loadingOlder ? (
            <ActivityIndicator size="small" color={c.muted} />
          ) : null}
        </View>
      ) : null}
    </View>
  ) : null;

  // Quiet running state & active background work live at the end of the feed (never as cards above the composer).
  const feedFooter = activeRun || childHandoffs.length > 0 ? (
    <View style={{ gap: 8, paddingBottom: 6 }}>
      {activeRun ? (
        <ActiveRunBar
          run={activeRun}
          doing={doing}
          pause={pauseFor(activeRun)}
          waits={waits}
          machineLabel={machineLabelFor(activeRun.podId)}
          cancelling={cancelling}
          onCancel={() => void cancelRun()}
          continuing={continuing}
          onContinue={activeRun.podId !== NOBODY ? () => void continueRun() : undefined}
        />
      ) : null}
      {threadId && childHandoffs.length > 0 ? (
        <BackgroundWork
          parentThreadId={threadId}
          threads={childHandoffs}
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
    if (Platform.OS !== "web") {
      // Measure on the UI thread via Reanimated so composer growth/keyboard transitions never re-render this screen.
      runOnUI(measureComposerOverlay)();
    } else {
      contentInsetEndAdjustment.set(height + FEED_END_GAP);
    }
    if (Platform.OS === "web" || rowsRef.current.length === 0) {
      setComposerOverlayHeight((current) => (Math.abs(current - height) > 1 ? height : current));
    }
  }, [contentInsetEndAdjustment]);

  const attachList = useCallback((list: LegendListRef | null) => {
    listRef.current = list;
    const bottom = contentInsetEndAdjustment.get();
    if (list && bottom > 0) list.reportContentInset({ bottom });
  }, [contentInsetEndAdjustment]);

  const activePause = activeRun ? pauseFor(activeRun) : undefined;
  const composerPlaceholder = commandsRunning
    ? "Message Helm… commands go on"
    : readOnly
      ? "This chat is archived"
      : "Message Helm…";

  const showJumpLatest = showJumpButton && !settling && rows.length > 0;
  const showSecretJumpBar = !isAtEnd && !settling && pendingSecrets.length > 0;

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flex: 1 }} onLayout={handleViewportLayout}>
        <KeyboardAwareLegendList
          ref={attachList}
          dataKey={feedDataKey}
          style={settling ? { flex: 1, opacity: 0 } : { flex: 1 }}
          data={visibleRows as FeedRow[]}
          extraData={callbacks}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          getItemType={getFeedItemType}
          getFixedItemSize={getFixedItemSize}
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
          scrollEventThrottle={32}
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: Platform.OS === "web" ? composerOverlayHeight + FEED_END_GAP : 6,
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
            suppressJumpUntilRef.current = 0;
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
            if (!settling) {
              reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current);
              if (threadId) persistScrollPosition(threadId);
            }
          }}
          onMomentumScrollEnd={() => {
            if (!settling) {
              reportMetricsRef.current(loadedListKeyRef.current === feedDataKeyRef.current);
              if (threadId) persistScrollPosition(threadId);
            }
          }}
        />

        {rows.length === 0 ? (
          <View
            pointerEvents="box-none"
            style={[
              StyleSheet.absoluteFill,
              { justifyContent: "center", paddingHorizontal: 16, paddingBottom: composerOverlayHeight },
            ]}
          >
            {!threadId || loaded || !online ? (
              <EmptyState
                title={online ? "What should Helm do?" : "Offline"}
                body={
                  online
                    ? "Write or speak. Helm goes on working when you close the app."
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
          style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
        >
          {showSecretJumpBar ? (
            <PendingSecretJumpBar
              requests={pendingSecrets}
              onJump={() => {
                hapticSelection();
                scrollToBottom(true);
              }}
            />
          ) : showJumpLatest ? (
            <View pointerEvents="box-none" style={{ alignItems: "center", paddingBottom: 4 }}>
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
                  borderWidth: 1,
                  borderColor: c.lineStrong,
                  backgroundColor: pressed ? c.surface : (c.sheet === c.surface ? c.press : c.sheet),
                  shadowColor: "#000000",
                  shadowOpacity: 0.28,
                  shadowRadius: 6,
                  shadowOffset: { width: 0, height: 2 },
                  elevation: 4,
                })}
              >
                <Icon name="arrow-down" size={18} color={c.text} />
              </Pressable>
            </View>
          ) : null}

          <View pointerEvents="none" style={{ height: COMPOSER_FADE_HEIGHT, width: "100%" }}>
            <Svg width="100%" height={COMPOSER_FADE_HEIGHT}>
              <Defs>
                <LinearGradient id={composerFadeId} x1="0%" x2="0%" y1="0%" y2="100%">
                  <Stop offset={0} stopColor={c.canvas} stopOpacity={0} />
                  <Stop offset={1} stopColor={c.canvas} stopOpacity={1} />
                </LinearGradient>
              </Defs>
              <Rect width="100%" height={COMPOSER_FADE_HEIGHT} fill={`url(#${composerFadeId})`} />
            </Svg>
          </View>

          <Animated.View
            ref={composerOverlayRef}
            onLayout={handleComposerOverlayLayout}
            style={{ backgroundColor: c.canvas, paddingBottom: bottomInset }}
          >
            {composerError ? (
              <View style={{ paddingHorizontal: space.md, paddingTop: 4 }}>
                <ErrorLine error={composerError} onDismiss={() => setActionError(undefined)} />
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
                  {podState === "unpaired"
                    ? "Connect a computer to chat."
                    : threadId
                      ? "Messages wait on this phone and are sent when Helm reconnects."
                      : "You can start a new chat when Helm reconnects. What you write stays here."}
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
              disabled={readOnly || podState === "unpaired"}
              offline={!online}
              sendBlocked={!online && !threadId}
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
          </Animated.View>
        </Animated.View>
      </KeyboardStickyView>

      <RunOnSheet visible={runOnSheetOpen} value={runOn} onPick={setChoice} onClose={() => setRunOnSheetOpen(false)} />
      {activeAssistantMenu ? (
        <AssistantMessageMenu
          meta={activeAssistantMenu}
          machineLabel={machineLabelFor(activeAssistantMenu.message?.podId)}
          retrying={retrying}
          onRetryRun={() => void retry()}
          onClose={() => setActiveAssistantMenu(null)}
        />
      ) : null}
    </View>
  );
}
