import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle, Building2, Check, ChevronDown, ChevronRight, Copy, ExternalLink, KeyRound, RefreshCw, RotateCcw, Sparkles, Terminal,
} from "lucide-react";
import {
  ACP_DEFAULT_MODEL, classifyAiFailure, DIRECT_PROVIDER_MODELS,
  type AgentRole, type AgentRun, type AiFailureInfo, type DaemonSystemOutput, type ModelConfig,
} from "@helm/protocol";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { usePodMachineLabel } from "./chat/shared";
import { dateTime } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";
import { buildSwitchedRoleTemplate } from "./ModelSwitcher";
import { ExternalLink as SafeExternalLink, Pill, Spinner, useAction, useCopy } from "./ui";

export type AiReadiness = DaemonSystemOutput<"ai.readiness">;
type ApiProviderId = AiReadiness["apiProviders"][number]["provider"];

const PRIMARY_HARNESS_PRESETS = new Set(["claude-acp", "codex-acp", "antigravity-acp"]);

interface AiReadinessStore {
  session: number;
  data?: AiReadiness;
  loading: boolean;
  unsupported: boolean;
  load: (refresh?: boolean) => Promise<AiReadiness | undefined>;
  reset: () => void;
}

export const useAiReadinessStore = create<AiReadinessStore>((set, get) => ({
  session: -1,
  data: undefined,
  loading: false,
  unsupported: false,
  reset: () => set({ session: -1, data: undefined, loading: false, unsupported: false }),
  load: async (refresh = false) => {
    const { mode, session, callSystem } = useHelmStore.getState();
    if (mode !== "live") return undefined;
    const state = get();
    if (!refresh && state.session === session && (state.data || state.unsupported || state.loading)) {
      return state.data;
    }
    set({ loading: true, session });
    try {
      const next = await callSystem("ai.readiness", { refresh });
      if (useHelmStore.getState().session === session) {
        set({ data: next, loading: false, unsupported: false, session });
      }
      return next;
    } catch {
      if (useHelmStore.getState().session === session) {
        set({ loading: false, unsupported: true, session });
      }
      return undefined;
    }
  },
}));

/** Live AI readiness for this computer (`ai.readiness`). Shared across Chat, ModelSwitcher, and ConnectAiCard. */
export function useAiReadiness(enabled = true) {
  const { mode, session } = useHelmStore(useShallow((s) => ({ mode: s.mode, session: s.session })));
  const { data, loading, load, cachedSession } = useAiReadinessStore(useShallow((s) => ({
    data: s.data, loading: s.loading, load: s.load, cachedSession: s.session,
  })));
  useEffect(() => {
    if (!enabled || mode !== "live") return;
    void load(false);
  }, [enabled, mode, session, load]);
  const current = cachedSession === session ? data : undefined;
  const refresh = useCallback(() => load(true), [load]);
  return { readiness: current, loading, refresh };
}

function CopyCommand({ command }: { command: string }) {
  const { copied, copy } = useCopy(1500);
  return (
    <button
      type="button"
      onClick={() => copy(command)}
      title={`Copy "${command}"`}
      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line bg-field px-2.5 font-mono text-xs text-fg transition-colors hover:border-line-2 hover:bg-hover"
    >
      <Terminal size={11} className="shrink-0 text-fg-3" />
      <span>{command}</span>
      {copied ? <Check size={11} className="text-ok" /> : <Copy size={11} className="text-fg-3" />}
    </button>
  );
}

/**
 * ONE shared component for connecting or recovering an AI:
 * - `mode="setup"`: shown on the chat's first screen when no AI works on this computer.
 * - `mode="failed_turn"`: shown under a failed turn whose reason is sign-in, key, limit, or model not available.
 */
