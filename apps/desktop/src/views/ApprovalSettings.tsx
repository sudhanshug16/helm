import { useEffect, useState } from "react";
import { Bot, Check, Cpu, FlaskConical, Inbox, KeyRound, RefreshCw, RotateCcw, ShieldCheck, Terminal, Zap } from "lucide-react";
import {
  ACP_PRESETS, AcpPreset, DEFAULT_APPROVAL_POLICY, DEFAULT_DECISION_MODEL_PROMPT, DECISION_MODEL_DEFAULT_MODELS, isDecisionApiProvider,
  ACP_DEFAULT_MODEL, type ApprovalMode, type DecisionModelConfig, type DecisionModelConfigPatch, type DecisionModelFallback,
  type DecisionModelOnDeny, type DecisionModelProvider, type DecisionModelScope, type DecisionModelVerdictRecord, type ReasoningEffort as Effort,
} from "@helm/protocol";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { effortLabel, harnessStatus, useAcpHarnesses } from "../components/AgentForm";
import { effortsForModel, ModelPicker, useAcpModels } from "../components/ModelPicker";
import { cx, Pill, Spinner, useAction, type Tone } from "../components/ui";
import { joinArgs, splitArgs } from "../lib/shell-args";
import { shortTime } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";

/* ------------------------------- pure helpers ------------------------------ */

export const PROVIDER_LABELS: Record<DecisionModelProvider, string> = {
  "openai-decisions": "OpenAI Decisions API",
  "gemini-decisions": "Gemini Decisions API",
  "typesafe-jev": "TypeSafe AI Jev",
  openai: "OpenAI Responses",
  openrouter: "OpenRouter",
  "openai-compatible": "OpenAI-compatible",
  anthropic: "Anthropic",
  gemini: "Gemini",
  acp: "Local ACP harness",
};

export const PROVIDER_GROUPS: { label: string; providers: DecisionModelProvider[] }[] = [
  { label: "Decision Model APIs (fastest, ~50–150ms, zero output tokens)", providers: ["openai-decisions", "gemini-decisions", "typesafe-jev"] },
  { label: "Standard LLM APIs (YES/NO, thinking disabled)", providers: ["openai", "openrouter", "openai-compatible", "anthropic", "gemini"] },
  { label: "Local ACP (bare warm session, no API key)", providers: ["acp"] },
];

/** Secret name + env var the daemon looks for when no credential ref is set (mirrors the daemon's auto-resolution). */
export const PROVIDER_CREDENTIALS: Partial<Record<DecisionModelProvider, { secret: string; env?: string }>> = {
  "openai-decisions": { secret: "openai_api_key", env: "OPENAI_API_KEY" },
  openai: { secret: "openai_api_key", env: "OPENAI_API_KEY" },
  "gemini-decisions": { secret: "gemini_api_key", env: "GEMINI_API_KEY" },
  gemini: { secret: "gemini_api_key", env: "GEMINI_API_KEY" },
  "typesafe-jev": { secret: "typesafe_api_key", env: "TYPESAFE_API_KEY" },
  openrouter: { secret: "openrouter_api_key", env: "OPENROUTER_API_KEY" },
  anthropic: { secret: "anthropic_api_key", env: "ANTHROPIC_API_KEY" },
  "openai-compatible": { secret: "openai_compatible_api_key" },
};

export function providerOptionLabel(provider: DecisionModelProvider): string {
  return provider === "acp" ? PROVIDER_LABELS.acp : `${PROVIDER_LABELS[provider]} (${DECISION_MODEL_DEFAULT_MODELS[provider]})`;
}

/** Placeholder describing where the key comes from when the credential field is blank. */
export function credentialHint(provider: DecisionModelProvider): string {
  const c = PROVIDER_CREDENTIALS[provider];
  if (!c) return "";
  return c.env ? `auto: secret:${c.secret} or env:${c.env}` : `optional · auto: secret:${c.secret}`;
}

/**
 * Switch provider, carrying over the model / credential only when the owner
 * customized them: a provider default model (or the previous provider's
 * default credential) is replaced by the new provider's default.
 */
