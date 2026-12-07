import { useCallback, useEffect, useState } from "react";
import {
  ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_MODEL, ACP_DEFAULT_POLICY_RULES, ACP_PRESETS, AcpPreset, AgentKind,
  DEFAULT_RISK_VERDICTS, ModelProvider, ReasoningEffort, TaskDomain,
  type AcpAgentInfo, type AgentRole, type AgentRoleTemplate, type ModelConfig,
} from "@helm/protocol";
import { Modal, useAction } from "./ui";
import { domains, textLabel } from "../lib/presentation";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

export const providerLabels: Record<ModelProvider, string> = {
  acp: "ACP (Local Agent Harness)",
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  "openai-compatible": "OpenAI-compatible",
};

/** ACP first: local harnesses need no API keys. */
const PROVIDER_ORDER: ModelProvider[] = ["acp", ...ModelProvider.options.filter((item) => item !== "acp")];

export function modelSummary(config: ModelConfig): string {
  if (config.provider !== "acp") return config.model;
  const harness = config.acpPreset && config.acpPreset !== "custom" ? ACP_PRESETS[config.acpPreset].label : config.acpCommand ?? "ACP";
  return config.model && config.model !== ACP_DEFAULT_MODEL ? `${harness} · ${config.model}` : harness;
}

export function harnessStatus(agent?: AcpAgentInfo): { tone: string; text: string } {
  if (!agent) return { tone: "quiet", text: "Unknown" };
  if (agent.installed) return { tone: "green", text: agent.version ? `Ready · v${agent.version}` : "Ready" };
  if (agent.available) return { tone: "blue", text: "Via npx" };
  return { tone: "quiet", text: "Not installed" };
}

