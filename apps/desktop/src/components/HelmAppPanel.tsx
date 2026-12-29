import { Laptop } from "lucide-react";
import { useState } from "react";
import type { DesktopCliInstallStatus } from "../lib/desktop-bridge";
import { callApp, refreshHelmApp, useHelmApp } from "../lib/helm-app";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { Panel, Pill, Toggle, useAction } from "./ui";

/** Settings in Ardia: the Helm app that runs behind it. */
export function HelmAppPanel() {
  const { state, status, problem } = useHelmApp();
  const notify = useHelmStore((store) => store.notify);
  const action = useAction();
  const [cli, setCli] = useState<DesktopCliInstallStatus>();
  const run = (work: () => Promise<unknown>) => void action.run(async () => {
    try { await work(); await refreshHelmApp(); } catch (error) { notify(errorText(error)); }
  });
  return <Panel title="Helm app" icon={Laptop} actions={<Pill tone={state === "ready" ? "ok" : state === "checking" ? "quiet" : "warn"}>
    {state === "ready" ? `Running · ${status?.version}` : state === "checking" ? "Checking…" : "Not connected"}</Pill>}>
    <div className="flex flex-col gap-4 p-4" data-helm-app-panel={state}>
      <p className="text-sm text-fg-2">{state === "offline" ? problem
        : "Runs your agents in the background and does what a web page can't: hotkeys, dictation into any app, and Ask Helm over your screen."}</p>
      {state === "ready" && <>
        <Toggle name="ardia-mode" checked={!!status?.mode} disabled={action.busy} onChange={(ardia) => run(() => callApp("app.setMode", { ardia }))}
          label="Use Ardia instead of Helm's window" description="Helm stays in the menu bar and opens at login. Its window is still there when you need it." />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm" disabled={action.busy} onClick={() => run(() => callApp("logs.open"))}>Show logs</button>
          <button type="button" className="btn btn-sm" disabled={action.busy} onClick={() => run(async () => {
            const next = await callApp<DesktopCliInstallStatus>("cli.status");
            setCli(next.installed ? next : await callApp<DesktopCliInstallStatus>("cli.install"));
          })}>Set up the helm command</button>
          {cli && <span className="text-xs text-fg-3">{cli.inSystemPath ? `Ready at ${cli.installedPath}` : cli.detail ?? "Could not be set up."}</span>}
        </div>
      </>}
    </div>
  </Panel>;
}
