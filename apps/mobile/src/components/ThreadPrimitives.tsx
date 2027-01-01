import { memo, useEffect, useRef, useState } from "react";
import { Linking, Pressable, Text, TextInput, View } from "react-native";
import {
  formatToolCall, lastOutputLine, NOBODY, nonZeroExit, runningCommands, WAITS_WORDS,
  type AgentRun, type Attachment, type MessageId, type SecretRequest, type ThreadMessage, type ToolCall,
} from "@helm/protocol";
import { copyText } from "../lib/clipboard";
import { canUseFiles, saveToPhone } from "../lib/device-files";
import { joinDictatedText } from "../lib/dictation";
import { errorText, pod, useDictation, useHelm } from "../lib/helm";
import type { LocalFile, OutboxEntry } from "../lib/outbox";
import type { LiveStream } from "../lib/stream-store";
import { splitSystemNote } from "../lib/system-note";
import { useThemeColors, type ThemeColors } from "../lib/theme";
import { toolDetails } from "../lib/tool-preview";
import { MarkdownText, safeLinkUrl } from "./MarkdownText";
import { Banner, Button, Chip, StatusDot, VoiceWaveform, monoFont } from "./ui";

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return formatElapsed(ms);
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function useNow(active: boolean, intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

/* ------------------------------------------------------------------------ */
/* Tool calls                                                               */
/* ------------------------------------------------------------------------ */

function toolColor(c: ThemeColors, status: ToolCall["status"]) {
  switch (status) {
    case "succeeded": return c.green;
    case "failed": return c.red;
    case "blocked": return c.gold;
    case "running": return c.accent;
    case "stopped": return c.muted;
    default: return c.gold;
  }
}

const toolStatusLabel: Record<ToolCall["status"], string> = {
  pending: "Starting", running: "Running", succeeded: "Done", failed: "Failed", blocked: "Not allowed", stopped: "Stopped",
};

/** How a call ended. A command that ran says its exit code; 1 of a search that found nothing is no alarm. */
function toolOutcome(c: ThemeColors, call: ToolCall): { label: string; color: string } {
  const exit = nonZeroExit(call);
  return exit ? { label: `Exit ${exit.code}`, color: exit.harmless ? c.muted : c.gold } : { label: toolStatusLabel[call.status], color: toolColor(c, call.status) };
}

function ToolCallRow({ call, onLoadDetails }: { call: ToolCall; onLoadDetails?: () => Promise<void> }) {
  const c = useThemeColors();
  const { verb, detail, label } = formatToolCall(call);
  const outcome = toolOutcome(c, call);
  const said = (call.status === "running" && lastOutputLine(call)) || detail;
  const [open, setOpen] = useState(false);
  const live = call.status === "running" || call.status === "pending";
  const now = useNow(live && Boolean(call.startedAt));
  const started = call.startedAt ? Date.parse(call.startedAt) : NaN;
  const finished = call.finishedAt ? Date.parse(call.finishedAt) : NaN;
  const duration = Number.isFinite(started) ? (Number.isFinite(finished) ? finished - started : live ? now - started : NaN) : NaN;
  const { input, output, missing } = open ? toolDetails(call) : { input: "", output: "", missing: false };
  return (
    <Pressable
      accessibilityRole="button" accessibilityState={{ expanded: open }}
      accessibilityLabel={`${label ?? [verb, detail].filter(Boolean).join(" ")}, ${outcome.label}`}
      onPress={() => setOpen((value) => !value)}
      style={({ pressed }) => ({ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 10, backgroundColor: pressed ? c.panelAlt : "transparent", gap: 6 })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <StatusDot color={outcome.color} pulse={live} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.text, fontSize: 12.5 }}>
          <Text style={{ fontWeight: "600" }}>{label ?? verb}</Text>{said ? <Text style={{ color: c.muted, fontFamily: monoFont, fontSize: 11.5 }}>{`  ${said}`}</Text> : null}
        </Text>
        {outcome.label !== toolStatusLabel.succeeded && call.status !== "running" && <Text style={{ color: outcome.color, fontSize: 11, fontWeight: "700" }}>{outcome.label}</Text>}
        {Number.isFinite(duration) && <Text style={{ color: c.muted, fontSize: 11 }}>{formatDuration(duration)}</Text>}
        <Text style={{ color: c.muted, fontSize: 11 }}>{open ? "▾" : "▸"}</Text>
      </View>
      {open && (
        <View style={{ gap: 6 }}>
          <Text style={{ color: c.muted, fontSize: 11 }}>{call.tool}</Text>
          {input ? <PreviewBox label="Input" text={input} /> : null}
          {output ? <PreviewBox label={call.error ? "Error" : "Output"} text={output} tone={call.error ? c.red : undefined} /> : null}
          {missing && onLoadDetails ? <MissingDetails onLoad={onLoadDetails} /> : null}
          {!input && !output && !missing ? <Text style={{ color: c.muted, fontSize: 12 }}>No details yet</Text> : null}
        </View>
      )}
    </Pressable>
  );
}

