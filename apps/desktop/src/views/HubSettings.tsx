import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight, Check, Cloud, Copy, Eye, EyeOff, Flag, FolderOpen, GitBranch, Globe, KeyRound, Plus, PlugZap, RefreshCw, Route,
  Server,
} from "lucide-react";
import {
  toPlainError,
  type HubAgentMode, type HubCloudFolderStatus, type HubCloudPod, type HubCloudRegionInfo, type HubConfigPatch, type HubFleetSyncStatus, type HubIdentity, type HubStatus, type IssueReport, type IssueStatus,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { HubAccountPanel, type HubAccount } from "../components/HubAccountPanel";
import { JoinHubPanel } from "../components/HubJoin";
import { IssueReportModal } from "../components/IssueReportModal";
import { cx, EmptyState, openInHelm, Panel, Pill, Spinner, Toggle, useAction, useCopy, type Tone } from "../components/ui";
import { openAppCloudFolder } from "../lib/helm-app";
import { clearCompanyAppDrafts } from "../lib/drafts";
import { hubAutomationsApi, type HubAutomationsApi } from "../lib/helm-client";
import { HUB_API_KEY_SECRET, normalizeHubUrl } from "../lib/hub";
import { formatDate, formatInt, issueKindLabel, severityTone } from "../lib/automations";
import { errorText, useHelmStore } from "../store/useHelmStore";

export interface HubDraft {
  url: string;
  apiKey: string;
  enabled: boolean;
  agentMode: HubAgentMode;
  proxyDictation: boolean;
  syncData?: boolean;
  cloudFolderEnabled?: boolean;
  preferredRegion?: string;
  maxEventsPerBatch: string;
  maxEventsPerMinute: string;
  syncIntervalSec: string;
}

export function hubDraft(status?: HubStatus): HubDraft {
  const config = status?.config;
  return {
    url: config?.url ?? status?.url ?? "",
    apiKey: "",
    enabled: config?.enabled ?? false,
    agentMode: config?.agentMode ?? "own_first",
    proxyDictation: config?.proxyDictation ?? false,
    syncData: config?.syncData ?? true,
    cloudFolderEnabled: config?.cloudFolderEnabled ?? true,
    preferredRegion: config?.preferredRegion ?? "",
    maxEventsPerBatch: String(config?.maxEventsPerBatch ?? 10),
    maxEventsPerMinute: String(config?.maxEventsPerMinute ?? 30),
    syncIntervalSec: String(config?.syncIntervalSec ?? 30),
  };
}

const positiveInt = (value: string, label: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} must be a whole number above 0.`);
  return n;
};

const AGENT_MODES: { value: HubAgentMode; label: string; hint: string }[] = [
  { value: "own_first", label: "Its own logins, then the Hub", hint: "The Hub's accounts are used where this computer is not signed in." },
  { value: "hub_first", label: "The Hub, then its own logins", hint: "This computer's logins are used when the Hub cannot help." },
  { value: "never", label: "Only its own logins", hint: "The Hub's accounts are never used here." },
];

/** Draft → `hub.configure` patch (validated; the raw key is handled separately). */
export function hubPatch(draft: HubDraft): HubConfigPatch {
  return {
    url: normalizeHubUrl(draft.url),
    enabled: draft.enabled,
    agentMode: draft.agentMode,
    proxyDictation: draft.proxyDictation,
    ...(draft.syncData !== undefined ? { syncData: draft.syncData } : {}),
    ...(draft.cloudFolderEnabled !== undefined ? { cloudFolderEnabled: draft.cloudFolderEnabled } : {}),
    ...(draft.preferredRegion !== undefined ? { preferredRegion: draft.preferredRegion.trim() ? draft.preferredRegion.trim() : null } : {}),
    maxEventsPerBatch: positiveInt(draft.maxEventsPerBatch, "Max events per batch"),
    maxEventsPerMinute: positiveInt(draft.maxEventsPerMinute, "Max events per minute"),
    syncIntervalSec: positiveInt(draft.syncIntervalSec, "Sync interval"),
  };
}

export function hubStatusBadge(status?: HubStatus): { label: string; tone: Tone } {
  if (!status?.configured) return { label: "Not set up", tone: "quiet" };
  if (!status.config.enabled) return { label: "Off", tone: "quiet" };
  if (status.connected) return { label: "Connected", tone: "ok" };
  if (status.error) {
    const plain = toPlainError(status.error, { isHub: true, lastContactAt: status.lastSyncAt });
    if (plain.kind === "server_away" || plain.kind === "too_slow" || plain.kind === "broken") {
      return { label: "Not answering", tone: "warn" };
    }
    return { label: "Connection error", tone: "bad" };
  }
  return { label: "Connecting", tone: "warn" };
}

function HubErrorNotice({ raw, lastContactAt, className }: { raw: string; lastContactAt?: string | null; className?: string }) {
  const plain = toPlainError(raw, { isHub: true, lastContactAt });
  const tone = plain.kind === "server_away" || plain.kind === "too_slow" ? "text-warn" : "text-bad";
  return <div role="alert" className={cx("flex flex-col gap-1 text-xs", className)}>
    <p className={cx(tone, "selectable")}>{plain.message}</p>
    {plain.details && <details className="text-2xs text-fg-3">
      <summary className="cursor-pointer hover:text-fg-2">Details</summary>
      <p className="mt-1 break-all font-mono text-fg-3 selectable">{plain.details}</p>
    </details>}
  </div>;
}

type TestResult = { ok: boolean; identity: HubIdentity | null; latencyMs?: number; error?: string };

function IdentityLine({ identity }: { identity: HubIdentity }) {
  return <span className="flex min-w-0 flex-wrap items-center gap-1.5">
    <span className="font-medium text-fg">{identity.name}</span>
    <span className="text-fg-3">{identity.email}</span>
    <Pill tone={identity.role === "admin" ? "info" : "quiet"}>{identity.role === "admin" ? "Admin" : "Member"}</Pill>
  </span>;
}

function CopyField({ value, label }: { value: string; label: string }) {
  const { copied, copy } = useCopy();
  return <div className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-field py-1 pr-1 pl-3">
    <code className="min-w-0 flex-1 truncate font-mono text-sm text-fg selectable" title={value}>{value}</code>
    <button type="button" className="btn h-7 shrink-0 px-2.5 text-xs" aria-label={`Copy ${label}`} onClick={() => copy(value)}>
      {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}{copied ? "Copied" : "Copy"}</button>
  </div>;
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-line bg-field px-3 py-2">
    <span className="text-2xs text-fg-3">{label}</span>
    <span className="truncate text-sm text-fg tnum">{children}</span>
  </div>;
}

const issueStatusTone: Record<IssueStatus, Tone> = { open: "warn", acknowledged: "info", resolved: "ok" };

export function IssuesList({ issues, onStatus }: { issues: IssueReport[]; onStatus?: (issue: IssueReport, status: IssueStatus) => void }) {
  if (!issues.length) return <EmptyState compact icon={Flag} title="No reports yet">Flag N+1 queries, slow tools, or script bugs from any run of a scripted app or Automation.</EmptyState>;
  return <ul className="flex flex-col">
    {issues.map((issue) => <li key={issue.id} className="flex items-start gap-3 border-b border-line px-4 py-2.5 last:border-0">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-fg" title={issue.title}>{issue.title}</p>
        <p className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-fg-3">
          <Pill>{issueKindLabel(issue.kind)}</Pill>
          <Pill tone={severityTone(issue.severity)}>{issue.severity}</Pill>
          {issue.automationId && <span className="font-mono">{issue.automationId}</span>}
          <span className="tnum">{formatDate(issue.createdAt)}</span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Pill tone={issue.syncedToHub ? "ok" : "quiet"} title={issue.syncedToHub ? "Delivered to Helm Hub" : "Waiting in this pod's queue"}>
          {issue.syncedToHub ? "On Hub" : "Queued"}</Pill>
        {onStatus ? <select aria-label={`Status of ${issue.title}`} className="field h-6 w-[118px] py-0 text-xs" value={issue.status}
          onChange={(e) => onStatus(issue, e.target.value as IssueStatus)}>
          <option value="open">Open</option><option value="acknowledged">Acknowledged</option><option value="resolved">Resolved</option>
        </select> : <Pill tone={issueStatusTone[issue.status]}>{issue.status}</Pill>}
      </div>
    </li>)}
  </ul>;
}

/** What keeps the Cloud folder from syncing, and what the owner can answer. */
export function CloudFolderProblems({ status, busy, onAnswer }: {
  status: HubCloudFolderStatus;
  busy: boolean;
  onAnswer: (answer: { confirmDeletes?: number; restoreMissing?: boolean }) => void;
}) {
  const { decision, problems, problemCount } = status;
  return <>
    {status.lastError && <p className="text-xs text-bad selectable">{status.lastError}</p>}
    {decision && <div className="flex flex-wrap gap-2">
      <button type="button" className="btn h-7 px-2.5 text-xs" disabled={busy} onClick={() => onAnswer({ restoreMissing: true })}>
        {decision.kind === "folder" ? "Set up the folder again" : "Bring them back"}
      </button>
      {decision.kind === "deletes" && <button type="button" className="btn btn-danger h-7 px-2.5 text-xs" disabled={busy} onClick={() => onAnswer({ confirmDeletes: decision.count })}>
        Delete {formatInt(decision.count)} files everywhere
      </button>}
    </div>}
    {problemCount > 0 && <details className="text-xs text-fg-2">
      <summary className="cursor-pointer">{formatInt(problemCount)} {problemCount === 1 ? "file is" : "files are"} not synced</summary>
      <ul className="mt-1 flex max-h-48 flex-col gap-1 overflow-y-auto">
        {problems.map(({ path, message }) => <li key={path} className="selectable"><span className="font-mono text-fg">{path}</span> <span className="text-fg-3">{message}</span></li>)}
        {problemCount > problems.length && <li className="text-fg-3">and {formatInt(problemCount - problems.length)} more</li>}
      </ul>
    </details>}
  </>;
}

/** Settings → Company: connection, proxying, sync throttling, and issue reports. */
export function HubSettings({ initial, api: apiOverride, onStatusChange }: {
  initial?: { status?: HubStatus; issues?: IssueReport[]; account?: HubAccount };
  api?: HubAutomationsApi;
  onStatusChange?: (status: HubStatus) => void;
}) {
  const { callSystem, session, notify } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, session: state.session, notify: state.notify })));
  const api = useMemo(() => apiOverride ?? hubAutomationsApi(callSystem), [apiOverride, callSystem]);
  const [status, setStatus] = useState<HubStatus | undefined>(initial?.status);
  const [issues, setIssues] = useState<IssueReport[] | undefined>(initial?.issues);
  const [draft, setDraft] = useState<HubDraft>(() => hubDraft(initial?.status));
  const [dirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const setDirty = (value: boolean) => { dirtyRef.current = value; setDirtyState(value); };
  const [revealKey, setRevealKey] = useState(false);
  const [test, setTest] = useState<TestResult>();
  const [reporting, setReporting] = useState(false);
  const [error, setError] = useState("");
  const [cloudPod, setCloudPod] = useState<HubCloudPod | null>(null);
  const [cloudRegions, setCloudRegions] = useState<HubCloudRegionInfo[]>([]);
  const [filesStatus, setFilesStatus] = useState<HubCloudFolderStatus | null>(null);
  const [fleetSync, setFleetSync] = useState<HubFleetSyncStatus | null>(null);
  const save = useAction();
  const testing = useAction();
  const syncing = useAction();
  const cloudAct = useAction();
  const filesSyncAct = useAction();
  /** Bumped after "Publish to Hub" so the template panel reloads. */
  
  const loadCloudAndFiles = useCallback(async () => {
    const [cloudRes, fStatus, fFleet] = await Promise.all([
      callSystem("hub.cloud.status", {}).catch(() => null),
      callSystem("hub.files.status", {}).catch(() => null),
      callSystem("hub.sync.fleetStatus", {}).catch(() => null),
    ]);
    if (cloudRes) {
      setCloudPod(cloudRes.pod);
      setCloudRegions(cloudRes.regions);
    }
    if (fStatus) setFilesStatus(fStatus);
    if (fFleet) setFleetSync(fFleet);
  }, [callSystem]);

  const load = useCallback(async (signal?: AbortSignal) => {
    const [nextStatus, nextIssues] = await Promise.all([
      api.hubStatus(signal),
      api.issuesList({ limit: 20 }, signal).then((result) => result.items).catch((reason): IssueReport[] => {
        if (!signal?.aborted) setError(errorText(reason));
        return [];
      }),
    ]);
    if (signal?.aborted) return;
    setStatus(nextStatus);
    onStatusChange?.(nextStatus);
    setIssues(nextIssues);
    setDraft((prev) => dirtyRef.current ? prev : hubDraft(nextStatus));
    void loadCloudAndFiles();
  }, [api, loadCloudAndFiles, onStatusChange]);

  const preloaded = !!initial;
  useEffect(() => {
    if (preloaded) {
      void loadCloudAndFiles();
      return;
    }
    const controller = new AbortController();
    void load(controller.signal).catch((reason) => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [load, loadCloudAndFiles, preloaded, session]);

  const update = (patch: Partial<HubDraft>) => { setDraft((prev) => ({ ...prev, ...patch })); setDirty(true); };
  const badge = hubStatusBadge(status);
  const identity = test?.identity ?? status?.identity ?? null;
  const hubUrl = (() => { try { return normalizeHubUrl(draft.url); } catch { return ""; } })();
  // The saved key belongs to the saved address. Another one needs its own.
  const keySaved = !!status?.configured && hubUrl === status.url;

  async function saveChanges() {
    setError("");
    try {
      const next = await api.hubConfigure(hubPatch(draft), draft.apiKey.trim());
      if (!next.config.enabled) clearCompanyAppDrafts();
      setStatus(next);
      onStatusChange?.(next);
      setDraft(hubDraft(next));
      setDirty(false);
      notify(draft.apiKey.trim() ? "Helm Hub settings saved · API key stored in the secret store" : "Helm Hub settings saved");
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  async function testConnection() {
    setError("");
    setTest(undefined);
    try {
      const url = normalizeHubUrl(draft.url);
      if (!url) throw new Error("Enter your Helm Hub URL first.");
      const apiKey = draft.apiKey.trim();
      setTest(await api.hubTest({ config: { url, enabled: true }, ...(apiKey && { apiKey }) }));
    } catch (reason) {
      setTest({ ok: false, identity: null, error: errorText(reason) });
    }
  }

  async function syncNow() {
    const result = await api.hubSyncNow();
    setStatus(result.status);
    onStatusChange?.(result.status);
    notify(`Synced with your company · ${formatInt(result.eventsProcessed)} ${result.eventsProcessed === 1 ? "event" : "events"} processed`);
    void loadCloudAndFiles();
  }

  async function ensureCloudPod() {
    try {
      const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } })();
      const res = await callSystem("hub.cloud.ensure", {
        ...(draft.preferredRegion?.trim() ? { region: draft.preferredRegion.trim() } : {}),
        ...(tz ? { timezone: tz } : {}),
      });
      setCloudPod(res.pod);
      notify(res.provisioned ? `Cloud Pod provisioned in ${res.pod.region}` : `Cloud Pod running in ${res.pod.region}`);
    } catch (reason) {
      notify(errorText(reason));
    }
  }

  async function restartCloudPod() {
    try {
      const res = await callSystem("hub.cloud.restart", {});
      setCloudPod(res.pod);
      notify(`Cloud Pod restarted (${res.pod.region})`);
    } catch (reason) {
      notify(errorText(reason));
    }
  }

  async function syncFilesNow(answer: { confirmDeletes?: number; restoreMissing?: boolean } = {}) {
    try {
      const res = await callSystem("hub.files.syncNow", answer);
      setFilesStatus(res.status);
      notify(res.status.lastError ?? `Synced · ↑${res.files.uploaded} ↓${res.files.downloaded} files · ↑${res.opLog.pushed} ↓${res.opLog.pulled} ops`);
    } catch (reason) {
      notify(errorText(reason));
      void loadCloudAndFiles();
    }
  }

  async function openLocalCloudFolder() {
    try { await openAppCloudFolder(); } catch (reason) { notify(errorText(reason)); }
  }

  async function changeIssueStatus(issue: IssueReport, next: IssueStatus) {
    try {
      const { issue: updated } = await api.issuesUpdateStatus(issue.id, next);
      setIssues((prev) => prev?.map((item) => item.id === updated.id ? updated : item));
    } catch (reason) {
      notify(errorText(reason));
    }
  }

  return <>
    <JoinHubPanel api={api} status={status} onJoined={(next) => { setStatus(next); onStatusChange?.(next); setDraft(hubDraft(next)); setDirty(false); setTest(undefined); void loadCloudAndFiles(); }} />
    {status?.connected && <HubAccountPanel key={status.identity?.userId} api={api} {...(initial?.account && { initial: initial.account })} />}

    <Panel title="Connection" icon={Cloud} actions={<Pill tone={badge.tone}>{badge.label}</Pill>}>
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-fg-2">Helm Hub is your team's optional server: shared identity, webhooks that wake your Automations, shared company apps and automations, LLM / dictation proxying, and issue reports.</p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="label">Hub URL
            <input className="field font-mono text-sm" name="hubUrl" value={draft.url} placeholder="https://hub.example.com" spellCheck={false} autoComplete="off"
              onChange={(e) => update({ url: e.target.value })} />
          </label>
          <label className="label">API key of this device
            <div className="relative">
              <input className="field pr-9 font-mono text-sm" name="hubApiKey" type={revealKey ? "text" : "password"} value={draft.apiKey} autoComplete="off" spellCheck={false}
                placeholder={keySaved ? "Saved · type to replace" : "hk_…"} onChange={(e) => update({ apiKey: e.target.value })} />
              <button type="button" className="icon-btn absolute top-1/2 right-0.5 size-7 -translate-y-1/2" tabIndex={-1}
                aria-label={revealKey ? "Hide API key" : "Show API key"} onClick={() => setRevealKey((value) => !value)}>
                {revealKey ? <EyeOff size={13} /> : <Eye size={13} />}</button>
            </div>
          </label>
        </div>
        <p className="-mt-2 flex items-center gap-1.5 text-2xs text-fg-3"><KeyRound size={11} />
          Stored in this computer's write-only secret store as <span className="font-mono text-fg-2">{HUB_API_KEY_SECRET}</span>; settings only keep the reference
          {status?.config.apiKeyRef && <span className="font-mono text-fg-2">({status.config.apiKeyRef})</span>}.</p>
        <Toggle name="hubEnabled" checked={draft.enabled} onChange={(enabled) => update({ enabled })} label="Enable company connection"
          description="Sync identity and shared scripts, and poll queued webhook events for your Automations." />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn" disabled={testing.busy || !draft.url.trim()} onClick={() => void testing.run(testConnection)}>
            {testing.busy ? <Spinner size={12} /> : <PlugZap size={12} />} Test Connection</button>
          {test && (test.ok
            ? <span role="status" className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-fg-2">
                <Pill tone="ok"><Check size={10} /> {test.latencyMs !== undefined ? `${formatInt(test.latencyMs)} ms` : "OK"}</Pill>
                {test.identity && <IdentityLine identity={test.identity} />}
              </span>
            : <HubErrorNotice raw={test.error ?? "Connection failed."} lastContactAt={status?.lastSyncAt} />)}
          <button type="button" className="btn btn-primary ml-auto" disabled={save.busy || !dirty} onClick={() => void save.run(saveChanges)}>
            {save.busy ? <Spinner size={12} className="text-primary-ink" /> : null} Save changes</button>
        </div>
        {status?.error && !test && <HubErrorNotice raw={status.error} lastContactAt={status.lastSyncAt} />}
        {error && <HubErrorNotice raw={error} lastContactAt={status?.lastSyncAt} />}
        {status?.identity && !test && <p className="flex items-center gap-2 text-xs text-fg-3">Signed in as <IdentityLine identity={status.identity} /></p>}
      </div>
    </Panel>

    <Panel title="Cloud Pod & Synced Folder" icon={Server} actions={cloudPod
      ? <Pill tone={cloudPod.status === "running" ? "ok" : cloudPod.status === "error" ? "bad" : "warn"}>{cloudPod.status} · {cloudPod.region}</Pill>
      : <Pill tone="quiet">Not provisioned</Pill>}>
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-fg-2">
          Your always-on Cloud Pod keeps chats, tasks, encrypted secrets, attachments, and your local <span className="font-mono text-fg">~/Helm/Cloud</span> folder in sync through Helm Hub — so Helm works from your phone even when your laptop is closed.
        </p>

        <div className="flex flex-col gap-3 rounded-lg border border-line bg-field/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Globe size={13} className="text-fg-3" />
            <span className="text-xs font-medium text-fg">Cloud Pod Region</span>
            <select
              aria-label="Preferred region"
              className="field ml-auto h-7 w-52 py-0 text-xs"
              value={draft.preferredRegion ?? ""}
              onChange={(e) => update({ preferredRegion: e.target.value })}
            >
              <option value="">Auto (nearest to me)</option>
              {cloudRegions.map((r) => (
                <option key={r.region} value={r.region}>{r.label} ({r.region} · {r.availableSlots} free)</option>
              ))}
            </select>
          </div>

          {cloudPod ? <>
            <CopyField value={cloudPod.proxyUrl} label="Cloud Pod URL for Mobile" />
            <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
              <span>Container <span className="font-mono text-fg-2">{cloudPod.containerName}</span></span>
              <button type="button" className="btn ml-auto h-7 px-2.5 text-xs" disabled={cloudAct.busy} onClick={() => void cloudAct.run(restartCloudPod)}>
                {cloudAct.busy ? <Spinner size={11} /> : <RefreshCw size={11} />} Restart Cloud Pod
              </button>
            </div>
            {cloudPod.lastError && <p className="text-xs text-bad selectable">{cloudPod.lastError}</p>}
          </> : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-fg-3">
                {cloudRegions.length > 0
                  ? `${cloudRegions.length} regional host${cloudRegions.length === 1 ? "" : "s"} available — auto-selects nearest region.`
                  : "Register a host in Hub Dashboard → Cloud Pods to enable auto-provisioning."}
              </span>
              <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={cloudAct.busy || !status?.configured} onClick={() => void cloudAct.run(ensureCloudPod)}>
                {cloudAct.busy ? <Spinner size={11} className="text-primary-ink" /> : <Server size={11} />} Provision Cloud Pod
              </button>
            </div>
          )}
        </div>

        <Toggle name="syncData" checked={draft.syncData ?? true} onChange={(syncData) => update({ syncData })} label="Sync data & secrets via Hub"
          description="Replicates chats, tasks, secrets, and chat attachments through Hub so devices stay in sync without Tailscale. Whoever runs the Hub's server can read them." />
        <Toggle name="cloudFolderEnabled" checked={draft.cloudFolderEnabled ?? true} onChange={(cloudFolderEnabled) => update({ cloudFolderEnabled })} label="Auto-sync local Cloud folder"
          description="Mirrors your Cloud Pod /workspace into your local synced folder (Finder / Windows Explorer / Linux file manager)." />

        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-field px-3 py-2">
          <FolderOpen size={14} className="shrink-0 text-fg-3" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-xs text-fg selectable" title={filesStatus?.folderPath ?? "~/Helm/Cloud"}>{filesStatus?.folderPath ?? "~/Helm/Cloud"}</p>
            <p className="text-2xs text-fg-3">
              {filesStatus ? `${formatInt(filesStatus.fileCount)} files · ${formatInt(filesStatus.attachmentCount)} attachments · ${filesStatus.lastSyncedAt ? `synced ${formatDate(filesStatus.lastSyncedAt)}` : "not synced yet"}` : "Ready to sync"}
            </p>
          </div>
          <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void openLocalCloudFolder()}>
            <FolderOpen size={12} /> Open folder
          </button>
          <button type="button" className="btn h-7 px-2.5 text-xs" disabled={filesSyncAct.busy || !status?.configured} onClick={() => void filesSyncAct.run(() => syncFilesNow())}>
            {filesSyncAct.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Sync now
          </button>
        </div>
        {fleetSync && (
          <div className="flex flex-col gap-2 rounded-lg border border-line bg-field/40 px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-2 text-fg-2">
              <span>Cloud storage ({fleetSync.storageBackend === "s3" ? "S3" : "Hub"})</span>
              <span className="font-mono tnum">
                {fleetSync.usedBytes >= 1024 ** 3
                  ? `${(fleetSync.usedBytes / 1024 ** 3).toFixed(2)} GB`
                  : `${(fleetSync.usedBytes / 1024 ** 2).toFixed(1)} MB`}
                {" / "}
                {(fleetSync.quotaBytes / 1024 ** 3).toFixed(0)} GB
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
              <div
                className="h-full rounded-full bg-info transition-all"
                style={{ width: `${Math.min(100, Math.max(0, (fleetSync.usedBytes / Math.max(1, fleetSync.quotaBytes)) * 100))}%` }}
              />
            </div>
            {fleetSync.activeTransfers.length > 0 && (
              <div className="flex flex-col gap-1 pt-1 text-2xs text-fg-3">
                {fleetSync.activeTransfers.map((t) => {
                  const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.bytesDone / t.totalBytes) * 100)) : 0;
                  return <div key={t.transferId} className="flex items-center gap-1.5">
                    <Spinner size={10} />
                    <span className="truncate">
                      <span className="font-medium text-fg-2">{t.podName}</span> {t.direction === "upload" ? "uploading" : "downloading"}{" "}
                      <span className="font-mono text-fg-2">{t.path}</span>{t.totalBytes > 0 ? ` (${pct}%)` : ""}
                    </span>
                  </div>;
                })}
              </div>
            )}
          </div>
        )}
        {filesStatus && <CloudFolderProblems status={filesStatus} busy={filesSyncAct.busy} onAnswer={(answer) => void filesSyncAct.run(() => syncFilesNow(answer))} />}
      </div>
    </Panel>

    <Panel title="AI accounts" icon={Route}>
      <div className="flex flex-col gap-4 p-4">
        <label className="label">Agents on this computer use
          <select className="field" name="agentMode" value={draft.agentMode} onChange={(e) => update({ agentMode: e.target.value as HubAgentMode })}>
            {AGENT_MODES.map((mode) => <option key={mode.value} value={mode.value}>{mode.label}</option>)}
          </select>
          <span className="text-xs font-normal text-fg-3">{AGENT_MODES.find((mode) => mode.value === draft.agentMode)?.hint} Only for this computer.</span>
        </label>
        <Toggle name="proxyDictation" checked={draft.proxyDictation} onChange={(proxyDictation) => update({ proxyDictation })} label="Proxy Dictation requests through Hub"
          description="Send dictation audio to the Hub's transcription proxy instead of a local key." />
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
          <span>Allowed providers:</span>
          {identity?.allowedProviders.length ? identity.allowedProviders.map((provider) => <Pill key={provider} tone="info">{provider}</Pill>)
            : <span className="text-fg-2">{identity ? "None" : "—"}</span>}
          <span className="ml-auto">Monthly token limit: <span className="text-fg-2 tnum">{identity ? identity.monthlyTokenLimit ? formatInt(identity.monthlyTokenLimit) : "Unlimited" : "—"}</span></span>
        </div>
      </div>
    </Panel>

    <Panel title="Wake-Up Throttling & Git Sync" icon={GitBranch} actions={<>
      <button type="button" className="btn h-7 px-2.5 text-xs" disabled={!hubUrl} onClick={() => void openInHelm(`${hubUrl}/dashboard`).catch((reason) => notify(errorText(reason)))}>
        <ArrowUpRight size={12} /> Open Hub Dashboard</button>
      <button type="button" className="btn h-7 px-2.5 text-xs" disabled={syncing.busy || !status?.configured} onClick={() => void syncing.run(syncNow)}>
        {syncing.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Sync Now</button>
    </>}>
      <div className="flex flex-col gap-4 p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="label">Max events per batch
            <input className="field tnum" type="number" min={1} name="maxEventsPerBatch" value={draft.maxEventsPerBatch} onChange={(e) => update({ maxEventsPerBatch: e.target.value })} /></label>
          <label className="label">Max events per minute
            <input className="field tnum" type="number" min={1} name="maxEventsPerMinute" value={draft.maxEventsPerMinute} onChange={(e) => update({ maxEventsPerMinute: e.target.value })} /></label>
          <label className="label">Sync interval (seconds)
            <input className="field tnum" type="number" min={1} name="syncIntervalSec" value={draft.syncIntervalSec} onChange={(e) => update({ syncIntervalSec: e.target.value })} /></label>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Stat label="Last sync">{status?.lastSyncAt ? formatDate(status.lastSyncAt) : "Never"}</Stat>
          <Stat label="Last event poll">{status?.lastEventPollAt ? formatDate(status.lastEventPollAt) : "Never"}</Stat>
          <Stat label="Events processed">{formatInt(status?.queuedEventsProcessed ?? 0)}</Stat>
        </div>
        {identity && <p className="truncate text-2xs text-fg-3">Script repos · personal <span className="font-mono text-fg-2">{identity.gitUserRepoUrl || "—"}</span> · shared <span className="font-mono text-fg-2">{identity.gitOrgRepoUrl || "—"}</span></p>}
      </div>
    </Panel>

    <Panel title="Issues & Feedback" icon={Flag} actions={<button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setReporting(true)}><Plus size={12} /> Report Issue</button>}>
      {issues ? <IssuesList issues={issues} onStatus={(issue, next) => void changeIssueStatus(issue, next)} /> : <div className="grid h-20 place-items-center"><Spinner /></div>}
    </Panel>
    {dirty && <div className={cx("sticky bottom-0 -mx-1 flex items-center gap-2 rounded-lg border border-line-2 bg-raised px-3 py-2 shadow-pop animate-pop-in")}>
      <span className="flex-1 text-xs text-fg-2">Unsaved Helm Hub changes</span>
      <button type="button" className="btn btn-ghost h-7 text-xs" onClick={() => { setDraft(hubDraft(status)); setDirty(false); }}>Discard</button>
      <button type="button" className="btn btn-primary h-7 text-xs" disabled={save.busy} onClick={() => void save.run(saveChanges)}>Save changes</button>
    </div>}
    {reporting && <IssueReportModal api={api} context={{ draft: { kind: "helm_bug", severity: "medium" } }} onClose={() => setReporting(false)}
      onFiled={(issue) => setIssues((prev) => [issue, ...(prev ?? [])])} />}
  </>;
}
