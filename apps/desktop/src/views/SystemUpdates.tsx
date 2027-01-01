import { useEffect, useRef } from "react";
import { ArrowDownToLine, ArrowUpRight, Download, Laptop, RefreshCw } from "lucide-react";
import { isNewerVersion, isUpdateActive, type PodUpdateState, type UpdateApplyInput, type UpdatePhase } from "@helm/protocol";
import { cx, EmptyState, openInHelm, Panel, Pill, ProgressBar, useAction, type Tone } from "../components/ui";
import { canUpdateClient, isUpdateStale } from "../lib/desktop-updates";
import { age } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";

const phases: Record<UpdatePhase, { label: string; tone: Tone }> = {
  idle: { label: "Unchecked", tone: "quiet" },
  checking: { label: "Checking", tone: "info" },
  available: { label: "Update available", tone: "info" },
  downloading: { label: "Downloading", tone: "info" },
  verifying: { label: "Verifying", tone: "info" },
  installing: { label: "Installing", tone: "info" },
  restarting: { label: "Restarting", tone: "info" },
  up_to_date: { label: "Up to date", tone: "ok" },
  error: { label: "Error", tone: "warn" },
};

function Version({ value }: { value: string | undefined }) {
  return <span className="font-mono text-xs text-fg-2">{value ?? "Unknown"}</span>;
}

function PodProgress({ pod }: { pod: PodUpdateState }) {
  const { label, tone } = phases[pod.phase];
  return <div className="flex flex-col items-start gap-1.5">
    <Pill tone={tone}>{label}</Pill>
    {isUpdateActive(pod.phase) && <div className="w-32 max-w-full"><ProgressBar percent={pod.progressPercent} label={pod.detail ?? label} /></div>}
    {(pod.error || pod.detail) && <span className="max-w-64 break-words text-2xs text-fg-3">{pod.error || pod.detail}</span>}
  </div>;
}

