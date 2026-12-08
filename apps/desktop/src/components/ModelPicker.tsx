import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { List, RefreshCw } from "lucide-react";
import {
  ACP_DEFAULT_MODEL, DIRECT_PROVIDER_MODELS, PROVIDER_SUPPORTED_EFFORTS, ReasoningEffort,
  type AcpModelOption, type AcpModelsResult, type AcpPreset, type DirectModelProvider,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, Spinner } from "./ui";
import { errorText, useHelmStore } from "../store/useHelmStore";

/** Anything that takes a model id: a direct / decision-model API provider, or a local ACP harness. */
export type PickerProvider = DirectModelProvider | "acp";

export interface AcpModelsState {
  result?: AcpModelsResult;
  loading: boolean;
  error?: string;
  /** Re-probe the harness (`acp.models` with `refresh: true`). */
  refresh: () => void;
}

/** Last result per harness launch, so reopening a form shows models instantly while the pod's cache answers. */
const lastResults = new Map<string, AcpModelsResult>();
const launchKey = (preset: AcpPreset, command?: string, args?: string[]) => JSON.stringify([preset, command ?? null, args ?? null]);

/** Seed the per-launch result cache (tests, or results fetched elsewhere). */
export function primeAcpModels(result: AcpModelsResult, command?: string, args?: string[]): void {
  lastResults.set(launchKey(result.preset, command, args?.length ? args : undefined), result);
}

/**
 * Models + efforts a local ACP harness offers on the connected pod (`acp.models`,
 * cached there for 10 minutes). Disabled for a custom harness with no command yet.
 */
