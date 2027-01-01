import { useMemo, useState } from "react";
import { AlertCircle, Check, Eye, Globe, Info, ShieldAlert, Users } from "lucide-react";
import { staticCheckApp, type AppDoc, type AppSummary, type HubUserRole } from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import { summarizeAppAccess } from "./app-helpers";

export interface ShareSheetProps {
  summary: AppSummary;
  doc: AppDoc;
  /** Pre-computed plain-English description of what changed since the last shared version. */
  defaultChangeWords?: string;
  /** Current person's role in the company Hub (used to explain approval upfront for non-editors). */
  userRole?: HubUserRole | null;
  onShare(input: {
    name: string;
    about: string;
    audience: "everybody" | "opt_in";
    words?: string;
  }): Promise<{ state: "waiting" | "live"; release: number; message: string }>;
  onFixIssues?(): void;
  onClose(): void;
}

export function ShareSheet({ summary, doc, defaultChangeWords, userRole, onShare, onFixIssues, onClose }: ShareSheetProps) {
  const isUpdate = Boolean(summary.origin);
  const needsApprovalHint = userRole === "person";
  const initialAbout = summary.about || doc.description || "";
  const [name, setName] = useState(doc.name);
  const [about, setAbout] = useState(initialAbout);
  const [audience, setAudience] = useState<"everybody" | "opt_in">("everybody");
  const [changeWords, setChangeWords] = useState(defaultChangeWords || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<{ state: "waiting" | "live"; release: number; message: string }>();

  const access = useMemo(() => summarizeAppAccess(doc), [doc]);
  const check = useMemo(() => staticCheckApp(doc), [doc]);
  const blockers = check.issues.filter((i) => i.severity === "error" || i.severity === "blocker");

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await onShare({
        name: name.trim() || doc.name,
        about: about.trim(),
        audience,
        ...(isUpdate && changeWords.trim() ? { words: changeWords.trim() } : {}),
      });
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
            if (!busy && blockers.length === 0) void submit();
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
                onChange={(e) => setName(e.target.value)}
                className="field h-9 text-sm"
              />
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
                onChange={(e) => setAbout(e.target.value)}
                className="field h-9 text-sm"
              />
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
                onChange={(e) => setChangeWords(e.target.value)}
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
                onClick={() => setAudience("everybody")}
                className={cx(
                  "flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors",
                  audience === "everybody" ? "border-fg bg-active/70" : "border-line bg-field hover:border-line-2",
                )}
              >
                <Users size={15} className="mt-0.5 shrink-0 text-fg-2" />
                <span className="flex flex-col gap-0.5">
                  <span className="text-xs font-semibold text-fg">Everybody</span>
                  <span className="text-2xs leading-snug text-fg-3">Added to Apps for everyone in the company</span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={audience === "opt_in"}
                onClick={() => setAudience("opt_in")}
                className={cx(
                  "flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors",
                  audience === "opt_in" ? "border-fg bg-active/70" : "border-line bg-field hover:border-line-2",
                )}
              >
                <Globe size={15} className="mt-0.5 shrink-0 text-fg-2" />
                <span className="flex flex-col gap-0.5">
                  <span className="text-xs font-semibold text-fg">Whoever wants it</span>
                  <span className="text-2xs leading-snug text-fg-3">Listed under More from the company to get in one click</span>
                </span>
              </button>
            </div>
          </fieldset>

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

          {needsApprovalHint && (
            <div className="flex items-start gap-2 rounded-xl border border-line bg-field px-3 py-2.5 text-xs text-fg-2" data-share-approval-hint>
              <Info size={14} className="mt-0.5 shrink-0 text-fg-3" />
              <span>An admin will review this before it goes live for your company.</span>
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-bad">
              {error}
            </p>
          )}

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
              {needsApprovalHint
                ? isUpdate
                  ? "Send update for approval"
                  : "Send for approval"
                : isUpdate
                  ? "Share the new version"
                  : "Share"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
