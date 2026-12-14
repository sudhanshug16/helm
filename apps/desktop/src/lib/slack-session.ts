import type { DaemonSystemOutput } from "@helm/protocol";
import { getDesktopBridge, type DesktopSlackSession, type HelmDesktopBridge } from "./desktop-bridge";
import { noteDiagnostic } from "./renderer-diagnostics";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

type CallSystem = HelmState["callSystem"];
export type SlackSyncResult = DaemonSystemOutput<"slack.session.sync">;

/** Window event the Settings panel listens for after a background sync. */
export const SLACK_SESSION_SYNCED_EVENT = "helm-slack-session-synced";

const AUTO_SYNC_KEY = "helm.slackSession.autoSync";

/** Background auto-sync is on unless the owner pressed Disconnect (re-enabled by a manual Sync). */
export function slackAutoSyncEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(AUTO_SYNC_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSlackAutoSync(enabled: boolean): void {
  try {
    if (enabled) globalThis.localStorage?.removeItem(AUTO_SYNC_KEY);
    else globalThis.localStorage?.setItem(AUTO_SYNC_KEY, "off");
  } catch { /* storage unavailable: auto-sync stays on */ }
}

/** Workspace labels only — never tokens or cookies. */
const labels = (session: DesktopSlackSession) => session.workspaces.map((w) => w.name ?? w.domain ?? w.teamId);

/** Hand a Slack session to the pod (`slack.session.sync`) and log the non-secret outcome. */
export async function syncSlackSession(callSystem: CallSystem, session: DesktopSlackSession): Promise<SlackSyncResult> {
  const result = await callSystem("slack.session.sync", {
    cookieD: session.cookieD,
    source: "browser",
    workspaces: session.workspaces.map((w) => ({
      teamId: w.teamId,
      token: w.token,
      ...(w.name ? { name: w.name } : {}),
      ...(w.domain ? { domain: w.domain } : {}),
      ...(w.url ? { url: w.url } : {}),
    })),
  });
  noteDiagnostic("browser", "slack session synced", { workspaces: labels(session), count: session.workspaces.length });
  try {
    globalThis.dispatchEvent?.(new Event(SLACK_SESSION_SYNCED_EVENT));
  } catch { /* non-DOM test environments */ }
  return result;
}

/** Read the Slack session from Helm's browser tabs and sync it; null when Slack isn't signed in in Helm. */
export async function syncSlackFromTabs(
  callSystem: CallSystem,
  bridge: Pick<HelmDesktopBridge, "browser"> | undefined = getDesktopBridge(),
): Promise<SlackSyncResult | null> {
  const session = await bridge?.browser.extractSlackSession?.();
  return session?.workspaces.length ? syncSlackSession(callSystem, session) : null;
}

/**
 * While the pod is live: sync the signed-in Slack session once (if a Slack tab is already open) and again whenever
 * Electron reports a new or changed session. Silent: no toasts; failures (e.g. an older pod) go to diagnostics only.
 */
export function startSlackSessionSync(
  bridge: Pick<HelmDesktopBridge, "browser"> | undefined = getDesktopBridge(),
  callSystem: () => CallSystem = () => useHelmStore.getState().callSystem,
): () => void {
  const browser = bridge?.browser;
  if (!browser?.extractSlackSession && !browser?.onSlackSession) return () => {};
  let stopped = false;
  const fail = (error: unknown) => noteDiagnostic("browser", "slack session sync failed", { error: error instanceof Error ? error.message : String(error) }, "warn");
  const sync = (session: DesktopSlackSession | null | undefined) => {
    if (stopped || !session?.workspaces.length || !slackAutoSyncEnabled()) return;
    void syncSlackSession(callSystem(), session).catch(fail);
  };
  void browser.extractSlackSession?.().then(sync, fail);
  const off = browser.onSlackSession?.(sync);
  return () => {
    stopped = true;
    off?.();
  };
}
