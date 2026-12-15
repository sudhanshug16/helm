import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Switch, Text, TextInput, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, type Href } from "expo-router";
import type { PermissionKind, VoiceEvent } from "@helm/android-control";
import type {
  DictationConfig, DictationConfigPatch, DictationHistoryEntry, DictationPolishProvider, DictationProvider,
  GeminiTranscribeMode, RpcOutput, SarvamOutputMode,
} from "@helm/protocol";
import {
  BackHeader, Banner, Button, Chip, ConnectPodCard, Feedback, Panel, SectionHeader, SegmentedControl, StatusDot,
  VoiceWaveform, monoFont, useUi,
} from "../src/components/ui";
import { copyText } from "../src/lib/clipboard";
import type { DictationMode } from "../src/lib/dictation";
import { errorText, useDictation, useHelm } from "../src/lib/helm";
import { useThemeColors } from "../src/lib/theme";

const PROVIDERS: readonly DictationProvider[] = ["auto", "sarvam", "groq", "openai", "gemini", "local-http", "local-cli"];
const SARVAM_MODES: readonly SarvamOutputMode[] = ["translit", "transcribe", "translate", "codemix"];
const GEMINI_MODES: readonly GeminiTranscribeMode[] = ["SMART", "VERBATIM"];
const POLISH_PROVIDERS: readonly DictationPolishProvider[] = ["auto", "groq", "openai", "gemini", "anthropic"];
const MODES = [{ value: "dictate", label: "Dictate" }, { value: "agent", label: "Talk to Agent" }] as const;

type Roles = RpcOutput<"agents.list">["roles"];

const threadRoute = (id: string) => `/thread/${id}` as Href;

function formatClock(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function formatWhen(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const VOICE_EVENT_LABELS: Record<VoiceEvent["type"], string> = {
  overlay_started: "Bubble started", overlay_stopped: "Bubble stopped", mode_changed: "Mode changed",
  recording_started: "Recording", recording_stopped: "Recording stopped", recording_cancelled: "Recording cancelled",
  recording_limit: "Recording limit reached", transcribing: "Transcribing", transcribed: "Transcribed",
  inserted: "Inserted", copied: "Copied", dispatched: "Sent to agent", error: "Error",
};
const VOICE_SOURCE_LABELS: Record<string, string> = { ime: "Keyboard", overlay: "Bubble", app: "In-app" };

/** A status row: label + live state + optional action button. */
function SetupRow({ title, detail, ok, okLabel, offLabel, action }: {
  title: string; detail?: string; ok: boolean; okLabel: string; offLabel: string; action?: ReactNode;
}) {
  const s = useUi();
  return (
    <View style={[s.spread, s.divider]}>
      <View style={{ flex: 1, gap: 3 }}>
        <View style={s.row}>
          <StatusDot tone={ok ? "green" : "gold"} />
          <Text style={s.label}>{title}</Text>
          <Text style={[s.muted, { fontWeight: "700" }]}>{ok ? okLabel : offLabel}</Text>
        </View>
        {detail ? <Text style={s.muted}>{detail}</Text> : null}
      </View>
      {action}
    </View>
  );
}

function ToggleRow({ title, detail, value, disabled, onChange }: {
  title: string; detail?: string; value: boolean; disabled?: boolean; onChange: (value: boolean) => void;
}) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <View style={[s.spread, s.divider]}>
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={s.label}>{title}</Text>
        {detail ? <Text style={s.muted}>{detail}</Text> : null}
      </View>
      <Switch
        accessibilityLabel={title} value={value} disabled={disabled} onValueChange={onChange}
        thumbColor={value ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }}
      />
    </View>
  );
}

