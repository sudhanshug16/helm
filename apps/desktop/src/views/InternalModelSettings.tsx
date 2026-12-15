import { useEffect, useState } from "react";
import { Check, Cloud, Cpu, RefreshCw, Sparkles, Terminal } from "lucide-react";
import {
  ACP_DEFAULT_MODEL, ACP_PRESETS, AcpPreset, DEFAULT_INTERNAL_MODEL, INTERNAL_CLOUD_DEFAULT_MODELS, INTERNAL_MODEL_DEFAULT_CODEX_MODEL,
  type InternalCloudProvider, type InternalModelConfig, type InternalModelConfigPatch, type InternalModelMode, type ReasoningEffort as Effort,
} from "@helm/protocol";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { effortLabel } from "../components/AgentForm";
import { effortsForModel, ModelPicker, useAcpModels } from "../components/ModelPicker";
import { cx, Pill, Spinner, Toggle, useAction } from "../components/ui";
import { joinArgs } from "../lib/shell-args";
import { useHelmStore } from "../store/useHelmStore";
import { credentialHint, parseAcpArgsDraft } from "../lib/provider-credentials";

/* ------------------------------- pure helpers ------------------------------ */

export const INTERNAL_MODES: { value: InternalModelMode; title: string; description: string; icon: typeof Cpu }[] = [
  { value: "codex", title: "Codex", description: `Codex app-server on this pod. Default: ${INTERNAL_MODEL_DEFAULT_CODEX_MODEL}, low effort, fast tier. Uses your Codex login.`, icon: Sparkles },
  { value: "acp", title: "ACP harness", description: "A warm, bare local ACP session (no tools, no MCP). Uses the harness's own login.", icon: Terminal },
  { value: "cloud", title: "Cloud API", description: "A direct API provider and model. Goes through the Helm Hub LLM proxy when it is on.", icon: Cloud },
];

export const CLOUD_PROVIDER_LABELS: Record<InternalCloudProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  "openai-compatible": "OpenAI-compatible",
};

/** Switch mode, resetting the model to the new mode's default unless the owner typed a custom one for it. */
export function switchInternalMode(draft: InternalModelConfig, mode: InternalModelMode): InternalModelConfig {
  if (draft.mode === mode) return draft;
  const next: InternalModelConfig = { ...draft, mode };
  if (mode === "codex") {
    next.model = INTERNAL_MODEL_DEFAULT_CODEX_MODEL;
    next.effort ??= "low";
  } else if (mode === "acp") {
    next.model = ACP_DEFAULT_MODEL;
    next.acpPreset ??= "claude-acp";
  } else {
    next.provider ??= "openai";
    next.model = INTERNAL_CLOUD_DEFAULT_MODELS[next.provider];
  }
  return next;
}

/** Patch for `agents.internal_model.set`: fields that do not apply to the mode (or are blank) are cleared. */
export function toInternalPatch(draft: InternalModelConfig): InternalModelConfigPatch {
  const acp = draft.mode === "acp";
  const cloud = draft.mode === "cloud";
  return {
    mode: draft.mode,
    model: draft.model.trim() || (acp ? ACP_DEFAULT_MODEL : draft.mode === "codex" ? INTERNAL_MODEL_DEFAULT_CODEX_MODEL : INTERNAL_CLOUD_DEFAULT_MODELS[draft.provider ?? "openai"]),
    effort: draft.effort ?? null,
    fast: draft.fast,
    fallback: draft.fallback,
    acpPreset: acp ? draft.acpPreset ?? null : null,
    acpCommand: acp ? draft.acpCommand?.trim() || null : null,
    acpArgs: acp && draft.acpArgs?.length ? draft.acpArgs : null,
    provider: cloud ? draft.provider ?? "openai" : null,
    baseUrl: cloud ? draft.baseUrl?.trim() || null : null,
    apiKeyEnvOrRef: cloud ? draft.apiKeyEnvOrRef?.trim() || null : null,
    maxTokens: cloud ? draft.maxTokens ?? null : null,
    temperature: cloud ? draft.temperature ?? null : null,
  };
}

