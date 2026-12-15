import { useCallback, useEffect, useState } from "react";
import { FlaskConical, RefreshCw, Slack, Unplug } from "lucide-react";
import type { DaemonSystemOutput } from "@helm/protocol";
import { getDesktopBridge } from "../lib/desktop-bridge";
import { shortTime } from "../lib/presentation";
import { setSlackAutoSync, SLACK_SESSION_SYNCED_EVENT, syncSlackFromTabs } from "../lib/slack-session";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Panel, Pill, Spinner, useAction } from "./ui";

type Status = DaemonSystemOutput<"slack.session.status">;

/** One-line status for the Slack Workspace Tools strip. */
export function slackStatusLine(status: Status | undefined): string {
  if (!status?.connected) return "Sign in to Slack in Helm to enable read, search, files, drafts & canvases automatically";
  if (status.source === "bot") return "Using the Slack bot token · sign in to Slack in Helm for search, unreads, drafts & canvases";
  const names = status.workspaces.map((w) => w.name ?? w.domain ?? w.teamId).join(", ");
  return `Connected via ${status.source === "manual" ? "manual session" : "Helm Browser"} · ${names}`;
}

/**
 * Settings → Integrations: status and controls for Helm's native Slack tools (`slack_*`), powered by the Slack
 * session signed in inside Helm's browser. Tokens never reach this view — only workspace names.
 */
export function SlackWorkspacePanel() {
  const callSystem = useHelmStore((state) => state.callSystem);
  const notify = useHelmStore((state) => state.notify);
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState<string>();
  const action = useAction();
  const canSync = !!getDesktopBridge()?.browser.extractSlackSession;

  const reload = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await callSystem("slack.session.status", {}, signal);
      if (!signal?.aborted) {
        setStatus(next);
        setError(undefined);
      }
    } catch (e) {
      if (!signal?.aborted) setError(errorText(e));
    }
  }, [callSystem]);

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    const onSynced = () => void reload();
    window.addEventListener(SLACK_SESSION_SYNCED_EVENT, onSynced);
    return () => {
      controller.abort();
      window.removeEventListener(SLACK_SESSION_SYNCED_EVENT, onSynced);
    };
  }, [reload]);

  const browserSession = !!status?.connected && status.source !== "bot";
  return <Panel title="Slack Workspace Tools (Helm Browser Session)" icon={Slack}
    actions={status?.connected ? <Pill tone="ok">{status.workspaces.length || 1} {status.workspaces.length > 1 ? "workspaces" : "workspace"}</Pill> : <Pill>Not connected</Pill>}>
    <div className="flex flex-col gap-3 p-4">
      <p className="text-sm text-fg" data-testid="slack-workspace-status">{error ? `Couldn’t load Slack status: ${error}` : status ? slackStatusLine(status) : <Spinner size={12} />}</p>
      <p className="text-2xs text-fg-3">
        Agents and Helm’s /mcp server get slack_read, slack_search, slack_unreads, slack_file_download, drafts, canvases and more.
        Reads run automatically; before sending, editing, deleting or reacting, Helm asks you in chat unless a habit allows it.
        {status?.updatedAt ? ` Last synced ${shortTime(status.updatedAt)}.` : ""}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {canSync && <button className="btn h-7 px-2.5 text-xs" disabled={action.busy} onClick={() => void action.run(async () => {
          const result = await syncSlackFromTabs(callSystem);
          setSlackAutoSync(true);
          if (!result) {
            notify("No signed-in Slack tab found — open Slack in Helm and sign in, then try again.");
            return;
          }
          notify(`Slack synced · ${result.workspaces.map((w) => w.name ?? w.domain ?? w.teamId).join(", ")}`);
          await reload();
        })}>{action.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Sync from Slack tab</button>}
        <button className="btn btn-ghost h-7 px-2.5 text-xs" disabled={action.busy || !status?.connected} onClick={() => void action.run(async () => {
          const result = await callSystem("slack.session.test", {});
          const failed = result.results.filter((r) => !r.ok);
          notify(!result.results.length ? "Slack is not connected."
            : failed.length ? `Slack test failed: ${failed.map((r) => `${r.name ?? r.teamId}: ${r.error ?? "error"}`).join("; ")}`
              : `Slack OK · ${result.results.map((r) => `${r.name ?? r.teamId} as ${r.user ?? r.userId ?? "?"}`).join(", ")}`);
        })}><FlaskConical size={12} /> Test</button>
        <button className="btn btn-ghost h-7 px-2.5 text-xs hover:text-bad" disabled={action.busy || !browserSession} onClick={() => void action.run(async () => {
          await callSystem("slack.session.clear", {});
          setSlackAutoSync(false);
          notify("Disconnected Slack workspace tools. Use Sync from Slack tab to reconnect.");
          await reload();
        })}><Unplug size={12} /> Disconnect</button>
      </div>
    </div>
  </Panel>;
}