/** Stands in for the values an open row still has to load, and loads them. */
function MissingDetails({ onLoad }: { onLoad: () => Promise<void> }) {
  const c = useThemeColors();
  const { connection } = useHelm();
  const online = connection.state === "online";
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const load = useRef(onLoad);
  load.current = onLoad;
  // Also tries again when the pod or its event stream comes back.
  useEffect(() => {
    if (!online) return;
    let active = true;
    setError(undefined);
    load.current().catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [attempt, connection.revision, connection.streaming, online]);
  if (!online) return <Text style={{ color: c.muted, fontSize: 12 }}>Offline. Details load when the pod reconnects.</Text>;
  if (error === undefined) return <Text accessibilityLiveRegion="polite" style={{ color: c.muted, fontSize: 12 }}>Loading details…</Text>;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: c.red, fontSize: 12 }}>Could not load details: {error}</Text>
      <Button label="Retry" size="sm" onPress={() => setAttempt((count) => count + 1)} />
    </View>
  );
}

function PreviewBox({ label, text, tone }: { label: string; text: string; tone?: string }) {
  const c = useThemeColors();
  return (
    <View style={{ backgroundColor: c.bg, borderRadius: 8, borderWidth: 1, borderColor: c.line, padding: 8, gap: 4 }}>
      <Text style={{ color: c.muted, fontSize: 10, fontWeight: "800", letterSpacing: 0.6, textTransform: "uppercase" }}>{label}</Text>
      <Text selectable style={{ color: tone ?? c.text, fontFamily: monoFont, fontSize: 11.5, lineHeight: 16 }}>{text}</Text>
    </View>
  );
}

