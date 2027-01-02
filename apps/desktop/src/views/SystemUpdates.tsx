import { useEffect, useRef } from "react";
import { ArrowDownToLine, ArrowUpRight, Download, Globe, Laptop, RefreshCw, Smartphone } from "lucide-react";
import {
  isNewerVersion, isUpdateActive, toPlainError,
  type ConnectedClientInfo, type PodNode, type PodUpdateState, type UpdateApplyInput, type UpdatePhase,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, openInHelm, Panel, Pill, ProgressBar, useAction, type Tone } from "../components/ui";
import { canUpdateClient, isUpdateStale } from "../lib/desktop-updates";
import { age } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";

const phases: Record<UpdatePhase, { label: string; tone: Tone }> = {
  idle: { label: "Not checked yet", tone: "quiet" },
  checking: { label: "Checking", tone: "info" },
  available: { label: "Update available", tone: "info" },
  downloading: { label: "Downloading", tone: "info" },
  verifying: { label: "Verifying", tone: "info" },
  installing: { label: "Installing", tone: "info" },
  restarting: { label: "Restarting", tone: "info" },
  up_to_date: { label: "Up to date", tone: "ok" },
  error: { label: "Not answering", tone: "warn" },
};

function Version({ value }: { value: string | undefined }) {
  return <span className="font-mono text-xs text-fg-2 tnum">{value ? `v${value.replace(/^v/, "")}` : "Unknown"}</span>;
}

function ComputerStatus({ pod, latestVersion, checkedAt }: { pod: PodUpdateState; latestVersion?: string; checkedAt?: string }) {
  const latest = pod.latestVersion ?? latestVersion;
  const checkedIdle = pod.phase === "idle" && Boolean(checkedAt || latest);
  const behind = checkedIdle && Boolean(latest && isNewerVersion(latest, pod.daemonVersion));
  const { label, tone } = checkedIdle
    ? (behind ? { label: "Update available", tone: "warn" as Tone } : { label: "Up to date", tone: "ok" as Tone })
    : phases[pod.phase];
  const plainErr = pod.error ? toPlainError(pod.error).message : undefined;
  return <div className="flex flex-col items-start gap-1.5">
    <Pill tone={tone}>{label}</Pill>
    {isUpdateActive(pod.phase) && <div className="w-32 max-w-full"><ProgressBar percent={pod.progressPercent} label={pod.detail ?? label} /></div>}
    {pod.phase !== "error" && pod.detail && <span className="max-w-64 break-words text-2xs text-fg-3">{pod.detail}</span>}
    {pod.phase === "error" && plainErr && <span className="max-w-64 break-words text-2xs text-fg-3">{plainErr}</span>}
  </div>;
}

function formatPlatform(platform: string): string {
  const lower = platform.toLowerCase();
  if (lower === "ios") return "iOS";
  if (lower === "android") return "Android";
  if (lower.startsWith("darwin")) return "macOS";
  if (lower.startsWith("win")) return "Windows";
  if (lower.startsWith("linux")) return "Linux";
  return platform;
}

function clientDisplayName(item: ConnectedClientInfo, self: boolean): { title: string; subtitle: string; kind: "phone" | "desktop" | "browser" } {
  const plat = formatPlatform(item.platform);
  if (item.clientKind === "mobile") {
    return { title: item.hostname || "Phone", subtitle: `Phone · ${plat}`, kind: "phone" };
  }
  if (item.clientKind === "web") {
    return { title: self ? "This browser" : (item.hostname || "Web browser"), subtitle: "Browser", kind: "browser" };
  }
  return { title: self ? "This app" : (item.hostname || "Helm app"), subtitle: `App · ${plat}`, kind: "desktop" };
}

function mergedComputerRows(statusPods: readonly PodUpdateState[], storePods: readonly PodNode[], latestVersion?: string): (PodUpdateState & { offlineOnly?: boolean })[] {
  const byId = new Map<string, PodUpdateState & { offlineOnly?: boolean }>();
  for (const pod of statusPods) byId.set(pod.podId, pod);
  for (const pod of storePods) {
    if (byId.has(pod.id)) continue;
    const outdated = Boolean(latestVersion && pod.version && isNewerVersion(latestVersion, pod.version));
    byId.set(pod.id, {
      podId: pod.id,
      podName: pod.name,
      baseUrl: pod.baseUrl,
      daemonVersion: pod.version || "Unknown",
      desktopInstalled: false,
      latestVersion,
      updateAvailable: false,
      phase: pod.status === "offline" ? "idle" : outdated ? "available" : latestVersion ? "up_to_date" : "idle",
      offlineOnly: pod.status === "offline",
    });
  }
  return [...byId.values()];
}