export function internalModelSummary(config: Pick<InternalModelConfig, "mode" | "model" | "provider" | "acpPreset">): string {
  if (config.mode === "codex") return `Codex · ${config.model}`;
  if (config.mode === "acp") {
    const harness = config.acpPreset && config.acpPreset !== "custom" ? ACP_PRESETS[config.acpPreset].label : "Custom ACP";
    return config.model === ACP_DEFAULT_MODEL ? harness : `${harness} · ${config.model}`;
  }
  return `${CLOUD_PROVIDER_LABELS[config.provider ?? "openai"]} · ${config.model}`;
}

/* ---------------------------------- store ---------------------------------- */

type Availability = Record<InternalModelMode, boolean>;

interface InternalModelState {
  config?: InternalModelConfig;
  available?: Availability;
  effective?: InternalModelMode;
  load(): Promise<void>;
  save(patch: InternalModelConfigPatch): Promise<InternalModelConfig>;
}

export const useInternalModelStore = create<InternalModelState>((set, get) => ({
  async load() {
    const r = await useHelmStore.getState().callSystem("agents.internal_model.get", {});
    set({ config: r.config, available: r.available, effective: r.effective });
  },
  async save(patch) {
    const { config } = await useHelmStore.getState().callSystem("agents.internal_model.set", { config: patch });
    set({ config });
    void get().load().catch(() => {});
    return config;
  },
}));

/* ----------------------------------- view ---------------------------------- */

const acpPresetEntries = Object.entries(ACP_PRESETS) as [Exclude<AcpPreset, "custom">, (typeof ACP_PRESETS)[keyof typeof ACP_PRESETS]][];

