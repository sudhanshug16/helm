import { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  FlaskConical,
  Github,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  GithubAuthMode,
  type DaemonSystemOutput,
  type GithubAuthSource,
  type GithubIntegrationConfig,
  type GithubIntegrationConfigPatch,
  type GithubIntegrationStatus,
  type HubWebhook,
} from "@helm/protocol";
import { shortTime } from "../lib/presentation";
import { loadHubWebhooks, useHubWebhooks } from "../lib/hub-webhooks";
import { errorText, useHelmStore, type HelmState } from "../store/useHelmStore";
import { HubWebhookList } from "./HubWebhooksPanel";
import { cx, Panel, Pill, Spinner, Toggle, useAction, type Tone } from "./ui";

/* ------------------------------- pure helpers ------------------------------ */

export type GithubIntegrationSnapshot = {
  config: GithubIntegrationConfig;
  status: GithubIntegrationStatus;
};
export type GithubTestResult = DaemonSystemOutput<"integrations.github.test">;
type CallSystem = HelmState["callSystem"];

/** Split a comma/newline-separated list of GitHub logins into deduplicated trimmed strings. */
export function parseIgnoreLogins(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[,\n]/)) {
    const login = part.trim();
    if (!login) continue;
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(login);
  }
  return out;
}

export function formatIgnoreLogins(logins: readonly string[]): string {
  return logins.join(", ");
}

/** Human-readable label for a GitHub API auth source. */
export function githubAuthSourceLabel(source: GithubAuthSource): string {
  switch (source) {
    case "pat":
      return "PAT";
    case "env":
      return "Env token";
    case "gh":
      return "gh CLI";
    case "none":
      return "None";
  }
}

/** Header badge summarizing Hub webhook + API polling health. */
export function githubStatusBadge(
  { config, status }: GithubIntegrationSnapshot,
  webhooks: readonly HubWebhook[] = [],
): { label: string; tone: Tone } {
  const own = webhooks.filter((w) => w.kind === "github");
  if (status.lastError) return { label: "Error", tone: "bad" };
  if (!config.enabled) return { label: own.length || status.configured ? "Disabled" : "Not configured", tone: "quiet" };
  if (own.some((w) => w.enabled)) return { label: "Hub webhook", tone: "ok" };
  if (status.authSource !== "none") return { label: "Connected", tone: "ok" };
  return { label: "Enabled", tone: "warn" };
}

export interface GithubPollingDraft {
  authMode: GithubAuthMode;
  pollIntervalSec: string;
}

export function pollingDraftFromConfig(config: GithubIntegrationConfig): GithubPollingDraft {
  return {
    authMode: config.authMode,
    pollIntervalSec: String(config.pollIntervalSec),
  };
}

/** Validate and build a minimal polling patch from draft values. */
export function buildGithubPollingPatch(
  saved: GithubIntegrationConfig,
  draft: GithubPollingDraft,
): { patch?: GithubIntegrationConfigPatch; error?: string } {
  const interval = Number(draft.pollIntervalSec);
  if (!Number.isInteger(interval) || interval < 15 || interval > 3600) {
    return { error: "Poll interval must be a whole number between 15 and 3600 seconds." };
  }
  const patch: GithubIntegrationConfigPatch = {};
  if (draft.authMode !== saved.authMode) patch.authMode = draft.authMode;
  if (interval !== saved.pollIntervalSec) patch.pollIntervalSec = interval;
  return { patch };
}

const sameStringList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);

/* --------------------------------- actions --------------------------------- */

export const loadGithubIntegration = (callSystem: CallSystem, refresh = false, signal?: AbortSignal) =>
  callSystem("integrations.github.get", { refresh }, signal);

export const saveGithubIntegration = (
  callSystem: CallSystem,
  config: GithubIntegrationConfigPatch,
  pat?: string | null,
) => callSystem("integrations.github.set", { config, ...(pat !== undefined ? { pat } : {}) });

export const testGithubIntegration = (
  callSystem: CallSystem,
  input: { pat?: string; authMode?: GithubAuthMode } = {},
) => callSystem("integrations.github.test", input);

export const pollGithubIntegration = (callSystem: CallSystem) =>
  callSystem("integrations.github.poll", {});

/* ----------------------------------- view ---------------------------------- */

