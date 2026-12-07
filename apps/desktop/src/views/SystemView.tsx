import { useCallback, useEffect, useState } from "react";
import { Activity, ArrowUpRight, Check, Chrome, Copy, Cpu, Globe, Laptop, Plus, RefreshCw, Server, Settings2, Square, X } from "lucide-react";
import { isSyncActive, isTerminalRunStatus, type AgentRun, type DaemonSystemOutput, type MeshPeerState, type PeerSyncProgress, type PodNode } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { AddPodModal } from "../components/AddPodModal";
import { cx, Dot, EmptyState, Modal, Panel, Pill, ProgressBar, RoleAvatar, Segmented, Spinner, useAction, ViewHeader, type Tone } from "../components/ui";
import { age, compact, recentRuns, runDuration, shortTime, syncedText, syncStatsText, textLabel, usd } from "../lib/presentation";
import { SystemIntegrations } from "./SystemIntegrations";
import { SystemUpdates } from "./SystemUpdates";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

const integer = new Intl.NumberFormat();

function Kpi({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: Tone }) {
  return <div className="card flex flex-col gap-1 px-4 py-3.5">
    <span className="flex items-center gap-1.5 text-xs text-fg-3">{tone && <span className={cx("size-1.5 rounded-full", tone === "ok" ? "bg-ok animate-pulse-dot" : "bg-fg-3")} />}{label}</span>
    <span className="text-[26px] leading-8 font-semibold tracking-[-0.02em] text-fg tnum">{value}</span>
    <span className="truncate text-2xs text-fg-3 tnum">{detail}</span>
  </div>;
}

type MeshStatus = DaemonSystemOutput<"mesh.status">;
type JoinInfo = DaemonSystemOutput<"mesh.join_info">;

const browserLabel = { chrome_extension: "Chrome", managed_playwright: "Playwright" } as const;
const podTone = (status?: PodNode["status"]): Tone => status === "online" ? "ok" : status === "degraded" ? "warn" : "quiet";
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

interface PodRow {
  key: string;
  pod?: PodNode;
  peer?: MeshPeerState;
  self: boolean;
}

/** Pods known to this pod's registry, plus configured peers that never answered. */
function podRows(selfId: string | undefined, pods: PodNode[], peers: MeshPeerState[]): PodRow[] {
  const rows: PodRow[] = pods.map((pod) => ({
    key: pod.id, pod, self: pod.id === selfId,
    peer: peers.find((peer) => peer.podId === pod.id) ?? peers.find((peer) => peer.baseUrl === pod.baseUrl),
  }));
  for (const peer of peers) {
    if (!rows.some((row) => row.peer === peer)) rows.push({ key: peer.baseUrl, peer, self: false });
  }
  return rows.sort((a, b) => Number(b.self) - Number(a.self));
}

function progressFor(row: PodRow, progress: Record<string, PeerSyncProgress>): PeerSyncProgress | undefined {
  if (row.self) return undefined;
  return (row.peer && progress[row.peer.baseUrl])
    ?? (row.pod && Object.values(progress).find((item) => item.peerPodId === row.pod?.id));
}

/** Live backfill bar + stats while syncing; "Synced · N ops · 12s ago" when idle. */
export function PeerSyncLine({ progress, now }: { progress: PeerSyncProgress; now: number }) {
  if (isSyncActive(progress)) {
    return <div className="mt-1.5 flex flex-col gap-1">
      <ProgressBar percent={progress.phase === "connecting" ? undefined : progress.percent} label={syncStatsText(progress)} className="max-w-[360px]" />
      <p className="flex items-center gap-2 text-2xs text-fg-2 tnum">
        <span className="truncate">{syncStatsText(progress)}</span>
        {progress.percent !== undefined && <span className="ml-auto shrink-0 font-medium text-fg">{Math.floor(progress.percent)}%</span>}
      </p>
    </div>;
  }
  if (progress.phase === "idle" && progress.lastSyncedAt) {
    return <p className="mt-0.5 flex items-center gap-1 text-2xs text-fg-3 tnum"><Check size={10} className="text-ok" />{syncedText(progress, now)}</p>;
  }
  return null;
}

