import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  HardDrive,
  Keyboard,
  KeyRound,
  Laptop,
  Mic,
  MicOff,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import {
  DEFAULT_DICTATION_POLISH_PROMPT,
  DictationConfig,
  dictationPolishKeySecret,
  dictationShortcut,
  type DictationConfigPatch,
  type DictationHistoryEntry,
  type DictationPolishProvider,
  type DictationProvider,
  type DictationStatus,
  type GeminiTranscribeMode,
  type MicrophoneChoice,
  type SarvamOutputMode,
  type SavedRecording,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { EmptyState, Panel, Pill, Segmented, Spinner, Toggle, useAction } from "../components/ui";
import { clearActivityHistory, setActivitySharingEnabled, useActivitySharing } from "../lib/activity-sharing";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { appDictationHotkey, appDictationSync, appMicrophone, appRecordings, holdAppHotkeys, useHelmApp } from "../lib/helm-app";
import { classifyDictationIssue } from "../lib/dictation-issues";
import { getDraft, useDraft } from "../lib/drafts";
import {
  clearDictationError,
  getDictationState,
  setCachedDictationConfig,
  subscribeDictationState,
  toggleDictation,
  type DictationLiveState,
} from "../lib/dictation-recorder";
import {
  deleteManualMicProfile,
  deleteSavedMicSetup,
  enumerateLiveAudioInputs,
  readMicProfiles,
  rememberMicForCurrentSetup,
  resolveActiveMic,
  saveManualMicProfile,
  selectMicProfileMode,
  type AudioInputDevice,
  type MicProfilesState,
} from "../lib/mic-profiles";
import { age } from "../lib/presentation";
import { createShortcutRecorder, formatAcceleratorLabel, isSingleModifierShortcut } from "../lib/shortcut-recorder";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { PointAskSettings } from "./PointAskSettings";

/** macOS-only: a bare modifier tap (toggle) / hold (push-to-talk) via the `helm-modifier-key` helper. */
const MAC_SHORTCUT_PRESETS = [
  { label: "Right Option (⌥): tap to toggle, hold to talk", value: "RightOption" },
] as const;

const SHORTCUT_PRESETS = [
  { label: "Option / Alt + Space", value: "Alt+Space" },
  { label: "Control + Option + Space (Vaani)", value: "Control+Alt+Space" },
  { label: "⌘ / Ctrl + Shift + Space", value: "CommandOrControl+Shift+Space" },
  { label: "⌘ / Ctrl + Shift + D", value: "CommandOrControl+Shift+D" },
  { label: "Option / Alt + D", value: "Alt+D" },
] as const;





const LANGUAGE_OPTIONS = [
  { value: "", label: "Auto-detect" },
  { value: "en-IN", label: "English (India · en-IN)" },
  { value: "en-US", label: "English (US · en-US)" },
  { value: "hi-IN", label: "Hindi / Hinglish (hi-IN)" },
  { value: "ta-IN", label: "Tamil (ta-IN)" },
  { value: "te-IN", label: "Telugu (te-IN)" },
  { value: "kn-IN", label: "Kannada (kn-IN)" },
  { value: "ml-IN", label: "Malayalam (ml-IN)" },
  { value: "bn-IN", label: "Bengali (bn-IN)" },
  { value: "mr-IN", label: "Marathi (mr-IN)" },
  { value: "gu-IN", label: "Gujarati (gu-IN)" },
  { value: "pa-IN", label: "Punjabi (pa-IN)" },
] as const;

const SARVAM_MODES: ReadonlyArray<{ value: SarvamOutputMode; label: string; hint: string }> = [
  { value: "translit", label: "Romanized Hinglish", hint: "Hindi in Latin letters with English preserved (Vaani default)" },
  { value: "transcribe", label: "Original script", hint: "Native script (Devanagari, Tamil, etc.)" },
  { value: "translate", label: "English translation", hint: "Translate Indic speech to English" },
  { value: "codemix", label: "Code-mix", hint: "Mixed native + English script" },
];

const GEMINI_MODES: ReadonlyArray<{ value: GeminiTranscribeMode; label: string }> = [
  { value: "SMART", label: "Smart (clean disfluencies)" },
  { value: "VERBATIM", label: "Verbatim (exact words)" },
];

const PROVIDER_CARDS: ReadonlyArray<{
  id: Exclude<DictationProvider, "auto">;
  title: string;
  tagline: string;
  secretName?: string;
  keyPlaceholder?: string;
  badge?: string;
}> = [
  {
    id: "gemini",
    title: "Gemini Transcribe 1",
    tagline: "gemini-transcribe-1 · 93 languages · custom vocabulary · up to 8h batch",
    secretName: "gemini_api_key",
    keyPlaceholder: "AIza…",
    badge: "New",
  },
  {
    id: "sarvam",
    title: "Sarvam AI",
    tagline: "Vaani setup · Romanized Hinglish & Indic · sync + 2h batch",
    secretName: "sarvam_api_key",
    keyPlaceholder: "sk_…",
    badge: "Vaani",
  },
  {
    id: "groq",
    title: "Groq Whisper",
    tagline: "whisper-large-v3-turbo · ultra-fast REST",
    secretName: "groq_api_key",
    keyPlaceholder: "gsk_…",
  },
  {
    id: "openai",
    title: "OpenAI Transcribe",
    tagline: "gpt-transcribe · fast REST transcription",
    secretName: "openai_api_key",
    keyPlaceholder: "sk-…",
  },
  {
    id: "local-http",
    title: "Local Whisper Server",
    tagline: "Self-hosted OpenAI-compatible endpoint ($0)",
  },
  {
    id: "local-cli",
    title: "Local Whisper CLI",
    tagline: "Offline whisper-cli / mlx_whisper ($0)",
  },
];

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

/** Runs now and whenever the person comes back to this page. */
function useWhenLooking(active: boolean, look: () => void) {
  useEffect(() => {
    if (!active) return;
    const check = () => { if (document.visibilityState === "visible") look(); };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => { window.removeEventListener("focus", check); document.removeEventListener("visibilitychange", check); };
  }, [active, look]);
}

/** In Ardia: which microphone the Helm app listens with. */
function AppMicrophone() {
  const notify = useHelmStore((s) => s.notify);
  const ready = useHelmApp((state) => state.state === "ready");
  const [choice, setChoice] = useState<MicrophoneChoice>();
  const [naming, setNaming] = useState<string>();
  const action = useAction();
  const load = useCallback(() => { void appMicrophone.get().then(setChoice, () => {}); }, []);
  useWhenLooking(ready, load);
  if (!ready || !choice) return null;
  const { devices, setups, chosen } = choice;
  const setup = setups.find((item) => item.id === chosen?.setup);
  const gone = chosen && !chosen.deviceId;
  const change = (run: () => Promise<MicrophoneChoice>) => action.run(async () => {
    try { setChoice(await run()); setNaming(undefined); } catch (error) { notify(errorText(error)); load(); }
  });
  return <Panel title="Microphone" icon={Mic}>
    <div className="flex flex-col gap-2 p-4 text-xs" data-app-microphone>
      {devices.length === 0 && !chosen && setups.length === 0 ? <p className="text-fg-3">Allow the microphone for Helm in Permissions to choose one here.</p> : <>
        <select aria-label="Microphone for dictation" className="field h-8 text-xs" disabled={action.busy} value={setup ? `setup:${setup.id}` : gone ? "gone" : chosen?.deviceId ?? ""}
          onChange={(e) => {
            const value = e.target.value;
            void change(() => appMicrophone.set(value.startsWith("setup:") ? { setup: value.slice(6) } : { deviceId: value || null }));
          }}>
          <option value="">Automatic</option>
          {gone && !setup && <option value="gone" disabled>{chosen.label} (not connected)</option>}
          {devices.map((mic) => <option key={mic.deviceId} value={mic.deviceId}>{mic.label}</option>)}
          {setups.length > 0 && <optgroup label="By name">{setups.map(({ id, name, label }) => <option key={id} value={`setup:${id}`}>{name} · {label}</option>)}</optgroup>}
        </select>
        <p className="text-fg-3">{setup ? `Used until you choose another, whatever is plugged in.${gone ? ` ${chosen.label} isn't connected now.` : ""}`
          : "Remembered for the devices connected now. To switch only for the moment, use the pill that appears while you dictate."}</p>
        {setup ? <button type="button" className="btn btn-sm self-start" disabled={action.busy} onClick={() => void change(() => appMicrophone.forget(setup.id))}>Remove “{setup.name}”</button>
          : chosen?.deviceId && (naming === undefined
            ? <button type="button" className="btn btn-sm self-start" onClick={() => setNaming("")}>Give it a name…</button>
            : <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (naming.trim()) void change(() => appMicrophone.name(naming.trim(), chosen.deviceId!)); }}>
              <input autoFocus aria-label="Name for this microphone" className="field h-8 flex-1 text-xs" maxLength={40} placeholder="Home, Office…" value={naming}
                onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setNaming(undefined); }} />
              <button type="submit" className="btn btn-sm h-8" disabled={action.busy || !naming.trim()}>Save</button>
            </form>)}
      </>}
    </div>
  </Panel>;
}

