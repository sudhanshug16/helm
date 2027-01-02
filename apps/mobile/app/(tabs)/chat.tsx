import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  TextInput,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { useFocusEffect, useRouter } from "expo-router";
import type { AgentRole, Thread, ThreadId, ThreadSearchHit } from "@helm/protocol";
import { formatElapsed } from "../../src/components/chat";
import {
  Button,
  DelayedSpinner,
  EmptyState,
  ErrorLine,
  Field,
  Icon,
  IconButton,
  Menu,
  ScreenHeader,
  Sheet,
  StatusDot,
  Text,
  type MenuItem,
} from "../../src/components/kit";
import { ChatSwipeRow } from "../../src/components/home/ChatSwipeRow";
import { UndoBar } from "../../src/components/home/UndoBar";
import {
  buildChatListSlots,
  chatListSlotsAreEqual,
  formatRowTime,
  mergeSearchResults,
  searchLocalChats,
  stabilizeChatListItems,
  type ChatFilter,
  type ChatListSlot,
  type ChatSearchResult,
  type OrderLockSnapshot,
} from "../../src/lib/chat-list-model";
import { copyText } from "../../src/lib/clipboard";
import {
  chats,
  pod,
  prefetchThread,
  streamStore,
  useActiveRuns,
  useConnection,
  useDictation,
  useOutbox,
  usePendingSecrets,
  usePolled,
  useSavedPods,
  useThreadIds,
  useUnreadCount,
} from "../../src/lib/helm";
import { UNKNOWN_PHONE } from "../../src/lib/pod-client";
import { onTabScrollToTop } from "../../src/lib/tab-scroll";
import { layout, radius, space, typeScale, useThemeColors } from "../../src/lib/theme";

export { formatRowTime as timeAgo } from "../../src/lib/chat-list-model";

const ESTIMATED_ROW_HEIGHT = layout.chatRowHeight;
const DRAW_DISTANCE = 800;

function isCanceledError(failure: unknown): boolean {
  if (failure instanceof Error) {
    if (failure.name === "AbortError") return true;
    const msg = failure.message.toLowerCase();
    if (msg.includes("pod request canceled") || msg.includes("pod connection changed") || msg.includes("aborted")) {
      return true;
    }
  }
  return false;
}

interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

