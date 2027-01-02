import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Linking, Pressable, Text, View } from "react-native";
import {
  groupMessageParts, isTerminalRunStatus, liveParts, plainText, runningCommands, runMovedText,
  type AgentRun, type ChatUi, type MessageBlock, type MessageId, type MessagePart, type ThreadId, type TimelineRow,
} from "@helm/protocol";
import { copyText } from "../../lib/clipboard";
import type { OutboxEntry } from "../../lib/outbox";
import { useReducedMotion, useThemeColors } from "../../lib/theme";
import { Button, StatusDot } from "../ui";
import { RunFailedBanner, RunMissedBanner } from "./ActiveRunBar";
import { AttachmentList, CitationCard, ContextChips } from "./ContextParts";
import { formatTime, formatTokenCount, runTokenUsage } from "./format";
import { useThrottledLiveStream } from "./live-selectors";
import { MarkdownText, safeLinkUrl } from "./MarkdownText";
import { ToolGroup } from "./ToolGroup";
import { UiPart } from "./UiPart";

export type TranscriptItem = TimelineRow | { kind: "unsent"; key: string; entry: OutboxEntry };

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

function AgentHeader({ name, live = false }: { name: string; live?: boolean }) {
  const c = useThemeColors();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, marginBottom: 4 }}>
      <View
        style={{
          width: 20,
          height: 20,
          borderRadius: 10,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: c.violetSoft,
          borderWidth: 1,
          borderColor: c.violet + "55",
        }}
      >
        <Text style={{ color: c.violet, fontSize: 10.5, fontWeight: "800" }}>
          {(name.trim()[0] ?? "H").toUpperCase()}
        </Text>
      </View>
      <Text style={{ color: c.muted, fontSize: 12.5, fontWeight: "700" }}>{name}</Text>
      {live ? <StatusDot color={c.accent} size={6} pulse /> : null}
    </View>
  );
}

/** Quiet note under a message or tool group (cut short, or waiting for the active turn). */
export function MessageNote({ text, mine = false }: { text: string; mine?: boolean }) {
  const c = useThemeColors();
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: mine ? "flex-end" : "flex-start",
        gap: 6,
        marginTop: 4,
        paddingHorizontal: 2,
      }}
    >
      <Text selectable style={{ color: mine ? c.muted : c.gold, fontSize: 12, lineHeight: 17, flexShrink: 1 }}>
        {text}
      </Text>
    </View>
  );
}