/**
 * Global hotkey recorder shared by Dictate & Paste and Ask Helm: captures any modifier+key combo
 * on keydown, or a bare modifier (e.g. Right Option) on keyup, plus one-click presets.
 */
export function HotkeyField({
  kind, label, value, isMac, presets, recordingPrompt, onCommit, onRecordingChange, onNotice, presetBlockedReason, children,
}: {
  kind: "dictate" | "point";
  label: string;
  value: string;
  isMac: boolean;
  presets: ReadonlyArray<{ label: string; value: string }>;
  recordingPrompt: string;
  onCommit: (shortcut: string) => void;
  /** Recording pauses the live global hotkeys (true) and restores them when cancelled (false). */
  onRecordingChange?: (recording: boolean) => void;
  onNotice: (notice: string | undefined) => void;
  presetBlockedReason?: (value: string) => string | undefined;
  children?: React.ReactNode;
}) {
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [shortcutRecorder] = useState(() => createShortcutRecorder(isMac));
  const shortcutCaptureRef = useRef<HTMLButtonElement | null>(null);

  // In Ardia the live hotkeys are the Helm app's: they rest while this records, however it ends.
  const appReady = useHelmApp((state) => state.state === "ready");
  useEffect(() => {
    if (recordingShortcut && appReady && isBrowserTab()) return holdAppHotkeys();
  }, [recordingShortcut, appReady]);

  const beginShortcutRecording = () => {
    if (recordingShortcut) {
      setRecordingShortcut(false);
      onRecordingChange?.(false);
      return;
    }
    onNotice(undefined);
    shortcutRecorder.reset();
    setRecordingShortcut(true);
    // Temporarily unregister the active global hotkeys so pressing a similar combo won't trigger dictation mid-capture.
    onRecordingChange?.(true);
    setTimeout(() => shortcutCaptureRef.current?.focus(), 0);
  };

  const cancelShortcutRecording = () => {
    if (!recordingShortcut) return;
    setRecordingShortcut(false);
    onRecordingChange?.(false);
  };

  const commitShortcut = (shortcut: string) => {
    shortcutRecorder.reset();
    setRecordingShortcut(false);
    onNotice(undefined);
    onCommit(shortcut);
  };

  // Combos are captured on keydown; a bare modifier (e.g. Right Option) is captured when it is
  // released without any other key in between.
  const handleShortcutKeyUp = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!recordingShortcut) return;
    event.preventDefault();
    event.stopPropagation();
    const captured = shortcutRecorder.keyUp(event);
    if (captured.ok) commitShortcut(captured.accelerator);
  };

  const handleShortcutKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!recordingShortcut) return;
    event.preventDefault();
    event.stopPropagation();
    const captured = shortcutRecorder.keyDown(event);
    if (!captured.ok) {
      if (captured.reason === "cancel") {
        cancelShortcutRecording();
      } else if (captured.reason === "needs-modifier") {
        onNotice("Include Cmd, Ctrl, or Option/Alt (or use a Function key like F5).");
      } else if (captured.reason === "unsupported") {
        onNotice("That key is not supported as a global hotkey. Try another combination.");
      }
      return;
    }
    commitShortcut(captured.accelerator);
  };

  const recorderAttrs = kind === "point" ? { "data-point-shortcut-recorder": true } : { "data-shortcut-recorder": true };
  const captureAttrs = kind === "point" ? { "data-point-shortcut-capture": true } : { "data-shortcut-capture": true };

  return (
    <div className="flex flex-col gap-1.5 text-xs" {...recorderAttrs}>
      <span className="font-medium text-fg-2">{label}</span>
      <div className="flex items-center gap-2">
        <button
          ref={shortcutCaptureRef}
          type="button"
          {...captureAttrs}
          onClick={beginShortcutRecording}
          onKeyDown={handleShortcutKeyDown}
          onKeyUp={handleShortcutKeyUp}
          onBlur={cancelShortcutRecording}
          className={`flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border px-2.5 text-left text-xs transition-colors ${
            recordingShortcut
              ? "border-info bg-info-soft/20 text-fg ring-2 ring-info/30"
              : "border-line bg-field text-fg hover:border-line-2"
          }`}
        >
          <span className="flex min-w-0 items-center gap-2 truncate">
            <Keyboard size={13} className={recordingShortcut ? "shrink-0 text-info" : "shrink-0 text-fg-3"} />
            {recordingShortcut ? (
              <span className="truncate font-medium text-info">{recordingPrompt}</span>
            ) : value ? (
              <span className="truncate font-mono text-xs font-medium text-fg">{formatAcceleratorLabel(value, isMac)}</span>
            ) : (
              <span className="truncate text-xs text-fg-3">Off · click to record a hotkey</span>
            )}
          </span>
          <span className="shrink-0 text-2xs text-fg-3">
            {recordingShortcut ? "Listening" : "Record"}
          </span>
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {presets.map((preset) => {
          const activePreset = value === preset.value;
          const blocked = activePreset ? undefined : presetBlockedReason?.(preset.value);
          return (
            <button
              key={preset.value}
              type="button"
              title={blocked ?? preset.label}
              disabled={Boolean(blocked)}
              onClick={() => {
                setRecordingShortcut(false);
                onNotice(undefined);
                onCommit(preset.value);
              }}
              className={`inline-flex h-7 min-w-7 items-center justify-center rounded border px-2 font-mono text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                activePreset
                  ? "border-info/60 bg-info-soft/20 text-fg"
                  : "border-line bg-surface text-fg-3 hover:border-line-2 hover:text-fg-2"
              }`}
            >
              {formatAcceleratorLabel(preset.value, isMac)}
            </button>
          );
        })}
      </div>
      {children}
    </div>
  );
}

