import { useCallback, useEffect, useState } from "react";
import { Check, Cpu, KeyRound, Plus, RefreshCw, ShieldCheck, Terminal, X } from "lucide-react";
import {
  ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_MODEL, ALL_MCP_SERVERS, ACP_DEFAULT_POLICY_RULES, ACP_PRESETS, AcpPreset, AgentKind,
  DEFAULT_RISK_VERDICTS, DEFAULT_ROLE_PACKS, DIRECT_PROVIDER_MODELS, ModelProvider, OPEN_RISK_VERDICTS, ReasoningEffort, RiskClass,
  type AcpAgentInfo, type AgentRole, type AgentRoleTemplate, type McpServerConfig, type ModelConfig, type PolicyVerdict,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, Modal, Segmented, Spinner, useAction, type Tone } from "./ui";
import { effortsForModel, ModelPicker, useAcpModels } from "./ModelPicker";
import { textLabel } from "../lib/presentation";
import { allowsAllMcpServers, roleHasMcpTools, setAllMcpServers, toggleMcpServer } from "../lib/mcp-access";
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

/** Tools a blank agent starts with: the Helm work graph and memory, nothing outward-facing. */
export const BLANK_AGENT_TOOLS = ["helm.*", "memory.*"] as const;
/** One-click tool families offered in the agent form. */
export const TOOL_PRESETS = ["helm.*", "memory.*", "mcp.*", "browser.*", "shell.*", "github.*", "slack.*"] as const;
/** MCP servers a blank agent starts with: every enabled server (`*`). */
export const BLANK_AGENT_MCP_SERVERS = [ALL_MCP_SERVERS] as const;

type Verdicts = Record<RiskClass, PolicyVerdict>;
export const POLICY_PRESETS = {
  /** Default for new agents: everything flows; the pod's approval mode (Inbox → Approvals) decides what gets judged or asked. */
  open: { label: "Open", defaults: { ...OPEN_RISK_VERDICTS } as Verdicts },
  standard: { label: "Standard", defaults: { ...DEFAULT_RISK_VERDICTS } as Verdicts },
  strict: { label: "Strict", defaults: {
    read: "allow", low_write: "needs_approval", external_comms: "needs_approval", code_merge: "needs_approval",
    ux_change: "needs_approval", payments_auth_secrets: "deny", device_private: "needs_approval",
  } as Verdicts },
  autonomous: { label: "Autonomous", defaults: {
    read: "allow", low_write: "allow", external_comms: "allow", code_merge: "needs_approval",
    ux_change: "allow", payments_auth_secrets: "deny", device_private: "needs_approval",
  } as Verdicts },
} as const;
export type PolicyPreset = keyof typeof POLICY_PRESETS;

/** Policy preset a new agent starts with. */
export const DEFAULT_POLICY_PRESET: PolicyPreset = "open";

/** Starting preset for a new agent from a pack: the stock (standard) pack defaults become Open; custom ones are kept. */
export function newAgentPolicyPreset(defaults?: Partial<Verdicts>): PolicyPreset | "custom" {
  const preset = defaults ? policyPresetOf(defaults) : DEFAULT_POLICY_PRESET;
  return preset === "standard" ? DEFAULT_POLICY_PRESET : preset;
}

/** Reasoning effort option labels (`none` = thinking disabled). */
export const effortLabel = (effort: ReasoningEffort): string => (effort === "none" ? "Disabled" : textLabel(effort));

/** Which preset a profile's risk defaults match, or `custom`. */
export function policyPresetOf(defaults: Partial<Verdicts>): PolicyPreset | "custom" {
  return (Object.keys(POLICY_PRESETS) as PolicyPreset[])
    .find((key) => RiskClass.options.every((risk) => POLICY_PRESETS[key].defaults[risk] === defaults[risk])) ?? "custom";
}

/** "Asks: external comms, code merge · Denies: payments auth secrets". */
export function policySummary(defaults: Partial<Verdicts>) {
  const of = (verdict: PolicyVerdict) => RiskClass.options.filter((risk) => defaults[risk] === verdict).map((risk) => textLabel(risk).toLowerCase());
  const asks = of("needs_approval");
  const denies = of("deny");
  return [asks.length ? `Asks: ${asks.join(", ")}` : "Never asks", denies.length ? `Denies: ${denies.join(", ")}` : undefined].filter(Boolean).join(" · ");
}

