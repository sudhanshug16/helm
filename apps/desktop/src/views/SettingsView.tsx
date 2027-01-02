import { useCallback, useEffect, useState, type CSSProperties } from "react";
import {
  Activity, AppWindow, ArrowDown, ArrowUp, ArrowUpRight, BookOpen, Bot, Brain, Building2, Check, Cpu, Download, Globe, KeyRound, Laptop, Lock, Mic, MoonStar, Pencil, Plug, Plus, RefreshCw, Repeat, Settings2, SlidersHorizontal, Smartphone, Square, Workflow, X,
  type LucideIcon,
} from "lucide-react";
import {
  cleanDeviceName, formatComputerFacts, isSyncActive, isTerminalRunStatus, isUpdateActive, mergePhoneDevices, NOBODY, resolveComputerFacts,
  type AgentRun, type ComputerFacts, type DaemonSystemOutput, type HubDevice, type MeshPeerState, type OtherSignIn, type PairedDevice, type PeerSyncProgress, type PodId, type PodNode, type RunPlacement, type UnifiedPhone,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { AddPhoneModal, AddPodModal } from "../components/AddPodModal";
import { ResizeHandle, useResizablePane } from "../components/ResizeHandle";
import { SecretRequestsStrip } from "../components/SecretRequestCard";
import { cx, Dot, EmptyState, Panel, Pill, ProgressBar, Segmented, Spinner, Toggle, useAction, ViewHeader, type Tone } from "../components/ui";
import { urlHost } from "../lib/browser";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { openBrowserSettings, useHelmApp, useHelmAppLink } from "../lib/helm-app";
import { age, compact, recentRuns, runDuration, shortTime, syncedText, syncStatsText, textLabel, usd } from "../lib/presentation";
import { computerOrder, moveComputer } from "../lib/run-place";
import { formatRelativeTime } from "./apps/app-helpers";
import { AutomationsWorkspace } from "./AutomationsView";
import { DictationSettings } from "./DictationSettings";
import { HabitsSettings } from "./HabitsSettings";
import { MemoryView } from "./MemoryView";
import { PermissionsSettings } from "./PermissionsSettings";
import { QuietTimeSettings } from "./QuietTimeSettings";
import { CompanySettings } from "./CompanySettings";
import { InternalModelSettings } from "./InternalModelSettings";
import { GeneralSettings } from "./SettingsGeneral";
import { SkillsSettings } from "./SkillsSettings";
import { BrowserControlPanel, CliPanel, HarnessesPanel, IntegrationsSettings, SecretsPanel } from "./SystemIntegrations";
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
type HubDevicesResult = DaemonSystemOutput<"hub.devices.list">;

const podTone = (status?: PodNode["status"]): Tone => status === "online" ? "ok" : status === "degraded" ? "warn" : "quiet";

interface PodRow {
  key: string;
  podId?: PodId;
  pod?: PodNode;
  peer?: MeshPeerState;
  facts?: ComputerFacts;
  self: boolean;
  alwaysOn?: boolean;
  online: boolean;
  name: string;
  lastSeenAt?: string;
}

/** Every known computer once: local computer, synced peers, and company-connected cloud computers. */
function computerRows(
  selfId: string | undefined,
  pods: PodNode[],
  peers: MeshPeerState[],
  computers: { podId: PodId; online: boolean; alwaysOn?: boolean }[],
  podNames: Record<string, string>,
  computerFacts: Record<string, ComputerFacts>,
  placement: RunPlacement,
): PodRow[] {
  const rows: PodRow[] = pods.map((pod) => {
    const peer = peers.find((p) => p.podId === pod.id) ?? peers.find((p) => p.baseUrl === pod.baseUrl);
    const comp = computers.find((c) => c.podId === pod.id);
    const facts = computerFacts[pod.id];
    const self = pod.id === selfId;
    const online = self ? true : (comp ? comp.online : pod.status === "online");
    return {
      key: pod.id,
      podId: pod.id,
      pod,
      peer,
      facts,
      self,
      alwaysOn: comp?.alwaysOn ?? facts?.alwaysOn,
      online,
      name: pod.name,
      lastSeenAt: peer?.lastOkAt ?? pod.lastHeartbeatAt ?? facts?.lastSeenAt,
    };
  });
  for (const peer of peers) {
    if (!rows.some((row) => row.peer === peer || (peer.podId && row.podId === peer.podId))) {
      const facts = peer.podId ? computerFacts[peer.podId] : undefined;
      rows.push({
        key: peer.podId ?? peer.baseUrl,
        podId: peer.podId as PodId | undefined,
        peer,
        facts,
        self: false,
        alwaysOn: facts?.alwaysOn,
        online: false,
        name: peer.podName ?? (peer.podId ? podNames[peer.podId] : undefined) ?? facts?.podName ?? urlHost(peer.baseUrl),
        lastSeenAt: peer.lastOkAt ?? facts?.lastSeenAt ?? undefined,
      });
    }
  }
  for (const comp of computers) {
    if (!rows.some((row) => row.podId === comp.podId)) {
      const facts = computerFacts[comp.podId];
      rows.push({
        key: comp.podId,
        podId: comp.podId,
        facts,
        self: comp.podId === selfId,
        alwaysOn: comp.alwaysOn ?? facts?.alwaysOn,
        online: comp.online,
        name: podNames[comp.podId] ?? facts?.podName ?? comp.podId,
        lastSeenAt: facts?.lastSeenAt,
      });
    }
  }
  // Order by saved placement order when multiple computers exist; keep self first as fallback.
  const podIds = rows.map((r) => r.podId).filter((id): id is PodId => Boolean(id));
  const alwaysOnIds = rows.filter((r) => r.alwaysOn && r.podId).map((r) => r.podId!);
  const order = computerOrder(placement, podIds, alwaysOnIds).filter((item): item is PodId => item !== "here");
  return rows.sort((a, b) => {
    if (rows.length <= 1) return Number(b.self) - Number(a.self);
    const ai = a.podId ? order.indexOf(a.podId) : -1;
    const bi = b.podId ? order.indexOf(b.podId) : -1;
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return Number(b.self) - Number(a.self);
  });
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

type BrowserStatus = DaemonSystemOutput<"browser.status">;

/** Browser routing status for this computer, polled while the Computers page is open. */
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

/** Unified Computers page: every computer once (status, version & update, AIs, browser, priority order), every phone once, Add computer, Add phone QR, and Details. */
export function PodsPanel() {
  const { browserStatus, browserLoaded } = useBrowserStatus();
  const {
    session, pods: storePods, connectedPodId, computers, podNames, computerFacts: storeComputerFacts, placement, notLoaded, updateStatus,
    call, callSystem, refreshLive, notify, syncProgress,
  } = useHelmStore(useShallow((state) => ({
    session: state.session,
    pods: state.pods,
    connectedPodId: state.connectedPodId,
    computers: state.computers,
    podNames: state.podNames,
    computerFacts: state.computerFacts,
    placement: state.placement,
    notLoaded: state.notLoaded,
    updateStatus: state.updateStatus,
    call: state.call,
    callSystem: state.callSystem,
    refreshLive: state.refreshLive,
    notify: state.notify,
    syncProgress: state.syncProgress,
  })));
  const [now, setNow] = useState(() => Date.now());
  const [mesh, setMesh] = useState<{ session: number; status: MeshStatus }>();
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([]);
  const [hubDevicesState, setHubDevicesState] = useState<{ session: number; data: HubDevicesResult }>();
  const [companyConnected, setCompanyConnected] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addingPhone, setAddingPhone] = useState(false);
  const [busyRow, setBusyRow] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const [confirmingPhone, setConfirmingPhone] = useState<string>();
  const [confirmingOther, setConfirmingOther] = useState<string>();
  const [renamingPhone, setRenamingPhone] = useState<{ key: string; value: string }>();
  const savingOrder = useAction();
  const updating = useAction();
  const status = mesh?.session === session ? mesh.status : undefined;
  const hubDevices = hubDevicesState?.session === session ? hubDevicesState.data : undefined;

  const loadMesh = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await callSystem("mesh.status", {}, signal);
      if (!signal?.aborted) setMesh({ session, status: next });
    } catch { /* older computers without mesh.status: fall back to the store's pods */ }
  }, [callSystem, session]);

  const loadDevices = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await callSystem("mesh.devices.list", {}, signal);
      if (!signal?.aborted && Array.isArray(next?.devices)) setPairedDevices(next.devices);
    } catch { /* best-effort */ }
  }, [callSystem]);

  const loadHubDevices = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await callSystem("hub.devices.list", {}, signal);
      if (!signal?.aborted && next && Array.isArray(next.devices)) {
        setHubDevicesState({ session, data: next });
      }
    } catch { /* older daemons without hub.devices.list */ }
  }, [callSystem, session]);

  useEffect(() => {
    const controller = new AbortController();
    void loadMesh(controller.signal);
    void loadDevices(controller.signal);
    void loadHubDevices(controller.signal);
    void callSystem("hub.status", {}, controller.signal)
      .then((hub) => { if (!controller.signal.aborted) setCompanyConnected(Boolean(hub.connected)); })
      .catch(() => {});
    const timer = setInterval(() => {
      void loadMesh(controller.signal);
      void loadDevices(controller.signal);
      void loadHubDevices(controller.signal);
    }, 10_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [callSystem, loadDevices, loadHubDevices, loadMesh]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  const selfId = status?.podId ?? connectedPodId;
  const mergedFacts: Record<string, ComputerFacts> = { ...storeComputerFacts, ...(status?.computerFacts ?? {}) };
  const rows = computerRows(selfId, status?.pods ?? storePods, status?.peers ?? [], computers, podNames, mergedFacts, placement);
  const multiple = rows.length >= 2;
  const placementLoaded = !notLoaded.includes("placement");
  const allPodIds = rows.map((r) => r.podId).filter((id): id is PodId => Boolean(id));
  const alwaysOnIds = rows.filter((r) => r.alwaysOn && r.podId).map((r) => r.podId!);
  const fullOrder = computerOrder(placement, allPodIds, alwaysOnIds);
  const shownPodIds = rows.map((r) => r.podId).filter((id): id is PodId => Boolean(id));
  const preferHere = fullOrder[0] === "here";

  const mergedPodNames: Record<string, string> = { ...podNames };
  for (const r of rows) {
    if (r.podId && r.name) mergedPodNames[r.podId] = r.name;
  }
  const selfPodName = status?.podName ?? rows.find((r) => r.self)?.name;
  const { phones, otherSignIns } = mergePhoneDevices({
    directDevices: pairedDevices,
    hubDevices: (hubDevices?.devices ?? []) as HubDevice[],
    hubHost: hubDevices?.hubHost,
    podNames: mergedPodNames,
    selfPodId: selfId,
    selfPodName,
    computerPodIds: allPodIds,
    hasCloudPod: alwaysOnIds.length > 0,
  });

  const changePlacement = (next: RunPlacement) => void savingOrder.run(async () => {
    if (!placementLoaded) return;
    useHelmStore.setState({ placement: next });
    try {
      useHelmStore.setState({ placement: (await call("runPlacement.set", { placement: next })).placement });
    } catch (error) {
      useHelmStore.setState({ placement });
      throw error;
    }
  });

  const togglePreferHere = (on: boolean) => {
    const withoutHere = fullOrder.filter((item) => item !== "here");
    changePlacement({ ...placement, order: on ? ["here", ...withoutHere] : [...withoutHere, "here"] });
  };

  const moveRow = (podId: PodId, by: -1 | 1) => {
    changePlacement({ ...placement, order: moveComputer(fullOrder, shownPodIds, podId, by) });
  };

  const toggleRunsAi = (podId: PodId, on: boolean) => {
    changePlacement({ ...placement, off: [...placement.off.filter((off) => off !== podId), ...(on ? [] : [podId])] });
  };

  async function signOutPhone(phone: UnifiedPhone) {
    setConfirmingPhone(undefined);
    setBusyRow(`phone:${phone.key}`);
    try {
      const pendingComputers: string[] = [];
      const rotatedLegacyPods = new Set<string>();
      let signedOutHub = false;
      for (const way of phone.ways) {
        if (way.pendingRemoval) continue;
        if (way.kind === "hub") {
          await callSystem("hub.devices.signOut", { id: way.id });
          signedOutHub = true;
        } else {
          if (way.legacyFullAccess && way.podId) {
            if (rotatedLegacyPods.has(way.podId)) continue;
            rotatedLegacyPods.add(way.podId);
          }
          const res = await callSystem("mesh.devices.remove", { id: way.id });
          if (Array.isArray(res.devices)) setPairedDevices(res.devices);
          if (res.pending) pendingComputers.push(way.through);
        }
      }
      await Promise.all([loadDevices(), loadHubDevices()]);
      if (pendingComputers.length > 0) {
        const compList = [...new Set(pendingComputers)].join(", ");
        notify(
          signedOutHub
            ? `Signed out ${phone.name} on ${hubDevices?.hubHost ?? "Helm Hub"}. ${compList} is offline and will sign it out when it is back.`
            : `${compList} is offline. ${phone.name} will be signed out when it is back.`,
        );
      } else {
        notify(`Signed out ${phone.name}`);
      }
    } catch (error) {
      notify(errorText(error));
    } finally {
      setBusyRow(undefined);
    }
  }

  async function savePhoneRename(phone: UnifiedPhone, rawName: string) {
    const nextName = cleanDeviceName(rawName);
    setRenamingPhone(undefined);
    if (!nextName || nextName === phone.name) return;
    setBusyRow(`phone:${phone.key}`);
    try {
      for (const way of phone.ways) {
        if (way.kind === "hub") {
          await callSystem("hub.devices.rename", { id: way.id, label: nextName });
        } else if (!way.legacyFullAccess) {
          await callSystem("mesh.devices.rename", { id: way.id, name: nextName });
        }
      }
      await Promise.all([loadDevices(), loadHubDevices()]);
      notify(`Renamed to ${nextName}`);
    } catch (error) {
      notify(errorText(error));
    } finally {
      setBusyRow(undefined);
    }
  }

  async function signOutOtherSignIn(item: OtherSignIn) {
    setConfirmingOther(undefined);
    setBusyRow(`other:${item.id}`);
    try {
      await callSystem("hub.devices.signOut", { id: item.id });
      await loadHubDevices();
      notify(`Signed out ${item.label}`);
    } catch (error) {
      notify(errorText(error));
    } finally {
      setBusyRow(undefined);
    }
  }

  async function checkRow(row: PodRow) {
    setBusyRow(row.key);
    try {
      const { results } = await callSystem("mesh.sync", {});
      const result = row.peer ? results[row.peer.baseUrl] : undefined;
      if (result && "error" in result) notify(`${row.name} didn't answer yet. We'll keep checking.`);
      else notify(result ? `Connected and synced with ${row.name}` : `Checked ${row.name}`);
      await Promise.all([loadMesh(), refreshLive()]);
    } catch (error) {
      notify(errorText(error));
    } finally {
      setBusyRow(undefined);
    }
  }

  async function removeRow(row: PodRow) {
    setConfirming(undefined);
    setBusyRow(row.key);
    try {
      await callSystem("mesh.remove_peer", row.pod ? { podId: row.pod.id, ...(row.peer ? { url: row.peer.baseUrl } : {}) } : { url: row.peer!.baseUrl });
      notify(`Removed ${row.name}`);
      await Promise.all([loadMesh(), refreshLive()]);
    } catch (error) {
      notify(errorText(error));
    } finally {
      setBusyRow(undefined);
    }
  }

  async function updateComputer(podId: string, name: string) {
    const res = await callSystem("system.update_apply", { scope: "pod", podIds: [podId] });
    notify(res.started ? `Updating ${name} to v${res.targetVersion}…` : `No update available for ${name}.`);
  }

  const peerRows = rows.filter((r) => !r.self);

  return <Panel title="Computers" icon={Laptop} actions={<>
    <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setAddingPhone(true)}>
      <Smartphone size={12} /> Add phone
    </button>
    <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" onClick={() => setAdding(true)}>
      <Plus size={12} strokeWidth={2.2} /> Add a computer
    </button>
  </>}>
    {multiple && (
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-field/40 px-4 py-2.5">
        <div className="min-w-[200px] flex-1">
          <p className="text-xs font-medium text-fg">Which computer takes new work</p>
          <p className="text-2xs text-fg-3">
            {preferHere
              ? "In Auto chats, Helm tries the computer you're writing on first, then goes down this list."
              : "In Auto chats, Helm uses the first online computer in this list."}
          </p>
        </div>
        <Toggle
          checked={preferHere}
          disabled={!placementLoaded}
          onChange={togglePreferHere}
          label={<span className="text-xs font-normal text-fg-2">Prefer the one I&apos;m writing on</span>}
        />
      </div>
    )}

    <ol className="flex flex-col" data-computers-list>
      {rows.map((row, index) => {
        const { pod, peer, podId } = row;
        const unreachable = !pod && !!peer;
        const tone: Tone = unreachable ? (peer.lastError ? "bad" : "quiet") : row.online ? "ok" : podTone(pod?.status);
        const lastSeen = row.lastSeenAt ? formatRelativeTime(row.lastSeenAt, now) : "";
        const statusText = row.online
          ? "Online"
          : unreachable && !peer.lastOkAt
            ? (peer.lastError ? "Not answering" : "Connecting")
            : lastSeen && lastSeen !== "never"
              ? `Last seen ${lastSeen}`
              : "Offline";
        const busy = busyRow === row.key;
        const progress = progressFor(row, syncProgress);
        const syncing = !!progress && isSyncActive(progress);
        const podUpdate = podId ? updateStatus?.pods.find((u) => u.podId === podId) : undefined;
        const canUpdate = Boolean(podUpdate?.updateAvailable && podId);
        const isUpdating = Boolean(podUpdate && isUpdateActive(podUpdate.phase));
        const runsAi = podId ? !placement.off.includes(podId) : true;
        const resolvedFacts = resolveComputerFacts({
          podId: podId ?? row.key,
          pod,
          facts: row.facts,
          updateVersion: podUpdate?.daemonVersion,
        });
        const formattedFacts = formatComputerFacts(resolvedFacts, row.self ? {
          selfBrowser: {
            loaded: browserLoaded,
            available: Boolean(browserStatus),
            ardiaConnected: browserStatus?.ardia.connected,
            ardiaDelegatedTabs: browserStatus?.ardia.delegatedTabs,
            managedRunning: browserStatus?.managed.running,
            managedAvailable: browserStatus?.managed.available,
          },
        } : {});

        const arrow = (by: -1 | 1) => {
          if (!podId || !multiple) return null;
          const Arrow = by === -1 ? ArrowUp : ArrowDown;
          const end = !placementLoaded || !shownPodIds[shownPodIds.indexOf(podId) + by];
          return <button type="button" aria-label={`Move ${row.name} ${by === -1 ? "up" : "down"}`} aria-disabled={end || undefined}
            className={cx("icon-btn size-7", end && "opacity-30")} onClick={() => { if (!end) moveRow(podId, by); }}><Arrow size={13} /></button>;
        };

        return <li key={row.key} data-computer={podId ?? row.key} className="group flex flex-col gap-2 border-b border-line px-4 py-3.5 last:border-0">
          <div className="flex flex-wrap items-center gap-3">
            {multiple && <span className="w-4 shrink-0 text-right text-xs text-fg-3 tnum">{index + 1}</span>}
            <span className="relative grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2">
              {row.alwaysOn ? <Globe size={14} /> : <Laptop size={14} />}
              <Dot tone={tone} className="absolute -right-0.5 -bottom-0.5 ring-2 ring-surface" />
            </span>
            <div className="min-w-[180px] flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-sm font-medium text-fg">{row.name}</span>
                {row.self && <Pill tone="quiet">This computer</Pill>}
                {row.alwaysOn && <Pill tone="info">Always on</Pill>}
                <span className={cx("text-xs", tone === "ok" ? "text-ok" : tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : "text-fg-3")}>
                  · {statusText}
                </span>
              </div>
              {(formattedFacts.versionText || formattedFacts.aiText !== undefined || formattedFacts.browserText !== undefined) && (
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-fg-3">
                  {formattedFacts.versionText && <span className="tnum">{formattedFacts.versionText}</span>}
                  {formattedFacts.aiText !== undefined && <span>AI: <span className="text-fg-2">{formattedFacts.aiText}</span></span>}
                  {formattedFacts.browserText !== undefined && <span>Browser: <span className="text-fg-2">{formattedFacts.browserText}</span></span>}
                </div>
              )}
              {syncing && progress && <PeerSyncLine progress={progress} now={now} />}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {canUpdate && podId && (
                <button
                  type="button"
                  className="btn h-7 px-2.5 text-xs"
                  disabled={updating.busy || isUpdating}
                  onClick={() => void updating.run(() => updateComputer(podId, row.name))}
                >
                  {isUpdating ? <Spinner size={11} /> : <Download size={12} />}
                  {isUpdating ? "Updating…" : "Update"}
                </button>
              )}
              {!row.self && !row.online && peer && (
                <button
                  type="button"
                  className="btn h-7 px-2.5 text-xs"
                  disabled={!!busyRow || syncing}
                  onClick={() => void checkRow(row)}
                >
                  {busy || syncing ? <Spinner size={11} /> : <RefreshCw size={12} />} Check now
                </button>
              )}
              {multiple && podId && (
                <Toggle
                  checked={runsAi}
                  disabled={!placementLoaded}
                  onChange={(on) => toggleRunsAi(podId, on)}
                  label={<span className="text-xs font-normal text-fg-3">Runs AIs<span className="sr-only"> on {row.name}</span></span>}
                />
              )}
              {multiple && podId && (
                <span className="flex shrink-0 items-center gap-0.5">{arrow(-1)}{arrow(1)}</span>
              )}
              {!row.self ? (
                confirming === row.key
                  ? <button type="button" className="btn btn-danger h-7 px-2 text-xs" autoFocus disabled={!!busyRow} onBlur={() => setConfirming(undefined)}
                      title="Stops syncing with this computer until you add it again" onClick={() => void removeRow(row)}>Remove?</button>
                  : <button type="button" className="icon-btn size-7 opacity-50 group-hover:opacity-100 focus-visible:opacity-100 hover:text-bad" title="Remove computer" aria-label={`Remove ${row.name}`}
                      disabled={!!busyRow} onClick={() => setConfirming(row.key)}><X size={13} /></button>
              ) : multiple ? <span className="size-7 shrink-0" aria-hidden /> : null}
            </div>
          </div>
        </li>;
      })}
    </ol>

    {rows.length <= 1 && (
      <div className="border-t border-line bg-field/30 px-4 py-3">
        <p className="text-xs text-fg-3">
          <span className="font-medium text-fg-2">Just this computer so far.</span> Add another computer or your phone above to keep chats, work, and memory in sync everywhere.
        </p>
      </div>
    )}

    {(phones.length > 0 || Boolean(hubDevices?.error)) && (
      <div className="border-t border-line" data-phones-list>
        <div className="flex flex-wrap items-center justify-between gap-2 bg-field/40 px-4 py-2">
          <span className="text-2xs font-semibold tracking-wide text-fg-3 uppercase">Phones</span>
          {hubDevices?.error && (
            <span className="text-2xs text-warn">
              Couldn&apos;t check phones through {hubDevices.hubHost || "Helm Hub"} right now.
            </span>
          )}
        </div>
        {phones.length > 0 && (
          <ul className="divide-y divide-line">
            {phones.map((phone) => {
              const lastSeen = phone.lastUsedAt ? formatRelativeTime(phone.lastUsedAt, now) : "";
              const waysText = phone.ways.map((way) => `through ${way.through}`).join(" · ");
              const madeBy = phone.ways.find((way) => way.createdByLabel)?.createdByLabel;
              const hasEditable = phone.ways.some((way) => !way.legacyFullAccess);
              const allPending = phone.ways.length > 0 && phone.ways.every((way) => way.pendingRemoval);
              const legacyComputers = [...new Set(phone.ways.filter((way) => way.legacyFullAccess).map((way) => way.through))];
              const legacyComputersText =
                legacyComputers.length <= 1
                  ? (legacyComputers[0] ?? "this computer")
                  : `${legacyComputers.slice(0, -1).join(", ")} and ${legacyComputers.at(-1)}`;
              const isConfirmingLegacy = phone.legacyFullAccess && !allPending && confirmingPhone === phone.key;
              const isRenaming = renamingPhone?.key === phone.key;
              const busy = busyRow === `phone:${phone.key}`;
              return <li key={phone.key} data-phone-row={phone.key} className="group flex flex-col gap-2.5 px-4 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2">
                    <Smartphone size={14} />
                  </span>
                  <div className="min-w-[180px] flex-1">
                    {isRenaming ? (
                      <form
                        className="flex flex-wrap items-center gap-1.5"
                        onSubmit={(e) => { e.preventDefault(); void savePhoneRename(phone, renamingPhone.value); }}
                      >
                        <input
                          className="field h-7 min-w-[140px] max-w-[240px] flex-1 px-2 text-xs"
                          value={renamingPhone.value}
                          maxLength={80}
                          autoFocus
                          aria-label={`New name for ${phone.name}`}
                          onChange={(e) => setRenamingPhone({ key: phone.key, value: e.target.value })}
                          onKeyDown={(e) => { if (e.key === "Escape") setRenamingPhone(undefined); }}
                        />
                        <button type="submit" className="btn btn-primary h-7 px-2 text-xs" disabled={busy || !renamingPhone.value.trim()}>Save</button>
                        <button type="button" className="btn h-7 px-2 text-xs" onClick={() => setRenamingPhone(undefined)}>Cancel</button>
                      </form>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-fg">{phone.name}</span>
                        {phone.legacyFullAccess && <Pill tone="warn">Old pairing: full access. Pair again.</Pill>}
                      </div>
                    )}
                    <p className="mt-0.5 text-2xs text-fg-3">
                      <span>{waysText}</span>
                      {madeBy && <span> · made by {madeBy}</span>}
                      <span> · {lastSeen && lastSeen !== "never" ? `Last used ${lastSeen}` : "Paired"}</span>
                    </p>
                    {phone.pendingComputers.length > 0 && (
                      <p className="mt-0.5 text-2xs text-warn">
                        Will sign out when {phone.pendingComputers.join(", ")} is back.
                      </p>
                    )}
                  </div>
                  <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
                    {hasEditable && !allPending && !isRenaming && (
                      <button
                        type="button"
                        className="icon-btn size-7 opacity-50 group-hover:opacity-100 focus-visible:opacity-100"
                        title="Rename phone"
                        aria-label={`Rename ${phone.name}`}
                        disabled={!!busyRow}
                        onClick={() => setRenamingPhone({ key: phone.key, value: phone.name })}
                      >
                        <Pencil size={12} />
                      </button>
                    )}
                    {allPending ? (
                      <Pill tone="warn">Pending</Pill>
                    ) : phone.legacyFullAccess ? (
                      <>
                        <button
                          type="button"
                          className="btn h-7 px-2.5 text-xs"
                          disabled={!!busyRow}
                          onClick={() => setAddingPhone(true)}
                        >
                          Pair again
                        </button>
                        {!isConfirmingLegacy && (
                          <button
                            type="button"
                            className="btn h-7 px-2.5 text-xs"
                            aria-label={`Sign out ${phone.name}`}
                            disabled={!!busyRow}
                            onClick={() => setConfirmingPhone(phone.key)}
                          >
                            {busy ? <Spinner size={11} /> : null} Sign out
                          </button>
                        )}
                      </>
                    ) : confirmingPhone === phone.key ? (
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <span className="text-2xs text-fg-3">Unsent messages on this phone are deleted too.</span>
                        <button
                          type="button"
                          className="btn btn-danger h-7 px-2.5 text-xs"
                          autoFocus
                          disabled={!!busyRow}
                          onBlur={() => setConfirmingPhone(undefined)}
                          title="Signs out this phone and deletes its unsent messages too"
                          onClick={() => void signOutPhone(phone)}
                        >
                          {busy ? <Spinner size={11} /> : null} Sign out?
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn h-7 px-2.5 text-xs"
                        aria-label={`Sign out ${phone.name}`}
                        disabled={!!busyRow}
                        onClick={() => setConfirmingPhone(phone.key)}
                      >
                        {busy ? <Spinner size={11} /> : null} Sign out
                      </button>
                    )}
                  </div>
                </div>
                {isConfirmingLegacy && (
                  <div
                    role="alertdialog"
                    aria-label={`Sign out old pairing on ${legacyComputersText}`}
                    data-legacy-confirm={phone.key}
                    className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2.5"
                  >
                    <p className="min-w-[200px] flex-1 text-xs text-fg-2">
                      Signs out every phone that was paired the old way with <span className="font-medium text-fg">{legacyComputersText}</span>. Phones paired with a code stay signed in. Unsent messages on those phones are deleted too.
                    </p>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        className="btn h-7 px-2.5 text-xs"
                        disabled={!!busyRow}
                        onClick={() => setConfirmingPhone(undefined)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger h-7 px-2.5 text-xs"
                        disabled={!!busyRow}
                        onClick={() => void signOutPhone(phone)}
                      >
                        {busy ? <Spinner size={11} /> : null} Sign out
                      </button>
                    </div>
                  </div>
                )}
              </li>;
            })}
          </ul>
        )}
      </div>
    )}

    {otherSignIns.length > 0 && (
      <div className="border-t border-line" data-other-signins-list>
        <div className="flex flex-wrap items-center justify-between gap-2 bg-field/40 px-4 py-2">
          <span className="text-2xs font-semibold tracking-wide text-fg-3 uppercase">Other sign-ins</span>
          <span className="text-2xs text-fg-3">Keys from earlier sign-ins or tools</span>
        </div>
        <ul className="divide-y divide-line">
          {otherSignIns.map((item) => {
            const lastSeen = item.lastUsedAt ? formatRelativeTime(item.lastUsedAt, now) : "";
            const busy = busyRow === `other:${item.id}`;
            return <li key={item.id} data-other-signin={item.id} className="group flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2">
                <KeyRound size={14} />
              </span>
              <div className="min-w-[180px] flex-1">
                <span className="truncate text-sm font-medium text-fg">{item.label}</span>
                <p className="mt-0.5 text-2xs text-fg-3">
                  through {item.through}{item.createdByLabel ? ` · made by ${item.createdByLabel}` : ""} · {lastSeen && lastSeen !== "never" ? `Last used ${lastSeen}` : "Never used"}
                </p>
              </div>
              <div className="ml-auto flex shrink-0 items-center">
              {confirmingOther === item.id ? (
                <button
                  type="button"
                  className="btn btn-danger h-7 px-2.5 text-xs"
                  autoFocus
                  disabled={!!busyRow}
                  onBlur={() => setConfirmingOther(undefined)}
                  onClick={() => void signOutOtherSignIn(item)}
                >
                  {busy ? <Spinner size={11} /> : null} Sign out?
                </button>
              ) : (
                <button
                  type="button"
                  className="btn h-7 px-2.5 text-xs"
                  aria-label={`Sign out ${item.label}`}
                  disabled={!!busyRow}
                  onClick={() => setConfirmingOther(item.id)}
                >
                  {busy ? <Spinner size={11} /> : null} Sign out
                </button>
              )}
              </div>
            </li>;
          })}
        </ul>
      </div>
    )}

    <details className="border-t border-line bg-field/20 px-4 py-1.5 text-xs">
      <summary className="inline-flex min-h-7 cursor-pointer items-center font-medium text-fg-3 hover:text-fg-2">Details</summary>
      <div className="mt-3 flex flex-col gap-3 pb-1">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-2xs font-medium tracking-wide text-fg-3 uppercase">Addresses &amp; sync</span>
            <div className="flex flex-wrap items-center gap-2">
              {status && <span className="font-mono text-2xs text-fg-3" title="This computer's address">{urlHost(status.advertiseUrl)}</span>}
            </div>
          </div>
          <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
            {rows.map((row) => {
              const { pod, peer, podId } = row;
              const address = pod?.tailscaleIp ? `Tailscale ${pod.tailscaleIp}` : urlHost(peer?.baseUrl ?? pod?.baseUrl ?? "");
              const detailsFacts = formatComputerFacts(resolveComputerFacts({ podId: podId ?? row.key, pod, facts: row.facts }));
              const progress = progressFor(row, syncProgress);
              const syncing = !!progress && isSyncActive(progress);
              const busy = busyRow === row.key;
              return <li key={`details-${row.key}`} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-fg">{row.name}</p>
                  <p className="truncate font-mono text-2xs text-fg-3">
                    {address || "Company cloud"}{detailsFacts.osArch ? ` · ${detailsFacts.osArch}` : ""}
                    {peer?.source === "hub" ? " · via company" : peer?.source === "heartbeat" ? " · connected to this computer" : ""}
                    {peer?.lastError && peer.failures > 0 ? ` · ${peer.lastError}` : ""}
                  </p>
                  {progress && <PeerSyncLine progress={progress} now={now} />}
                </div>
                {!row.self && peer && (
                  <button type="button" className="btn h-6 px-2 text-2xs" disabled={!!busyRow || syncing} onClick={() => void checkRow(row)}>
                    {busy || syncing ? <Spinner size={10} /> : <RefreshCw size={10} />} Sync now
                  </button>
                )}
              </li>;
            })}
          </ul>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-2xs font-medium tracking-wide text-fg-3 uppercase">Browser details</span>
          {browserStatus ? (
            <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-3">
              <div className="flex items-center gap-3">
                <AppWindow size={14} className="text-fg-3" />
                <span className="flex-1 text-xs text-fg">Ardia</span>
                <Pill tone={browserStatus.ardia.connected ? "ok" : "quiet"}>
                  {browserStatus.ardia.connected ? `Connected · ${browserStatus.ardia.delegatedTabs} ${browserStatus.ardia.delegatedTabs === 1 ? "tab" : "tabs"}` : "Not connected"}
                </Pill>
              </div>
              <div className="flex items-center gap-3">
                <Cpu size={14} className="text-fg-3" />
                <span className="flex-1 text-xs text-fg">Built-in browser</span>
                <Pill tone={browserStatus.managed.running ? "ok" : browserStatus.managed.available ? "info" : "quiet"}>
                  {browserStatus.managed.running ? "Running" : browserStatus.managed.available ? "Available" : "Unavailable"}
                </Pill>
              </div>
              {browserStatus.peers.length > 0 && (
                <div className="flex items-center gap-3">
                  <Globe size={14} className="text-fg-3" />
                  <span className="flex-1 text-xs text-fg">Other computers&apos; browsers</span>
                  <span className="text-xs text-fg-3 tnum">
                    {browserStatus.peers.length} {browserStatus.peers.length === 1 ? "computer" : "computers"}
                  </span>
                </div>
              )}
              {browserStatus.tabs.length > 0 && (
                <div className="flex flex-col gap-1 rounded-lg border border-line bg-field p-2">
                  {browserStatus.tabs.slice(0, 5).map((tab) => (
                    <p key={`${tab.sessionId}-${tab.url}`} className="flex items-center gap-2 truncate text-xs text-fg-2">
                      <span className={cx("size-1.5 shrink-0 rounded-full", tab.paused ? "bg-warn" : "bg-ok")} />
                      <span className="truncate">{tab.title || tab.url}</span>
                      {tab.paused && <span className="text-fg-3">· paused for you</span>}
                    </p>
                  ))}
                </div>
              )}
            </div>
          ) : browserLoaded ? (
            <p className="text-xs text-fg-3">Browser status unavailable on this computer.</p>
          ) : (
            <div className="grid h-10 place-items-center"><Spinner /></div>
          )}
        </div>
        {peerRows.length > 0 && (
          <p className="text-2xs text-fg-3">Sync runs automatically whenever your computers can reach each other.</p>
        )}
      </div>
    </details>

    {adding && <AddPodModal companyConnected={companyConnected} close={() => setAdding(false)} onConnected={() => { void Promise.all([loadDevices(), loadHubDevices(), loadMesh(), refreshLive()]); }} onPaired={(result) => {
      notify(result.syncing
        ? `Connected to ${result.podName ?? result.peerUrl} · syncing in the background`
        : `Connected to ${result.podName ?? result.peerUrl}`);
      void Promise.all([loadMesh(), loadDevices(), loadHubDevices(), refreshLive()]);
    }} />}
    {addingPhone && <AddPhoneModal companyConnected={companyConnected} close={() => { setAddingPhone(false); void Promise.all([loadDevices(), loadHubDevices()]); }} onConnected={() => { void Promise.all([loadDevices(), loadHubDevices()]); }} />}
  </Panel>;
}

const finishedTone: Partial<Record<AgentRun["status"], Tone>> = { completed: "ok", failed: "bad", cancelled: "quiet", skipped: "warn" };

function RecentRunRow({ run, task, pod, openThread }: {
  run: AgentRun; task?: { key: string; title: string }; pod?: PodNode; openThread: (id: AgentRun["threadId"]) => void;
}) {
  const skippedMissed = run.status === "skipped" && !!run.error?.trim();
  const statusLabel = run.status === "skipped" ? (skippedMissed ? "Missed" : "Called off") : textLabel(run.status);
  const statusTone: Tone = run.status === "skipped" ? (skippedMissed ? "warn" : "quiet") : finishedTone[run.status] ?? "quiet";
  return <tr className="group border-b border-line align-top last:border-0 hover:bg-hover">
    <td className="max-w-[200px] px-4 py-2.5"><span className="block truncate font-mono text-xs text-fg">{run.model}</span></td>
    <td className="max-w-[300px] px-4 py-2.5">
      <button className="flex max-w-full items-center gap-1.5 text-left hover:text-fg" title="Open thread" onClick={() => openThread(run.threadId)}>
        {task && <span className="shrink-0 font-mono text-2xs text-fg-3">{task.key}</span>}
        <span className="truncate text-fg-2">{task?.title ?? run.summary ?? "Thread run"}</span><ArrowUpRight size={11} className="shrink-0 text-fg-3" /></button>
      {run.status === "failed" && <p className="mt-1 line-clamp-2 text-xs text-bad selectable" title={run.error}>{run.error?.trim() || "Failed without an error message"}</p>}
      {skippedMissed && <p className="mt-1 line-clamp-2 text-xs text-warn selectable" title={run.error}>{run.error}</p>}
    </td>
    <td className="px-4 py-2.5 text-fg-2">{run.podId === NOBODY ? "—" : pod?.name ?? "—"}</td>
    <td className="px-4 py-2.5"><Pill tone={statusTone}>{statusLabel}</Pill></td>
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
              <td className="px-4 py-2.5 text-fg-2">{run.podId === NOBODY ? "—" : pods.find((pod) => pod.id === run.podId)?.name ?? "—"}</td>
              <td className="px-4 py-2.5"><Pill tone={run.podId === NOBODY ? "warn" : run.status === "running" ? "info" : "quiet"}>{run.podId === NOBODY ? "Waiting" : textLabel(run.status)}</Pill>
                {run.startedAt && <span className="ml-2 text-2xs text-fg-3 tnum">{age(run.startedAt)}</span>}</td>
              <td className="px-4 py-2.5 text-right text-fg-2 tnum">{compact.format(run.inputTokens + run.outputTokens)}</td>
              <td className="px-4 py-2.5 text-right"><button className="btn btn-danger h-6 px-2 text-xs opacity-60 group-hover:opacity-100 focus-visible:opacity-100" disabled={action.busy} onClick={() => void action.run(async () => {
                const result = await call("runs.cancel", { runId: run.id });
                useHelmStore.setState((state) => ({ runs: upsert(state.runs, result.run) }));
              })}><Square size={9} fill="currentColor" /> Stop</button></td>
            </tr>;
          })}</tbody>
        </table></div> : <EmptyState compact icon={Activity} title="No runs in flight">Helm starts runs when you dispatch a task, send a message, or a schedule triggers.</EmptyState>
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
  { id: "general", label: "General", icon: SlidersHorizontal, description: "The Helm app on this computer, typing, developer options, and crash reports." },
  { id: "habits", label: "Habits", icon: Repeat, description: "Plain-English standing preferences added to every Helm agent's context, so Helm adapts to how you work." },
  { id: "memory", label: "Memory", icon: Brain, description: "Decisions, preferences, and people Helm remembers across your conversations." },
  { id: "quiet", label: "Quiet Time", icon: MoonStar, description: "Hold non-urgent interruptions during set hours. Agents keep working." },
  { id: "permissions", label: "Permissions", icon: Lock, description: "What macOS lets the Helm app use: microphone, camera, screen and Accessibility." },
  { id: "dictation", label: "Dictation", icon: Mic, description: "System-wide voice-to-text, smart cleanup, personal dictionary, and recordings to try again. The Helm app does the listening." },
  { id: "pods", label: "Computers", icon: Laptop, description: "Your computers, phone pairing, which computer takes work, and browser access." },
  { id: "hub", label: "Company", icon: Building2, description: "What you have from your company, first steps, updates, and connection." },
  { id: "integrations", label: "Integrations", icon: Plug, description: "Event connectors, webhooks, Slack workspaces, and MCP servers." },
  { id: "automations", label: "Automations", icon: Workflow, description: "Background scripts that Helm runs on schedules or events." },
  { id: "skills", label: "Skills", icon: BookOpen, description: "On-demand runbooks Helm reads when a task matches, including the built-in browser, builder and general worker skills." },
  { id: "harnesses", label: "Harnesses & Runs", icon: Bot, description: "Helm's internal model, local ACP harnesses, run registry, and token spend." },
  { id: "secrets", label: "Secrets", icon: KeyRound, description: "Pending secret requests and write-only secrets." },
  { id: "updates", label: "Updates", icon: Download, description: "Helm versions and updates for your computers and phone." },
] as const satisfies readonly { id: SettingsTab; label: string; icon: LucideIcon; description: string }[];

