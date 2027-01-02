import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, Eye, Globe, Info, ShieldAlert, ShieldCheck, Users } from "lucide-react";
import { formatFrozenShareWarning, staticCheckApp, type AppDoc, type AppSummary, type HubUserRole } from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import { formatRemoteFieldValue, resolveAppDraftCompany, tagAppDraftsCompany, useFieldFormDraft } from "../../lib/drafts";
import { summarizeAppAccess } from "./app-helpers";

export interface ShareSheetProps {
  summary: AppSummary;
  doc: AppDoc;
  /** Caller's company role so the sheet can tell non-editors honestly when an admin will review first. */
  userRole?: HubUserRole | null;
  companyName?: string;
  /** Pre-computed plain-English description of what changed since the last shared version. */
  defaultChangeWords?: string;
  /** Loads the synthetic-data preview picture that will be attached for admin review. */
  loadPreview?(): Promise<string | null>;
  onShare(input: {
    name: string;
    about: string;
    audience: "everybody" | "opt_in";
    words?: string;
    frozenParts?: "omit" | "include";
  }): Promise<{ state: "waiting" | "live"; release: number; message: string }>;
  onMakeLiveFirst?(): void;
  onFixIssues?(): void;
  onClose(): void;
}

export function ShareSheet({ summary, doc, userRole, companyName, defaultChangeWords, loadPreview, onShare, onMakeLiveFirst, onFixIssues, onClose }: ShareSheetProps) {
  const isUpdate = Boolean(summary.origin);
  const needsReview = userRole === "person";
  const coLabel = companyName?.trim() || "the company";
  const savedValues = useMemo(
    () => ({
      name: doc.name,
      about: summary.about || doc.description || "",
      audience: "everybody",
      changeWords: defaultChangeWords || "",
    }),
    [doc.name, summary.about, doc.description, defaultChangeWords],
  );
  const shareCompany = resolveAppDraftCompany({ appId: doc.id, origin: summary.origin, isCompanyApp: true }) ?? "company";
  const shareOwner = useMemo(() => ({ appId: doc.id, company: shareCompany }), [doc.id, shareCompany]);
  const { values, remoteChanges, setField, useRemoteValue, clearForm } = useFieldFormDraft(
    `app.share.${doc.id}`,
    savedValues,
    { owner: shareOwner },
  );
  const name = String(values.name ?? "");
  const about = String(values.about ?? "");
  const audience = values.audience === "opt_in" ? "opt_in" : "everybody";
  const changeWords = String(values.changeWords ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<{ state: "waiting" | "live"; release: number; message: string }>();
  const [previewSrc, setPreviewSrc] = useState<string | null | undefined>(loadPreview ? undefined : null);

  // The page behind makes a new function each time it draws. Only what is shown may start this over, or what the person has open goes away.
  const load = useRef(loadPreview);
  load.current = loadPreview;
  const hasPreview = Boolean(loadPreview);
  useEffect(() => {
    if (!load.current) return;
    let active = true;
    setPreviewSrc(undefined);
    void load.current()
      .then((src) => { if (active) setPreviewSrc(src ?? null); })
      .catch(() => { if (active) setPreviewSrc(null); });
    return () => { active = false; };
  }, [doc.id, doc.revision, hasPreview]);

  const access = useMemo(() => summarizeAppAccess(doc), [doc]);
  const frozenWarning = useMemo(() => formatFrozenShareWarning(doc), [doc]);
  const check = useMemo(() => staticCheckApp(doc), [doc]);
  const blockers = check.issues.filter((i) => i.severity === "error" || i.severity === "blocker");

  const submit = async (frozenParts?: "omit" | "include") => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await onShare({
        name: name.trim() || doc.name,
        about: about.trim(),
        audience,
        ...(isUpdate && changeWords.trim() ? { words: changeWords.trim() } : {}),
        ...(frozenParts ? { frozenParts } : {}),
      });
      clearForm();
      tagAppDraftsCompany(doc.id, shareCompany);
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't share right now. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={isUpdate ? "Share the new version" : "Share with the company"}
      description={
        isUpdate
          ? "Everyone using this app will get your improvements while keeping their own changes."
          : "Others can open it with their own sign-in and adjust their own copy."
      }
      onClose={onClose}
      width={500}
    >
      {result ? (
        <div className="flex flex-col gap-4 py-2" data-share-result={result.state}>
          <div className="flex items-start gap-3 rounded-xl border border-ok/30 bg-ok-soft p-3.5">
            <Check size={16} className="mt-0.5 shrink-0 text-ok" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-fg">
                {result.state === "waiting" ? "Sent for approval" : isUpdate ? "New version shared" : "Shared with the company"}
              </p>
              <p className="mt-0.5 text-xs text-fg-2">
                {result.message ||
                  (result.state === "waiting"
                    ? "An admin will review what it reads and changes before everyone sees it."
                    : audience === "everybody"
                      ? "It will appear in Apps for everyone in your company."
                      : "Teammates can get it with one click under More from the company.")}
              </p>
            </div>
          </div>
          <div className="flex justify-end">
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          data-share-form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && blockers.length === 0) void submit(frozenWarning ? "omit" : undefined);
          }}
        >
          {/* Name & one-line summary */}
          <div className="flex flex-col gap-3">
            <label htmlFor="share-app-name" className="flex flex-col gap-1 text-xs font-medium text-fg-2">
              <span>Name</span>
              <input
                id="share-app-name"
                name="appName"
                data-share-name
                type="text"
                required
                maxLength={120}
                placeholder="e.g. Late Rush Orders"
                value={name}
                onChange={(e) => setField("name", e.target.value)}
                className="field h-9 text-sm"
              />
              {Object.prototype.hasOwnProperty.call(remoteChanges, "name") && (
                <span data-field-remote-change="name" className="flex items-center gap-2 text-2xs font-normal text-fg-3">
                  <span className="min-w-0 truncate">Updated elsewhere: <span className="font-medium text-fg-2">{formatRemoteFieldValue(remoteChanges.name)}</span></span>
                  <button type="button" className="shrink-0 font-medium text-fg hover:underline" onClick={() => useRemoteValue("name")}>Use it</button>
                </span>
              )}
            </label>
            <label htmlFor="share-app-about" className="flex flex-col gap-1 text-xs font-medium text-fg-2">
              <span>One line about what it does</span>
              <input
                id="share-app-about"
                name="appAbout"
                data-share-about
                autoFocus={Boolean(doc.name.trim())}
                type="text"
                maxLength={500}
                placeholder="e.g. Today's late orders with one-click driver messages"
                value={about}
                onChange={(e) => setField("about", e.target.value)}
                className="field h-9 text-sm"
              />
              {Object.prototype.hasOwnProperty.call(remoteChanges, "about") && (
                <span data-field-remote-change="about" className="flex items-center gap-2 text-2xs font-normal text-fg-3">
                  <span className="min-w-0 truncate">Updated elsewhere: <span className="font-medium text-fg-2">{formatRemoteFieldValue(remoteChanges.about)}</span></span>
                  <button type="button" className="shrink-0 font-medium text-fg hover:underline" onClick={() => useRemoteValue("about")}>Use it</button>
                </span>
              )}
            </label>
          </div>

          {/* What changed (for updates) */}
          {isUpdate && (
            <label className="flex flex-col gap-1 text-xs font-medium text-fg-2">
              <span>What's new in this version</span>
              <textarea
                rows={2}
                maxLength={500}
                value={changeWords}
                onChange={(e) => setField("changeWords", e.target.value)}
                placeholder="e.g. Added a priority filter and bag count"
                className="field text-sm"
              />
            </label>
          )}

          {/* Audience */}
          <fieldset className="flex flex-col gap-2">
            <legend className="text-xs font-medium text-fg-2">Who gets it</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                role="radio"
                aria-checked={audience === "everybody"}
                onClick={() => setField("audience", "everybody")}
                className={cx(
                  "flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors",
                  audience === "everybody" ? "border-fg bg-active/70" : "border-line bg-field hover:border-line-2",
                )}
              >
                <Users size={15} className="mt-0.5 shrink-0 text-fg-2" />
                <span className="flex flex-col gap-0.5">
                  <span className="text-xs font-semibold text-fg">Everybody</span>
                  <span className="text-2xs leading-snug text-fg-3">
                    {needsReview
                      ? "Added to company setup for everyone once an admin approves it"
                      : "Added to company setup — arrives in everyone's Apps on join and next sync"}
                  </span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={audience === "opt_in"}
                onClick={() => setField("audience", "opt_in")}
                className={cx(
                  "flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors",
                  audience === "opt_in" ? "border-fg bg-active/70" : "border-line bg-field hover:border-line-2",
                )}
              >
                <Globe size={15} className="mt-0.5 shrink-0 text-fg-2" />
                <span className="flex flex-col gap-0.5">
                  <span className="text-xs font-semibold text-fg">Whoever wants it</span>
                  <span className="text-2xs leading-snug text-fg-3">
                    Listed under More from {coLabel} to get in one click
                  </span>
                </span>
              </button>
            </div>
          </fieldset>

          {/* Preview picture shown before sending (100% synthetic sample data, never live records) */}
          {loadPreview && (
            <div className="flex flex-col gap-2 rounded-xl border border-line bg-field p-3 text-xs" data-share-preview>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-fg">Picture admins will see</span>
                <span className="inline-flex items-center gap-1 text-2xs text-ok">
                  <ShieldCheck size={12} aria-hidden />
                  Sample data only
                </span>
              </div>
              {previewSrc === undefined ? (
                <div className="flex h-28 items-center justify-center gap-2 rounded-lg border border-line bg-surface text-fg-3">
                  <Spinner size={13} />
                  <span>Drawing preview with sample rows…</span>
                </div>
              ) : previewSrc ? (
                <div className="overflow-hidden rounded-lg border border-line bg-surface">
                  <img
                    src={previewSrc}
                    alt={`Sample preview of ${name || doc.name}`}
                    className="max-h-[220px] w-full object-cover object-top"
                  />
                </div>
              ) : (
                <p className="text-fg-3">No picture will be attached from this computer.</p>
              )}
              <p className="text-2xs text-fg-3">
                Made with invented sample values so your real records never leave your computer.
              </p>
            </div>
          )}

          {/* Plain-English reads & changes */}
          <div className="flex flex-col gap-2 rounded-xl border border-line bg-field p-3 text-xs" data-share-access-summary>
            <p className="font-medium text-fg">What this app reads and changes</p>
            {access.reads.length === 0 && access.writes.length === 0 ? (
              <p className="text-fg-3">This app doesn't read from or change any connected services yet.</p>
            ) : (
              <ul className="flex flex-col gap-1.5 text-fg-2">
                {access.reads.map((line) => (
                  <li key={`r:${line}`} className="flex items-start gap-2">
                    <Eye size={13} className="mt-0.5 shrink-0 text-fg-3" />
                    <span>{line}</span>
                  </li>
                ))}
                {access.writes.map((line) => (
                  <li key={`w:${line}`} className="flex items-start gap-2">
                    <ShieldAlert size={13} className="mt-0.5 shrink-0 text-warn" />
                    <span>Can change: {line}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Static check blockers */}
          {blockers.length > 0 && (
            <div role="alert" className="flex flex-col gap-2 rounded-xl border border-bad/30 bg-bad-soft p-3 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-bad">
                <AlertCircle size={13} />
                <span>Fix {blockers.length === 1 ? "this issue" : `these ${blockers.length} issues`} before sharing</span>
              </div>
              <ul className="list-disc space-y-0.5 pl-4 text-fg-2">
                {blockers.slice(0, 4).map((b, i) => (
                  <li key={i}>{b.message}</li>
                ))}
              </ul>
              {onFixIssues && (
                <div>
                  <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => { onClose(); onFixIssues(); }}>
                    Open Change to fix
                  </button>
                </div>
              )}
            </div>
          )}

          {frozenWarning && (
            <div
              role="status"
              data-share-frozen-warning
              className="flex items-start gap-2.5 rounded-xl border border-warn/40 bg-warn/10 p-3 text-xs text-fg"
            >
              <AlertCircle size={14} className="mt-0.5 shrink-0 text-warn" />
              <span>{frozenWarning.sentence}</span>
            </div>
          )}

          {needsReview && (
            <div className="flex items-start gap-2 rounded-xl border border-line bg-field px-3 py-2 text-xs text-fg-2" data-share-approval-note data-share-approval-hint>
              <Info size={14} className="mt-0.5 shrink-0 text-fg-3" />
              <span>An admin will review what this app reads and changes before it goes live for {coLabel}.</span>
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-bad">
              {error}
            </p>
          )}

          {frozenWarning ? (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1" data-share-frozen-actions>
              <button type="button" className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button
                type="button"
                className="btn"
                data-share-make-live
                disabled={busy}
                onClick={() => {
                  onClose();
                  onMakeLiveFirst?.();
                }}
              >
                Make them live first
              </button>
              <button
                type="button"
                className="btn"
                data-share-as-is
                disabled={busy || !name.trim() || blockers.length > 0}
                onClick={() => void submit("include")}
              >
                Share them as they are
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                data-share-leave-out
                disabled={busy || !name.trim() || blockers.length > 0}
              >
                {busy && <Spinner size={12} className="text-primary-ink" />}
                Leave them out
              </button>
            </div>
          ) : (
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !name.trim() || blockers.length > 0}
              >
                {busy && <Spinner size={12} className="text-primary-ink" />}
                {needsReview ? (isUpdate ? "Send update for approval" : "Send for approval") : isUpdate ? "Share the new version" : "Share"}
              </button>
            </div>
          )}
        </form>
      )}
    </Modal>
  );
}
