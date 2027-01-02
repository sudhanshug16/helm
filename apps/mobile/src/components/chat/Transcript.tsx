import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Linking, Pressable, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import {
  groupMessageParts, isTerminalRunStatus, liveParts, plainText, runningCommands, runMovedText,
  type AgentRun, type ChatUi, type MessageBlock, type MessageId, type MessagePart, type SecretRequest, type ThreadId, type TimelineRow,
} from "@helm/protocol";
import { copyText } from "../../lib/clipboard";
import { hapticSelection } from "../../lib/haptics";
import { useStreamingMessage } from "../../lib/helm";
import type { OutboxEntry } from "../../lib/outbox";
import { radius, space, typeScale, useReducedMotion, useThemeColors } from "../../lib/theme";
import { Button, Icon, Menu, StatusDot, Text, type MenuItem } from "../kit";
import { RunFailedBanner, RunMissedBanner } from "./ActiveRunBar";
import { AttachmentList, CitationCard, ContextChips } from "./ContextParts";
import { formatTime, formatTokenCount, runTokenUsage } from "./format";
import {
  extractLiveTailChunk,
  type AssistantMessageMeta,
  type FeedRow,
  type TranscriptItem,
} from "./feed-blocks";
import { safeLinkUrl } from "./MarkdownText";
import { NativeMarkdownText } from "./NativeMarkdownText";
import { SecretRequestCard } from "./SecretRequestCard";
import { ToolGroup } from "./ToolGroup";
import { UiPart } from "./UiPart";

export type { AssistantMessageMeta, FeedRow, TranscriptItem };

/* ------------------------------------------------------------------------ */
/* Native-driver typing dots (zero setInterval)                             */
/* ------------------------------------------------------------------------ */

function TypingDots() {
  const c = useThemeColors();
  const reducedMotion = useReducedMotion();
  const dot0 = useRef(new Animated.Value(0.35)).current;
  const dot1 = useRef(new Animated.Value(0.35)).current;
  const dot2 = useRef(new Animated.Value(0.35)).current;
  useEffect(() => {
    if (reducedMotion || typeof Animated.loop !== "function" || typeof Animated.sequence !== "function") return;
    const pulse = (val: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(val, { toValue: 1, duration: 280, useNativeDriver: true }),
          Animated.timing(val, { toValue: 0.35, duration: 280, useNativeDriver: true }),
          Animated.delay(Math.max(0, 560 - delay)),
        ]),
      );
    const anims = [pulse(dot0, 0), pulse(dot1, 180), pulse(dot2, 360)];
    anims.forEach((a) => a.start());
    return () => anims.forEach((a) => a.stop());
  }, [dot0, dot1, dot2, reducedMotion]);
  return (
    <View accessibilityLabel="Working" style={{ flexDirection: "row", gap: 5, paddingVertical: 8 }}>
      {[dot0, dot1, dot2].map((opacity, dot) => (
        <Animated.View
          key={dot}
          style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.muted, opacity: reducedMotion ? 0.65 : opacity }}
        />
      ))}
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Collapsible own message body (folds at 8 lines, adapted from T3 Code)    */
/* ------------------------------------------------------------------------ */

const FOLDED_OWNER_HEIGHT = typeScale.row.lineHeight * 8; // 8 lines @ 23px = 184px
const MAX_FOLD_CACHE = 500;
const ownerFoldCache = new Map<string, boolean>();

/** Clears the in-memory message-fold measurement cache (sign-out / disconnect). */
export function clearTranscriptCache(): void {
  ownerFoldCache.clear();
}

function CollapsibleOwnerBody({
  foldKey,
  expanded,
  onToggle,
  bubbleColor,
  children,
}: {
  foldKey: string;
  expanded: boolean;
  onToggle: () => void;
  bubbleColor: string;
  children: ReactNode;
}) {
  const gradientId = `owner-fold-${useId().replaceAll(":", "")}`;
  const [measuredTall, setMeasuredTall] = useState<boolean | undefined>(() => ownerFoldCache.get(foldKey));

  const canCollapse = measuredTall === true;
  const collapsed = canCollapse && !expanded;
  // Clip while unmeasured or folded with overflow: "scroll" so Yoga measures the inner content cleanly
  // without ever flashing an unfolded frame before collapsing.
  const clipped = !expanded && measuredTall !== false;

  const handleLayout = (event: LayoutChangeEvent) => {
    const height = event.nativeEvent.layout.height;
    if (!Number.isFinite(height) || height <= 0) return;
    // Fold only when taller than 8 lines + ~2 lines slack so near-threshold messages don't awkwardly fold 1 line.
    const nextTall = height > FOLDED_OWNER_HEIGHT + typeScale.row.lineHeight * 1.5;
    if (!ownerFoldCache.has(foldKey) && ownerFoldCache.size >= MAX_FOLD_CACHE) {
      const oldest = ownerFoldCache.keys().next().value;
      if (oldest !== undefined) ownerFoldCache.delete(oldest);
    }
    ownerFoldCache.set(foldKey, nextTall);
    setMeasuredTall((prev) => (prev === nextTall ? prev : nextTall));
  };

  return (
    <View>
      {/* collapsable={false} prevents RN Android crash when toggling clipping (#60018). */}
      <View
        collapsable={false}
        style={clipped ? { maxHeight: FOLDED_OWNER_HEIGHT, overflow: "scroll" } : undefined}
      >
        <View onLayout={handleLayout}>{children}</View>
        {collapsed ? (
          <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 28 }}>
            <Svg width="100%" height="100%">
              <Defs>
                <LinearGradient id={gradientId} x1="0%" x2="0%" y1="0%" y2="100%">
                  <Stop offset={0} stopColor={bubbleColor} stopOpacity={0} />
                  <Stop offset={1} stopColor={bubbleColor} stopOpacity={1} />
                </LinearGradient>
              </Defs>
              <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
            </Svg>
          </View>
        ) : null}
      </View>
      {canCollapse ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={onToggle}
          hitSlop={6}
          style={{ marginTop: 6, alignSelf: "flex-end" }}
        >
          <Text variant="caption" weight="medium" tone="muted">
            {expanded ? "Show less" : "Show full message"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Quiet note under a message or tool group (cut short, or waiting for the active turn). */
export function MessageNote({ text, mine = false }: { text: string; mine?: boolean }) {
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: mine ? "flex-end" : "flex-start",
        gap: 6,
        marginTop: 4,
      }}
    >
      <Text selectable variant="caption" tone={mine ? "muted" : "warn"} style={{ flexShrink: 1 }}>
        {text}
      </Text>
    </View>
  );
}