export function switchProvider(draft: DecisionModelConfig, provider: DecisionModelProvider): DecisionModelConfig {
  const prev = draft.provider;
  const prevCred = PROVIDER_CREDENTIALS[prev];
  const modelIsDefault = !draft.model || Object.values(DECISION_MODEL_DEFAULT_MODELS).includes(draft.model);
  const credIsDefault = !draft.apiKeyEnvOrRef || (!!prevCred && (draft.apiKeyEnvOrRef === `secret:${prevCred.secret}` || draft.apiKeyEnvOrRef === `env:${prevCred.env}`));
  const next: DecisionModelConfig = {
    ...draft,
    provider,
    model: modelIsDefault ? DECISION_MODEL_DEFAULT_MODELS[provider] : draft.model,
  };
  if (credIsDefault || provider === "acp") delete next.apiKeyEnvOrRef;
  if (provider !== "acp") { delete next.acpPreset; delete next.acpCommand; delete next.acpArgs; }
  else next.acpPreset ??= "codex-acp";
  if (!isDecisionApiProvider(provider) && isDecisionApiProvider(prev)) next.effort = "none";
  return next;
}

/** Inbox header badge for the active approval mode. */
export function approvalModeBadge(config: Pick<DecisionModelConfig, "mode" | "model" | "provider">): { label: string; tone: Tone } {
  if (config.mode === "open") return { label: "Open · Auto", tone: "ok" };
  if (config.mode === "manual") return { label: "Manual", tone: "warn" };
  return { label: `Decision Model · ${config.provider === "acp" && config.model === "default" ? "ACP" : config.model}`, tone: "info" };
}

/**
 * Parse the free-typed custom ACP arguments field. Never throws: an unclosed
 * quote (common mid-typing) comes back as `error`; blank text means no args.
 */
