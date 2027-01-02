import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Building2,
  CheckCircle2,
  ChevronRight,
  Circle,
  HelpCircle,
  History,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import {
  safeImageSrc,
  stripBidiControls,
  toPlainError,
  type CompanySetupItemStatus,
  type CompanySetupStatus,
  type HubApprovalItem,
  type HubStatus,
  type SetupItemKind,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { HubAccountPanel } from "../components/HubAccountPanel";
import { JoinHubPanel } from "../components/HubJoin";
import { cx, Modal, Panel, Pill, Spinner } from "../components/ui";
import { companyApi, hubAutomationsApi, type CompanyApi, type HubAutomationsApi } from "../lib/helm-client";
import { useHelmStore } from "../store/useHelmStore";
import { HubSettings } from "./HubSettings";
import {
  describeConflictValue,
  formatRelativeTime,
  mapConflictChoice,
  plainError,
  setupKindLabel,
} from "./apps/app-helpers";

export interface CompanySettingsInitial {
  status?: CompanySetupStatus;
  hubStatus?: HubStatus;
  approvals?: HubApprovalItem[];
  releases?: { number: number; at: string; author: string; words: string; itemCount: number }[];
  now?: number;
  hideServerSettings?: boolean;
}

export interface CompanySettingsProps {
  api?: CompanyApi;
  hubApi?: HubAutomationsApi;
  initial?: CompanySettingsInitial;
}

const ITEM_STATE_BADGE: Record<CompanySetupItemStatus["state"], { label: string; tone: "ok" | "warn" | "quiet" } | null> = {
  on: null,
  removed_here: { label: "Removed on this computer", tone: "quiet" },
  removed_upstream: { label: "Removed by company", tone: "quiet" },
  conflict: { label: "Needs your choice", tone: "warn" },
};

/** Split a fact like "Can mark ready in BrightFold Laundry (laundry.orders_mark_ready)" so the tool id stays small behind plain words. */
function splitFactTechSuffix(line: string): { main: string; tech?: string } {
  const m = /^(.*?)\s*\(([a-z0-9_-]+\.[a-z0-9_.-]+)\)\s*$/i.exec(line.trim());
  if (!m) return { main: line };
  return { main: m[1]!, tech: m[2]! };
}

function formatShortDate(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}
function roleLabel(role: CompanySetupStatus["role"]): string {
  if (role === "admin") return "Admin";
  if (role === "editor") return "Editor";
  return "Person";
}

function CompanyMark({ icon, name, hubUrl }: { icon?: string; name?: string; hubUrl?: string }) {
  const trimmed = (icon ?? "").trim();
  const safeSrc = safeImageSrc(trimmed, { baseUrl: hubUrl });
  if (safeSrc) {
    return <img src={safeSrc} alt="" className="size-8 shrink-0 rounded-lg border border-line object-cover" />;
  }
  if (trimmed && !trimmed.startsWith("data:") && !trimmed.startsWith("/")) {
    return (
      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-base">
        {trimmed}
      </span>
    );
  }
  const initial = (name ?? "C").trim().charAt(0).toUpperCase() || "C";
  return (
    <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-xs font-semibold text-fg">
      {initial}
    </span>
  );
}

export function CompanySettings({ api: apiProp, hubApi: hubApiProp, initial }: CompanySettingsProps = {}) {
  const { callSystem, openSettings } = useHelmStore(
    useShallow((s) => ({ callSystem: s.callSystem, openSettings: s.openSettings })),
  );
  const api = useMemo(() => apiProp ?? companyApi(callSystem), [apiProp, callSystem]);
  const hubApi = useMemo(() => hubApiProp ?? hubAutomationsApi(callSystem), [hubApiProp, callSystem]);
  const now = initial?.now ?? Date.now();

  const [status, setStatus] = useState<CompanySetupStatus | undefined>(initial?.status);
  const [hubStatus, setHubStatus] = useState<HubStatus | undefined>(initial?.hubStatus);
  const [statusLoading, setStatusLoading] = useState(!initial?.status);
  const [statusError, setStatusError] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);

  const [approvals, setApprovals] = useState<HubApprovalItem[] | undefined>(initial?.approvals);
  const [releases, setReleases] = useState<
    { number: number; at: string; author: string; words: string; itemCount: number }[] | undefined
  >(initial?.releases);

  const [decisionDrafts, setDecisionDrafts] = useState<Record<string, { word: string; trustAuthor: boolean }>>({});
  const [lightbox, setLightbox] = useState<{ title: string; src: string }>();
  const [busyKey, setBusyKey] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [agreeModal, setAgreeModal] = useState<string[]>();

  const loadAll = useCallback(async () => {
    setStatusLoading(true);
    setStatusError(undefined);
    try {
      const [next, nextHub] = await Promise.all([
        api.setupStatus(),
        initial?.hideServerSettings ? Promise.resolve(undefined) : hubApi.hubStatus().catch(() => undefined),
      ]);
      setStatus(next);
      if (nextHub) setHubStatus(nextHub);
      setUnavailable(false);
      if (next.connected && next.reachable !== false && (next.role === "admin" || next.role === "editor")) {
        void api.approvalsList().then((r) => setApprovals(r.items), () => {});
        void api.setupReleases({ limit: 20 }).then((r) => setReleases(r.releases), () => {});
      }
    } catch (err) {
      const msg = plainError(err);
      if (msg.includes("isn't turned on yet")) {
        setUnavailable(true);
      } else {
        setStatusError(msg);
      }
    } finally {
      setStatusLoading(false);
    }
  }, [api, hubApi, initial?.hideServerSettings]);

  const seededRef = useState(() => Boolean(initial?.status))[0];
  useEffect(() => {
    if (!seededRef) void loadAll();
  }, [loadAll, seededRef]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    setNotice(undefined);
    try {
      await fn();
    } catch (err) {
      setNotice(plainError(err));
    } finally {
      setBusyKey(undefined);
    }
  };

  const syncNow = async (agreed: string[] = []) => {
    const res = await api.setupSync({ agreed });
    setStatus(res.status);
    if (res.needsAgreement && res.needsAgreement.length > 0) {
      setAgreeModal(res.needsAgreement);
      return;
    }
    setAgreeModal(undefined);
    if (res.conflictCount > 0) {
      setNotice(`Updated with ${res.conflictCount} quick ${res.conflictCount === 1 ? "question" : "questions"} below.`);
    } else if (res.updatedCount > 0) {
      setNotice(`Updated ${res.updatedCount} ${res.updatedCount === 1 ? "item" : "items"} from your company.`);
    } else {
      setNotice("Everything from your company is already up to date.");
    }
  };

  const groupedItems = useMemo(() => {
    const map = new Map<string, CompanySetupItemStatus[]>();
    for (const item of status?.items ?? []) {
      const group = setupKindLabel(item.kind);
      const list = map.get(group) ?? [];
      list.push(item);
      map.set(group, list);
    }
    return [...map.entries()];
  }, [status?.items]);

  const pendingFirstSteps = (status?.firstSteps ?? []).filter((s) => !s.done).length;
  const openQuestions = (status?.items ?? []).flatMap((item) =>
    item.conflicts.map((conflict) => ({ item, conflict })),
  );
  // One unified reachability state across the whole Company page: never show "Connected" while the server isn't answering.
  const hubNotAnswering = Boolean(
    status?.connected && (
      status.reachable === false ||
      (hubStatus?.configured && hubStatus.config.enabled && !hubStatus.connected)
    ),
  );
  const lastContactAt = status?.lastContactAt ?? hubStatus?.lastSyncAt ?? status?.syncedAt ?? null;
  const companyDownPlain = hubNotAnswering
    ? toPlainError(status?.error || hubStatus?.error || "503", { isHub: true, lastContactAt })
    : undefined;

  const companyName = status?.companyName || hubStatus?.identity?.companyName || undefined;
  const companyIcon = status?.companyIcon || hubStatus?.identity?.companyIcon || undefined;

  const getDraft = (id: string) => decisionDrafts[id] ?? { word: "", trustAuthor: false };
  const patchDraft = (id: string, patch: Partial<{ word: string; trustAuthor: boolean }>) => {
    setDecisionDrafts((prev) => ({
      ...prev,
      [id]: { ...(prev[id] ?? { word: "", trustAuthor: false }), ...patch },
    }));
  };

  return (
    <div className="flex flex-col gap-5" data-company-settings>
      {/* Top status summary */}
      {!unavailable && (
        <Panel
          title={status?.connected ? (companyName || "Your company") : "Company"}
          icon={Building2}
          actions={
            status?.connected && (
              <button
                type="button"
                disabled={busyKey === "sync"}
                onClick={() => void run("sync", () => syncNow())}
                className="btn h-7 px-2.5 text-xs"
              >
                {busyKey === "sync" ? <Spinner size={12} /> : <RefreshCw size={12} />}
                {hubNotAnswering ? "Try again" : "Check for updates"}
              </button>
            )
          }
        >
          {statusLoading ? (
            <div className="flex items-center gap-2 px-4 py-6 text-xs text-fg-3" role="status">
              <Spinner size={13} /> Loading company setup…
            </div>
          ) : statusError ? (
            <div role="alert" className="flex flex-wrap items-center gap-3 px-4 py-4 text-xs">
              <AlertCircle size={14} className="shrink-0 text-bad" />
              <span className="min-w-0 flex-1 text-fg-2">{statusError}</span>
              <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void loadAll()}>
                Try again
              </button>
            </div>
          ) : !status?.connected ? (
            <div className="flex flex-col gap-1.5 px-4 py-4 text-sm text-fg-2">
              <p className="font-medium text-fg">Not connected to a company yet</p>
              <p className="text-xs text-fg-3">
                Everything in Helm works on your own. Paste your company invite link below to get your team's apps, tools, and updates.
              </p>
            </div>
          ) : companyDownPlain ? (
            <div role="status" data-company-server-down className="flex flex-col gap-2 px-4 py-3.5 text-xs">
              <div className="flex flex-wrap items-center gap-2.5">
                {(companyName || companyIcon) && <CompanyMark icon={companyIcon} name={companyName} />}
                {companyName && <span className="text-sm font-semibold text-fg">{stripBidiControls(companyName)}</span>}
                {status.role && (
                  <Pill tone={status.role === "admin" ? "info" : "quiet"}>
                    {roleLabel(status.role)}
                  </Pill>
                )}
                {status.release !== null && <span className="text-fg-2">Version {status.release}</span>}
                <Pill tone="warn">Offline</Pill>
              </div>
              <p className="text-fg-2">{companyDownPlain.message}</p>
              {companyDownPlain.details && (
                <details className="text-2xs text-fg-3">
                  <summary className="cursor-pointer hover:text-fg-2">Details</summary>
                  <p className="mt-1 break-all font-mono text-fg-3 selectable">{companyDownPlain.details}</p>
                </details>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5 px-4 py-3.5 text-xs text-fg-2">
              {(companyName || companyIcon) && <CompanyMark icon={companyIcon} name={companyName} hubUrl={hubStatus?.url} />}
              {companyName && <span className="text-sm font-semibold text-fg">{stripBidiControls(companyName)}</span>}
              <Pill tone="ok">Connected</Pill>
              {status.role && (
                <Pill tone={status.role === "admin" ? "info" : "quiet"}>
                  {roleLabel(status.role)}
                </Pill>
              )}
              {status.syncedAt && (
                <span className="text-fg-3">Checked {formatRelativeTime(status.syncedAt, now)}</span>
              )}
              {status.news[0]?.words && (
                <span className="min-w-0 truncate text-fg-3" title={stripBidiControls(status.news[0].words)}>
                  · {stripBidiControls(status.news[0].words)}
                </span>
              )}
              {status.latestRelease !== null && status.release !== null && status.latestRelease > status.release && (
                <Pill tone="info">Update ready</Pill>
              )}
            </div>
          )}

          {notice && (
            <div role="status" className="border-t border-line bg-field px-4 py-2 text-xs text-fg-2">
              {notice}
            </div>
          )}
        </Panel>
      )}

      {/* Join panel when not connected (or when opening a join link) — never shown while already joined and server is just not answering */}
      {!initial?.hideServerSettings && !hubNotAnswering && (
        <JoinHubPanel
          api={hubApi}
          status={hubStatus ?? { configured: false, connected: Boolean(status?.connected), url: "", identity: null, lastSyncAt: null, lastEventPollAt: null, queuedEventsProcessed: 0, error: null, config: { url: "", apiKeyRef: "secret:hub_api_key", enabled: false, agentMode: "own_first", proxyDictation: false, syncIntervalSec: 30, eventPollIntervalSec: 10, maxEventsPerBatch: 10, maxEventsPerMinute: 30 } }}
          onJoined={(next) => {
            setHubStatus(next);
            void loadAll();
          }}
        />
      )}

      {/* First steps checklist */}
      {status?.connected && status.firstSteps.length > 0 && (
        <Panel
          title="First steps"
          icon={ShieldCheck}
          actions={
            <Pill tone={pendingFirstSteps === 0 ? "ok" : "warn"}>
              {pendingFirstSteps === 0 ? "All set" : `${pendingFirstSteps} left`}
            </Pill>
          }
        >
          <ul className="divide-y divide-line" data-first-steps-list>
            {status.firstSteps.map((step) => (
              <li key={step.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                {step.done ? (
                  <CheckCircle2 size={16} className="shrink-0 text-ok" />
                ) : (
                  <Circle size={16} className="shrink-0 text-fg-3" />
                )}
                <span className={cx("min-w-0 flex-1", step.done ? "text-fg-3 line-through" : "text-fg")}>
                  {step.label}
                </span>
                {!step.done && (
                  <button
                    type="button"
                    onClick={() => {
                      if (step.kind === "secret") openSettings("secrets");
                      else if (step.kind === "connection" || step.kind === "signin") openSettings("integrations");
                      else openSettings("general");
                    }}
                    className="btn h-7 px-2.5 text-xs"
                  >
                    {step.kind === "signin" ? "Sign in" : step.kind === "secret" ? "Add key" : "Set up"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/* Open questions about company updates */}
      {openQuestions.length > 0 && (
        <Panel title="Quick questions about updates" icon={HelpCircle}>
          <div className="divide-y divide-line" data-company-questions>
            {openQuestions.map(({ item, conflict }) => (
              <div key={conflict.id} className="flex flex-col gap-2.5 p-4">
                <div className="flex items-center gap-2 text-xs text-fg-3">
                  <span className="font-medium text-fg">{item.label}</span>
                  <span>·</span>
                  <span>{setupKindLabel(item.kind)}</span>
                </div>
                <p className="text-sm font-medium text-fg">{conflict.question}</p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-line bg-field px-3 py-2 text-xs">
                    <span className="text-2xs text-fg-3">Yours</span>
                    <p className="mt-0.5 text-fg">{describeConflictValue(conflict.mine)}</p>
                  </div>
                  <div className="rounded-lg border border-line bg-field px-3 py-2 text-xs">
                    <span className="text-2xs text-fg-3">New from company</span>
                    <p className="mt-0.5 text-fg">{describeConflictValue(conflict.theirs)}</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {conflict.options.map((opt, idx) => {
                    const key = `resolve:${conflict.id}:${opt.id}`;
                    const isPrimary = opt.id === "mine" || (!conflict.options.some((o) => o.id === "mine") && idx === 0);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={busyKey !== undefined || hubNotAnswering}
                        title={hubNotAnswering ? "Needs your company's server" : undefined}
                        onClick={() =>
                          void run(key, async () => {
                            const res = await api.setupResolveConflict({
                              kind: item.kind,
                              itemId: item.itemId,
                              answers: [{ conflictId: conflict.id, choice: mapConflictChoice(opt.id) }],
                            });
                            setStatus(res.status);
                            setNotice("Saved your choice.");
                          })
                        }
                        className={cx("btn h-8 px-3 text-xs", isPrimary && "btn-primary")}
                      >
                        {busyKey === key && <Spinner size={12} className={isPrimary ? "text-primary-ink" : undefined} />}
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </Panel>
      )}

      {/* Pending app approvals (same card as Hub: pictures, reads, changes, connects to, what is new) */}
      {approvals && approvals.length > 0 && (
        <Panel
          title="Waiting for approval"
          icon={KeyRound}
          actions={<Pill tone="warn">{approvals.length} waiting</Pill>}
        >
          <div className="divide-y divide-line" data-company-approvals>
            {approvals.map((item) => {
              const busy = busyKey?.startsWith(`approve:${item.id}`);
              const draft = getDraft(item.id);
              const shots = (item.screenshots ?? [])
                .map((src) => safeImageSrc(src, { baseUrl: hubStatus?.url }))
                .filter(Boolean);
              const conns = item.connections ?? [];
              const diffTitle = item.release > 1 ? `What changed since Release ${item.release - 1}` : "First release of this app";

              return (
                <div key={item.id} className="flex flex-col gap-3.5 p-4" data-approval-card={item.id}>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-fg">{item.name}</p>
                    <Pill tone="info">{item.release <= 1 ? "New" : `Update ${item.release}`}</Pill>
                    {item.audience && (
                      <Pill tone="quiet">{item.audience === "everybody" ? "Everybody" : "Whoever wants it"}</Pill>
                    )}
                    <span className="ml-auto text-xs text-fg-3">
                      Shared by <span className="font-medium text-fg-2">{item.authorName}</span> · {formatRelativeTime(item.submittedAt, now)}
                    </span>
                  </div>

                  {item.about && <p className="text-sm text-fg-2">{item.about}</p>}
                  {item.words && (
                    <div className="rounded-lg border border-line bg-field px-3 py-2 text-xs text-fg-2">
                      <span className="font-medium text-fg">Author's note:</span> {item.words}
                    </div>
                  )}
                  {item.requiresApprovalReason && (
                    <div className="rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-fg">
                      <span className="font-medium">Needs admin review:</span> {item.requiresApprovalReason}
                    </div>
                  )}

                  {/* Preview pictures (readable 1280px crop, click to enlarge) */}
                  {shots.length > 0 ? (
                    <div className="flex flex-wrap gap-3" data-approval-screenshots>
                      {shots.map((src, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setLightbox({ title: `${item.name} — Sample preview (${idx + 1})`, src })}
                          className="w-full max-w-[540px] overflow-hidden rounded-xl border border-line-2 bg-field text-left transition-colors hover:border-info"
                        >
                          <img
                            src={src}
                            alt={`Picture from the author ${idx + 1} of ${item.name}`}
                            className="max-h-[300px] w-full bg-surface object-cover object-top"
                          />
                          <div className="px-3 py-1.5 text-2xs text-fg-3">
                            <span className="font-medium text-fg-2">Picture from the author</span> · sample data — click to enlarge
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-xl border border-dashed border-line-2 bg-field px-3 py-3 text-center text-xs text-fg-3">
                      No preview pictures attached with this submission.
                    </div>
                  )}

                  {/* Same 4 structured safety & diff cards as Hub */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" data-approval-facts>
                    <div className="rounded-xl border border-line bg-field p-3 text-xs">
                      <p className="text-2xs font-semibold tracking-wide text-fg-3 uppercase">What it reads</p>
                      {item.reads.length > 0 ? (
                        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-fg-2">
                          {item.reads.map((r, i) => {
                            const { main, tech } = splitFactTechSuffix(r);
                            return (
                              <li key={i}>
                                <span>{main}</span>
                                {tech && <span className="ml-1.5 font-mono text-[10.5px] text-fg-3">{tech}</span>}
                              </li>
                            );
                          })}
                        </ul>
                      ) : (
                        <p className="mt-1.5 text-fg-3">Does not read company records.</p>
                      )}
                    </div>

                    <div className={cx("rounded-xl border bg-field p-3 text-xs", item.writes.length > 0 ? "border-warn/40" : "border-line")}>
                      <p className={cx("text-2xs font-semibold tracking-wide uppercase", item.writes.length > 0 ? "text-warn" : "text-fg-3")}>
                        What it changes
                      </p>
                      {item.writes.length > 0 ? (
                        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-fg-2">
                          {item.writes.map((w, i) => {
                            const { main, tech } = splitFactTechSuffix(w);
                            return (
                              <li key={i}>
                                <span>{main}</span>
                                {tech && <span className="ml-1.5 font-mono text-[10.5px] text-fg-3">{tech}</span>}
                              </li>
                            );
                          })}
                        </ul>
                      ) : (
                        <p className="mt-1.5 text-ok">Read-only — does not change any data.</p>
                      )}
                    </div>

                    <div className="rounded-xl border border-line bg-field p-3 text-xs">
                      <p className="text-2xs font-semibold tracking-wide text-fg-3 uppercase">Where it connects to</p>
                      {conns.length > 0 ? (
                        <ul className="mt-1.5 space-y-1.5 text-fg-2">
                          {conns.map((c, i) => (
                            <li key={i} className="flex flex-col gap-0.5">
                              <span className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-fg">{c.name}</span>
                                <Pill tone={c.inCompanySetup === false ? "warn" : "ok"}>
                                  {c.inCompanySetup === false ? "New tool" : "Company tool"}
                                </Pill>
                              </span>
                              {c.url && <span className="font-mono text-2xs text-fg-3 break-all">{c.url}</span>}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="mt-1.5 text-fg-3">Uses existing company tools.</p>
                      )}
                    </div>

                    <div className="rounded-xl border border-line bg-field p-3 text-xs">
                      <p className="text-2xs font-semibold tracking-wide text-fg-3 uppercase">{diffTitle}</p>
                      {item.changes.length > 0 ? (
                        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-fg-2">
                          {item.changes.map((ch, i) => <li key={i}>{ch}</li>)}
                        </ul>
                      ) : (
                        <p className="mt-1.5 text-fg-2">
                          {item.words || (item.release > 1 ? "No summary provided." : "Brand new app shared for the first time.")}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Decision controls */}
                  <div className="flex flex-col gap-2.5 rounded-xl border border-line-2 bg-field p-3">
                    <label className="flex flex-col gap-1 text-xs text-fg-2">
                      <span>A short word for {item.authorName} (optional when approving, helpful when declining)</span>
                      <input
                        type="text"
                        value={draft.word}
                        onChange={(e) => patchDraft(item.id, { word: e.target.value })}
                        placeholder="e.g. Looks good, or please add a confirmation before messaging drivers"
                        className="field h-8 text-xs"
                      />
                    </label>
                    <label className="flex items-start gap-2 text-xs text-fg-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draft.trustAuthor}
                        onChange={(e) => patchDraft(item.id, { trustAuthor: e.target.checked })}
                        className="mt-0.5 shrink-0"
                      />
                      <span>
                        <strong className="text-fg">Trust {item.authorName} for future updates</strong> — their next releases go live right away, except when they add scripts, local commands, or new write tools.
                      </span>
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busy || hubNotAnswering}
                        title={hubNotAnswering ? "Needs your company's server" : undefined}
                        onClick={() =>
                          void run(`approve:${item.id}:yes`, async () => {
                            await api.approvalsDecide({
                              id: item.id,
                              approve: true,
                              ...(draft.word.trim() ? { word: draft.word.trim() } : {}),
                              ...(draft.trustAuthor ? { trustAuthor: true } : {}),
                            });
                            setApprovals((prev) => prev?.filter((a) => a.id !== item.id));
                            setNotice(
                              draft.trustAuthor
                                ? `Approved "${item.name}" and trusted ${item.authorName}.`
                                : `Approved "${item.name}" and made it live.`,
                            );
                          })
                        }
                        className="btn btn-primary h-8 px-3 text-xs"
                      >
                        <ThumbsUp size={12} /> Approve &amp; make live
                      </button>
                      <button
                        type="button"
                        disabled={busy || hubNotAnswering}
                        title={hubNotAnswering ? "Needs your company's server" : undefined}
                        onClick={() =>
                          void run(`approve:${item.id}:no`, async () => {
                            await api.approvalsDecide({
                              id: item.id,
                              approve: false,
                              ...(draft.word.trim() ? { word: draft.word.trim() } : {}),
                            });
                            setApprovals((prev) => prev?.filter((a) => a.id !== item.id));
                            setNotice(`Declined "${item.name}".`);
                          })
                        }
                        className="btn btn-ghost h-8 px-2.5 text-xs text-bad"
                      >
                        <ThumbsDown size={12} /> Decline
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      {/* What you have from the company */}
      {status?.connected && (
        <Panel title={companyName ? `What you have from ${companyName}` : "What you have from the company"} icon={Building2}>
          {groupedItems.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-fg-3">
              Nothing shared in the company setup yet.
            </p>
          ) : (
            <div className="divide-y divide-line" data-company-items>
              {groupedItems.map(([groupName, items]) => (
                <div key={groupName} className="flex flex-col">
                  <div className="bg-field/60 px-4 py-1.5 text-2xs font-semibold tracking-wide text-fg-3 uppercase">
                    {groupName}
                  </div>
                  <ul className="divide-y divide-line">
                    {items.map((item) => {
                      const badge = ITEM_STATE_BADGE[item.state];
                      const key = `goback:${item.kind}:${item.itemId}`;
                      const showGoBack =
                        typeof item.canGoBack === "boolean"
                          ? item.canGoBack
                          : item.state === "removed_here" || item.state === "conflict";
                      return (
                        <li key={item.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium text-fg">{item.label}</p>
                            {item.must && (
                              <p className="text-2xs text-fg-3">Required by {companyName || "your company"}</p>
                            )}
                          </div>
                          {badge && <Pill tone={badge.tone}>{badge.label}</Pill>}
                          {showGoBack && (
                            <button
                              type="button"
                              disabled={busyKey === key || hubNotAnswering}
                              title={hubNotAnswering ? "Needs your company's server" : undefined}
                              onClick={() =>
                                void run(key, async () => {
                                  const res = await api.setupGoBack({ kind: item.kind as SetupItemKind, itemId: item.itemId });
                                  setStatus(res.status);
                                  setNotice(`Restored "${item.label}".`);
                                })
                              }
                              className="btn h-7 px-2.5 text-xs"
                            >
                              {busyKey === key ? <Spinner size={11} /> : <RotateCcw size={11} />}
                              Go back
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}

      {/* What's new */}
      {status?.connected && status.news.length > 0 && (
        <Panel title="What's new" icon={Sparkles}>
          <ul className="divide-y divide-line" data-company-news>
            {status.news.map((entry, idx) => (
              <li key={`${entry.release}-${entry.at}-${idx}`} className="flex items-start gap-3 px-4 py-3 text-sm">
                <p className="min-w-0 flex-1 text-fg-2">{stripBidiControls(entry.words)}</p>
                <span className="shrink-0 text-2xs text-fg-3">{formatRelativeTime(entry.at, now)}</span>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/* This device & your computers (when connected) */}
      {!initial?.hideServerSettings && status?.connected && (
        <HubAccountPanel key={hubStatus?.identity?.userId ?? "connected"} api={hubApi} serverDown={hubNotAnswering} />
      )}

      {/* Company setup release history (admins & editors) */}
      {releases && releases.length > 0 && (
        <Panel title="Past company updates" icon={History}>
          <ul className="divide-y divide-line">
            {releases.map((rel) => (
              <li key={rel.number} className="flex items-center gap-3 px-4 py-2.5 text-xs">
                <span className="shrink-0 font-medium text-fg-2 tnum">{formatShortDate(rel.at)}</span>
                <span className="min-w-0 flex-1 truncate text-fg-2">{stripBidiControls(rel.words || "Company update")}</span>
                <span className="shrink-0 text-fg-3">
                  {stripBidiControls(rel.author)}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/* Advanced server / cloud computer / sync settings — always closed by default */}
      {!initial?.hideServerSettings && (
        <details className="group rounded-xl border border-line bg-surface" data-company-advanced>
          <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium text-fg-2 select-none hover:text-fg">
            <ChevronRight size={15} className="shrink-0 text-fg-3 transition-transform group-open:rotate-90" />
            <span>Advanced</span>
            <span className="ml-auto text-xs font-normal text-fg-3">Manual server connection, cloud computer, and sync settings</span>
          </summary>
          <div className="flex flex-col gap-4 border-t border-line p-4">
            <HubSettings api={hubApi} mode="advanced" onStatusChange={setHubStatus} {...(hubStatus ? { initial: { status: hubStatus } } : {})} />
          </div>
        </details>
      )}

      {/* Lightbox for approval preview pictures */}
      {lightbox && (
        <Modal title={lightbox.title} onClose={() => setLightbox(undefined)} width={860}>
          <img src={lightbox.src} alt={lightbox.title} className="max-h-[72vh] w-full rounded-lg object-contain" />
        </Modal>
      )}

      {/* Local command consent modal (when company setup adds stdio servers) */}
      {agreeModal && (
        <Modal
          title="Allow programs from your company?"
          description="This company update wants to run these local commands on your computer. Only allow them if you expect them."
          onClose={() => setAgreeModal(undefined)}
          width={480}
        >
          <div className="flex flex-col gap-3">
            <ul className="flex flex-col gap-1.5 rounded-lg border border-line bg-field p-3 font-mono text-xs text-fg">
              {agreeModal.map((cmd) => (
                <li key={cmd} className="break-all">{cmd}</li>
              ))}
            </ul>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn" onClick={() => setAgreeModal(undefined)}>
                Not now
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyKey === "agree"}
                onClick={() => void run("agree", () => syncNow(agreeModal))}
              >
                {busyKey === "agree" && <Spinner size={12} className="text-primary-ink" />}
                Allow and finish update
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