/** Live and completed tool calls for one message, each expandable to an input/output preview. */
export function ToolCallGroup({ toolCalls, onLoadDetails }: { toolCalls: ToolCall[]; onLoadDetails?: () => Promise<void> }) {
  const c = useThemeColors();
  if (!toolCalls.length) return null;
  return (
    <View style={{ borderWidth: 1, borderColor: c.line, borderRadius: 12, paddingVertical: 4, backgroundColor: c.panel }}>
      {toolCalls.map((call) => <ToolCallRow key={call.id} call={call} onLoadDetails={onLoadDetails} />)}
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Runs                                                                     */
/* ------------------------------------------------------------------------ */

/** `doing`: what its calls do right now, in words. `pause`: why it waits (Hub, any able computer, or offline computer). */
export function runStatusLabel(
  run: Pick<AgentRun, "status"> & Partial<Pick<AgentRun, "error" | "summary" | "podId">>,
  { doing, pause }: { doing?: string; pause?: string } = {},
): string {
  if (pause) return pause;
  if (run.podId === NOBODY && (run.status === "queued" || run.status === "running")) return "Waits for a computer that can do this";
  switch (run.status) {
    case "queued": return "Queued";
    case "running": return doing ?? "Thinking…";
    case "waiting_input": return "Waiting for input";
    case "completed": return "Completed";
    case "failed": return "Failed";
    case "cancelled": return "Stopped";
    case "skipped": return run.error?.trim() ? "Missed" : "Called off";
  }
}

/** Active run status with a live elapsed timer, optional waiting-message row, and Stop (`runs.cancel`). */
export function ActiveRunBar({ run, doing, pause, machineLabel, waits, onCancel, cancelling = false, onContinue, continuing = false }: {
  run: AgentRun;
  doing?: { text: string; since?: string };
  pause?: { checking: boolean; text: string };
  machineLabel?: string;
  waits?: { who: keyof typeof WAITS_WORDS; what: string };
  onCancel?: () => void;
  cancelling?: boolean;
  onContinue?: () => void;
  continuing?: boolean;
}) {
  const c = useThemeColors();
  const [mountedAt] = useState(() => Date.now());
  const now = useNow(true);
  const started = run.startedAt ? Date.parse(run.startedAt) : mountedAt;
  const waiting = run.status === "waiting_input" || !!pause;
  const tone = waiting ? c.gold : run.status === "queued" ? c.muted : c.accent;
  return (
    <View style={{ borderRadius: 12, borderWidth: 1, borderColor: tone + "55", backgroundColor: c.panel, overflow: "hidden" }}>
      <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8, paddingHorizontal: 12 }}>
        <StatusDot color={tone} pulse={!pause || pause.checking} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.text, fontSize: 13, fontWeight: "700" }}>
          {runStatusLabel(run, { doing: doing?.text, pause: pause?.text })}{run.status === "running" && !pause && doing?.since ? <Text style={{ color: c.muted, fontWeight: "400" }}>{` · since ${formatTime(doing.since)}`}</Text> : null}
        </Text>
        {pause?.checking && onContinue ? <Button label={continuing ? "Starting…" : "Go on"} size="sm" disabled={continuing} onPress={onContinue} /> : null}
        {machineLabel && !pause ? <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, maxWidth: 110 }}>{machineLabel}</Text> : null}
        {!pause ? <Text style={{ color: c.muted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{formatElapsed(now - (Number.isFinite(started) ? started : mountedAt))}</Text> : null}
        {onCancel && <Button label={cancelling ? "Stopping…" : "Stop"} size="sm" tone="danger" disabled={cancelling} onPress={onCancel} />}
      </View>
      {run.status === "running" && !pause && waits && (
        <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 12, borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.panelAlt }}>
          <StatusDot color={c.muted} />
          <Text numberOfLines={2} style={{ flex: 1, color: c.text, fontSize: 12 }}>{WAITS_WORDS[waits.who].title}: {waits.what}</Text>
          {onCancel && <Button label={WAITS_WORDS[waits.who].button} size="sm" disabled={cancelling} onPress={onCancel} />}
        </View>
      )}
    </View>
  );
}

/** Shown after a missed (`skipped` with error) run so the owner sees why it did not run. */
export function RunMissedBanner({ run, onRetry, retrying = false, onDismiss }: {
  run: AgentRun; onRetry: () => void; retrying?: boolean; onDismiss?: () => void;
}) {
  return (
    <Banner
      tone="gold"
      title="Missed"
      body={run.error}
      onDismiss={onDismiss}
      action={<View style={{ flexDirection: "row" }}><Button label="Run now" size="sm" tone="primary" loading={retrying} onPress={onRetry} /></View>}
    />
  );
}

/** Shown after a failed run so the owner can re-wake the thread (`run.dispatch`). */
export function RunFailedBanner({ run, machineLabel, onRetry, retrying = false, onDismiss }: {
  run: AgentRun; machineLabel?: string; onRetry: () => void; retrying?: boolean; onDismiss?: () => void;
}) {
  return (
    <Banner
      tone="red"
      title={machineLabel ? `Agent run failed · ${machineLabel}` : "The agent run failed"}
      body={run.error}
      onDismiss={onDismiss}
      action={<View style={{ flexDirection: "row" }}><Button label="Retry" size="sm" tone="danger" loading={retrying} onPress={onRetry} /></View>}
    />
  );
}

/* ------------------------------------------------------------------------ */
/* Secret requests                                                          */
/* ------------------------------------------------------------------------ */