function RenderMessageBlocks({
  blocks,
  cached,
  streaming = false,
  rowKey,
  onLoadDetails,
  onPreservePosition,
  onToolExpandedChange,
  onOpenLink,
  onOpenMenu,
  onJumpToMessage,
  onDraftMessage,
}: {
  blocks: readonly MessageBlock[];
  cached: boolean;
  streaming?: boolean;
  rowKey?: string;
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onToolExpandedChange?: (anchorKey: string, expanded: boolean) => void;
  onOpenLink?: (url: string) => void;
  onOpenMenu?: () => void;
  onJumpToMessage?: (messageId: string) => void;
  onDraftMessage?: (text: string) => void;
}) {
  const attachments: Extract<MessagePart, { kind: "attachment" }>["attachment"][] = [];
  const elements: ReactNode[] = [];

  const flushAttachments = (key: string) => {
    if (!attachments.length) return;
    const batch = attachments.splice(0, attachments.length);
    elements.push(<AttachmentList key={key} attachments={batch} align="start" />);
  };

  blocks.forEach((block, index) => {
    if (block.kind === "part" && block.part.kind === "attachment") {
      attachments.push(block.part.attachment);
      return;
    }
    flushAttachments(`att-before-${index}`);
    if (block.kind === "tools") {
      elements.push(
        <ToolGroup
          key={block.group.key}
          group={block.group}
          onLoadDetails={onLoadDetails}
          anchorKey={rowKey}
          onBeforeToggle={onPreservePosition}
          onExpandedChange={onToolExpandedChange}
        />,
      );
      return;
    }
    const { part } = block;
    switch (part.kind) {
      case "text":
        elements.push(
          <NativeMarkdownText
            key={`text-${index}`}
            text={part.markdown}
            cached={cached}
            streaming={streaming && index === blocks.length - 1}
            onOpenLink={onOpenLink}
            onOpenMenu={streaming ? undefined : onOpenMenu}
          />,
        );
        break;
      case "ui":
        elements.push(
          <UiPart
            key={`ui-${part.ui.id}`}
            ui={part.ui}
            call={part.call}
            onOpenLink={onOpenLink}
            onDraftMessage={onDraftMessage}
          />,
        );
        break;
      case "context":
        elements.push(<ContextChips key={`ctx-${index}`} parts={[part]} align="start" />);
        break;
      case "citation":
        elements.push(<CitationCard key={`cit-${index}`} citation={part} onJumpToMessage={onJumpToMessage} />);
        break;
      case "event":
        elements.push(
          <Text key={`ev-${index}`} variant="meta" tone="muted">
            {part.summary}
          </Text>,
        );
        break;
    }
  });
  flushAttachments("att-end");

  return <View style={{ gap: 10 }}>{elements}</View>;
}