/** Selectable chip with an availability dot. */
function DotChip({ label, selected, available, onPress, disabled }: {
  label: string; selected: boolean; available?: boolean; onPress: () => void; disabled?: boolean;
}) {
  const c = useThemeColors();
  return (
    <Pressable
      accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 20, borderWidth: 1, paddingVertical: 6, paddingHorizontal: 11,
        backgroundColor: selected ? c.primary : c.panelAlt, borderColor: selected ? c.primary : c.line,
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      {available !== undefined ? <StatusDot tone={available ? "green" : "red"} size={7} /> : null}
      <Text style={{ fontSize: 12, fontWeight: "700", color: selected ? c.primaryInk : c.muted }}>{label}</Text>
    </Pressable>
  );
}

export default function VoiceScreen() {
  const router = useRouter();
  const s = useUi();
  const c = useThemeColors();
  const { android, bridge, connection, pod } = useHelm();
  const dictation = useDictation();
  const { controller, config, status, history } = dictation;
  const capabilities = android.capabilities;
  const native = Boolean(capabilities?.isSupported);
  const online = connection.state === "online";

  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [settingsFeedback, setSettingsFeedback] = useState<{ text: string; error?: boolean }>();
  const [roles, setRoles] = useState<Roles>([]);
  const [language, setLanguage] = useState("");
  const [term, setTerm] = useState("");
  const [trigger, setTrigger] = useState("");
  const [replacement, setReplacement] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [historyBusy, setHistoryBusy] = useState<string>();

  useEffect(() => setLanguage(config?.language ?? ""), [config?.language]);

  const loadRoles = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    try { setRoles((await pod.rpc("agents.list", {})).roles); } catch { /* Role picker stays on Default. */ }
  }, [pod]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        bridge.refreshCapabilities().catch(() => undefined),
        pod.getSnapshot().state === "online" ? controller.loadConfig() : Promise.resolve(null),
        loadRoles(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [bridge, controller, loadRoles, pod]);

  useEffect(() => {
    if (!online) return;
    if (!controller.getSnapshot().config) void controller.loadConfig();
    void loadRoles();
  }, [connection.revision, controller, loadRoles, online]);

  async function act(key: string, task: () => Promise<unknown>, message?: string) {
    if (busy) return;
    setBusy(key);
    setFeedback(undefined);
    try {
      await task();
      if (message) setFeedback({ text: message });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function save(patch: DictationConfigPatch, message = "Saved · synced to Android voice") {
    setSettingsFeedback(undefined);
    try {
      await controller.updateConfig(patch);
      setSettingsFeedback({ text: message });
      return true;
    } catch (error) {
      setSettingsFeedback({ text: errorText(error), error: true });
      return false;
    }
  }

  const permission = (kind: PermissionKind) => () => void act(`perm-${kind}`, () => bridge.requestPermission(kind));

  /* ---------------------------------------------------------------- tester */

  const recording = dictation.phase === "recording";
  const working = dictation.phase === "transcribing" || dictation.phase === "sending";

  async function toggleMic() {
    if (recording) {
      const result = await controller.stopAndProcess();
      if (result.ok && result.mode === "dictate") setFeedback({ text: `Transcribed via ${controller.getSnapshot().lastProvider ?? "pod"}` });
      return;
    }
    if (working) return;
    setFeedback(undefined);
    controller.clearError();
    await controller.startRecording(dictation.mode);
  }

  /* ---------------------------------------------------------------- dictionary / snippets */

  async function addTerm() {
    const value = term.trim().slice(0, 80);
    if (!value || !config) return;
    if (config.dictionary.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
      setSettingsFeedback({ text: `"${value}" is already in your dictionary`, error: true });
      return;
    }
    if (await save({ dictionary: [...config.dictionary, value] }, `Added "${value}"`)) setTerm("");
  }

  async function addSnippet() {
    const t = trigger.trim();
    const r = replacement.trim();
    if (!t || !r || !config) return;
    const snippets = [...config.snippets.filter((snippet) => snippet.trigger.toLowerCase() !== t.toLowerCase()), { trigger: t, replacement: r }];
    if (await save({ snippets }, `Snippet "${t}" saved · synced to the voice keyboard`)) {
      setTrigger("");
      setReplacement("");
    }
  }

  async function retryEntry(entry: DictationHistoryEntry) {
    setHistoryBusy(entry.id);
    setFeedback(undefined);
    try {
      const result = await controller.retryHistoryEntry(entry.id);
      setFeedback({ text: result.text ? "Re-transcribed" : "No speech detected" });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setHistoryBusy(undefined);
    }
  }

  /* ---------------------------------------------------------------- render */

  const providerStatus = (id: DictationProvider) => id === "auto" ? undefined : status?.providers.find((provider) => provider.id === id);
  const selectedProvider = config?.provider ?? "auto";
  const selectedDetail = selectedProvider === "auto"
    ? status?.activeProvider ? `Auto → ${status.providers.find((p) => p.id === status.activeProvider)?.label ?? status.activeProvider}` : "Auto picks the best available engine"
    : providerStatus(selectedProvider)?.detail;

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Voice & Dictation" subtitle="Keyboard, floating bubble & pod speech" />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={s.page}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} />}
        >
          <Feedback {...feedback} />

          {/* ------------------------------------------------ A. System-wide voice */}
          <SectionHeader title="System-wide Android voice" />
          {!native ? (
            <Banner
              tone="violet" title="Android voice surfaces"
              body="The Helm Voice keyboard, floating voice bubble and Quick Settings tile run in the Helm Android app. Install it on your phone to dictate or talk to your agent from any app. The live tester and pod settings below work everywhere."
            />
          ) : null}

          <Panel>
            <View style={s.spread}>
              <Text style={s.subheading}>Helm Voice Keyboard</Text>
              <Chip label={capabilities?.voiceImeSelected ? "Active" : capabilities?.voiceImeEnabled ? "Enabled" : "Setup"} tone={capabilities?.voiceImeSelected ? "green" : "gold"} selected />
            </View>
            <Text style={s.muted}>Dictate or Talk to Agent directly inside WhatsApp, Slack, Gmail, or any Android app — with 1-tap switch back to your regular keyboard.</Text>
            {native ? (
              <>
                <SetupRow
                  title="Microphone" ok={Boolean(capabilities?.microphone)} okLabel="Granted" offLabel="Needed"
                  action={capabilities?.microphone ? undefined : <Button size="sm" label="Allow" loading={busy === "perm-microphone"} onPress={permission("microphone")} />}
                />
                <SetupRow
                  title="Keyboard enabled" ok={Boolean(capabilities?.voiceImeEnabled)} okLabel="On" offLabel="Off"
                  detail={capabilities?.voiceImeEnabled ? undefined : "Turn on Helm Voice in Android's on-screen keyboard settings."}
                  action={<Button size="sm" label={capabilities?.voiceImeEnabled ? "Settings" : "Enable"} tone={capabilities?.voiceImeEnabled ? "normal" : "primary"} loading={busy === "perm-ime"} onPress={permission("ime")} />}
                />
                <SetupRow
                  title="Active keyboard" ok={Boolean(capabilities?.voiceImeSelected)} okLabel="Selected" offLabel="Not active"
                  action={<Button size="sm" label="Switch keyboard" disabled={!capabilities?.voiceImeEnabled} loading={busy === "ime-picker"}
                    onPress={() => void act("ime-picker", async () => {
                      const result = await bridge.openImePicker();
                      if (!result.ok) throw new Error(result.error ?? "Keyboard picker unavailable");
                    })} />}
                />
              </>
            ) : null}
          </Panel>

          <Panel>
            <View style={s.spread}>
              <Text style={s.subheading}>Floating Voice Bubble</Text>
              <Chip label={capabilities?.voiceOverlayRunning ? "Running" : "Off"} tone={capabilities?.voiceOverlayRunning ? "green" : "neutral"} selected={Boolean(capabilities?.voiceOverlayRunning)} />
            </View>
            <Text style={s.muted}>A pop-out mic that floats over every app: tap to dictate into the focused field, or switch it to Talk to Agent.</Text>
            {native ? (
              <>
                <SetupRow
                  title="Overlay permission" ok={Boolean(capabilities?.overlayPermission)} okLabel="Granted" offLabel="Needed"
                  detail={capabilities?.overlayPermission ? undefined : "Allow \"Display over other apps\" for Helm."}
                  action={capabilities?.overlayPermission ? undefined : <Button size="sm" label="Allow" loading={busy === "perm-overlay"} onPress={permission("overlay")} />}
                />
                <SetupRow
                  title="Accessibility auto-insert" ok={Boolean(capabilities?.accessibilityService)} okLabel="On" offLabel="Clipboard fallback"
                  detail={capabilities?.accessibilityService ? undefined : "Without the accessibility service, text is copied for you to paste."}
                  action={capabilities?.accessibilityService || !capabilities?.accessibilityAvailable ? undefined
                    : <Button size="sm" label="Enable" loading={busy === "perm-accessibility"} onPress={permission("accessibility")} />}
                />
                <View style={s.actions}>
                  {capabilities?.voiceOverlayRunning ? (
                    <Button label="Stop Floating Bubble" tone="danger" loading={busy === "overlay"}
                      onPress={() => void act("overlay", async () => {
                        const result = await bridge.stopVoiceOverlay();
                        if (!result.ok) throw new Error(result.error ?? "The bubble could not stop");
                      }, "Floating bubble stopped")} />
                  ) : (
                    <Button label="Start Floating Bubble" tone="primary" loading={busy === "overlay"}
                      onPress={() => void act("overlay", async () => {
                        if (!capabilities?.overlayPermission) {
                          await bridge.requestPermission("overlay");
                          return;
                        }
                        const result = await bridge.startVoiceOverlay(false);
                        if (!result.ok) throw new Error(result.error ?? "The bubble could not start");
                      }, capabilities?.overlayPermission ? "Floating bubble started" : undefined)} />
                  )}
                </View>
              </>
            ) : null}
            <Text style={s.muted}>Tip: you can also add the <Text style={{ fontWeight: "800", color: c.text }}>Helm Voice</Text> Quick Settings tile from Android's pull-down shade to toggle the bubble anywhere.</Text>
          </Panel>

          <Panel>
            <View style={s.spread}>
              <View style={{ flex: 1, gap: 3 }}>
                <View style={s.row}>
                  <StatusDot tone={capabilities?.voiceConfigured ? "green" : native ? "gold" : "neutral"} />
                  <Text style={s.label}>{native ? capabilities?.voiceConfigured ? "Synced to Android voice" : "Not synced yet" : "Native sync (Android only)"}</Text>
                </View>
                <Text style={s.muted}>
                  Pod credentials, agent target, auto-insert and {config?.snippets.length ?? 0} snippet{config?.snippets.length === 1 ? "" : "s"} are pushed to the keyboard and bubble.
                </Text>
              </View>
              <Button size="sm" label="Sync now" loading={busy === "sync"} disabled={!connection.url}
                onPress={() => void act("sync", async () => {
                  const loaded = online ? await controller.loadConfig() : null;
                  if (!loaded) await bridge.syncVoiceConfig();
                }, "Voice settings synced")} />
            </View>
          </Panel>

          {/* ------------------------------------------------ B. Live tester */}
          <SectionHeader title="Live voice tester" />
          <Panel>
            <SegmentedControl options={MODES} value={dictation.mode} disabled={recording || working}
              onChange={(mode: DictationMode) => controller.setMode(mode)} />
            <View style={{ alignItems: "center", gap: 12, paddingVertical: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={recording ? "Stop and process" : dictation.mode === "agent" ? "Start talking to agent" : "Start dictation"}
                disabled={working || !connection.url}
                onPress={() => void toggleMic()}
                style={({ pressed }) => ({
                  width: 96, height: 96, borderRadius: 48, alignItems: "center", justifyContent: "center",
                  backgroundColor: recording ? c.red : dictation.mode === "agent" ? c.violet : c.accent,
                  borderWidth: 6, borderColor: recording ? c.redDark : dictation.mode === "agent" ? c.violetSoft : c.accentSoft,
                  opacity: working || !connection.url ? 0.5 : pressed ? 0.8 : 1,
                  transform: [{ scale: pressed ? 0.96 : 1 }],
                })}
              >
                {working ? <ActivityIndicator color="#ffffff" /> : <Text style={{ color: "#ffffff", fontSize: recording ? 30 : 36, fontWeight: "800" }}>{recording ? "■" : "●"}</Text>}
              </Pressable>
              <Text style={[s.label, { color: recording ? c.red : c.muted }]}>
                {!connection.url ? "Pair a pod to transcribe"
                  : recording ? `Recording · ${formatClock(dictation.durationMs)}`
                    : dictation.phase === "transcribing" ? "Transcribing…"
                      : dictation.phase === "sending" ? "Sending to your agent…"
                        : dictation.mode === "agent" ? "Tap to talk to your agent" : "Tap to dictate"}
              </Text>
              {recording ? (
                <>
                  <View style={{ flexDirection: "row", width: "100%" }}>
                    <VoiceWaveform level={dictation.level} active color={dictation.mode === "agent" ? c.violet : c.accent} height={36} />
                  </View>
                  <View style={s.actions}>
                    <Button label="Cancel" onPress={() => void controller.cancelRecording()} />
                    <Button label={dictation.mode === "agent" ? "Stop & send" : "Stop"} tone="primary" onPress={() => void toggleMic()} />
                  </View>
                </>
              ) : null}
            </View>
            {dictation.lastError ? (
              <Banner
                tone="red" title="Voice failed" body={dictation.lastError} onDismiss={() => controller.clearError()}
                action={dictation.retryable ? <View style={s.actions}><Button size="sm" label="Retry" onPress={() => void controller.retryLast()} /></View> : undefined}
              />
            ) : null}
            {dictation.lastText ? (
              <View style={[s.stack, s.divider]}>
                <View style={s.spread}>
                  <Text style={s.label}>Last transcript</Text>
                  <Text style={s.muted}>{[dictation.lastProvider, dictation.lastLatencyMs !== undefined ? `${dictation.lastLatencyMs} ms` : undefined].filter(Boolean).join(" · ")}</Text>
                </View>
                <Text selectable style={s.body}>{dictation.lastText}</Text>
                <View style={s.actions}>
                  <Button size="sm" label="Copy" onPress={() => void copyText(dictation.lastText ?? "").then((ok) => ok && setFeedback({ text: "Copied" }))} />
                  {dictation.mode === "agent" && dictation.lastThreadId ? (
                    <Button size="sm" tone="violet" label="Open Thread →" onPress={() => router.push(threadRoute(dictation.lastThreadId!))} />
                  ) : null}
                </View>
              </View>
            ) : null}
          </Panel>

          {android.voiceEvents.length > 0 ? (
            <Panel>
              <Text style={s.label}>Recent keyboard & bubble activity</Text>
              {android.voiceEvents.map((event, index) => (
                <View key={`${event.at}-${index}`} style={[s.stack, s.divider, { gap: 6 }]}>
                  <View style={s.spread}>
                    <View style={[s.row, { flexShrink: 1 }]}>
                      <StatusDot tone={event.type === "error" ? "red" : event.type === "dispatched" ? "violet" : event.text ? "green" : "neutral"} />
                      <Text style={s.label} numberOfLines={1}>{VOICE_EVENT_LABELS[event.type] ?? event.type}</Text>
                      {event.source ? <Text style={s.muted}>{VOICE_SOURCE_LABELS[event.source] ?? event.source}</Text> : null}
                    </View>
                    <Text style={s.muted}>{formatWhen(event.at)}</Text>
                  </View>
                  {event.text ? <Text selectable numberOfLines={4} style={s.body}>{event.text}</Text> : null}
                  {event.error ? <Text style={s.error}>{event.error}</Text> : null}
                  {event.text || event.threadId ? (
                    <View style={s.actions}>
                      {event.text ? <Button size="sm" label="Copy" onPress={() => void copyText(event.text ?? "").then((ok) => ok && setFeedback({ text: "Copied" }))} /> : null}
                      {event.threadId ? <Button size="sm" tone="violet" label="Open Thread →" onPress={() => router.push(threadRoute(event.threadId!))} /> : null}
                    </View>
                  ) : null}
                </View>
              ))}
            </Panel>
          ) : null}

          {/* ------------------------------------------------ C–F. Pod settings */}
          <SectionHeader title="Pod dictation settings" detail={online ? undefined : connection.url ? "Pod offline" : undefined} />
          {!connection.url ? <ConnectPodCard /> : !online ? (
            <Panel><Text style={s.muted}>Your pod is offline. Speech settings, dictionary, snippets and history load when it reconnects.</Text></Panel>
          ) : !config ? (
            <Panel>
              <View style={s.row}><ActivityIndicator color={c.muted} /><Text style={s.muted}>Loading dictation settings…</Text></View>
              <View style={s.actions}><Button size="sm" label="Retry" onPress={() => void controller.loadConfig()} /></View>
            </Panel>
          ) : (
            <PodSettings
              config={config} status={status} roles={roles} language={language} setLanguage={setLanguage}
              selectedDetail={selectedDetail} providerStatus={providerStatus} save={save} feedback={settingsFeedback}
            />
          )}

          {config ? (
            <>
              <SectionHeader title="Personal dictionary" detail={`${config.dictionary.length} term${config.dictionary.length === 1 ? "" : "s"}`} />
              <Panel>
                <Text style={s.muted}>Names, repos and product terms kept exactly as spelled during transcription and polish.</Text>
                <View style={s.row}>
                  <TextInput
                    value={term} onChangeText={setTerm} placeholder="e.g. Helm, Sarvam, Kubernetes" placeholderTextColor={c.muted}
                    autoCorrect={false} maxLength={80} onSubmitEditing={() => void addTerm()} returnKeyType="done"
                    style={[s.input, { flex: 1 }]} accessibilityLabel="Dictionary term"
                  />
                  <Button label="Add term" tone="primary" disabled={!term.trim()} onPress={() => void addTerm()} />
                </View>
                {config.dictionary.length === 0 ? <Text style={s.muted}>No terms yet.</Text> : (
                  <View style={s.actions}>
                    {config.dictionary.map((entry) => (
                      <Chip key={entry} label={`${entry}  ✕`}
                        onPress={() => void save({ dictionary: config.dictionary.filter((value) => value !== entry) }, `Removed "${entry}"`)} />
                    ))}
                  </View>
                )}
              </Panel>

              <SectionHeader title="Voice snippets" detail="Synced to the keyboard snippet bar" />
              <Panel>
                <Text style={s.muted}>Say the trigger phrase and Helm swaps in the replacement — links, addresses, sign-offs.</Text>
                <TextInput value={trigger} onChangeText={setTrigger} placeholder="Trigger phrase (e.g. my calendar link)"
                  placeholderTextColor={c.muted} maxLength={120} style={s.input} accessibilityLabel="Trigger phrase" />
                <TextInput value={replacement} onChangeText={setReplacement} placeholder="Replacement text" multiline
                  placeholderTextColor={c.muted} maxLength={2000} style={[s.input, { minHeight: 70, textAlignVertical: "top" }]} accessibilityLabel="Replacement text" />
                <View style={s.actions}>
                  <Button label="Add snippet" tone="primary" disabled={!trigger.trim() || !replacement.trim()} onPress={() => void addSnippet()} />
                </View>
                {config.snippets.map((snippet) => (
                  <View key={snippet.trigger} style={[s.spread, s.divider]}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={s.label}>“{snippet.trigger}”</Text>
                      <Text style={s.muted} numberOfLines={3}>{snippet.replacement}</Text>
                    </View>
                    <Button size="sm" tone="danger" label="Delete"
                      onPress={() => void save({ snippets: config.snippets.filter((entry) => entry.trigger !== snippet.trigger) }, `Snippet "${snippet.trigger}" removed`)} />
                  </View>
                ))}
              </Panel>
            </>
          ) : null}

          {online && config ? (
            <>
              <SectionHeader
                title="Dictation history" detail={history.length ? String(history.length) : undefined}
                action={history.length ? (
                  <Button size="sm" tone={confirmClear ? "danger" : "ghost"} label={confirmClear ? "Confirm clear" : "Clear history"}
                    onPress={() => {
                      if (!confirmClear) { setConfirmClear(true); return; }
                      setConfirmClear(false);
                      void act("clear", () => controller.clearHistory(), "History cleared");
                    }} />
                ) : undefined}
              />
              {history.length === 0 ? <Panel><Text style={s.muted}>Recordings from the keyboard, bubble and app appear here, so nothing you say is ever lost.</Text></Panel> : (
                <View style={{ gap: 10 }}>
                  {history.map((entry) => {
                    const failed = entry.status === "failed";
                    const retryable = failed || Boolean(entry.audioPath);
                    return (
                      <View key={entry.id} style={[s.panel, { gap: 8, padding: 14 }]}>
                        <View style={s.spread}>
                          <Text style={s.muted}>{formatWhen(entry.createdAt)}{entry.appName ? ` · ${entry.appName}` : ""}</Text>
                          <Text style={s.muted}>{formatClock(entry.durationMs)}</Text>
                        </View>
                        <View style={s.actions}>
                          <Chip label={entry.provider || "unknown"} tone="accent" selected />
                          {entry.polished ? <Chip label="Polished" tone="green" selected /> : null}
                          {failed ? <Chip label="Failed" tone="red" selected /> : entry.status === "pending" ? <Chip label="Pending" tone="gold" selected /> : null}
                        </View>
                        {failed ? <Text style={s.error}>{entry.error ?? "Transcription failed"}</Text> : (
                          <Text selectable style={s.body}>{entry.text || entry.rawText || "(no speech)"}</Text>
                        )}
                        <View style={s.actions}>
                          {entry.text ? <Button size="sm" label="Copy" onPress={() => void copyText(entry.text).then((ok) => ok && setFeedback({ text: "Copied" }))} /> : null}
                          {retryable ? <Button size="sm" label="Retry" loading={historyBusy === entry.id} disabled={Boolean(historyBusy)} onPress={() => void retryEntry(entry)} /> : null}
                        </View>
                      </View>
                    );
                  })}
                </View>
              )}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function PodSettings({ config, status, roles, language, setLanguage, selectedDetail, providerStatus, save, feedback }: {
  config: DictationConfig;
  status: ReturnType<typeof useDictation>["status"];
  roles: Roles;
  language: string;
  setLanguage: (value: string) => void;
  selectedDetail?: string;
  providerStatus: (id: DictationProvider) => { available: boolean; detail: string; label: string } | undefined;
  save: (patch: DictationConfigPatch, message?: string) => Promise<boolean>;
  feedback?: { text: string; error?: boolean };
}) {
  const s = useUi();
  const c = useThemeColors();
  const provider = config.provider;
  const languageValue = language.trim();
  const languageDirty = languageValue !== (config.language ?? "");
  const languageInvalid = languageValue.length === 1 || languageValue.length > 16;
  return (
    <Panel>
      {status ? (
        <View style={s.row}>
          <StatusDot tone={status.ready ? "green" : "red"} />
          <Text style={s.label}>{status.ready ? "Speech ready" : "No speech provider available"}</Text>
        </View>
      ) : null}

      <View style={s.stack}>
        <Text style={s.label}>Speech provider</Text>
        <View style={s.actions}>
          {PROVIDERS.map((id) => {
            const info = providerStatus(id);
            return (
              <DotChip key={id} label={info?.label ?? (id === "auto" ? "Auto" : id)} selected={provider === id}
                available={id === "auto" ? status?.ready : info?.available}
                onPress={() => provider !== id && void save({ provider: id })} />
            );
          })}
        </View>
        {selectedDetail ? <Text style={s.muted}>{selectedDetail}</Text> : null}
      </View>

      <View style={[s.stack, s.divider]}>
        <Text style={s.label}>Language hint</Text>
        <View style={s.row}>
          <TextInput
            value={language} onChangeText={setLanguage} placeholder="Auto-detect (e.g. en-IN, en, hi-IN)" placeholderTextColor={c.muted}
            autoCapitalize="none" autoCorrect={false} maxLength={16} style={[s.input, { flex: 1 }]} accessibilityLabel="Language hint"
          />
          <Button label="Save" disabled={!languageDirty || languageInvalid}
            onPress={() => void save({ language: languageValue || null }, languageValue ? `Language set to ${languageValue}` : "Language set to auto-detect")} />
        </View>
        {languageInvalid ? <Text style={s.error}>Use a 2–16 character code like en-IN, or leave blank.</Text> : null}
      </View>

      {provider === "auto" || provider === "sarvam" ? (
        <View style={[s.stack, s.divider]}>
          <Text style={s.label}>Sarvam mode</Text>
          <View style={s.actions}>
            {SARVAM_MODES.map((mode) => (
              <Chip key={mode} label={mode} selected={config.sarvamMode === mode} onPress={() => config.sarvamMode !== mode && void save({ sarvamMode: mode })} />
            ))}
          </View>
          <Text style={s.muted}>translit keeps Hinglish in Roman script with English preserved.</Text>
        </View>
      ) : null}

      {provider === "auto" || provider === "gemini" ? (
        <View style={[s.stack, s.divider]}>
          <Text style={s.label}>Gemini mode</Text>
          <View style={s.actions}>
            {GEMINI_MODES.map((mode) => (
              <Chip key={mode} label={mode === "SMART" ? "Smart" : "Verbatim"} selected={config.geminiMode === mode}
                onPress={() => config.geminiMode !== mode && void save({ geminiMode: mode })} />
            ))}
          </View>
        </View>
      ) : null}

      <ToggleRow title="Polish & cleanup" detail="Fix punctuation, drop filler words and spoken self-corrections."
        value={config.polish} onChange={(polish) => void save({ polish })} />
      {config.polish ? (
        <View style={s.stack}>
          <View style={s.actions}>
            {POLISH_PROVIDERS.map((id) => (
              <Chip key={id} label={id === "auto" ? "Auto" : id} selected={config.polishProvider === id}
                onPress={() => config.polishProvider !== id && void save({ polishProvider: id })} />
            ))}
          </View>
          {status ? (
            <View style={s.row}>
              <StatusDot tone={status.polishAvailable ? "green" : "gold"} />
              <Text style={[s.muted, { flex: 1 }]}>{status.polishDetail}</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <ToggleRow title="Recognition hints (Dictionary ASR)" detail="Feed your dictionary terms to the speech engine as vocabulary hints."
        value={config.recognitionHints} onChange={(recognitionHints) => void save({ recognitionHints })} />
      <ToggleRow title="Auto-insert via Accessibility (Bubble)" detail="Type dictated text straight into the focused field; otherwise it's copied to your clipboard."
        value={config.autoPaste} onChange={(autoPaste) => void save({ autoPaste })} />

      <View style={[s.stack, s.divider]}>
        <Text style={s.label}>Talk to Agent target</Text>
        <View style={s.actions}>
          <Chip label="Default agent" selected={!config.agentRoleId} onPress={() => config.agentRoleId && void save({ agentRoleId: "" }, "Voice handoffs go to the default agent")} />
          {roles.map((role) => (
            <Chip key={role.id} label={role.name} selected={config.agentRoleId === role.id}
              onPress={() => config.agentRoleId !== role.id && void save({ agentRoleId: role.id }, `Voice handoffs go to ${role.name}`)} />
          ))}
        </View>
        <Text style={s.muted}>Runs through Helm's agent runtime as a normal thread, from the app, keyboard or bubble.</Text>
      </View>

      {config.model ? <Text style={[s.muted, { fontFamily: monoFont }]}>Model override: {config.model}</Text> : null}
      <Feedback {...feedback} />
    </Panel>
  );
}