/**
 * Settings → Integrations card for the first-party GitHub PR integration (Developer Mode only).
 * Shows the person's own GitHub webhooks on Helm Hub, in the same list as everywhere, persists PR watch/wake/auto-ship behavior, and offers collapsible fallback API polling (PAT / `gh` CLI).
 */
export function GithubIntegrationPanel({
  initial,
  initialError,
  defaultShowPolling = false,
}: {
  initial?: GithubIntegrationSnapshot;
  initialError?: string;
  defaultShowPolling?: boolean;
}) {
  const { callSystem, notify } = useHelmStore(
    useShallow((state) => ({ callSystem: state.callSystem, notify: state.notify })),
  );
  const [snapshot, setSnapshot] = useState<GithubIntegrationSnapshot | undefined>(initial);
  const [loadError, setLoadError] = useState<string | undefined>(initialError);
  const { webhooks } = useHubWebhooks();

  const [ignoreDraft, setIgnoreDraft] = useState(() =>
    initial ? formatIgnoreLogins(initial.config.ignoreLogins) : "",
  );
  const [pollingDraft, setPollingDraft] = useState<GithubPollingDraft>(() =>
    initial ? pollingDraftFromConfig(initial.config) : { authMode: "auto", pollIntervalSec: "45" },
  );
  // Write-only PAT stays strictly in local state — never persisted in drafts or localStorage.
  const [pat, setPat] = useState("");
  const [pollingError, setPollingError] = useState<string>();
  const [testResult, setTestResult] = useState<GithubTestResult>();
  const [showPolling, setShowPolling] = useState(
    () => defaultShowPolling || !!initial?.config.tokenRef || (initial?.config.authMode ?? "auto") !== "auto",
  );

  const toggleAction = useAction();
  const refreshAction = useAction();
  const saveIgnoreAction = useAction();
  const savePollingAction = useAction();
  const testAction = useAction();
  const pollAction = useAction();

  const applySnapshot = (next: GithubIntegrationSnapshot) => {
    setSnapshot(next);
    setIgnoreDraft(formatIgnoreLogins(next.config.ignoreLogins));
    setPollingDraft(pollingDraftFromConfig(next.config));
  };

  useEffect(() => {
    if (initial || initialError !== undefined) return;
    const controller = new AbortController();
    void loadGithubIntegration(callSystem, false, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        applySnapshot(result);
        setLoadError(undefined);
      },
      (reason: unknown) => {
        if (!controller.signal.aborted) setLoadError(errorText(reason));
      },
    );
    return () => controller.abort();
  }, [callSystem, initial, initialError]);

  const config = snapshot?.config;
  const status = snapshot?.status;

  const busy =
    toggleAction.busy ||
    saveIgnoreAction.busy ||
    savePollingAction.busy ||
    testAction.busy ||
    pollAction.busy;

  const patchBehavior = (patch: GithubIntegrationConfigPatch, successMessage?: string) => {
    void toggleAction.run(async () => {
      const next = await saveGithubIntegration(callSystem, patch);
      setSnapshot(next);
      if (successMessage) notify(successMessage);
    });
  };

  const onRefresh = () => {
    void refreshAction.run(async () => {
      const [result] = await Promise.allSettled([loadGithubIntegration(callSystem, true), loadHubWebhooks()]);
      if (result.status === "fulfilled") {
        applySnapshot(result.value);
        setLoadError(undefined);
      } else {
        setLoadError(errorText(result.reason));
      }
    });
  };

  const badge = snapshot ? githubStatusBadge(snapshot, webhooks) : undefined;
  const actions = (
    <>
      {badge && <Pill tone={badge.tone}>{badge.label}</Pill>}
      {snapshot && (
        <button
          type="button"
          className="btn h-6 px-2 text-xs"
          title="Refresh GitHub PR status"
          aria-label="Refresh GitHub PR integration"
          disabled={refreshAction.busy}
          onClick={onRefresh}
        >
          {refreshAction.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Refresh
        </button>
      )}
    </>
  );

  if (!snapshot || !config || !status) {
    return (
      <Panel title="GitHub PRs" icon={Github} actions={<Pill>Optional</Pill>}>
        {loadError ? (
          <div className="flex flex-col gap-1 p-4">
            <p className="text-sm text-fg-3">
              GitHub PR integration isn’t available on this pod yet. Update helmd to enable PR watching.
            </p>
            <p className="truncate text-2xs text-fg-3" title={loadError}>
              {loadError}
            </p>
          </div>
        ) : (
          <div className="grid h-16 place-items-center">
            <Spinner />
          </div>
        )}
      </Panel>
    );
  }

  const parsedIgnore = parseIgnoreLogins(ignoreDraft);
  const ignoreDirty = !sameStringList(parsedIgnore, config.ignoreLogins);
  const pollingCheck = buildGithubPollingPatch(config, pollingDraft);
  const pollingDirty =
    !!pat.trim() || (pollingCheck.patch !== undefined && Object.keys(pollingCheck.patch).length > 0);

  return (
    <Panel title="GitHub PRs" icon={Github} actions={actions}>
      {/* Enable toggle + live status */}
      <div className="flex flex-col gap-3 p-4">
        <Toggle
          name="github-enabled"
          checked={config.enabled}
          disabled={busy}
          onChange={(enabled) =>
            patchBehavior({ enabled }, enabled ? "GitHub PR watching enabled" : "GitHub PR watching turned off")
          }
          label="Enable GitHub PR watching"
          description="Route PR comments, reviews, and merges into linked Helm chats and tasks."
        />
        <p
          className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-[42px] text-2xs text-fg-3"
          aria-label="GitHub integration status"
        >
          <span className="tnum">
            {status.watchedPrCount} watched {status.watchedPrCount === 1 ? "PR" : "PRs"}
          </span>
          {status.login && (
            <>
              <span aria-hidden className="opacity-50">·</span>
              <span className="font-mono text-fg-2">@{status.login}</span>
            </>
          )}
          {status.authSource !== "none" && (
            <>
              <span aria-hidden className="opacity-50">·</span>
              <span>{githubAuthSourceLabel(status.authSource)}</span>
            </>
          )}
          {status.lastPollAt && (
            <>
              <span aria-hidden className="opacity-50">·</span>
              <span>last poll {shortTime(status.lastPollAt)}</span>
            </>
          )}
          {status.lastError && (
            <>
              <span aria-hidden className="opacity-50">·</span>
              <span className="max-w-[380px] truncate text-bad" title={status.lastError}>
                {status.lastError}
              </span>
            </>
          )}
        </p>
      </div>

      <div className="border-t border-line" aria-label="GitHub webhooks">
        <p className="px-4 pt-3 text-xs text-fg-3">
          In GitHub › Settings › Webhooks, paste the address and the secret, and set Content type to <span className="font-mono text-fg-2">application/json</span>. Events come only to your own Helm, and wait on the Hub while it is off.
        </p>
        <HubWebhookList kind="github" empty={null} onCreated={async () => {
          if (!config.enabled) setSnapshot(await saveGithubIntegration(callSystem, { enabled: true }));
        }} />
      </div>

      {/* Behavior toggles */}
      <div className="flex flex-col gap-3 border-t border-line px-4 py-3" aria-label="GitHub PR behavior">
        <span className="text-xs font-medium text-fg-2">Behavior</span>
        <Toggle
          name="github-auto-wake"
          checked={config.autoWake}
          disabled={busy}
          onChange={(autoWake) => patchBehavior({ autoWake })}
          label="Wake agent on PR comments & reviews"
          description="Post inbound comments and reviews into the linked chat and wake Helm."
        />
        <div className="grid gap-2 pl-[42px] sm:grid-cols-3">
          <label className="flex items-center gap-2 text-xs text-fg-2">
            <input
              type="checkbox"
              name="github-watch-issue-comments"
              checked={config.watchIssueComments}
              disabled={busy}
              onChange={(e) => patchBehavior({ watchIssueComments: e.target.checked })}
            />
            Issue comments
          </label>
          <label className="flex items-center gap-2 text-xs text-fg-2">
            <input
              type="checkbox"
              name="github-watch-review-comments"
              checked={config.watchReviewComments}
              disabled={busy}
              onChange={(e) => patchBehavior({ watchReviewComments: e.target.checked })}
            />
            Review comments
          </label>
          <label className="flex items-center gap-2 text-xs text-fg-2">
            <input
              type="checkbox"
              name="github-watch-reviews"
              checked={config.watchReviews}
              disabled={busy}
              onChange={(e) => patchBehavior({ watchReviews: e.target.checked })}
            />
            PR reviews
          </label>
        </div>
        <Toggle
          name="github-auto-ship"
          checked={config.autoShipOnMerge}
          disabled={busy}
          onChange={(autoShipOnMerge) => patchBehavior({ autoShipOnMerge })}
          label="Auto-ship linked task on PR merge"
          description="Move the linked task to Shipped automatically when its PR merges."
        />
        <Toggle
          name="github-wake-on-merge"
          checked={config.wakeOnMerge}
          disabled={busy}
          onChange={(wakeOnMerge) => patchBehavior({ wakeOnMerge })}
          label="Wake agent on PR merge"
          description="Post a merge summary into the linked chat so Helm can run follow-up checks."
        />
        <Toggle
          name="github-ignore-self"
          checked={config.ignoreSelf}
          disabled={busy}
          onChange={(ignoreSelf) => patchBehavior({ ignoreSelf })}
          label="Ignore own comments"
          description="Skip comments authored by your authenticated GitHub account to prevent self-echo loops."
        />

        <div className="flex flex-wrap items-end gap-2 pt-1">
          <label className="label min-w-[220px] flex-1">
            Ignored logins <span className="text-2xs font-normal text-fg-3">comma-separated</span>
            <input
              aria-label="Ignored logins"
              className="field font-mono text-xs"
              spellCheck={false}
              value={ignoreDraft}
              onChange={(e) => setIgnoreDraft(e.target.value)}
              placeholder="dependabot[bot], renovate[bot]"
            />
          </label>
          {ignoreDirty && (
            <>
              <button
                type="button"
                className="btn btn-ghost h-8 px-2 text-xs"
                disabled={busy}
                onClick={() => setIgnoreDraft(formatIgnoreLogins(config.ignoreLogins))}
              >
                <RotateCcw size={11} /> Reset
              </button>
              <button
                type="button"
                className="btn btn-primary h-8 px-2.5 text-xs"
                disabled={busy}
                onClick={() =>
                  void saveIgnoreAction.run(async () => {
                    const next = await saveGithubIntegration(callSystem, { ignoreLogins: parsedIgnore });
                    applySnapshot(next);
                    notify("Saved ignored GitHub logins");
                  })
                }
              >
                {saveIgnoreAction.busy && <Spinner size={11} className="text-primary-ink" />} Save logins
              </button>
            </>
          )}
        </div>
      </div>

      {/* Collapsible Fallback API Polling */}
      <div className="border-t border-line">
        <button
          type="button"
          className="flex w-full items-center gap-1.5 px-4 py-2.5 text-xs font-medium text-fg-2"
          aria-expanded={showPolling}
          onClick={() => setShowPolling((v) => !v)}
        >
          <ChevronDown size={12} className={cx("transition-transform", !showPolling && "-rotate-90")} />
          Fallback API Polling
          <span className="font-normal text-fg-3">
            {config.tokenRef || status.authSource !== "none"
              ? `${githubAuthSourceLabel(status.authSource)} · every ${config.pollIntervalSec}s`
              : "Optional (PAT or gh CLI)"}
          </span>
        </button>

        {showPolling && (
          <div className="flex flex-col gap-3 border-t border-line p-4 animate-fade-in" aria-label="Fallback API Polling">
            <p className="text-2xs leading-4 text-fg-3">
              Optional fallback for repositories without GitHub webhooks configured yet. Uses a Personal Access Token or local <span className="font-mono">gh</span> CLI on the pod; shares deduplication with webhooks so events never double-fire.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="label">
                Auth mode
                <select
                  aria-label="GitHub auth mode"
                  className="field text-sm"
                  value={pollingDraft.authMode}
                  onChange={(e) => {
                    setPollingDraft((d) => ({ ...d, authMode: GithubAuthMode.parse(e.target.value) }));
                    setPollingError(undefined);
                  }}
                >
                  <option value="auto">Auto (PAT → env → gh CLI)</option>
                  <option value="pat">Personal Access Token (PAT)</option>
                  <option value="gh">Local gh CLI</option>
                </select>
              </label>
              <label className="label">
                Poll interval (seconds)
                <input
                  aria-label="Poll interval seconds"
                  type="number"
                  min={15}
                  max={3600}
                  step={5}
                  className="field font-mono text-sm tnum"
                  value={pollingDraft.pollIntervalSec}
                  onChange={(e) => {
                    setPollingDraft((d) => ({ ...d, pollIntervalSec: e.target.value }));
                    setPollingError(undefined);
                  }}
                />
              </label>
            </div>

            {pollingDraft.authMode !== "gh" && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-fg-2">Personal Access Token</span>
                  {config.tokenRef && <Pill tone="ok">{config.tokenRef}</Pill>}
                  {config.tokenRef && (
                    <button
                      type="button"
                      className="btn btn-ghost ml-auto h-6 px-2 text-2xs hover:text-bad"
                      disabled={busy}
                      onClick={() =>
                        void savePollingAction.run(async () => {
                          const next = await saveGithubIntegration(callSystem, {}, null);
                          applySnapshot(next);
                          setPat("");
                          notify("Cleared stored GitHub PAT");
                        })
                      }
                    >
                      Clear PAT
                    </button>
                  )}
                </div>
                <input
                  aria-label="GitHub personal access token"
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  className="field font-mono text-sm"
                  value={pat}
                  onChange={(e) => setPat(e.target.value)}
                  placeholder={
                    config.tokenRef
                      ? `Stored in ${config.tokenRef} — leave blank to keep or paste a new PAT`
                      : "ghp_… (write-only · stored in pod secrets)"
                  }
                />
              </div>
            )}

            {pollingError && (
              <p role="alert" className="text-2xs text-warn">
                {pollingError}
              </p>
            )}

            {testResult && (
              <div
                role="status"
                aria-label="GitHub connection test result"
                className={cx(
                  "flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                  testResult.ok
                    ? "border-[color-mix(in_srgb,var(--c-ok)_35%,transparent)] bg-ok-soft/40 text-fg"
                    : "border-[color-mix(in_srgb,var(--c-bad)_35%,transparent)] bg-bad-soft/40 text-bad",
                )}
              >
                {testResult.ok ? (
                  <>
                    <Check size={12} className="text-ok" />
                    <span>
                      Connected as <span className="font-mono font-medium">@{testResult.login ?? "github"}</span>
                    </span>
                    <Pill tone="ok">{githubAuthSourceLabel(testResult.authSource)}</Pill>
                  </>
                ) : (
                  <span>{testResult.error || "GitHub authentication failed."}</span>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                className="btn btn-primary h-7 px-2.5 text-xs"
                disabled={busy || !pollingDirty}
                onClick={() => {
                  const { patch, error } = buildGithubPollingPatch(config, pollingDraft);
                  if (error || !patch) {
                    setPollingError(error);
                    return;
                  }
                  setPollingError(undefined);
                  void savePollingAction.run(async () => {
                    const next = await saveGithubIntegration(
                      callSystem,
                      patch,
                      pat.trim() ? pat.trim() : undefined,
                    );
                    applySnapshot(next);
                    setPat("");
                    notify("Saved GitHub polling settings");
                  });
                }}
              >
                {savePollingAction.busy && <Spinner size={11} className="text-primary-ink" />} Save polling
              </button>

              <button
                type="button"
                className="btn h-7 px-2.5 text-xs"
                disabled={busy}
                onClick={() =>
                  void testAction.run(async () => {
                    const result = await testGithubIntegration(callSystem, {
                      authMode: pollingDraft.authMode,
                      ...(pat.trim() ? { pat: pat.trim() } : {}),
                    });
                    setTestResult(result);
                    if (result.ok) {
                      notify(`GitHub OK · @${result.login ?? "authenticated"} (${githubAuthSourceLabel(result.authSource)})`);
                    }
                  })
                }
              >
                {testAction.busy ? <Spinner size={11} /> : <FlaskConical size={12} />} Test connection
              </button>

              <button
                type="button"
                className="btn btn-ghost h-7 px-2.5 text-xs"
                disabled={busy}
                onClick={() =>
                  void pollAction.run(async () => {
                    const result = await pollGithubIntegration(callSystem);
                    if (result.status) {
                      setSnapshot((prev) => (prev ? { ...prev, status: result.status! } : prev));
                    }
                    notify(
                      `Polled ${result.checked} ${result.checked === 1 ? "PR" : "PRs"} · ${result.delivered} new ${result.delivered === 1 ? "event" : "events"}`,
                    );
                  })
                }
              >
                {pollAction.busy ? <Spinner size={11} /> : <RefreshCw size={12} />} Poll now
              </button>
            </div>
          </div>
        )}
      </div>
    </Panel>
  );
}