const OwnerMessageRow = memo(function OwnerMessageRow({
  row,
  machineLabel,
  commandsRunning,
  onPreservePosition,
  onOpenLink,
  onJumpToMessage,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  machineLabel?: string;
  commandsRunning: boolean;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onOpenLink?: (url: string) => void;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const c = useThemeColors();
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const tabContexts = row.parts.filter(
    (part): part is Extract<MessagePart, { kind: "context" }> => part.kind === "context" && part.source === "tab",
  );
  const belowContexts = row.parts.filter(
    (part): part is Extract<MessagePart, { kind: "context" }> => part.kind === "context" && part.source !== "tab",
  );
  const citations = row.parts.filter((part): part is Extract<MessagePart, { kind: "citation" }> => part.kind === "citation");
  const texts = row.parts.filter((part): part is Extract<MessagePart, { kind: "text" }> => part.kind === "text");
  const attachments = row.parts
    .filter((part): part is Extract<MessagePart, { kind: "attachment" }> => part.kind === "attachment")
    .map((part) => part.attachment);

  const copyBody = plainText(row.parts, { mode: "copy" });
  const hasBubbleContent = citations.length > 0 || texts.length > 0;
  const mayExceedFoldHeight =
    citations.length > 0 || copyBody.length >= 180 || (copyBody.match(/\n/g)?.length ?? 0) > 4;
  const metaTitle = [formatTime(row.message.createdAt), machineLabel].filter(Boolean).join(" · ");

  const menuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (copyBody) {
      items.push({
        key: "copy",
        label: "Copy",
        icon: "copy",
        onPress: () => { void copyText(copyBody); },
      });
    }
    return items;
  }, [copyBody]);

  return (
    <View style={{ alignItems: "flex-end", gap: 6 }}>
      {tabContexts.length > 0 ? <ContextChips parts={tabContexts} align="end" /> : null}

      {hasBubbleContent ? (
        <Pressable
          accessibilityLabel={`Your message: ${copyBody.slice(0, 80)}`}
          accessibilityHint="Long press for message details and actions"
          onLongPress={() => {
            if (!menuItems.length && !metaTitle) return;
            hapticSelection();
            onPreservePosition?.(row.key, true);
            setMenuOpen(true);
          }}
          style={({ pressed }) => ({
            maxWidth: "85%",
            alignSelf: "flex-end",
            backgroundColor: pressed ? c.press : c.bubble,
            borderRadius: radius.md,
            borderBottomRightRadius: radius.sm,
            paddingHorizontal: 13,
            paddingVertical: 9,
          })}
        >
          {mayExceedFoldHeight ? (
            <CollapsibleOwnerBody
              foldKey={row.key}
              expanded={expanded}
              bubbleColor={c.bubble}
              onToggle={() => {
                onPreservePosition?.(row.key, true);
                setExpanded((prev) => !prev);
              }}
            >
              <View style={{ gap: 8 }}>
                {citations.map((citation, index) => (
                  <CitationCard key={citation.id ?? index} citation={citation} onJumpToMessage={onJumpToMessage} />
                ))}
                {texts.map((text, index) => (
                  <NativeMarkdownText key={index} text={text.markdown} messageId={row.message.id} cached onOpenLink={onOpenLink} />
                ))}
              </View>
            </CollapsibleOwnerBody>
          ) : (
            <View style={{ gap: 8 }}>
              {texts.map((text, index) => (
                <NativeMarkdownText key={index} text={text.markdown} messageId={row.message.id} cached onOpenLink={onOpenLink} />
              ))}
            </View>
          )}
        </Pressable>
      ) : null}

      {belowContexts.length > 0 ? <ContextChips parts={belowContexts} align="end" /> : null}
      {attachments.length > 0 ? <AttachmentList attachments={attachments} align="end" /> : null}

      {row.waiting ? <MessageNote text={commandsRunning ? "Waits while commands run" : "Waits until Helm is done"} mine /> : null}
      {row.cutShort ? <MessageNote text={row.cutShort} mine /> : null}

      {menuOpen ? (
        <Menu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          title={metaTitle || "Message"}
          items={menuItems}
        />
      ) : null}
    </View>
  );
});

const AgentMessageRow = memo(function AgentMessageRow({
  row,
  machineLabel,
  isLastAssistant,
  retrying,
  onLoadDetails,
  onPreservePosition,
  onRetryRun,
  onOpenLink,
  onJumpToMessage,
  onDraftMessage,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  machineLabel?: string;
  isLastAssistant: boolean;
  retrying: boolean;
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onRetryRun?: () => void;
  onOpenLink?: (url: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDraftMessage?: (text: string) => void;
}) {
  const c = useThemeColors();
  const [copied, setCopied] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const copyBody = plainText(row.parts, { mode: "copy" });

  const copy = () => {
    if (!copyBody) return;
    void copyText(copyBody).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const metaTitle = [formatTime(row.message.createdAt), machineLabel].filter(Boolean).join(" · ");

  const tokenSummary = useMemo(() => {
    if (!row.usage || !isTerminalRunStatus(row.usage.run.status)) return undefined;
    const usage = runTokenUsage(row.usage.run);
    if (!usage.total) return undefined;
    const breakdown = [
      `Input ${formatTokenCount(usage.input)}`,
      ...(usage.cached ? [`cached ${formatTokenCount(usage.cached)}`] : []),
      `output ${formatTokenCount(usage.output)}`,
      ...(row.usage.toolCount ? [`${row.usage.toolCount} ${row.usage.toolCount === 1 ? "step" : "steps"}`] : []),
    ].join(" · ");
    return { total: `${formatTokenCount(usage.total)} tokens`, breakdown };
  }, [row.usage]);

  const menuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (copyBody) {
      items.push({
        key: "copy",
        label: "Copy",
        icon: "copy",
        onPress: copy,
      });
    }
    if (onRetryRun) {
      items.push({
        key: "retry",
        label: "Try again",
        icon: "retry",
        disabled: retrying,
        onPress: onRetryRun,
      });
    }
    if (tokenSummary) {
      items.push({
        key: "tokens",
        label: tokenSummary.total,
        subtitle: tokenSummary.breakdown,
        icon: "info",
        disabled: true,
        onPress: () => undefined,
      });
    }
    return items;
  }, [copyBody, onRetryRun, retrying, tokenSummary]);

  const openMenu = () => {
    hapticSelection();
    onPreservePosition?.(row.key, true);
    setMenuOpen(true);
  };

  return (
    <View style={{ alignSelf: "stretch", gap: 6 }}>
      <View accessibilityLabel={`Assistant message: ${copyBody.slice(0, 80)}`}>
        <RenderMessageBlocks
          blocks={row.blocks}
          cached
          rowKey={row.key}
          onLoadDetails={onLoadDetails}
          onPreservePosition={onPreservePosition}
          onOpenLink={onOpenLink}
          onOpenMenu={openMenu}
          onJumpToMessage={onJumpToMessage}
          onDraftMessage={onDraftMessage}
        />
      </View>

      {isLastAssistant && (copyBody || onRetryRun || metaTitle || tokenSummary) ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginLeft: -8, marginTop: -2 }}>
          {copyBody ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copied ? "Copied message" : "Copy message"}
              onPress={copy}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? c.press : "transparent",
              })}
            >
              <Icon name={copied ? "check" : "copy"} size={15} color={copied ? c.ok : c.subtle} />
            </Pressable>
          ) : null}
          {onRetryRun ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Try again"
              disabled={retrying}
              onPress={onRetryRun}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? c.press : "transparent",
                opacity: retrying ? 0.45 : 1,
              })}
            >
              <Icon name="retry" size={15} color={c.subtle} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Message actions"
            onPress={openMenu}
            style={({ pressed }) => ({
              width: 34,
              height: 34,
              borderRadius: 17,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? c.press : "transparent",
            })}
          >
            <Icon name="more" size={15} color={c.subtle} />
          </Pressable>
        </View>
      ) : null}

      {row.cutShort ? <MessageNote text={row.cutShort} /> : null}

      {menuOpen ? (
        <Menu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          title={metaTitle || "Reply"}
          items={menuItems}
        />
      ) : null}
    </View>
  );
});

