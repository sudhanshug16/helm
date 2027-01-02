import {
  createContext,
  memo,
  use,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, {
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  type SharedValue,
} from "react-native-reanimated";
import type { Thread, ThreadId } from "@helm/protocol";
import type { ChatRowModel } from "../../lib/chat-list-model";
import { layout, space, useThemeColors } from "../../lib/theme";
import { Icon, StatusDot, Text, hapticSelection } from "../kit";

const SWIPE_ACTION_WIDTH = 76;
const SWIPE_THRESHOLD = 64;
const FAIL_OFFSET_Y: [number, number] = [-10, 10];
const SWIPE_SPRING = {
  damping: 26,
  mass: 0.7,
  overshootClamping: true,
  stiffness: 330,
};

/**
 * Scroll gate context (adapted from T3 Code's `useSwipeableScrollGate`, MIT).
 * Keeps vertical scrolling smooth and prevents accidental horizontal swipes during flings.
 */
const SwipeableScrollGateContext = createContext(true);

export function SwipeableScrollGateProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  return (
    <SwipeableScrollGateContext.Provider value={enabled}>
      {children}
    </SwipeableScrollGateContext.Provider>
  );
}

export function useSwipeableScrollGate(options?: {
  onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onScrollBeginDrag?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onScrollActivityChange?: (scrolling: boolean) => void;
}) {
  const [gateActive, setGateActive] = useState(false);
  const gateActiveRef = useRef(false);
  const draggingRef = useRef(false);
  const momentumRef = useRef(false);
  const dragStartYRef = useRef(0);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const externalOnScroll = options?.onScroll;
  const externalOnScrollBeginDrag = options?.onScrollBeginDrag;
  const onScrollActivityChange = options?.onScrollActivityChange;

  const update = useCallback((next: boolean) => {
    if (gateActiveRef.current !== next) {
      gateActiveRef.current = next;
      setGateActive(next);
    }
  }, []);

  const clearSettle = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const settleScroll = useCallback(() => {
    clearSettle();
    momentumRef.current = false;
    update(false);
    onScrollActivityChange?.(false);
  }, [clearSettle, onScrollActivityChange, update]);

  const scheduleSettle = useCallback(
    (delayMs: number) => {
      clearSettle();
      settleTimerRef.current = setTimeout(settleScroll, delayMs);
    },
    [clearSettle, settleScroll],
  );

  useEffect(() => () => clearSettle(), [clearSettle]);

  const onScrollBeginDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      draggingRef.current = true;
      momentumRef.current = false;
      dragStartYRef.current = event.nativeEvent.contentOffset.y;
      clearSettle();
      onScrollActivityChange?.(true);
      externalOnScrollBeginDrag?.(event);
    },
    [clearSettle, externalOnScrollBeginDrag, onScrollActivityChange],
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (
        draggingRef.current &&
        !gateActiveRef.current &&
        Math.abs(event.nativeEvent.contentOffset.y - dragStartYRef.current) > 4
      ) {
        update(true);
      }
      if (momentumRef.current) {
        scheduleSettle(350);
      }
      externalOnScroll?.(event);
    },
    [externalOnScroll, scheduleSettle, update],
  );

  const onScrollEndDrag = useCallback(() => {
    draggingRef.current = false;
    scheduleSettle(160);
  }, [scheduleSettle]);

  const onMomentumScrollBegin = useCallback(() => {
    momentumRef.current = true;
    onScrollActivityChange?.(true);
    scheduleSettle(350);
  }, [onScrollActivityChange, scheduleSettle]);

  const onMomentumScrollEnd = useCallback(() => {
    settleScroll();
  }, [settleScroll]);

  return {
    swipeEnabled: !gateActive,
    scrollGateHandlers: {
      onScroll,
      onScrollBeginDrag,
      onScrollEndDrag,
      onMomentumScrollBegin,
      onMomentumScrollEnd,
    },
  };
}

