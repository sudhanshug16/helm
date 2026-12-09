import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle, Check, Copy, KeyRound, Mic, Plus, Radio, RefreshCw, RotateCcw, ShieldCheck, Sparkles, Square, Trash2, X,
} from "lucide-react";
import {
  DictationConfig, DictationPolishProvider, DictationProvider,
  type DictationHistoryEntry, type DictationStatus,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, Panel, Pill, Spinner, Toggle, useAction } from "../components/ui";
import { getDesktopBridge, type DesktopDictationPermissions, type DesktopDictationSpool } from "../lib/desktop-bridge";
import {
  clearDictationError, getDictationState, retryLocalSpool, setCachedDictationConfig, subscribeDictationState, syncDictationShortcut, toggleDictation,
  type DictationLiveState,
} from "../lib/dictation-recorder";
import { age } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";

const SHORTCUT_PRESETS = [
  { value: "Alt+Space", label: "Option / Alt + Space" },
  { value: "CommandOrControl+Shift+D", label: "⌘ / Ctrl + Shift + D" },
  { value: "CommandOrControl+Shift+Space", label: "⌘ / Ctrl + Shift + Space" },
  { value: "Alt+Shift+Space", label: "Option / Alt + Shift + Space" },
] as const;

const PROVIDER_LABELS: Record<DictationProvider, string> = {
  auto: "Auto (fastest available)",
  sarvam: "Sarvam AI (saaras:v4 · live streaming)",
  groq: "Groq Whisper (whisper-large-v3-turbo)",
  openai: "OpenAI Transcribe (gpt-transcribe · live streaming)",
  gemini: "Gemini 3.5 Transcribe (1-shot)",
  "local-http": "Local Whisper Server",
  "local-cli": "Local Whisper CLI (offline)",
};