const LiveMessageRow = memo(function LiveMessageRow({
  row,
  uis,
  onPreservePosition,
  onOpenLink,
  onJumpToMessage,
  onDraftMessage,
}: {
  row: Extract<TimelineRow, { kind: "live" }>;
  uis?: readonly ChatUi[];
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onOpenLink?: (url: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDraftMessage?: (text: string) => void;
}) {
  // Subscribe ONLY inside this leaf row using HelmStreamStore's single ~50 ms batching
  // so streaming text deltas never re-render ChatConversation, LegendList, Composer, or settled rows.
  const activeStream = useStreamingMessage(row.stream.threadId);
  const live = activeStream && activeStream.messageId === row.stream.messageId ? activeStream : undefined;
  const { blocks, parts, tools } = useMemo(() => {
    if (!live) {
      return { blocks: row.blocks, parts: row.parts, tools: row.stream.tools };
    }
    const mergedUis = live.uis?.length && uis?.length ? [...uis, ...live.uis] : (live.uis ?? uis);
    const nextParts = liveParts(
      {
        text: live.text,
        tools: live.tools,
        ...(live.order?.length ? { order: live.order } : {}),
        ...(live.uis?.length ? { uis: live.uis } : {}),
      },
      mergedUis ? { uis: mergedUis } : undefined,
    );
    const nextBlocks = groupMessageParts(row.key, nextParts, {
      messageId: row.stream.messageId,
      live: true,
    });
    return { blocks: nextBlocks, parts: nextParts, tools: live.tools };
  }, [live, row.blocks, row.key, row.parts, row.stream.messageId, row.stream.tools, uis]);

  const hasBlocks = blocks.length > 0;
  const activeCommands = runningCommands(tools.map((item) => item.call));
  const hasText = parts.some((part) => part.kind === "text");

  return (
    <View style={{ alignSelf: "stretch", gap: 8 }}>
      {hasBlocks ? (
        <RenderMessageBlocks
          blocks={blocks}
          cached={false}
          streaming
          rowKey={row.key}
          onPreservePosition={onPreservePosition}
          onOpenLink={onOpenLink}
          onJumpToMessage={onJumpToMessage}
          onDraftMessage={onDraftMessage}
        />
      ) : (
        <TypingDots />
      )}
      {activeCommands.length > 0 && hasText ? (
        <Text variant="caption" tone="muted">
          {activeCommands.length === 1 ? "1 command running" : `${activeCommands.length} commands running`}
        </Text>
      ) : null}
    </View>
  );
});

const EventRow = memo(function EventRow({
  row,
  onPreservePosition,
  onOpenThread,
  onOpenLink,
}: {
  row: Extract<TimelineRow, { kind: "event" }>;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onOpenThread?: (threadId: ThreadId) => void;
  onOpenLink?: (url: string) => void;
}) {
  const c = useThemeColors();
  const [expanded, setExpanded] = useState(false);
  const { event } = row;
  const dotColor = event.tone === "ok" ? c.ok : event.tone === "warn" ? c.warn : event.tone === "bad" ? c.danger : c.muted;
  const safeExternal = event.url ? safeLinkUrl(event.url) : null;
  const hasDetail = Boolean(event.detail && event.detail.trim() !== event.summary.trim());

  return (
    <View style={{ alignSelf: "stretch", gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingVertical: 2 }}>
        <Pressable
          disabled={!hasDetail}
          accessibilityRole={hasDetail ? "button" : undefined}
          accessibilityState={hasDetail ? { expanded } : undefined}
          accessibilityLabel={`${event.summary}${hasDetail ? ", show details" : ""}`}
          onPress={() => {
            onPreservePosition?.(row.key, true);
            setExpanded((v) => !v);
          }}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            flexShrink: 1,
            paddingVertical: 3,
            paddingHorizontal: 4,
            marginHorizontal: -4,
            borderRadius: radius.sm,
            backgroundColor: pressed && hasDetail ? c.press : "transparent",
          })}
        >
          <StatusDot color={dotColor} size={6} />
          <Text numberOfLines={2} variant="meta" tone="muted" style={{ flexShrink: 1 }}>
            {event.summary}
          </Text>
          {hasDetail ? <Icon name={expanded ? "chevron-down" : "chevron-right"} size={13} color={c.subtle} /> : null}
        </Pressable>

        {event.threadId && onOpenThread ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open ${event.summary}`}
            hitSlop={6}
            onPress={() => onOpenThread(event.threadId!)}
          >
            <Text variant="caption" weight="medium" tone="accent">Open</Text>
          </Pressable>
        ) : null}

        {safeExternal ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel="Open link"
            hitSlop={6}
            onPress={() => void Linking.openURL(safeExternal).catch(() => undefined)}
          >
            <Text variant="caption" weight="medium" tone="accent">Open</Text>
          </Pressable>
        ) : null}
      </View>

      {expanded && event.detail ? (
        <View
          style={{
            marginLeft: 6,
            paddingLeft: 12,
            borderLeftWidth: StyleSheet.hairlineWidth,
            borderLeftColor: c.lineStrong,
          }}
        >
          <NativeMarkdownText text={event.detail} messageId={row.messageId ?? row.key} cached onOpenLink={onOpenLink} />
        </View>
      ) : null}
    </View>
  );
});

const SettledHandoffRow = memo(function SettledHandoffRow({
  row,
  onOpenThread,
}: {
  row: Extract<TimelineRow, { kind: "settled_handoff" }>;
  onOpenThread?: (threadId: ThreadId) => void;
}) {
  const c = useThemeColors();
  const label = `${row.projectName ? `${row.projectName} · ` : ""}${row.thread.title}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Background chat ${label}, ${row.failed ? "failed" : "done"}`}
      onPress={() => onOpenThread?.(row.thread.id)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        paddingVertical: 4,
        paddingHorizontal: 4,
        marginHorizontal: -4,
        borderRadius: radius.sm,
        backgroundColor: pressed ? c.press : "transparent",
      })}
    >
      <StatusDot color={row.failed ? c.danger : c.ok} size={6} />
      <Text numberOfLines={1} variant="meta" style={{ flexShrink: 1 }}>
        {label}
      </Text>
      <Text variant="caption" tone={row.failed ? "danger" : "muted"}>
        {row.failed ? "failed" : "done"}
      </Text>
      <Icon name="chevron-right" size={14} color={c.subtle} />
    </Pressable>
  );
});

const RunMovedRow = memo(function RunMovedRow({
  fromLabel,
  toLabel,
  back,
}: {
  fromLabel?: string;
  toLabel?: string;
  back: boolean;
}) {
  const text = runMovedText({ from: fromLabel, to: toLabel, back });
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={text}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingVertical: 2 }}
    >
      <Text variant="caption" tone="subtle" style={{ flex: 1 }}>
        {text}
      </Text>
    </View>
  );
});

const UnsentRow = memo(function UnsentRow({
  entry,
  retryLabel,
  onRetry,
  onDiscard,
  onOpenLink,
}: {
  entry: OutboxEntry;
  retryLabel?: string;
  onRetry: () => void;
  onDiscard: () => void;
  onOpenLink?: (url: string) => void;
}) {
  const c = useThemeColors();
  const failed = entry.state === "failed";
  const status = failed ? "Not sent" : entry.state === "sending" ? "Sending…" : "Waiting to send";
  const attachments = entry.files.map((file) => ({
    id: file.uri,
    kind: (file.mimeType.startsWith("image/") ? "image" : "file") as "image" | "file",
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
  }));

  return (
    <View style={{ alignItems: "flex-end", gap: 6 }}>
      {entry.content ? (
        <View
          style={{
            maxWidth: "85%",
            alignSelf: "flex-end",
            backgroundColor: c.bubble,
            borderRadius: radius.md,
            borderBottomRightRadius: radius.sm,
            paddingHorizontal: 13,
            paddingVertical: 9,
            opacity: failed ? 0.8 : 0.9,
          }}
        >
          <NativeMarkdownText text={entry.content} messageId={entry.id} cached onOpenLink={onOpenLink} />
        </View>
      ) : null}
      {attachments.length > 0 ? <AttachmentList attachments={attachments} align="end" /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: space.sm }}>
        <Text accessibilityLiveRegion="polite" variant="caption" tone={failed ? "danger" : "muted"} style={{ flexShrink: 1 }}>
          {status}{entry.note ? ` · ${entry.note}` : ""}
        </Text>
        {retryLabel ? <Button label={retryLabel} size="sm" tone="ghost" onPress={onRetry} /> : null}
        {entry.state !== "sending" ? <Button label="Discard" size="sm" tone="ghost" onPress={onDiscard} /> : null}
      </View>
    </View>
  );
});

export interface TranscriptRowCallbacks {
  roleName?: string;
  commandsRunning: boolean;
  retrying: boolean;
  dismissedRunId?: string;
  lastAssistantKey?: string;
  uis?: readonly ChatUi[];
  machineLabelFor: (podId?: string) => string | undefined;
  retryLabelFor: (entry: OutboxEntry) => string | undefined;
  onLoadDetails: (messageId: MessageId) => Promise<void>;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onToolExpandedChange?: (anchorKey: string, expanded: boolean) => void;
  onRetryRun: () => void;
  onRunMissed: (run: AgentRun) => void;
  onDismissRun: (runId: string) => void;
  onRetryOutbox: (id: MessageId) => void;
  onDiscardOutbox: (id: MessageId) => void;
  onSubmitSecret?: (id: SecretRequest["id"], values: Record<string, string>) => Promise<unknown>;
  onCancelSecret?: (id: SecretRequest["id"]) => Promise<unknown>;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenLink?: (url: string) => void;
  onOpenAssistantMenu?: (meta: AssistantMessageMeta, anchorKey: string) => void;
  onJumpToMessage: (messageId: string) => void;
  onDraftMessage?: (text: string) => void;
}

/** Single memoized transcript row renderer for every `TimelineRow` kind + unsent outbox messages. */
export const TranscriptRowView = memo(function TranscriptRowView({
  item,
  callbacks,
}: {
  item: TranscriptItem;
  callbacks: TranscriptRowCallbacks;
}) {
  switch (item.kind) {
    case "unsent":
      return (
        <UnsentRow
          entry={item.entry}
          retryLabel={callbacks.retryLabelFor(item.entry)}
          onRetry={() => callbacks.onRetryOutbox(item.entry.id)}
          onDiscard={() => callbacks.onDiscardOutbox(item.entry.id)}
          onOpenLink={callbacks.onOpenLink}
        />
      );
    case "secret":
      return (
        <SecretRequestCard
          request={item.request}
          roleName={callbacks.roleName}
          onSubmit={(values) => callbacks.onSubmitSecret ? callbacks.onSubmitSecret(item.request.id, values) : Promise.resolve()}
          onCancel={callbacks.onCancelSecret ? () => callbacks.onCancelSecret!(item.request.id) : undefined}
        />
      );
    case "live":
      return (
        <LiveMessageRow
          row={item}
          uis={callbacks.uis}
          onPreservePosition={callbacks.onPreservePosition}
          onOpenLink={callbacks.onOpenLink}
          onJumpToMessage={callbacks.onJumpToMessage}
          onDraftMessage={callbacks.onDraftMessage}
        />
      );
    case "tools":
      return (
        <View style={{ alignSelf: "stretch", gap: 4 }}>
          <ToolGroup
            group={item.group}
            onLoadDetails={callbacks.onLoadDetails}
            anchorKey={item.key}
            onBeforeToggle={callbacks.onPreservePosition}
            onExpandedChange={callbacks.onToolExpandedChange}
          />
          {item.cutShort ? <MessageNote text={item.cutShort} /> : null}
        </View>
      );
    case "message":
      if (item.message.authorType === "owner") {
        return (
          <OwnerMessageRow
            row={item}
            machineLabel={callbacks.machineLabelFor(item.message.podId)}
            commandsRunning={callbacks.commandsRunning}
            onPreservePosition={callbacks.onPreservePosition}
            onOpenLink={callbacks.onOpenLink}
            onJumpToMessage={callbacks.onJumpToMessage}
          />
        );
      }
      if (item.message.authorType === "system") {
        return (
          <View style={{ alignItems: "center", paddingVertical: 4, paddingHorizontal: space.gutter }}>
            <Text variant="caption" tone="muted" align="center">
              {item.message.content.trim()}
            </Text>
          </View>
        );
      }
      return (
        <AgentMessageRow
          row={item}
          machineLabel={callbacks.machineLabelFor(item.message.podId)}
          isLastAssistant={callbacks.lastAssistantKey === item.key}
          retrying={callbacks.retrying}
          onLoadDetails={callbacks.onLoadDetails}
          onPreservePosition={callbacks.onPreservePosition}
          onRetryRun={callbacks.onRetryRun}
          onOpenLink={callbacks.onOpenLink}
          onJumpToMessage={callbacks.onJumpToMessage}
          onDraftMessage={callbacks.onDraftMessage}
        />
      );
    case "ui":
      return (
        <View style={{ alignSelf: "stretch", gap: 6 }}>
          <UiPart ui={item.ui} onOpenLink={callbacks.onOpenLink} onDraftMessage={callbacks.onDraftMessage} />
          {item.cutShort ? <MessageNote text={item.cutShort} /> : null}
        </View>
      );
    case "event":
      return (
        <EventRow
          row={item}
          onPreservePosition={callbacks.onPreservePosition}
          onOpenThread={callbacks.onOpenThread}
          onOpenLink={callbacks.onOpenLink}
        />
      );
    case "settled_handoff":
      return <SettledHandoffRow row={item} onOpenThread={callbacks.onOpenThread} />;
    case "settled_t3": {
      const safe = item.watch.link ? safeLinkUrl(item.watch.link) : null;
      return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2 }}>
          <Text numberOfLines={1} variant="meta" tone="muted" style={{ flexShrink: 1 }}>
            {item.watch.title ?? "T3 Code"}
          </Text>
          {safe ? (
            <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(safe).catch(() => undefined)}>
              <Text variant="caption" weight="medium" tone="accent">Open</Text>
            </Pressable>
          ) : null}
        </View>
      );
    }
    case "moved":
      return (
        <RunMovedRow
          fromLabel={callbacks.machineLabelFor(item.from)}
          toLabel={callbacks.machineLabelFor(item.to)}
          back={item.back}
        />
      );
    case "waiting_note":
      if (item.who === "owner") return null; // Owner waiting messages already render their own aligned note.
      return <MessageNote text="Background report waits until this turn finishes" />;
    case "failed_run":
      if (item.run.id === callbacks.dismissedRunId) return null;
      return (
        <RunFailedBanner
          run={item.run}
          machineLabel={callbacks.machineLabelFor(item.run.podId)}
          retrying={callbacks.retrying}
          onRetry={callbacks.onRetryRun}
          onDismiss={() => callbacks.onDismissRun(item.run.id)}
        />
      );
    case "missed_run":
      if (item.run.id === callbacks.dismissedRunId) return null;
      return (
        <RunMissedBanner
          run={item.run}
          retrying={callbacks.retrying}
          onRetry={() => callbacks.onRunMissed(item.run)}
          onDismiss={() => callbacks.onDismissRun(item.run.id)}
        />
      );
  }
});

/* ------------------------------------------------------------------------ */
/* Block-split assistant rows + single shared whole-message menu            */
/* ------------------------------------------------------------------------ */

/** Whole-message actions menu (mounted once in ChatConversation when opened). */
export const AssistantMessageMenu = memo(function AssistantMessageMenu({
  meta,
  machineLabel,
  retrying,
  onRetryRun,
  onClose,
}: {
  meta: AssistantMessageMeta;
  machineLabel?: string;
  retrying?: boolean;
  onRetryRun?: () => void;
  onClose: () => void;
}) {
  const time = meta.message ? formatTime(meta.message.createdAt) : "";
  const title = [time, machineLabel].filter(Boolean).join(" · ") || "Reply";

  const tokenSummary = useMemo(() => {
    if (!meta.usage || !isTerminalRunStatus(meta.usage.run.status)) return undefined;
    const usage = runTokenUsage(meta.usage.run);
    if (!usage.total) return undefined;
    const breakdown = [
      `Input ${formatTokenCount(usage.input)}`,
      ...(usage.cached ? [`cached ${formatTokenCount(usage.cached)}`] : []),
      `output ${formatTokenCount(usage.output)}`,
      ...(meta.usage.toolCount ? [`${meta.usage.toolCount} ${meta.usage.toolCount === 1 ? "step" : "steps"}`] : []),
    ].join(" · ");
    return { total: `${formatTokenCount(usage.total)} tokens`, breakdown };
  }, [meta.usage]);

  const items = useMemo<MenuItem[]>(() => {
    const out: MenuItem[] = [];
    if (meta.copyBody) {
      out.push({
        key: "copy",
        label: "Copy",
        icon: "copy",
        onPress: () => { void copyText(meta.copyBody); },
      });
    }
    if (onRetryRun) {
      out.push({
        key: "retry",
        label: "Try again",
        icon: "retry",
        disabled: retrying,
        onPress: onRetryRun,
      });
    }
    if (tokenSummary) {
      out.push({
        key: "tokens",
        label: tokenSummary.total,
        subtitle: tokenSummary.breakdown,
        icon: "info",
        disabled: true,
        onPress: () => undefined,
      });
    }
    return out;
  }, [meta.copyBody, onRetryRun, retrying, tokenSummary]);

  return <Menu open onClose={onClose} title={title} items={items} />;
});

/** Single settled Markdown block row (renders in native EnrichedMarkdownText even while later blocks stream). */
const AssistantBlockRow = memo(
  function AssistantBlockRow({
    row,
    callbacks,
  }: {
    row: Extract<FeedRow, { kind: "assistant_block" }>;
    callbacks: TranscriptRowCallbacks;
  }) {
    const hasMenu = Boolean(row.meta.copyBody && callbacks.onOpenAssistantMenu);
    const openMenu = useMemo(
      () =>
        hasMenu
          ? () => {
              hapticSelection();
              callbacks.onOpenAssistantMenu?.(row.meta, row.key);
            }
          : undefined,
      [callbacks, hasMenu, row.key, row.meta],
    );
    return (
      <View
        style={{ alignSelf: "stretch" }}
        accessibilityLabel={
          row.partIndex === 0 && row.chunkIndex === 0
            ? `Assistant message: ${(row.meta.copyBody || row.markdown).slice(0, 80)}`
            : undefined
        }
      >
        <NativeMarkdownText
          text={row.markdown}
          messageId={row.messageId}
          cached
          onOpenLink={callbacks.onOpenLink}
          onOpenMenu={openMenu}
        />
      </View>
    );
  },
  (prev, next) =>
    prev.row.key === next.row.key &&
    prev.row.markdown === next.row.markdown &&
    prev.row.meta.copyBody === next.row.meta.copyBody &&
    prev.callbacks.onOpenLink === next.callbacks.onOpenLink &&
    prev.callbacks.onOpenAssistantMenu === next.callbacks.onOpenAssistantMenu,
);

/** Single trailing live block row; subscribes locally to `useStreamingMessage` so settled blocks never re-render. */
const LiveTailRow = memo(function LiveTailRow({
  row,
  onOpenLink,
}: {
  row: Extract<FeedRow, { kind: "live_tail" }>;
  onOpenLink?: (url: string) => void;
}) {
  const activeStream = useStreamingMessage(row.threadId);
  const live = activeStream && activeStream.messageId === row.messageId ? activeStream : undefined;

  if (row.blockKind === "typing") {
    return (
      <View style={{ alignSelf: "stretch" }}>
        <TypingDots />
      </View>
    );
  }

  const chunk =
    live && row.partIndex >= 0
      ? extractLiveTailChunk(live, row.partIndex, row.chunkIndex, row.uis)
      : null;
  const text = chunk?.markdown ?? row.fallbackMarkdown ?? "";
  const activeCount = row.runningCommandCount ?? 0;
  if (!text.trim() && activeCount === 0) return null;

  return (
    <View style={{ alignSelf: "stretch", gap: 6 }}>
      {text.trim() ? (
        <NativeMarkdownText
          text={text}
          messageId={row.messageId}
          cached={false}
          streaming
          onOpenLink={onOpenLink}
        />
      ) : null}
      {activeCount > 0 ? (
        <Text variant="caption" tone="muted">
          {activeCount === 1 ? "1 command running" : `${activeCount} commands running`}
        </Text>
      ) : null}
    </View>
  );
});

/** Single non-text part inside an assistant message (tool group, UiPart, attachments, citations, chips). */
const AssistantPartRow = memo(function AssistantPartRow({
  row,
  callbacks,
}: {
  row: Extract<FeedRow, { kind: "assistant_part" }>;
  callbacks: TranscriptRowCallbacks;
}) {
  if (row.attachments?.length) {
    return <AttachmentList attachments={row.attachments} align="start" />;
  }
  if (row.block.kind === "tools") {
    return (
      <ToolGroup
        group={row.block.group}
        onLoadDetails={callbacks.onLoadDetails}
        anchorKey={row.key}
        onBeforeToggle={callbacks.onPreservePosition}
        onExpandedChange={callbacks.onToolExpandedChange}
      />
    );
  }
  const { part } = row.block;
  switch (part.kind) {
    case "ui":
      return (
        <UiPart
          ui={part.ui}
          call={part.call}
          onOpenLink={callbacks.onOpenLink}
          onDraftMessage={callbacks.onDraftMessage}
        />
      );
    case "context":
      return <ContextChips parts={[part]} align="start" />;
    case "citation":
      return <CitationCard citation={part} onJumpToMessage={callbacks.onJumpToMessage} />;
    case "event":
      return (
        <Text variant="meta" tone="muted">
          {part.summary}
        </Text>
      );
    default:
      return null;
  }
});

/** Whole-message footer under the last block of an assistant message (Copy, Try again, "..." menu, cutShort). */
const AssistantFooterRow = memo(function AssistantFooterRow({
  row,
  callbacks,
}: {
  row: Extract<FeedRow, { kind: "assistant_footer" }>;
  callbacks: TranscriptRowCallbacks;
}) {
  const c = useThemeColors();
  const [copied, setCopied] = useState(false);
  const { copyBody, cutShort } = row.meta;

  const copy = () => {
    if (!copyBody) return;
    hapticSelection();
    void copyText(copyBody).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <View style={{ alignSelf: "stretch", gap: 4 }}>
      {row.isLastAssistant && (copyBody || callbacks.onRetryRun) ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginLeft: -8, marginTop: -2 }}>
          {copyBody ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={copied ? "Copied message" : "Copy message"}
              onPress={copy}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? c.press : "transparent",
              })}
            >
              <Icon name={copied ? "check" : "copy"} size={15} color={copied ? c.ok : c.subtle} />
            </Pressable>
          ) : null}
          {callbacks.onRetryRun ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Try again"
              disabled={callbacks.retrying}
              onPress={callbacks.onRetryRun}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? c.press : "transparent",
                opacity: callbacks.retrying ? 0.45 : 1,
              })}
            >
              <Icon name="retry" size={15} color={c.subtle} />
            </Pressable>
          ) : null}
          {callbacks.onOpenAssistantMenu ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Message actions"
              onPress={() => {
                hapticSelection();
                callbacks.onOpenAssistantMenu?.(row.meta, row.key);
              }}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? c.press : "transparent",
              })}
            >
              <Icon name="more" size={15} color={c.subtle} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {cutShort ? <MessageNote text={cutShort} /> : null}
    </View>
  );
});

/** Top-level row renderer for block-split `FeedRow` items in `ChatConversation`. */
export const FeedRowView = memo(function FeedRowView({
  row,
  callbacks,
}: {
  row: FeedRow;
  callbacks: TranscriptRowCallbacks;
}) {
  switch (row.kind) {
    case "assistant_block":
      return <AssistantBlockRow row={row} callbacks={callbacks} />;
    case "live_tail":
      return <LiveTailRow row={row} onOpenLink={callbacks.onOpenLink} />;
    case "assistant_part":
      return <AssistantPartRow row={row} callbacks={callbacks} />;
    case "assistant_footer":
      return <AssistantFooterRow row={row} callbacks={callbacks} />;
    case "timeline":
      return <TranscriptRowView item={row.item} callbacks={callbacks} />;
  }
});