function SwipeActionPill({
  side,
  translation,
  icon,
  label,
  bgColor,
  inkColor,
  onPress,
}: {
  side: "left" | "right";
  translation: SharedValue<number>;
  icon: "archive" | "archive-restore" | "check" | "inbox";
  label: string;
  bgColor: string;
  inkColor: string;
  onPress: () => void;
}) {
  const triggerHaptic = useCallback(() => {
    hapticSelection();
  }, []);

  useAnimatedReaction(
    () => {
      const dist = side === "right" ? -translation.value : translation.value;
      return dist >= SWIPE_THRESHOLD;
    },
    (armed, prevArmed) => {
      if (armed && prevArmed === false) {
        runOnJS(triggerHaptic)();
      }
    },
    [side, triggerHaptic],
  );

  const animStyle = useAnimatedStyle(() => {
    const dist = Math.max(0, side === "right" ? -translation.value : translation.value);
    const progress = interpolate(dist, [12, SWIPE_THRESHOLD], [0, 1], Extrapolation.CLAMP);
    return {
      opacity: progress,
      transform: [{ scale: interpolate(progress, [0, 1], [0.86, 1], Extrapolation.CLAMP) }],
    };
  });

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={[styles.swipeSlot, { backgroundColor: bgColor }]}
    >
      <Animated.View style={[styles.swipeInner, animStyle]}>
        <Icon name={icon} size={18} color={inkColor} />
        <Text variant="caption" weight="medium" style={{ color: inkColor }} numberOfLines={1}>
          {label}
        </Text>
      </Animated.View>
    </Pressable>
  );
}

export interface ChatSwipeRowProps {
  readonly row: ChatRowModel;
  readonly online: boolean;
  readonly onPress: (thread: Thread) => void;
  readonly onPressIn: (threadId: ThreadId) => void;
  readonly onLongPress: (thread: Thread) => void;
  readonly onSwipeArchive: (thread: Thread) => void;
  readonly onSwipeToggleRead: (thread: Thread) => void;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
}

