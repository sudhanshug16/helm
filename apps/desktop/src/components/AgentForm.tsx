import { useCallback, useEffect, useState } from "react";
import { Check, Cpu, KeyRound, RefreshCw, Terminal } from "lucide-react";
import {
  ACP_DEFAULT_MODEL, ALL_MCP_SERVERS, ACP_PRESETS, AcpPreset, AgentKind, DIRECT_PROVIDER_MODELS, helmAgentTemplate, ModelProvider,
  ReasoningEffort, type AcpAgentInfo, type AgentRole, type AgentRoleTemplate, type McpServerConfig, type ModelConfig,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, Modal, Segmented, Spinner, useAction, type Tone } from "./ui";
import { effortsForModel, ModelPicker, useAcpModels } from "./ModelPicker";
import { textLabel } from "../lib/presentation";
import { allowsAllMcpServers, setAllMcpServers, toggleMcpServer } from "../lib/mcp-access";
import { joinArgs, splitArgs } from "../lib/shell-args";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

export const providerLabels: Record<ModelProvider, string> = {
  acp: "ACP harness",
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  "openai-compatible": "OpenAI-compatible",
};

const apiProviders = ModelProvider.options.filter((item) => item !== "acp");

export function modelSummary(config: ModelConfig): string {
  if (config.provider !== "acp") return `${providerLabels[config.provider]} · ${config.model}`;
  const harness = config.acpPreset && config.acpPreset !== "custom" ? ACP_PRESETS[config.acpPreset].label : config.acpCommand ?? "ACP";
  return config.model && config.model !== ACP_DEFAULT_MODEL ? `${harness} · ${config.model}` : harness;
}

export function harnessStatus(agent?: AcpAgentInfo): { tone: Tone; text: string } {
  if (!agent) return { tone: "quiet", text: "Unknown" };
  if (agent.installed) return { tone: "ok", text: agent.version ? `Ready · v${agent.version}` : "Ready" };
  if (agent.available) return { tone: "info", text: "Via npx" };
  return { tone: "quiet", text: "Not installed" };
}

/** MCP servers a blank agent starts with: every enabled server (`*`). */
export const BLANK_AGENT_MCP_SERVERS = [ALL_MCP_SERVERS] as const;

/** Reasoning effort option labels (`none` = thinking disabled). */
export const effortLabel = (effort: ReasoningEffort): string => (effort === "none" ? "Disabled" : textLabel(effort));