/** Harnesses detected on the connected pod (`acp.discover`); empty outside live mode. */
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
  const current = role?.modelConfig;
  const [provider, setProvider] = useState<ModelProvider>(current?.provider ?? "acp");
  const [preset, setPreset] = useState<AcpPreset>(current?.acpPreset ?? (current?.acpCommand ? "custom" : "opencode"));
  const { agents } = useAcpHarnesses();
  const action = useAction();
  const call = useHelmStore((state) => state.call);
  const acp = provider === "acp";
  const spec = preset === "custom" ? undefined : ACP_PRESETS[preset];
  const detected = agents?.find((item) => item.preset === preset);

  useEffect(() => {
    // Prefer a harness that is ready on this pod for new ACP agents.
    if (role || !agents) return;
    const ready = agents.find((item) => item.installed) ?? agents.find((item) => item.available);
    if (ready) setPreset(ready.preset);
  }, [agents, role]);

  return <Modal title={role ? `Edit ${role.name}` : "New agent"} onClose={close}>
    <form className="modal-form" onSubmit={(e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const get = (field: string) => String(form.get(field) ?? "").trim();
      const effort = get("effort") ? ReasoningEffort.parse(get("effort")) : undefined;
      const args = get("acpArgs");
      const modelConfig: ModelConfig = acp
        ? {
          provider, model: get("model") || ACP_DEFAULT_MODEL, effort, acpPreset: preset,
          acpCommand: get("acpCommand") || undefined, acpArgs: args ? args.split(/\s+/) : undefined, acpCwd: get("acpCwd") || undefined,
        }
        : {
          provider, model: get("model"), baseUrl: get("baseUrl") || undefined, effort, apiKeyEnvOrRef: get("credential") || undefined,
          temperature: current?.temperature, maxTokens: current?.maxTokens,
        };
      const base: Pick<AgentRoleTemplate, "allowedTools" | "policyProfile"> = role
        ? { allowedTools: role.allowedTools, policyProfile: role.policyProfile }
        : { allowedTools: [], policyProfile: { name: get("slug"), defaults: { ...DEFAULT_RISK_VERDICTS }, rules: [] } };
      const template: AgentRoleTemplate = {
        name: get("name"), slug: get("slug"), description: get("description"),
        kind: AgentKind.parse(get("kind")), defaultDomain: TaskDomain.parse(get("domain")), systemInstructions: get("instructions"),
        modelConfig,
        ...(acp ? withAcpDefaults(base) : base),
        allowedMcpServers: role?.allowedMcpServers ?? [], autoArchiveSideChats: role?.autoArchiveSideChats ?? true, isDefaultPack: role?.isDefaultPack ?? false,
      };
      void action.run(async () => {
        const result = await call("agents.upsert", { id: role?.id, role: template });
        useHelmStore.setState((state) => ({ roles: upsert(state.roles, result.role) }));
        onSaved?.(result.role);
        close();
        const { items } = await call("threads.list", { roleId: result.role.id, limit: 100 });
        useHelmStore.setState((state) => ({ threads: items.reduce(upsert, state.threads) }));
      });
    }}>
      <div className="form-grid">
        <label>Name<input name="name" autoFocus required defaultValue={role?.name} placeholder="Research" /></label>
        <label>Handle<input name="slug" required pattern="[a-z][a-z0-9\-]{1,31}" defaultValue={role?.slug} placeholder="research" /></label>
        <label>Lifecycle<select name="kind" defaultValue={role?.kind}>{AgentKind.options.map((value) => <option key={value} value={value}>{textLabel(value)}</option>)}</select></label>
        <label>Domain<select name="domain" defaultValue={role?.defaultDomain ?? "hybrid"}>{TaskDomain.options.map((value) => <option key={value} value={value}>{domains[value]}</option>)}</select></label>
        <label>Provider<select value={provider} onChange={(e) => setProvider(ModelProvider.parse(e.target.value))}>
          {PROVIDER_ORDER.map((item) => <option key={item} value={item}>{providerLabels[item]}</option>)}
        </select></label>
        {acp ? <>
          <label>Harness<select value={preset} onChange={(e) => setPreset(AcpPreset.parse(e.target.value))}>
            {presetEntries.map(([id, item]) => {
              const found = agents?.find((agent) => agent.preset === id);
              return <option key={id} value={id}>{item.label}{found ? ` — ${harnessStatus(found).text}` : ""}</option>;
            })}
            <option value="custom">Custom ACP command</option>
          </select></label>
          <label>Command<input key={`cmd-${preset}`} name="acpCommand" required={preset === "custom"}
            defaultValue={current?.acpPreset === preset ? current?.acpCommand : undefined}
            placeholder={detected?.path ?? spec?.command ?? "/path/to/acp-agent"} /></label>
          <label>Arguments<input key={`args-${preset}`} name="acpArgs"
            defaultValue={current?.acpPreset === preset ? current?.acpArgs?.join(" ") : undefined}
            placeholder={spec?.args.join(" ") || "none"} /></label>
          <label>Working directory<input name="acpCwd" defaultValue={current?.acpCwd} placeholder="Daemon working directory" /></label>
          <label>Model override<input name="model" defaultValue={current?.provider === "acp" && current.model !== ACP_DEFAULT_MODEL ? current.model : undefined}
            placeholder="Agent default" /></label>
        </> : <>
          <label>Model<input name="model" required defaultValue={current?.provider !== "acp" ? current?.model : undefined} placeholder="Model identifier" /></label>
          <label>Base URL<input name="baseUrl" type="url" defaultValue={current?.baseUrl} placeholder="https://proxy.example/v1" required={provider === "openai-compatible"} /></label>
          <label>Credential reference<input name="credential" defaultValue={current?.apiKeyEnvOrRef} placeholder="env:API_KEY" /></label>
        </>}
        <label>Reasoning effort<select name="effort" defaultValue={current?.effort ?? ""}><option value="">{acp ? "Agent default" : "Provider default"}</option>
          {ReasoningEffort.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
        <label>Description<input name="description" defaultValue={role?.description} placeholder="What this agent owns" /></label>
      </div>
      {acp && <p className="muted">
        {spec?.description ?? "Any binary that speaks the Agent Client Protocol over stdio."} No API key needed: the harness uses its own login.
        Helm's tools reach it through <code>/mcp</code>, and every permission it asks for goes through your policy and Decision Inbox.
        {detected && !detected.available && ` ${detected.note ?? "Not found on this pod."}`}
      </p>}
      <label>Instructions<textarea name="instructions" rows={3} required defaultValue={role?.systemInstructions} placeholder="Describe the agent’s role and responsibilities." /></label>
      <button className="btn primary" disabled={action.busy}>{role ? "Save agent" : "Create agent"}</button>
    </form>
  </Modal>;
}