function RowBody({
  row,
  onPress,
  onPressIn,
  onLongPress,
}: {
  row: ChatRowModel;
  onPress: () => void;
  onPressIn: () => void;
  onLongPress: () => void;
}) {
  const c = useThemeColors();

  const stateTone =
    row.stateKind === "needs_you" || row.stateKind === "waits"
      ? "warn"
      : row.stateKind === "failed"
        ? "danger"
        : row.stateKind === "working"
          ? "accent"
          : "muted";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        [row.title, row.stateLabel || (row.unread ? "Unread" : ""), row.timeLabel]
          .filter(Boolean)
          .join(", ")
      }
      onPressIn={onPressIn}
      onPress={onPress}
      onLongPress={() => {
        hapticSelection();
        onLongPress();
      }}
      unstable_pressDelay={0}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? c.press : c.canvas },
      ]}
    >
      <View style={styles.line1}>
        <Text
          variant="row"
          weight="medium"
          numberOfLines={1}
          style={styles.title}
        >
          {row.title}
        </Text>
        {row.timeLabel ? (
          <Text variant="caption" tone="subtle" tabular numberOfLines={1} style={styles.time}>
            {row.timeLabel}
          </Text>
        ) : null}
      </View>

      <View style={styles.line2}>
        <Text
          variant="meta"
          tone="muted"
          numberOfLines={1}
          style={styles.snippet}
        >
          {row.snippet || " "}
        </Text>

        {row.stateKind === "unread" ? (
          <StatusDot tone="accent" size={8} />
        ) : row.stateKind !== "idle" && row.stateLabel ? (
          <View style={styles.stateWrap}>
            {row.stateKind === "working" ? <StatusDot tone="accent" size={6} /> : null}
            <Text variant="caption" weight="medium" tone={stateTone} numberOfLines={1}>
              {row.stateLabel}
            </Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

export const ChatSwipeRow = memo(function ChatSwipeRow({
  row,
  online,
  onPress,
  onPressIn,
  onLongPress,
  onSwipeArchive,
  onSwipeToggleRead,
  onSwipeableWillOpen,
  onSwipeableClose,
}: ChatSwipeRowProps) {
  const c = useThemeColors();
  const gateEnabled = use(SwipeableScrollGateContext);
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const isArchived = row.thread.status === "archived";
  const allowArchive = online && (isArchived || row.canArchive);
  const allowReadToggle = online && !isArchived;

  const handlePress = useCallback(() => {
    swipeableRef.current?.close();
    onPress(row.thread);
  }, [onPress, row.thread]);

  const handlePressIn = useCallback(() => {
    onPressIn(row.thread.id);
  }, [onPressIn, row.thread.id]);

  const handleLongPress = useCallback(() => {
    swipeableRef.current?.close();
    onLongPress(row.thread);
  }, [onLongPress, row.thread]);

  const handleArchive = useCallback(() => {
    swipeableRef.current?.close();
    onSwipeArchive(row.thread);
  }, [onSwipeArchive, row.thread]);

  const handleToggleRead = useCallback(() => {
    swipeableRef.current?.close();
    onSwipeToggleRead(row.thread);
  }, [onSwipeToggleRead, row.thread]);

  const body = (
    <RowBody
      row={row}
      onPress={handlePress}
      onPressIn={handlePressIn}
      onLongPress={handleLongPress}
    />
  );

  if (Platform.OS === "web" || (!allowArchive && !allowReadToggle)) {
    return body;
  }

  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={gateEnabled}
      animationOptions={SWIPE_SPRING}
      friction={1.2}
      failOffsetY={FAIL_OFFSET_Y}
      leftThreshold={SWIPE_THRESHOLD}
      rightThreshold={SWIPE_THRESHOLD}
      overshootLeft={false}
      overshootRight={false}
      containerStyle={{ backgroundColor: c.canvas }}
      onSwipeableWillOpen={() => {
        if (swipeableRef.current) onSwipeableWillOpen(swipeableRef.current);
      }}
      onSwipeableOpen={(direction) => {
        if (direction === "left" && allowArchive) {
          handleArchive();
        } else if (direction === "right" && allowReadToggle) {
          handleToggleRead();
        }
      }}
      onSwipeableClose={() => {
        if (swipeableRef.current) onSwipeableClose(swipeableRef.current);
      }}
      renderLeftActions={
        allowReadToggle
          ? (_progress, translation) => (
              <SwipeActionPill
                side="left"
                translation={translation}
                icon={row.unread ? "check" : "inbox"}
                label={row.unread ? "Read" : "Unread"}
                bgColor={c.accentSoft}
                inkColor={c.accent}
                onPress={handleToggleRead}
              />
            )
          : undefined
      }
      renderRightActions={
        allowArchive
          ? (_progress, translation) => (
              <SwipeActionPill
                side="right"
                translation={translation}
                icon={isArchived ? "archive-restore" : "archive"}
                label={isArchived ? "Restore" : "Archive"}
                bgColor={isArchived ? c.okSoft : c.surface}
                inkColor={isArchived ? c.ok : c.text}
                onPress={handleArchive}
              />
            )
          : undefined
      }
    >
      {body}
    </ReanimatedSwipeable>
  );
});

const styles = StyleSheet.create({
  row: {
    minHeight: layout.chatRowHeight,
    paddingHorizontal: space.gutter,
    paddingVertical: 10,
    justifyContent: "center",
    gap: 2,
  },
  line1: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 10,
  },
  title: {
    flex: 1,
    minWidth: 0,
  },
  time: {
    flexShrink: 0,
  },
  line2: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  snippet: {
    flex: 1,
    minWidth: 0,
  },
  stateWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  swipeSlot: {
    width: SWIPE_ACTION_WIDTH,
    justifyContent: "center",
    alignItems: "center",
  },
  swipeInner: {
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
  },
});