export function SystemUpdates() {
  const status = useHelmStore((state) => state.updateStatus);
  const call = useHelmStore((state) => state.callSystem);
  const notify = useHelmStore((state) => state.notify);
  const client = useHelmStore((state) => state.updateClient);
  const clientUpdating = useHelmStore((state) => state.clientUpdating);
  const clientProgress = useHelmStore((state) => state.clientUpdateProgress);
  const clientError = useHelmStore((state) => state.clientUpdateError);
  const streamOnline = useHelmStore((state) => state.streamOnline);
  const action = useAction();

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const quietChecked = useRef(false);
  useEffect(() => {
    if (quietChecked.current || !status) return;
    if (!isUpdateStale(status.checkedAt) || status.pods.some((pod) => pod.phase === "checking" || isUpdateActive(pod.phase))) return;
    quietChecked.current = true;
    void call("system.update_check", {}).then(
      (updateStatus) => { if (mounted.current) useHelmStore.setState({ updateStatus }); },
      () => {},
    );
  }, [call, status]);

  const running = status?.pods.some((pod) => isUpdateActive(pod.phase)) ?? false;
  const hasNetworkUpdate = status && (status.pods.some((pod) => pod.updateAvailable) ||
    status.clients.some((item) => canUpdateClient(status, item)));
  const connected = status?.pods[0];
  const canUpdateThisClient = !!(client && status && canUpdateClient(status, client));
  const canUpdateDaemon = connected?.availableComponents?.includes("daemon");
  const apply = (input: UpdateApplyInput) => void action.run(async () => {
    const result = await call("system.update_apply", input);
    notify(result.started ? `Update to v${result.targetVersion} started.` : "No eligible updates started. Check the pod status below.");
  });

  return <Panel title="Updates" icon={Download} actions={<button type="button" className="btn h-7" disabled={action.busy}
    onClick={() => void action.run(async () => {
      const updateStatus = await call("system.update_check", {});
      useHelmStore.setState({ updateStatus });
    })}><RefreshCw size={13} /> Check now</button>}>
    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
      <div className="flex flex-col gap-1">
        <span className="text-2xs font-medium uppercase tracking-wide text-fg-3">Latest release</span>
        {status?.releaseUrl ? <button className="flex items-center gap-1.5 text-left text-sm font-semibold text-fg hover:underline"
          onClick={() => void action.run(() => openInHelm(status.releaseUrl!))}>{status.releaseTag}<ArrowUpRight size={13} /></button>
          : <span className="text-sm text-fg-2">{status ? "No release checked yet" : "Update status unavailable"}</span>}
        {status?.checkedAt && <span className="text-2xs text-fg-3">Checked {age(status.checkedAt)}</span>}
      </div>
      <label className="flex cursor-pointer items-center gap-2.5 text-sm text-fg-2">
        Auto-update
        <input className="peer sr-only" type="checkbox" role="switch" checked={status?.autoUpdate ?? false} disabled={!status || action.busy}
          onChange={(event) => {
            const autoUpdate = event.currentTarget.checked;
            void action.run(async () => {
              const config = await call("system.update_config", { autoUpdate });
              useHelmStore.setState((state) => ({ updateStatus: state.updateStatus && { ...state.updateStatus, ...config } }));
            });
          }} />
        <span aria-hidden className={cx("flex h-5 w-9 items-center rounded-full border border-line-2 bg-field p-0.5 transition-colors",
          "peer-focus-visible:ring-2 peer-focus-visible:ring-fg-2 peer-disabled:opacity-50", status?.autoUpdate && "bg-ok/25")}>
          <span className={cx("size-3.5 rounded-full bg-fg-3 transition-transform", status?.autoUpdate && "translate-x-4 bg-ok")} />
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        {(canUpdateThisClient || !!clientUpdating) && <button type="button" className="btn" disabled={action.busy || !!clientUpdating || !streamOnline}
          onClick={() => apply({ scope: "client" })}><Laptop size={13} /> {clientUpdating ? `Updating to ${clientUpdating}…` : "Update this client"}</button>}
        {connected && canUpdateDaemon && <button type="button" className="btn" disabled={action.busy || isUpdateActive(connected.phase)}
          onClick={() => apply({ scope: "daemon" })}>Update connected daemon</button>}
        {hasNetworkUpdate && <button type="button" className="btn btn-primary" disabled={action.busy || running}
          onClick={() => apply({ scope: "mesh" })}><ArrowDownToLine size={14} /> Update entire network</button>}
      </div>
    </div>
    {clientError && <p role="alert" className="border-t border-line px-4 py-2 text-xs text-warn">{clientError}</p>}
    {status && <>
      <div className="border-y border-line bg-surface px-4 py-2 text-xs font-medium text-fg-2">Pods</div>
      {status.pods.length ? <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line text-2xs uppercase tracking-wide text-fg-3"><tr>
            <th scope="col" className="px-4 py-2 font-medium">Pod</th>
            <th scope="col" className="px-4 py-2 font-medium">Daemon</th>
            <th scope="col" className="px-4 py-2 font-medium">Desktop</th>
            <th scope="col" className="px-4 py-2 font-medium">Status</th>
            <th scope="col" className="px-4 py-2"><span className="sr-only">Actions</span></th>
          </tr></thead>
          <tbody>{status.pods.map((pod) => <tr key={pod.podId} className="border-b border-line last:border-0">
            <th scope="row" className="min-w-32 px-4 py-2.5 font-medium text-fg">{pod.podName}{pod.podId === connected?.podId && <span className="ml-2 text-2xs font-normal text-fg-3">Connected</span>}</th>
            <td className="px-4 py-2.5"><Version value={pod.daemonVersion} /></td>
            <td className="px-4 py-2.5"><Version value={pod.desktopInstalled ? pod.desktopVersion : pod.error ? undefined : "Not installed"} /></td>
            <td className="px-4 py-2.5"><PodProgress pod={pod} /></td>
            <td className="px-4 py-2.5 text-right">{pod.updateAvailable && <button type="button" className="btn h-7"
              disabled={action.busy || isUpdateActive(pod.phase)} aria-label={`Update ${pod.podName}`}
              onClick={() => apply({ scope: "pod", podIds: [pod.podId] })}>Update</button>}</td>
          </tr>)}</tbody>
        </table>
      </div> : <EmptyState compact icon={Download} title="No pod update status" />}
      <div className="border-y border-line bg-surface px-4 py-2 text-xs font-medium text-fg-2">Connected clients</div>
      {status.clients.length ? <ul className="divide-y divide-line">
        {status.clients.map((item) => {
          const outdated = isNewerVersion(status.latestVersion, item.version);
          const available = canUpdateClient(status, item);
          const self = item.clientId === client?.clientId;
          const updating = self && clientUpdating;
          const activePhase = updating ? phases[clientProgress?.phase ?? "downloading"] : undefined;
          const podName = status.pods.find((pod) => pod.podId === item.connectedPodId)?.podName ?? item.connectedPodId;
          return <li key={item.clientId} className="grid grid-cols-[minmax(110px,1fr)_minmax(85px,0.6fr)_minmax(105px,1fr)_minmax(140px,auto)] items-center gap-4 px-4 py-2.5">
            <span className="flex min-w-0 items-center gap-2 text-sm text-fg"><Laptop size={14} className="shrink-0 text-fg-3" />
              <span className="truncate">{self ? "This client" : item.hostname ?? item.platform}
                <span className="block text-2xs capitalize text-fg-3">{self || item.hostname ? item.platform : item.clientKind}</span></span></span>
            <Version value={item.version} />
            <span className="truncate text-xs text-fg-2">{podName}</span>
            <div className="flex flex-col items-end gap-1.5 justify-self-end">
              <Pill tone={updating || available ? "info" : outdated ? "warn" : status.latestVersion ? "ok" : "quiet"}>
                {activePhase ? activePhase.label : outdated ? "Outdated" : status.latestVersion ? "Up to date" : "Unchecked"}
              </Pill>
              {updating && <div className="w-36 max-w-full">
                <ProgressBar percent={clientProgress?.progressPercent} label={clientProgress?.detail ?? activePhase?.label ?? "Updating"} />
              </div>}
              {updating && clientProgress?.detail && <span className="max-w-56 text-right break-words text-2xs text-fg-3 tnum">{clientProgress.detail}</span>}
            </div>
          </li>;
        })}
      </ul> : <EmptyState compact icon={Laptop} title="No connected clients reported" />}
    </>}
  </Panel>;
}