/** Allowed-tools chips: preset families plus custom glob patterns. */
function ToolPatterns({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const custom = value.filter((item) => !(TOOL_PRESETS as readonly string[]).includes(item));
  const add = () => {
    const pattern = draft.trim();
    if (!pattern || /\s/.test(pattern)) return;
    if (!value.includes(pattern)) onChange([...value, pattern]);
    setDraft("");
  };
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Allowed tool families">
      {TOOL_PRESETS.map((pattern) => {
        const on = value.includes(pattern);
        return <button key={pattern} type="button" aria-pressed={on} onClick={() => onChange(on ? value.filter((item) => item !== pattern) : [...value, pattern])}
          className={cx("btn h-6 gap-1 rounded-full px-2.5 font-mono text-xs", on ? "border-line-2 bg-active text-fg" : "text-fg-3")}>
          {on && <Check size={10} />}{pattern}</button>;
      })}
      {custom.map((pattern) => <span key={pattern} className="pill h-6 gap-1 rounded-full pr-1 font-mono">{pattern}
        <button type="button" className="grid size-4 place-items-center rounded-full hover:bg-hover" aria-label={`Remove ${pattern}`}
          onClick={() => onChange(value.filter((item) => item !== pattern))}><X size={10} /></button></span>)}
    </div>
    <div className="flex gap-2">
      <input className="field h-7 flex-1 font-mono text-xs" value={draft} aria-label="Custom tool pattern" placeholder="Custom pattern, e.g. linear.* or mcp.notion.search"
        onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
      <button type="button" className="btn h-7 px-2 text-xs" disabled={!draft.trim() || /\s/.test(draft.trim())} onClick={add}><Plus size={11} /> Add</button>
    </div>
    {!value.length && <p className="text-2xs text-warn">No tools — this agent can only reply in chat.</p>}
  </div>;
}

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

function withAcpDefaults(role: Pick<AgentRoleTemplate, "allowedTools" | "policyProfile">) {
  return {
    allowedTools: [...role.allowedTools, ...ACP_DEFAULT_ALLOWED_TOOLS.filter((item) => !role.allowedTools.includes(item))],
    policyProfile: {
      ...role.policyProfile,
      rules: [...role.policyProfile.rules, ...ACP_DEFAULT_POLICY_RULES.filter((rule) => !role.policyProfile.rules.some(({ id }) => id === rule.id))],
    },
  };
}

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
  const [pack, setPack] = useState<AgentRoleTemplate>();
  const [runtime, setRuntime] = useState<"acp" | "api">();
  const [providerChoice, setProvider] = useState<ModelProvider>();
  const [presetChoice, setPresetChoice] = useState<AcpPreset>();
  const { agents, error, refresh } = useAcpHarnesses();
  const rescan = useAction();
  const action = useAction();
  const call = useHelmStore((state) => state.call);
  const mcpServers = useHelmStore((state) => state.mcpServers);
  const [tools, setTools] = useState<string[]>(() => role ? role.allowedTools : [...BLANK_AGENT_TOOLS]);
  const [mcp, setMcp] = useState<string[]>(() => role ? role.allowedMcpServers : [...BLANK_AGENT_MCP_SERVERS]);
  const [policy, setPolicy] = useState<PolicyPreset | "custom">(() => role ? policyPresetOf(role.policyProfile.defaults) : DEFAULT_POLICY_PRESET);
  useEffect(() => { void useHelmStore.getState().loadMcpServers().catch(() => {}); }, []);
  const choosePack = (item?: AgentRoleTemplate) => {
    setPack(item);
    setTools(item ? item.allowedTools : [...BLANK_AGENT_TOOLS]);
    setMcp(item ? item.allowedMcpServers : [...BLANK_AGENT_MCP_SERVERS]);
    setPolicy(newAgentPolicyPreset(item?.policyProfile.defaults));
  };
  const starter = role ?? pack;
  const current = starter?.modelConfig;
  const installed = agents?.find((item) => item.installed);
  const discoveredPreset = installed?.preset ?? agents?.find((item) => item.available)?.preset;
  const defaultToApi = role ? role.modelConfig.provider !== "acp" : pack && !installed;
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

  return <Modal title={role ? `Edit ${role.name}` : "New agent"} description="Permanent roles own work; ephemeral roles spin up for a task." onClose={close} width={640}>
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
        const defaults = policy === "custom" ? { ...(starter?.policyProfile.defaults ?? DEFAULT_RISK_VERDICTS) } : { ...POLICY_PRESETS[policy].defaults };
        const base: Pick<AgentRoleTemplate, "allowedTools" | "policyProfile"> = {
          allowedTools: tools,
          policyProfile: { name: starter?.policyProfile.name ?? get("slug"), defaults, rules: starter?.policyProfile.rules ?? [] },
        };
        const template: AgentRoleTemplate = {
          name: get("name"), slug: get("slug"), description: get("description"),
          kind: AgentKind.parse(get("kind")), defaultDomain: starter?.defaultDomain ?? "hybrid", systemInstructions: get("instructions"),
          modelConfig,
          ...(acp ? withAcpDefaults(base) : base),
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
      {!role && <div className="flex flex-col gap-2">
        <p className="section-title">Role Pack templates</p>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Role Pack templates">
          {[undefined, ...DEFAULT_ROLE_PACKS].map((item) => <button key={item?.slug ?? "blank"} type="button"
            aria-pressed={pack === item} onClick={() => choosePack(item)}
            className={cx("btn h-7 rounded-full px-3 text-xs", pack === item ? "border-line-2 bg-active text-fg" : "text-fg-2")}>
            {item?.name ?? "Blank"}
          </button>)}
        </div>
        {pack && <p className="text-xs text-fg-3">{pack.policyProfile.rules.length} starter policy rules included</p>}
      </div>}
      <div key={starterKey} className="grid grid-cols-3 gap-3">
        <label className="label">Name<input className="field" name="name" autoFocus={!pack} required defaultValue={starter?.name} placeholder="Research"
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
            Every permission it asks for routes through your policy and Decision Inbox.{detected && !detected.available && ` ${detected.note ?? "Not found on this pod."}`}</p>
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

      <section className="flex flex-col gap-4 rounded-xl border border-line bg-field p-4">
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">Allowed tools</p>
          <ToolPatterns value={tools} onChange={setTools} />
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">MCP servers</p>
          <McpServerAccessPicker value={mcp} onChange={setMcp} servers={mcpServers} hasMcpTools={roleHasMcpTools({ allowedTools: tools })} />
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-3"><p className="flex items-center gap-1.5 text-sm font-medium"><ShieldCheck size={13} className="text-fg-3" /> Policy profile</p>
            <Segmented label="Policy profile" size="sm" value={policy} onChange={setPolicy} options={[
              ...(Object.keys(POLICY_PRESETS) as PolicyPreset[]).map((key) => ({ value: key as PolicyPreset | "custom", label: POLICY_PRESETS[key].label })),
              ...(policy === "custom" ? [{ value: "custom" as const, label: "Custom" }] : []),
            ]} /></div>
          <p className="text-xs text-fg-3">{policySummary(policy === "custom" ? starter?.policyProfile.defaults ?? DEFAULT_RISK_VERDICTS : POLICY_PRESETS[policy].defaults)}
            {(starter?.policyProfile.rules.length ?? 0) > 0 && ` · ${starter!.policyProfile.rules.length} rules kept`}</p>
        </div>
      </section>

      <label key={`description-${starterKey}`} className="label">Description<input className="field" name="description" defaultValue={starter?.description} placeholder="What this agent owns" /></label>
      <label key={`instructions-${starterKey}`} className="label">Instructions<textarea className="field" name="instructions" rows={4} required defaultValue={starter?.systemInstructions} placeholder="Describe the agent’s role, standards, and boundaries." /></label>
      <div className="flex justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !!acpArgsError}>{action.busy && <Spinner size={12} className="text-primary-ink" />}{role ? "Save agent" : "Create agent"}</button>
      </div>
    </form>
  </Modal>;
}

/**
 * `allowedMcpServers` editor: a top "All enabled MCP servers (`*`)" switch, or individual picks
 * among registered servers. Patterns that match no registered server stay listed so they can be removed.
 */
export function McpServerAccessPicker({ value, onChange, servers, hasMcpTools = true }: {
  value: string[]; onChange: (next: string[]) => void; servers: readonly McpServerConfig[]; hasMcpTools?: boolean;
}) {
  const all = allowsAllMcpServers(value);
  const unregistered = value.filter((id) => id !== ALL_MCP_SERVERS && !servers.some((server) => server.id === id));
  const granted = all || value.length > 0;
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
    {granted && !hasMcpTools && <p className="text-xs text-fg-3">Scripted apps and Automations this agent runs can use these servers. Add <span className="font-mono">mcp.*</span> to Allowed tools so the agent can also list and call their tools from chat.</p>}
  </div>;
}