export default function ChatScreen() {
  const router = useRouter();
  const c = useThemeColors();
  const { fontScale } = useWindowDimensions();
  const estimatedRowHeight = Math.round(ESTIMATED_ROW_HEIGHT * Math.max(1, fontScale));

  // Fine-grained subscriptions from xd/phone-data: never re-renders on streamed tokens or unrelated slices.
  const connection = useConnection();
  const pods = useSavedPods();
  const unreadCount = useUnreadCount();
  const activeRuns = useActiveRuns();
  const pendingSecrets = usePendingSecrets();
  const outbox = useOutbox();

  const live = connection.state === "online";
  /** It answers, but not to this phone: trying again does not help. */
  const unknownHere = !live && connection.error === UNKNOWN_PHONE;
  const activeComputerName = pods.find((saved) => saved.url === connection.url)?.name || "Your computer";

  const [filter, setFilter] = useState<ChatFilter>("active");
  const status = filter === "archived" ? "archived" : "active";
  const { ids: threadIds, loaded: listLoaded, error: threadsError } = useThreadIds(status);
  const [roles, setRoles] = useState<AgentRole[]>(() => pod.cached("agents.list", {})?.roles ?? []);
  const [scheduleByThreadId, setScheduleByThreadId] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [error, setError] = useState<unknown>();
  // The line about being offline says it already, and what failed because of it is old when the computer is back.
  useEffect(() => setError(undefined), [live]);

  // Search state (instant local + debounced remote)
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [remoteHits, setRemoteHits] = useState<ThreadSearchHit[]>();
  const [searchingRemote, setSearchingRemote] = useState(false);
  const searchInputRef = useRef<TextInput>(null);

  // Menus & sheets
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [actionThread, setActionThread] = useState<Thread>();
  const [renameThread, setRenameThread] = useState<Thread>();
  const [renameText, setRenameText] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<unknown>();
  const [talkOpen, setTalkOpen] = useState(false);
  const [toast, setToast] = useState<ToastState>();
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dictation = useDictation();
  const { controller } = dictation;

  // Ref-based scroll/touch lock so starting or ending a fling causes ZERO React re-renders!
  const listRef = useRef<LegendListRef>(null);
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const lockSnapshotRef = useRef<OrderLockSnapshot | null>(null);
  const touchReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchingRef = useRef(false);
  const scrollingRef = useRef(false);
  const scrolledAwayRef = useRef(false);
  const swipeOpenRef = useRef(false);
  const hasDeferredOrderRef = useRef(false);
  const [orderFlushTick, setOrderFlushTick] = useState(0);

  const isInteractionLocked = () =>
    touchingRef.current ||
    scrollingRef.current ||
    scrolledAwayRef.current ||
    swipeOpenRef.current ||
    Boolean(actionThread) ||
    Boolean(renameThread);

  const flushOrderIfUnlocked = useCallback(() => {
    if (!hasDeferredOrderRef.current) return;
    if (
      !touchingRef.current &&
      !scrollingRef.current &&
      !scrolledAwayRef.current &&
      !swipeOpenRef.current
    ) {
      hasDeferredOrderRef.current = false;
      setOrderFlushTick((v) => v + 1);
    }
  }, []);

  const showToast = useCallback((next: ToastState, durationMs = 4500) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(next);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(undefined);
    }, durationMs);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    if (touchReleaseTimerRef.current) clearTimeout(touchReleaseTimerRef.current);
    if (scrollSettleTimerRef.current) clearTimeout(scrollSettleTimerRef.current);
  }, []);

  const loadRoles = useCallback(async () => {
    if (!live) return;
    const { revision } = pod.getSnapshot();
    const [agents, triggers] = await Promise.all([
      pod.rpc("agents.list", {}).catch(() => undefined),
      pod.callSystem("triggers.list", {}).catch(() => undefined),
    ]);
    if (pod.getSnapshot().revision !== revision) return;
    if (agents) setRoles(agents.roles);
    if (triggers) {
      const next: Record<string, string> = {};
      for (const item of triggers.items) {
        if (item.threadId && item.inWords) next[item.threadId] = item.inWords;
      }
      setScheduleByThreadId((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(next);
        if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) {
          return prev;
        }
        return next;
      });
    }
  }, [live]);

  useFocusEffect(useCallback(() => {
    void loadRoles();
  }, [loadRoles, connection.revision, connection.streaming]));

  useEffect(() => (status === "archived" ? streamStore.watchArchived() : undefined), [status]);
  useEffect(() => {
    if (live && !pod.getSnapshot().streaming) void streamStore.refreshThreads(status);
  }, [live, status]);
  useEffect(() => {
    if (threadsError) setError(threadsError.message);
  }, [threadsError]);

  // Active tab press scrolls smoothly to top and unlocks any deferred order.
  useEffect(() => onTabScrollToTop("chat", () => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
    scrolledAwayRef.current = false;
    scrollingRef.current = false;
    flushOrderIfUnlocked();
  }), [flushOrderIfUnlocked]);

  // Debounced remote search (runs alongside instant local results).
  useEffect(() => {
    const text = search.trim();
    if (!text) {
      setRemoteHits(undefined);
      setSearchingRemote(false);
      return;
    }
    if (!live) {
      setSearchingRemote(false);
      return;
    }
    let active = true;
    setSearchingRemote(true);
    const timer = setTimeout(() => {
      void pod.rpc("threads.search", { query: text.slice(0, 200), limit: 25 })
        .then((result) => {
          if (active) setRemoteHits(result.items);
        })
        .catch((failure) => {
          if (active && !isCanceledError(failure)) setError(failure);
        })
        .finally(() => {
          if (active) setSearchingRemote(false);
        });
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [live, search]);

  // Tick only when any visible thread's formatted relative time changes (0 renders on no-op health polls).
  const timeStampTick = usePolled(() => {
    const items = streamStore.getSnapshot().threads[status]?.items;
    return items ? items.map((t) => formatRowTime(t.updatedAt)).join(",") : "";
  });

  const primaryRoleName = roles[0]?.name;

  const rawSlots = useMemo(() => {
    void timeStampTick;
    return buildChatListSlots({
      ids: threadIds,
      getThread: (id) => streamStore.getThread(id),
      filter,
      activeRuns,
      pendingSecrets,
      outbox,
    });
  }, [activeRuns, filter, outbox, pendingSecrets, threadIds, timeStampTick]);

  const stabilized = useMemo(() => {
    void orderFlushTick;
    const locked = isInteractionLocked();
    const result = stabilizeChatListItems(rawSlots, filter, locked, lockSnapshotRef.current);
    lockSnapshotRef.current = result.snapshot;
    hasDeferredOrderRef.current = result.hasDeferredChanges;
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref lock state is intentionally flushed via orderFlushTick
  }, [actionThread, filter, orderFlushTick, rawSlots, renameThread]);

  // Instant local search from what the phone already has, seamlessly merged with remote results.
  const hasSearchQuery = search.trim().length > 0;
  const searchResults = useMemo<ChatSearchResult[]>(() => {
    if (!hasSearchQuery) return [];
    const pool = new Map<string, Thread>();
    const snapThreads = streamStore.getSnapshot().threads;
    for (const t of snapThreads.active?.items ?? []) pool.set(t.id, t);
    for (const t of snapThreads.archived?.items ?? []) if (!pool.has(t.id)) pool.set(t.id, t);
    for (const t of chats.threads("active", 200)) if (!pool.has(t.id)) pool.set(t.id, t);
    for (const t of chats.threads("archived", 100)) if (!pool.has(t.id)) pool.set(t.id, t);
    const local = searchLocalChats(
      [...pool.values()],
      search,
      (id) => chats.messages(id, 12),
      30,
    );
    return mergeSearchResults(local, remoteHits, search);
  }, [hasSearchQuery, remoteHits, search]);

  const handleSwipeableWillOpen = useCallback((methods: SwipeableMethods) => {
    if (openSwipeableRef.current && openSwipeableRef.current !== methods) {
      openSwipeableRef.current.close();
    }
    openSwipeableRef.current = methods;
    swipeOpenRef.current = true;
  }, []);

  const handleSwipeableClose = useCallback((methods: SwipeableMethods) => {
    if (openSwipeableRef.current === methods) {
      openSwipeableRef.current = null;
      swipeOpenRef.current = false;
      flushOrderIfUnlocked();
    }
  }, [flushOrderIfUnlocked]);

  const scheduleScrollSettle = useCallback((delayMs: number) => {
    if (scrollSettleTimerRef.current) clearTimeout(scrollSettleTimerRef.current);
    scrollSettleTimerRef.current = setTimeout(() => {
      scrollSettleTimerRef.current = null;
      scrollingRef.current = false;
      flushOrderIfUnlocked();
    }, delayMs);
  }, [flushOrderIfUnlocked]);

  const handleScrollBeginDrag = useCallback(() => {
    scrollingRef.current = true;
    if (scrollSettleTimerRef.current) {
      clearTimeout(scrollSettleTimerRef.current);
      scrollSettleTimerRef.current = null;
    }
    if (openSwipeableRef.current) {
      openSwipeableRef.current.close();
      openSwipeableRef.current = null;
      swipeOpenRef.current = false;
    }
  }, []);

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = event.nativeEvent.contentOffset.y;
    const away = y > 4;
    const wasAway = scrolledAwayRef.current;
    scrolledAwayRef.current = away;
    if (wasAway && !away) {
      flushOrderIfUnlocked();
    }
    if (y < -36 && !searchOpen) {
      setSearchOpen(true);
    }
  }, [flushOrderIfUnlocked, searchOpen]);

  const handleScrollEndDrag = useCallback(() => {
    scheduleScrollSettle(180);
  }, [scheduleScrollSettle]);

  const handleMomentumScrollBegin = useCallback(() => {
    scrollingRef.current = true;
    scheduleScrollSettle(350);
  }, [scheduleScrollSettle]);

  const handleMomentumScrollEnd = useCallback(() => {
    if (scrollSettleTimerRef.current) {
      clearTimeout(scrollSettleTimerRef.current);
      scrollSettleTimerRef.current = null;
    }
    scrollingRef.current = false;
    flushOrderIfUnlocked();
  }, [flushOrderIfUnlocked]);

  const handleTouchStart = useCallback(() => {
    if (touchReleaseTimerRef.current) {
      clearTimeout(touchReleaseTimerRef.current);
      touchReleaseTimerRef.current = null;
    }
    touchingRef.current = true;
  }, []);

  const handleTouchEnd = useCallback(() => {
    if (touchReleaseTimerRef.current) clearTimeout(touchReleaseTimerRef.current);
    touchReleaseTimerRef.current = setTimeout(() => {
      touchReleaseTimerRef.current = null;
      touchingRef.current = false;
      flushOrderIfUnlocked();
    }, 260);
  }, [flushOrderIfUnlocked]);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setTimeout(() => searchInputRef.current?.focus(), 40);
  }, []);

  const closeSearch = useCallback(() => {
    setSearch("");
    setRemoteHits(undefined);
    setSearchOpen(false);
  }, []);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    if (Platform.OS === "android" && !searchOpen) {
      setSearchOpen(true);
    }
    try {
      await Promise.all([streamStore.refreshThreads(status), loadRoles()]);
    } finally {
      setRefreshing(false);
    }
  }, [loadRoles, searchOpen, status]);

  const retryConnection = useCallback(async () => {
    if (retryingConnection) return;
    setRetryingConnection(true);
    try {
      await pod.refreshHealth();
      if (pod.getSnapshot().state === "online") {
        await Promise.all([streamStore.refreshThreads(status), loadRoles()]);
      }
    } finally {
      setRetryingConnection(false);
    }
  }, [loadRoles, retryingConnection, status]);

  const openThread = useCallback((threadId: ThreadId) => {
    openSwipeableRef.current?.close();
    router.push(`/thread/${threadId}`);
  }, [router]);

  const handleOpenRow = useCallback((thread: Thread) => {
    openThread(thread.id);
  }, [openThread]);

  const handlePressInRow = useCallback((threadId: ThreadId) => {
    void prefetchThread(threadId);
  }, []);

  const handleToggleRead = useCallback(async (thread: Thread) => {
    if (!live || thread.status === "archived") return;
    try {
      if (thread.unreadCount > 0) {
        await streamStore.changeThreads([thread.id], () => pod.rpc("threads.markRead", { threadId: thread.id }), { unreadCount: 0 });
      } else {
        await streamStore.changeThreads([thread.id], () => pod.rpc("threads.markUnread", { threadId: thread.id }), { unreadCount: 1 });
      }
    } catch (failure) {
      setError(failure);
    }
  }, [live]);

  const handleArchiveToggle = useCallback(async (thread: Thread) => {
    if (!live) return;
    const isArchived = thread.status === "archived";
    if (!isArchived && thread.kind === "role_main") return;
    try {
      if (isArchived) {
        await streamStore.changeThreads([thread.id], () => pod.rpc("threads.unarchive", { threadId: thread.id }), { status: "active" });
        showToast({ message: "Chat restored" }, 3000);
      } else {
        await streamStore.changeThreads([thread.id], () => pod.rpc("threads.archive", { threadId: thread.id }), { status: "archived", unreadCount: 0 });
        showToast({
          message: `Archived "${thread.title.trim() || "Chat"}"`,
          actionLabel: "Undo",
          onAction: () => {
            setToast(undefined);
            void streamStore.changeThreads(
              [thread.id],
              () => pod.rpc("threads.unarchive", { threadId: thread.id }),
              { status: "active" },
            ).catch((failure) => setError(failure));
          },
        });
      }
    } catch (failure) {
      setError(failure);
    }
  }, [live, showToast]);

  const markAllRead = useCallback(async () => {
    if (!live) return;
    const items = streamStore.getSnapshot().threads.active?.items ?? [];
    const ids = items.filter((t) => !t.handoff && t.kind !== "system_internal" && t.unreadCount > 0).map((t) => t.id);
    if (!ids.length) return;
    try {
      await streamStore.changeThreads(
        ids,
        () => pod.rpc("threads.bulk", { threadIds: ids, action: "mark_read" }),
        { unreadCount: 0 },
      );
      showToast({ message: "All chats marked read" }, 2500);
    } catch (failure) {
      setError(failure);
    }
  }, [live, showToast]);

  const startRename = useCallback((thread: Thread) => {
    setRenameThread(thread);
    setRenameText(thread.title);
    setRenameError(undefined);
  }, []);

  const submitRename = useCallback(async () => {
    if (!renameThread || renaming || !live) return;
    setRenaming(true);
    setRenameError(undefined);
    try {
      const title = renameText.trim();
      const { thread } = await pod.rpc("threads.rename", { threadId: renameThread.id, title });
      await streamStore.changeThreads([thread.id], async () => undefined, { title: thread.title });
      setRenameThread(undefined);
    } catch (failure) {
      setRenameError(failure);
    } finally {
      setRenaming(false);
    }
  }, [live, renameText, renameThread, renaming]);

  const startTalk = useCallback(async () => {
    if (controller.busy || !live) return;
    controller.clearError();
    setTalkOpen(true);
    await controller.startRecording("agent");
  }, [controller, live]);

  const finishTalk = useCallback(async (retry = false) => {
    const result = retry ? await controller.retryLast() : await controller.stopAndProcess();
    if (!result.ok) return;
    setTalkOpen(false);
    if (result.threadId) router.push(`/thread/${result.threadId}`);
  }, [controller, router]);

  const closeTalk = useCallback(() => {
    if (dictation.phase === "recording") void controller.cancelRecording();
    if (dictation.phase === "error") controller.clearError();
    setTalkOpen(false);
  }, [controller, dictation.phase]);

  const filterMenuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [
      {
        key: "active",
        label: "Active",
        icon: "chats",
        selected: filter === "active",
        onPress: () => setFilter("active"),
      },
      {
        key: "unread",
        label: unreadCount > 0 ? `Unread (${unreadCount})` : "Unread",
        icon: "inbox",
        selected: filter === "unread",
        onPress: () => setFilter("unread"),
      },
      {
        key: "archived",
        label: "Archived",
        icon: "archive",
        selected: filter === "archived",
        onPress: () => setFilter("archived"),
      },
    ];
    if (unreadCount > 0 && live) {
      items.push({
        key: "mark_all_read",
        label: "Mark all read",
        icon: "check",
        onPress: () => void markAllRead(),
      });
    }
    return items;
  }, [filter, live, markAllRead, unreadCount]);

  const actionMenuItems = useMemo<MenuItem[]>(() => {
    if (!actionThread) return [];
    const thread = actionThread;
    const isArchived = thread.status === "archived";
    const items: MenuItem[] = [
      {
        key: "open",
        label: "Open",
        icon: "chats",
        onPress: () => openThread(thread.id),
      },
      {
        key: "rename",
        label: "Rename",
        icon: "edit",
        disabled: !live,
        onPress: () => startRename(thread),
      },
    ];
    if (!isArchived) {
      items.push({
        key: "read",
        label: thread.unreadCount > 0 ? "Mark read" : "Mark unread",
        icon: thread.unreadCount > 0 ? "check" : "inbox",
        disabled: !live,
        onPress: () => void handleToggleRead(thread),
      });
    }
    items.push({
      key: "archive",
      label: isArchived ? "Unarchive" : "Archive",
      subtitle: !isArchived && thread.kind === "role_main" ? "Main chat stays active" : undefined,
      icon: isArchived ? "archive-restore" : "archive",
      disabled: !live || (!isArchived && thread.kind === "role_main"),
      onPress: () => void handleArchiveToggle(thread),
    });
    items.push({
      key: "copy_link",
      label: "Copy link",
      icon: "link",
      onPress: () => {
        void copyText(`helm://thread/${thread.id}`).then((ok) => {
          if (ok) showToast({ message: "Link copied" }, 2200);
        });
      },
    });
    if (thread.taskId) {
      const taskId = thread.taskId;
      items.push({
        key: "task",
        label: "Open task",
        icon: "board",
        onPress: () => router.push(`/task/${taskId}`),
      });
    }
    return items;
  }, [actionThread, handleArchiveToggle, handleToggleRead, live, openThread, router, showToast, startRename]);

  const renderChatListItem = useCallback(({ item }: { item: ChatListSlot }) => {
    if (item.kind === "group") {
      return (
        <View style={styles.groupHeader}>
          <Text variant="caption" weight="medium" tone="subtle">
            {item.label}
          </Text>
        </View>
      );
    }
    return (
      <ChatSwipeRow
        threadId={item.threadId}
        group={item.group}
        roleName={primaryRoleName}
        scheduleWords={scheduleByThreadId[item.threadId]}
        timeTick={timeStampTick}
        fontScale={fontScale}
        online={live}
        onPress={handleOpenRow}
        onPressIn={handlePressInRow}
        onLongPress={setActionThread}
        onSwipeArchive={(thread) => void handleArchiveToggle(thread)}
        onSwipeToggleRead={(thread) => void handleToggleRead(thread)}
        onSwipeableWillOpen={handleSwipeableWillOpen}
        onSwipeableClose={handleSwipeableClose}
      />
    );
  }, [
    fontScale,
    handleArchiveToggle,
    handleOpenRow,
    handlePressInRow,
    handleSwipeableClose,
    handleSwipeableWillOpen,
    handleToggleRead,
    live,
    primaryRoleName,
    scheduleByThreadId,
    timeStampTick,
  ]);

  const renderSearchItem = useCallback(({ item }: { item: ChatSearchResult }) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.title}
      onPressIn={() => void prefetchThread(item.threadId)}
      onPress={() => openThread(item.threadId)}
      unstable_pressDelay={0}
      style={({ pressed }) => [
        styles.searchRow,
        { backgroundColor: pressed ? c.press : c.canvas },
      ]}
    >
      <View style={styles.searchLine1}>
        <Text variant="row" weight="medium" numberOfLines={1} style={styles.searchTitle}>
          {item.title}
        </Text>
        <Text variant="caption" tone="subtle" tabular numberOfLines={1}>
          {formatRowTime(item.updatedAt)}
        </Text>
      </View>
      <Text variant="meta" tone="muted" numberOfLines={1}>
        {item.snippet || " "}
      </Text>
    </Pressable>
  ), [c.canvas, c.press, openThread]);

  if (connection.state === "unpaired") {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: c.canvas }} edges={["top", "left", "right"]}>
        <ScreenHeader
          title="Chats"
          right={
            <IconButton
              icon="settings"
              accessibilityLabel="Settings"
              onPress={() => router.push("/settings")}
            />
          }
        />
        <View style={styles.center}>
          <EmptyState
            icon="computer"
            title="Connect your computer"
            body="Scan the QR code or paste a link from Helm on your computer."
            actionLabel="Connect computer"
            onAction={() => router.push("/join")}
          />
        </View>
      </SafeAreaView>
    );
  }

  const listData = stabilized.items;
  const showInitialSpinner = !listLoaded && live && !hasSearchQuery;
  const headerTitle = filter === "unread" ? "Unread" : filter === "archived" ? "Archived" : "Chats";

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.canvas }} edges={["top", "left", "right"]}>
      <ScreenHeader
        title={headerTitle}
        right={
          <>
            <IconButton
              icon="search"
              selected={searchOpen}
              accessibilityLabel="Search chats"
              onPress={searchOpen ? closeSearch : openSearch}
            />
            <IconButton
              icon="filter"
              selected={filter !== "active"}
              accessibilityLabel="Filter chats"
              onPress={() => setFilterMenuOpen(true)}
            />
            <IconButton
              icon="mic"
              disabled={!live || controller.busy}
              accessibilityLabel="Talk to Helm"
              onPress={() => void startTalk()}
            />
            <IconButton
              icon="settings"
              accessibilityLabel="Settings"
              onPress={() => router.push("/settings")}
            />
          </>
        }
      />

      {searchOpen ? (
        <View style={styles.searchBarWrap}>
          <View style={[styles.searchBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
            <Icon name="search" size={16} color={c.subtle} />
            <TextInput
              ref={searchInputRef}
              value={search}
              onChangeText={setSearch}
              placeholder="Search chats and messages"
              placeholderTextColor={c.subtle}
              selectionColor={c.accent}
              accessibilityLabel="Search chats input"
              autoCorrect={false}
              returnKeyType="search"
              style={[
                styles.searchInput,
                { color: c.text, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight },
              ]}
            />
            {searchingRemote ? <ActivityIndicator size="small" color={c.subtle} /> : null}
            <IconButton
              icon="close"
              size="sm"
              iconSize={15}
              color={c.subtle}
              accessibilityLabel="Close search"
              onPress={closeSearch}
            />
          </View>
        </View>
      ) : null}

      {!live ? (
        <View style={[styles.offlineBar, { backgroundColor: c.surface }]}>
          <StatusDot tone="warn" size={7} />
          <Text variant="meta" tone="muted" numberOfLines={1} style={styles.offlineText}>
            {unknownHere ? `${activeComputerName} doesn't know this phone` : `Offline · ${activeComputerName}`}
          </Text>
          <Pressable accessibilityRole="button" hitSlop={8} onPress={() => (unknownHere ? router.push("/pods") : void retryConnection())}>
            <Text variant="meta" weight="medium" tone="accent">
              {unknownHere ? "Connect" : retryingConnection ? "Trying…" : "Try again"}
            </Text>
          </Pressable>
          <Pressable accessibilityRole="button" hitSlop={8} onPress={() => router.push("/pods")}>
            <Text variant="meta" tone="muted">
              Switch
            </Text>
          </Pressable>
        </View>
      ) : null}

      {live && error ? (
        <View style={styles.errorWrap}>
          <ErrorLine
            error={error}
            onRetry={live ? () => { setError(undefined); void onRefresh(); } : undefined}
            onDismiss={() => setError(undefined)}
          />
        </View>
      ) : null}

      {hasSearchQuery ? (
        <LegendList
          data={searchResults}
          keyExtractor={(item) => item.threadId}
          renderItem={renderSearchItem}
          estimatedItemSize={estimatedRowHeight}
          recycleItems
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.listContent}
          ListEmptyComponent={
            searchingRemote ? (
              <DelayedSpinner label="Searching…" />
            ) : (
              <EmptyState
                title="No matches"
                body={`Nothing matched "${search.trim()}".`}
              />
            )
          }
        />
      ) : showInitialSpinner ? (
        <View style={styles.center}>
          <DelayedSpinner label="Loading chats…" />
        </View>
      ) : (
        <View
          style={styles.listHost}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
        >
          <LegendList
            ref={listRef}
            data={listData}
            keyExtractor={(item) => item.key}
            getItemType={(item) => item.kind}
            itemsAreEqual={chatListSlotsAreEqual}
            renderItem={renderChatListItem}
            estimatedItemSize={estimatedRowHeight}
            drawDistance={DRAW_DISTANCE}
            recycleItems
            maintainVisibleContentPosition
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            scrollEventThrottle={16}
            onScroll={handleScroll}
            onScrollBeginDrag={handleScrollBeginDrag}
            onScrollEndDrag={handleScrollEndDrag}
            onMomentumScrollBegin={handleMomentumScrollBegin}
            onMomentumScrollEnd={handleMomentumScrollEnd}
            refreshControl={
              live ? (
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={() => void onRefresh()}
                  tintColor={c.subtle}
                  colors={[c.accent]}
                />
              ) : undefined
            }
            contentContainerStyle={[
              styles.listContent,
              toast ? styles.listContentWithToast : null,
            ]}
            ListEmptyComponent={
              <EmptyState
                title={
                  !live
                    ? "No saved chats on this phone"
                    : filter === "unread"
                      ? "You're caught up"
                      : filter === "archived"
                        ? "No archived chats"
                        : "No chats yet"
                }
                body={
                  !live
                    ? "Chats you open while online stay readable here."
                    : filter === "active"
                      ? "Start a chat with Helm."
                      : undefined
                }
                actionLabel={filter === "active" && live ? "New chat" : undefined}
                onAction={filter === "active" && live ? () => router.push("/thread/new") : undefined}
              />
            }
          />

          {stabilized.pendingNewCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${stabilized.pendingNewCount} new chats, jump to top`}
              onPress={() => {
                listRef.current?.scrollToOffset({ offset: 0, animated: true });
                scrolledAwayRef.current = false;
                touchingRef.current = false;
                scrollingRef.current = false;
                hasDeferredOrderRef.current = false;
                setOrderFlushTick((v) => v + 1);
              }}
              style={[styles.newPill, { backgroundColor: c.surface, borderColor: c.lineStrong }]}
            >
              <Text variant="caption" weight="medium" tone="accent">
                {stabilized.pendingNewCount} new ↑
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}

      {!hasSearchQuery || toast ? (
        <View style={styles.bottomOverlay} pointerEvents="box-none">
          {!hasSearchQuery ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="New chat"
              disabled={!live}
              onPress={() => router.push("/thread/new")}
              unstable_pressDelay={0}
              style={({ pressed }) => [
                styles.fab,
                {
                  backgroundColor: pressed ? c.primary + "dd" : c.primary,
                  opacity: live ? 1 : 0.4,
                },
              ]}
            >
              <Icon name="plus" size={24} color={c.primaryInk} strokeWidth={2} />
            </Pressable>
          ) : null}

          {toast ? (
            <UndoBar
              message={toast.message}
              actionLabel={toast.actionLabel}
              onAction={toast.onAction}
              onDismiss={() => setToast(undefined)}
            />
          ) : null}
        </View>
      ) : null}

      <Menu
        open={filterMenuOpen}
        onClose={() => setFilterMenuOpen(false)}
        title="Show"
        items={filterMenuItems}
      />

      <Menu
        open={Boolean(actionThread)}
        onClose={() => {
          setActionThread(undefined);
          flushOrderIfUnlocked();
        }}
        title={actionThread?.title.trim() || "Chat"}
        items={actionMenuItems}
      />

      <Sheet
        open={Boolean(renameThread)}
        onClose={() => {
          setRenameThread(undefined);
          flushOrderIfUnlocked();
        }}
        title="Rename chat"
        scrollable={false}
        footer={
          <View style={styles.sheetActions}>
            <Button label="Cancel" tone="ghost" onPress={() => setRenameThread(undefined)} />
            <Button
              label="Save"
              tone="primary"
              loading={renaming}
              disabled={!live}
              onPress={() => void submitRename()}
            />
          </View>
        }
      >
        <View style={styles.sheetBody}>
          <Field
            value={renameText}
            onChangeText={setRenameText}
            placeholder="Chat title"
            autoFocus
            maxLength={200}
            returnKeyType="done"
            onSubmitEditing={() => void submitRename()}
          />
          {renameError ? <ErrorLine error={renameError} onDismiss={() => setRenameError(undefined)} /> : null}
        </View>
      </Sheet>

      <Sheet
        open={talkOpen}
        onClose={closeTalk}
        title="Talk to Helm"
        scrollable={false}
      >
        <View style={styles.sheetBody}>
          {dictation.phase === "recording" ? (
            <>
              <View style={styles.talkRow}>
                <StatusDot tone="danger" size={9} />
                <Text variant="body" tabular>
                  {formatElapsed(dictation.durationMs)}
                </Text>
                <Text variant="meta" tone="muted" style={styles.talkHint}>
                  Listening…
                </Text>
              </View>
              <View style={styles.sheetActions}>
                <Button label="Cancel" tone="ghost" onPress={closeTalk} />
                <Button label="Send" tone="primary" onPress={() => void finishTalk()} />
              </View>
            </>
          ) : dictation.phase === "transcribing" || dictation.phase === "sending" ? (
            <View style={styles.talkRow}>
              <ActivityIndicator size="small" color={c.accent} />
              <Text variant="body" style={styles.talkHint}>
                {dictation.phase === "sending" ? "Sending…" : "Transcribing…"}
              </Text>
              {dictation.phase === "transcribing" ? (
                <Button
                  label="Cancel"
                  size="sm"
                  tone="ghost"
                  onPress={() => {
                    void controller.cancelRecording();
                    setTalkOpen(false);
                  }}
                />
              ) : null}
            </View>
          ) : dictation.phase === "error" && dictation.permissionDenied ? (
            <View style={styles.talkRow}>
              <Text variant="meta" tone="muted" style={styles.talkHint}>
                Helm needs the microphone to hear you.
              </Text>
              <Button
                label="Allow in Settings"
                size="sm"
                tone="accent"
                onPress={() => {
                  closeTalk();
                  void Linking.openSettings();
                }}
              />
            </View>
          ) : dictation.phase === "error" ? (
            <ErrorLine
              error={dictation.lastError}
              onRetry={dictation.retryable ? () => void finishTalk(true) : () => void startTalk()}
              onDismiss={closeTalk}
            />
          ) : (
            <View style={styles.talkRow}>
              <Text variant="meta" tone="muted" style={styles.talkHint}>
                Starting microphone…
              </Text>
              <Button label="Record" size="sm" tone="primary" onPress={() => void startTalk()} />
            </View>
          )}
        </View>
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  listHost: {
    flex: 1,
  },
  listContent: {
    paddingBottom: 96,
  },
  listContentWithToast: {
    paddingBottom: 156,
  },
  center: {
    flex: 1,
    justifyContent: "center",
  },
  groupHeader: {
    paddingHorizontal: space.gutter,
    paddingTop: 14,
    paddingBottom: 4,
  },
  searchBarWrap: {
    paddingHorizontal: space.gutter,
    paddingBottom: space.sm,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: space.md,
    paddingRight: space.xxs,
    minHeight: 42,
    gap: space.sm,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 8,
  },
  searchRow: {
    minHeight: layout.chatRowHeight,
    paddingHorizontal: space.gutter,
    paddingVertical: 10,
    justifyContent: "center",
    gap: 2,
  },
  searchLine1: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 10,
  },
  searchTitle: {
    flex: 1,
    minWidth: 0,
  },
  offlineBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    marginHorizontal: space.gutter,
    marginBottom: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: 8,
    borderRadius: radius.sm,
  },
  offlineText: {
    flex: 1,
    minWidth: 0,
  },
  errorWrap: {
    paddingHorizontal: space.gutter,
    paddingBottom: space.sm,
  },
  newPill: {
    position: "absolute",
    top: 8,
    alignSelf: "center",
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bottomOverlay: {
    position: "absolute",
    left: space.gutter,
    right: space.gutter,
    bottom: 16,
    gap: space.md,
  },
  fab: {
    alignSelf: "flex-end",
    width: 54,
    height: 54,
    borderRadius: radius.full,
    alignItems: "center",
    justifyContent: "center",
    elevation: 4,
  },
  sheetBody: {
    paddingHorizontal: space.gutter,
    paddingVertical: space.sm,
    gap: space.md,
  },
  sheetActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
  talkRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingVertical: space.xs,
  },
  talkHint: {
    flex: 1,
  },
});
