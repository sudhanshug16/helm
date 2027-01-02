import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, type Href } from "expo-router";
import type { PermissionKind, VoiceEvent } from "@helm/android-control";
import type {
  DictationConfigPatch, DictationHistoryEntry, DictationPolishProvider, DictationProvider,
  GeminiTranscribeMode, SarvamOutputMode,
} from "@helm/protocol";
import { formatElapsed } from "../src/components/chat";
import {
  Button, DelayedSpinner, ErrorLine, Field, FilterStrip, Icon, IconButton, Menu, Row, ScreenHeader, Section, Sheet,
  StatusDot, Text, type MenuItem,
} from "../src/components/kit";
import { VoiceWaveform } from "../src/components/TaskPrimitives";
import { copyText } from "../src/lib/clipboard";
import type { DictationMode } from "../src/lib/dictation";
import { useDictation, useHelm, useToday } from "../src/lib/helm";
import { layout, space, useThemeColors } from "../src/lib/theme";

const PROVIDERS: readonly DictationProvider[] = ["auto", "sarvam", "groq", "openai", "gemini", "local-http", "local-cli"];
const SARVAM_MODES: ReadonlyArray<{ value: SarvamOutputMode; label: string; subtitle: string }> = [
  { value: "translit", label: "English letters", subtitle: "Hindi and Indian speech in English letters" },
  { value: "transcribe", label: "Original script", subtitle: "Native script such as Devanagari or Tamil" },
  { value: "translate", label: "Translate to English", subtitle: "Turn Indian speech into English" },
  { value: "codemix", label: "Mixed script", subtitle: "Mix native script and English words" },
];
const sarvamModeLabel = (mode?: SarvamOutputMode) =>
  SARVAM_MODES.find((entry) => entry.value === mode)?.label ?? "English letters";
const GEMINI_MODES: readonly GeminiTranscribeMode[] = ["SMART", "VERBATIM"];
const POLISH_PROVIDERS: readonly DictationPolishProvider[] = ["auto", "groq", "openai", "gemini", "anthropic"];
const MODES = [
  { value: "dictate", label: "Dictate" },
  { value: "agent", label: "Talk to Helm" },
] as const;

const threadRoute = (id: string) => `/thread/${id}` as Href;