/** Settings → Harnesses & Runs: the model Helm uses for its own background work. */
export function InternalModelSettings() {
  const state = useInternalModelStore(useShallow((s) => ({ config: s.config, available: s.available, effective: s.effective })));
  const load = useAction();
  useEffect(() => { void load.run(() => useInternalModelStore.getState().load()); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <InternalModelForm {...state} reload={() => void load.run(() => useInternalModelStore.getState().load())} loading={load.busy} />;
}

export function InternalModelForm({ config, available, effective, reload, loading }: {
  config?: InternalModelConfig; available?: Availability; effective?: InternalModelMode; reload?: () => void; loading?: boolean;
}) {
  const notify = useHelmStore((s) => s.notify);
  const [draft, setDraft] = useState<InternalModelConfig>(config ?? DEFAULT_INTERNAL_MODEL);
  const [acpArgsText, setAcpArgsText] = useState(() => (config?.acpArgs ? joinArgs(config.acpArgs) : ""));
  useEffect(() => {
    if (!config) return;
    setDraft(config);
    setAcpArgsText(config.acpArgs ? joinArgs(config.acpArgs) : "");
  }, [config]);
  const save = useAction();
  const update = (patch: Partial<InternalModelConfig>) => setDraft((d) => ({ ...d, ...patch }));
  const dirty = !!config && JSON.stringify(toInternalPatch(draft)) !== JSON.stringify(toInternalPatch(config));
  const acp = draft.mode === "acp";
  const cloud = draft.mode === "cloud";
  const acpPreset = draft.acpPreset ?? "claude-acp";
  const pickerPreset: AcpPreset | undefined = draft.mode === "codex" ? "codex-acp" : acp ? acpPreset : undefined;
  const acpModels = useAcpModels(pickerPreset, acp ? draft.acpCommand : undefined, acp ? draft.acpArgs : undefined, !cloud);
  const provider = draft.provider ?? "openai";
  const acpArgsError = acp && acpPreset === "custom" ? parseAcpArgsDraft(acpArgsText).error : undefined;
  const efforts = effortsForModel(cloud ? provider : "acp", cloud ? undefined : acpModels.result, draft.effort, draft.model);
  const fallbackNote = available && effective && effective !== draft.mode
    ? `${INTERNAL_MODES.find((m) => m.value === draft.mode)?.title} is not available on this pod; Helm currently uses ${INTERNAL_MODES.find((m) => m.value === effective)?.title}.`
    : available && !effective ? "No internal backend is available on this pod yet." : undefined;

  return <section className="card flex flex-col gap-4 p-6" aria-label="Internal model">
    <header className="flex items-start gap-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2"><Sparkles size={14} /></span>
      <div className="flex-1"><h2 className="text-[14px] font-semibold">Internal model</h2>
        <p className="text-sm text-fg-3">The model Helm uses for its own background work (memory, habit learning, authorization judging, Studio suggestions). It never sees tools.</p></div>
      {config && <Pill tone={effective === config.mode ? "ok" : effective ? "warn" : "bad"}>{internalModelSummary(config)}</Pill>}
      {reload && <button type="button" className="btn btn-ghost h-6 px-2 text-xs" disabled={loading} onClick={reload} aria-label="Refresh availability">
        {loading ? <Spinner size={11} /> : <RefreshCw size={11} />}</button>}
    </header>

    <div className="grid gap-2 md:grid-cols-3" role="radiogroup" aria-label="Internal model backend">
      {INTERNAL_MODES.map(({ value, title, description, icon: Icon }) => {
        const active = draft.mode === value;
        const ok = available?.[value];
        return <button key={value} type="button" role="radio" aria-checked={active}
          onClick={() => { setAcpArgsText(""); setDraft((d) => switchInternalMode(d, value)); }}
          className={cx("flex flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors", active ? "border-line-2 bg-active" : "border-line hover:border-line-2")}>
          <span className="flex items-center gap-2 text-sm font-medium text-fg"><Icon size={13} className="text-fg-3" />{title}
            {available && <span className={cx("text-2xs font-normal", ok ? "text-ok" : "text-fg-3")}>{ok ? "available" : "not set up"}</span>}
            {active && <Check size={12} className="ml-auto text-ok" />}</span>
          <span className="text-xs leading-4 text-fg-3">{description}</span>
        </button>;
      })}
    </div>

    {acp && <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="ACP harness">
      {acpPresetEntries.map(([id, item]) => {
        const selected = acpPreset === id;
        return <button key={id} type="button" role="radio" aria-checked={selected}
          onClick={() => { setAcpArgsText(""); update({ acpPreset: id, acpCommand: undefined, acpArgs: undefined, model: ACP_DEFAULT_MODEL }); }}
          className={cx("flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors", selected ? "border-line-2 bg-active" : "border-line bg-surface hover:border-line-2")}>
          <Cpu size={14} className={selected ? "text-fg" : "text-fg-3"} />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{item.label}</span>
          {selected && <Check size={13} className="shrink-0 text-fg" />}
        </button>;
      })}
      <button type="button" role="radio" aria-checked={acpPreset === "custom"} onClick={() => update({ acpPreset: "custom" })}
        className={cx("flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors", acpPreset === "custom" ? "border-line-2 bg-active" : "border-dashed border-line hover:border-line-2")}>
        <Terminal size={14} className="text-fg-3" /><span className="text-sm font-medium text-fg">Custom command</span>
        {acpPreset === "custom" && <Check size={13} className="ml-auto shrink-0 text-fg" />}
      </button>
    </div>}
    {acp && acpPreset === "custom" && <div className="grid gap-3 md:grid-cols-2">
      <label className="label">Command<input className="field font-mono text-sm" value={draft.acpCommand ?? ""} required
        onChange={(e) => update({ acpCommand: e.target.value || undefined })} placeholder="/path/to/acp-agent" /></label>
      <label className="label">Arguments<input className={cx("field font-mono text-sm", acpArgsError && "border-bad")} value={acpArgsText} spellCheck={false}
        aria-invalid={!!acpArgsError} onChange={(e) => {
          setAcpArgsText(e.target.value);
          const parsed = parseAcpArgsDraft(e.target.value);
          if (!parsed.error) update({ acpArgs: parsed.args });
        }} placeholder="--acp" />
        {acpArgsError && <span className="text-xs font-normal text-bad">{acpArgsError}</span>}</label>
    </div>}

    <div className="grid gap-3 md:grid-cols-3">
      {cloud && <label className="label">Provider<select className="field" value={provider} onChange={(e) => {
        const next = e.target.value as InternalCloudProvider;
        update({ provider: next, model: INTERNAL_CLOUD_DEFAULT_MODELS[next], ...(next === "openai-compatible" ? {} : { baseUrl: undefined }) });
      }}>
        {(Object.keys(CLOUD_PROVIDER_LABELS) as InternalCloudProvider[]).map((p) => <option key={p} value={p}>{CLOUD_PROVIDER_LABELS[p]} ({INTERNAL_CLOUD_DEFAULT_MODELS[p]})</option>)}
      </select></label>}
      <ModelPicker key={`${draft.mode}:${cloud ? provider : pickerPreset}`} provider={cloud ? provider : "acp"} value={draft.model} required
        acp={cloud ? undefined : acpModels} placeholder={cloud ? INTERNAL_CLOUD_DEFAULT_MODELS[provider] : draft.mode === "codex" ? INTERNAL_MODEL_DEFAULT_CODEX_MODEL : undefined}
        onChange={(model) => update({ model: !cloud && !model.trim() ? (draft.mode === "codex" ? INTERNAL_MODEL_DEFAULT_CODEX_MODEL : ACP_DEFAULT_MODEL) : model })} />
      <label className="label">Effort<select className="field" value={draft.effort ?? ""} onChange={(e) => update({ effort: (e.target.value || undefined) as Effort | undefined })}>
        <option value="">Backend default</option>
        {efforts.map((item) => <option key={item} value={item}>{effortLabel(item)}</option>)}</select></label>
      {cloud && <label className="label">Credential<input className="field font-mono text-sm" spellCheck={false} value={draft.apiKeyEnvOrRef ?? ""}
        onChange={(e) => update({ apiKeyEnvOrRef: e.target.value || undefined })} placeholder={credentialHint(provider) || "env:VAR or secret:name"} /></label>}
      {cloud && <label className="label">Base URL<input className="field font-mono text-sm" type="url" value={draft.baseUrl ?? ""} required={provider === "openai-compatible"}
        onChange={(e) => update({ baseUrl: e.target.value || undefined })} placeholder={provider === "openai-compatible" ? "https://proxy.example/v1" : "provider default"} /></label>}
    </div>

    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <Toggle checked={draft.fast} onChange={(fast) => update({ fast })} label="Fast / priority tier" />
      <Toggle checked={draft.fallback} onChange={(fallback) => update({ fallback })} label="Fall back when unavailable"
        description="Use another backend on this pod when this one is not set up (e.g. Codex is not installed)." />
    </div>
    {fallbackNote && <p className="text-xs text-warn">{fallbackNote}</p>}

    <div className="flex items-center justify-end gap-3">
      {dirty && <span className="text-xs text-warn">Unsaved changes</span>}
      <button className="btn btn-primary" disabled={save.busy || !dirty || !!acpArgsError || (cloud && provider === "openai-compatible" && !draft.baseUrl)}
        onClick={() => void save.run(async () => {
          const saved = await useInternalModelStore.getState().save(toInternalPatch(draft));
          notify(`Internal model: ${internalModelSummary(saved)}`);
        })}>{save.busy && <Spinner size={12} />} Save</button>
    </div>
  </section>;
}
