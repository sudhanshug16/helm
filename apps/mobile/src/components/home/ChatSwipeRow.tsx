import { memo, useCallback, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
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
import {
  buildSingleRowModel,
  type ChatGroupKey,
  type ChatRowModel,
} from "../../lib/chat-list-model";
import { chats, useThreadRow } from "../../lib/helm";
import { layout, space, useThemeColors } from "../../lib/theme";
import { Icon, StatusDot, Text, hapticSelection } from "../kit";

const SWIPE_ACTION_WIDTH = 76;
const SWIPE_THRESHOLD = 64;
const FAIL_OFFSET_Y: [number, number] = [-10, 10];
const ACTIVE_OFFSET_X: [number, number] = [-16, 16];
const SWIPE_SPRING = {
  damping: 26,
  mass: 0.7,
  overshootClamping: true,
  stiffness: 330,
};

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
  readonly threadId: ThreadId;
  readonly group: ChatGroupKey;
  readonly roleName?: string;
  readonly scheduleWords?: string;
  readonly timeTick: string;
  readonly fontScale: number;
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
  fontScale,
  onPress,
  onPressIn,
  onLongPress,
}: {
  row: ChatRowModel;
  fontScale: number;
  onPress: () => void;
  onPressIn: () => void;
  onLongPress: () => void;
}) {
  const c = useThemeColors();
  const scale = fontScale > 1 ? fontScale : 1;
  const largeText = scale >= 1.2;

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
        {
          minHeight: Math.round(layout.chatRowHeight * scale),
          paddingVertical: largeText ? 12 : 10,
          backgroundColor: pressed ? c.press : c.canvas,
        },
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

      {row.snippet || row.stateKind !== "idle" ? (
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
      ) : null}
    </Pressable>
  );
}

/**
 * Per-row subscribed chat item (`useThreadRow(threadId)`).
 * - Only THIS row re-renders when its thread metadata, run, or unread dot changes (0 renders of sibling rows).
 * - Swipe actions mount lazily only when the user actually starts swiping this row (0 Reanimated hooks during fling).
 * - Vertical flings reject horizontal pan natively via `failOffsetY` / `activeOffsetX` with zero JS re-renders.
 */
export const ChatSwipeRow = memo(function ChatSwipeRow({
  threadId,
  group,
  roleName,
  scheduleWords,
  timeTick,
  fontScale,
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
  const rowState = useThreadRow(threadId);
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  // Lazily mount the animated swipe actions ONLY while this row is actively being swiped (T3 Code pattern).
  const [actionsMounted, setActionsMounted] = useState(false);

  const thread = rowState.thread;

  const row = useMemo(() => {
    void timeTick;
    if (!thread) return undefined;
    return buildSingleRowModel({
      thread,
      group,
      activeRun: rowState.activeRun,
      lastRun: rowState.lastRun,
      pendingSecrets: rowState.pendingSecrets,
      unsent: rowState.unsent,
      pause: rowState.pause,
      roleName,
      scheduleWords,
      localLatest: !thread.lastMessage ? chats.messages(thread.id, 1)[0] : undefined,
    });
  }, [
    group,
    roleName,
    rowState.activeRun,
    rowState.lastRun,
    rowState.pause,
    rowState.pendingSecrets,
    rowState.unsent,
    scheduleWords,
    thread,
    timeTick,
  ]);

  const handlePress = useCallback(() => {
    if (!thread) return;
    swipeableRef.current?.close();
    onPress(thread);
  }, [onPress, thread]);

  const handlePressIn = useCallback(() => {
    onPressIn(threadId);
  }, [onPressIn, threadId]);

  const handleLongPress = useCallback(() => {
    if (!thread) return;
    swipeableRef.current?.close();
    onLongPress(thread);
  }, [onLongPress, thread]);

  const handleArchive = useCallback(() => {
    if (!thread) return;
    swipeableRef.current?.close();
    onSwipeArchive(thread);
  }, [onSwipeArchive, thread]);

  const handleToggleRead = useCallback(() => {
    if (!thread) return;
    swipeableRef.current?.close();
    onSwipeToggleRead(thread);
  }, [onSwipeToggleRead, thread]);

  if (!row || !thread) return null;

  const isArchived = thread.status === "archived";
  const allowArchive = online && (isArchived || row.canArchive);
  const allowReadToggle = online && !isArchived;

  const body = (
    <RowBody
      row={row}
      fontScale={fontScale}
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
      animationOptions={SWIPE_SPRING}
      friction={1.2}
      failOffsetY={FAIL_OFFSET_Y}
      activeOffsetX={ACTIVE_OFFSET_X}
      leftThreshold={SWIPE_THRESHOLD}
      rightThreshold={SWIPE_THRESHOLD}
      overshootLeft={false}
      overshootRight={false}
      containerStyle={{ backgroundColor: c.canvas }}
      onSwipeableOpenStartDrag={() => {
        setActionsMounted(true);
        if (swipeableRef.current) onSwipeableWillOpen(swipeableRef.current);
      }}
      onSwipeableWillOpen={() => {
        setActionsMounted(true);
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
        setActionsMounted(false);
        if (swipeableRef.current) onSwipeableClose(swipeableRef.current);
      }}
      renderLeftActions={
        allowReadToggle
          ? (_progress, translation) => (
              <View style={styles.swipeSlotPlaceholder}>
                {actionsMounted ? (
                  <SwipeActionPill
                    side="left"
                    translation={translation}
                    icon={row.unread ? "check" : "inbox"}
                    label={row.unread ? "Read" : "Unread"}
                    bgColor={c.accentSoft}
                    inkColor={c.accent}
                    onPress={handleToggleRead}
                  />
                ) : null}
              </View>
            )
          : undefined
      }
      renderRightActions={
        allowArchive
          ? (_progress, translation) => (
              <View style={styles.swipeSlotPlaceholder}>
                {actionsMounted ? (
                  <SwipeActionPill
                    side="right"
                    translation={translation}
                    icon={isArchived ? "archive-restore" : "archive"}
                    label={isArchived ? "Restore" : "Archive"}
                    bgColor={isArchived ? c.okSoft : c.surface}
                    inkColor={isArchived ? c.ok : c.text}
                    onPress={handleArchive}
                  />
                ) : null}
              </View>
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
  swipeSlotPlaceholder: {
    width: SWIPE_ACTION_WIDTH,
    height: "100%",
  },
  swipeSlot: {
    width: SWIPE_ACTION_WIDTH,
    height: "100%",
    justifyContent: "center",
    alignItems: "center",
  },
  swipeInner: {
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
  },
});
