import { useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Building2,
  Check,
  ChevronRight,
  CloudOff,
  Download,
  Ellipsis,
  Flag,
  History,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { stripBidiControls, validateDataImageUri, type AppId, type AppRemovedNotice, type AppSummary, type HubAppId, type HubCatalogueApp, type IssueReport } from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import { useDraft } from "../../lib/drafts";
import { MenuButton, MenuItem } from "./MenuButton";
import { formatRelativeTime } from "./app-helpers";

export interface AppsHomeProps {
  apps: readonly AppSummary[] | undefined;
  catalogue: readonly HubCatalogueApp[] | undefined;
  /** Open teammate reports from Hub for apps this person owns or administers. */
  reportedIssues?: readonly IssueReport[];
  companyName?: string;
  companyIcon?: string;
  removedNotices?: readonly AppRemovedNotice[];
  catalogueLoading?: boolean;
  catalogueError?: string;
  listError?: string;
  offline?: boolean;
  busy?: string;
  now?: number;
  onRetryList(): void;
  onRetryCatalogue?(): void;
  onCheckUpdates?(): Promise<void>;
  onResolveIssue?(issueId: string): Promise<void>;
  onDismissRemovedNotice?(noticeId: string): Promise<void>;
  onOpen(appId: AppId, opts?: { edit?: boolean; openHistory?: boolean; openShare?: boolean }): void;
  onBuildFromPrompt(prompt: string): Promise<void>;
  onCreateBlank(name: string): Promise<void>;
  onInstall(hubAppId: HubAppId): Promise<void>;
  onRename(appId: AppId, name: string): Promise<void>;
  onDelete(appId: AppId): Promise<void>;
}

function AppIconBadge({ icon, name, company }: { icon?: string; name: string; company?: boolean }) {
  const glyph = icon?.trim() && icon.trim().length <= 2 ? icon.trim() : name.trim().charAt(0).toUpperCase() || "A";
  return (
    <span
      aria-hidden
      className={cx(
        "grid size-9 shrink-0 place-items-center rounded-xl text-[13.5px] font-semibold tracking-[-0.02em]",
        company
          ? "border border-line-2 bg-field text-fg"
          : "bg-primary text-primary-ink",
      )}
    >
      {glyph}
    </span>
  );
}

export function AppsHome(props: AppsHomeProps) {
  const { apps, catalogue, companyName, companyIcon, removedNotices, catalogueLoading, catalogueError, listError, offline, now = Date.now() } = props;
  const companyDisplay = companyName?.trim();
  const companyIconTrimmed = companyIcon?.trim();
  const [search, setSearch] = useState("");
  const [prompt, setPrompt, clearPrompt] = useDraft("apps.home.prompt", "");
  const [blankName, setBlankName] = useState<string | undefined>();
  const [renaming, setRenaming] = useState<{ id: AppId; name: string } | undefined>();
  const [deleting, setDeleting] = useState<AppSummary | undefined>();
  const [pending, setPending] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const promptRef = useRef<HTMLTextAreaElement>(null);

  const busy = props.busy ?? pending;

  const run = async (key: string, fn: () => Promise<void>) => {
    setPending(key);
    setActionError(undefined);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(undefined);
    }
  };

  const q = search.trim().toLowerCase();
  const matches = (name: string, about: string) =>
    !q || name.toLowerCase().includes(q) || about.toLowerCase().includes(q);

  const { yours, fromCompany, moreFromCompany, sharedNames } = useMemo(() => {
    const installed = apps ?? [];
    const installedHubIds = new Set(installed.map((a) => a.origin?.hubAppId).filter(Boolean));
    const yoursList = installed.filter((a) => !a.origin && matches(a.name, a.about));
    const companyList = installed.filter((a) => Boolean(a.origin) && matches(a.name, a.about));
    const moreList = (catalogue ?? []).filter(
      (c) =>
        c.state === "live"
        && !c.installedAppId
        && !installedHubIds.has(c.hubAppId)
        && matches(c.name, c.about),
    );
    const personalNameSet = new Set(installed.filter((a) => !a.origin).map((a) => a.name.trim().toLowerCase()));
    const companyNameSet = new Set([
      ...installed.filter((a) => Boolean(a.origin)).map((a) => a.name.trim().toLowerCase()),
      ...(catalogue ?? []).map((c) => c.name.trim().toLowerCase()),
    ]);
    const dupNames = new Set<string>();
    for (const n of personalNameSet) {
      if (companyNameSet.has(n)) dupNames.add(n);
    }
    return { yours: yoursList, fromCompany: companyList, moreFromCompany: moreList, sharedNames: dupNames };
  }, [apps, catalogue, q]);

  const submitPrompt = () => {
    const trimmed = prompt.trim();
    if (!trimmed || busy) return;
    void run("build", async () => {
      await props.onBuildFromPrompt(trimmed);
      clearPrompt();
    });
  };

  const totalVisible = yours.length + fromCompany.length + moreFromCompany.length;

  const renderAppRow = (app: AppSummary, idx: number, total: number, isCompany: boolean) => {
    const rawNewsWords = stripBidiControls(app.news?.words?.trim() ?? "");
    const hasMeaningfulNews = Boolean(app.hasNews && rawNewsWords && rawNewsWords !== "Everything is up to date.");
    const hasDot = app.conflictCount > 0 || hasMeaningfulNews;
    const isRenaming = renaming?.id === app.id;
    const aboutLine = stripBidiControls(app.about || `Updated ${formatRelativeTime(app.updatedAt, now)}`);
    const updateLine = app.conflictCount > 0
      ? "Needs your choice"
      : hasMeaningfulNews
        ? rawNewsWords
        : undefined;

    return (
      <li
        key={app.id}
        data-app-row={app.id}
        className={cx(
          "group relative flex min-h-[62px] items-center gap-3 px-4 py-2.5 transition-colors hover:bg-hover",
          idx < total - 1 && "border-b border-line",
        )}
      >
        <div className="relative shrink-0">
          <AppIconBadge icon={app.icon} name={app.name} company={isCompany} />
          {hasDot && (
            <span
              aria-label={app.conflictCount > 0 ? "Needs your choice" : "Something is new"}
              data-news-dot
              className={cx(
                "absolute -top-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-surface",
                app.conflictCount > 0 ? "bg-warn" : "bg-info",
              )}
            />
          )}
        </div>

        {isRenaming ? (
          <form
            className="relative z-10 flex min-w-0 flex-1 items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const next = renaming.name.trim();
              if (next && next !== app.name) {
                void run(`rename:${app.id}`, () => props.onRename(app.id, next)).then(() => setRenaming(undefined));
              } else {
                setRenaming(undefined);
              }
            }}
          >
            <input
              autoFocus
              aria-label="App name"
              className="field h-8 max-w-[300px] flex-1 text-sm"
              maxLength={120}
              value={renaming.name}
              onChange={(e) => setRenaming({ id: app.id, name: e.target.value })}
              onKeyDown={(e) => { if (e.key === "Escape") setRenaming(undefined); }}
            />
            <button type="submit" className="btn btn-primary h-8 px-2.5 text-xs">Save</button>
            <button type="button" className="btn h-8 px-2 text-xs" onClick={() => setRenaming(undefined)}>Cancel</button>
          </form>
        ) : (
          <button
            type="button"
            disabled={!!busy}
            aria-label={`Open ${app.name}`}
            onClick={() => props.onOpen(app.id)}
            className="flex min-w-0 flex-1 flex-col items-start text-left after:absolute after:inset-0 after:content-['']"
          >
            <span className="flex max-w-full items-center gap-2">
              <span className="truncate text-[14px] font-medium text-fg">{app.name}</span>
              {sharedNames.has(app.name.trim().toLowerCase()) && (
                <span className="rounded-md border border-line bg-field px-1.5 py-0.5 text-[10.5px] font-medium text-fg-2 shrink-0">
                  {isCompany ? "Company copy" : "Your own"}
                </span>
              )}
              {app.conflictCount > 0 && (
                <span className="pill pill-warn shrink-0">Question</span>
              )}
              {app.conflictCount === 0 && hasMeaningfulNews && (
                <span className="pill pill-info shrink-0">New</span>
              )}
            </span>
            <span className="max-w-full truncate text-xs text-fg-3">{aboutLine}</span>
            {updateLine && (
              <span className={cx("mt-0.5 max-w-full truncate text-2xs", app.conflictCount > 0 ? "text-warn" : "text-info")}>
                {updateLine}
              </span>
            )}
          </button>
        )}

        {busy === `open:${app.id}` || busy === `rename:${app.id}` ? (
          <Spinner size={14} className="relative z-10 shrink-0" />
        ) : (
          <div className="relative z-10 flex shrink-0 items-center gap-1">
            <MenuButton
              label={`${app.name} options`}
              align="right"
              width={200}
              buttonClassName="icon-btn size-7 opacity-60 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100"
              button={<Ellipsis size={15} />}
            >
              {(close) => (
                <>
                  <MenuItem
                    icon={<Pencil size={14} />}
                    title="Change"
                    onClick={() => { close(); props.onOpen(app.id, { edit: true }); }}
                  />
                  <MenuItem
                    icon={<Share2 size={14} />}
                    title={app.origin ? "Share new version" : "Share with company"}
                    onClick={() => { close(); props.onOpen(app.id, { openShare: true }); }}
                  />
                  <MenuItem
                    icon={<History size={14} />}
                    title="History"
                    onClick={() => { close(); props.onOpen(app.id, { openHistory: true }); }}
                  />
                  <MenuItem
                    icon={<Pencil size={14} />}
                    title="Rename"
                    onClick={() => { close(); setRenaming({ id: app.id, name: app.name }); }}
                  />
                  <MenuItem
                    icon={<Trash2 size={14} />}
                    title="Delete"
                    tone="bad"
                    onClick={() => { close(); setDeleting(app); }}
                  />
                </>
              )}
            </MenuButton>
            <ChevronRight size={15} className="text-fg-3" aria-hidden />
          </div>
        )}
      </li>
    );
  };

  return (
    <section aria-label="Apps home" className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-apps-home>
      {offline && (
        <div
          role="status"
          data-apps-offline-bar
          className="sticky top-0 z-20 flex items-center gap-2 border-b border-warn/25 bg-warn-soft px-4 py-2 text-xs text-fg backdrop-blur-sm"
        >
          <CloudOff size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1">You're offline. Your saved apps are still here.</span>
          <button type="button" className="btn h-6 px-2 text-2xs" onClick={props.onRetryList}>
            Try again
          </button>
        </div>
      )}

      <div className="mx-auto flex w-full max-w-[820px] flex-col gap-6 px-4 pt-6 pb-12 sm:px-6">
        {/* Notices when a company app was turned off or removed */}
        {removedNotices && removedNotices.length > 0 && (
          <div className="flex flex-col gap-2" data-apps-removed-notices>
            {removedNotices.map((n) => (
              <div
                key={n.id}
                role="status"
                className="flex items-start gap-3 rounded-xl border border-warn/30 bg-warn-soft px-4 py-3 text-xs text-fg"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-fg">
                    {n.appName} was {n.kind === "recalled" ? "removed" : "turned off"} by {companyDisplay || "your company"}
                  </p>
                  <p className="mt-0.5 text-fg-2">{n.reason}</p>
                </div>
                {props.onDismissRemovedNotice && (
                  <button
                    type="button"
                    aria-label={`Dismiss notice for ${n.appName}`}
                    onClick={() => void run(`dismiss:${n.id}`, () => props.onDismissRemovedNotice!(n.id))}
                    className="btn h-7 shrink-0 px-2.5 text-xs"
                  >
                    Dismiss
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {/* One prompt box: "What should it do?" */}
        <div className="flex flex-col gap-2">
          <div
            className="flex flex-col gap-2 rounded-2xl border border-line-2 bg-surface p-3 shadow-composer transition-[border-color] focus-within:border-fg-3/50"
            data-new-app-box
          >
            <label htmlFor="apps-home-prompt" className="flex items-center gap-1.5 px-1 text-xs font-medium text-fg-2">
              <Sparkles size={13} className="text-info" />
              What should it do?
            </label>
            <textarea
              id="apps-home-prompt"
              ref={promptRef}
              rows={2}
              value={prompt}
              disabled={!!busy}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submitPrompt();
                }
              }}
              placeholder="e.g. A page with today's late orders and a button to message the driver"
              className="w-full resize-none bg-transparent px-1 text-sm text-fg placeholder:text-fg-3 focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              {blankName === undefined ? (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => setBlankName("")}
                  className="btn btn-ghost h-7 px-2 text-xs text-fg-3 hover:text-fg"
                >
                  <Plus size={12} /> Start blank
                </button>
              ) : (
                <form
                  className="flex flex-wrap items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = blankName.trim();
                    if (!trimmed) return;
                    void run("blank", () => props.onCreateBlank(trimmed)).then(() => setBlankName(undefined));
                  }}
                >
                  <input
                    autoFocus
                    aria-label="New app name"
                    placeholder="App name…"
                    maxLength={120}
                    value={blankName}
                    onChange={(e) => setBlankName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Escape") setBlankName(undefined); }}
                    className="field h-7 w-44 text-xs"
                  />
                  <button type="submit" className="btn h-7 px-2.5 text-xs" disabled={!blankName.trim() || !!busy}>
                    Create
                  </button>
                  <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setBlankName(undefined)}>
                    Cancel
                  </button>
                </form>
              )}

              <button
                type="button"
                disabled={!prompt.trim() || !!busy}
                onClick={submitPrompt}
                className="btn btn-primary h-8 px-3 text-xs"
              >
                {busy === "build" ? <Spinner size={12} className="text-primary-ink" /> : <ArrowUp size={13} />}
                Make it
              </button>
            </div>
          </div>
          {actionError && (
            <p role="alert" className="px-1 text-xs text-bad">
              {actionError}
            </p>
          )}
        </div>

        {/* Teammate reports for apps this person owns */}
        {props.reportedIssues && props.reportedIssues.length > 0 && (
          <div className="flex flex-col gap-2" data-reported-issues>
            <div className="flex items-center gap-2 px-1">
              <h2 className="section-title">Reported issues</h2>
              <span className="pill pill-warn">{props.reportedIssues.length}</span>
            </div>
            <ul className="card divide-y divide-line overflow-hidden">
              {props.reportedIssues.map((issue) => {
                const matchedApp = (apps ?? []).find(
                  (a) => a.origin?.hubAppId === issue.automationId || a.id === issue.automationId,
                );
                const resolving = busy === `resolve:${issue.id}`;
                return (
                  <li key={issue.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-xs">
                    <Flag size={14} className="shrink-0 text-warn" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-fg">{issue.title}</p>
                      <p className="mt-0.5 truncate text-fg-3">
                        {issue.userName ? `From ${issue.userName} · ` : ""}
                        {formatRelativeTime(issue.createdAt, now)}
                        {issue.description ? ` · ${issue.description.split("\n").slice(-1)[0]}` : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {matchedApp && (
                        <button
                          type="button"
                          className="btn h-7 px-2.5 text-xs"
                          onClick={() => props.onOpen(matchedApp.id)}
                        >
                          Open app
                        </button>
                      )}
                      {props.onResolveIssue && (
                        <button
                          type="button"
                          className="btn btn-ghost h-7 px-2 text-xs"
                          disabled={resolving}
                          onClick={() => void run(`resolve:${issue.id}`, () => props.onResolveIssue!(issue.id))}
                        >
                          {resolving ? <Spinner size={11} /> : <Check size={12} />}
                          Resolve
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* Search + quiet refresh */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-3" />
            <input
              type="search"
              aria-label="Search apps"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape" && search) setSearch(""); }}
              placeholder="Search apps…"
              className="field h-9 w-full pr-8 pl-9 text-sm"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch("")}
                className="icon-btn absolute top-1/2 right-1.5 size-6 -translate-y-1/2"
              >
                <X size={13} />
              </button>
            )}
          </div>
          {props.onCheckUpdates && !offline && (
            <MenuButton
              label="More app actions"
              align="right"
              width={200}
              buttonClassName="btn h-9 shrink-0 px-2.5 text-xs"
              button={busy === "updates" ? <Spinner size={13} /> : <Ellipsis size={15} />}
            >
              {(close) => (
                <MenuItem
                  icon={<RefreshCw size={14} />}
                  title="Check updates"
                  onClick={() => {
                    close();
                    void run("updates", props.onCheckUpdates!);
                  }}
                />
              )}
            </MenuButton>
          )}
        </div>

        {/* Loading / error / lists */}
        {listError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-4 text-sm">
            <span className="min-w-0 flex-1 text-fg-2">Couldn't load your apps: {listError}</span>
            <button type="button" className="btn h-8 px-3 text-xs" onClick={props.onRetryList}>
              <RefreshCw size={12} /> Try again
            </button>
          </div>
        ) : !apps ? (
          <div className="flex flex-col overflow-hidden rounded-xl border border-line bg-surface" aria-busy="true" aria-label="Loading apps">
            {[0, 1, 2].map((i) => (
              <div key={i} className={cx("flex h-[62px] items-center gap-3 px-4", i < 2 && "border-b border-line")}>
                <span className="size-9 rounded-xl bg-active" />
                <span className="flex flex-col gap-1.5">
                  <span className="h-3 w-36 rounded bg-active" />
                  <span className="h-2.5 w-52 rounded bg-field" />
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            {/* Search zero results */}
            {q && totalVisible === 0 && (
              <div className="rounded-xl border border-dashed border-line-2 px-4 py-8 text-center">
                <p className="text-sm font-medium text-fg">No apps match "{search.trim()}"</p>
                <p className="mt-1 text-xs text-fg-3">Try another word, or ask Helm to make it above.</p>
                <button type="button" className="btn mt-3 h-7 px-3 text-xs" onClick={() => setSearch("")}>
                  Clear search
                </button>
              </div>
            )}

            {/* Empty overall */}
            {!q && apps.length === 0 && moreFromCompany.length === 0 && (
              <div className="rounded-xl border border-dashed border-line-2 px-6 py-10 text-center">
                <p className="text-sm font-medium text-fg">No apps yet</p>
                <p className="mt-1 text-xs text-fg-3">
                  Type what you need in the box above and Helm will build it for you.
                </p>
              </div>
            )}

            {/* Yours */}
            {yours.length > 0 && (
              <div className="flex flex-col gap-2" data-section="yours">
                <div className="flex items-baseline gap-2 px-0.5">
                  <h2 className="section-title">Yours</h2>
                  <span className="text-2xs text-fg-3 tnum">{yours.length}</span>
                </div>
                <ul className="flex flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-card">
                  {yours.map((app, i) => renderAppRow(app, i, yours.length, false))}
                </ul>
              </div>
            )}

            {/* From your company */}
            {fromCompany.length > 0 && (
              <div className="flex flex-col gap-2" data-section="from-company">
                <div className="flex items-center gap-2 px-0.5">
                  {companyIconTrimmed && (
                    companyIconTrimmed.startsWith("data:")
                      ? (validateDataImageUri(companyIconTrimmed).ok
                        ? <img src={companyIconTrimmed} alt="" className="size-4 rounded object-cover" />
                        : null)
                      : <span aria-hidden className="text-xs">{stripBidiControls(companyIconTrimmed)}</span>
                  )}
                  <h2 className="section-title">{companyDisplay ? `From ${companyDisplay}` : "From your company"}</h2>
                  <span className="text-2xs text-fg-3 tnum">{fromCompany.length}</span>
                </div>
                <ul className="flex flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-card">
                  {fromCompany.map((app, i) => renderAppRow(app, i, fromCompany.length, true))}
                </ul>
              </div>
            )}

            {/* More from the company */}
            {(moreFromCompany.length > 0 || catalogueLoading || catalogueError) && (
              <div className="flex flex-col gap-2" data-section="more-company">
                <div className="flex items-baseline gap-2 px-0.5">
                  <h2 className="section-title">{companyDisplay ? `More from ${companyDisplay}` : "More from the company"}</h2>
                  {moreFromCompany.length > 0 && <span className="text-2xs text-fg-3 tnum">{moreFromCompany.length}</span>}
                </div>

                {catalogueError ? (
                  <div className="flex items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-xs text-fg-3">
                    <Building2 size={14} className="shrink-0" />
                    <span className="min-w-0 flex-1">{catalogueError}</span>
                    {props.onRetryCatalogue && (
                      <button type="button" className="btn h-7 px-2.5 text-xs" onClick={props.onRetryCatalogue}>
                        Try again
                      </button>
                    )}
                  </div>
                ) : catalogueLoading && moreFromCompany.length === 0 ? (
                  <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-4 py-3 text-xs text-fg-3">
                    <Spinner size={12} /> Checking company apps…
                  </div>
                ) : (
                  <ul className="flex flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-card">
                    {moreFromCompany.map((item, i) => {
                      const installing = busy === `install:${item.hubAppId}`;
                      return (
                        <li
                          key={item.hubAppId}
                          data-catalogue-row={item.hubAppId}
                          className={cx(
                            "flex min-h-[62px] items-center gap-3 px-4 py-2.5",
                            i < moreFromCompany.length - 1 && "border-b border-line",
                          )}
                        >
                          <AppIconBadge icon={item.icon} name={item.name} company />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[14px] font-medium text-fg">{item.name}</p>
                            <p className="truncate text-xs text-fg-3">
                              {item.about || `Shared by ${item.ownerName}`}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={!!busy || offline}
                            onClick={() => void run(`install:${item.hubAppId}`, () => props.onInstall(item.hubAppId))}
                            className="btn h-8 shrink-0 px-3 text-xs"
                          >
                            {installing ? <Spinner size={12} /> : <Download size={12} />}
                            Get
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {deleting && (
        <Modal
          title={`Delete ${deleting.name}?`}
          description={
            deleting.origin
              ? "This removes your copy from your devices. You can get it again from the company any time."
              : "This removes the app and its history."
          }
          onClose={() => setDeleting(undefined)}
          width={420}
        >
          <div className="flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => setDeleting(undefined)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy === `delete:${deleting.id}`}
              onClick={() =>
                void run(`delete:${deleting.id}`, () => props.onDelete(deleting.id)).then(() => setDeleting(undefined))
              }
            >
              {busy === `delete:${deleting.id}` && <Spinner size={12} />}
              Delete app
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
