import { useCallback, useEffect, useState } from "react";
import { FlaskConical, Slack, Unplug } from "lucide-react";
import type { DaemonSystemOutput } from "@helm/protocol";
import { isBrowserTab, useHostShell } from "../lib/browser-tab-flag";
import { slackAnswer } from "../lib/slack-connect";
import { shortTime } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Panel, Pill, Spinner, useAction } from "./ui";

type Status = DaemonSystemOutput<"slack.session.status">;

/** What Slack access there is, and how to get it. */
export function slackStatusLine(status: Status | undefined, inBrowserOnly = false): string {
  if (!status?.connected) {
    return inBrowserOnly
      ? "Connect Slack to let agents search, read unreads, draft and post as you. Personal Slack sign-in uses the Slack tab inside Helm's browser (Ardia) — open Helm in Ardia to connect it, or configure a Slack bot under Event connectors above."
      : "Connect Slack to let agents search, read unreads, draft and post as you. Helm uses the Slack tab you're signed in to in Helm's browser (Ardia).";
  }
  if (status.source === "bot") return "Using the Slack bot token. Connect Slack in Helm's browser (Ardia) to also search, read unreads, draft and post as you.";
  const names = status.workspaces.map((w) => w.name ?? w.domain ?? w.teamId).join(", ");
  return `Connected to ${names}. If Slack signs you out, open Slack in Helm's browser (Ardia) and press Connect again.`;
}

/**
 * Settings → Integrations: Helm's native Slack tools (`slack_*`). "Connect Slack" has the Helm plugin read the owner's
 * signed-in Slack session out of an open Slack tab in Ardia and hand it to this computer's helmd; tokens never reach
 * this view, only workspace names.
 */
export function SlackWorkspacePanel() {
  const callSystem = useHelmStore((state) => state.callSystem);
  const notify = useHelmStore((state) => state.notify);
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState<string>();
  /** Slack is on screen now, so this has to be here when the person comes back. */
  const [signin, setSignin] = useState(false);
  const host = useHostShell();
  const inBrowserOnly = host === "browser";
  const action = useAction();

  const reload = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await callSystem("slack.session.status", {}, signal);
      if (!signal?.aborted) { setStatus(next); setError(undefined); }
    } catch (e) {
      if (!signal?.aborted) setError(errorText(e));
    }
  }, [callSystem]);

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  const connect = () => void action.run(async () => {
    const result = await slackAnswer();
    setSignin("needSignin" in result);
    if ("error" in result) { notify(result.error); return; }
    if ("needSignin" in result) return;
    const names = result.workspaces.map((w) => w.name ?? w.domain ?? w.teamId).join(", ");
    notify(names ? `Connected to ${names}.` : "Connected to Slack.");
    await reload();
  });

  const personal = !!status?.connected && status.source !== "bot";
  return <Panel title="Slack Workspace Tools" icon={Slack}
    actions={status?.connected ? <Pill tone="ok">{status.workspaces.length || 1} {status.workspaces.length > 1 ? "workspaces" : "workspace"}</Pill> : <Pill>Not connected</Pill>}>
    <div className="flex flex-col gap-3 p-4">
      <p className="text-sm text-fg" data-testid="slack-workspace-status">{error ? `Couldn’t load Slack status: ${error}` : status ? slackStatusLine(status, inBrowserOnly) : <Spinner size={12} />}</p>
      {status?.connected && <p className="text-2xs text-fg-3">
        Agents read Slack on their own; before sending, editing, deleting or reacting, Helm asks you in chat unless a habit allows it.
        {status.updatedAt ? ` Sign-in saved ${shortTime(status.updatedAt)}.` : ""}
      </p>}
      {signin && <p className="text-sm text-fg" role="status">Slack is open in its tab. Sign in there, then come back and press the button again.</p>}
      <div className="flex flex-wrap items-center gap-1.5">
        {isBrowserTab() && !inBrowserOnly && <button type="button" className="btn btn-sm" disabled={action.busy} onClick={connect} data-helm-slack-connect>
          <Slack size={12} /> {personal ? "Reconnect Slack" : "Connect Slack"}
        </button>}
        {isBrowserTab() && inBrowserOnly && !status?.connected && (
          <span className="sr-only" data-slack-ardia-note>Open Helm in Ardia to connect personal Slack.</span>
        )}
        {status?.connected && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" disabled={action.busy} onClick={() => void action.run(async () => {
          const result = await callSystem("slack.session.test", {});
          const failed = result.results.filter((r) => !r.ok);
          notify(!result.results.length ? "Slack is not connected."
            : failed.length ? `Slack test failed: ${failed.map((r) => `${r.name ?? r.teamId}: ${r.error ?? "error"}`).join("; ")}`
              : `Slack OK · ${result.results.map((r) => `${r.name ?? r.teamId} as ${r.user ?? r.userId ?? "?"}`).join(", ")}`);
        })}><FlaskConical size={12} /> Test</button>}
        {personal && <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs hover:text-bad" disabled={action.busy} onClick={() => void action.run(async () => {
          await callSystem("slack.session.clear", {});
          notify("Disconnected from Slack.");
          await reload();
        })}><Unplug size={12} /> Disconnect</button>}
      </div>
    </div>
  </Panel>;
}