const SECRET_PLACEHOLDERS: Record<string, string> = {
  sarvam_api_key: "Paste Sarvam AI API subscription key…",
  groq_api_key: "Paste gsk_… Groq API key",
  openai_api_key: "Paste sk-… OpenAI API key",
  gemini_api_key: "Paste AIza… Gemini API key",
  anthropic_api_key: "Paste sk-ant-… Anthropic API key",
};

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function DictationSettings() {
  const { callSystem, openSettings, notify, session } = useHelmStore(useShallow((state) => ({
    callSystem: state.callSystem,
    openSettings: state.openSettings,
    notify: state.notify,
    session: state.session,
  })));
  const desktopDictation = getDesktopBridge()?.dictation;

  const [config, setConfig] = useState<DictationConfig>(() => DictationConfig.parse({}));
  const [status, setStatus] = useState<DictationStatus>();
  const [history, setHistory] = useState<DictationHistoryEntry[]>([]);
  const [localSpools, setLocalSpools] = useState<DesktopDictationSpool[]>([]);
  const [permissions, setPermissions] = useState<DesktopDictationPermissions>();
  const [shortcutState, setShortcutState] = useState<{ registered: boolean; shortcut: string; error?: string }>();
  const [live, setLive] = useState<DictationLiveState>(() => getDictationState());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  // Draft inputs for dictionary, snippets, inline API keys, and optional overrides
  const [dictInput, setDictInput] = useState("");
  const [snippetTrigger, setSnippetTrigger] = useState("");
  const [snippetReplacement, setSnippetReplacement] = useState("");
  const [customShortcut, setCustomShortcut] = useState("");
  const [baseUrlDraft, setBaseUrlDraft] = useState("");
  const [cliPathDraft, setCliPathDraft] = useState("");
  const [modelDraft, setModelDraft] = useState("");
  const [languageDraft, setLanguageDraft] = useState("");
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [savingSecret, setSavingSecret] = useState<string>();
  const [copiedId, setCopiedId] = useState<string>();
  const [showRawId, setShowRawId] = useState<string>();
  const action = useAction();

  useEffect(() => subscribeDictationState(setLive), []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [res, spools, perms] = await Promise.all([
        callSystem("dictation.get", {}),
        desktopDictation ? desktopDictation.listSpools().catch(() => [] as DesktopDictationSpool[]) : Promise.resolve([] as DesktopDictationSpool[]),
        desktopDictation ? desktopDictation.getPermissions().catch(() => undefined) : Promise.resolve(undefined),
      ]);
      setConfig(res.config);
      setCachedDictationConfig(res.config);
      setStatus(res.status);
      setHistory(res.history);
      setLocalSpools(spools);
      setPermissions(perms);
      setCustomShortcut(res.config.shortcut);
      setBaseUrlDraft(res.config.baseUrl ?? "");
      setCliPathDraft(res.config.localCliPath ?? "");
      setModelDraft(res.config.model ?? "");
      setLanguageDraft(res.config.language ?? "");
      setError(undefined);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setLoading(false);
    }
  }, [callSystem, desktopDictation]);

  useEffect(() => { void load(); }, [load, session]);
  useEffect(() => {
    if (live.phase === "done" || live.phase === "error") void load();
  }, [live.phase, load]);

  const patchConfig = async (patch: Parameters<typeof callSystem<"dictation.set">>[1]["config"]) => {
    const res = await callSystem("dictation.set", { config: patch });
    setConfig(res.config);
    setCachedDictationConfig(res.config);
    setStatus(res.status);
    if (patch.enabled !== undefined || patch.shortcut !== undefined) {
      const reg = await syncDictationShortcut(res.config);
      if (reg) setShortcutState(reg);
    }
  };

  const saveProviderKey = async (secretName: string, label: string) => {
    const value = (keyDrafts[secretName] ?? "").trim();
    if (!value) return;
    setSavingSecret(secretName);
    try {
      await callSystem("secrets.set", { name: secretName, value });
      setKeyDrafts((prev) => ({ ...prev, [secretName]: "" }));
      setError(undefined);
      notify(`Saved ${label} API key in Helm Secrets Vault`);
      await load();
    } catch (reason) {
      const msg = errorText(reason);
      setError(`Could not save ${label} API key: ${msg}`);
      notify(`Could not save ${label} API key: ${msg}`);
    } finally {
      setSavingSecret(undefined);
    }
  };

  const addDictionaryTerm = () => {
    const term = dictInput.trim();
    if (!term) return;
    if (config.dictionary.some((item) => item.toLowerCase() === term.toLowerCase())) {
      setDictInput("");
      return;
    }
    setDictInput("");
    void action.run(() => patchConfig({ dictionary: [...config.dictionary, term] }));
  };

  const addSnippet = () => {
    const trigger = snippetTrigger.trim();
    const replacement = snippetReplacement.trim();
    if (!trigger || !replacement) return;
    setSnippetTrigger("");
    setSnippetReplacement("");
    const filtered = config.snippets.filter((item) => item.trigger.toLowerCase() !== trigger.toLowerCase());
    void action.run(() => patchConfig({ snippets: [...filtered, { trigger, replacement }] }));
  };

  const copyText = (id: string, text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? undefined : prev)), 1500);
      notify("Copied transcript");
    }, (reason) => notify(errorText(reason)));
  };

  const unrecoveredSpools = localSpools.filter((item) => item.status === "failed" || item.status === "pending" || item.status === "recording");
  const activeError = live.lastError?.message ?? error;

  return <div className="flex flex-col gap-5">
    {activeError && <div role="alert" data-dictation-error className="flex items-start gap-3 rounded-xl border border-bad/40 bg-bad-soft px-4 py-3 text-xs">
      <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-fg">Dictation error{live.lastError?.at ? <span className="ml-1.5 font-normal text-fg-3">· {age(live.lastError.at)}</span> : null}</p>
        <p className="mt-0.5 whitespace-pre-wrap text-fg-2 selectable">{activeError}</p>
        {live.lastError?.spoolId && <p className="mt-1 text-2xs text-fg-3">Your audio was saved safely on disk — fix the issue (e.g. add an API key below) and click Retry without re-recording.</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {live.lastError?.spoolId && <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={action.busy}
          onClick={() => void action.run(async () => {
            const text = await retryLocalSpool(live.lastError!.spoolId!);
            await navigator.clipboard.writeText(text).catch(() => {});
            notify("Recording recovered and copied to clipboard!");
            await load();
          })}><RotateCcw size={11} /> Retry saved recording</button>}
        <button type="button" className="icon-btn size-6" aria-label="Dismiss dictation error" title="Dismiss"
          onClick={() => { clearDictationError(); setError(undefined); }}><X size={12} /></button>
      </div>
    </div>}

    <Panel title="Voice Dictation (System-Wide)" icon={Mic} actions={<div className="flex items-center gap-2">
      <Pill tone={status?.ready ? "ok" : "warn"}>{status?.ready ? `Ready · ${status.activeProvider}` : "Engine needed"}</Pill>
      <button type="button" className={cx("btn h-7 px-2.5 text-xs", live.phase === "listening" ? "btn-danger" : "btn-primary")}
        disabled={live.phase === "transcribing" || live.phase === "polishing"}
        onClick={() => void toggleDictation({ appName: "Helm" })}>
        {live.phase === "listening" ? <><Square size={11} /> Stop ({formatDuration(live.durationMs)})</>
          : live.phase === "transcribing" || live.phase === "polishing" ? <><Spinner size={11} /> Working…</>
            : <><Mic size={12} /> Test dictate</>}
      </button>
    </div>} bodyClassName="flex flex-col gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Toggle checked={config.enabled} onChange={(enabled) => void action.run(() => patchConfig({ enabled }))}
          label="Enable global dictation hotkey"
          description="Press your shortcut anywhere on your computer to speak, clean up filler words, and paste directly into the active app. Audio is spooled to disk every 2 seconds so long recordings are never lost." />
      </div>

      {live.phase === "listening" && live.partialText && <div className="flex items-center gap-2 rounded-lg border border-info/30 bg-info-soft px-3 py-2 text-xs text-fg">
        <Radio size={13} className="shrink-0 text-info" />
        <span className="truncate">{live.partialText}</span>
      </div>}

      <div className="grid gap-3 border-t border-line pt-4 md:grid-cols-2">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-fg-2">Global hotkey</span>
          <div className="flex flex-wrap gap-1.5">
            {SHORTCUT_PRESETS.map((preset) => <button key={preset.value} type="button"
              onClick={() => { setCustomShortcut(preset.value); void action.run(() => patchConfig({ shortcut: preset.value })); }}
              className={cx("btn h-7 px-2 text-xs", config.shortcut === preset.value && "border-line-2 bg-active text-fg")}>
              {preset.label}
            </button>)}
          </div>
          <div className="flex items-center gap-2">
            <input className="field h-7 flex-1 font-mono text-xs" aria-label="Custom global shortcut" value={customShortcut}
              placeholder="Alt+Space" onChange={(e) => setCustomShortcut(e.target.value)} />
            <button type="button" className="btn h-7 px-2.5 text-xs" disabled={!customShortcut.trim() || customShortcut.trim() === config.shortcut || action.busy}
              onClick={() => void action.run(() => patchConfig({ shortcut: customShortcut.trim() }))}>Apply</button>
          </div>
          {shortcutState?.error && <p className="text-2xs text-bad">{shortcutState.error}</p>}
          {shortcutState?.registered && <p className="text-2xs text-ok">Active system-wide: {shortcutState.shortcut} (press Esc while recording to cancel)</p>}
        </div>

        <div className="flex flex-col gap-2.5">
          <span className="text-xs font-medium text-fg-2">Behavior</span>
          <Toggle checked={config.streaming} onChange={(streaming) => void action.run(() => patchConfig({ streaming }))}
            label="Live audio streaming"
            description="Streams speech in real time over WebSocket on supported engines (Sarvam AI, OpenAI) while keeping 2-second disk spooling as automatic fallback." />
          <Toggle checked={config.polish} onChange={(polish) => void action.run(() => patchConfig({ polish }))}
            label="Smart polish (Wispr Flow style)"
            description={`Removes fillers, resolves self-corrections, and formats punctuation. ${status?.polishDetail ?? ""}`} />
          <Toggle checked={config.autoPaste} onChange={(autoPaste) => void action.run(() => patchConfig({ autoPaste }))}
            label="Auto-paste at cursor"
            description="Pastes directly into Slack, Chrome, editors, or any focused OS app (otherwise copies to clipboard)." />
          <Toggle checked={config.restoreClipboard} onChange={(restoreClipboard) => void action.run(() => patchConfig({ restoreClipboard }))}
            label="Restore previous clipboard after paste"
            description="Keeps whatever you had copied before dictating." />
        </div>
      </div>

      {desktopDictation && permissions && permissions.platform === "darwin" && <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface px-3.5 py-2.5 text-xs">
        <ShieldCheck size={14} className="shrink-0 text-fg-3" />
        <span className="font-medium text-fg-2">macOS permissions:</span>
        <Pill tone={permissions.microphone === "granted" ? "ok" : "warn"}>Microphone: {permissions.microphone}</Pill>
        {permissions.microphone !== "granted" && <button type="button" className="btn h-6 px-2 text-2xs"
          onClick={() => void desktopDictation.requestPermission("microphone").then(setPermissions)}>Grant mic</button>}
        <Pill tone={permissions.accessibility ? "ok" : "warn"}>Accessibility (auto-paste): {permissions.accessibility ? "granted" : "needed"}</Pill>
        {!permissions.accessibility && <button type="button" className="btn h-6 px-2 text-2xs"
          onClick={() => void desktopDictation.requestPermission("accessibility").then(setPermissions)}>Open Accessibility Settings</button>}
        <button type="button" className="icon-btn ml-auto size-6" title="Recheck permissions" aria-label="Recheck permissions"
          onClick={() => void desktopDictation.getPermissions().then(setPermissions)}><RefreshCw size={11} /></button>
      </div>}
    </Panel>

    <Panel title="Transcription Engine & API Keys" icon={Sparkles} actions={<button type="button" className="btn btn-ghost h-7 px-2 text-xs"
      onClick={() => openSettings("secrets")}><KeyRound size={12} /> All vault secrets</button>} bodyClassName="flex flex-col gap-4 p-5">
      {status && !status.ready && <div data-dictation-setup-hint className="flex items-center gap-2.5 rounded-lg border border-warn/40 bg-warn/5 px-3.5 py-2.5 text-xs text-fg-2">
        <KeyRound size={14} className="shrink-0 text-warn" />
        <span>No speech engine is configured yet. Paste a key for <strong>Sarvam AI</strong> (recommended for Indian English + live streaming), Groq, OpenAI, or Gemini below — keys are stored write-only in Helm&apos;s Secrets Vault.</span>
      </div>}

      <div className="grid gap-3 md:grid-cols-2">
        <label className="label">Speech-to-text engine
          <select className="field" aria-label="Speech-to-text engine" value={config.provider}
            onChange={(e) => void action.run(() => patchConfig({ provider: DictationProvider.parse(e.target.value) }))}>
            {DictationProvider.options.map((id) => <option key={id} value={id}>{PROVIDER_LABELS[id]}</option>)}
          </select>
        </label>
        <label className="label">Polish model provider
          <select className="field" aria-label="Polish provider" value={config.polishProvider} disabled={!config.polish}
            onChange={(e) => void action.run(() => patchConfig({ polishProvider: DictationPolishProvider.parse(e.target.value) }))}>
            <option value="auto">Auto (match engine)</option>
            <option value="groq">Groq (Llama 3.3 70B)</option>
            <option value="openai">OpenAI (GPT-6 Luna)</option>
            <option value="gemini">Gemini (3.5 Flash)</option>
            <option value="anthropic">Anthropic (Claude Haiku)</option>
          </select>
        </label>
      </div>

      {status && <div className="grid gap-2.5 sm:grid-cols-2">
        {status.providers.map((item) => {
          const secretName = item.secretName;
          const draft = secretName ? (keyDrafts[secretName] ?? "") : "";
          const saving = !!secretName && savingSecret === secretName;
          return <div key={item.id} data-provider-card={item.id} className={cx("flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs",
            status.activeProvider === item.id ? "border-line-2 bg-active/50" : "border-line bg-surface")}>
            <div className="flex items-center gap-1.5">
              <span className={cx("size-1.5 shrink-0 rounded-full", item.available ? "bg-ok" : "bg-fg-3/40")} />
              <span className="font-medium text-fg">{item.label}</span>
              {item.supportsStreaming && <Pill tone="info" className="h-4 px-1.5 text-2xs">Streaming</Pill>}
              {status.activeProvider === item.id && <Pill tone="ok" className="ml-auto h-4 px-1.5 text-2xs">Active</Pill>}
            </div>
            <p className="text-2xs text-fg-3">{item.detail}</p>
            {secretName && <form className="flex items-center gap-1.5 pt-0.5" onSubmit={(e) => { e.preventDefault(); void saveProviderKey(secretName, item.label); }}>
              <input type="password" autoComplete="off" spellCheck={false}
                data-provider-key-input={item.id}
                aria-label={`${item.label} API key`}
                className="field h-7 flex-1 font-mono text-2xs"
                placeholder={item.available ? "Replace saved key…" : (SECRET_PLACEHOLDERS[secretName] ?? `Paste ${secretName}…`)}
                value={draft}
                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [secretName]: e.target.value }))} />
              <button type="submit" className={cx("btn h-7 shrink-0 px-2.5 text-2xs", !item.available && "btn-primary")}
                disabled={!draft.trim() || saving}>
                {saving ? <Spinner size={10} /> : item.available ? "Update" : "Save key"}
              </button>
            </form>}
          </div>;
        })}
      </div>}

      {config.polish && config.polishProvider === "anthropic" && <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs">
        <KeyRound size={12} className="shrink-0 text-fg-3" />
        <span className="font-medium text-fg-2">Anthropic polish key</span>
        <form className="flex min-w-[240px] flex-1 items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); void saveProviderKey("anthropic_api_key", "Anthropic"); }}>
          <input type="password" autoComplete="off" spellCheck={false} aria-label="Anthropic API key"
            className="field h-7 flex-1 font-mono text-2xs"
            placeholder={SECRET_PLACEHOLDERS.anthropic_api_key}
            value={keyDrafts.anthropic_api_key ?? ""}
            onChange={(e) => setKeyDrafts((prev) => ({ ...prev, anthropic_api_key: e.target.value }))} />
          <button type="submit" className="btn h-7 shrink-0 px-2.5 text-2xs"
            disabled={!(keyDrafts.anthropic_api_key ?? "").trim() || savingSecret === "anthropic_api_key"}>Save key</button>
        </form>
      </div>}

      <div className="grid gap-3 border-t border-line pt-4 md:grid-cols-2">
        {config.provider === "local-http" && <label className="label md:col-span-2">Local Whisper server URL
          <div className="flex gap-2">
            <input className="field flex-1 font-mono text-xs" placeholder="http://127.0.0.1:8080/v1" value={baseUrlDraft}
              onChange={(e) => setBaseUrlDraft(e.target.value)} />
            <button type="button" className="btn h-8 px-3 text-xs" onClick={() => void action.run(() => patchConfig({ baseUrl: baseUrlDraft.trim() || null }))}>Save</button>
          </div>
        </label>}
        {config.provider === "local-cli" && <label className="label md:col-span-2">Local CLI binary path (optional)
          <div className="flex gap-2">
            <input className="field flex-1 font-mono text-xs" placeholder="whisper-cli or /opt/homebrew/bin/mlx_whisper" value={cliPathDraft}
              onChange={(e) => setCliPathDraft(e.target.value)} />
            <button type="button" className="btn h-8 px-3 text-xs" onClick={() => void action.run(() => patchConfig({ localCliPath: cliPathDraft.trim() || null }))}>Save</button>
          </div>
        </label>}
        <label className="label">Model override <span className="font-normal text-fg-3">· optional</span>
          <div className="flex gap-2">
            <input className="field flex-1 font-mono text-xs" placeholder="Default for engine (e.g. saaras:v4)" value={modelDraft}
              onChange={(e) => setModelDraft(e.target.value)} />
            <button type="button" className="btn h-8 px-2.5 text-xs" disabled={modelDraft.trim() === (config.model ?? "")}
              onClick={() => void action.run(() => patchConfig({ model: modelDraft.trim() || null }))}>Save</button>
          </div>
        </label>
        <label className="label">Language hint <span className="font-normal text-fg-3">· optional ISO / BCP-47 code</span>
          <div className="flex gap-2">
            <input className="field flex-1 font-mono text-xs" placeholder="e.g. en-IN, hi-IN, en, or leave blank" value={languageDraft}
              onChange={(e) => setLanguageDraft(e.target.value)} />
            <button type="button" className="btn h-8 px-2.5 text-xs" disabled={languageDraft.trim() === (config.language ?? "")}
              onClick={() => void action.run(() => patchConfig({ language: languageDraft.trim() || null }))}>Save</button>
          </div>
        </label>
      </div>
    </Panel>

    <div className="grid gap-5 lg:grid-cols-2">
      <Panel title="Personal Dictionary" bodyClassName="flex flex-col gap-3 p-5">
        <p className="text-xs text-fg-3">Names, repos, and jargon Helm always spells accurately. Agents can also add terms via <span className="font-mono">helm_dictation_dictionary_add</span>.</p>
        <div className="flex gap-2">
          <input className="field h-8 flex-1 text-xs" aria-label="Add dictionary word" placeholder="e.g. NoScrubs, helmd, jalebi, T3 Code"
            value={dictInput} onChange={(e) => setDictInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addDictionaryTerm(); } }} />
          <button type="button" className="btn h-8 px-2.5 text-xs" disabled={!dictInput.trim() || action.busy} onClick={addDictionaryTerm}>
            <Plus size={12} /> Add
          </button>
        </div>
        {config.dictionary.length > 0 && <div className="flex flex-wrap gap-1.5">
          {config.dictionary.map((term) => <span key={term} className="pill h-6 gap-1 pr-1 text-xs">
            {term}
            <button type="button" className="grid size-4 place-items-center rounded-full hover:bg-hover" aria-label={`Remove ${term}`}
              onClick={() => void action.run(() => patchConfig({ dictionary: config.dictionary.filter((t) => t !== term) }))}><X size={10} /></button>
          </span>)}
        </div>}
      </Panel>

      <Panel title="Voice Snippets" bodyClassName="flex flex-col gap-3 p-5">
        <p className="text-xs text-fg-3">Say a trigger phrase and Helm expands it automatically.</p>
        <div className="flex flex-col gap-2">
          <div className="flex gap-2">
            <input className="field h-8 w-[40%] text-xs" aria-label="Snippet trigger" placeholder="Trigger (e.g. my cal)"
              value={snippetTrigger} onChange={(e) => setSnippetTrigger(e.target.value)} />
            <input className="field h-8 flex-1 text-xs" aria-label="Snippet replacement" placeholder="Replacement text or URL"
              value={snippetReplacement} onChange={(e) => setSnippetReplacement(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addSnippet(); } }} />
            <button type="button" className="btn h-8 px-2.5 text-xs" disabled={!snippetTrigger.trim() || !snippetReplacement.trim() || action.busy} onClick={addSnippet}>
              <Plus size={12} />
            </button>
          </div>
          {config.snippets.map((snippet) => <div key={snippet.trigger} className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs">
            <span className="font-medium text-fg">{snippet.trigger}</span>
            <span className="text-fg-3">→</span>
            <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-2">{snippet.replacement}</span>
            <button type="button" className="icon-btn size-5" aria-label={`Remove snippet ${snippet.trigger}`}
              onClick={() => void action.run(() => patchConfig({ snippets: config.snippets.filter((s) => s.trigger !== snippet.trigger) }))}><X size={11} /></button>
          </div>)}
        </div>
      </Panel>
    </div>

    {unrecoveredSpools.length > 0 && <Panel title={`Saved Local Recordings (${unrecoveredSpools.length})`} bodyClassName="flex flex-col gap-2 p-5">
      <p className="text-xs text-fg-3">These recordings were safely spooled to disk during a disconnect or error. Retry them anytime without re-recording.</p>
      {unrecoveredSpools.map((spool) => <div key={spool.id} className="flex items-center gap-3 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2 text-xs">
        <div className="min-w-0 flex-1">
          <p className="font-medium text-fg">{formatDuration(spool.durationMs)} recording{spool.appName ? ` · ${spool.appName}` : ""} <span className="font-normal text-fg-3">· {age(spool.createdAt)}</span></p>
          {spool.error && <p className="truncate text-2xs text-bad">{spool.error}</p>}
        </div>
        <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={action.busy}
          onClick={() => void action.run(async () => {
            const text = await retryLocalSpool(spool.id);
            await navigator.clipboard.writeText(text).catch(() => {});
            notify("Recording recovered and copied to clipboard!");
            await load();
          })}><RotateCcw size={11} /> Retry</button>
        <button type="button" className="icon-btn size-6" title="Discard local audio" aria-label={`Discard ${spool.id}`}
          onClick={() => void desktopDictation?.deleteSpool(spool.id).then(load)}><Trash2 size={11} /></button>
      </div>)}
    </Panel>}

    <Panel title="Recent Dictations & Recovery" actions={history.length > 0 && <button type="button" className="btn btn-ghost h-7 px-2 text-xs"
      disabled={action.busy} onClick={() => void action.run(async () => { await callSystem("dictation.history.clear", {}); setHistory([]); })}>
      <Trash2 size={11} /> Clear history</button>} bodyClassName="flex flex-col gap-2 p-5">
      {loading && !history.length ? <p className="text-xs text-fg-3">Loading dictation history…</p>
        : !history.length ? <p className="text-xs text-fg-3">No dictations yet. Press <span className="font-mono text-fg-2">{config.shortcut}</span> anywhere to speak, or click Test dictate above. Agents can also retrieve past dictations via <span className="font-mono">helm_dictation_list</span>.</p>
          : history.map((entry) => {
            const showingRaw = showRawId === entry.id;
            const body = showingRaw ? entry.rawText : entry.text;
            const failed = entry.status === "failed";
            return <article key={entry.id} className={cx("flex flex-col gap-1.5 rounded-lg border px-3.5 py-2.5 text-xs",
              failed ? "border-warn/40 bg-warn/5" : "border-line bg-surface")}>
              <div className="flex items-center gap-2 text-2xs text-fg-3">
                <span className="tnum">{age(entry.createdAt)}</span>
                <span>· {formatDuration(entry.durationMs)}</span>
                {entry.appName && <span>· {entry.appName}</span>}
                <span>· {entry.provider}</span>
                {failed ? <Pill tone="warn">Failed · audio saved</Pill> : entry.polished && <Pill tone="ok">Polished</Pill>}
                <span className="ml-auto flex items-center gap-1">
                  {entry.polished && entry.rawText && entry.rawText !== entry.text && <button type="button" className="btn btn-ghost h-6 px-1.5 text-2xs"
                    onClick={() => setShowRawId(showingRaw ? undefined : entry.id)}>{showingRaw ? "Polished" : "Raw"}</button>}
                  {entry.audioPath && <button type="button" className="btn btn-ghost h-6 px-1.5 text-2xs" disabled={action.busy}
                    title="Re-transcribe from saved audio file" onClick={() => void action.run(async () => {
                      const recovered = await callSystem("dictation.retry", { id: entry.id });
                      await navigator.clipboard.writeText(recovered.text).catch(() => {});
                      notify("Re-transcribed and copied to clipboard");
                      await load();
                    })}><RotateCcw size={10} /> Retry</button>}
                  {body && <button type="button" className="btn btn-ghost h-6 px-1.5 text-2xs" onClick={() => copyText(entry.id, body)}>
                    {copiedId === entry.id ? <><Check size={10} className="text-ok" /> Copied</> : <><Copy size={10} /> Copy</>}
                  </button>}
                </span>
              </div>
              {failed
                ? <p className="text-xs text-bad">{entry.error || "Transcription failed. Click Retry to recover from saved audio."}</p>
                : <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg selectable">{body}</p>}
            </article>;
          })}
    </Panel>
  </div>;
}