/** Harnesses detected on the connected pod (`acp.discover`). */
export function useAcpHarnesses(enabled = true) {
  const { mode, callSystem } = useHelmStore(useShallow((state) => ({ mode: state.mode, callSystem: state.callSystem })));
  const [agents, setAgents] = useState<AcpAgentInfo[]>();
  const [error, setError] = useState<string>();
  const load = useCallback(async (refresh = false, signal?: AbortSignal) => {
    try {
      const result = await callSystem("acp.discover", { refresh }, signal);
      if (!signal?.aborted) { setAgents(result.agents); setError(undefined); }
    } catch (reason) {
      if (!signal?.aborted) setError(errorText(reason));
    }
  }, [callSystem]);
  useEffect(() => {
    if (!enabled || mode !== "live") return;
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [enabled, mode, load]);
  return { agents, error, refresh: () => load(true) };
}

const presetEntries = Object.entries(ACP_PRESETS) as [Exclude<AcpPreset, "custom">, (typeof ACP_PRESETS)[keyof typeof ACP_PRESETS]][];

/** Safe wrapper around `splitArgs` so unclosed quotes show an inline error instead of crashing render. */
export function trySplitArgs(raw: string | undefined): { args?: string[]; error?: string } {
  const trimmed = raw?.trim();
  if (!trimmed) return { args: undefined };
  try {
    return { args: splitArgs(trimmed) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Derive a valid lowercase agent handle (`[a-z][a-z0-9-]{1,31}`) from a display name. */
export function slugifyAgentHandle(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[^a-z]+/, "");
  return cleaned.slice(0, 32).replace(/-+$/, "");
}

/** Create or edit an agent role. ACP roles pick a local harness and need no credential. */
export function AgentForm({ role, close, onSaved }: { role?: AgentRole; close: () => void; onSaved?: (role: AgentRole) => void }) {
  // Helm is one agent: a new setup starts from the canonical Helm template (no persona packs).
  const [pack] = useState<AgentRoleTemplate | undefined>(() => role ? undefined : helmAgentTemplate());
  const [runtime, setRuntime] = useState<"acp" | "api">();
  const [providerChoice, setProvider] = useState<ModelProvider>();
  const [presetChoice, setPresetChoice] = useState<AcpPreset>();
  const { agents, error, refresh } = useAcpHarnesses();
  const rescan = useAction();
  const action = useAction();
  const call = useHelmStore((state) => state.call);
  const mcpServers = useHelmStore((state) => state.mcpServers);
  const [mcp, setMcp] = useState<string[]>(() => role ? role.allowedMcpServers : [...(pack?.allowedMcpServers ?? BLANK_AGENT_MCP_SERVERS)]);
  useEffect(() => { void useHelmStore.getState().loadMcpServers().catch(() => {}); }, []);

  const starter = role ?? pack;
  const current = starter?.modelConfig;
  const installed = agents?.find((item) => item.installed);
  const discoveredPreset = installed?.preset ?? agents?.find((item) => item.available)?.preset;
  const defaultToApi = role ? role.modelConfig.provider !== "acp" : !installed;
  const kind = runtime ?? (defaultToApi ? "api" : "acp");
  const acp = kind === "acp";
  const provider = providerChoice ?? (current && current.provider !== "acp" ? current.provider : "anthropic");
  const configuredPreset = current?.acpPreset ?? (current?.acpCommand ? "custom" : undefined);
  const preset = presetChoice ?? configuredPreset ?? (role ? undefined : discoveredPreset) ?? "opencode";
  const spec = preset === "custom" ? undefined : ACP_PRESETS[preset];
  const detected = agents?.find((item) => item.preset === preset);

  // Only prefill API fields for the provider they were saved under; switching provider starts clean.
  const apiConfig = current && current.provider !== "acp" && current.provider === provider ? current : undefined;
  const starterKey = pack?.slug ?? "blank";
  const setPreset = (value: AcpPreset) => {
    setPresetChoice(value);
    setRuntime("acp");
  };

  // Harness launch used to list models: what's typed in Command / Arguments (on blur), else the saved launch for this preset.
  const [launchDraft, setLaunchDraft] = useState<{ preset: AcpPreset; command?: string; args?: string }>();
  const [slugState, setSlugState] = useState<{ key: string; value: string; manual: boolean }>({
    key: starterKey, value: starter?.slug ?? "", manual: !!starter?.slug,
  });
  const slugValue = slugState.key === starterKey ? slugState.value : (starter?.slug ?? "");
  const slugManual = slugState.key === starterKey ? slugState.manual : !!starter?.slug;
  const savedLaunch = current?.provider === "acp" && current.acpPreset === preset ? current : undefined;
  const draftLaunch = launchDraft?.preset === preset ? launchDraft : undefined;
  const probeCommand = draftLaunch ? draftLaunch.command : savedLaunch?.acpCommand;
  const parsedDraftArgs = draftLaunch ? trySplitArgs(draftLaunch.args) : undefined;
  const probeArgs = draftLaunch ? parsedDraftArgs?.args : savedLaunch?.acpArgs;
  const acpArgsError = acp ? parsedDraftArgs?.error : undefined;
  const acpModels = useAcpModels(preset, probeCommand, probeArgs, acp);

  // Model choice, reset whenever the runtime / provider / harness / starter changes.
  const modelKey = acp ? `acp:${preset}:${starterKey}` : `api:${provider}:${starterKey}`;
  const initialModel = acp
    ? current?.provider === "acp" ? current.model : ACP_DEFAULT_MODEL
    : apiConfig?.model ?? DIRECT_PROVIDER_MODELS[provider as Exclude<ModelProvider, "acp">][0]?.id ?? "";
  const [modelDraft, setModelDraft] = useState<{ key: string; value: string }>();
  const model = modelDraft?.key === modelKey ? modelDraft.value : initialModel;
  const efforts = effortsForModel(acp ? "acp" : provider as Exclude<ModelProvider, "acp">, acp ? acpModels.result : undefined, current?.effort, model);

  return <Modal title={role ? `Edit ${role.name}` : "Set up Helm"} description="Choose the model or harness Helm runs on. Specialised know-how lives in Skills." onClose={close} width={640}>
    <form className="flex flex-col gap-5" onSubmit={(e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const get = (field: string) => String(form.get(field) ?? "").trim();
      void action.run(async () => {
        const effort = get("effort") ? ReasoningEffort.parse(get("effort")) : undefined;
        const args = get("acpArgs");
        const modelConfig: ModelConfig = acp
          ? {
            provider: "acp", model: get("model") || ACP_DEFAULT_MODEL, effort, acpPreset: preset,
            acpCommand: get("acpCommand") || undefined, acpArgs: args ? splitArgs(args) : undefined, acpCwd: get("acpCwd") || undefined,
          }
          : {
            provider, model: get("model"), baseUrl: get("baseUrl") || undefined, effort, apiKeyEnvOrRef: get("credential") || undefined,
            temperature: apiConfig?.temperature, maxTokens: apiConfig?.maxTokens,
          };
        // Tool access is decided per call by the authorization judge and Habits, not by role globs:
        // the stored tool / policy fields are carried over untouched.
        const { allowedTools, policyProfile } = starter ?? helmAgentTemplate();
        const template: AgentRoleTemplate = {
          name: get("name"), slug: get("slug"), description: get("description"),
          kind: AgentKind.parse(get("kind")), defaultDomain: starter?.defaultDomain ?? "hybrid", systemInstructions: get("instructions"),
          modelConfig,
          allowedTools, policyProfile,
          allowedMcpServers: mcp, autoArchiveSideChats: starter?.autoArchiveSideChats ?? true, isDefaultPack: starter?.isDefaultPack ?? false,
        };
        const result = await call("agents.upsert", { id: role?.id, role: template });
        useHelmStore.setState((state) => {
          if (role && !state.roles.some((item) => item.id === role.id)) return {};
          return { roles: upsert(state.roles, result.role) };
        });
        onSaved?.(result.role);
        close();
        const { items } = await call("threads.list", { roleId: result.role.id, limit: 100 });
        useHelmStore.setState((state) => ({ threads: items.reduce(upsert, state.threads) }));
      });
    }}>
      <div key={starterKey} className="grid grid-cols-3 gap-3">
        <label className="label">Name<input className="field" name="name" required defaultValue={starter?.name} placeholder="Helm"
          onChange={(e) => {
            if (!role && !slugManual) setSlugState({ key: starterKey, value: slugifyAgentHandle(e.target.value), manual: false });
          }} /></label>
        <label className="label">Handle<div className="relative"><span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3">@</span>
          <input className="field pl-6 font-mono text-sm" name="slug" required pattern="[a-z][a-z0-9\-]{1,31}" value={slugValue}
            onChange={(e) => setSlugState({ key: starterKey, value: e.target.value.toLowerCase(), manual: true })} placeholder="research" /></div></label>
        <label className="label">Lifecycle<select className="field" name="kind" defaultValue={starter?.kind ?? "permanent"}>{AgentKind.options.map((value) => <option key={value} value={value}>{textLabel(value)}</option>)}</select></label>
      </div>

      <section key={`runtime-${starterKey}`} className="flex flex-col gap-3 rounded-xl border border-line bg-field p-4">
        <div className="flex items-center gap-3">
          <p className="text-sm font-medium">Runtime</p>
          <Segmented label="Runtime" size="sm" value={kind} onChange={setRuntime} options={[
            { value: "acp", label: <><Terminal size={11} /> Local harness</> },
            { value: "api", label: <><KeyRound size={11} /> API provider</> },
          ]} />
          {acp && <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-xs" disabled={rescan.busy} onClick={() => void rescan.run(refresh)}>
            {rescan.busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Rescan</button>}
        </div>
        {acp ? <>
          <div className="grid grid-cols-2 gap-2">
            {presetEntries.map(([id, item]) => {
              const found = agents?.find((agent) => agent.preset === id);
              const status = harnessStatus(found);
              const selected = preset === id;
              return <button type="button" key={id} onClick={() => setPreset(id)} aria-pressed={selected}
                className={cx("flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                  selected ? "border-line-2 bg-active" : "border-line bg-surface hover:border-line-2")}>
                <Cpu size={14} className={selected ? "text-fg" : "text-fg-3"} />
                <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{item.label}</span>
                  <span className={cx("block text-2xs", status.tone === "ok" ? "text-ok" : status.tone === "info" ? "text-info" : "text-fg-3")}>
                    {agents ? status.text : error ? "Discovery unavailable" : "Scanning…"}</span></span>
                {selected && <Check size={13} className="text-fg" />}
              </button>;
            })}
            <button type="button" onClick={() => setPreset("custom")} aria-pressed={preset === "custom"}
              className={cx("flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                preset === "custom" ? "border-line-2 bg-active" : "border-dashed border-line hover:border-line-2")}>
              <Terminal size={14} className="text-fg-3" /><span className="text-sm font-medium">Custom command</span>
            </button>
          </div>
          <p className="text-xs text-fg-3">{spec?.description.replaceAll("`", "") ?? "Any binary that speaks the Agent Client Protocol over stdio."} No API key needed — the harness uses its own login.
            {detected && !detected.available && ` ${detected.note ?? "Not found on this pod."}`}</p>
          <div className="grid grid-cols-2 gap-3">
            <label className="label">Command<input className="field font-mono text-sm" key={`cmd-${preset}`} name="acpCommand" required={preset === "custom"}
              onBlur={(e) => setLaunchDraft((d) => ({ preset, command: e.target.value.trim() || undefined, args: d?.preset === preset ? d.args : savedLaunch?.acpArgs && joinArgs(savedLaunch.acpArgs) }))}
              defaultValue={current?.acpPreset === preset ? current?.acpCommand : undefined} placeholder={detected?.path ?? spec?.command ?? "/path/to/acp-agent"} /></label>
            <label className="label">Arguments<input className={cx("field font-mono text-sm", acpArgsError && "border-bad")} key={`args-${preset}`} name="acpArgs"
              aria-invalid={!!acpArgsError}
              onBlur={(e) => setLaunchDraft((d) => ({ preset, command: d?.preset === preset ? d.command : savedLaunch?.acpCommand, args: e.target.value.trim() || undefined }))}
              defaultValue={current?.acpPreset === preset && current?.acpArgs ? joinArgs(current.acpArgs) : undefined} placeholder={spec?.args.length ? joinArgs(spec.args) : "none"}
              title={'Quote arguments with spaces, e.g. --cwd "/Users/me/My Project"'} />
              {acpArgsError && <span role="alert" className="text-2xs font-normal text-bad">{acpArgsError}</span>}</label>
            <label className="label">Working directory<input className="field font-mono text-sm" name="acpCwd" defaultValue={current?.acpCwd} placeholder="Daemon working directory" /></label>
            <ModelPicker key={modelKey} provider="acp" name="model" label="Model" value={model} acp={acpModels}
              onChange={(value) => setModelDraft({ key: modelKey, value })} />
          </div>
        </> : <div className="grid grid-cols-2 gap-3" onChange={() => setRuntime("api")}>
          <label className="label">Provider<select className="field" value={provider} onChange={(e) => setProvider(ModelProvider.parse(e.target.value))}>
            {apiProviders.map((item) => <option key={item} value={item}>{providerLabels[item]}</option>)}</select></label>
          <ModelPicker key={modelKey} provider={provider as Exclude<ModelProvider, "acp">} name="model" required value={model}
            onChange={(value) => setModelDraft({ key: modelKey, value })} />
          <label className="label">Base URL<input key={`${starterKey}-${provider}`} className="field font-mono text-sm" name="baseUrl" type="url" defaultValue={apiConfig?.baseUrl} placeholder="https://proxy.example/v1" required={provider === "openai-compatible"} /></label>
          <label className="label">Credential reference<input key={`${starterKey}-${provider}`} className="field font-mono text-sm" name="credential" defaultValue={apiConfig?.apiKeyEnvOrRef} placeholder="env:API_KEY" /></label>
        </div>}
        <label className="label w-1/2 pr-1.5">Reasoning effort<select className="field" name="effort" defaultValue={current?.effort ?? ""}><option value="">Default</option>
          {efforts.map((item) => <option key={item} value={item}>{effortLabel(item)}</option>)}</select></label>
      </section>

      <section className="flex flex-col gap-2 rounded-xl border border-line bg-field p-4">
        <p className="text-sm font-medium">MCP servers</p>
        <McpServerAccessPicker value={mcp} onChange={setMcp} servers={mcpServers} />
      </section>

      <label key={`description-${starterKey}`} className="label">Description<input className="field" name="description" defaultValue={starter?.description} placeholder="What this agent owns" /></label>
      <label key={`instructions-${starterKey}`} className="label">Instructions<textarea className="field" name="instructions" rows={4} required defaultValue={starter?.systemInstructions} placeholder="Describe the agent’s role, standards, and boundaries." /></label>
      <div className="flex justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !!acpArgsError}>{action.busy && <Spinner size={12} className="text-primary-ink" />}{role ? "Save" : "Set up Helm"}</button>
      </div>
    </form>
  </Modal>;
}

/**
 * `allowedMcpServers` editor: a top "All enabled MCP servers (`*`)" switch, or individual picks
 * among registered servers. Patterns that match no registered server stay listed so they can be removed.
 */
export function McpServerAccessPicker({ value, onChange, servers }: {
  value: string[]; onChange: (next: string[]) => void; servers: readonly McpServerConfig[];
}) {
  const all = allowsAllMcpServers(value);
  const unregistered = value.filter((id) => id !== ALL_MCP_SERVERS && !servers.some((server) => server.id === id));
  return <div className="flex flex-col gap-2">
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" name="mcpAll" className="size-3.5 accent-[var(--c-fg-2)]" checked={all} onChange={(e) => onChange(setAllMcpServers(value, e.target.checked))} />
      <span>All enabled MCP servers (<span className="font-mono">*</span>)</span>
    </label>
    {servers.length ? <div className="flex flex-wrap gap-x-4 gap-y-1.5 pl-5" role="group" aria-label="Allowed MCP servers">
      {servers.map((server) => <label key={server.id} className={cx("flex items-center gap-2 text-sm", all && "text-fg-3")}>
        <input type="checkbox" className="size-3.5 accent-[var(--c-fg-2)]" disabled={all} checked={all || value.includes(server.id)}
          onChange={(e) => onChange(toggleMcpServer(value, server.id, e.target.checked))} />
        <span>{server.name || server.id}</span>{!server.enabled && <span className="text-2xs text-fg-3">disabled</span>}
      </label>)}
      {unregistered.map((id) => <label key={id} className="flex items-center gap-2 text-sm text-fg-3">
        <input type="checkbox" className="size-3.5" checked onChange={() => onChange(value.filter((item) => item !== id))} /><span className="font-mono">{id}</span> (not registered)
      </label>)}
    </div> : <p className="text-xs text-fg-3">No MCP servers registered on this pod yet{all ? " — servers you register later are allowed automatically" : ""}. Register one in Settings → Integrations → MCP servers.</p>}
  </div>;
}
