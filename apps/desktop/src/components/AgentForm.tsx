import { useCallback, useEffect, useState } from "react";
import { Check, Cpu, KeyRound, RefreshCw, Terminal } from "lucide-react";
import {
  ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_MODEL, ACP_DEFAULT_POLICY_RULES, ACP_PRESETS, AcpPreset, AgentKind,
  DEFAULT_RISK_VERDICTS, DEFAULT_ROLE_PACKS, ModelProvider, ReasoningEffort, TaskDomain,
  type AcpAgentInfo, type AgentRole, type AgentRoleTemplate, type ModelConfig,
} from "@helm/protocol";
import { cx, Modal, Segmented, Spinner, useAction, type Tone } from "./ui";
import { textLabel } from "../lib/presentation";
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

/** Harnesses detected on the connected pod (`acp.discover`). */
export function useAcpHarnesses() {
  const { mode, callSystem } = useHelmStore();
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
    if (mode !== "live") return;
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [mode, load]);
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

  const apiConfig = current?.provider !== "acp" && (!pack || current?.provider === provider) ? current : undefined;
  const starterKey = pack?.slug ?? "blank";
  const setPreset = (value: AcpPreset) => {
    setPresetChoice(value);
    setRuntime("acp");
  };

  return <Modal title={role ? `Edit ${role.name}` : "New agent"} description="Permanent roles own work; ephemeral roles spin up for a task." onClose={close} width={640}>
    <form className="flex flex-col gap-5" onSubmit={(e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const get = (field: string) => String(form.get(field) ?? "").trim();
      const effort = get("effort") ? ReasoningEffort.parse(get("effort")) : undefined;
      const args = get("acpArgs");
      const modelConfig: ModelConfig = acp
        ? {
          provider: "acp", model: get("model") || ACP_DEFAULT_MODEL, effort, acpPreset: preset,
          acpCommand: get("acpCommand") || undefined, acpArgs: args ? args.split(/\s+/) : undefined, acpCwd: get("acpCwd") || undefined,
        }
        : {
          provider, model: get("model"), baseUrl: get("baseUrl") || undefined, effort, apiKeyEnvOrRef: get("credential") || undefined,
          temperature: apiConfig?.temperature, maxTokens: apiConfig?.maxTokens,
        };
      const base: Pick<AgentRoleTemplate, "allowedTools" | "policyProfile"> = starter
        ? { allowedTools: starter.allowedTools, policyProfile: starter.policyProfile }
        : { allowedTools: [], policyProfile: { name: get("slug"), defaults: { ...DEFAULT_RISK_VERDICTS }, rules: [] } };
      const template: AgentRoleTemplate = {
        name: get("name"), slug: get("slug"), description: get("description"),
        kind: AgentKind.parse(get("kind")), defaultDomain: TaskDomain.parse(get("domain")), systemInstructions: get("instructions"),
        modelConfig,
        ...(acp ? withAcpDefaults(base) : base),
        allowedMcpServers: starter?.allowedMcpServers ?? [], autoArchiveSideChats: starter?.autoArchiveSideChats ?? true, isDefaultPack: starter?.isDefaultPack ?? false,
      };
      void action.run(async () => {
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
            aria-pressed={pack === item} onClick={() => setPack(item)}
            className={cx("btn h-7 rounded-full px-3 text-xs", pack === item ? "border-line-2 bg-active text-fg" : "text-fg-2")}>
            {item?.name ?? "Blank"}
          </button>)}
        </div>
        {pack && <p className="text-xs text-fg-3">{pack.policyProfile.rules.length} starter policy rules included</p>}
      </div>}
      <div key={starterKey} className="grid grid-cols-2 gap-3">
        <label className="label">Name<input className="field" name="name" autoFocus={!pack} required defaultValue={starter?.name} placeholder="Research" /></label>
        <label className="label">Handle<div className="relative"><span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3">@</span>
          <input className="field pl-6 font-mono text-sm" name="slug" required pattern="[a-z][a-z0-9\-]{1,31}" defaultValue={starter?.slug} placeholder="research" /></div></label>
        <label className="label">Lifecycle<select className="field" name="kind" defaultValue={starter?.kind ?? "permanent"}>{AgentKind.options.map((value) => <option key={value} value={value}>{textLabel(value)}</option>)}</select></label>
        <label className="label">Domain<select className="field" name="domain" defaultValue={starter?.defaultDomain ?? "hybrid"}>{TaskDomain.options.map((value) => <option key={value} value={value}>{textLabel(value)}</option>)}</select></label>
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
              defaultValue={current?.acpPreset === preset ? current?.acpCommand : undefined} placeholder={detected?.path ?? spec?.command ?? "/path/to/acp-agent"} /></label>
            <label className="label">Arguments<input className="field font-mono text-sm" key={`args-${preset}`} name="acpArgs"
              defaultValue={current?.acpPreset === preset ? current?.acpArgs?.join(" ") : undefined} placeholder={spec?.args.join(" ") || "none"} /></label>
            <label className="label">Working directory<input className="field font-mono text-sm" name="acpCwd" defaultValue={current?.acpCwd} placeholder="Daemon working directory" /></label>
            <label className="label">Model override<input className="field" name="model" defaultValue={current?.provider === "acp" && current.model !== ACP_DEFAULT_MODEL ? current.model : undefined} placeholder="Harness default" /></label>
          </div>
        </> : <div className="grid grid-cols-2 gap-3" onChange={() => setRuntime("api")}>
          <label className="label">Provider<select className="field" value={provider} onChange={(e) => setProvider(ModelProvider.parse(e.target.value))}>
            {apiProviders.map((item) => <option key={item} value={item}>{providerLabels[item]}</option>)}</select></label>
          <label className="label">Model<input key={pack && provider} className="field font-mono text-sm" name="model" required defaultValue={apiConfig?.model} placeholder="model-id" /></label>
          <label className="label">Base URL<input key={pack && provider} className="field font-mono text-sm" name="baseUrl" type="url" defaultValue={apiConfig?.baseUrl} placeholder="https://proxy.example/v1" required={provider === "openai-compatible"} /></label>
          <label className="label">Credential reference<input key={pack && provider} className="field font-mono text-sm" name="credential" defaultValue={apiConfig?.apiKeyEnvOrRef} placeholder="env:API_KEY" /></label>
        </div>}
        <label className="label w-1/2 pr-1.5">Reasoning effort<select className="field" name="effort" defaultValue={current?.effort ?? ""}><option value="">Default</option>
          {ReasoningEffort.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
      </section>

      <label key={`description-${starterKey}`} className="label">Description<input className="field" name="description" defaultValue={starter?.description} placeholder="What this agent owns" /></label>
      <label key={`instructions-${starterKey}`} className="label">Instructions<textarea className="field" name="instructions" rows={4} required defaultValue={starter?.systemInstructions} placeholder="Describe the agent’s role, standards, and boundaries." /></label>
      <div className="flex justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>{action.busy && <Spinner size={12} className="text-primary-ink" />}{role ? "Save agent" : "Create agent"}</button>
      </div>
    </form>
  </Modal>;
}