/** Inline secret input card. Values go straight to `secrets.requests.submit` and are cleared after. */
export function SecretRequestCard({ request, onSubmit, onCancel }: {
  request: SecretRequest;
  onSubmit: (values: Record<string, string>) => Promise<unknown>;
  onCancel?: () => Promise<unknown>;
}) {
  const c = useThemeColors();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"submit" | "cancel">();
  const [error, setError] = useState<string>();
  const link = request.url ? safeLinkUrl(request.url) : null;
  const missing = request.fields.filter((field) => field.required && !values[field.name]?.trim());

  async function run(kind: "submit" | "cancel") {
    if (busy) return;
    setBusy(kind);
    setError(undefined);
    try {
      if (kind === "submit") {
        const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
        await onSubmit(filled);
        setValues({});
      } else {
        await onCancel?.();
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <View style={{ borderWidth: 1, borderColor: c.gold + "66", backgroundColor: c.goldDark, borderRadius: 16, padding: 14, gap: 10 }}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: c.gold, fontSize: 11, fontWeight: "800", letterSpacing: 0.6, textTransform: "uppercase" }}>Secure input requested</Text>
        <Text style={{ color: c.text, fontSize: 16, fontWeight: "800" }}>{request.title}</Text>
        <Text style={{ color: c.text, fontSize: 13, lineHeight: 19 }}>{request.reason}</Text>
        {link && (
          <Text accessibilityRole="link" style={{ color: c.accent, fontSize: 13, textDecorationLine: "underline" }} onPress={() => void Linking.openURL(link).catch(() => undefined)}>
            {link}
          </Text>
        )}
      </View>
      {request.fields.map((field) => (
        <View key={field.name} style={{ gap: 5 }}>
          <Text style={{ color: c.text, fontSize: 13, fontWeight: "700" }}>{field.label}{field.required ? "" : " (optional)"}</Text>
          <TextInput
            accessibilityLabel={field.label}
            value={values[field.name] ?? ""}
            onChangeText={(text) => setValues((current) => ({ ...current, [field.name]: text }))}
            placeholder={field.placeholder}
            placeholderTextColor={c.muted}
            secureTextEntry={field.secret}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            importantForAutofill="no"
            editable={!busy}
            style={{ minHeight: 44, backgroundColor: c.bg, color: c.text, borderWidth: 1, borderColor: c.line, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, fontSize: 15 }}
          />
        </View>
      ))}
      {error && <Text accessibilityLiveRegion="polite" style={{ color: c.red, fontSize: 13 }}>{error}</Text>}
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <Button label="Submit securely" tone="primary" loading={busy === "submit"} disabled={Boolean(busy) || missing.length > 0} onPress={() => void run("submit")} />
        {onCancel && <Button label="Cancel" loading={busy === "cancel"} disabled={Boolean(busy)} onPress={() => void run("cancel")} />}
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Messages                                                                 */
/* ------------------------------------------------------------------------ */

function TypingDots() {
  const c = useThemeColors();
  const now = useNow(true, 400);
  const step = Math.floor(now / 400) % 3;
  return (
    <View style={{ flexDirection: "row", gap: 4, paddingVertical: 6 }}>
      {[0, 1, 2].map((dot) => <View key={dot} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.muted, opacity: dot === step ? 1 : 0.35 }} />)}
    </View>
  );
}

/** An attachment of a message. A tap saves one that a pod keeps to the phone. */
function AttachmentChip({ attachment }: { attachment: Pick<Attachment, "kind" | "name" | "url" | "mimeType"> }) {
  const c = useThemeColors();
  const [state, setState] = useState<{ busy?: boolean; text?: string; error?: boolean }>({});
  const path = canUseFiles && attachment.url?.startsWith("/api/attachments/") ? attachment.url : undefined;
  async function save() {
    if (!path || state.busy) return;
    setState({ busy: true, text: "Saving…" });
    try {
      const place = await saveToPhone(pod, path, attachment.name, attachment.mimeType ?? "application/octet-stream");
      setState(place ? { text: `Saved to ${place}` } : {});
    } catch (error) {
      setState({ text: errorText(error), error: true });
    }
  }
  return (
    <Pressable
      disabled={!path} onPress={() => void save()} accessibilityRole={path ? "button" : undefined}
      accessibilityLabel={path ? `Save ${attachment.name} to this phone` : attachment.name}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: c.panelAlt, borderRadius: 8, borderWidth: 1, borderColor: c.line, paddingHorizontal: 8, paddingVertical: 4, opacity: pressed ? 0.6 : 1 })}
    >
      <Text style={{ color: c.muted, fontSize: 11 }}>{attachment.kind === "image" || attachment.kind === "screenshot" ? "▣" : "📎"}</Text>
      <Text numberOfLines={1} style={{ color: c.text, fontSize: 12, maxWidth: 180 }}>{attachment.name}</Text>
      {state.text ? <Text numberOfLines={2} style={{ color: state.error ? c.red : c.muted, fontSize: 11, flexShrink: 1 }}>· {state.text}</Text> : null}
    </Pressable>
  );
}