/** Only the active sub-page mounts, so inactive pages never fetch or poll. */
function SettingsPage({ tab }: { tab: SettingsTab }) {
  switch (tab) {
    case "general": return <GeneralSettings />;
    case "quiet": return <QuietTimeSettings />;
    case "habits": return <HabitsSettings />;
    case "memory": return <MemoryView embedded />;
    case "permissions": return <PermissionsSettings />;
    case "dictation": return <DictationSettings />;
    case "pods": return <><PodsPanel /><BrowserControlPanel /></>;
    case "hub": return <CompanySettings />;
    case "integrations": return <IntegrationsSettings />;
    case "automations": return <AutomationsWorkspace kind="headless" />;
    case "skills": return <SkillsSettings />;
    case "harnesses": return <><InternalModelSettings /><HarnessesPanel /><RunsOverview /><CliPanel /></>;
    case "secrets": return <><SecretRequestsStrip /><SecretsPanel /></>;
    case "updates": return <SystemUpdates />;
  }
}

const NAV_ENTRY = "group flex h-[30px] shrink-0 items-center gap-2.5 rounded-md px-2 text-[13px] font-medium whitespace-nowrap transition-colors duration-100 md:w-full";
const NAV_REST = "text-fg-2 hover:bg-hover hover:text-fg";

