import { DEFAULT_DAEMON } from "../lib/helm-client";
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import {
  Activity, ArrowUpRight, BookOpen, Bot, Brain, Check, Chrome, Cloud, Copy, Cpu, Download, Globe, KeyRound, Keyboard, Laptop, Lock, Mic, MoonStar, Play, Plug, Plus, RefreshCw, Repeat, RotateCcw, Server, Settings2, SlidersHorizontal, Square, Terminal, X,
  type LucideIcon,
} from "lucide-react";
import { isSyncActive, isTerminalRunStatus, type AgentRun, type DaemonSystemOutput, type MeshPeerState, type PeerSyncProgress, type PodNode } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { AddPodModal } from "../components/AddPodModal";
import { ResizeHandle, useResizablePane } from "../components/ResizeHandle";
import { SecretRequestsStrip } from "../components/SecretRequestCard";
import { cx, Dot, EmptyState, Modal, Panel, Pill, ProgressBar, Segmented, Spinner, Toggle, useAction, ViewHeader, type Tone } from "../components/ui";
import { urlHost } from "../lib/browser";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { useHelmAppLink } from "../lib/helm-app";
import { getDesktopBridge, isDesktop, type DesktopCliInstallStatus } from "../lib/desktop-bridge";
import type { LocalPodStatus } from "../lib/local-pod";
import { age, compact, recentRuns, runDuration, shortTime, syncedText, syncStatsText, textLabel, usd } from "../lib/presentation";
import { BrowserSettings } from "./BrowserSettings";
import { DictationSettings } from "./DictationSettings";
import { HabitsSettings } from "./HabitsSettings";
import { MemoryView } from "./MemoryView";
import { PermissionsSettings } from "./PermissionsSettings";
import { QuietTimeSettings } from "./QuietTimeSettings";
import { HubSettings } from "./HubSettings";
import { InternalModelSettings } from "./InternalModelSettings";
import { GeneralSettings } from "./SettingsGeneral";
import { ShortcutsSettings } from "./ShortcutsSettings";
import { SkillsSettings } from "./SkillsSettings";
import { BrowserControlPanel, CliPanel, HarnessesPanel, ImportersPanel, IntegrationsSettings, SecretsPanel } from "./SystemIntegrations";
import { SystemUpdates } from "./SystemUpdates";
import { errorText, upsert, useHelmStore, type SettingsTab } from "../store/useHelmStore";

const integer = new Intl.NumberFormat();

function Kpi({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: Tone }) {
  return <div className="card flex flex-col gap-1 px-4 py-3.5">
    <span className="flex items-center gap-1.5 text-xs text-fg-3">{tone && <span className={cx("size-1.5 rounded-full", tone === "ok" ? "bg-ok" : "bg-fg-3")} />}{label}</span>
    <span className="text-[26px] leading-8 font-semibold tracking-[-0.02em] text-fg tnum">{value}</span>
    <span className="truncate text-2xs text-fg-3 tnum">{detail}</span>
  </div>;
}

type MeshStatus = DaemonSystemOutput<"mesh.status">;
type JoinInfo = DaemonSystemOutput<"mesh.join_info">;

const browserLabel = { chrome_extension: "Chrome", managed_playwright: "Playwright" } as const;
const podTone = (status?: PodNode["status"]): Tone => status === "online" ? "ok" : status === "degraded" ? "warn" : "quiet";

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

type BrowserStatus = DaemonSystemOutput<"browser.status">;

/** Browser routing status for this pod, polled while the Pods page is open. */
function useBrowserStatus() {
  const { session, callSystem } = useHelmStore(useShallow((state) => ({ session: state.session, callSystem: state.callSystem })));
  const [browser, setBrowser] = useState<{ session: number; status?: BrowserStatus }>();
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
  return { browserStatus: browser?.session === session ? browser.status : undefined, browserLoaded: browser?.session === session };
}