export function ConnectAiCard({
  mode,
  role,
  failedRun,
  failure,
  pendingMessage,
  onReady,
  onRetry,
}: {
  mode: "setup" | "failed_turn";
  role?: AgentRole;
  failedRun?: AgentRun;
  failure?: AiFailureInfo;
  /** Message typed by the person while setting up AI — kept and sent as soon as an AI connects. */
  pendingMessage?: string;
  /** Called right after an AI is connected or switched so a waiting message or failed turn can run. */
  onReady?: () => void | Promise<unknown>;
  /** Called when pressing "Try again" on a failed turn. */
  onRetry?: () => void | Promise<unknown>;
}) {
  const { call, callSystem, openSettings, notify } = useHelmStore(useShallow((s) => ({
    call: s.call, callSystem: s.callSystem, openSettings: s.openSettings, notify: s.notify,
  })));
  const { readiness, loading, refresh } = useAiReadiness(true);
  const machine = usePodMachineLabel(failedRun?.podId);
  const action = useAction();

  const resolvedFailure = failure ?? (failedRun ? classifyAiFailure(failedRun.error) : undefined);
  const initialProvider: ApiProviderId = resolvedFailure?.apiProvider
    ?? (role?.modelConfig.provider === "openai" || role?.modelConfig.provider === "gemini" || role?.modelConfig.provider === "openrouter"
      ? role.modelConfig.provider
      : "anthropic");

  const [apiProvider, setApiProvider] = useState<ApiProviderId>(initialProvider);
  const [apiKey, setApiKey] = useState("");
  const [localOnly, setLocalOnly] = useState(false);
  const [expandedHarness, setExpandedHarness] = useState<string | undefined>(resolvedFailure?.harnessPreset);
  const [panel, setPanel] = useState<"none" | "sign_in" | "switch" | "key">(() => {
    if (mode === "setup") return "none";
    if (resolvedFailure?.kind === "missing_key") return "key";
    return "none";
  });
  const [showDetails, setShowDetails] = useState(false);

  const visibleHarnesses = (readiness?.harnesses ?? []).filter(
    (item) => PRIMARY_HARNESS_PRESETS.has(item.preset) || item.installed || item.signedIn || item.viaHub,
  );
  const workingHarnesses = (readiness?.harnesses ?? []).filter((item) => item.signedIn || item.viaHub);
  const workingApiProviders = (readiness?.apiProviders ?? []).filter((item) => item.configured);
  const hasAnyWorkingAi = Boolean(readiness?.ready || workingHarnesses.length > 0 || workingApiProviders.length > 0);
  const showFullSetup = mode === "setup" || (readiness !== undefined && !hasAnyWorkingAi);

  const applyModelAndContinue = async (nextModel: ModelConfig) => {
    if (role) {
      const template = buildSwitchedRoleTemplate(role, nextModel);
      const { role: updated } = await call("agents.upsert", { id: role.id, role: template });
      useHelmStore.setState((state) => ({ roles: upsert(state.roles, updated) }));
    }
    await refresh();
    await onReady?.();
  };

  const useHarness = (preset: AiReadiness["harnesses"][number]["preset"]) => {
    void action.run(async () => {
      await applyModelAndContinue({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: preset });
    });
  };

  const useApiProvider = (provider: ApiProviderId) => {
    const model = DIRECT_PROVIDER_MODELS[provider][0]!.id;
    void action.run(async () => {
      await applyModelAndContinue({
        provider,
        model,
        effort: role?.modelConfig.effort,
      });
    });
  };

  const saveApiKey = () => {
    const trimmed = apiKey.trim();
    if (!trimmed) return;
    void action.run(async () => {
      const secretName = `${apiProvider}_api_key`;
      await callSystem("secrets.set", { name: secretName, value: trimmed, ...(localOnly ? { localOnly: true } : {}) });
      setApiKey("");
      const model = DIRECT_PROVIDER_MODELS[apiProvider][0]!.id;
      await applyModelAndContinue({
        provider: apiProvider,
        model,
        apiKeyEnvOrRef: `secret:${secretName}`,
        effort: role?.modelConfig.effort,
      });
      notify(localOnly ? "API key saved only on this computer" : "API key saved");
    });
  };

  const apiKeyScopeNote = localOnly
    ? "Only on this computer"
    : readiness?.company.connected
      ? "Saved for all your computers (through your Hub)"
      : "Saved for all your computers (through your Hub when connected)";

  const checkAgain = () => {
    void action.run(async () => {
      const next = await refresh();
      if (!next) return;
      const firstHarness = next.harnesses.find((item) => item.signedIn || item.viaHub);
      const firstApi = next.apiProviders.find((item) => item.configured);
      if (next.currentModelReady) {
        await onReady?.();
      } else if (firstHarness) {
        await applyModelAndContinue({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: firstHarness.preset });
      } else if (firstApi) {
        await applyModelAndContinue({ provider: firstApi.provider, model: firstApi.defaultModel, effort: role?.modelConfig.effort });
      } else {
        notify("Still no signed-in AI found on this computer");
      }
    });
  };

  const affectedHarness = resolvedFailure?.harnessPreset
    ? readiness?.harnesses.find((item) => item.preset === resolvedFailure.harnessPreset)
    : role?.modelConfig.provider === "acp" && role.modelConfig.acpPreset && role.modelConfig.acpPreset !== "custom"
      ? readiness?.harnesses.find((item) => item.preset === role.modelConfig.acpPreset)
      : undefined;

  const otherWorkingOptions = [
    ...workingHarnesses
      .filter((item) => !(role?.modelConfig.provider === "acp" && role.modelConfig.acpPreset === item.preset))
      .map((item) => ({
        key: `harness:${item.preset}`,
        label: item.label,
        meta: item.viaHub ? "Through your company" : "Signed in on this computer",
        onPick: () => useHarness(item.preset),
      })),
    ...workingApiProviders
      .filter((item) => !(role?.modelConfig.provider === item.provider))
      .map((item) => ({
        key: `api:${item.provider}`,
        label: item.label,
        meta: item.viaHub ? "Through your company" : "API key ready",
        onPick: () => useApiProvider(item.provider),
      })),
  ];

  const renderSetupRows = () => (
    <div className="mt-3 flex flex-col gap-3">
      {/* Local AI apps on this computer */}
      <div className="flex flex-col divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
        {visibleHarnesses.map((item) => {
          const isReady = item.signedIn || item.viaHub;
          const openSignIn = expandedHarness === item.preset;
          return (
            <div key={item.preset} data-ai-option={item.preset} className="flex flex-col gap-2 px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-fg">{item.label}</span>
                {isReady ? (
                  <Pill tone="ok">{item.viaHub ? "Ready · company" : "Signed in"}</Pill>
                ) : item.installed ? (
                  <Pill tone="warn">{item.refused ? "Sign in again" : "Found · not signed in"}</Pill>
                ) : (
                  <Pill tone="quiet">Not found</Pill>
                )}
                <div className="ml-auto flex items-center gap-1.5">
                  {isReady ? (
                    <button type="button" className="btn btn-primary btn-sm" disabled={action.busy} onClick={() => useHarness(item.preset)}>
                      Use {item.label}
                    </button>
                  ) : item.installed ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setExpandedHarness(openSignIn ? undefined : item.preset)}
                    >
                      Sign in
                    </button>
                  ) : item.installUrl ? (
                    <SafeExternalLink url={item.installUrl} className="btn btn-ghost btn-sm text-fg-2">
                      Install <ExternalLink size={11} />
                    </SafeExternalLink>
                  ) : null}
                </div>
              </div>
              {openSignIn && item.signInCommand && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg bg-field px-3 py-2 text-xs text-fg-2">
                  <span>Open Terminal on this computer and run:</span>
                  <CopyCommand command={item.signInCommand} />
                  <button type="button" className="btn btn-primary btn-sm ml-auto" disabled={action.busy} onClick={checkAgain}>
                    {action.busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Check again
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {/* Company AI */}
        <div data-ai-option="company" className="flex flex-wrap items-center gap-2 px-3.5 py-2.5">
          <Building2 size={14} className="shrink-0 text-fg-3" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-fg">Company AI</span>
              {readiness?.company.providesAi ? (
                <Pill tone="ok">Ready</Pill>
              ) : readiness?.company.connected ? (
                <Pill tone="warn">Connected · no AI turned on</Pill>
              ) : (
                <Pill tone="quiet">Not connected</Pill>
              )}
            </div>
            <p className="mt-0.5 text-xs text-fg-3">
              {readiness?.company.message
                ?? (readiness?.company.providesAi
                  ? "Use your company's AI account."
                  : readiness?.company.connected
                    ? "Turn on company AI in Settings › Company."
                    : "Use your company's AI by connecting with an invite link.")}
            </p>
          </div>
          {readiness?.company.providesAi ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={action.busy}
              onClick={() => {
                const viaCompanyApi = readiness.apiProviders.find((p) => p.viaHub);
                const viaCompanyHarness = readiness.harnesses.find((h) => h.viaHub);
                if (viaCompanyHarness) useHarness(viaCompanyHarness.preset);
                else if (viaCompanyApi) useApiProvider(viaCompanyApi.provider);
              }}
            >
              Use company AI
            </button>
          ) : (
            <button type="button" className="btn btn-sm" onClick={() => openSettings("hub")}>
              {readiness?.company.connected ? "Company settings" : "Connect company"}
            </button>
          )}
        </div>
      </div>

      {/* Inline API key */}
      <div data-ai-option="api-key" className="rounded-xl border border-line bg-surface p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <KeyRound size={14} className="shrink-0 text-fg-3" />
          <span className="text-sm font-medium text-fg">Or paste an API key</span>
          <span className="text-2xs text-fg-3" data-connect-ai-key-scope>{apiKeyScopeNote}</span>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <select
            aria-label="AI service"
            className="field h-8 w-auto min-w-[126px] text-xs"
            value={apiProvider}
            onChange={(e) => setApiProvider(e.target.value as ApiProviderId)}
          >
            <option value="anthropic">Anthropic</option>
            <option value="openai">OpenAI</option>
            <option value="gemini">Gemini</option>
            <option value="openrouter">OpenRouter</option>
          </select>
          <input
            type="password"
            aria-label="API key"
            data-connect-ai-key-input
            className="field h-8 min-w-[180px] flex-1 font-mono text-xs"
            placeholder={
              apiProvider === "anthropic" ? "sk-ant-…"
                : apiProvider === "openai" ? "sk-…"
                  : apiProvider === "openrouter" ? "sk-or-…"
                    : "AIza…"
            }
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); saveApiKey(); } }}
          />
          <button
            type="button"
            data-connect-ai-save-key
            className="btn btn-primary h-8 px-3 text-xs"
            disabled={action.busy || !apiKey.trim()}
            onClick={saveApiKey}
          >
            {action.busy ? <Spinner size={12} /> : <Check size={12} />} Save &amp; continue
          </button>
        </div>
        <label className="mt-2 inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-2">
          <input
            type="checkbox"
            data-connect-ai-local-only
            className="size-3.5 accent-[var(--c-fg-2)]"
            checked={localOnly}
            onChange={(e) => setLocalOnly(e.target.checked)}
          />
          <span>Only on this computer</span>
        </label>
      </div>
    </div>
  );

  if (mode === "setup") {
    return (
      <section
        data-connect-ai-card="setup"
        aria-label="Connect an AI"
        className="mb-6 w-full max-w-[600px] rounded-2xl border border-line-2 bg-raised p-5 text-left shadow-card animate-rise-in"
      >
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-surface text-fg-2 shadow-card">
            <Sparkles size={16} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">Connect an AI</h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm ml-auto h-7 text-xs text-fg-3"
                disabled={loading || action.busy}
                onClick={checkAgain}
              >
                {loading ? <Spinner size={11} /> : <RefreshCw size={11} />} Check again
              </button>
            </div>
            <p className="mt-0.5 text-sm text-fg-3">
              {pendingMessage
                ? "Your message is saved below and will send as soon as an AI is connected."
                : "Choose an AI on this computer, connect through your company, or paste an API key. Anything you type below stays ready to send."}
            </p>
          </div>
        </div>

        {pendingMessage && (
          <div data-pending-setup-message className="mt-3 rounded-lg border border-info/30 bg-info-soft px-3 py-2 text-xs text-fg-2">
            <span className="font-medium text-fg">Waiting to send:</span>{" "}
            <span className="line-clamp-2">{pendingMessage}</span>
          </div>
        )}

        {renderSetupRows()}
      </section>
    );
  }

  /* ------------------------------ failed_turn ------------------------------ */
  const title = resolvedFailure?.title ?? "Turn failed";
  const summary = resolvedFailure?.summary ?? (failedRun?.error?.trim() || "The turn stopped before answering.");
  const details = resolvedFailure?.details ?? failedRun?.error?.trim();
  const isSignIn = resolvedFailure?.kind === "sign_in";
  const isMissingKey = resolvedFailure?.kind === "missing_key";

  return (
    <div
      role="alert"
      data-connect-ai-card="failed_turn"
      data-failed-run={failedRun?.id}
      className="flex flex-col gap-3 rounded-xl border border-line border-l-[3px] border-l-bad bg-surface px-4 py-3.5 text-left shadow-card"
    >
      <div className="flex items-start gap-3">
        <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-fg">{title}</p>
          <p className="mt-0.5 text-sm text-fg-2">{summary}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-2xs text-fg-3 tnum">
            {failedRun?.finishedAt && <span>{dateTime(failedRun.finishedAt)}</span>}
            {failedRun?.finishedAt && machine && <span aria-hidden className="text-fg-3/60">·</span>}
            {machine && <span data-run-machine={machine.isLocal ? "local" : "remote"} title={machine.title}>{machine.label}</span>}
            {details && details !== summary && (
              <>
                <span aria-hidden className="text-fg-3/60">·</span>
                <button
                  type="button"
                  onClick={() => setShowDetails((v) => !v)}
                  aria-expanded={showDetails}
                  className="inline-flex h-7 items-center gap-0.5 rounded px-1 text-fg-3 hover:bg-hover hover:text-fg"
                >
                  {showDetails ? <ChevronDown size={11} /> : <ChevronRight size={11} />} Details
                </button>
              </>
            )}
          </div>
          {showDetails && details && (
            <pre className="mt-2 max-h-32 overflow-auto rounded-lg border border-line bg-field px-2.5 py-2 font-mono text-2xs whitespace-pre-wrap break-all text-fg-2 selectable">
              {details}
            </pre>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pl-6">
        {(isSignIn || isMissingKey) && (
          <button
            type="button"
            className="btn btn-primary h-7 px-2.5 text-xs"
            disabled={action.busy}
            onClick={() => setPanel((prev) => {
              const target = isMissingKey ? "key" : "sign_in";
              return prev === target ? "none" : target;
            })}
          >
            {isMissingKey ? <KeyRound size={12} /> : <Sparkles size={12} />}
            {isMissingKey ? "Add API key" : "Sign in again"}
          </button>
        )}
        <button
          type="button"
          className="btn h-7 px-2.5 text-xs"
          disabled={action.busy}
          onClick={() => setPanel((prev) => (prev === "switch" ? "none" : "switch"))}
        >
          Use another AI for this message
        </button>
        {onRetry && (
          <button
            type="button"
            className="btn btn-ghost h-7 px-2.5 text-xs"
            disabled={action.busy}
            onClick={() => void action.run(async () => { await onRetry(); })}
          >
            {action.busy ? <Spinner size={11} /> : <RotateCcw size={12} />} Try again
          </button>
        )}
      </div>

      {/* Inline Sign in again guidance */}
      {panel === "sign_in" && (
        <div className="ml-6 rounded-xl border border-line bg-raised p-3.5 text-xs text-fg-2">
          {affectedHarness?.signInCommand ? (
            <div className="flex flex-col gap-2">
              <p className="text-fg">Sign in to <span className="font-medium">{affectedHarness.label}</span> on this computer, then try again:</p>
              <div className="flex flex-wrap items-center gap-2">
                <CopyCommand command={affectedHarness.signInCommand} />
                <button type="button" className="btn btn-primary btn-sm" disabled={action.busy} onClick={checkAgain}>
                  {action.busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Check &amp; try again
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              <p className="text-fg">
                {resolvedFailure?.aiName
                  ? `Update your ${resolvedFailure.aiName} key below, or reconnect your company account.`
                  : "Update your API key below, or reconnect your company account."}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="AI service"
                  className="field h-8 w-auto min-w-[120px] text-xs"
                  value={apiProvider}
                  onChange={(e) => setApiProvider(e.target.value as ApiProviderId)}
                >
                  <option value="anthropic">Anthropic</option>
                  <option value="openai">OpenAI</option>
                  <option value="gemini">Gemini</option>
                  <option value="openrouter">OpenRouter</option>
                </select>
                <input
                  type="password"
                  aria-label="API key"
                  data-connect-ai-key-input
                  className="field h-8 min-w-[160px] flex-1 font-mono text-xs"
                  placeholder="Paste a working API key…"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); saveApiKey(); } }}
                />
                <button type="button" className="btn btn-primary h-8 px-3 text-xs" disabled={action.busy || !apiKey.trim()} onClick={saveApiKey}>
                  Save &amp; try again
                </button>
                <button type="button" className="btn btn-ghost h-8 px-2.5 text-xs" onClick={() => openSettings("hub")}>
                  Company settings
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-2">
                  <input
                    type="checkbox"
                    data-connect-ai-local-only
                    className="size-3.5 accent-[var(--c-fg-2)]"
                    checked={localOnly}
                    onChange={(e) => setLocalOnly(e.target.checked)}
                  />
                  <span>Only on this computer</span>
                </label>
                <span className="text-2xs text-fg-3" data-connect-ai-key-scope>{apiKeyScopeNote}</span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Inline API key panel */}
      {panel === "key" && (
        <div className="ml-6 rounded-xl border border-line bg-raised p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="AI service"
              className="field h-8 w-auto min-w-[120px] text-xs"
              value={apiProvider}
              onChange={(e) => setApiProvider(e.target.value as ApiProviderId)}
            >
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
              <option value="gemini">Gemini</option>
              <option value="openrouter">OpenRouter</option>
            </select>
            <input
              type="password"
              aria-label="API key"
              data-connect-ai-key-input
              className="field h-8 min-w-[160px] flex-1 font-mono text-xs"
              placeholder="Paste your API key…"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); saveApiKey(); } }}
            />
            <button type="button" data-connect-ai-save-key className="btn btn-primary h-8 px-3 text-xs" disabled={action.busy || !apiKey.trim()} onClick={saveApiKey}>
              {action.busy ? <Spinner size={12} /> : <Check size={12} />} Save &amp; try again
            </button>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-2">
              <input
                type="checkbox"
                data-connect-ai-local-only
                className="size-3.5 accent-[var(--c-fg-2)]"
                checked={localOnly}
                onChange={(e) => setLocalOnly(e.target.checked)}
              />
              <span>Only on this computer</span>
            </label>
            <span className="text-2xs text-fg-3" data-connect-ai-key-scope>{apiKeyScopeNote}</span>
          </div>
        </div>
      )}

      {/* Use another AI for this message */}
      {panel === "switch" && (
        <div className="ml-6 rounded-xl border border-line bg-raised p-3.5">
          {otherWorkingOptions.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <p className="text-xs font-medium text-fg">Pick another AI ready on this computer:</p>
              <div className="flex flex-wrap gap-2 pt-1">
                {otherWorkingOptions.map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={action.busy}
                    onClick={opt.onPick}
                    className="btn h-8 px-3 text-xs"
                  >
                    <span className="font-medium text-fg">{opt.label}</span>
                    <span className="text-2xs text-fg-3">· {opt.meta}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {(otherWorkingOptions.length === 0 || showFullSetup) && (
            <div className={otherWorkingOptions.length > 0 ? "mt-3 border-t border-line pt-3" : undefined}>
              <p className="text-xs text-fg-2">
                {otherWorkingOptions.length === 0
                  ? "No other AI is connected yet on this computer. Connect one below:"
                  : "Or connect another AI:"}
              </p>
              {renderSetupRows()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