export function SystemUpdates() {
  const { status, storePods, call, notify, client, clientUpdating, clientProgress, clientError, streamOnline } = useHelmStore(
    useShallow((state) => ({
      status: state.updateStatus,
      storePods: state.pods,
      call: state.callSystem,
      notify: state.notify,
      client: state.updateClient,
      clientUpdating: state.clientUpdating,
      clientProgress: state.clientUpdateProgress,
      clientError: state.clientUpdateError,
      streamOnline: state.streamOnline,
    })),
  );
  const action = useAction();

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const quietChecked = useRef(false);
  useEffect(() => {
    if (quietChecked.current) return;
    if (status) {
      const needsCheck = !status.checkedAt || isUpdateStale(status.checkedAt);
      if (!needsCheck || status.pods.some((pod) => pod.phase === "checking" || isUpdateActive(pod.phase))) return;
    }
    quietChecked.current = true;
    void call("system.update_check", {}).then(
      (updateStatus) => { if (mounted.current) useHelmStore.setState({ updateStatus }); },
      () => {},
    );
  }, [call, status]);

  const computers = status ? mergedComputerRows(status.pods, storePods, status.latestVersion) : [];
  const connected = status?.pods[0];
  const running = status?.pods.some((pod) => isUpdateActive(pod.phase)) ?? false;
  const updatableCount = status
    ? status.pods.filter((pod) => pod.updateAvailable).length + status.clients.filter((item) => canUpdateClient(status, item)).length
    : 0;
  const hasMultipleUpdates = updatableCount > 1;
  const canUpdateThisClient = Boolean(client && status && canUpdateClient(status, client));
  const apply = (input: UpdateApplyInput) => void action.run(async () => {
    const result = await call("system.update_apply", input);
    notify(result.started ? `Update to v${result.targetVersion} started.` : "No updates available right now.");
  });

  const totalRows = computers.length + (status?.clients.length ?? 0);

  return <Panel title="Updates" icon={Download} actions={<button type="button" className="btn h-7" disabled={action.busy}
    onClick={() => void action.run(async () => {
      const updateStatus = await call("system.update_check", {});
      useHelmStore.setState({ updateStatus });
    })}><RefreshCw size={13} /> Check now</button>}>
    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
      <div className="flex flex-col gap-1">
        <span className="text-2xs font-medium uppercase tracking-wide text-fg-3">Latest version</span>
        {status?.releaseUrl ? <button type="button" className="inline-flex min-h-7 items-center gap-1.5 text-left text-sm font-semibold text-fg hover:underline"
          onClick={() => void action.run(() => openInHelm(status.releaseUrl!))}>{status.releaseTag}<ArrowUpRight size={13} /></button>
          : <span className="text-sm text-fg-2">{status ? "Not checked yet" : "Update status unavailable"}</span>}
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
          onClick={() => apply({ scope: "client" })}><Laptop size={13} /> {clientUpdating ? `Updating to ${clientUpdating}…` : "Update this app"}</button>}
        {hasMultipleUpdates && <button type="button" className="btn btn-primary" disabled={action.busy || running}
          onClick={() => apply({ scope: "mesh" })}><ArrowDownToLine size={14} /> Update all</button>}
      </div>
    </div>
    {clientError && <p role="alert" className="border-t border-line px-4 py-2 text-xs text-warn">{toPlainError(clientError).message}</p>}
    {status && (totalRows > 0 ? <div className="overflow-x-auto border-t border-line">
      <table className="w-full text-left text-sm" data-updates-list>
        <thead className="border-b border-line bg-surface text-2xs uppercase tracking-wide text-fg-3">
          <tr>
            <th scope="col" className="px-4 py-2 font-medium">Device</th>
            <th scope="col" className="px-4 py-2 font-medium">Version</th>
            <th scope="col" className="px-4 py-2 font-medium">Status</th>
            <th scope="col" className="px-4 py-2 text-right"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {computers.map((pod) => {
            const isSelf = pod.podId === connected?.podId;
            const displayVersion = pod.desktopInstalled && pod.desktopVersion
              ? (isNewerVersion(pod.desktopVersion, pod.daemonVersion) ? pod.daemonVersion : pod.desktopVersion)
              : pod.daemonVersion;
            const active = isUpdateActive(pod.phase);
            return <tr key={`computer:${pod.podId}`} data-update-row={pod.podId} className="border-b border-line last:border-0">
              <th scope="row" className="min-w-40 px-4 py-2.5 font-medium text-fg">
                <span className="flex items-center gap-2.5">
                  <Laptop size={14} className="shrink-0 text-fg-3" />
                  <span className="min-w-0 truncate">
                    {pod.podName}
                    {isSelf && <span className="ml-2 text-2xs font-normal text-fg-3">This computer</span>}
                  </span>
                </span>
              </th>
              <td className="px-4 py-2.5"><Version value={displayVersion} /></td>
              <td className="px-4 py-2.5">
                {pod.offlineOnly ? <Pill tone="quiet">Offline</Pill> : <ComputerStatus pod={pod} latestVersion={status.latestVersion} checkedAt={status.checkedAt} />}
              </td>
              <td className="px-4 py-2.5 text-right">
                {pod.updateAvailable ? (
                  <button type="button" className="btn h-7 px-2.5 text-xs" disabled={action.busy || active}
                    aria-label={`Update ${pod.podName}`}
                    onClick={() => apply({ scope: "pod", podIds: [pod.podId] })}>
                    {active ? "Updating…" : "Update"}
                  </button>
                ) : !pod.offlineOnly && pod.phase === "idle" && status.latestVersion && isNewerVersion(status.latestVersion, pod.daemonVersion) && status.releaseUrl ? (
                  <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void action.run(() => openInHelm(status.releaseUrl!))}>
                    Get update
                  </button>
                ) : null}
              </td>
            </tr>;
          })}
          {status.clients.map((item) => {
            const outdated = isNewerVersion(status.latestVersion, item.version);
            const available = canUpdateClient(status, item);
            const self = item.clientId === client?.clientId;
            const updating = self && clientUpdating;
            const activePhase = updating ? phases[clientProgress?.phase ?? "downloading"] : undefined;
            const info = clientDisplayName(item, self);
            const Icon = info.kind === "phone" ? Smartphone : info.kind === "browser" ? Globe : Laptop;
            return <tr key={`client:${item.clientId}`} data-update-row={item.clientId} className="border-b border-line last:border-0">
              <th scope="row" className="min-w-40 px-4 py-2.5 font-medium text-fg">
                <span className="flex items-center gap-2.5">
                  <Icon size={14} className="shrink-0 text-fg-3" />
                  <span className="min-w-0 truncate">
                    {info.title}
                    <span className="block text-2xs font-normal text-fg-3">{info.subtitle}</span>
                  </span>
                </span>
              </th>
              <td className="px-4 py-2.5"><Version value={item.version} /></td>
              <td className="px-4 py-2.5">
                <div className="flex flex-col items-start gap-1.5">
                  <Pill tone={updating || available || outdated ? "info" : status.latestVersion ? "ok" : "quiet"}>
                    {activePhase ? activePhase.label : outdated ? "Update available" : status.latestVersion ? "Up to date" : "Not checked yet"}
                  </Pill>
                  {updating && <div className="w-32 max-w-full">
                    <ProgressBar percent={clientProgress?.progressPercent} label={clientProgress?.detail ?? activePhase?.label ?? "Updating"} />
                  </div>}
                  {updating && clientProgress?.detail && <span className="max-w-56 break-words text-2xs text-fg-3 tnum">{clientProgress.detail}</span>}
                </div>
              </td>
              <td className="px-4 py-2.5 text-right">
                {self && (available || updating) ? (
                  <button type="button" className="btn h-7 px-2.5 text-xs" disabled={action.busy || !!updating || !streamOnline}
                    aria-label={`Update ${info.title}`}
                    onClick={() => apply({ scope: "client" })}>
                    {updating ? "Updating…" : "Update"}
                  </button>
                ) : outdated && info.kind === "browser" ? (
                  <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => window.location.reload()}>
                    Reload
                  </button>
                ) : outdated && status.releaseUrl ? (
                  <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void action.run(() => openInHelm(status.releaseUrl!))}>
                    Get update
                  </button>
                ) : null}
              </td>
            </tr>;
          })}
        </tbody>
      </table>

      <details className="border-t border-line bg-field/20 px-4 py-1.5 text-xs">
        <summary className="inline-flex min-h-7 cursor-pointer items-center font-medium text-fg-3 hover:text-fg-2">Details</summary>
        <div className="mt-2.5 flex flex-col gap-2 pb-1 text-2xs text-fg-3">
          {computers.map((pod) => (
            <div key={`detail:${pod.podId}`} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium text-fg-2">{pod.podName}</span>
              <span className="font-mono">Background service: {pod.daemonVersion}</span>
              <span className="font-mono">App: {pod.desktopInstalled ? (pod.desktopVersion ?? "Installed") : "Not installed"}</span>
              {pod.error && <span className="break-all font-mono text-warn">{pod.error}</span>}
            </div>
          ))}
          {status.clients.map((item) => {
            const podName = status.pods.find((pod) => pod.podId === item.connectedPodId)?.podName ?? item.connectedPodId;
            return (
              <div key={`detail-client:${item.clientId}`} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium text-fg-2">{item.hostname || item.clientKind}</span>
                <span>Connected to {podName}</span>
                <span className="font-mono">{item.platform} · v{item.version}</span>
              </div>
            );
          })}
        </div>
      </details>
    </div> : <EmptyState compact icon={Download} title="No devices reported yet" />)}
  </Panel>;
}
