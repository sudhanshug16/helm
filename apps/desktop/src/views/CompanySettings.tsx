import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Building2,
  Check,
  CheckCircle2,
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
  toPlainError,
  type CompanySetupItemStatus,
  type CompanySetupStatus,
  type HubApprovalItem,
  type HubStatus,
  type SetupItemKind,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, Modal, Panel, Pill, Spinner } from "../components/ui";
import { companyApi, type CompanyApi } from "../lib/helm-client";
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
  approvals?: HubApprovalItem[];
  releases?: { number: number; at: string; author: string; words: string; itemCount: number }[];
  now?: number;
  hideServerSettings?: boolean;
}

export interface CompanySettingsProps {
  api?: CompanyApi;
  initial?: CompanySettingsInitial;
}

const ITEM_STATE_BADGE: Record<CompanySetupItemStatus["state"], { label: string; tone: "ok" | "warn" | "quiet" }> = {
  on: { label: "Active", tone: "ok" },
  removed_here: { label: "Removed on this computer", tone: "quiet" },
  removed_upstream: { label: "Removed by company", tone: "quiet" },
  conflict: { label: "Needs your choice", tone: "warn" },
};

export function CompanySettings({ api: apiProp, initial }: CompanySettingsProps = {}) {
  const { callSystem, openSettings } = useHelmStore(
    useShallow((s) => ({ callSystem: s.callSystem, openSettings: s.openSettings })),
  );
  const api = useMemo(() => apiProp ?? companyApi(callSystem), [apiProp, callSystem]);
  const now = initial?.now ?? Date.now();

  const [status, setStatus] = useState<CompanySetupStatus | undefined>(initial?.status);
  const [hubStatus, setHubStatus] = useState<HubStatus | undefined>();
  const [statusLoading, setStatusLoading] = useState(!initial?.status);
  const [statusError, setStatusError] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);

  const [approvals, setApprovals] = useState<HubApprovalItem[] | undefined>(initial?.approvals);
  const [releases, setReleases] = useState<
    { number: number; at: string; author: string; words: string; itemCount: number }[] | undefined
  >(initial?.releases);

  const [busyKey, setBusyKey] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [agreeModal, setAgreeModal] = useState<string[]>();
  const [declineTarget, setDeclineTarget] = useState<{ item: HubApprovalItem; note: string }>();

  const loadAll = useCallback(async () => {
    setStatusLoading(true);
    setStatusError(undefined);
    try {
      const next = await api.setupStatus();
      setStatus(next);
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
  }, [api]);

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

  return (
    <div className="flex flex-col gap-5" data-company-settings>
      {/* Top status summary */}
      {!unavailable && (
        <Panel
          title="Company setup"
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
                Everything in Helm works on your own. Connect with a company invite link below to get your team's apps, connections, and updates.
              </p>
            </div>
          ) : companyDownPlain ? (
            <div role="status" data-company-server-down className="flex flex-col gap-2 px-4 py-3.5 text-xs">
              <div className="flex flex-wrap items-center gap-2.5">
                <Pill tone="warn">Not answering</Pill>
                <span className="min-w-0 flex-1 text-fg-2">{companyDownPlain.message}</span>
                <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => void loadAll()}>
                  Try again
                </button>
              </div>
              {companyDownPlain.details && (
                <details className="text-2xs text-fg-3">
                  <summary className="cursor-pointer hover:text-fg-2">Details</summary>
                  <p className="mt-1 break-all font-mono text-fg-3 selectable">{companyDownPlain.details}</p>
                </details>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3 px-4 py-3.5 text-xs text-fg-2">
              <Pill tone="ok">Connected</Pill>
              {status.role && (
                <Pill tone={status.role === "admin" ? "info" : "quiet"}>
                  {status.role === "admin" ? "Admin" : status.role === "editor" ? "Editor" : "Member"}
                </Pill>
              )}
              {status.release !== null && <span>Version {status.release}</span>}
              {status.syncedAt && (
                <span className="text-fg-3">Last checked {formatRelativeTime(status.syncedAt, now)}</span>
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
                    {step.kind === "signin" ? "Sign in" : step.kind === "secret" ? "Add secret" : "Set up"}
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
          <div className="flex flex-col gap-3 p-4" data-company-questions>
            {openQuestions.map(({ item, conflict }) => (
              <div key={conflict.id} className="flex flex-col gap-2.5 rounded-xl border border-warn/30 bg-field p-3.5">
                <div className="flex items-center gap-2 text-xs text-fg-3">
                  <span className="font-medium text-fg">{item.label}</span>
                  <span>·</span>
                  <span>{setupKindLabel(item.kind)}</span>
                </div>
                <p className="text-sm font-medium text-fg">{conflict.question}</p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-line bg-surface px-3 py-2 text-xs">
                    <span className="text-2xs text-fg-3">Yours</span>
                    <p className="mt-0.5 text-fg">{describeConflictValue(conflict.mine)}</p>
                  </div>
                  <div className="rounded-lg border border-line bg-surface px-3 py-2 text-xs">
                    <span className="text-2xs text-fg-3">New from company</span>
                    <p className="mt-0.5 text-fg">{describeConflictValue(conflict.theirs)}</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {conflict.options.map((opt, idx) => {
                    const key = `resolve:${conflict.id}:${opt.id}`;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={busyKey !== undefined}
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
                        className={cx("btn h-8 px-3 text-xs", idx === 0 && "btn-primary")}
                      >
                        {busyKey === key && <Spinner size={12} className={idx === 0 ? "text-primary-ink" : undefined} />}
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

      {/* What you have from the company */}
      {status?.connected && (
        <Panel title="What you have from the company" icon={Building2}>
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
                      return (
                        <li key={item.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium text-fg">{item.label}</p>
                            <p className="text-2xs text-fg-3">
                              Version {item.release}
                              {item.must ? " · Required by company" : ""}
                            </p>
                          </div>
                          <Pill tone={badge.tone}>{badge.label}</Pill>
                          <button
                            type="button"
                            disabled={busyKey === key}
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
            {status.news.map((entry) => (
              <li key={`${entry.release}-${entry.at}`} className="flex items-start gap-3 px-4 py-3 text-sm">
                <span className="pill shrink-0">v{entry.release}</span>
                <p className="min-w-0 flex-1 text-fg-2">{entry.words}</p>
                <span className="shrink-0 text-2xs text-fg-3">{formatRelativeTime(entry.at, now)}</span>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/* Pending app approvals (admins & editors) */}
      {approvals && approvals.length > 0 && (
        <Panel title="Waiting for approval" icon={KeyRound}>
          <ul className="divide-y divide-line" data-company-approvals>
            {approvals.map((item) => {
              const busy = busyKey?.startsWith(`approve:${item.id}`);
              return (
                <li key={item.id} className="flex flex-col gap-2.5 px-4 py-3.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-fg">{item.name}</p>
                      <p className="text-xs text-fg-3">
                        By {item.authorName} · {formatRelativeTime(item.submittedAt, now)}
                      </p>
                    </div>
                    <Pill tone="warn">Waiting</Pill>
                  </div>
                  {item.about && <p className="text-xs text-fg-2">{item.about}</p>}
                  {item.words && <p className="text-xs text-fg-2">What's new: {item.words}</p>}
                  {(item.reads.length > 0 || item.writes.length > 0) && (
                    <div className="rounded-lg border border-line bg-field p-2.5 text-xs text-fg-2">
                      {item.reads.length > 0 && <p>Reads: {item.reads.join(", ")}</p>}
                      {item.writes.length > 0 && <p className="mt-0.5 text-warn">Can change: {item.writes.join(", ")}</p>}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(`approve:${item.id}:yes`, async () => {
                          await api.approvalsDecide({ id: item.id, approve: true });
                          setApprovals((prev) => prev?.filter((a) => a.id !== item.id));
                          setNotice(`Approved "${item.name}".`);
                        })
                      }
                      className="btn btn-primary h-7 px-3 text-xs"
                    >
                      <ThumbsUp size={12} /> Approve
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(`approve:${item.id}:trust`, async () => {
                          await api.approvalsDecide({ id: item.id, approve: true, trustAuthor: true });
                          setApprovals((prev) => prev?.filter((a) => a.id !== item.id));
                          setNotice(`Approved "${item.name}" and trusted ${item.authorName}.`);
                        })
                      }
                      className="btn h-7 px-2.5 text-xs"
                    >
                      <Check size={12} /> Approve &amp; trust author
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDeclineTarget({ item, note: "" })}
                      className="btn btn-ghost h-7 px-2.5 text-xs text-bad"
                    >
                      <ThumbsDown size={12} /> Decline
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Panel>
      )}

      {/* Company setup release history (admins & editors) */}
      {releases && releases.length > 0 && (
        <Panel title="Past company updates" icon={History}>
          <ul className="divide-y divide-line">
            {releases.map((rel) => (
              <li key={rel.number} className="flex items-center gap-3 px-4 py-2.5 text-xs">
                <span className="pill">v{rel.number}</span>
                <span className="min-w-0 flex-1 truncate text-fg-2">{rel.words || "Company update"}</span>
                <span className="shrink-0 text-fg-3">
                  {rel.author} · {formatRelativeTime(rel.at, now)}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {/* Underlying Hub server / account / invite join settings */}
      {!initial?.hideServerSettings && <HubSettings onStatusChange={setHubStatus} />}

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

      {/* Decline approval modal */}
      {declineTarget && (
        <Modal
          title={`Decline ${declineTarget.item.name}?`}
          description="Leave a short note so the author knows what to change."
          onClose={() => setDeclineTarget(undefined)}
          width={440}
        >
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const target = declineTarget;
              setDeclineTarget(undefined);
              void run(`approve:${target.item.id}:no`, async () => {
                await api.approvalsDecide({
                  id: target.item.id,
                  approve: false,
                  ...(target.note.trim() ? { word: target.note.trim() } : {}),
                });
                setApprovals((prev) => prev?.filter((a) => a.id !== target.item.id));
                setNotice(`Declined "${target.item.name}".`);
              });
            }}
          >
            <textarea
              autoFocus
              rows={3}
              placeholder="e.g. Please remove the delete button before sharing with everyone."
              value={declineTarget.note}
              onChange={(e) => setDeclineTarget({ ...declineTarget, note: e.target.value })}
              className="field text-sm"
            />
            <div className="flex justify-end gap-2">
              <button type="button" className="btn" onClick={() => setDeclineTarget(undefined)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-danger">
                Decline
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