/** Connected pods, live mesh sync progress, pairing, and browser routing. */
export function PodsPanel() {
  const { browserStatus, browserLoaded } = useBrowserStatus();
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
    {status && <span className="mr-1 hidden font-mono text-2xs text-fg-3 md:inline" title="This pod's advertised URL">{urlHost(status.advertiseUrl)}</span>}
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
        const address = pod?.tailscaleIp ? `tailscale ${pod.tailscaleIp}` : urlHost(peer?.baseUrl ?? pod?.baseUrl ?? "");
        const busy = busyRow === row.key;
        const progress = progressFor(row, syncProgress);
        const syncing = !!progress && isSyncActive(progress);
        return <div key={row.key} className="group flex items-center gap-3 border-b border-line px-4 py-3 last:border-0">
          <span className="relative grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2">
            {pod?.tailscaleIp || (peer && !row.self) ? <Globe size={14} /> : <Laptop size={14} />}
            <Dot tone={tone} className="absolute -right-0.5 -bottom-0.5 ring-2 ring-surface" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <span className="truncate">{pod?.name ?? peer?.podName ?? urlHost(peer?.baseUrl ?? "")}</span>
              {row.self && <span className="text-2xs font-normal text-fg-3">This pod</span>}
              {pod?.isAnchor && <Pill title="Holds the anchor lease (runs cron and connectors)">Anchor</Pill>}
              {pod?.capabilities.browsers.map((browser) => <Pill key={browser} tone="info">{browserLabel[browser]}</Pill>)}
            </p>
            <p className="truncate font-mono text-2xs text-fg-3" title={peer?.lastError ?? peer?.baseUrl ?? pod?.baseUrl}>
              {address}{pod ? ` · ${pod.capabilities.os}/${pod.capabilities.arch}` : ""}
              {peer?.source === "hub" ? " · via Helm Hub" : peer?.source === "heartbeat" ? " · joined you" : ""}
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
              : <button className="icon-btn size-7 opacity-50 group-hover:opacity-100 focus-visible:opacity-100 hover:text-bad" title="Remove pod" aria-label={`Remove ${pod?.name ?? peer?.baseUrl}`}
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

export function localEngineState(pod: LocalPodStatus | null): { label: string; tone: Tone } {
  if (pod?.running) return pod.managed ? { label: "Running · managed by Helm", tone: "ok" } : { label: "Running externally", tone: "info" };
  if (pod?.unresponsive) return { label: "Unresponsive", tone: "bad" };
  if (pod?.otherService) return { label: "Port in use", tone: "warn" };
  return { label: "Stopped", tone: "quiet" };
}

/** Presentational Local engine card (exported for tests). */
export function LocalEngineCard({ pod, starting, stopping, autoStart, onStart, onStop, onAutoStart, onForceRestart, cli, installingCli, onInstallCli }: {
  pod: LocalPodStatus | null; starting: boolean; stopping: boolean; autoStart: boolean;
  onStart: () => void; onStop: () => void; onAutoStart: (enabled: boolean) => void; onForceRestart?: () => void;
  cli?: DesktopCliInstallStatus | null; installingCli?: boolean; onInstallCli?: () => void;
}) {
  const developerMode = useIsDeveloperMode();
  const state = localEngineState(pod);
  const canStart = !pod || pod.bundled;
  const unresponsive = !pod?.running && !!pod?.unresponsive;
  const portInUse = !pod?.running && !unresponsive && !!pod?.otherService;
  const blocker = pod?.blockingPid !== undefined ? `${pod.blockingCommand ?? "process"}, PID ${pod.blockingPid}` : undefined;
  return <Panel title="Local engine (this computer)" icon={Laptop} actions={<Pill tone={state.tone}>{starting ? "Starting…" : state.label}</Pill>}>
    <div className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm text-fg-2">Helm runs <span className="font-mono">helmd</span> right here at <span className="font-mono text-fg-3">{urlHost(pod?.url ?? DEFAULT_DAEMON)}</span> for instant, local-first work. Paired remote pods stay optional and sync in the background.</p>
          {pod?.running && !pod.managed && <p className="mt-1 text-xs text-fg-3">Another helmd is already serving this computer, so Helm uses it and leaves it running.</p>}
          {pod && !pod.bundled && <p className="mt-1 text-xs text-fg-3">No bundled helmd was found. Install Helm Desktop from a release, or run <span className="font-mono">helmd</span> yourself.</p>}
          {unresponsive && <p className="mt-1 text-xs text-fg-3">Something is holding port 4242 but not answering{blocker ? ` (${blocker})` : ""}. Force restart stops a hung helmd and starts a fresh one; it never stops other apps.</p>}
          {portInUse && <p className="mt-1 text-xs text-fg-3">Another app{blocker ? ` (${blocker})` : ""} is using port 4242, so Helm cannot start its engine there. Quit that app or free the port, then start again.</p>}
          {pod?.error && !pod.running && (pod.bundled || unresponsive || portInUse) && <p role="alert" className="mt-1 line-clamp-3 text-xs text-bad selectable" title={pod.error}>{pod.error}</p>}
        </div>
        {pod?.running && pod.managed
          ? <button className="btn h-7 shrink-0 px-2.5 text-xs" disabled={stopping} onClick={onStop}>
              {stopping ? <Spinner size={12} /> : <Square size={9} fill="currentColor" />} Stop</button>
          : unresponsive
            ? <button className="btn btn-primary h-7 shrink-0 px-2.5 text-xs" disabled={starting || !onForceRestart} onClick={onForceRestart}>
                {starting ? <Spinner size={12} /> : <RotateCcw size={11} />} Force restart</button>
            : portInUse
              ? <button className="btn h-7 shrink-0 px-2.5 text-xs" disabled={starting || !canStart} onClick={onStart} title="Check again">
                  {starting ? <Spinner size={12} /> : <Play size={11} />} Retry</button>
              : !pod?.running && <button className="btn btn-primary h-7 shrink-0 px-2.5 text-xs" disabled={starting || !canStart} onClick={onStart}>
                  {starting ? <Spinner size={12} /> : <Play size={11} />} Start</button>}
      </div>
      <Toggle checked={autoStart} onChange={onAutoStart} name="localPodAutoStart" label="Start automatically when Helm opens"
        description="In auto mode (or when this computer's pod is pinned) Helm starts its local engine at launch. A remote pinned pod is never overridden." />
      {developerMode && cli?.supported && (
        <div className="flex items-start gap-3 border-t border-line pt-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-fg">Shell command (<span className="font-mono">helm</span>)</span>
              {cli.inSystemPath
                ? <Pill tone="ok">Installed</Pill>
                : cli.installed
                  ? <Pill tone="info">User PATH</Pill>
                  : cli.conflictPath
                    ? <Pill tone="warn">Conflict</Pill>
                    : <Pill tone="quiet">Not in PATH</Pill>}
            </div>
            <p className="mt-1 text-xs text-fg-3">
              {cli.detail ?? "Link the bundled helm CLI into your shell PATH for commands like helm hub login and helm d."}
            </p>
          </div>
          {!cli.inSystemPath && onInstallCli && (
            <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" disabled={installingCli} onClick={onInstallCli}>
              {installingCli ? <Spinner size={12} /> : <Terminal size={11} />}
              {cli.installed ? "Install in /usr/local/bin" : "Install helm CLI"}
            </button>
          )}
        </div>
      )}
    </div>
  </Panel>;
}

/** Settings → Pods & Mesh: the helmd Helm Desktop manages on this computer. */
export function LocalEnginePanel() {
  const { localPod, startingLocalPod, localPodAutoStart, startLocalPod, stopLocalPod, forceRestartLocalPod, refreshLocalPodStatus, setLocalPodAutoStart, notify } = useHelmStore(useShallow((state) => ({
    localPod: state.localPod, startingLocalPod: state.startingLocalPod, localPodAutoStart: state.localPodAutoStart, startLocalPod: state.startLocalPod,
    stopLocalPod: state.stopLocalPod, forceRestartLocalPod: state.forceRestartLocalPod, refreshLocalPodStatus: state.refreshLocalPodStatus, setLocalPodAutoStart: state.setLocalPodAutoStart, notify: state.notify,
  })));
  const [stopping, setStopping] = useState(false);
  const [cli, setCli] = useState<DesktopCliInstallStatus | null>(null);
  const [installingCli, setInstallingCli] = useState(false);
  useEffect(() => {
    const refresh = () => void refreshLocalPodStatus().catch(() => {});
    refresh();
    const timer = setInterval(refresh, 10_000);
    return () => clearInterval(timer);
  }, [refreshLocalPodStatus]);
  useEffect(() => {
    const api = getDesktopBridge()?.cli;
    if (!api) return;
    let alive = true;
    void api.status().then((status) => { if (alive) setCli(status); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  if (!localPod && !isDesktop()) return null;
  const installCli = () => {
    const api = getDesktopBridge()?.cli;
    if (!api) return;
    setInstallingCli(true);
    void api.install()
      .then((status) => {
        setCli(status);
        if (status.inSystemPath) notify(`Installed helm CLI at ${status.installedPath}`);
        else if (status.detail) notify(status.detail);
      })
      .catch((error) => notify(errorText(error)))
      .finally(() => setInstallingCli(false));
  };
  return <LocalEngineCard pod={localPod} starting={startingLocalPod} stopping={stopping} autoStart={localPodAutoStart}
    onStart={() => void startLocalPod()} onAutoStart={setLocalPodAutoStart} onForceRestart={() => void forceRestartLocalPod()}
    cli={cli} installingCli={installingCli} onInstallCli={installCli}
    onStop={() => {
      setStopping(true);
      void stopLocalPod().catch((error) => notify(errorText(error))).finally(() => setStopping(false));
    }} />;
}

const finishedTone: Partial<Record<AgentRun["status"], Tone>> = { completed: "ok", failed: "bad", cancelled: "quiet" };

function RecentRunRow({ run, task, pod, openThread }: {
  run: AgentRun; task?: { key: string; title: string }; pod?: PodNode; openThread: (id: AgentRun["threadId"]) => void;
}) {
  return <tr className="group border-b border-line align-top last:border-0 hover:bg-hover">
    <td className="max-w-[200px] px-4 py-2.5"><span className="block truncate font-mono text-xs text-fg">{run.model}</span></td>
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


const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** KPIs + live / recent run registry + usage by model. */
function RunsOverview() {
  const { runs, allRuns, loadAllRuns, mode, session, tasks, pods, call, openTask, openThread, streamOnline } = useHelmStore(useShallow((state) => ({
    runs: state.runs, allRuns: state.allRuns, loadAllRuns: state.loadAllRuns, mode: state.mode, session: state.session, tasks: state.tasks, pods: state.pods, call: state.call,
    openTask: state.openTask, openThread: state.openThread, streamOnline: state.streamOnline,
  })));
  const [runView, setRunView] = useState<"active" | "recent">("active");
  const action = useAction();
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  // Totals need every run, and the store normally holds only recent ones: load the rest while this panel is open.
  useEffect(() => {
    if (mode !== "live") return;
    const abort = new AbortController();
    setLoadError(undefined);
    loadAllRuns(abort.signal).catch((error) => { if (!abort.signal.aborted) setLoadError(errorText(error)); });
    return () => {
      abort.abort();
      useHelmStore.setState({ allRuns: false });
    };
  }, [mode, session, attempt, loadAllRuns]);
  const active = runs.filter((run) => !isTerminalRunStatus(run.status)).sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  const recent = recentRuns(runs);
  const failedRecent = recent.filter((run) => run.status === "failed").length;
  const since = Date.now() - WEEK_MS;
  const week = runs.filter((run) => Date.parse(run.startedAt ?? run.finishedAt ?? "") >= since);
  const weekTotals = week.reduce((total, run) => ({
    tokens: total.tokens + run.inputTokens + run.outputTokens, cached: total.cached + run.cachedTokens, cost: total.cost + run.estimatedCostUsd,
  }), { tokens: 0, cached: 0, cost: 0 });
  const allTokens = runs.reduce((sum, run) => sum + run.inputTokens + run.outputTokens, 0);
  const online = pods.filter((pod) => pod.status === "online").length;
  const byModel = new Map<string, { model: string; tokens: number; cost: number; count: number }>();
  for (const run of runs) {
    const model = run.model || "Unknown model";
    const entry = byModel.get(model) ?? { model, tokens: 0, cost: 0, count: 0 };
    entry.tokens += run.inputTokens + run.outputTokens;
    entry.cost += run.estimatedCostUsd;
    entry.count += 1;
    byModel.set(model, entry);
  }
  const usage = [...byModel.values()].sort((a, b) => b.tokens - a.tokens || b.count - a.count);
  const waiting = loadError ? "Run history not loaded" : "Loading run history…";
  const historyPending = loadError
    ? <EmptyState compact icon={Activity} title="Couldn’t load run history" action={<button className="btn btn-sm" onClick={() => setAttempt(attempt + 1)}>Retry</button>}>{loadError}</EmptyState>
    : <div className="grid h-24 place-items-center" role="status" aria-label="Loading run history"><Spinner /></div>;

  return <>
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
      <Kpi label="Active runs" value={integer.format(active.length)} detail={allRuns ? `${integer.format(runs.length)} runs loaded` : waiting} tone={active.length ? "ok" : undefined} />
      <Kpi label="Online pods" value={`${online}/${pods.length || 1}`} detail={streamOnline ? "Event stream live" : "Event stream reconnecting"} tone={streamOnline ? "ok" : undefined} />
      <Kpi label="Tokens · 7 days" value={allRuns ? compact.format(weekTotals.tokens) : "—"} detail={allRuns ? `${compact.format(weekTotals.cached)} cached · ${integer.format(week.length)} runs` : waiting} />
      <Kpi label="Est. cost · 7 days" value={allRuns ? usd.format(weekTotals.cost) : "—"} detail={allRuns ? "ACP harnesses bill separately" : waiting} />
    </div>
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <Panel title="Runs" icon={Activity} className="xl:col-span-2" actions={<Segmented label="Runs" size="sm" value={runView} onChange={setRunView} options={[
        { value: "active", label: "Active", count: active.length },
        { value: "recent", label: <>Recent{allRuns && failedRecent > 0 && <span className="size-1.5 rounded-full bg-bad" aria-label={`${failedRecent} failed`} />}</>, ...(allRuns && { count: recent.length }) },
      ]} />}>
        {runView === "active" ? active.length ? <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead><tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
            <th className="px-4 py-2 font-medium">Model</th><th className="px-4 py-2 font-medium">Work</th><th className="px-4 py-2 font-medium">Pod</th>
            <th className="px-4 py-2 font-medium">Status</th><th className="px-4 py-2 text-right font-medium">Tokens</th><th className="w-20 px-4 py-2" /></tr></thead>
          <tbody>{active.map((run) => {
            const task = tasks.find((item) => item.id === run.taskId);
            return <tr key={run.id} className="group border-b border-line last:border-0 hover:bg-hover">
              <td className="max-w-[200px] px-4 py-2.5"><span className="flex items-center gap-2">
                {run.status === "running" && <span className="size-1.5 shrink-0 rounded-full bg-info" />}
                <span className="min-w-0 truncate font-mono text-xs text-fg">{run.model}</span></span></td>
              <td className="max-w-[260px] px-4 py-2.5"><button className="flex max-w-full items-center gap-1.5 text-left hover:text-fg" onClick={() => run.taskId ? openTask(run.taskId) : openThread(run.threadId)}>
                {task && <span className="shrink-0 font-mono text-2xs text-fg-3">{task.key}</span>}
                <span className="truncate text-fg-2">{task?.title ?? run.summary ?? "Thread run"}</span><ArrowUpRight size={11} className="shrink-0 text-fg-3" /></button></td>
              <td className="px-4 py-2.5 text-fg-2">{pods.find((pod) => pod.id === run.podId)?.name ?? "—"}</td>
              <td className="px-4 py-2.5"><Pill tone={run.status === "running" ? "info" : run.status === "waiting_decision" ? "warn" : "quiet"}>{textLabel(run.status)}</Pill>
                {run.startedAt && <span className="ml-2 text-2xs text-fg-3 tnum">{age(run.startedAt)}</span>}</td>
              <td className="px-4 py-2.5 text-right text-fg-2 tnum">{compact.format(run.inputTokens + run.outputTokens)}</td>
              <td className="px-4 py-2.5 text-right"><button className="btn btn-danger h-6 px-2 text-xs opacity-60 group-hover:opacity-100 focus-visible:opacity-100" disabled={action.busy} onClick={() => void action.run(async () => {
                const result = await call("runs.cancel", { runId: run.id });
                useHelmStore.setState((state) => ({ runs: upsert(state.runs, result.run) }));
              })}><Square size={9} fill="currentColor" /> Stop</button></td>
            </tr>;
          })}</tbody>
        </table></div> : <EmptyState compact icon={Activity} title="No runs in flight">Helm starts runs when you dispatch a task, send a message, or an event triggers a rule.</EmptyState>
          : !allRuns ? historyPending : recent.length ? <div className="max-h-[420px] overflow-auto"><table className="w-full text-sm">
            <thead className="sticky top-0 bg-surface"><tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
              <th className="px-4 py-2 font-medium">Model</th><th className="px-4 py-2 font-medium">Work</th><th className="px-4 py-2 font-medium">Pod</th>
              <th className="px-4 py-2 font-medium">Status</th><th className="px-4 py-2 text-right font-medium">Duration</th><th className="px-4 py-2 text-right font-medium">Finished</th></tr></thead>
            <tbody>{recent.map((run) => <RecentRunRow key={run.id} run={run}
              task={tasks.find((item) => item.id === run.taskId)} pod={pods.find((pod) => pod.id === run.podId)} openThread={openThread} />)}</tbody>
          </table></div> : <EmptyState compact icon={Activity} title="No finished runs loaded">Completed, failed and cancelled runs show up here with their errors.</EmptyState>}
      </Panel>
      <Panel title="Usage by model" icon={Cpu}>
        {!allRuns ? historyPending : usage.length ? <div className="flex flex-col gap-3 p-4">{usage.map(({ model, tokens, cost, count }) => <div key={model} className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-sm"><span className="min-w-0 flex-1 truncate font-mono text-xs text-fg" title={model}>{model}</span>
            <span className="text-2xs text-fg-3 tnum">{integer.format(count)} {count === 1 ? "run" : "runs"}</span>
            <span className="text-xs text-fg-2 tnum">{compact.format(tokens)}</span>
            {cost > 0 && <span className="w-14 text-right text-xs text-fg-3 tnum">{usd.format(cost)}</span>}</div>
          <div className="h-1 overflow-hidden rounded-full bg-field"><div className="h-full rounded-full bg-fg-2" style={{ width: `${Math.max(2, (tokens / (allTokens || 1)) * 100)}%` }} /></div>
        </div>)}</div> : <EmptyState compact icon={Cpu} title="No usage yet" />}
      </Panel>
    </div>
  </>;
}

export const SETTINGS_TABS = [
  { id: "general", label: "General", icon: SlidersHorizontal, description: "Appearance, typing, and which pod this window talks to." },
  { id: "habits", label: "Habits", icon: Repeat, description: "Plain-English standing preferences added to every Helm agent's context, so Helm adapts to how you work." },
  { id: "memory", label: "Memory", icon: Brain, description: "Decisions, preferences, and people Helm remembers across your conversations." },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard, description: "Assign direct keyboard shortcuts to any Web App, screen, or project." },
  { id: "quiet", label: "Quiet Time", icon: MoonStar, description: "Hold non-urgent interruptions during set hours. Agents keep working." },
  { id: "permissions", label: "Permissions", icon: Lock, description: "OS hardware access (mic, camera, screen), per-site allow/block rules, and live OS-vs-site activity log." },
  { id: "dictation", label: "Dictation", icon: Mic, description: "System-wide voice-to-text, smart cleanup, personal dictionary, and crash-safe recording recovery." },
  { id: "browser", label: "Browser", icon: Globe, description: "Pre-installed uBlock Origin, Chrome extensions, search engine, bookmarks, and browsing data." },
  { id: "pods", label: "Pods & Mesh", icon: Server, description: "Paired pods, mesh sync, and browser routing." },
  { id: "hub", label: "Helm Hub", icon: Cloud, description: "Team server: API key, universal webhooks, LLM / dictation proxy, shared scripts, and issue reports." },
  { id: "integrations", label: "Integrations", icon: Plug, description: "Event connectors, routing rules, pending events, and MCP servers." },
  { id: "skills", label: "Skills", icon: BookOpen, description: "On-demand runbooks Helm reads when a task matches, including the built-in browser, builder and general worker skills." },
  { id: "harnesses", label: "Harnesses & Runs", icon: Bot, description: "Helm's internal model, local ACP harnesses, run registry, and token spend." },
  { id: "secrets", label: "Secrets & Data", icon: KeyRound, description: "Pending secret requests, write-only pod secrets, and history imports." },
  { id: "updates", label: "Updates", icon: Download, description: "Helm releases for every pod and connected client." },
] as const satisfies readonly { id: SettingsTab; label: string; icon: LucideIcon; description: string }[];

/** Pages that show less in Ardia say so. */
const IN_ARDIA: Partial<Record<SettingsTab, string>> = {
  general: "The Helm app on this computer, typing, developer options, and crash reports.",
  permissions: "What macOS lets the Helm app use: microphone, camera, screen and Accessibility.",
  dictation: "System-wide voice-to-text, smart cleanup, personal dictionary, and recordings to try again. The Helm app does the listening.",
};

/** Only the active sub-page mounts, so inactive pages never fetch or poll. */
function SettingsPage({ tab }: { tab: SettingsTab }) {
  switch (tab) {
    case "general": return <GeneralSettings />;
    case "shortcuts": return <ShortcutsSettings />;
    case "quiet": return <QuietTimeSettings />;
    case "habits": return <HabitsSettings />;
    case "memory": return <MemoryView embedded />;
    case "permissions": return <PermissionsSettings />;
    case "dictation": return <DictationSettings />;
    case "browser": return <BrowserSettings />;
    case "pods": return <><LocalEnginePanel /><PodsPanel /><BrowserControlPanel /></>;
    case "hub": return <HubSettings />;
    case "integrations": return <IntegrationsSettings />;
    case "skills": return <SkillsSettings />;
    case "harnesses": return <><InternalModelSettings /><HarnessesPanel /><RunsOverview /><CliPanel /></>;
    case "secrets": return <><SecretRequestsStrip /><SecretsPanel /><ImportersPanel /></>;
    case "updates": return <SystemUpdates />;
  }
}

/** Settings: a sub-page rail on the left, one page at a time on the right. */
export function SettingsView() {
  const { tab, openSettings } = useHelmStore(useShallow((state) => ({ tab: state.settingsTab, openSettings: state.openSettings })));
  return <SettingsLayout tab={tab} onSelect={openSettings} />;
}

export function SettingsLayout({ tab, onSelect }: { tab: SettingsTab; onSelect: (tab: SettingsTab) => void }) {
  const developerMode = useIsDeveloperMode();
  useHelmAppLink();
  // Helm's own browser and its shortcuts mean nothing in Ardia.
  const visibleTabs = SETTINGS_TABS.filter((item) => (developerMode || item.id !== "harnesses") && !(isBrowserTab() && (item.id === "browser" || item.id === "shortcuts")));
  useEffect(() => {
    if (!developerMode && tab === "harnesses") onSelect("general");
  }, [developerMode, tab, onSelect]);
  const current = visibleTabs.find((item) => item.id === tab) ?? visibleTabs[0]!;
  const currentDescription = current.id === "integrations" && !developerMode
    ? "Event connectors, routing rules, Helm Hub webhooks, and Slack workspaces."
    : current.id === "secrets" && !developerMode
      ? "Pending secret requests and write-only pod secrets."
      : isBrowserTab() ? IN_ARDIA[current.id] ?? current.description
        : current.description;
  const navPane = useResizablePane("settings-nav", { defaultSize: 204, min: 156, max: 320 });
  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title="Settings" icon={Settings2} />
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <nav aria-label="Settings"
        style={{ "--pane-w": `${navPane.size}px` } as CSSProperties}
        className="flex shrink-0 gap-px overflow-x-auto border-b border-line px-2.5 py-2 md:w-[var(--pane-w)] md:flex-col md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0 md:py-3">
        {visibleTabs.map(({ id, label, icon: Icon }) => {
          const active = id === current.id;
          return <button key={id} type="button" onClick={() => onSelect(id)} aria-current={active ? "page" : undefined}
            className={cx("group flex h-[30px] shrink-0 items-center gap-2.5 rounded-md px-2 text-[13px] font-medium whitespace-nowrap transition-colors duration-100 md:w-full",
              active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
            <Icon size={15} strokeWidth={active ? 2 : 1.75} className={active ? "text-fg" : "text-fg-3 group-hover:text-fg-2"} />
            <span className="text-left">{label}</span>
          </button>;
        })}
      </nav>
      <ResizeHandle
        orientation="vertical"
        edge="end"
        size={navPane.size}
        min={156}
        max={320}
        defaultSize={204}
        onResize={navPane.setSize}
        onReset={navPane.reset}
        onDraggingChange={navPane.setDragging}
        label="Resize settings navigation"
        className="hidden md:block"
      />
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[960px] flex-col gap-5 px-5 py-6 md:px-8">
          <header>
            <h2 className="text-lg font-semibold tracking-[-0.01em] text-fg">{current.label}</h2>
            <p className="mt-0.5 text-sm text-fg-3">{currentDescription}</p>
          </header>
          <SettingsPage tab={current.id} />
        </div>
      </div>
    </div>
  </div>;
}