/** Settings: a sub-page rail on the left, one page at a time on the right. */
export function SettingsView() {
  const { tab, openSettings } = useHelmStore(useShallow((state) => ({ tab: state.settingsTab, openSettings: state.openSettings })));
  return <SettingsLayout tab={tab} onSelect={openSettings} />;
}

export function SettingsLayout({ tab, onSelect }: { tab: SettingsTab; onSelect: (tab: SettingsTab) => void }) {
  const developerMode = useIsDeveloperMode();
  useHelmAppLink();
  const browserSettings = useHelmApp((state) => state.state === "ready");
  const browser = useAction();
  const visibleTabs = SETTINGS_TABS.filter((item) => developerMode || item.id !== "harnesses");
  useEffect(() => {
    if (!developerMode && tab === "harnesses") onSelect("general");
  }, [developerMode, tab, onSelect]);
  const current = visibleTabs.find((item) => item.id === tab) ?? visibleTabs[0]!;
  const currentDescription = current.id === "integrations" && !developerMode
    ? "Event connectors, webhooks, and Slack workspaces."
    : current.description;
  const navPane = useResizablePane("settings-nav", { defaultSize: 204, min: 156, max: 320 });
  return <div className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col">
    <ViewHeader title="Settings" icon={Settings2} />
    <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <nav aria-label="Settings"
        style={{ "--pane-w": `${navPane.size}px` } as CSSProperties}
        className="flex max-w-full shrink-0 gap-px overflow-x-auto border-b border-line px-2.5 py-2 md:w-[var(--pane-w)] md:flex-col md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0 md:py-3">
        {visibleTabs.map(({ id, label, icon: Icon }) => {
          const active = id === current.id;
          return <button key={id} type="button" onClick={() => onSelect(id)} aria-current={active ? "page" : undefined}
            className={cx(NAV_ENTRY, active ? "bg-active text-fg" : NAV_REST)}>
            <Icon size={15} strokeWidth={active ? 2 : 1.75} className={active ? "text-fg" : "text-fg-3 group-hover:text-fg-2"} />
            <span className="text-left">{label}</span>
          </button>;
        })}
        {browserSettings && <button type="button" disabled={browser.busy} onClick={() => void browser.run(openBrowserSettings)} title="Tabs, passwords, privacy, shortcuts" aria-label="Browser settings, in Ardia" className={cx(NAV_ENTRY, NAV_REST)}>
          <Globe size={15} strokeWidth={1.75} className="text-fg-3 group-hover:text-fg-2" />
          <span className="text-left">Browser</span>
          <ArrowUpRight size={13} aria-hidden className="text-fg-3 md:ml-auto" />
        </button>}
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