function JoinCodeModal({ info, close }: { info: JoinInfo; close: () => void }) {
  return <Modal title="Join code" description="Clipboard access was blocked. Copy this code and paste it into Add pod on the other pod." onClose={close} width={500}>
    <div className="flex flex-col gap-3">
      <textarea className="field min-h-[84px] font-mono text-xs break-all" readOnly value={info.joinCode} onFocus={(e) => e.currentTarget.select()} autoFocus />
      <p className="text-xs text-fg-3">Advertises <span className="font-mono text-fg-2">{info.advertiseUrl}</span></p>
      {info.warning && <p className="text-xs text-warn">{info.warning}</p>}
    </div>
  </Modal>;
}

function PodsPanel({ browserStatus, browserLoaded }: { browserStatus?: DaemonSystemOutput<"browser.status">; browserLoaded: boolean }) {
  const { session, pods: storePods, callSystem, refreshLive, notify, syncProgress } = useHelmStore(useShallow((state) => ({
    session: state.session, pods: state.pods, callSystem: state.callSystem, refreshLive: state.refreshLive, notify: state.notify, syncProgress: state.syncProgress,
  })));
  const [now, setNow] = useState(() => Date.now());
  const [mesh, setMesh] = useState<{ session: number; status: MeshStatus }>();
  const [adding, setAdding] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manualCode, setManualCode] = useState<JoinInfo>();
  const [busyRow, setBusyRow] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const copy = useAction();
  const status = mesh?.session === session ? mesh.status : undefined;

  const loadMesh = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await callSystem("mesh.status", {}, signal);
      if (!signal?.aborted) setMesh({ session, status: next });
    } catch { /* older pods without mesh.status: fall back to the store's pods */ }
  }, [callSystem, session]);

  useEffect(() => {
    const controller = new AbortController();
    void loadMesh(controller.signal);
    const timer = setInterval(() => void loadMesh(controller.signal), 10_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [loadMesh]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  const rows = podRows(status?.podId, status?.pods ?? storePods, status?.peers ?? []);

  async function copyJoinCode() {
    const info = await callSystem("mesh.join_info", {});
    try {
      await navigator.clipboard.writeText(info.joinCode);
    } catch {
      setManualCode(info);
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
    notify(info.warning ? `Join code copied. ${info.warning}` : `Join code copied · advertises ${info.advertiseUrl}`);
  }

  async function syncRow(row: PodRow) {
    setBusyRow(row.key);
    try {
      const { results } = await callSystem("mesh.sync", {});
      const result = row.peer ? results[row.peer.baseUrl] : undefined;
      if (result && "error" in result) notify(`Sync with ${row.pod?.name ?? row.peer?.baseUrl} failed: ${result.error}`);
      else notify(result ? `Synced ${row.pod?.name ?? "pod"} · pulled ${result.pulled}, pushed ${result.pushed} ops` : "Mesh synced");
      await Promise.all([loadMesh(), refreshLive()]);
    } catch (error) {
      notify(errorText(error));
    } finally {
      setBusyRow(undefined);
    }
  }

  async function removeRow(row: PodRow) {
    const name = row.pod?.name ?? row.peer?.baseUrl ?? "this pod";
    setConfirming(undefined);
    setBusyRow(row.key);
    try {
      await callSystem("mesh.remove_peer", row.pod ? { podId: row.pod.id, ...(row.peer ? { url: row.peer.baseUrl } : {}) } : { url: row.peer!.baseUrl });
      notify(`Removed ${name}`);
      await Promise.all([loadMesh(), refreshLive()]);
    } catch (error) {
      notify(errorText(error));
    } finally {
      setBusyRow(undefined);
    }
  }

  return <Panel title="Pods & browser routing" icon={Server} actions={<>
    {status && <span className="mr-1 hidden font-mono text-2xs text-fg-3 md:inline" title="This pod's advertised URL">{hostOf(status.advertiseUrl)}</span>}
    <button className="btn h-7 px-2.5 text-xs" disabled={copy.busy} onClick={() => void copy.run(copyJoinCode)} title="Copy this pod's join code for another pod">
      {copied ? <Check size={12} className="text-ok" /> : copy.busy ? <Spinner size={12} /> : <Copy size={12} />}{copied ? "Copied" : "Copy join code"}</button>
    <button className="btn btn-primary h-7 px-2.5 text-xs" onClick={() => setAdding(true)}><Plus size={12} strokeWidth={2.2} /> Add pod</button>
  </>}>
    <div className="grid grid-cols-1 divide-y divide-line lg:grid-cols-2 lg:divide-x lg:divide-y-0">
      <div className="flex flex-col">{rows.map((row) => {
        const { pod, peer } = row;
        const unreachable = !pod && !!peer;
        const tone: Tone = unreachable ? (peer.lastError ? "bad" : "quiet") : podTone(pod?.status);
        const statusText = unreachable ? (peer.lastError ? "Unreachable" : "Connecting") : pod?.status === "online" ? "Online" : pod?.status === "degraded" ? "Degraded" : "Offline";
        const address = pod?.tailscaleIp ? `tailscale ${pod.tailscaleIp}` : hostOf(peer?.baseUrl ?? pod?.baseUrl ?? "");
        const busy = busyRow === row.key;
        const progress = progressFor(row, syncProgress);
        const syncing = !!progress && isSyncActive(progress);
        return <div key={row.key} className="group flex items-center gap-3 border-b border-line px-4 py-3 last:border-0">
          <span className="relative grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2">
            {pod?.tailscaleIp || (peer && !row.self) ? <Globe size={14} /> : <Laptop size={14} />}
            <Dot tone={tone} pulse={tone === "ok"} className="absolute -right-0.5 -bottom-0.5 ring-2 ring-surface" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <span className="truncate">{pod?.name ?? peer?.podName ?? hostOf(peer?.baseUrl ?? "")}</span>
              {row.self && <span className="text-2xs font-normal text-fg-3">This pod</span>}
              {pod?.isAnchor && <Pill title="Holds the anchor lease (runs cron and connectors)">Anchor</Pill>}
              {pod?.capabilities.browsers.map((browser) => <Pill key={browser} tone="info">{browserLabel[browser]}</Pill>)}
            </p>
            <p className="truncate font-mono text-2xs text-fg-3" title={peer?.lastError ?? peer?.baseUrl ?? pod?.baseUrl}>
              {address}{pod ? ` · ${pod.capabilities.os}/${pod.capabilities.arch}` : ""}
              {peer?.source === "heartbeat" ? " · joined you" : ""}
              {peer?.lastError && peer.failures > 0 ? ` · ${peer.lastError}` : ""}
            </p>
            {progress && <PeerSyncLine progress={progress} now={now} />}
          </div>
          <span className={cx("shrink-0 text-xs", tone === "ok" ? "text-ok" : tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : "text-fg-3")}>{statusText}</span>
          {!row.self && <span className="flex shrink-0 items-center gap-0.5">
            {peer && <button className="icon-btn size-7" title={syncing ? "Syncing…" : "Sync now"} aria-label={`Sync with ${pod?.name ?? peer.baseUrl}`}
              disabled={!!busyRow || syncing} onClick={() => void syncRow(row)}>
              {busy || syncing ? <Spinner size={12} /> : <RefreshCw size={13} />}</button>}
            {confirming === row.key
              ? <button className="btn btn-danger h-7 px-2 text-xs" autoFocus disabled={!!busyRow} onBlur={() => setConfirming(undefined)}
                  title="Stops syncing with this pod until you add it again" onClick={() => void removeRow(row)}>Remove?</button>
              : <button className="icon-btn size-7 opacity-50 group-hover:opacity-100 hover:text-bad" title="Remove pod" aria-label={`Remove ${pod?.name ?? peer?.baseUrl}`}
                  disabled={!!busyRow} onClick={() => setConfirming(row.key)}><X size={13} /></button>}
          </span>}
        </div>;
      })}
        {rows.length <= 1 && <div className="flex flex-col items-start gap-2 px-4 py-4">
          <p className="text-sm text-fg-2">Running solo.</p>
          <p className="text-xs text-fg-3">Add another pod (a laptop, a server on Tailscale) to share tasks, agents and memory, and to fail browser work over to its Chrome.</p>
          <button className="btn mt-1 h-7 px-2.5 text-xs" onClick={() => setAdding(true)}><Plus size={12} /> Add pod</button>
        </div>}
      </div>
      <div className="flex flex-col gap-3 p-4">
        {browserStatus ? <>
          <div className="flex items-center gap-3"><Chrome size={15} className="text-fg-3" /><span className="flex-1 text-sm">Chrome extension</span>
            <Pill tone={browserStatus.chrome.connected ? "ok" : "quiet"}>{browserStatus.chrome.connected ? `Connected · ${browserStatus.chrome.delegatedTabs} delegated` : "Not connected"}</Pill></div>
          <div className="flex items-center gap-3"><Cpu size={15} className="text-fg-3" /><span className="flex-1 text-sm">Managed Playwright</span>
            <Pill tone={browserStatus.managed.running ? "ok" : browserStatus.managed.available ? "info" : "quiet"}>{browserStatus.managed.running ? "Running" : browserStatus.managed.available ? "Available" : "Unavailable"}</Pill></div>
          {browserStatus.peers.length > 0 && <div className="flex items-center gap-3"><Globe size={15} className="text-fg-3" /><span className="flex-1 text-sm">Peer browsers</span>
            <span className="text-xs text-fg-3 tnum">{browserStatus.peers.length} pods</span></div>}
          {browserStatus.tabs.length > 0 && <div className="flex flex-col gap-1 rounded-lg border border-line bg-field p-2">{browserStatus.tabs.slice(0, 5).map((tab) =>
            <p key={`${tab.sessionId}-${tab.url}`} className="flex items-center gap-2 truncate text-xs text-fg-2"><span className={cx("size-1.5 shrink-0 rounded-full", tab.paused ? "bg-warn" : "bg-ok")} />
              <span className="truncate">{tab.title || tab.url}</span>{tab.paused && <span className="text-fg-3">· human takeover</span>}</p>)}</div>}
        </> : browserLoaded ? <p className="text-sm text-fg-3">Browser status unavailable on this pod.</p> : <div className="grid h-16 place-items-center"><Spinner /></div>}
      </div>
    </div>
    {adding && <AddPodModal close={() => setAdding(false)} onPaired={(result) => {
      notify(result.syncing
        ? `Paired with ${result.podName ?? result.peerUrl}${result.meshTokenChanged ? " · joined its mesh" : ""} · backfill continues in the background`
        : `Paired with ${result.podName ?? result.peerUrl} · pulled ${result.syncedOps.pulled}, pushed ${result.syncedOps.pushed} ops${result.meshTokenChanged ? " · joined its mesh" : ""}`);
      void Promise.all([loadMesh(), refreshLive()]);
    }} />}
    {manualCode && <JoinCodeModal info={manualCode} close={() => setManualCode(undefined)} />}
  </Panel>;
}

const finishedTone: Partial<Record<AgentRun["status"], Tone>> = { completed: "ok", failed: "bad", cancelled: "quiet" };

function RecentRunRow({ run, role, task, pod, openThread }: {
  run: AgentRun; role?: { name: string; slug: string }; task?: { key: string; title: string }; pod?: PodNode; openThread: (id: AgentRun["threadId"]) => void;
}) {
  return <tr className="group border-b border-line align-top last:border-0 hover:bg-hover">
    <td className="px-4 py-2.5"><span className="flex items-center gap-2"><RoleAvatar slug={role?.slug} size="sm" />
      <span className="min-w-0"><span className="block truncate font-medium">{role?.name ?? "Agent"}</span><span className="block truncate font-mono text-2xs text-fg-3">{run.model}</span></span></span></td>
    <td className="max-w-[300px] px-4 py-2.5">
      <button className="flex max-w-full items-center gap-1.5 text-left hover:text-fg" title="Open thread" onClick={() => openThread(run.threadId)}>
        {task && <span className="shrink-0 font-mono text-2xs text-fg-3">{task.key}</span>}
        <span className="truncate text-fg-2">{task?.title ?? run.summary ?? "Thread run"}</span><ArrowUpRight size={11} className="shrink-0 text-fg-3" /></button>
      {run.status === "failed" && <p className="mt-1 line-clamp-2 text-xs text-bad selectable" title={run.error}>{run.error?.trim() || "Failed without an error message"}</p>}
    </td>
    <td className="px-4 py-2.5 text-fg-2">{pod?.name ?? "—"}</td>
    <td className="px-4 py-2.5"><Pill tone={finishedTone[run.status] ?? "quiet"}>{textLabel(run.status)}</Pill></td>
    <td className="px-4 py-2.5 text-right text-fg-2 tnum">{runDuration(run)}</td>
    <td className="px-4 py-2.5 text-right text-2xs text-fg-3 tnum">{shortTime(run.finishedAt ?? run.startedAt)}</td>
  </tr>;
}

export function SystemView({ openSettings }: { openSettings: () => void }) {
  const { session, runs, roles, tasks, pods, call, callSystem, openTask, openThread, streamOnline, podsFocus, updatesFocus, openUpdates } = useHelmStore(useShallow((state) => ({
    session: state.session, runs: state.runs, roles: state.roles, tasks: state.tasks, pods: state.pods, call: state.call, callSystem: state.callSystem,
    openTask: state.openTask, openThread: state.openThread, streamOnline: state.streamOnline, podsFocus: state.podsFocus,
    updatesFocus: state.updatesFocus, openUpdates: state.openUpdates,
  })));
  const [runView, setRunView] = useState<"active" | "recent">("active");
  useEffect(() => {
    if (!podsFocus) return;
    const frame = requestAnimationFrame(() => document.getElementById("system-pods")?.scrollIntoView({ behavior: "smooth", block: "start" }));
    return () => cancelAnimationFrame(frame);
  }, [podsFocus]);
  useEffect(() => {
    if (!updatesFocus) return;
    const frame = requestAnimationFrame(() => document.getElementById("system-updates")?.scrollIntoView({ behavior: "smooth", block: "start" }));
    return () => cancelAnimationFrame(frame);
  }, [updatesFocus]);
  const [browser, setBrowser] = useState<{ session: number; status?: DaemonSystemOutput<"browser.status"> }>();
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const status = await callSystem("browser.status", {}, controller.signal);
        if (!controller.signal.aborted) setBrowser({ session, status });
      } catch {
        if (!controller.signal.aborted) setBrowser({ session });
      }
    }
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [callSystem, session]);
  const browserStatus = browser?.session === session ? browser.status : undefined;
  const active = runs.filter((run) => !isTerminalRunStatus(run.status)).sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  const recent = recentRuns(runs);
  const failedRecent = recent.filter((run) => run.status === "failed").length;
  const totals = runs.reduce((total, run) => ({
    tokens: total.tokens + run.inputTokens + run.outputTokens, cached: total.cached + run.cachedTokens, cost: total.cost + run.estimatedCostUsd,
  }), { tokens: 0, cached: 0, cost: 0 });
  const online = pods.filter((pod) => pod.status === "online").length;
  const usage = roles.map((role) => {
    const roleRuns = runs.filter((run) => run.agentId === role.id);
    return { role, tokens: roleRuns.reduce((sum, run) => sum + run.inputTokens + run.outputTokens, 0), cost: roleRuns.reduce((sum, run) => sum + run.estimatedCostUsd, 0), count: roleRuns.length };
  }).filter((item) => item.count > 0).sort((a, b) => b.tokens - a.tokens);

  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title="System" icon={Settings2}>
      <button className="btn" onClick={openUpdates}>Updates</button>
      <button className="btn" onClick={openSettings}><Server size={13} /> Pod settings</button>
    </ViewHeader>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1320px] flex-col gap-4 p-5">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Kpi label="Active runs" value={integer.format(active.length)} detail={`${integer.format(runs.length)} runs loaded`} tone={active.length ? "ok" : undefined} />
          <Kpi label="Total tokens" value={compact.format(totals.tokens)} detail={`${compact.format(totals.cached)} cached`} />
          <Kpi label="Est. spend" value={usd.format(totals.cost)} detail="Across loaded runs · ACP harnesses bill separately" />
          <Kpi label="Online pods" value={`${online}/${pods.length || 1}`} detail={streamOnline ? "Event stream live" : "Event stream reconnecting"} tone={streamOnline ? "ok" : undefined} />
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <Panel title="Live run registry" icon={Activity} className="xl:col-span-2" actions={<Segmented label="Runs" size="sm" value={runView} onChange={setRunView} options={[
            { value: "active", label: "Active", count: active.length },
            { value: "recent", label: <>Recent{failedRecent > 0 && <span className="size-1.5 rounded-full bg-bad" aria-label={`${failedRecent} failed`} />}</>, count: recent.length },
          ]} />}>
            {runView === "active" ? active.length ? <table className="w-full text-sm">
              <thead><tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
                <th className="px-4 py-2 font-medium">Agent</th><th className="px-4 py-2 font-medium">Work</th><th className="px-4 py-2 font-medium">Pod</th>
                <th className="px-4 py-2 font-medium">Status</th><th className="px-4 py-2 text-right font-medium">Tokens</th><th className="w-20 px-4 py-2" /></tr></thead>
              <tbody>{active.map((run) => {
                const role = roles.find((item) => item.id === run.agentId);
                const task = tasks.find((item) => item.id === run.taskId);
                return <tr key={run.id} className="group border-b border-line last:border-0 hover:bg-hover">
                  <td className="px-4 py-2.5"><span className="flex items-center gap-2"><RoleAvatar slug={role?.slug} size="sm" live={run.status === "running"} />
                    <span className="min-w-0"><span className="block truncate font-medium">{role?.name ?? "Agent"}</span><span className="block truncate font-mono text-2xs text-fg-3">{run.model}</span></span></span></td>
                  <td className="max-w-[260px] px-4 py-2.5"><button className="flex max-w-full items-center gap-1.5 text-left hover:text-fg" onClick={() => run.taskId ? openTask(run.taskId) : openThread(run.threadId)}>
                    {task && <span className="shrink-0 font-mono text-2xs text-fg-3">{task.key}</span>}
                    <span className="truncate text-fg-2">{task?.title ?? run.summary ?? "Thread run"}</span><ArrowUpRight size={11} className="shrink-0 text-fg-3" /></button></td>
                  <td className="px-4 py-2.5 text-fg-2">{pods.find((pod) => pod.id === run.podId)?.name ?? "—"}</td>
                  <td className="px-4 py-2.5"><Pill tone={run.status === "running" ? "info" : run.status === "waiting_decision" ? "warn" : "quiet"}>{textLabel(run.status)}</Pill>
                    {run.startedAt && <span className="ml-2 text-2xs text-fg-3 tnum">{age(run.startedAt)}</span>}</td>
                  <td className="px-4 py-2.5 text-right text-fg-2 tnum">{compact.format(run.inputTokens + run.outputTokens)}</td>
                  <td className="px-4 py-2.5 text-right"><button className="btn btn-danger h-6 px-2 text-xs opacity-60 group-hover:opacity-100" disabled={action.busy} onClick={() => void action.run(async () => {
                    const result = await call("runs.cancel", { runId: run.id });
                    useHelmStore.setState((state) => ({ runs: upsert(state.runs, result.run) }));
                  })}><Square size={9} fill="currentColor" /> Stop</button></td>
                </tr>;
              })}</tbody>
            </table> : <EmptyState compact icon={Activity} title="No runs in flight">Agents start runs when you dispatch a task, message them, or an event routes to them.</EmptyState>
              : recent.length ? <div className="max-h-[420px] overflow-y-auto"><table className="w-full text-sm">
                <thead className="sticky top-0 bg-surface"><tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
                  <th className="px-4 py-2 font-medium">Agent</th><th className="px-4 py-2 font-medium">Work</th><th className="px-4 py-2 font-medium">Pod</th>
                  <th className="px-4 py-2 font-medium">Status</th><th className="px-4 py-2 text-right font-medium">Duration</th><th className="px-4 py-2 text-right font-medium">Finished</th></tr></thead>
                <tbody>{recent.map((run) => <RecentRunRow key={run.id} run={run} role={roles.find((item) => item.id === run.agentId)}
                  task={tasks.find((item) => item.id === run.taskId)} pod={pods.find((pod) => pod.id === run.podId)} openThread={openThread} />)}</tbody>
              </table></div> : <EmptyState compact icon={Activity} title="No finished runs loaded">Completed, failed and cancelled runs show up here with their errors.</EmptyState>}
          </Panel>
          <Panel title="Usage by role" icon={Cpu}>
            {usage.length ? <div className="flex flex-col gap-3 p-4">{usage.map(({ role, tokens, cost }) => <div key={role.id} className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-sm"><RoleAvatar slug={role.slug} size="sm" /><span className="flex-1 truncate">{role.name}</span>
                <span className="text-xs text-fg-2 tnum">{compact.format(tokens)}</span><span className="w-14 text-right text-xs text-fg-3 tnum">{usd.format(cost)}</span></div>
              <div className="h-1 overflow-hidden rounded-full bg-field"><div className="h-full rounded-full bg-fg-2" style={{ width: `${Math.max(2, (tokens / (totals.tokens || 1)) * 100)}%` }} /></div>
            </div>)}</div> : <EmptyState compact icon={Cpu} title="No usage yet" />}
          </Panel>
        </div>

        <div id="system-pods" className="scroll-mt-5">
          <PodsPanel browserStatus={browserStatus} browserLoaded={browser?.session === session} />
        </div>

        <section id="system-updates" className="scroll-mt-5" aria-label="Updates"><SystemUpdates /></section>

        <SystemIntegrations key={session} />
      </div>
    </div>
  </div>;
}
