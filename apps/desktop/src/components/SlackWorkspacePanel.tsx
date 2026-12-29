import { useCallback, useEffect, useState } from "react";
import { FlaskConical, Slack, Unplug } from "lucide-react";
import type { DaemonSystemOutput } from "@helm/protocol";
import { shortTime } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Panel, Pill, Spinner, useAction } from "./ui";

type Status = DaemonSystemOutput<"slack.session.status">;

/** What Slack access there is, and what can still be done about it. */
export function slackStatusLine(status: Status | undefined): string {
  if (!status?.connected) return "Not connected. This version of Helm can't sign in to Slack. A Slack bot token still lets agents do what that bot may.";
  if (status.source === "bot") return "Using the Slack bot token. Search, unreads, drafts and canvases need a personal sign-in, which this version of Helm can't do.";
  const names = status.workspaces.map((w) => w.name ?? w.domain ?? w.teamId).join(", ");
  return `Signed in to ${names}. It works until Slack ends the sign-in; this version of Helm can't sign in again.`;
}

/**
 * Settings → Integrations: Helm's native Slack tools (`slack_*`). They use a sign-in saved by an older version of Helm,
 * whose browser is gone, or the bot token. Tokens never reach this view, only workspace names.
 */
export function SlackWorkspacePanel() {
  const callSystem = useHelmStore((state) => state.callSystem);
  const notify = useHelmStore((state) => state.notify);
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState<string>();
  const [asking, setAsking] = useState(false);
  const action = useAction();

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
    return () => controller.abort();
  }, [reload]);

  const personal = !!status?.connected && status.source !== "bot";
  return <Panel title="Slack Workspace Tools" icon={Slack}
    actions={status?.connected ? <Pill tone="ok">{status.workspaces.length || 1} {status.workspaces.length > 1 ? "workspaces" : "workspace"}</Pill> : <Pill>Not connected</Pill>}>
    <div className="flex flex-col gap-3 p-4">
      <p className="text-sm text-fg" data-testid="slack-workspace-status">{error ? `Couldn’t load Slack status: ${error}` : status ? slackStatusLine(status) : <Spinner size={12} />}</p>
      {status?.connected && <p className="text-2xs text-fg-3">
        Agents read Slack on their own; before sending, editing, deleting or reacting, Helm asks you in chat unless a habit allows it.
        {status.updatedAt ? ` Sign-in saved ${shortTime(status.updatedAt)}.` : ""}
      </p>}
      {asking && personal ? <div className="flex flex-wrap items-center gap-1.5" role="alert">
        <p className="mr-1 text-xs text-fg-2">This can't be undone: this version of Helm can't sign in to Slack again.</p>
        <button type="button" className="btn btn-danger h-7 px-2.5 text-xs" disabled={action.busy} onClick={() => void action.run(async () => {
          await callSystem("slack.session.clear", {});
          setAsking(false);
          notify("Disconnected from Slack.");
          await reload();
        })}>Disconnect for good</button>
        <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" onClick={() => setAsking(false)}>Keep</button>
      </div> : status?.connected && <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" disabled={action.busy} onClick={() => void action.run(async () => {
          const result = await callSystem("slack.session.test", {});
          const failed = result.results.filter((r) => !r.ok);
          notify(!result.results.length ? "Slack is not connected."
            : failed.length ? `Slack test failed: ${failed.map((r) => `${r.name ?? r.teamId}: ${r.error ?? "error"}`).join("; ")}`
              : `Slack OK · ${result.results.map((r) => `${r.name ?? r.teamId} as ${r.user ?? r.userId ?? "?"}`).join(", ")}`);
        })}><FlaskConical size={12} /> Test</button>
        {personal && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs hover:text-bad" disabled={action.busy} onClick={() => setAsking(true)}><Unplug size={12} /> Disconnect</button>}
      </div>}
    </div>
  </Panel>;
}
