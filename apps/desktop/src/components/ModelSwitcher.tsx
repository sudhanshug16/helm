import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, KeyRound, RefreshCw, Terminal } from "lucide-react";
import {
  ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_MODEL, ACP_PRESETS, DIRECT_PROVIDER_MODELS,
  ModelConfig, ModelProvider, type AcpPreset, type AgentRole, type AgentRoleTemplate, type ReasoningEffort,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { effortLabel, providerLabels, useAcpHarnesses } from "./AgentForm";
import { useAiReadiness } from "./ConnectAiCard";
import { effortsForModel, harnessDefaultLabel, isAcpDefaultModel, useAcpModels } from "./ModelPicker";
import { cx, Segmented, Spinner, useAction } from "./ui";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

type DirectProvider = Exclude<ModelProvider, "acp">;
const directProviders = ModelProvider.options.filter((item): item is DirectProvider => item !== "acp");
const presetIds = Object.keys(ACP_PRESETS) as Exclude<AcpPreset, "custom">[];

const shortHarnessName = (config: ModelConfig): string => {
  if (config.acpPreset && config.acpPreset !== "custom") return ACP_PRESETS[config.acpPreset].label.replace(/\s*\(ACP\)$/i, "");
  return config.acpCommand?.split("/").filter(Boolean).at(-1) ?? "ACP";
};

/** Compact label for the inline composer model switcher button. */
export function modelTriggerLabel(config: ModelConfig): string {
  const base = config.provider === "acp"
    ? (config.model && config.model !== ACP_DEFAULT_MODEL ? `${shortHarnessName(config)} · ${config.model}` : shortHarnessName(config))
    : `${providerLabels[config.provider]} · ${config.model}`;
  return config.effort ? `${base} · ${effortLabel(config.effort)}` : base;
}

/**
 * Build the updated `AgentRoleTemplate` when switching an agent's model, harness, provider, or effort.
 * Keeps working directory on ACP switches, drops stale custom launch overrides when changing harnesses,
 * and adds ACP default tools when moving an API agent onto an ACP harness.
 */
export function buildSwitchedRoleTemplate(role: AgentRole, nextModel: ModelConfig): AgentRoleTemplate {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = role;
  const current = role.modelConfig;
  const parsed = ModelConfig.parse(nextModel);

  let podOverrides = rest.podOverrides;
  if (podOverrides && (parsed.provider !== "acp" || current.provider !== "acp" || parsed.acpPreset !== current.acpPreset)) {
    const cleaned = Object.fromEntries(
      Object.entries(podOverrides)
        .map(([podId, entry]) => [podId, entry.acpCwd ? { acpCwd: entry.acpCwd } : undefined] as const)
        .filter((entry): entry is [string, { acpCwd: string }] => !!entry[1]),
    );
    podOverrides = Object.keys(cleaned).length ? cleaned : undefined;
  }

  let allowedTools = rest.allowedTools;
  if (parsed.provider === "acp" && current.provider !== "acp") {
    allowedTools = [...rest.allowedTools, ...ACP_DEFAULT_ALLOWED_TOOLS.filter((item) => !rest.allowedTools.includes(item))];
  }

  return {
    ...rest,
    modelConfig: parsed,
    podOverrides,
    allowedTools,
  };
}

/** The model that answers in place of the saved one, because the person's company has only another vendor. */
function useStandIn(role: AgentRole, open: boolean): ModelConfig | undefined {
  const callSystem = useHelmStore((state) => state.callSystem);
  const [found, setFound] = useState<{ saved: ModelConfig; model: ModelConfig }>();
  const { id, modelConfig: saved } = role;
  useEffect(() => {
    if (saved.provider === "acp") return;
    let left = false;
    callSystem("agents.stand_in", { id }).then(({ model }) => { if (!left) setFound(model ? { saved, model } : undefined); }, () => undefined);
    return () => { left = true; };
  }, [callSystem, id, saved, open]);
  return found?.saved === saved ? found.model : undefined;
}

/**
 * Inline model, harness, and reasoning-effort switcher for any agent composer.
 * Clicking a model or effort saves directly to the agent (`agents.upsert`) so you can
 * change models mid-conversation without opening the full Edit Agent modal.
 */
export function ModelSwitcher({ role, compact = false, disabled = false, defaultOpen = false }: {
  role: AgentRole;
  compact?: boolean;
  disabled?: boolean;
  defaultOpen?: boolean;
}) {
  const { call, notify } = useHelmStore(useShallow((state) => ({ call: state.call, notify: state.notify })));
  const [open, setOpen] = useState(defaultOpen);
  const standIn = useStandIn(role, open);
  const root = useRef<HTMLDivElement>(null);
  const saving = useAction();

  const current = role.modelConfig;
  const currentIsAcp = current.provider === "acp";
  const defaultPreset: Exclude<AcpPreset, "custom"> = presetIds[0]!;
  const currentPreset: AcpPreset = currentIsAcp ? (current.acpPreset ?? (current.acpCommand ? "custom" : defaultPreset)) : defaultPreset;

  const [runtime, setRuntime] = useState<"acp" | "api">(() => currentIsAcp ? "acp" : "api");
  const [preset, setPreset] = useState<AcpPreset>(currentPreset);
  const [apiProvider, setApiProvider] = useState<DirectProvider>(() => current.provider === "acp" ? "anthropic" : current.provider);
  const [customModel, setCustomModel] = useState("");
  const [baseUrl, setBaseUrl] = useState(() => current.provider !== "acp" ? current.baseUrl ?? "" : "");

  // Sync viewed tab/harness whenever the popover opens or the underlying role changes externally.
  useEffect(() => {
    if (!open) return;
    const cfg = role.modelConfig;
    setRuntime(cfg.provider === "acp" ? "acp" : "api");
    setPreset(cfg.provider === "acp" ? (cfg.acpPreset ?? (cfg.acpCommand ? "custom" : defaultPreset)) : defaultPreset);
    setApiProvider(cfg.provider === "acp" ? "anthropic" : cfg.provider);
    setBaseUrl(cfg.provider !== "acp" ? cfg.baseUrl ?? "" : "");
    setCustomModel("");
  }, [open, role.id, role.updatedAt, role.modelConfig, defaultPreset]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const harnesses = useAcpHarnesses(open);
  const { readiness } = useAiReadiness(true);
  const noAiReady = Boolean(readiness && !readiness.ready);
  const configuredApiProviders = useMemo(
    () => new Set((readiness?.apiProviders ?? []).filter((item) => item.configured).map((item) => item.provider)),
    [readiness],
  );
  const samePresetLaunch = currentIsAcp && currentPreset === preset ? current : undefined;
  const acpModels = useAcpModels(
    preset,
    samePresetLaunch?.acpCommand,
    samePresetLaunch?.acpArgs,
    open && runtime === "acp",
  );

  const orderedPresets = useMemo(() => {
    const infoByPreset = new Map((harnesses.agents ?? []).map((agent) => [agent.preset, agent]));
    const base = [...presetIds].sort((a, b) => {
      const ia = infoByPreset.get(a);
      const ib = infoByPreset.get(b);
      return Number(!!ib?.installed) - Number(!!ia?.installed) || Number(!!ib?.available) - Number(!!ia?.available);
    });
    const list: AcpPreset[] = currentIsAcp && currentPreset === "custom" ? [...base, "custom"] : base;
    return list.map((id) => ({
      id,
      label: id === "custom" ? (current.acpCommand?.split("/").filter(Boolean).at(-1) ?? "Custom") : ACP_PRESETS[id].label.replace(/\s*\(ACP\)$/i, ""),
      installed: id === "custom" ? true : !!infoByPreset.get(id)?.installed,
    }));
  }, [harnesses.agents, currentIsAcp, currentPreset, current.acpCommand]);

  const applyConfig = (next: ModelConfig, close = true) => {
    void saving.run(async () => {
      try {
        const template = buildSwitchedRoleTemplate(role, next);
        const { role: updated } = await call("agents.upsert", { id: role.id, role: template });
        useHelmStore.setState((state) => ({ roles: upsert(state.roles, updated) }));
        if (close) setOpen(false);
      } catch (error) {
        notify(errorText(error));
      }
    });
  };

  const buildAcpConfig = (modelId: string, effort: ReasoningEffort | undefined = current.effort): ModelConfig => {
    const keepLaunch = currentIsAcp && currentPreset === preset;
    return {
      provider: "acp",
      model: modelId.trim() || ACP_DEFAULT_MODEL,
      effort,
      acpPreset: preset,
      acpCommand: keepLaunch ? current.acpCommand : undefined,
      acpArgs: keepLaunch ? current.acpArgs : undefined,
      acpCwd: currentIsAcp ? current.acpCwd : undefined,
    };
  };

  const buildApiConfig = (modelId: string, effort: ReasoningEffort | undefined = current.effort): ModelConfig => {
    const sameApi = !currentIsAcp && current.provider === apiProvider;
    const url = apiProvider === "openai-compatible" ? baseUrl.trim() : sameApi ? current.baseUrl : undefined;
    return {
      provider: apiProvider,
      model: modelId.trim(),
      effort,
      baseUrl: url || undefined,
      // This view does not show the key, so a new address does not get the old one's.
      apiKeyEnvOrRef: sameApi && url === current.baseUrl ? current.apiKeyEnvOrRef : undefined,
    };
  };

  const pickAcpModel = (modelId: string) => applyConfig(buildAcpConfig(modelId));

  const pickApiModel = (modelId: string) => {
    if (!modelId.trim()) return;
    if (apiProvider === "openai-compatible" && !baseUrl.trim()) {
      notify("Enter a Base URL for OpenAI-compatible providers.");
      return;
    }
    applyConfig(buildApiConfig(modelId));
  };

  const pickModel = runtime === "acp" ? pickAcpModel : pickApiModel;

  const pickEffort = (nextEffort?: ReasoningEffort) => {
    if (runtime === "acp") {
      const modelId = currentIsAcp && currentPreset === preset ? current.model : ACP_DEFAULT_MODEL;
      applyConfig(buildAcpConfig(modelId, nextEffort), false);
    } else {
      const fallbackModel = DIRECT_PROVIDER_MODELS[apiProvider][0]?.id ?? "";
      const modelId = (!currentIsAcp && current.provider === apiProvider ? current.model : "") || customModel.trim() || fallbackModel;
      if (!modelId) return;
      if (apiProvider === "openai-compatible" && !baseUrl.trim()) {
        notify("Enter a Base URL for OpenAI-compatible providers.");
        return;
      }
      applyConfig(buildApiConfig(modelId, nextEffort), false);
    }
  };

  const viewedAcpModels = acpModels.result?.models ?? [];
  const activeAcpModel = currentIsAcp && currentPreset === preset ? current.model : undefined;
  const unknownAcpSaved = !!activeAcpModel && !isAcpDefaultModel(activeAcpModel) && !viewedAcpModels.some((m) => m.id === activeAcpModel);
  const viewedApiModels = DIRECT_PROVIDER_MODELS[apiProvider] ?? [];
  const activeApiModel = !currentIsAcp && current.provider === apiProvider ? current.model : undefined;
  const activeModelForEffort = runtime === "acp"
    ? (activeAcpModel && !isAcpDefaultModel(activeAcpModel) ? activeAcpModel : acpModels.result?.defaultModelId)
    : activeApiModel;
  const efforts = effortsForModel(runtime === "acp" ? "acp" : apiProvider, runtime === "acp" ? acpModels.result : undefined, current.effort, activeModelForEffort);
  const showingCurrentTarget = runtime === "acp" ? (currentIsAcp && currentPreset === preset) : (!currentIsAcp && current.provider === apiProvider);

  return <div ref={root} className="relative flex min-w-0" data-model-switcher>
    <button type="button" disabled={disabled || saving.busy} aria-haspopup="dialog" aria-expanded={open}
      aria-label={noAiReady ? "No AI connected" : `Switch model (${modelTriggerLabel(standIn ?? current)})`}
      title={noAiReady ? "No AI connected yet — connect an AI or pick one" : `${modelTriggerLabel(standIn ?? current)}${standIn ? `, in place of ${modelTriggerLabel(current)}` : ""}\nClick to switch model, harness, or reasoning effort`}
      onClick={() => setOpen((value) => !value)}
      className={cx(
        "inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors hover:bg-hover hover:text-fg disabled:opacity-50",
        noAiReady ? "text-warn" : "text-fg-2",
        compact ? "max-w-[175px]" : "max-w-[260px]",
        open && "bg-hover text-fg",
      )}>
      {saving.busy ? <Spinner size={11} className="shrink-0" /> : noAiReady ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warn" /> : null}
      <span className="truncate">{noAiReady ? "No AI connected" : modelTriggerLabel(standIn ?? current)}</span>
      <ChevronDown size={11} className={cx("shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
    </button>

    {open && <div role="dialog" aria-label={`Switch model for ${role.name}`}
      className={cx(
        "absolute right-0 bottom-full z-40 mb-2 flex flex-col gap-2.5 rounded-xl border border-line-2 bg-raised p-3 shadow-pop animate-pop-in",
        compact ? "w-[288px]" : "w-[336px]",
      )}>
      {standIn && <p role="status" className="text-2xs text-fg-2">{modelTriggerLabel(standIn)} answers for now: nothing here can use {modelTriggerLabel(current)}, the saved model. Pick one yourself to keep it.</p>}
      <div className="flex items-center gap-2">
        <Segmented label="Runtime" size="sm" value={runtime} onChange={setRuntime} options={[
          { value: "acp", label: <><Terminal size={11} /> ACP</> },
          { value: "api", label: <><KeyRound size={11} /> API</> },
        ]} />
        {runtime === "acp" && <button type="button" className="icon-btn ml-auto size-6" disabled={acpModels.loading}
          aria-label="Refresh models" title="Re-detect this harness’s models" onClick={acpModels.refresh}>
          {acpModels.loading ? <Spinner size={11} /> : <RefreshCw size={11} />}
        </button>}
      </div>

      {runtime === "acp" ? <>
        <div className="flex flex-wrap gap-1" role="group" aria-label="ACP harness">
          {orderedPresets.map((item) => {
            const selected = item.id === preset;
            return <button key={item.id} type="button" aria-pressed={selected} onClick={() => setPreset(item.id)}
              className={cx("inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-2xs transition-colors",
                selected ? "border-line-2 bg-active font-medium text-fg" : "border-line bg-surface text-fg-3 hover:border-line-2 hover:text-fg-2")}>
              {item.installed && <span aria-hidden className="size-1.5 rounded-full bg-ok" />}
              {item.label}
            </button>;
          })}
        </div>

        <div className="flex max-h-[210px] flex-col gap-0.5 overflow-y-auto pr-0.5" role="listbox" aria-label="ACP models">
          <button type="button" role="option" aria-selected={!!activeAcpModel && isAcpDefaultModel(activeAcpModel)}
            disabled={saving.busy} onClick={() => pickAcpModel(ACP_DEFAULT_MODEL)}
            className={cx("flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-hover",
              activeAcpModel && isAcpDefaultModel(activeAcpModel) ? "bg-active text-fg" : "text-fg-2")}>
            <span className="min-w-0 flex-1 truncate">{harnessDefaultLabel(acpModels.result)}</span>
            {activeAcpModel && isAcpDefaultModel(activeAcpModel) && <Check size={12} className="shrink-0 text-fg" />}
          </button>
          {viewedAcpModels.map((option) => <ModelOptionRow key={option.id} id={option.id} name={option.name} title={option.description ?? option.id}
            selected={activeAcpModel === option.id} disabled={saving.busy} onPick={pickAcpModel} />)}
          {unknownAcpSaved && activeAcpModel && <button type="button" role="option" aria-selected disabled={saving.busy}
            onClick={() => pickAcpModel(activeAcpModel)}
            className="flex items-center gap-2 rounded-lg bg-active px-2 py-1.5 text-left text-xs text-fg">
            <span className="min-w-0 flex-1 truncate font-mono">{activeAcpModel} <span className="font-sans text-2xs text-fg-3">(custom)</span></span>
            <Check size={12} className="shrink-0 text-fg" />
          </button>}
          {acpModels.loading && !viewedAcpModels.length && <p className="px-2 py-1 text-2xs text-fg-3">Detecting models…</p>}
          {acpModels.error && !acpModels.result && <p className="px-2 py-1 text-2xs text-fg-3">Couldn’t list models ({acpModels.error}).</p>}
        </div>
      </> : <>
        <div className="flex flex-wrap gap-1" role="group" aria-label="API provider">
          {directProviders.map((item) => {
            const selected = item === apiProvider;
            const ready = item !== "openai-compatible" && configuredApiProviders.has(item);
            return <button key={item} type="button" aria-pressed={selected} onClick={() => setApiProvider(item)}
              className={cx("inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-2xs transition-colors",
                selected ? "border-line-2 bg-active font-medium text-fg" : "border-line bg-surface text-fg-3 hover:border-line-2 hover:text-fg-2")}>
              {ready && <span aria-hidden className="size-1.5 rounded-full bg-ok" />}
              {item === "openai-compatible" ? "OpenAI-compat" : providerLabels[item]}
            </button>;
          })}
        </div>

        {apiProvider === "openai-compatible" && <input className="field h-7 font-mono text-xs" type="url" value={baseUrl}
          aria-label="Base URL" placeholder="https://proxy.example/v1" onChange={(event) => setBaseUrl(event.target.value)} />}

        {viewedApiModels.length > 0 && <div className="flex max-h-[190px] flex-col gap-0.5 overflow-y-auto pr-0.5" role="listbox" aria-label="API models">
          {viewedApiModels.map((option) => <ModelOptionRow key={option.id} id={option.id} name={option.name} title={option.id}
            selected={activeApiModel === option.id} disabled={saving.busy} onPick={pickApiModel} />)}
        </div>}
      </>}

      <div className="flex items-center gap-1.5">
        <input className="field h-7 min-w-0 flex-1 font-mono text-xs" value={customModel}
          aria-label="Custom model id" placeholder="Custom model id…" spellCheck={false}
          onChange={(event) => setCustomModel(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && customModel.trim()) { event.preventDefault(); pickModel(customModel); }
          }} />
        {customModel.trim() && <button type="button" className="btn btn-primary h-7 px-2 text-2xs" disabled={saving.busy}
          onClick={() => pickModel(customModel)}>Use</button>}
      </div>

      <div className="flex flex-col gap-1 border-t border-line pt-2">
        <span className="text-2xs text-fg-3">Reasoning effort</span>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Reasoning effort">
          <button type="button" aria-pressed={showingCurrentTarget && !current.effort} disabled={saving.busy}
            onClick={() => pickEffort(undefined)}
            className={cx("h-6 rounded-md border px-2 text-2xs transition-colors",
              showingCurrentTarget && !current.effort ? "border-line-2 bg-active font-medium text-fg" : "border-line bg-surface text-fg-3 hover:border-line-2 hover:text-fg-2")}>
            Default
          </button>
          {efforts.map((level) => {
            const selected = showingCurrentTarget && current.effort === level;
            return <button key={level} type="button" aria-pressed={selected} disabled={saving.busy}
              onClick={() => pickEffort(level)}
              className={cx("h-6 rounded-md border px-2 text-2xs transition-colors",
                selected ? "border-line-2 bg-active font-medium text-fg" : "border-line bg-surface text-fg-3 hover:border-line-2 hover:text-fg-2")}>
              {effortLabel(level)}
            </button>;
          })}
        </div>
      </div>
    </div>}
  </div>;
}

function ModelOptionRow({ id, name, title, selected, disabled, onPick }: {
  id: string; name: string; title: string; selected: boolean; disabled: boolean; onPick: (id: string) => void;
}) {
  return <button type="button" role="option" aria-selected={selected} disabled={disabled} title={title} onClick={() => onPick(id)}
    className={cx("flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-hover",
      selected ? "bg-active text-fg" : "text-fg-2")}>
    <span className="min-w-0 flex-1 truncate">
      <span className="font-medium">{name}</span>
      {name !== id && <span className="ml-1.5 font-mono text-2xs text-fg-3">{id}</span>}
    </span>
    {selected && <Check size={12} className="shrink-0 text-fg" />}
  </button>;
}