export function DictationSettings() {
  const { callSystem, notify, openSettings } = useHelmStore(useShallow((s) => ({
    callSystem: s.callSystem,
    notify: s.notify,
    openSettings: s.openSettings,

  })));
  const action = useAction();
  const shareContext = useActivitySharing();
  const clearActivity = useAction();

  const [config, setConfig] = useState<DictationConfig>(() => DictationConfig.parse({}));
  const [status, setStatus] = useState<DictationStatus | null>(null);
  const [history, setHistory] = useState<DictationHistoryEntry[]>([]);
  const [spools, setSpools] = useState<SavedRecording[]>([]);
  const [live, setLive] = useState<DictationLiveState>(() => getDictationState());
  const [loading, setLoading] = useState(true);
  /** `config` holds the pod's settings, not the built-in defaults it starts with. */
  const [configLoaded, setConfigLoaded] = useState(false);
  const [shortcutNotice, setShortcutNotice] = useState<string | undefined>(undefined);
  const [shortcutNeedsPermission, setShortcutNeedsPermission] = useState(false);


  // The keys are those of the computer the Helm app listens on.
  const appPlatform = useHelmApp((state) => state.status?.platform);
  const isMac = appPlatform ? appPlatform === "darwin" : typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
  const shortcut = dictationShortcut(config, isMac ? "darwin" : "other");
  const shortcutPresets = isMac ? [...MAC_SHORTCUT_PRESETS, ...SHORTCUT_PRESETS] : SHORTCUT_PRESETS;


  // Microphone setups & profiles (Vaani-style hardware memory)
  const [mics, setMics] = useState<AudioInputDevice[]>([]);
  const [micProfiles, setMicProfiles] = useState<MicProfilesState>(() => readMicProfiles());
  const [pickedMicId, setPickedMicId] = useState<string>("");
  const [profileNameDraft, setProfileNameDraft, clearProfileName] = useDraft("settings.dictation.profileName");
  const [micTesting, setMicTesting] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const micTestCleanupRef = useRef<(() => void) | null>(null);

  // Inline API key inputs (write-only to Secrets Vault)
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);

  // Polish prompt, model, Dictionary & Snippets drafts
  const [promptEditorOpen, setPromptEditorOpen] = useState(() => getDraft("settings.dictation.prompt") !== undefined);
  const [promptDraft, setPromptDraft, clearPrompt] = useDraft("settings.dictation.prompt", config.polishPrompt ?? DEFAULT_DICTATION_POLISH_PROMPT);
  const [polishModelDraft, setPolishModelDraft, clearPolishModel] = useDraft("settings.dictation.polishModel", config.polishModel ?? "");
  const polishKeyName = config.polishBaseUrl && dictationPolishKeySecret(config.polishBaseUrl);
  const [polishUrlDraft, setPolishUrlDraft, clearPolishUrl] = useDraft("settings.dictation.polishUrl", config.polishBaseUrl ?? "");
  const [dictInput, setDictInput, clearDictInput] = useDraft("settings.dictation.dictionary");
  const [snippetTrigger, setSnippetTrigger, clearSnippetTrigger] = useDraft("settings.dictation.snippetTrigger");
  const [snippetReplacement, setSnippetReplacement, clearSnippetReplacement] = useDraft("settings.dictation.snippetReplacement");
  const [customModelDraft, setCustomModelDraft, clearCustomModel] = useDraft("settings.dictation.model", config.model ?? "");
  const [baseUrlDraft, setBaseUrlDraft, clearBaseUrl] = useDraft("settings.dictation.baseUrl", config.baseUrl ?? "");

  /** In Ardia: the settings are for the Helm app, which holds the microphone and the hotkey. */
  const remote = isBrowserTab();
  const appReady = useHelmApp((state) => state.state === "ready");

  const loadConfig = useCallback(async () => {
    const res = await callSystem("dictation.get", {});
    setConfig(res.config);
    setConfigLoaded(true);
    setStatus(res.status);
    setHistory(res.history);
    setCachedDictationConfig(res.config);
    return res.config;
  }, [callSystem]);

  const loadSpools = useCallback(async () => {
    if (!remote) return;
    setSpools(await appRecordings.list().catch(() => []));
  }, [remote]);
  useWhenLooking(remote && appReady, loadSpools);

  const [hotkeyProblem, setHotkeyProblem] = useState<{ text: string; permission: boolean }>();
  /** What the field itself said last comes first. */
  const notice = shortcutNotice ?? hotkeyProblem?.text, needsPermission = shortcutNotice ? shortcutNeedsPermission : hotkeyProblem?.permission;
  /** The app knows whether the hotkey works, and it can change by itself: a permission is given, or its helper ends. */
  const loadHotkey = useCallback(() => {
    void appDictationHotkey().then(({ state, error }) => {
      // Off: a new one is being pressed right now, or dictation is off.
      if (state === "off") return;
      setHotkeyProblem(state === "on" ? undefined : { text: error ?? "This hotkey doesn't work right now.", permission: state === "permission" });
    }, () => {});
  }, []);
  useWhenLooking(remote && appReady, loadHotkey);
  const loadHotkeyRef = useRef(loadHotkey);
  useEffect(() => {
    if (!remote || !appReady) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") loadHotkey(); }, 2000);
    return () => clearInterval(timer);
  }, [remote, appReady, loadHotkey]);

  const refresh = useCallback(async () => {
    try {
      await loadConfig();
    } catch (e) {
      notify(`Couldn’t load dictation settings: ${errorText(e)}`);
    } finally {
      setLoading(false);
    }
    if (!remote) await loadSpools();
  }, [loadConfig, loadSpools, remote, notify]);

  // The Helm app transcribes on its own time; look until it is done, then show the words from the history.
  const retryingSpool = spools.some((spool) => spool.busy);
  useEffect(() => {
    if (!retryingSpool) return;
    const timer = setInterval(() => void loadSpools(), 2000);
    return () => { clearInterval(timer); void loadConfig().catch(() => {}); };
  }, [retryingSpool, loadSpools, loadConfig]);

  const refreshMics = useCallback(async () => {
    try {
      const inputs = await enumerateLiveAudioInputs();
      setMics(inputs);
      const resolved = resolveActiveMic(inputs, readMicProfiles());
      setPickedMicId((prev) => (prev && inputs.some((m) => m.deviceId === prev) ? prev : (resolved.device?.deviceId ?? inputs[0]?.deviceId ?? "")));
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshMics();
    const unsub = subscribeDictationState((next) => {
      setLive(next);
      if (next.phase === "done" || next.phase === "error") void refresh();
    });
    const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const onDeviceChange = () => { void refreshMics(); };
    media?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      unsub();
      media?.removeEventListener?.("devicechange", onDeviceChange);
      micTestCleanupRef.current?.();
    };
  }, [refresh, refreshMics]);

  const resolvedMic = useMemo(() => resolveActiveMic(mics, micProfiles), [mics, micProfiles]);

  const savePatch = useCallback(async (patch: DictationConfigPatch, toast?: string) => {
    const res = await callSystem("dictation.set", { config: patch });
    setConfig(res.config);
    setConfigLoaded(true);
    setStatus(res.status);
    setCachedDictationConfig(res.config);
    // The Helm app keeps its own copy of these settings, so it hears about every change.
    if (remote) {
      let reg;
      try {
        reg = await appDictationSync();
      } catch (error) {
        notify(`Saved, but the Helm app has not taken it yet: ${errorText(error)}`);
        return;
      }
      setShortcutNotice(reg && !reg.registered && res.config.enabled ? (reg.error ?? `Could not register ${formatAcceleratorLabel(dictationShortcut(res.config, isMac ? "darwin" : "other"), isMac)}`) : undefined);
      setShortcutNeedsPermission(reg?.errorCode === "permission_denied");
      setShortcutNotice(undefined);
      loadHotkeyRef.current();
    }
    if (toast) notify(toast);
  }, [callSystem, notify, isMac, remote]);

  const retrySpool = async (id: string) => {
    if (!remote) return;
    try { await appRecordings.retry(id); } catch (error) { notify(errorText(error)); }
    await loadSpools();
  };
  const deleteSpool = async (id: string) => {
    if (!remote) return;
    try { await appRecordings.remove(id); } catch (error) { notify(errorText(error)); }
    await loadSpools();
  };

  const commitShortcut = (shortcut: string) => {
    void action.run(() => savePatch({ shortcut }, `Hotkey set to ${formatAcceleratorLabel(shortcut, isMac)}`));
  };

  const saveSecretKey = async (secretName: string, providerId?: DictationProvider) => {
    const val = (keyDrafts[secretName] ?? "").trim();
    if (!val) return;
    setSavingKey(secretName);
    try {
      await callSystem("secrets.set", { name: secretName, value: val });
      setKeyDrafts((prev) => ({ ...prev, [secretName]: "" }));
      if (providerId) await savePatch({ provider: providerId }, `Saved ${secretName} & selected ${providerId}`);
      else notify(`Saved ${secretName}`);
      await refresh();
    } catch (e) {
      notify(errorText(e));
    } finally {
      setSavingKey(null);
    }
  };

  const toggleMicTest = async () => {
    if (micTesting) {
      micTestCleanupRef.current?.();
      micTestCleanupRef.current = null;
      setMicTesting(false);
      setMicLevel(0);
      return;
    }
    try {
      const rawCapture = config.rawCapture !== false;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(pickedMicId ? { deviceId: { exact: pickedMicId } } : {}),
          channelCount: 1,
          echoCancellation: !rawCapture,
          noiseSuppression: !rawCapture,
          autoGainControl: !rawCapture,
        },
      });
      // Refresh labels once OS mic permission has been granted.
      void refreshMics();
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i]! - 128) / 128;
          sum += v * v;
        }
        setMicLevel(Math.min(1, Math.sqrt(sum / buf.length) * 4.5));
      }, 60);
      micTestCleanupRef.current = () => {
        clearInterval(timer);
        for (const t of stream.getTracks()) t.stop();
        void ctx.close().catch(() => {});
      };
      setMicTesting(true);
    } catch (e) {
      notify(`Mic test failed: ${errorText(e)}`);
    }
  };

  const handleRememberMic = () => {
    const mic = mics.find((m) => m.deviceId === pickedMicId);
    if (!mic) return;
    const next = rememberMicForCurrentSetup(mics, mic);
    setMicProfiles(next);
    notify(`Remembered "${mic.label}" for ${resolvedMic.setupLabel}`);
  };

  const handleSaveManualProfile = () => {
    const mic = mics.find((m) => m.deviceId === pickedMicId);
    const name = profileNameDraft.trim();
    if (!mic || !name) {
      notify("Select a microphone and enter a profile name (e.g. Home or Office).");
      return;
    }
    const { state } = saveManualMicProfile(name, mic, true);
    setMicProfiles(state);
    clearProfileName();
    notify(`Saved & activated profile "${name}" (${mic.label})`);
  };

  // The dictionary and snippets are saved as whole lists, so an addition must start from the stored ones:
  // building on the defaults after a failed load would replace everything saved.
  const storedConfig = async () => (configLoaded ? config : loadConfig());

  const addDictTerm = () => {
    const terms = dictInput.split(/[,\n]+/).map((t) => t.trim()).filter(Boolean);
    if (!terms.length) return;
    void action.run(async () => {
      const merged = [...new Set([...(await storedConfig()).dictionary, ...terms])].slice(0, 200);
      await savePatch({ dictionary: merged }, `Added ${terms.length} dictionary term${terms.length > 1 ? "s" : ""}`);
      clearDictInput();
    });
  };

  const addSnippet = () => {
    const trigger = snippetTrigger.trim();
    const replacement = snippetReplacement.trim();
    if (!trigger || !replacement) return;
    void action.run(async () => {
      const next = [...(await storedConfig()).snippets.filter((s) => s.trigger.toLowerCase() !== trigger.toLowerCase()), { trigger, replacement }];
      await savePatch({ snippets: next }, `Saved snippet "${trigger}"`);
      clearSnippetTrigger();
      clearSnippetReplacement();
    });
  };

  const classifiedError = live.lastError ? classifyDictationIssue(live.lastError.message) : null;
  const providerStatusById = new Map((status?.providers ?? []).map((p) => [p.id, p]));
  const activeEngine = status?.activeProvider ?? (config.provider === "auto" ? undefined : config.provider);
  const showSarvamControls = config.provider === "sarvam" || activeEngine === "sarvam" || config.provider === "auto";
  const showGeminiControls = config.provider === "gemini" || activeEngine === "gemini" || config.provider === "auto";

  const savedSetupsList = Object.entries(micProfiles.setups);
  const manualProfilesList = Object.entries(micProfiles.manualProfiles);
  const failedSpools = spools.filter((s) => s.status !== "completed");

  return (
    <div className="flex flex-col gap-5" data-dictation-settings>
      {classifiedError && (
        <div role="alert" data-dictation-error
          className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-bad/40 bg-bad-soft/35 px-4 py-3 text-xs"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-fg">{classifiedError.title}</div>
              <p className="mt-0.5 text-fg-2">{classifiedError.recovery}</p>
              <p className="mt-1 truncate font-mono text-2xs text-fg-3" title={classifiedError.detail}>{classifiedError.detail}</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {classifiedError.action.kind === "sarvam_dashboard" && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  if (classifiedError.action.kind === "sarvam_dashboard") window.open(classifiedError.action.url, "_blank", "noopener");
                }}
              >
                <ExternalLink size={11} /> {classifiedError.action.label}
              </button>
            )}
            {classifiedError.action.kind === "permissions" && (
              <button type="button" className="btn btn-sm" onClick={() => openSettings("permissions")}>
                <ShieldCheck size={11} /> {classifiedError.action.label}
              </button>
            )}
            <button type="button" className="icon-btn size-6" aria-label="Dismiss error" onClick={clearDictationError}>
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      <Panel
        title="Voice Dictation (System-Wide)"
        icon={Mic}
        actions={
          <div className="flex items-center gap-2">
            <Toggle checked={config.enabled} onChange={(enabled) => void action.run(() => savePatch({ enabled }))} label="Enable dictation" />
            {!remote && <button
              type="button"
              className={live.phase === "listening" ? "btn btn-danger btn-sm" : "btn btn-primary btn-sm"}
              onClick={() => void toggleDictation({ appName: "Helm Settings" })}
            >
              {live.phase === "listening" ? (
                <><Square size={11} fill="currentColor" /> Stop ({fmtDuration(live.durationMs)})</>
              ) : live.phase === "transcribing" || live.phase === "polishing" ? (
                <><Spinner /> {live.phase === "polishing" ? "Polishing…" : "Transcribing…"}</>
              ) : (
                <><Mic size={12} /> Test Dictation</>
              )}
            </button>}
          </div>
        }
      >
        <div className="flex flex-col gap-4 p-4">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Pill tone={status?.ready ? "ok" : "warn"}>
              {loading ? "Checking engines…" : status?.ready ? `Ready · ${providerStatusById.get(status.activeProvider!)?.label ?? status.activeProvider}` : "Speech key needed"}
            </Pill>
            {!remote && <Pill tone={resolvedMic.missingPreferred ? "bad" : "quiet"}>
              {resolvedMic.missingPreferred
                ? `Mic missing: ${resolvedMic.preferred?.micLabel ?? "saved profile"}`
                : `Mic: ${resolvedMic.device?.label ?? "System default"} (${resolvedMic.mode === "manual" ? resolvedMic.profileName : "Auto"})`}
            </Pill>}
            {status?.polishAvailable && config.polish && <Pill tone="info">Polish · {status.polishDetail}</Pill>}
            <button type="button" className="ml-auto inline-flex h-7 items-center text-xs text-fg-3 hover:text-fg" onClick={() => openSettings("permissions")}>
              OS &amp; Mic Permissions →
            </button>
          </div>

          {!loading && !status?.ready && (
            <div data-dictation-setup-callout className="flex flex-wrap items-center gap-2 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2.5 text-xs text-fg-2">
              <span className="min-w-0 flex-1">
                Add a speech API key (OpenAI, Groq, Gemini, or Sarvam) below or in Secrets, or connect your company account to turn on dictation.
              </span>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    const el = document.querySelector<HTMLInputElement>("[data-provider-key-input]");
                    el?.scrollIntoView({ behavior: "smooth", block: "center" });
                    el?.focus();
                  }}
                >
                  <KeyRound size={11} /> Add key below
                </button>
                <button type="button" className="btn btn-sm" onClick={() => openSettings("secrets")}>
                  Secrets →
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => openSettings("hub")}>
                  Company →
                </button>
              </div>
            </div>
          )}

          {/* Shortcut Recorder + Language + Paste behavior */}
          <div className="grid grid-cols-1 gap-3 border-t border-line pt-3 sm:grid-cols-2">
            <HotkeyField
              kind="dictate"
              label="Global hotkey (works in any OS app)"
              value={shortcut}
              isMac={isMac}
              presets={shortcutPresets}
              recordingPrompt={isMac ? "Press any shortcut or tap Right Option (⌥) — Esc to cancel" : "Press any shortcut — Esc to cancel"}
              onCommit={commitShortcut}
              onNotice={(notice) => { setShortcutNotice(notice); setShortcutNeedsPermission(false); }}
            >
              {isSingleModifierShortcut(shortcut) && !notice && (
                <span className="text-2xs text-fg-3">Tap to start or stop · hold to talk, release to finish. {formatAcceleratorLabel(shortcut, isMac)} + another key still works normally.</span>
              )}
              {notice && (
                <div className="flex flex-wrap items-center gap-1.5 text-2xs text-warn" data-shortcut-error>
                  <span>{notice}</span>
                  {needsPermission && (
                    <button type="button" className="btn btn-sm" onClick={() => openSettings("permissions")}>
                      <ShieldCheck size={11} /> Open Settings → Permissions
                    </button>
                  )}
                </div>
              )}
            </HotkeyField>

            <label className="flex flex-col gap-1.5 text-xs">
              <span className="font-medium text-fg-2">Spoken language</span>
              <select
                className="field h-8 text-xs"
                value={config.language ?? ""}
                onChange={(e) => void action.run(() => savePatch({ language: e.target.value || null }))}
              >
                {LANGUAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="rounded-lg border border-line bg-field/40 px-3 py-2.5">
              <Toggle
                checked={config.autoPaste}
                onChange={(autoPaste) => void action.run(() => savePatch({ autoPaste }))}
                label="Auto-paste at cursor"
                description="Paste directly into the focused app"
              />
            </div>
            <div className="rounded-lg border border-line bg-field/40 px-3 py-2.5">
              <Toggle
                checked={config.restoreClipboard}
                onChange={(restoreClipboard) => void action.run(() => savePatch({ restoreClipboard }))}
                label="Restore clipboard"
                description="Keep previous clipboard after paste"
              />
            </div>
          </div>

          <details data-dictation-advanced-audio className="rounded-lg border border-line bg-field/30 px-3 py-2 text-xs">
            <summary className="inline-flex min-h-7 cursor-pointer items-center select-none font-medium text-fg-2 hover:text-fg">Advanced audio</summary>
            <div className="mt-2.5 border-t border-line pt-2.5">
              <Toggle
                checked={config.rawCapture !== false}
                onChange={(rawCapture) => void action.run(() => savePatch({ rawCapture }))}
                label="Disable automatic microphone gain"
                description="Keep microphone volume steady without browser auto-leveling (helps with multilingual speech)."
              />
            </div>
          </details>
        </div>
      </Panel>

      {/* Only Helm's own interface records what is on screen; in Ardia this switch would control nothing. */}
      {!remote && <Panel title="Activity context" icon={Bot}>
        <div className="p-4">
          <div className="flex flex-col gap-3 rounded-lg border border-line bg-field/40 px-3 py-2.5" data-activity-sharing>
            <Toggle
              name="share-activity-context"
              checked={shareContext}
              onChange={(enabled) => {
                setActivitySharingEnabled(enabled);
                notify(enabled ? "Helm will see what you're looking at" : "Stopped sharing screen & navigation context");
              }}
              label="Share navigation context with Helm"
              description="Helm can check recent navigation when you ask about a tab or task. Stored only on this computer, 14 days max; credentials in URLs are stripped."
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                data-clear-activity
                disabled={clearActivity.busy}
                onClick={() => void clearActivity.run(async () => {
                  const cleared = await clearActivityHistory();
                  notify(`Cleared activity history${cleared ? ` (${cleared} ${cleared === 1 ? "entry" : "entries"})` : ""}`);
                })}
              >
                {clearActivity.busy ? <Spinner /> : <Trash2 size={11} />} Clear activity history
              </button>
              {!shareContext && <span className="text-2xs text-fg-3">Off: nothing new is recorded on this device.</span>}
            </div>
          </div>
        </div>
      </Panel>}

      <PointAskSettings dictation={config} isMac={isMac} />

      <Panel
        title="Speech Engine & API Keys"
        icon={Sliders}
        actions={
          <select
            aria-label="Active dictation provider"
            className="field h-7 text-xs"
            value={config.provider}
            onChange={(e) => void action.run(() => savePatch({ provider: e.target.value as DictationProvider }))}
          >
            <option value="auto">Auto (best configured)</option>
            <option value="gemini">Gemini Transcribe 1 (gemini-transcribe-1)</option>
            <option value="sarvam">Sarvam AI (saaras:v4 · Vaani setup)</option>
            <option value="groq">Groq Whisper (whisper-large-v3-turbo)</option>
            <option value="openai">OpenAI Transcribe (gpt-transcribe)</option>
            <option value="local-http">Local Whisper Server</option>
            <option value="local-cli">Local Whisper CLI</option>
          </select>
        }
      >
        <div className="flex flex-col gap-4 p-4">
          {/* Engine cards with inline write-only Secrets Vault setup */}
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {PROVIDER_CARDS.map((card) => {
              const st = providerStatusById.get(card.id);
              const selected = config.provider === card.id || (config.provider === "auto" && status?.activeProvider === card.id);
              return (
                <div
                  key={card.id}
                  className={`flex flex-col gap-2 rounded-xl border p-3 transition-colors ${selected ? "border-info bg-info-soft/15" : "border-line bg-field/30"}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => void action.run(() => savePatch({ provider: card.id }))}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-medium text-fg">{card.title}</span>
                        {card.badge && <Pill tone="info">{card.badge}</Pill>}
                        {selected && <Pill tone="ok">Active</Pill>}
                      </div>
                      <p className="mt-0.5 text-2xs text-fg-3">{st?.available ? st.detail : card.tagline}</p>
                    </button>
                    {st?.available && <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-ok" />}
                  </div>

                  {card.secretName && (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="password"
                        data-provider-key-input={card.id}
                        className="field h-7 min-w-0 flex-1 font-mono text-2xs"
                        placeholder={st?.available ? "Replace key in Secrets Vault…" : `Paste ${card.secretName} (${card.keyPlaceholder})`}
                        value={keyDrafts[card.secretName] ?? ""}
                        onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [card.secretName!]: e.target.value }))}
                        onKeyDown={(e) => { if (e.key === "Enter") void saveSecretKey(card.secretName!, card.id); }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm h-7"
                        disabled={savingKey === card.secretName || !(keyDrafts[card.secretName] ?? "").trim()}
                        onClick={() => void saveSecretKey(card.secretName!, card.id)}
                      >
                        <KeyRound size={11} /> Save
                      </button>
                    </div>
                  )}

                  {card.id === "local-http" && (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="url"
                        className="field h-7 min-w-0 flex-1 font-mono text-2xs"
                        placeholder="http://127.0.0.1:8080/v1"
                        value={baseUrlDraft}
                        onChange={(e) => setBaseUrlDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm h-7"
                        onClick={() => void action.run(() => savePatch({ baseUrl: baseUrlDraft.trim() || null, provider: "local-http" }, "Saved local server URL").then(clearBaseUrl))}
                      >
                        <Save size={11} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Engine-specific tuning: Gemini Transcribe 1 & Vaani Sarvam AI */}
          <div className="grid grid-cols-1 gap-3 border-t border-line pt-3 md:grid-cols-2">
            {showGeminiControls && (
              <div className="flex flex-col gap-2 rounded-lg border border-line bg-field/35 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-fg">Gemini Transcribe 1 options</span>
                  <Pill tone="quiet">Batch REST · 93 langs</Pill>
                </div>
                <Segmented
                  label="Gemini Transcribe mode"
                  size="sm"
                  value={config.geminiMode ?? "SMART"}
                  onChange={(geminiMode) => void action.run(() => savePatch({ geminiMode }))}
                  options={GEMINI_MODES.map((m) => ({ value: m.value, label: m.label }))}
                />
                <p className="text-2xs text-fg-3">
                  Uses <span className="font-mono">gemini-transcribe-1</span> with your Personal Dictionary automatically passed as <span className="font-mono">customVocabulary</span> (up to 1,000 terms).
                </p>
              </div>
            )}

            {showSarvamControls && (
              <div className="flex flex-col gap-2 rounded-lg border border-line bg-field/35 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-fg">Sarvam AI options (Vaani setup)</span>
                  <Pill tone="quiet">saaras:v4 · sync + 2h batch</Pill>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {SARVAM_MODES.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      title={m.hint}
                      onClick={() => void action.run(() => savePatch({ sarvamMode: m.value }))}
                      className={`rounded-md border px-2 py-1.5 text-left text-xs transition-colors ${
                        (config.sarvamMode ?? "translit") === m.value
                          ? "border-info bg-info-soft/20 font-medium text-fg"
                          : "border-line bg-surface text-fg-2 hover:bg-hover"
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Recognition hints + optional model override */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <Toggle
              checked={config.recognitionHints !== false}
              onChange={(recognitionHints) => void action.run(() => savePatch({ recognitionHints }))}
              label="Vocabulary recognition hints"
              description="Feed Personal Dictionary to Gemini customVocabulary"
            />
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                className="field h-7 w-48 font-mono text-2xs"
                placeholder="Model override (optional)"
                value={customModelDraft}
                onChange={(e) => setCustomModelDraft(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm h-7"
                onClick={() => void action.run(() => savePatch({ model: customModelDraft.trim() || null }, "Updated model override").then(clearCustomModel))}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      </Panel>

      <Panel
        title="Smart Polish, Dictionary & Snippets"
        icon={Sparkles}
        actions={
          <div className="flex items-center gap-2.5">
            <Pill tone={!config.polish ? "quiet" : status?.polishAvailable ? "info" : "warn"}>
              {!config.polish ? "Disabled" : status?.polishAvailable ? status.polishDetail : "Needs LLM key"}
            </Pill>
            <Toggle checked={config.polish} onChange={(polish) => void action.run(() => savePatch({ polish }))} label="Smart polish" />
          </div>
        }
      >
        <div className="flex flex-col gap-4 p-4">
          {config.polish && (
            <div className="flex flex-col gap-2.5 rounded-lg border border-line bg-field/35 p-3">
              {status && !status.polishAvailable && (
                <p className="text-xs text-warn">
                  Smart polish is on, but no LLM API key (Gemini, OpenAI, Groq, or Anthropic) is configured in Secrets Vault above.
                </p>
              )}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-fg-2">Polish provider</span>
                  <select
                    className="field h-7 text-xs"
                    value={config.polishProvider}
                    onChange={(e) => void action.run(() => savePatch({ polishProvider: e.target.value as DictationPolishProvider }))}
                  >
                    <option value="auto">Auto (best configured LLM)</option>
                    <option value="gemini">Google Gemini</option>
                    <option value="groq">Groq</option>
                    <option value="openai">OpenAI / OpenAI-compatible</option>
                    <option value="anthropic">Anthropic</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-fg-2">Polish model override (optional)</span>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      className="field h-7 min-w-0 flex-1 font-mono text-2xs"
                      placeholder="e.g. gemini-3.5-flash"
                      value={polishModelDraft}
                      onChange={(e) => setPolishModelDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-sm h-7"
                      onClick={() => void action.run(() => savePatch({ polishModel: polishModelDraft.trim() || null }, "Saved polish model").then(clearPolishModel))}
                    >
                      Save
                    </button>
                  </div>
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-fg-2">Custom OpenAI-compatible URL</span>
                  <div className="flex gap-1.5">
                    <input
                      type="url"
                      className="field h-7 min-w-0 flex-1 font-mono text-2xs"
                      placeholder="https://api.openai.com/v1"
                      value={polishUrlDraft}
                      onChange={(e) => setPolishUrlDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-sm h-7"
                      onClick={() => void action.run(() => savePatch({ polishBaseUrl: polishUrlDraft.trim() || null }, "Saved polish endpoint").then(clearPolishUrl))}
                    >
                      Save
                    </button>
                  </div>
                </label>
              </div>
              {polishKeyName && (
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-fg-2">Key for that URL (optional). Your OpenAI and Hub keys are never sent to it.</span>
                  <div className="flex gap-1.5">
                    <input
                      type="password"
                      className="field h-7 min-w-0 flex-1 font-mono text-2xs"
                      placeholder={`Paste ${polishKeyName}`}
                      value={keyDrafts[polishKeyName] ?? ""}
                      onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [polishKeyName]: e.target.value }))}
                      onKeyDown={(e) => { if (e.key === "Enter") void saveSecretKey(polishKeyName); }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm h-7"
                      disabled={savingKey === polishKeyName || !(keyDrafts[polishKeyName] ?? "").trim()}
                      onClick={() => void saveSecretKey(polishKeyName)}
                    >
                      <KeyRound size={11} /> Save
                    </button>
                  </div>
                </label>
              )}

              <div className="flex items-center justify-between pt-1">
                <button type="button" className="text-xs text-fg-2 hover:text-fg" onClick={() => setPromptEditorOpen((v) => !v)}>
                  {promptEditorOpen ? "Hide polish prompt" : "Customize conservative polish prompt (Vaani anti-injection default)…"}
                </button>
                {config.polishPrompt && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void action.run(() => savePatch({ polishPrompt: null }, "Reset polish prompt to Vaani default").then(clearPrompt));
                    }}
                  >
                    <RotateCcw size={11} /> Reset default
                  </button>
                )}
              </div>

              {promptEditorOpen && (
                <div className="flex flex-col gap-2">
                  <textarea
                    className="field min-h-[110px] text-xs"
                    value={promptDraft}
                    onChange={(e) => setPromptDraft(e.target.value)}
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void action.run(() => savePatch({ polishPrompt: promptDraft.trim() || null }, "Saved polish prompt").then(clearPrompt))}
                    >
                      <Save size={11} /> Save prompt
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-semibold text-fg">Personal Dictionary</h4>
              <span className="text-2xs text-fg-3">Used by Gemini customVocabulary, Polish &amp; agents (<span className="font-mono">helm_dictation_dictionary_add</span>)</span>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                className="field h-8 flex-1 text-xs"
                placeholder="Add names, repos, jargon (comma-separated, e.g. NoScrubs, Sarvam, Helm)…"
                value={dictInput}
                onChange={(e) => setDictInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") addDictTerm(); }}
              />
              <button type="button" className="btn btn-sm h-8" onClick={addDictTerm}>
                <Plus size={12} /> Add
              </button>
            </div>
            {config.dictionary.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {config.dictionary.map((term) => (
                  <span key={term} className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-xs text-fg-2">
                    {term}
                    <button
                      type="button"
                      className="text-fg-3 hover:text-bad"
                      aria-label={`Remove ${term}`}
                      onClick={() => void action.run(() => savePatch({ dictionary: config.dictionary.filter((t) => t !== term) }))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-line pt-3">
            <h4 className="text-xs font-semibold text-fg">Voice Snippets</h4>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1.5fr_auto]">
              <input
                type="text"
                className="field h-8 text-xs"
                placeholder='Spoken trigger (e.g. "my calendar link")'
                value={snippetTrigger}
                onChange={(e) => setSnippetTrigger(e.target.value)}
              />
              <input
                type="text"
                className="field h-8 text-xs"
                placeholder="Replacement text or URL…"
                value={snippetReplacement}
                onChange={(e) => setSnippetReplacement(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") addSnippet(); }}
              />
              <button type="button" className="btn btn-sm h-8" onClick={addSnippet}>
                <Plus size={12} /> Add
              </button>
            </div>
            {config.snippets.length > 0 && (
              <div className="divide-y divide-line rounded-lg border border-line">
                {config.snippets.map((s) => (
                  <div key={s.trigger} className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
                    <div className="min-w-0 truncate">
                      <span className="font-medium text-fg">"{s.trigger}"</span>
                      <span className="mx-1.5 text-fg-3">→</span>
                      <span className="text-fg-2">{s.replacement}</span>
                    </div>
                    <button
                      type="button"
                      className="icon-btn size-6 hover:text-bad"
                      onClick={() => void action.run(() => savePatch({ snippets: config.snippets.filter((x) => x.trigger !== s.trigger) }))}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Panel>

      {remote ? <AppMicrophone /> : <Panel
        title="Microphones & Desk Setups"
        icon={Laptop}
        actions={
          <div className="flex items-center gap-1.5">
            <button type="button" className="btn btn-sm" onClick={() => void refreshMics()}>
              <RefreshCw size={11} /> Refresh devices
            </button>
            <button type="button" className={micTesting ? "btn btn-danger btn-sm" : "btn btn-sm"} onClick={() => void toggleMicTest()}>
              {micTesting ? <><MicOff size={11} /> Stop meter</> : <><Volume2 size={11} /> Test mic</>}
            </button>
          </div>
        }
      >
        <div className="flex flex-col gap-4 p-4" data-mic-profiles>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-field/40 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs font-medium text-fg">
                <span>Current setup: {resolvedMic.setupLabel}</span>
                <Pill tone={resolvedMic.mode === "automatic" ? "info" : "ok"}>
                  {resolvedMic.mode === "automatic" ? "Automatic matching" : `Pinned profile: ${resolvedMic.profileName}`}
                </Pill>
              </div>
              <p className="mt-0.5 text-2xs text-fg-3">
                Helm remembers your preferred microphone per hardware setup and switches automatically when you plug or unplug headsets, docks, or USB mics.
              </p>
            </div>
            {resolvedMic.mode === "manual" && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setMicProfiles(selectMicProfileMode(null));
                  notify("Switched back to Automatic desk setup matching");
                }}
              >
                Return to Automatic
              </button>
            )}
          </div>

          {micTesting && (
            <div className="flex items-center gap-3 rounded-lg border border-line bg-surface px-3 py-2 text-xs">
              <span className="text-fg-2">Live input level</span>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-field">
                <div className="h-full rounded-full bg-ok transition-[width] duration-75" style={{ width: `${Math.max(4, Math.round(micLevel * 100))}%` }} />
              </div>
              <span className="w-10 text-right font-mono text-2xs text-fg-3 tnum">{Math.round(micLevel * 100)}%</span>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Select microphone"
                className="field h-8 min-w-[220px] flex-1 text-xs"
                value={pickedMicId}
                onChange={(e) => setPickedMicId(e.target.value)}
              >
                {mics.length === 0 ? (
                  <option value="">Click "Test mic" to grant permission &amp; list devices</option>
                ) : (
                  mics.map((m) => <option key={m.deviceId} value={m.deviceId}>{m.label}</option>)
                )}
              </select>
              <button
                type="button"
                className="btn btn-primary btn-sm h-8"
                disabled={!pickedMicId}
                onClick={handleRememberMic}
              >
                <Check size={12} /> Remember for this setup
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                className="field h-8 min-w-[200px] flex-1 text-xs"
                placeholder="Save as separate named profile (e.g. Home, Office, Studio)…"
                value={profileNameDraft}
                onChange={(e) => setProfileNameDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") handleSaveManualProfile(); }}
              />
              <button
                type="button"
                className="btn btn-sm h-8"
                disabled={!pickedMicId || !profileNameDraft.trim()}
                onClick={handleSaveManualProfile}
              >
                <Plus size={12} /> Save named profile
              </button>
            </div>
          </div>

          {(savedSetupsList.length > 0 || manualProfilesList.length > 0) && (
            <div className="grid grid-cols-1 gap-3 border-t border-line pt-3 md:grid-cols-2">
              <div>
                <h4 className="mb-1.5 text-2xs font-semibold tracking-wide text-fg-3 uppercase">Remembered Desk Setups (Auto)</h4>
                {savedSetupsList.length === 0 ? (
                  <p className="text-xs text-fg-3">None saved yet.</p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {savedSetupsList.map(([id, pref]) => (
                      <div key={id} className="flex items-center justify-between gap-2 rounded-md border border-line bg-surface px-2.5 py-1.5 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-fg">{pref.name}</div>
                          <div className="truncate text-2xs text-fg-3">Mic: {pref.micLabel}</div>
                        </div>
                        <button
                          type="button"
                          className="icon-btn size-6 hover:text-bad"
                          title="Forget setup"
                          onClick={() => setMicProfiles(deleteSavedMicSetup(id))}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <h4 className="mb-1.5 text-2xs font-semibold tracking-wide text-fg-3 uppercase">Named Manual Profiles</h4>
                {manualProfilesList.length === 0 ? (
                  <p className="text-xs text-fg-3">Save a Home or Office profile to pin a mic across hardware changes.</p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {manualProfilesList.map(([id, pref]) => {
                      const activeProfile = micProfiles.manualProfileId === id;
                      return (
                        <div key={id} className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs ${activeProfile ? "border-info bg-info-soft/15" : "border-line bg-surface"}`}>
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left"
                            onClick={() => {
                              setMicProfiles(selectMicProfileMode(activeProfile ? null : id));
                              notify(activeProfile ? "Returned to Automatic setup" : `Activated profile "${pref.name}"`);
                            }}
                          >
                            <div className="flex items-center gap-1.5 font-medium text-fg">
                              <span className="truncate">{pref.name}</span>
                              {activeProfile && <Pill tone="ok">Active</Pill>}
                            </div>
                            <div className="truncate text-2xs text-fg-3">Mic: {pref.micLabel}</div>
                          </button>
                          <button
                            type="button"
                            className="icon-btn size-6 hover:text-bad"
                            title="Delete profile"
                            onClick={() => setMicProfiles(deleteManualMicProfile(id))}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </Panel>}

      <Panel
        title="Recent Dictations & Recovery"
        icon={HardDrive}
        actions={
          history.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void action.run(async () => {
                await callSystem("dictation.history.clear", {});
                setHistory([]);
                notify("Cleared dictation history");
              })}
            >
              <Trash2 size={11} /> Clear history
            </button>
          )
        }
      >
        <div className="flex flex-col divide-y divide-line">
          {failedSpools.map((sp) => (
            <div key={sp.id} className="flex flex-wrap items-center justify-between gap-2 bg-warn-soft/20 px-4 py-2.5 text-xs">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium text-fg">
                  <Pill tone="warn">{remote ? "Not transcribed" : `Local spool · ${sp.status}`}</Pill>
                  <span>{fmtDuration(sp.durationMs)}</span>
                  <span className="text-fg-3">{age(sp.createdAt)}</span>
                </div>
                {sp.error && <p className="mt-0.5 truncate text-bad">{sp.error}</p>}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={action.busy || sp.busy}
                  onClick={() => void action.run(() => retrySpool(sp.id))}
                >
                  {sp.busy ? <><Spinner size={11} /> Transcribing…</> : <><RefreshCw size={11} /> Retry</>}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Delete recording"
                  disabled={action.busy || sp.busy}
                  onClick={() => void action.run(() => deleteSpool(sp.id))}
                >
                  <Trash2 size={11} />
                </button>
              </div>
            </div>
          ))}

          {history.length === 0 && failedSpools.length === 0 ? (
            <EmptyState compact icon={Mic} title="No dictations yet">
              Press <span className="font-mono">{formatAcceleratorLabel(shortcut, isMac)}</span> from any app{remote ? "" : " or click Test Dictation"}. Every recording streams safely to disk so nothing is ever lost.
            </EmptyState>
          ) : (
            history.slice(0, 20).map((entry) => (
              <div key={entry.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Pill tone={entry.status === "completed" ? "ok" : "bad"}>{entry.provider}</Pill>
                    {entry.polished && <Pill tone="info">Polished</Pill>}
                    {entry.appName && <span className="text-fg-3">{entry.appName}</span>}
                    <span className="text-fg-3">{fmtDuration(entry.durationMs)} · {age(entry.createdAt)}</span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-fg-2">
                    {entry.text || entry.rawText || (entry.error ? `Error: ${entry.error}` : "(empty)")}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {(entry.text || entry.rawText) && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void navigator.clipboard.writeText(entry.text || entry.rawText).then(() => notify("Copied transcript"))}
                    >
                      <Copy size={11} /> Copy
                    </button>
                  )}
                  {entry.audioPath && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={action.busy}
                      title="Re-transcribe from saved audio on disk"
                      onClick={() => void action.run(async () => {
                        await callSystem("dictation.retry", { id: entry.id });
                        await refresh();
                        notify("Re-transcribed saved recording");
                      })}
                    >
                      <Play size={11} /> Retry
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </Panel>
    </div>
  );
}