export function useAcpModels(preset: AcpPreset | undefined, command?: string, args?: string[], enabled = true): AcpModelsState {
  const { mode, callSystem } = useHelmStore(useShallow((state) => ({ mode: state.mode, callSystem: state.callSystem })));
  // Cached results show whenever the harness is known; probing needs a live pod.
  const usable = enabled && !!preset && (preset !== "custom" || !!command);
  const active = usable && mode === "live";
  const key = preset ? launchKey(preset, command, args?.length ? args : undefined) : "";
  const [state, setState] = useState<{ key: string; result?: AcpModelsResult; loading: boolean; error?: string }>(() => ({ key, loading: false, result: lastResults.get(key) }));
  const load = useCallback(async (refresh: boolean, signal?: AbortSignal) => {
    if (!active || !preset) return;
    setState((prev) => ({ key, result: prev.key === key ? prev.result : lastResults.get(key), loading: true }));
    try {
      const result = await callSystem("acp.models", {
        preset, ...(command ? { command } : {}), ...(args?.length ? { args } : {}), ...(refresh ? { refresh: true } : {}),
      }, signal);
      if (signal?.aborted) return;
      lastResults.set(key, result);
      setState({ key, result, loading: false });
    } catch (reason) {
      if (!signal?.aborted) setState((prev) => ({ key, result: prev.key === key ? prev.result : undefined, loading: false, error: errorText(reason) }));
    }
  }, [active, preset, command, args, key, callSystem]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [active, key]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = state.key === key ? state : { key, loading: false, result: lastResults.get(key) };
  return {
    result: usable ? current.result ?? lastResults.get(key) : undefined,
    loading: active && current.loading,
    ...(active && current.error ? { error: current.error } : {}),
    refresh: () => void load(true),
  };
}

/**
 * Reasoning efforts to offer for a provider / ACP harness (and model, when the
 * harness narrows per model). Always keeps `currentEffort` so editing never
 * silently drops a saved value. Unknown ACP support offers every level.
 */
export function effortsForModel(
  provider: PickerProvider, acpModels: AcpModelsResult | undefined, currentEffort?: ReasoningEffort | null, modelId?: string,
): ReasoningEffort[] {
  let base: readonly ReasoningEffort[];
  if (provider === "acp") {
    const perModel = modelId ? acpModels?.models.find((m) => m.id === modelId)?.efforts : undefined;
    base = perModel?.length ? perModel : acpModels?.efforts.length ? acpModels.efforts : ReasoningEffort.options;
  } else {
    base = PROVIDER_SUPPORTED_EFFORTS[provider] ?? ReasoningEffort.options;
  }
  const set = new Set<ReasoningEffort>(base);
  if (currentEffort) set.add(currentEffort);
  return ReasoningEffort.options.filter((e) => set.has(e));
}

/** Selectable models for a provider (ACP: what the harness reported). */
export function modelOptions(provider: PickerProvider, acpModels?: AcpModelsResult): readonly AcpModelOption[] {
  return provider === "acp" ? acpModels?.models ?? [] : DIRECT_PROVIDER_MODELS[provider] ?? [];
}

/** "Harness default" or "Harness default (Gemini 4 Neon)" when the harness reported its default. */
export function harnessDefaultLabel(acpModels?: AcpModelsResult): string {
  const id = acpModels?.defaultModelId;
  if (!id) return "Harness default";
  return `Harness default (${acpModels?.models.find((m) => m.id === id)?.name ?? id})`;
}

export const isAcpDefaultModel = (value: string | undefined): boolean => !value || value === ACP_DEFAULT_MODEL;

const CUSTOM = "__custom__";

export interface ModelPickerProps {
  provider: PickerProvider;
  value: string;
  onChange: (value: string) => void;
  /** Form field name: the value is mirrored into a hidden input for FormData-driven forms. */
  name?: string;
  label?: ReactNode;
  required?: boolean;
  /** `useAcpModels` state, for ACP harnesses. */
  acp?: AcpModelsState;
  placeholder?: string;
  className?: string;
}

/**
 * Model dropdown with a "Custom model…" escape hatch. ACP harnesses list
 * "Harness default" plus what `acp.models` reported; API providers list the
 * curated catalog. A saved id that isn't listed is never dropped: ACP keeps it
 * as a "(custom)" option, API providers open the custom input pre-filled.
 */
export function ModelPicker({ provider, value, onChange, name, label = "Model", required, acp, placeholder, className }: ModelPickerProps) {
  const isAcp = provider === "acp";
  const options = modelOptions(provider, acp?.result);
  const known = useMemo(() => new Set(options.map((o) => o.id)), [options]);
  const unknownSaved = !!value && !(isAcp && isAcpDefaultModel(value)) && !known.has(value);
  // API catalogs are static: open the text input for an unknown saved id or an empty catalog (openai-compatible).
  const [custom, setCustom] = useState(() => !isAcp && (options.length === 0 || unknownSaved));
  const hasList = isAcp || options.length > 0;
  const textMode = custom || !hasList;

  const chooseFromList = () => {
    setCustom(false);
    if (!known.has(value)) onChange(isAcp ? ACP_DEFAULT_MODEL : options[0]?.id ?? "");
  };
  const selectValue = isAcp && isAcpDefaultModel(value) ? ACP_DEFAULT_MODEL : value;

  const tools = <>
    {isAcp && acp?.loading && <Spinner size={11} />}
    {isAcp && acp && <button type="button" className="ml-auto grid size-5 place-items-center rounded text-fg-3 hover:bg-hover hover:text-fg-2 disabled:opacity-50"
      aria-label="Refresh models" title="Re-detect the harness’s models" disabled={acp.loading} onClick={acp.refresh}><RefreshCw size={11} /></button>}
  </>;

  return <div className={cx("label", className)}>
    <span className="flex min-h-5 items-center gap-1.5">{label}{tools}</span>
    {name && <input type="hidden" name={name} value={isAcp && isAcpDefaultModel(value) ? "" : value} />}
    {textMode
      ? <div className="flex gap-1.5">
        <input className="field min-w-0 flex-1 font-mono text-sm" aria-label="Custom model id" value={isAcp && value === ACP_DEFAULT_MODEL ? "" : value}
          required={required && !isAcp} spellCheck={false}
          placeholder={placeholder ?? (isAcp ? "Harness default" : "model-id")} onChange={(e) => onChange(e.target.value)} />
        {hasList && <button type="button" className="btn h-8 shrink-0 px-2 text-xs" onClick={chooseFromList}><List size={11} /> Choose from list</button>}
      </div>
      : <select className="field" aria-label="Model" value={selectValue} required={required} onChange={(e) => {
        if (e.target.value === CUSTOM) {
          setCustom(true);
          if (!unknownSaved) onChange(isAcp ? ACP_DEFAULT_MODEL : "");
        } else onChange(e.target.value);
      }}>
        {isAcp && <option value={ACP_DEFAULT_MODEL}>{harnessDefaultLabel(acp?.result)}</option>}
        {!isAcp && !value && <option value="" disabled>Choose a model…</option>}
        {options.map((o) => <option key={o.id} value={o.id} title={o.description}>{o.name === o.id ? o.id : `${o.name} · ${o.id}`}</option>)}
        {unknownSaved && <option value={value}>{value} (custom)</option>}
        <option value={CUSTOM}>Custom model…</option>
      </select>}
    {isAcp && acp?.result?.note && <span className="text-2xs font-normal text-fg-3">{acp.result.note}</span>}
    {isAcp && acp?.error && !acp.result && <span className="text-2xs font-normal text-fg-3">Couldn’t list models ({acp.error}).</span>}
  </div>;
}