function formatWhen(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const VOICE_EVENT_LABELS: Record<VoiceEvent["type"], string> = {
  overlay_started: "Bubble started",
  overlay_stopped: "Bubble stopped",
  mode_changed: "Mode changed",
  recording_started: "Recording",
  recording_stopped: "Recording stopped",
  recording_cancelled: "Recording cancelled",
  recording_limit: "Recording limit reached",
  transcribing: "Transcribing",
  transcribed: "Transcribed",
  inserted: "Inserted",
  copied: "Copied",
  dispatched: "Sent to Helm",
  error: "Error",
};
const VOICE_SOURCE_LABELS: Record<string, string> = { ime: "Keyboard", overlay: "Bubble", app: "In-app" };

export default function VoiceScreen() {
  const router = useRouter();
  const c = useThemeColors();
  const { android, bridge, connection, pod } = useHelm();
  useToday();
  const dictation = useDictation();
  const { controller, config, status, history } = dictation;
  const capabilities = android.capabilities;
  const native = Boolean(capabilities?.isSupported);
  const online = connection.state === "online";

  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [language, setLanguage] = useState("");
  const [term, setTerm] = useState("");
  const [trigger, setTrigger] = useState("");
  const [replacement, setReplacement] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [historyBusy, setHistoryBusy] = useState<string>();

  // Menus & sheets
  const [providerMenu, setProviderMenu] = useState(false);
  const [sarvamMenu, setSarvamMenu] = useState(false);
  const [geminiMenu, setGeminiMenu] = useState(false);
  const [polishMenu, setPolishMenu] = useState(false);
  const [dictSheet, setDictSheet] = useState(false);
  const [snippetSheet, setSnippetSheet] = useState(false);

  useEffect(() => setLanguage(config?.language ?? ""), [config?.language]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        bridge.refreshCapabilities().catch(() => undefined),
        pod.getSnapshot().state === "online" ? controller.loadConfig() : Promise.resolve(null),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [bridge, controller, pod]);

  useEffect(() => {
    if (!online) return;
    if (!controller.getSnapshot().config) void controller.loadConfig();
  }, [connection.revision, controller, online]);

  async function act(key: string, task: () => Promise<unknown>, message?: string) {
    if (busy) return;
    setBusy(key);
    setError(undefined);
    setNotice(undefined);
    try {
      await task();
      if (message) setNotice(message);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  async function save(patch: DictationConfigPatch, message = "Saved") {
    setError(undefined);
    setNotice(undefined);
    try {
      await controller.updateConfig(patch);
      setNotice(message);
      return true;
    } catch (cause) {
      setError(cause);
      return false;
    }
  }

  const permission = (kind: PermissionKind) => () => void act(`perm-${kind}`, () => bridge.requestPermission(kind));

  const recording = dictation.phase === "recording";
  const working = dictation.phase === "transcribing" || dictation.phase === "sending";

  async function toggleMic() {
    if (recording) {
      const result = await controller.stopAndProcess();
      if (result.ok && result.mode === "dictate") {
        setNotice(`Transcribed via ${controller.getSnapshot().lastProvider ?? "computer"}`);
      }
      return;
    }
    if (working) return;
    setError(undefined);
    setNotice(undefined);
    controller.clearError();
    await controller.startRecording(dictation.mode);
  }

  async function addTerm(typed = term) {
    const value = typed.trim().slice(0, 80);
    if (!value || !config) return;
    if (config.dictionary.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
      setError(`"${value}" is already in your dictionary.`);
      return;
    }
    if (await save({ dictionary: [...config.dictionary, value] }, `Added "${value}"`)) {
      setTerm("");
      setDictSheet(false);
    }
  }

  async function addSnippet() {
    const t = trigger.trim();
    const r = replacement.trim();
    if (!t || !r || !config) return;
    const snippets = [
      ...config.snippets.filter((snippet) => snippet.trigger.toLowerCase() !== t.toLowerCase()),
      { trigger: t, replacement: r },
    ];
    if (await save({ snippets }, `Saved snippet "${t}"`)) {
      setTrigger("");
      setReplacement("");
      setSnippetSheet(false);
    }
  }

  async function retryEntry(entry: DictationHistoryEntry) {
    setHistoryBusy(entry.id);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await controller.retryHistoryEntry(entry.id);
      setNotice(result.text ? "Re-transcribed." : "No speech detected.");
    } catch (cause) {
      setError(cause);
    } finally {
      setHistoryBusy(undefined);
    }
  }

  const providerStatus = (id: DictationProvider) =>
    id === "auto" ? undefined : status?.providers.find((provider) => provider.id === id);
  const selectedProvider = config?.provider ?? "auto";
  const providerLabel =
    selectedProvider === "auto"
      ? status?.activeProvider
        ? `Auto (${status.providers.find((p) => p.id === status.activeProvider)?.label ?? status.activeProvider})`
        : "Auto"
      : providerStatus(selectedProvider)?.label ?? selectedProvider;

  const languageValue = language.trim();
  const languageDirty = Boolean(config && languageValue !== (config.language ?? ""));
  const languageInvalid = languageValue.length === 1 || languageValue.length > 16;

  const providerMenuItems: MenuItem[] = PROVIDERS.map((id) => {
    const info = providerStatus(id);
    return {
      key: id,
      label: info?.label ?? (id === "auto" ? "Auto" : id),
      subtitle: id === "auto" ? "Picks the best available service" : info?.detail,
      selected: selectedProvider === id,
      onPress: () => { if (selectedProvider !== id) void save({ provider: id }); },
    };
  });

  const sarvamMenuItems: MenuItem[] = SARVAM_MODES.map((entry) => ({
    key: entry.value,
    label: entry.label,
    subtitle: entry.subtitle,
    selected: config?.sarvamMode === entry.value,
    onPress: () => { if (config?.sarvamMode !== entry.value) void save({ sarvamMode: entry.value }); },
  }));

  const geminiMenuItems: MenuItem[] = GEMINI_MODES.map((mode) => ({
    key: mode,
    label: mode === "SMART" ? "Smart" : "Exact words",
    selected: config?.geminiMode === mode,
    onPress: () => { if (config?.geminiMode !== mode) void save({ geminiMode: mode }); },
  }));

  const polishMenuItems: MenuItem[] = POLISH_PROVIDERS.map((id) => ({
    key: id,
    label: id === "auto" ? "Auto" : id,
    selected: config?.polishProvider === id,
    onPress: () => { if (config?.polishProvider !== id) void save({ polishProvider: id }); },
  }));

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right", "bottom"]}>
      <ScreenHeader
        back
        title="Voice"
        right={
          connection.url ? (
            <IconButton
              icon="refresh"
              accessibilityLabel="Sync voice settings"
              loading={busy === "sync"}
              onPress={() =>
                void act(
                  "sync",
                  async () => {
                    const loaded = online ? await controller.loadConfig() : null;
                    if (!loaded) await bridge.syncVoiceConfig();
                  },
                  "Voice settings synced.",
                )
              }
            />
          ) : undefined
        }
      />

      <KeyboardAvoidingView style={styles.safe} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.scrollContent}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.subtle} colors={[c.accent]} />}
        >
          <View style={styles.inner}>
            {error ? (
              <View style={styles.gutterPad}>
                <ErrorLine error={error} onDismiss={() => setError(undefined)} />
              </View>
            ) : null}
            {notice ? (
              <View style={styles.gutterPad}>
                <Text variant="meta" tone="ok">{notice}</Text>
              </View>
            ) : null}

            {/* Live tester — flat on canvas, zero unnecessary box */}
            <Section title="Tester">
              <FilterStrip
                options={MODES}
                value={dictation.mode}
                onChange={(mode: DictationMode) => { if (!recording && !working) controller.setMode(mode); }}
              />
              <View style={styles.testerBlock}>
                <View style={styles.micStage}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      recording ? "Stop and process" : dictation.mode === "agent" ? "Start talking to Helm" : "Start dictation"
                    }
                    disabled={working || !connection.url}
                    onPress={() => void toggleMic()}
                    style={({ pressed }) => [
                      styles.micCircle,
                      {
                        backgroundColor: recording ? c.danger : c.primary,
                        opacity: working || !connection.url ? 0.45 : pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    {working ? (
                      <ActivityIndicator color={recording ? "#ffffff" : c.primaryInk} />
                    ) : (
                      <Icon name={recording ? "stop" : "mic"} size={28} color={recording ? "#ffffff" : c.primaryInk} />
                    )}
                  </Pressable>

                  <Text variant="meta" tone={recording ? "danger" : "muted"}>
                    {!connection.url
                      ? "Connect a computer to transcribe"
                      : recording
                        ? `Recording · ${formatElapsed(dictation.durationMs)}`
                        : dictation.phase === "transcribing"
                          ? "Transcribing…"
                          : dictation.phase === "sending"
                            ? "Sending to Helm…"
                            : dictation.mode === "agent"
                              ? "Tap to talk to Helm"
                              : "Tap to dictate"}
                  </Text>

                  {recording ? (
                    <>
                      <View style={styles.waveRow}>
                        <VoiceWaveform level={dictation.level} color={c.accent} height={32} />
                      </View>
                      <View style={styles.rowActions}>
                        <Button size="sm" tone="ghost" label="Cancel" onPress={() => void controller.cancelRecording()} />
                        <Button size="sm" tone="primary" label={dictation.mode === "agent" ? "Stop & send" : "Stop"} onPress={() => void toggleMic()} />
                      </View>
                    </>
                  ) : dictation.phase === "transcribing" ? (
                    <Button size="sm" tone="ghost" label="Cancel" onPress={() => void controller.cancelRecording()} />
                  ) : null}
                </View>

                {dictation.lastError ? (
                  <ErrorLine
                    error={dictation.lastError}
                    onRetry={dictation.retryable ? () => void controller.retryLast() : undefined}
                    onDismiss={() => controller.clearError()}
                  />
                ) : null}

                {dictation.lastText ? (
                  <View style={[styles.transcriptBlock, { borderTopColor: c.line }]}>
                    <View style={styles.spread}>
                      <Text variant="caption" tone="subtle">Last transcript</Text>
                      <Text variant="caption" tone="subtle">
                        {[dictation.lastProvider, dictation.lastLatencyMs !== undefined ? `${dictation.lastLatencyMs} ms` : undefined]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                    <Text variant="body" selectable>{dictation.lastText}</Text>
                    <View style={styles.rowActions}>
                      <Button
                        size="sm"
                        tone="ghost"
                        icon="copy"
                        label="Copy"
                        onPress={() => void copyText(dictation.lastText ?? "").then((ok) => ok && setNotice("Copied."))}
                      />
                      {dictation.mode === "agent" && dictation.lastThreadId ? (
                        <Button
                          size="sm"
                          tone="primary"
                          label="Open chat"
                          onPress={() => router.push(threadRoute(dictation.lastThreadId!))}
                        />
                      ) : null}
                    </View>
                  </View>
                ) : null}
              </View>
            </Section>

            {/* Android system-wide voice */}
            <Section title="Android voice">
              {!native ? (
                <View style={styles.gutterPad}>
                  <Text variant="meta" tone="muted">
                    The Helm Voice keyboard, floating bubble, and Quick Settings tile run in the Android app.
                  </Text>
                </View>
              ) : (
                <>
                  <Row
                    title="Voice keyboard"
                    subtitle="Dictate or talk to Helm in any app"
                    value={capabilities?.voiceImeSelected ? "Active" : capabilities?.voiceImeEnabled ? "Enabled" : "Off"}
                    leading={<StatusDot tone={capabilities?.voiceImeSelected ? "ok" : "warn"} size={8} />}
                    trailing={
                      capabilities?.voiceImeEnabled ? (
                        <Button
                          size="sm"
                          tone="secondary"
                          label="Switch"
                          loading={busy === "ime-picker"}
                          onPress={() =>
                            void act("ime-picker", async () => {
                              const result = await bridge.openImePicker();
                              if (!result.ok) throw new Error(result.error ?? "Keyboard picker unavailable");
                            })
                          }
                        />
                      ) : (
                        <Button size="sm" tone="secondary" label="Enable" loading={busy === "perm-ime"} onPress={permission("ime")} />
                      )
                    }
                  />
                  {!capabilities?.microphone ? (
                    <Row
                      title="Microphone"
                      value="Needed"
                      leading={<StatusDot tone="warn" size={8} />}
                      trailing={<Button size="sm" tone="secondary" label="Allow" loading={busy === "perm-microphone"} onPress={permission("microphone")} />}
                    />
                  ) : null}
                  <Row
                    title="Floating bubble"
                    subtitle="Pop-out mic over every app"
                    value={capabilities?.voiceOverlayRunning ? "Running" : "Off"}
                    leading={<StatusDot tone={capabilities?.voiceOverlayRunning ? "ok" : "neutral"} size={8} />}
                    trailing={
                      capabilities?.voiceOverlayRunning ? (
                        <Button
                          size="sm"
                          tone="danger"
                          label="Stop"
                          loading={busy === "overlay"}
                          onPress={() =>
                            void act(
                              "overlay",
                              async () => {
                                const result = await bridge.stopVoiceOverlay();
                                if (!result.ok) throw new Error(result.error ?? "Could not stop bubble");
                              },
                              "Floating bubble stopped.",
                            )
                          }
                        />
                      ) : (
                        <Button
                          size="sm"
                          tone="secondary"
                          label="Start"
                          loading={busy === "overlay"}
                          onPress={() =>
                            void act(
                              "overlay",
                              async () => {
                                if (!capabilities?.overlayPermission) {
                                  await bridge.requestPermission("overlay");
                                  return;
                                }
                                const result = await bridge.startVoiceOverlay();
                                if (!result.ok) throw new Error(result.error ?? "Could not start bubble");
                              },
                              capabilities?.overlayPermission ? "Floating bubble started." : undefined,
                            )
                          }
                        />
                      )
                    }
                  />
                  {!capabilities?.accessibilityService ? (
                    <Row
                      title="Type into open box"
                      subtitle="Type directly into the active box instead of copying"
                      value="Off"
                      trailing={
                        <Button size="sm" tone="secondary" label="Enable" loading={busy === "perm-accessibility"} onPress={permission("accessibility")} />
                      }
                    />
                  ) : null}
                  <Row
                    title="Phone sync"
                    value={capabilities?.voiceConfigured ? "Synced" : "Not synced"}
                    leading={<StatusDot tone={capabilities?.voiceConfigured ? "ok" : "warn"} size={8} />}
                  />
                </>
              )}
            </Section>

            {/* Recent native events */}
            {android.voiceEvents.length > 0 ? (
              <Section title="Recent activity">
                {android.voiceEvents.map((event, index) => (
                  <Row
                    key={`${event.at}-${index}`}
                    title={VOICE_EVENT_LABELS[event.type] ?? event.type}
                    meta={formatWhen(event.at)}
                    leading={
                      <StatusDot
                        tone={event.type === "error" ? "danger" : event.type === "dispatched" ? "accent" : event.text ? "ok" : "neutral"}
                        size={7}
                      />
                    }
                    subtitle={[event.source ? VOICE_SOURCE_LABELS[event.source] ?? event.source : undefined, event.text, event.error].filter(Boolean).join(" · ") || undefined}
                    trailing={
                      event.threadId ? (
                        <Button size="sm" tone="ghost" label="Open" onPress={() => router.push(threadRoute(event.threadId!))} />
                      ) : event.text ? (
                        <IconButton icon="copy" size="sm" accessibilityLabel="Copy" onPress={() => void copyText(event.text!).then((ok) => ok && setNotice("Copied."))} />
                      ) : undefined
                    }
                  />
                ))}
              </Section>
            ) : null}

            {/* Speech settings */}
            <Section title="Speech settings" detail={!online && connection.url ? "Offline" : undefined}>
              {!connection.url ? (
                <View style={styles.quietEmpty}>
                  <Text variant="meta" tone="muted">
                    Connect your computer to change speech settings, dictionary, and snippets.
                  </Text>
                  <Button
                    size="sm"
                    tone="secondary"
                    label="Connect"
                    style={styles.selfStart}
                    onPress={() => router.push("/join")}
                  />
                </View>
              ) : !online ? (
                <View style={styles.gutterPad}>
                  <Text variant="meta" tone="muted">
                    Speech settings, dictionary, snippets, and history load when your computer reconnects.
                  </Text>
                </View>
              ) : !config ? (
                <DelayedSpinner label="Loading speech settings…" />
              ) : (
                <>
                  {status ? (
                    <Row
                      title={status.ready ? "Speech ready" : "Speech service needed"}
                      leading={<StatusDot tone={status.ready ? "ok" : "danger"} size={8} />}
                    />
                  ) : null}
                  <Row
                    title="Speech service"
                    value={providerLabel}
                    chevron
                    onPress={() => setProviderMenu(true)}
                  />
                  {selectedProvider === "auto" || selectedProvider === "sarvam" ? (
                    <Row title="Indian languages" value={sarvamModeLabel(config.sarvamMode)} chevron onPress={() => setSarvamMenu(true)} />
                  ) : null}
                  {selectedProvider === "auto" || selectedProvider === "gemini" ? (
                    <Row
                      title="Transcription style"
                      value={config.geminiMode === "SMART" ? "Smart" : "Exact words"}
                      chevron
                      onPress={() => setGeminiMenu(true)}
                    />
                  ) : null}
                  <View style={styles.langRow}>
                    <Field
                      label="Spoken language"
                      value={language}
                      onChangeText={setLanguage}
                      placeholder="Auto-detect (e.g. en-IN, hi-IN)"
                      autoCapitalize="none"
                      autoCorrect={false}
                      maxLength={16}
                      error={languageInvalid ? "Use 2–16 characters like en-IN, or leave blank." : undefined}
                      containerStyle={styles.flex1}
                    />
                    {languageDirty && !languageInvalid ? (
                      <Button
                        size="sm"
                        tone="primary"
                        label="Save"
                        style={styles.langSave}
                        onPress={() =>
                          void save(
                            { language: languageValue || null },
                            languageValue ? `Language set to ${languageValue}` : "Language set to auto-detect",
                          )
                        }
                      />
                    ) : null}
                  </View>
                  <Row
                    title="Clean up wording"
                    subtitle="Fix punctuation and drop filler words"
                    trailing={
                      <Switch
                        accessibilityLabel="Clean up wording"
                        value={config.polish}
                        onValueChange={(polish) => void save({ polish })}
                        thumbColor={config.polish ? c.ok : c.subtle}
                        trackColor={{ false: c.surface, true: c.okSoft }}
                      />
                    }
                  />
                  {config.polish ? (
                    <Row
                      title="Cleanup AI"
                      value={config.polishProvider === "auto" ? "Auto" : config.polishProvider}
                      subtitle={status?.polishDetail}
                      chevron
                      onPress={() => setPolishMenu(true)}
                    />
                  ) : null}
                  <Row
                    title="Use dictionary while listening"
                    subtitle="Helps recognize your saved names and terms"
                    trailing={
                      <Switch
                        accessibilityLabel="Use dictionary while listening"
                        value={config.recognitionHints}
                        onValueChange={(recognitionHints) => void save({ recognitionHints })}
                        thumbColor={config.recognitionHints ? c.ok : c.subtle}
                        trackColor={{ false: c.surface, true: c.okSoft }}
                      />
                    }
                  />
                  <Row
                    title="Type into open box"
                    subtitle="Type directly into the active field instead of copying"
                    trailing={
                      <Switch
                        accessibilityLabel="Type into open box"
                        value={config.autoPaste}
                        onValueChange={(autoPaste) => void save({ autoPaste })}
                        thumbColor={config.autoPaste ? c.ok : c.subtle}
                        trackColor={{ false: c.surface, true: c.okSoft }}
                      />
                    }
                  />
                  {config.model ? (
                    <View style={styles.gutterPad}>
                      <Text variant="caption" tone="subtle" mono>Model: {config.model}</Text>
                    </View>
                  ) : null}
                </>
              )}
            </Section>

            {/* Personal dictionary */}
            {config ? (
              <Section
                title="Dictionary"
                detail={config.dictionary.length ? String(config.dictionary.length) : undefined}
                action={{ label: "Add", onPress: () => setDictSheet(true) }}
              >
                {config.dictionary.length === 0 ? (
                  <View style={styles.gutterPad}>
                    <Text variant="meta" tone="muted">Names and terms kept spelled as written.</Text>
                  </View>
                ) : (
                  config.dictionary.map((entry) => (
                    <Row
                      key={entry}
                      title={entry}
                      trailing={
                        <IconButton
                          icon="close"
                          size="sm"
                          iconSize={15}
                          color={c.subtle}
                          accessibilityLabel={`Remove ${entry}`}
                          onPress={() =>
                            void save({ dictionary: config.dictionary.filter((value) => value !== entry) }, `Removed "${entry}"`)
                          }
                        />
                      }
                    />
                  ))
                )}
              </Section>
            ) : null}

            {/* Snippets */}
            {config ? (
              <Section
                title="Snippets"
                detail={config.snippets.length ? String(config.snippets.length) : undefined}
                action={{ label: "Add", onPress: () => setSnippetSheet(true) }}
              >
                {config.snippets.length === 0 ? (
                  <View style={styles.gutterPad}>
                    <Text variant="meta" tone="muted">Say a trigger phrase to swap in a link, address, or sign-off.</Text>
                  </View>
                ) : (
                  config.snippets.map((snippet) => (
                    <Row
                      key={snippet.trigger}
                      title={snippet.trigger}
                      subtitle={snippet.replacement}
                      trailing={
                        <IconButton
                          icon="trash"
                          size="sm"
                          iconSize={16}
                          color={c.subtle}
                          accessibilityLabel={`Delete ${snippet.trigger}`}
                          onPress={() =>
                            void save(
                              { snippets: config.snippets.filter((entry) => entry.trigger !== snippet.trigger) },
                              `Removed snippet "${snippet.trigger}"`,
                            )
                          }
                        />
                      }
                    />
                  ))
                )}
              </Section>
            ) : null}

            {/* History */}
            {online && config ? (
              <Section
                title="History"
                detail={history.length ? String(history.length) : undefined}
                action={
                  history.length ? (
                    <Button
                      size="sm"
                      tone={confirmClear ? "danger" : "ghost"}
                      label={confirmClear ? "Confirm clear" : "Clear"}
                      onPress={() => {
                        if (!confirmClear) { setConfirmClear(true); return; }
                        setConfirmClear(false);
                        void act("clear", () => controller.clearHistory(), "History cleared.");
                      }}
                    />
                  ) : undefined
                }
              >
                {history.length === 0 ? (
                  <View style={styles.gutterPad}>
                    <Text variant="meta" tone="muted">Recordings from the keyboard, bubble, and app appear here.</Text>
                  </View>
                ) : (
                  history.map((entry) => {
                    const failed = entry.status === "failed";
                    const retryable = failed || Boolean(entry.audioPath);
                    const subParts = [
                      formatWhen(entry.createdAt),
                      formatElapsed(entry.durationMs),
                      entry.provider || undefined,
                      entry.polished ? "Cleaned up" : undefined,
                      entry.appName || undefined,
                    ].filter(Boolean);
                    return (
                      <Row
                        key={entry.id}
                        title={failed ? (entry.error ?? "Transcription failed") : (entry.text || entry.rawText || "(no speech)")}
                        destructive={failed}
                        subtitle={subParts.join(" · ")}
                        trailing={
                          <View style={styles.rowActions}>
                            {entry.text ? (
                              <IconButton
                                icon="copy"
                                size="sm"
                                accessibilityLabel="Copy transcript"
                                onPress={() => void copyText(entry.text).then((ok) => ok && setNotice("Copied."))}
                              />
                            ) : null}
                            {retryable ? (
                              <IconButton
                                icon="retry"
                                size="sm"
                                accessibilityLabel="Retry transcription"
                                loading={historyBusy === entry.id}
                                disabled={Boolean(historyBusy)}
                                onPress={() => void retryEntry(entry)}
                              />
                            ) : null}
                          </View>
                        }
                      />
                    );
                  })
                )}
              </Section>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <Menu open={providerMenu} onClose={() => setProviderMenu(false)} title="Speech service" items={providerMenuItems} />
      <Menu open={sarvamMenu} onClose={() => setSarvamMenu(false)} title="Indian languages" items={sarvamMenuItems} />
      <Menu open={geminiMenu} onClose={() => setGeminiMenu(false)} title="Transcription style" items={geminiMenuItems} />
      <Menu open={polishMenu} onClose={() => setPolishMenu(false)} title="Cleanup AI" items={polishMenuItems} />

      <Sheet
        open={dictSheet}
        onClose={() => setDictSheet(false)}
        title="Add dictionary term"
        footer={<Button tone="primary" fullWidth label="Add term" disabled={!term.trim()} onPress={() => void addTerm()} />}
      >
        <Field
          label="Word or name"
          value={term}
          onChangeText={setTerm}
          placeholder="e.g. FreshFold, Priya, Indiranagar"
          autoCorrect={false}
          maxLength={80}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={(e) => void addTerm(e.nativeEvent.text)}
        />
      </Sheet>

      <Sheet
        open={snippetSheet}
        onClose={() => setSnippetSheet(false)}
        title="Add snippet"
        footer={<Button tone="primary" fullWidth label="Save snippet" disabled={!trigger.trim() || !replacement.trim()} onPress={() => void addSnippet()} />}
      >
        <Field
          label="Trigger phrase"
          value={trigger}
          onChangeText={setTrigger}
          placeholder="e.g. my calendar link"
          maxLength={120}
          autoFocus
        />
        <Field
          label="Replacement text"
          value={replacement}
          onChangeText={setReplacement}
          placeholder="Text inserted when you say the trigger"
          multiline
          maxLength={2000}
        />
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: space.xxl,
    paddingTop: space.md,
  },
  inner: {
    width: "100%",
    maxWidth: layout.maxContentWidth,
    alignSelf: "center",
    gap: space.lg,
  },
  gutterPad: {
    paddingHorizontal: space.gutter,
  },
  testerBlock: {
    paddingHorizontal: space.gutter,
    gap: space.md,
  },
  micStage: {
    alignItems: "center",
    gap: space.md,
    paddingVertical: space.sm,
  },
  micCircle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  waveRow: {
    flexDirection: "row",
    width: "100%",
  },
  transcriptBlock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.md,
    gap: space.xs,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  rowActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.sm,
  },
  langRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: space.sm,
    paddingHorizontal: space.gutter,
    paddingVertical: space.xs,
  },
  langSave: {
    marginBottom: 4,
  },
  flex1: {
    flex: 1,
  },
  quietEmpty: {
    paddingHorizontal: space.gutter,
    gap: space.sm,
  },
  selfStart: {
    alignSelf: "flex-start",
  },
});