export function parseAcpArgsDraft(text: string): { args?: string[]; error?: string } {
  if (!text.trim()) return {};
  try {
    const args = splitArgs(text);
    return args.length ? { args } : {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export const formatProbability = (p?: number): string | undefined => (p === undefined ? undefined : `${Math.round(p * 100)}%`);

/** Patch sent to `policy.approval.set`: blank optional fields are cleared (`null`). */
export function toPatch(draft: DecisionModelConfig): DecisionModelConfigPatch {
  return {
    ...draft,
    baseUrl: draft.baseUrl?.trim() || null,
    apiKeyEnvOrRef: draft.apiKeyEnvOrRef?.trim() || null,
    acpPreset: draft.provider === "acp" ? draft.acpPreset ?? null : null,
    acpCommand: draft.provider === "acp" ? draft.acpCommand?.trim() || null : null,
    acpArgs: draft.provider === "acp" && draft.acpArgs?.length ? draft.acpArgs : null,
  };
}

const MODES: { value: ApprovalMode; title: string; description: string; icon: typeof Zap }[] = [
  { value: "open", title: "Open (Automatic)", description: "Default. Everything is open & automatic — no approvals required.", icon: Zap },
  { value: "decision_model", title: "Decision Model", description: "A fast YES/NO judge with your editable prompt allows or blocks each call.", icon: Bot },
  { value: "manual", title: "Manual (Inbox)", description: "Pause and ask me in the Inbox whenever an agent's policy says so.", icon: Inbox },
];

const SCOPES: { value: DecisionModelScope; label: string }[] = [
  { value: "writes_and_exec", label: "Writes & commands (skip reads)" },
  { value: "all_tools", label: "Every tool call" },
  { value: "policy_only", label: "Policy-gated only" },
];

const ON_DENY: { value: DecisionModelOnDeny; label: string }[] = [
  { value: "ask_owner", label: "Ask me for approval" },
  { value: "deny", label: "Deny automatically" },
];

const FALLBACKS: { value: DecisionModelFallback; label: string }[] = [
  { value: "deny", label: "Deny" },
  { value: "allow", label: "Allow" },
  { value: "manual", label: "Ask me in Inbox" },
];

/* ---------------------------------- store ---------------------------------- */

interface ApprovalState {
  config?: DecisionModelConfig;
  recent: DecisionModelVerdictRecord[];
  load(): Promise<void>;
  save(patch: DecisionModelConfigPatch): Promise<DecisionModelConfig>;
}

/** Pod approval policy (`policy.approval.*`), shared by the Inbox badge and the Approvals tab. */
export const useApprovalStore = create<ApprovalState>((set) => ({
  recent: [],
  async load() {
    const { config, recent } = await useHelmStore.getState().callSystem("policy.approval.get", {});
    set({ config, recent });
  },
  async save(patch) {
    const { config } = await useHelmStore.getState().callSystem("policy.approval.set", { config: patch });
    set({ config });
    return config;
  },
}));

/** Load the approval config once for a view; errors are silent (older pods lack the method). */
export function useApprovalConfig(): DecisionModelConfig | undefined {
  const config = useApprovalStore((state) => state.config);
  useEffect(() => { void useApprovalStore.getState().load().catch(() => {}); }, []);
  return config;
}

/* ----------------------------------- view ---------------------------------- */

export function ApprovalSettings() {
  const { config, recent } = useApprovalStore(useShallow((state) => ({ config: state.config, recent: state.recent })));
  return <ApprovalSettingsForm config={config} recent={recent} />;
}

const acpPresetEntries = Object.entries(ACP_PRESETS) as [Exclude<AcpPreset, "custom">, (typeof ACP_PRESETS)[keyof typeof ACP_PRESETS]][];

/** The Approvals form for a given saved config (loads / saves through `useApprovalStore`). */
export function ApprovalSettingsForm({ config, recent }: { config?: DecisionModelConfig; recent: DecisionModelVerdictRecord[] }) {
  const { callSystem, notify } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, notify: state.notify })));
  const [draft, setDraft] = useState<DecisionModelConfig>(config ?? DEFAULT_APPROVAL_POLICY);
  const [rawKey, setRawKey] = useState("");
  const [sample, setSample] = useState({ tool: "acp.execute", target: "rm -rf build && bun test" });
  const [result, setResult] = useState<{ verdict: "allow" | "deny"; reason: string; probability?: number; latencyMs: number; raw: string }>();
  const { agents: acpAgents, error: acpError, refresh: refreshAcp } = useAcpHarnesses();
  const rescanAcp = useAction();
  const save = useAction();
  const saveKey = useAction();
  const test = useAction();
  const refresh = useAction();
  useEffect(() => { void refresh.run(() => useApprovalStore.getState().load()); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (config) setDraft(config); }, [config]);
  // Raw text for the custom-args field, so partial input (an open quote, a trailing space) survives typing.
  const [acpArgsText, setAcpArgsText] = useState(() => (config?.acpArgs ? joinArgs(config.acpArgs) : ""));
  useEffect(() => { if (config) setAcpArgsText(config.acpArgs ? joinArgs(config.acpArgs) : ""); }, [config]);

  const update = (patch: Partial<DecisionModelConfig>) => setDraft((d) => ({ ...d, ...patch }));
  const dirty = !!config && JSON.stringify(toPatch(draft)) !== JSON.stringify(toPatch(config));
  const decisionApi = isDecisionApiProvider(draft.provider);
  const acp = draft.provider === "acp";
  const cred = PROVIDER_CREDENTIALS[draft.provider];
  const acpPreset = draft.acpPreset ?? "codex-acp";
  const detectedAcp = acpPreset === "custom" ? undefined : acpAgents?.find((agent) => agent.preset === acpPreset);
  const acpModels = useAcpModels(acpPreset, draft.acpCommand, draft.acpArgs, acp && draft.mode === "decision_model");
  const acpArgsError = acp && acpPreset === "custom" ? parseAcpArgsDraft(acpArgsText).error : undefined;
  const efforts = effortsForModel(draft.provider, acp ? acpModels.result : undefined, draft.effort, draft.model);

  const persist = () => void save.run(async () => {
    await useApprovalStore.getState().save(toPatch(draft));
    notify(draft.mode === "open" ? "Approvals: open & automatic" : draft.mode === "manual" ? "Approvals: manual Inbox" : `Approvals: decision model (${draft.model})`);
  });

  return <div className="flex flex-col gap-5">
    <section className="card flex flex-col gap-4 p-6">
      <header className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2"><ShieldCheck size={14} /></span>
        <div className="flex-1"><h2 className="text-[14px] font-semibold">Approvals</h2>
          <p className="text-sm text-fg-3">How agent tool calls get approved on every pod. Explicit deny rules in an agent’s policy always win.</p></div>
        {config && <Pill tone={approvalModeBadge(config).tone}>{approvalModeBadge(config).label}</Pill>}
      </header>
      <div className="grid gap-2 md:grid-cols-3" role="radiogroup" aria-label="Approval mode">
        {MODES.map(({ value, title, description, icon: Icon }) => {
          const active = draft.mode === value;
          return <button key={value} type="button" role="radio" aria-checked={active} onClick={() => update({ mode: value })}
            className={cx("flex flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors", active ? "border-line-2 bg-active" : "border-line hover:border-line-2")}>
            <span className="flex items-center gap-2 text-sm font-medium text-fg"><Icon size={13} className="text-fg-3" />{title}{active && <Check size={12} className="ml-auto text-ok" />}</span>
            <span className="text-xs leading-4 text-fg-3">{description}</span>
          </button>;
        })}
      </div>
    </section>

    {draft.mode === "decision_model" && <section className="card flex flex-col gap-5 p-6">
      <div className="grid gap-3 md:grid-cols-2">
        <label className="label">Backend<select className="field" value={draft.provider}
          onChange={(e) => { setAcpArgsText(""); setDraft((d) => switchProvider(d, e.target.value as DecisionModelProvider)); }}>
          {PROVIDER_GROUPS.map((group) => <optgroup key={group.label} label={group.label}>
            {group.providers.map((p) => <option key={p} value={p}>{providerOptionLabel(p)}</option>)}</optgroup>)}
        </select></label>
        <ModelPicker key={`${draft.provider}:${acp ? acpPreset : ""}`} provider={draft.provider} value={draft.model} required
          acp={acp ? acpModels : undefined} placeholder={acp ? undefined : DECISION_MODEL_DEFAULT_MODELS[draft.provider]}
          onChange={(model) => update({ model: acp ? model.trim() || ACP_DEFAULT_MODEL : model })} />
        {decisionApi
          ? <label className="label"><span className="flex items-center justify-between gap-2">Allow threshold <span className="font-mono text-2xs font-normal text-fg-3 tnum">allow when p(allow) ≥ {draft.threshold.toFixed(2)}</span></span>
            <input className="field tnum" type="number" min={0.05} max={0.99} step={0.01} value={draft.threshold}
              onChange={(e) => update({ threshold: Math.min(0.99, Math.max(0.05, Number(e.target.value) || 0.5)) })} /></label>
          : <label className="label">Thinking / effort<select className="field" value={draft.effort} onChange={(e) => update({ effort: e.target.value as Effort })}>
            {efforts.map((item) => <option key={item} value={item}>{effortLabel(item)}</option>)}</select></label>}
        {!acp && <label className="label">Base URL<input className="field font-mono text-sm" type="url" value={draft.baseUrl ?? ""} required={draft.provider === "openai-compatible"}
          onChange={(e) => update({ baseUrl: e.target.value || undefined })} placeholder={draft.provider === "openai-compatible" ? "https://proxy.example/v1" : "provider default"} /></label>}
      </div>

      {acp && <div className="flex flex-col gap-3 rounded-lg border border-line bg-field/50 p-3.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-fg">Harness</span>
          <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-xs" disabled={rescanAcp.busy}
            onClick={() => void rescanAcp.run(refreshAcp)}>
            {rescanAcp.busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Rescan
          </button>
        </div>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="ACP harness">
          {acpPresetEntries.map(([id, item]) => {
            const found = acpAgents?.find((agent) => agent.preset === id);
            const status = harnessStatus(found);
            const selected = acpPreset === id;
            return <button key={id} type="button" role="radio" aria-checked={selected}
              onClick={() => { setAcpArgsText(""); update({ acpPreset: id, acpCommand: undefined, acpArgs: undefined }); }}
              className={cx("flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                selected ? "border-line-2 bg-active" : "border-line bg-surface hover:border-line-2")}>
              <Cpu size={14} className={selected ? "text-fg" : "text-fg-3"} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-fg">{item.label}</span>
                <span className={cx("block text-2xs", status.tone === "ok" ? "text-ok" : status.tone === "info" ? "text-info" : "text-fg-3")}>
                  {acpAgents ? status.text : acpError ? "Discovery unavailable" : "Scanning…"}
                </span>
              </span>
              {selected && <Check size={13} className="shrink-0 text-fg" />}
            </button>;
          })}
          <button type="button" role="radio" aria-checked={acpPreset === "custom"}
            onClick={() => update({ acpPreset: "custom" })}
            className={cx("flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
              acpPreset === "custom" ? "border-line-2 bg-active" : "border-dashed border-line hover:border-line-2")}>
            <Terminal size={14} className="text-fg-3" />
            <span className="text-sm font-medium text-fg">Custom command</span>
            {acpPreset === "custom" && <Check size={13} className="ml-auto shrink-0 text-fg" />}
          </button>
        </div>
        {acpPreset === "custom" && <div className="grid gap-3 md:grid-cols-2">
          <label className="label">Command<input className="field font-mono text-sm" value={draft.acpCommand ?? ""} required
            onChange={(e) => update({ acpCommand: e.target.value || undefined })} placeholder="/path/to/acp-agent" /></label>
          <label className="label">Arguments<input className={cx("field font-mono text-sm", acpArgsError && "border-bad")} value={acpArgsText} spellCheck={false}
            aria-invalid={!!acpArgsError} onChange={(e) => {
              const text = e.target.value;
              setAcpArgsText(text);
              const parsed = parseAcpArgsDraft(text);
              if (!parsed.error) update({ acpArgs: parsed.args });
            }} placeholder="--acp" />
            {acpArgsError && <span className="text-xs font-normal text-bad">{acpArgsError}</span>}</label>
        </div>}
        <p className="text-2xs leading-4 text-fg-3">
          One warm session with no MCP servers and no workspace context — only your prompt and the tool call. Recycled every 25 decisions. Uses the harness’s own login; no API key.
          {detectedAcp && !detectedAcp.available && ` ${detectedAcp.note ?? "Not found on this pod."}`}
        </p>
      </div>}

      {!acp && cred && <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-field/50 p-3">
        <span className="flex items-center gap-1.5 text-xs font-medium text-fg"><KeyRound size={11} className="text-fg-3" />Credential</span>
        <div className="flex flex-wrap gap-2">
          <input className="field min-w-0 flex-1 font-mono text-sm" spellCheck={false} aria-label="Credential ref" value={draft.apiKeyEnvOrRef ?? ""}
            onChange={(e) => update({ apiKeyEnvOrRef: e.target.value || undefined })} placeholder={credentialHint(draft.provider)} />
          <input className="field w-[220px] font-mono text-sm" type="password" autoComplete="new-password" spellCheck={false} aria-label="Paste API key"
            value={rawKey} onChange={(e) => setRawKey(e.target.value)} placeholder="Paste API key…" />
          <button type="button" className="btn" disabled={!rawKey.trim() || saveKey.busy} onClick={() => void saveKey.run(async () => {
            const { ref } = await callSystem("secrets.set", { name: cred.secret, value: rawKey.trim() });
            setRawKey("");
            update({ apiKeyEnvOrRef: ref });
            notify(`Saved to this pod's secrets as ${ref}`);
          })}>{saveKey.busy ? <Spinner size={12} /> : <KeyRound size={12} />} Save to Secrets</button>
        </div>
        <p className="text-2xs leading-4 text-fg-3">Keys are stored on this pod only and referenced as <span className="font-mono text-fg-2">secret:{cred.secret}</span>; they never leave it or show here again.</p>
      </div>}

      <div className="grid gap-3 md:grid-cols-3">
        <label className="label">Scope<select className="field" value={draft.scope} onChange={(e) => update({ scope: e.target.value as DecisionModelScope })}>
          {SCOPES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}</select></label>
        <label className="label">When flagged<select className="field" value={draft.onDeny} onChange={(e) => update({ onDeny: e.target.value as DecisionModelOnDeny })}>
          {ON_DENY.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
        <label className="label">On error<select className="field" value={draft.fallback} onChange={(e) => update({ fallback: e.target.value as DecisionModelFallback })}>
          {FALLBACKS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}</select></label>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2"><span className="text-xs font-medium text-fg-2">Decision prompt</span>
          <button type="button" className="btn btn-ghost ml-auto h-6 text-xs" disabled={draft.prompt === DEFAULT_DECISION_MODEL_PROMPT}
            onClick={() => update({ prompt: DEFAULT_DECISION_MODEL_PROMPT })}><RotateCcw size={11} /> Reset to default</button></div>
        <textarea className="field font-mono text-xs" rows={12} aria-label="Decision prompt" value={draft.prompt} onChange={(e) => update({ prompt: e.target.value })} />
        <p className="text-2xs leading-4 text-fg-3">The judge sees this prompt plus the agent, requester, linked task, tool, target, risk class, (truncated) arguments, and the last few messages in the thread (labeled Owner / Teammate / Agent).
          {decisionApi ? " Sent as the question’s instructions; the API returns a probability." : " The model must answer YES or NO: <reason>."}</p>
      </div>
    </section>}

    <div className="flex items-center justify-end gap-3">
      {dirty && <span className="text-xs text-warn">Unsaved changes</span>}
      <button className="btn btn-primary" disabled={save.busy || !draft.prompt.trim() || !draft.model.trim() || !!acpArgsError} onClick={persist}>{save.busy && <Spinner size={12} />} Save</button>
    </div>

    {draft.mode === "decision_model" && <section className="card flex flex-col gap-3 p-6">
      <header className="flex items-center gap-2"><FlaskConical size={13} className="text-fg-3" /><h3 className="text-sm font-semibold">Dry run</h3>
        <span className="text-xs text-fg-3">Uses the settings above (even unsaved); nothing runs.</span></header>
      <div className="flex flex-wrap gap-2">
        <input className="field w-[160px] font-mono text-sm" aria-label="Sample tool" value={sample.tool} onChange={(e) => setSample({ ...sample, tool: e.target.value })} />
        <input className="field min-w-0 flex-1 font-mono text-sm" aria-label="Sample target or command" value={sample.target} onChange={(e) => setSample({ ...sample, target: e.target.value })} />
        <button type="button" className="btn" disabled={test.busy || !sample.tool.trim() || !!acpArgsError} onClick={() => void test.run(async () => {
          setResult(undefined);
          const r = await callSystem("policy.approval.test", { tool: sample.tool.trim(), target: sample.target, args: { command: sample.target }, config: toPatch(draft) });
          setResult(r);
        })}>{test.busy ? <Spinner size={12} /> : <FlaskConical size={12} />} Test YES/NO</button>
      </div>
      {result && <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-field/50 px-3 py-2 text-sm">
        <Pill tone={result.verdict === "allow" ? "ok" : "bad"}>{result.verdict === "allow" ? "Allow" : "Deny"}</Pill>
        {formatProbability(result.probability) && <span className="font-mono text-xs text-fg-2 tnum">p(allow) {formatProbability(result.probability)}</span>}
        <span className="min-w-0 flex-1 text-fg-2">{result.reason}</span>
        <span className="font-mono text-2xs text-fg-3 tnum">{result.latencyMs} ms</span>
      </div>}
    </section>}

    <section className="card flex flex-col gap-2 p-6">
      <header className="flex items-center gap-2"><h3 className="text-sm font-semibold">Recent verdicts</h3>
        <button type="button" className="btn btn-ghost ml-auto h-6 text-xs" disabled={refresh.busy}
          onClick={() => void refresh.run(() => useApprovalStore.getState().load())}>{refresh.busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Refresh</button></header>
      {recent.length ? <ul className="flex flex-col divide-y divide-line">
        {recent.map((v) => <li key={v.id} className="flex items-center gap-2 py-2 text-xs">
          <Pill tone={v.verdict === "allow" ? "ok" : v.verdict === "deny" ? "bad" : "warn"}>{v.verdict === "allow" ? "Allow" : v.verdict === "deny" ? "Deny" : "Asked"}</Pill>
          <span className="shrink-0 font-mono text-fg">{v.tool}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-fg-3" title={v.target}>{v.target}</span>
          <span className="max-w-[40%] truncate text-fg-2" title={v.reason}>{formatProbability(v.probability) ?? v.reason}</span>
          {v.fallbackUsed && <Pill tone="warn">fallback</Pill>}
          <span className="shrink-0 font-mono text-fg-3 tnum">{v.latencyMs} ms</span>
          <time className="shrink-0 text-fg-3 tnum">{shortTime(v.createdAt)}</time>
        </li>)}
      </ul> : <p className="text-xs text-fg-3">No decision-model verdicts on this pod yet{draft.mode !== "decision_model" ? " — switch to Decision Model to start judging calls" : ""}.</p>}
    </section>
  </div>;
}