function RunUsagePill({ run, toolCount }: { run: AgentRun; toolCount: number }) {
  const c = useThemeColors();
  const [open, setOpen] = useState(false);
  if (!isTerminalRunStatus(run.status)) return null;
  const usage = runTokenUsage(run);
  if (!usage.total) return null;
  const breakdown = [
    `Input ${formatTokenCount(usage.input)}`,
    ...(usage.cached ? [`cached ${formatTokenCount(usage.cached)}`] : []),
    `output ${formatTokenCount(usage.output)}`,
    ...(toolCount ? [`${toolCount} ${toolCount === 1 ? "step" : "steps"}`] : []),
  ].join(" · ");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${formatTokenCount(usage.total)} tokens: ${breakdown}`}
      hitSlop={8}
      onPress={() => setOpen((v) => !v)}
      style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
    >
      <Text style={{ color: c.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
        {open ? breakdown : `· ${formatTokenCount(usage.total)} tok`}
      </Text>
    </Pressable>
  );
}

function RenderMessageBlocks({
  blocks,
  cached,
  streaming = false,
  rowKey,
  onLoadDetails,
  onPreservePosition,
  onOpenLink,
  onJumpToMessage,
  onDraftMessage,
}: {
  blocks: readonly MessageBlock[];
  cached: boolean;
  streaming?: boolean;
  rowKey?: string;
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onOpenLink?: (url: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDraftMessage?: (text: string) => void;
}) {
  const attachments: Extract<MessagePart, { kind: "attachment" }>["attachment"][] = [];
  const elements: React.ReactNode[] = [];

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
        />,
      );
      return;
    }
    const { part } = block;
    switch (part.kind) {
      case "text":
        elements.push(
          <MarkdownText
            key={`text-${index}`}
            text={part.markdown}
            cached={cached}
            streaming={streaming && index === blocks.length - 1}
            onOpenLink={onOpenLink}
          />,
        );
        break;
      case "ui":
        elements.push(<UiPart key={`ui-${part.ui.id}`} ui={part.ui} call={part.call} onOpenLink={onOpenLink} onDraftMessage={onDraftMessage} />);
        break;
      case "context":
        elements.push(<ContextChips key={`ctx-${index}`} parts={[part]} align="start" />);
        break;
      case "citation":
        elements.push(<CitationCard key={`cit-${index}`} citation={part} onJumpToMessage={onJumpToMessage} />);
        break;
      case "event":
        elements.push(
          <Text key={`ev-${index}`} style={{ fontSize: 12.5 }}>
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
  onOpenLink,
  onJumpToMessage,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  machineLabel?: string;
  commandsRunning: boolean;
  onOpenLink?: (url: string) => void;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const c = useThemeColors();
  const [copied, setCopied] = useState(false);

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

  const copy = () => {
    if (!copyBody) return;
    void copyText(copyBody).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <View style={{ alignItems: "flex-end", gap: 6 }}>
      {tabContexts.length > 0 ? <ContextChips parts={tabContexts} align="end" /> : null}

      {hasBubbleContent ? (
        <Pressable
          onLongPress={copy}
          accessibilityHint="Long press to copy"
          style={{
            maxWidth: "88%",
            alignSelf: "flex-end",
            gap: 8,
            backgroundColor: c.accentSoft,
            borderColor: c.accent + "44",
            borderWidth: 1,
            borderRadius: 18,
            borderBottomRightRadius: 6,
            paddingHorizontal: 13,
            paddingVertical: 10,
          }}
        >
          {citations.map((citation, index) => (
            <CitationCard key={citation.id ?? index} citation={citation} onJumpToMessage={onJumpToMessage} />
          ))}
          {texts.map((text, index) => (
            <MarkdownText key={index} text={text.markdown} cached onOpenLink={onOpenLink} />
          ))}
        </Pressable>
      ) : null}

      {belowContexts.length > 0 ? <ContextChips parts={belowContexts} align="end" /> : null}
      {attachments.length > 0 ? <AttachmentList attachments={attachments} align="end" /> : null}

      <View style={{ flexDirection: "row", gap: 6, paddingHorizontal: 4, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
        <Text style={{ color: c.muted, fontSize: 11 }}>{formatTime(row.message.createdAt)}</Text>
        {machineLabel ? <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, maxWidth: 140 }}>· {machineLabel}</Text> : null}
        {copyBody ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy message"
            onPress={copy}
            style={{ minWidth: 44, minHeight: 44, marginVertical: -14, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ color: copied ? c.green : c.muted, fontSize: 11, fontWeight: "700" }}>{copied ? "Copied" : "Copy"}</Text>
          </Pressable>
        ) : null}
      </View>

      {row.waiting ? <MessageNote text={commandsRunning ? "Waits while commands run" : "Waits until Helm is done"} mine /> : null}
      {row.cutShort ? <MessageNote text={row.cutShort} mine /> : null}
    </View>
  );
});

const AgentMessageRow = memo(function AgentMessageRow({
  row,
  roleName,
  machineLabel,
  onLoadDetails,
  onPreservePosition,
  onOpenLink,
  onJumpToMessage,
  onDraftMessage,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  roleName?: string;
  machineLabel?: string;
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onOpenLink?: (url: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDraftMessage?: (text: string) => void;
}) {
  const c = useThemeColors();
  const [copied, setCopied] = useState(false);
  const copyBody = plainText(row.parts, { mode: "copy" });

  const copy = () => {
    if (!copyBody) return;
    void copyText(copyBody).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <View style={{ alignSelf: "stretch", gap: 6 }}>
      {!row.continued ? <AgentHeader name={roleName ?? row.message.authorName} /> : null}

      <Pressable onLongPress={copy} accessibilityHint="Long press to copy">
        <RenderMessageBlocks
          blocks={row.blocks}
          cached
          rowKey={row.key}
          onLoadDetails={onLoadDetails}
          onPreservePosition={onPreservePosition}
          onOpenLink={onOpenLink}
          onJumpToMessage={onJumpToMessage}
          onDraftMessage={onDraftMessage}
        />
      </Pressable>

      <View style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap", paddingTop: 2 }}>
        <Text style={{ color: c.muted, fontSize: 11 }}>{formatTime(row.message.createdAt)}</Text>
        {machineLabel ? <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, maxWidth: 160 }}>· {machineLabel}</Text> : null}
        {copyBody ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy message"
            onPress={copy}
            style={{ minWidth: 44, minHeight: 44, marginVertical: -14, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ color: copied ? c.green : c.muted, fontSize: 11, fontWeight: "700" }}>{copied ? "Copied" : "Copy"}</Text>
          </Pressable>
        ) : null}
        {row.usage ? <RunUsagePill run={row.usage.run} toolCount={row.usage.toolCount} /> : null}
      </View>

      {row.cutShort ? <MessageNote text={row.cutShort} /> : null}
    </View>
  );
});

const LiveMessageRow = memo(function LiveMessageRow({
  row,
  roleName,
  uis,
  onPreservePosition,
  onOpenLink,
  onJumpToMessage,
  onDraftMessage,
}: {
  row: Extract<TimelineRow, { kind: "live" }>;
  roleName?: string;
  uis?: readonly ChatUi[];
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onOpenLink?: (url: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDraftMessage?: (text: string) => void;
}) {
  const c = useThemeColors();
  // Subscribe ONLY inside this leaf row (~50 ms throttle) so streaming text deltas
  // never re-render ChatConversation, LegendList, Composer, or settled message rows.
  const live = useThrottledLiveStream(row.stream.threadId, row.stream.messageId);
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
      {!row.continued ? <AgentHeader name={roleName ?? "Helm"} live /> : null}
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
        <Text style={{ color: c.muted, fontSize: 12 }}>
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
  const dotColor = event.tone === "ok" ? c.green : event.tone === "warn" ? c.gold : event.tone === "bad" ? c.red : c.muted;
  const safeExternal = event.url ? safeLinkUrl(event.url) : null;
  const hasDetail = Boolean(event.detail && event.detail.trim() !== event.summary.trim());

  return (
    <View style={{ alignSelf: "stretch", gap: 6 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          alignSelf: "flex-start",
          maxWidth: "100%",
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.line,
          backgroundColor: c.panel,
        }}
      >
        <Pressable
          disabled={!hasDetail}
          accessibilityRole={hasDetail ? "button" : undefined}
          accessibilityState={hasDetail ? { expanded } : undefined}
          accessibilityLabel={`${event.summary}${hasDetail ? ", show details" : ""}`}
          onPress={() => {
            onPreservePosition?.(row.key, true);
            setExpanded((v) => !v);
          }}
          style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 }}
        >
          <StatusDot color={dotColor} size={6} />
          <Text numberOfLines={2} style={{ color: c.text, fontSize: 12.5, fontWeight: "600", flexShrink: 1 }}>
            {event.summary}
          </Text>
          {hasDetail ? <Text style={{ color: c.muted, fontSize: 11 }}>{expanded ? "▾" : "▸"}</Text> : null}
        </Pressable>

        {event.threadId && onOpenThread ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open ${event.summary}`}
            hitSlop={6}
            onPress={() => onOpenThread(event.threadId!)}
          >
            <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Open ↗</Text>
          </Pressable>
        ) : null}

        {safeExternal ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel="Open link"
            hitSlop={6}
            onPress={() => void Linking.openURL(safeExternal).catch(() => undefined)}
          >
            <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Open ↗</Text>
          </Pressable>
        ) : null}

        <Text style={{ color: c.muted, fontSize: 11 }}>{formatTime(row.createdAt)}</Text>
      </View>

      {expanded && event.detail ? (
        <View
          style={{
            marginLeft: 8,
            padding: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.panel,
          }}
        >
          <MarkdownText text={event.detail} cached onOpenLink={onOpenLink} />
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
        alignSelf: "flex-start",
        maxWidth: "100%",
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: c.line,
        backgroundColor: c.panel,
        opacity: pressed ? 0.72 : 1,
      })}
    >
      <StatusDot color={row.failed ? c.red : c.green} size={6} />
      <Text numberOfLines={1} style={{ color: c.text, fontSize: 12.5, fontWeight: "600", flexShrink: 1 }}>
        {label}
      </Text>
      <Text style={{ color: row.failed ? c.red : c.muted, fontSize: 11.5 }}>
        {row.failed ? "failed" : "done"}
      </Text>
      <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Open ↗</Text>
      <Text style={{ color: c.muted, fontSize: 11 }}>{formatTime(row.createdAt)}</Text>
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
  const c = useThemeColors();
  const text = runMovedText({ from: fromLabel, to: toLabel, back });
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={text}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingVertical: 2 }}
    >
      <Text style={{ color: c.muted, fontSize: 12 }}>⇄</Text>
      <Text style={{ flex: 1, color: c.muted, fontSize: 12, lineHeight: 17 }}>{text}</Text>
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
            maxWidth: "88%",
            alignSelf: "flex-end",
            backgroundColor: c.accentSoft,
            borderColor: c.accent + "44",
            borderWidth: 1,
            borderRadius: 18,
            borderBottomRightRadius: 6,
            paddingHorizontal: 13,
            paddingVertical: 10,
            opacity: failed ? 0.85 : 0.92,
          }}
        >
          <MarkdownText text={entry.content} cached onOpenLink={onOpenLink} />
        </View>
      ) : null}
      {attachments.length > 0 ? <AttachmentList attachments={attachments} align="end" /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
        <Text accessibilityLiveRegion="polite" style={{ color: failed ? c.red : c.muted, fontSize: 12, flexShrink: 1 }}>
          {status}{entry.note ? ` · ${entry.note}` : ""}
        </Text>
        {retryLabel ? <Button label={retryLabel} size="sm" onPress={onRetry} /> : null}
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
  uis?: readonly ChatUi[];
  machineLabelFor: (podId?: string) => string | undefined;
  retryLabelFor: (entry: OutboxEntry) => string | undefined;
  onLoadDetails: (messageId: MessageId) => Promise<void>;
  onPreservePosition?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onRetryRun: () => void;
  onRunMissed: (run: AgentRun) => void;
  onDismissRun: (runId: string) => void;
  onRetryOutbox: (id: MessageId) => void;
  onDiscardOutbox: (id: MessageId) => void;
  onOpenThread: (threadId: ThreadId) => void;
  onOpenLink?: (url: string) => void;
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
  const c = useThemeColors();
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
    case "live":
      return (
        <LiveMessageRow
          row={item}
          roleName={callbacks.roleName}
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
          {item.opensTurn ? <AgentHeader name={callbacks.roleName ?? "Helm"} /> : null}
          <ToolGroup
            group={item.group}
            onLoadDetails={callbacks.onLoadDetails}
            anchorKey={item.key}
            onBeforeToggle={callbacks.onPreservePosition}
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
            onOpenLink={callbacks.onOpenLink}
            onJumpToMessage={callbacks.onJumpToMessage}
          />
        );
      }
      if (item.message.authorType === "system") {
        return (
          <View style={{ alignItems: "center", paddingVertical: 4, paddingHorizontal: 16 }}>
            <Text style={{ color: c.muted, fontSize: 12, textAlign: "center", lineHeight: 17 }}>
              {item.message.content.trim()}
            </Text>
          </View>
        );
      }
      return (
        <AgentMessageRow
          row={item}
          roleName={callbacks.roleName}
          machineLabel={callbacks.machineLabelFor(item.message.podId)}
          onLoadDetails={callbacks.onLoadDetails}
          onPreservePosition={callbacks.onPreservePosition}
          onOpenLink={callbacks.onOpenLink}
          onJumpToMessage={callbacks.onJumpToMessage}
          onDraftMessage={callbacks.onDraftMessage}
        />
      );
    case "ui":
      return (
        <View style={{ alignSelf: "stretch", gap: 6 }}>
          {!item.continued ? <AgentHeader name={callbacks.roleName ?? "Helm"} /> : null}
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
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            alignSelf: "flex-start",
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.panel,
          }}
        >
          <Text numberOfLines={1} style={{ color: c.text, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
            {item.watch.title ?? "T3 Code"}
          </Text>
          {safe ? (
            <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(safe).catch(() => undefined)}>
              <Text style={{ color: c.accent, fontSize: 12, fontWeight: "700" }}>Open ↗</Text>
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