/** Says under a message what became of it: cut short, or waiting for the run that goes on. */
export function MessageNote({ text, mine = false }: { text: string; mine?: boolean }) {
  const c = useThemeColors();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: mine ? "flex-end" : "flex-start", gap: 8, marginTop: 4, paddingHorizontal: 4 }}>
      <Text selectable style={{ color: mine ? c.muted : c.gold, fontSize: 12, lineHeight: 17, flexShrink: 1 }}>{text}</Text>
    </View>
  );
}

/** One message bubble (owner right, agent left, system centered) with markdown, tool calls and attachments. */
export const MessageBubble = memo(function MessageBubble({ message, streaming = false, roleName, machineLabel, onLoadDetails }: {
  message: { id: string } & Pick<ThreadMessage, "authorType" | "authorName" | "content" | "createdAt"> & Partial<Pick<ThreadMessage, "attachments" | "toolCalls">>;
  streaming?: boolean;
  roleName?: string;
  /** Human-facing name of the machine/pod where this message originated. */
  machineLabel?: string;
  /** Loads tool values the message came without. Must be stable, or every bubble re-renders. */
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
}) {
  const c = useThemeColors();
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const attachments = message.attachments ?? [];
  const toolCalls = message.toolCalls ?? [];
  // Commands that go on beside a live reply stand under it, not in front of every word it adds.
  const background = streaming && message.content ? runningCommands(toolCalls) : [];
  const before = background.length ? toolCalls.filter((call) => !background.includes(call)) : toolCalls;
  if (message.authorType === "system") {
    // T3 Code results and background reports are written for Helm: show the headline, the rest on tap.
    const { headline, details } = splitSystemNote(message.content);
    return (
      <Pressable disabled={!details} onPress={() => setExpanded((value) => !value)} accessibilityRole={details ? "button" : undefined}
        accessibilityState={details ? { expanded } : undefined} style={{ alignItems: "center", paddingVertical: 4, paddingHorizontal: 24 }}>
        <Text style={{ color: c.muted, fontSize: 12, textAlign: "center", lineHeight: 17 }}>{headline}{details ? (expanded ? "  Hide" : "  Details") : ""}</Text>
        {details && expanded ? <Text style={{ color: c.muted, fontSize: 12, lineHeight: 17, marginTop: 6 }}>{details}</Text> : null}
      </Pressable>
    );
  }
  const mine = message.authorType === "owner";
  const copy = () => {
    if (!message.content) return;
    void copyText(message.content).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <View style={{ alignItems: mine ? "flex-end" : "flex-start", gap: 4 }}>
      {!mine && <Text style={{ color: c.muted, fontSize: 12, fontWeight: "700", paddingHorizontal: 4 }}>{roleName ?? message.authorName}</Text>}
      <Pressable
        onLongPress={copy}
        accessibilityHint="Long press to copy"
        style={{
          maxWidth: mine ? "88%" : "100%", alignSelf: mine ? "flex-end" : "stretch", gap: 8,
          backgroundColor: mine ? c.accentSoft : c.panel, borderColor: mine ? c.accent + "44" : c.line, borderWidth: 1,
          borderRadius: 16, borderBottomRightRadius: mine ? 6 : 16, borderBottomLeftRadius: mine ? 16 : 6,
          paddingHorizontal: 12, paddingVertical: 10,
        }}
      >
        {before.length > 0 && <ToolCallGroup toolCalls={before} onLoadDetails={onLoadDetails && (() => onLoadDetails(message.id as MessageId))} />}
        {message.content ? <MarkdownText text={message.content} /> : streaming && !toolCalls.length ? <TypingDots /> : null}
        {streaming && message.content && !background.length ? <Text style={{ color: c.accent, fontSize: 14 }}>▍</Text> : null}
        {background.length > 0 && (
          <View style={{ gap: 4 }}>
            <Text style={{ color: c.muted, fontSize: 12 }}>{background.length === 1 ? "1 command running" : `${background.length} commands running`}</Text>
            <ToolCallGroup toolCalls={background} />
          </View>
        )}
        {attachments.length > 0 && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {attachments.map((attachment) => <AttachmentChip key={attachment.id} attachment={attachment} />)}
          </View>
        )}
      </Pressable>
      <View style={{ flexDirection: "row", gap: 6, paddingHorizontal: 4, alignItems: "center", flexWrap: "wrap" }}>
        {!streaming && <Text style={{ color: c.muted, fontSize: 11 }}>{formatTime(message.createdAt)}</Text>}
        {!streaming && machineLabel ? <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, maxWidth: 160 }}>· {machineLabel}</Text> : null}
        {!streaming && message.content ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Copy message" hitSlop={8} onPress={copy} style={{ marginLeft: 4 }}>
            <Text style={{ color: copied ? c.green : c.muted, fontSize: 11, fontWeight: "700" }}>{copied ? "Copied" : "Copy"}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

/** A message still on its way to a pod (`ChatOutbox`), with what the owner can do about it. */
export function UnsentMessage({ entry, retryLabel, onRetry, onDiscard }: {
  entry: OutboxEntry;
  /** Without one there is nothing to retry now. */
  retryLabel?: string;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  const c = useThemeColors();
  const failed = entry.state === "failed";
  const status = failed ? "Not sent" : entry.state === "sending" ? "Sending…" : "Waiting to send";
  return (
    <View style={{ gap: 4 }}>
      <MessageBubble message={{
        id: entry.id, authorType: "owner", authorName: "", content: entry.content, createdAt: entry.createdAt,
        attachments: entry.files.map((file) => ({ id: file.uri, kind: file.mimeType.startsWith("image/") ? "image" : "file", name: file.name })),
      }} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
        <Text accessibilityLiveRegion="polite" style={{ color: failed ? c.red : c.muted, fontSize: 12, flexShrink: 1 }}>{status}{entry.note ? ` · ${entry.note}` : ""}</Text>
        {retryLabel ? <Button label={retryLabel} size="sm" onPress={onRetry} /> : null}
        {entry.state !== "sending" ? <Button label="Discard" size="sm" tone="ghost" onPress={onDiscard} /> : null}
      </View>
    </View>
  );
}

/** Streaming assistant bubble built from `useThreadLive(threadId).live`. */
export function LiveMessageBubble({ live, roleName }: { live: LiveStream; roleName?: string }) {
  return (
    <MessageBubble
      streaming
      roleName={roleName}
      message={{
        id: live.messageId, authorType: "agent", authorName: roleName ?? "Agent", content: live.text,
        createdAt: new Date(live.startedAt).toISOString(), toolCalls: live.toolCalls, attachments: [],
      }}
    />
  );
}

/* ------------------------------------------------------------------------ */
/* Composer                                                                 */
/* ------------------------------------------------------------------------ */

/**
 * Multiline composer with a mic (in-app dictation; live waveform + timer + Cancel/Done), files from the phone, the
 * machine to run on, and Send. Dictation inserts the polished transcript.
 */
export function VoiceComposer({
  value, onChangeText, onSend, placeholder = "Message", disabled = false, offline = false, files = [], onRemoveFile, onAttach, runOn, onRunOn,
}: {
  value: string;
  onChangeText: (text: string) => void;
  onSend: () => void;
  placeholder?: string;
  disabled?: boolean;
  /** Dictation needs a pod; writing and sending do not. */
  offline?: boolean;
  files?: readonly LocalFile[];
  onRemoveFile?: (file: LocalFile) => void;
  onAttach?: () => void;
  /** The machine the next message runs on, shown while there is a choice (`onRunOn`). */
  runOn?: string;
  onRunOn?: () => void;
}) {
  const c = useThemeColors();
  const dictation = useDictation();
  const { controller } = dictation;
  const [owns, setOwns] = useState(false);
  const latest = useRef(value);
  latest.current = value;
  // Release ownership if dictation is reset elsewhere (its pod was forgotten).
  useEffect(() => {
    if (owns && dictation.phase === "idle" && !dictation.lastError) setOwns(false);
  }, [dictation.phase, dictation.lastError, owns]);
  useEffect(() => () => {
    if (controller.getSnapshot().phase === "recording") void controller.cancelRecording();
  }, [controller]);

  const recording = owns && dictation.phase === "recording";
  const working = owns && dictation.phase === "transcribing";
  const failed = owns && dictation.phase === "error";
  const otherBusy = !owns && controller.busy;

  async function handle(result: Awaited<ReturnType<typeof controller.stopAndProcess>>) {
    if (!result.ok) return;
    setOwns(false);
    onChangeText(joinDictatedText(latest.current, result.text));
  }

  async function mic() {
    if (recording) {
      await handle(await controller.stopAndProcess());
      return;
    }
    if (controller.busy) return;
    controller.clearError();
    setOwns(true);
    if (!(await controller.startRecording("dictate")) && controller.getSnapshot().phase !== "error") setOwns(false);
  }

  const canSend = Boolean(value.trim() || files.length) && !disabled && !recording && !working;
  const noMic = disabled || offline || working || otherBusy;
  return (
    <View style={{ gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 10, borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.bg }}>
      {recording && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: c.panel, borderRadius: 14, borderWidth: 1, borderColor: c.accent + "55", paddingHorizontal: 10, paddingVertical: 8 }}>
          <StatusDot color={c.red} pulse />
          <Text style={{ color: c.text, fontSize: 13, fontVariant: ["tabular-nums"], minWidth: 38 }}>{formatElapsed(dictation.durationMs)}</Text>
          <VoiceWaveform level={dictation.level} color={c.accent} height={26} />
          <Button label="Cancel" size="sm" tone="ghost" onPress={() => { setOwns(false); void controller.cancelRecording(); }} />
          <Button label="Done" size="sm" tone="accent" onPress={() => void mic()} />
        </View>
      )}
      {working && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
          <StatusDot color={c.accent} pulse />
          <Text style={{ color: c.muted, fontSize: 13, flex: 1 }}>Transcribing…</Text>
          <Button label="Cancel" size="sm" tone="ghost" onPress={() => { setOwns(false); void controller.cancelRecording(); }} />
        </View>
      )}
      {failed && (
        <Banner
          tone="red" title="Voice input failed" body={dictation.lastError}
          onDismiss={() => { controller.clearError(); setOwns(false); }}
          action={dictation.retryable ? (
            <View style={{ flexDirection: "row" }}>
              <Button label="Retry" size="sm" tone="danger" onPress={() => void controller.retryLast().then(handle)} />
            </View>
          ) : undefined}
        />
      )}
      {(files.length > 0 || onRunOn) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {onRunOn ? <Chip label={`Run on: ${runOn}`} disabled={disabled} onPress={onRunOn} /> : null}
          {files.map((file) => <Chip key={file.uri} label={`${file.name}  ✕`} onPress={() => onRemoveFile?.(file)} />)}
        </View>
      )}
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
        {onAttach ? (
          <Pressable
            accessibilityRole="button" accessibilityLabel="Attach photos or files" disabled={disabled} onPress={onAttach}
            style={({ pressed }) => ({
              width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", borderWidth: 1,
              backgroundColor: c.panelAlt, borderColor: c.line, opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
            })}
          >
            <Text style={{ fontSize: 20, color: c.text }}>+</Text>
          </Pressable>
        ) : null}
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={c.muted}
          multiline
          editable={!disabled}
          accessibilityLabel={placeholder}
          style={{ flex: 1, minHeight: 44, maxHeight: 140, backgroundColor: c.panel, color: c.text, borderWidth: 1, borderColor: c.line, borderRadius: 14, paddingHorizontal: 12, paddingTop: 11, paddingBottom: 11, fontSize: 15 }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={recording ? "Stop recording" : "Dictate"}
          disabled={noMic}
          onPress={() => void mic()}
          style={({ pressed }) => ({
            width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", borderWidth: 1,
            backgroundColor: recording ? c.redDark : c.panelAlt,
            borderColor: recording ? c.red : c.line,
            opacity: noMic ? 0.45 : pressed ? 0.7 : 1,
          })}
        >
          <Text style={{ fontSize: 18, color: recording ? c.red : c.text }}>{recording ? "■" : "🎙"}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button" accessibilityLabel="Send" accessibilityState={{ disabled: !canSend }}
          disabled={!canSend} onPress={onSend}
          style={({ pressed }) => ({
            width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center",
            backgroundColor: c.primary, opacity: !canSend ? 0.35 : pressed ? 0.7 : 1,
          })}
        >
          <Text style={{ fontSize: 18, fontWeight: "800", color: c.primaryInk }}>↑</Text>
        </Pressable>
      </View>
    </View>
  );
}
