import { useState, type ReactNode } from "react";
import { ChevronRight, Ellipsis, LayoutTemplate, Pencil, Plus, Radio, RefreshCw, Trash2 } from "lucide-react";
import type { AppId, StudioAppSummary } from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import { MenuButton, MenuItem, PUBLISH_DESCRIPTION, relative } from "./dialogs";
import { STUDIO_STARTERS, type StudioStarter } from "./starters";

/**
 * The Apps library: every personal App with its draft / published state, plus two ways to start (a blank
 * App or a starter). Quiet by design: one list, one row per App, actions in a row menu.
 */

export type LibraryProps = {
  apps: readonly StudioAppSummary[] | undefined;
  error?: string;
  busy?: string;
  now?: number;
  onRetry(): void;
  onOpen(appId: AppId, mode?: "edit"): void;
  onCreateBlank(name: string): Promise<void>;
  onCreateStarter(starter: StudioStarter): Promise<void>;
  onRename(appId: AppId, name: string): Promise<void>;
  onDelete(appId: AppId): Promise<void>;
};

export function appStatus(app: StudioAppSummary): { label: string; tone: "ok" | "warn" | "quiet"; detail: string } {
  if (app.publishedRevision === null) return { label: "Draft", tone: "quiet", detail: `Revision ${app.draftRevision}` };
  if (app.hasUnpublishedChanges) return { label: "Published", tone: "warn", detail: `Live r${app.publishedRevision} · draft r${app.draftRevision} has changes` };
  return { label: "Published", tone: "ok", detail: `Live r${app.publishedRevision} · up to date` };
}

export function StudioLibrary(props: LibraryProps) {
  const { apps } = props;
  const now = props.now ?? Date.now();
  const [naming, setNaming] = useState<string | undefined>();
  const [renaming, setRenaming] = useState<{ id: AppId; name: string } | undefined>();
  const [deleting, setDeleting] = useState<StudioAppSummary | undefined>();
  const [pending, setPending] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const run = async (key: string, action: () => Promise<void>) => {
    setPending(key);
    setActionError(undefined);
    try { await action(); } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); } finally { setPending(undefined); }
  };
  const busy = props.busy ?? pending;

  return <section aria-label="Apps library" className="@container/lib flex min-h-0 flex-1 flex-col overflow-y-auto">
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-6 px-6 pt-6 pb-10 @max-[560px]/lib:px-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-[17px] leading-6 font-semibold tracking-[-0.015em] text-fg">Your Apps</h2>
        <p className="max-w-[560px] text-sm text-fg-3">Build and preview with sample data. {PUBLISH_DESCRIPTION} Published Apps open in Live with your own access.</p>
      </div>

      <div className="grid grid-cols-2 gap-2.5 @max-[560px]/lib:grid-cols-1" role="group" aria-label="Start a new App">
        {naming === undefined
          ? <StartCard icon={<Plus size={16} />} title="Blank App" detail="Start with an empty page. Ask for a layout or insert components." disabled={!!busy}
            busy={busy === "blank"} onClick={() => setNaming("")} />
          : <form className="flex flex-col gap-2 rounded-xl border border-line-2 bg-surface p-3.5 shadow-card" onSubmit={(e) => {
            e.preventDefault();
            const name = naming.trim();
            if (name) void run("blank", () => props.onCreateBlank(name)).then(() => setNaming(undefined));
          }}>
            <label className="label">Name your App
              <input autoFocus className="field" placeholder="e.g. Support queue" value={naming} maxLength={120} onChange={(e) => setNaming(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setNaming(undefined); }} />
            </label>
            <div className="flex justify-end gap-1.5">
              <button type="button" className="btn h-7" onClick={() => setNaming(undefined)}>Cancel</button>
              <button type="submit" className="btn btn-primary h-7" disabled={!naming.trim() || !!busy}>{busy === "blank" && <Spinner size={12} className="text-primary-ink" />}Create</button>
            </div>
          </form>}
        {STUDIO_STARTERS.map((starter) => <StartCard key={starter.key} icon={<LayoutTemplate size={16} />} title={starter.name} badge="Starter"
          detail={starter.description} disabled={!!busy} busy={busy === `starter:${starter.key}`}
          onClick={() => void run(`starter:${starter.key}`, () => props.onCreateStarter(starter))} />)}
      </div>
      {actionError && <p className="-mt-3 text-sm text-bad" role="alert">{actionError}</p>}

      <div className="flex flex-col gap-2">
        <div className="flex items-baseline gap-2">
          <h3 className="section-title">Apps</h3>
          {apps && <span className="text-2xs text-fg-3 tnum">{apps.length}</span>}
        </div>
        {props.error ? <div className="flex items-center gap-3 rounded-xl border border-line px-4 py-4 text-sm" role="alert">
          <span className="min-w-0 flex-1 text-fg-2">Couldn’t load your Apps: {props.error}</span>
          <button type="button" className="btn" onClick={props.onRetry}><RefreshCw size={13} /> Retry</button>
        </div>
          : !apps ? <div className="flex flex-col overflow-hidden rounded-xl border border-line" aria-busy="true" aria-label="Loading Apps">
            {[0, 1, 2].map((i) => <div key={i} className={cx("flex h-[60px] items-center gap-3 px-4", i < 2 && "border-b border-line")}>
              <span className="size-8 rounded-lg bg-active" /><span className="flex flex-col gap-1.5"><span className="h-2.5 w-32 rounded bg-active" /><span className="h-2 w-52 rounded bg-field" /></span>
            </div>)}
          </div>
          : apps.length === 0 ? <p className="rounded-xl border border-dashed border-line-2 px-4 py-8 text-center text-sm text-fg-3">No Apps yet. Start with a blank App or the starter above.</p>
          : <ul className="flex flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-card">
            {apps.map((app, i) => {
              const status = appStatus(app);
              return <li key={app.id} className={cx("group relative flex min-h-[60px] items-center gap-3 px-4 py-2.5 hover:bg-hover", i < apps.length - 1 && "border-b border-line")}>
                <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-[13px] font-bold tracking-[-0.02em] text-primary-ink">{app.name.trim().charAt(0).toUpperCase() || "A"}</span>
                {renaming?.id === app.id ? <form className="flex min-w-0 flex-1 items-center gap-1.5" onSubmit={(e) => {
                  e.preventDefault();
                  const name = renaming.name.trim();
                  if (name && name !== app.name) void run(`rename:${app.id}`, () => props.onRename(app.id, name)).then(() => setRenaming(undefined));
                  else setRenaming(undefined);
                }}>
                  <input autoFocus aria-label="App name" className="field h-7 max-w-[320px]" value={renaming.name} maxLength={120}
                    onChange={(e) => setRenaming({ id: app.id, name: e.target.value })} onKeyDown={(e) => { if (e.key === "Escape") setRenaming(undefined); }} />
                  <button type="submit" className="btn btn-primary h-7">Save</button>
                  <button type="button" className="btn h-7" onClick={() => setRenaming(undefined)}>Cancel</button>
                </form> : <button type="button" className="flex min-w-0 flex-1 flex-col items-start text-left after:absolute after:inset-0 after:content-['']"
                  disabled={!!busy} onClick={() => props.onOpen(app.id)} aria-label={`Open ${app.name}`}>
                  <span className="flex max-w-full items-center gap-2">
                    <span className="truncate text-[13.5px] font-medium text-fg">{app.name}</span>
                    <span className={cx("pill", status.tone === "ok" ? "pill-ok" : status.tone === "warn" ? "pill-warn" : "")}>
                      {status.tone !== "quiet" && <Radio size={10} />}{status.label}
                    </span>
                  </span>
                  <span className="max-w-full truncate text-xs text-fg-3">
                    {status.detail} · edited {relative(app.updatedAt, now)}{app.description ? ` · ${app.description}` : ""}
                  </span>
                </button>}
                {busy === `rename:${app.id}` && <Spinner size={13} />}
                <div className="relative z-10 flex items-center gap-1">
                  {app.publishedRevision !== null && <button type="button" className="btn btn-ghost h-7 px-2 text-xs" disabled={!!busy}
                    aria-label={`Edit ${app.name}`} onClick={() => props.onOpen(app.id, "edit")}><Pencil size={12} />Edit</button>}
                  <MenuButton label={`${app.name} actions`} align="right" width={200} buttonClassName="icon-btn opacity-60 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100" button={<Ellipsis size={15} />}>
                    {(close) => <>
                      <MenuItem icon={<Pencil size={14} />} title="Rename" onClick={() => { close(); setRenaming({ id: app.id, name: app.name }); }} />
                      <MenuItem icon={<Trash2 size={14} />} title="Delete" tone="bad" onClick={() => { close(); setDeleting(app); }} />
                    </>}
                  </MenuButton>
                  <ChevronRight size={15} className="text-fg-3" aria-hidden />
                </div>
              </li>;
            })}
          </ul>}
      </div>
    </div>
    {deleting && <Modal title={`Delete ${deleting.name}?`} description="Its drafts, published version and history are removed for good." onClose={() => setDeleting(undefined)} width={420}>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={() => setDeleting(undefined)}>Cancel</button>
        <button type="button" className="btn btn-danger" disabled={busy === `delete:${deleting.id}`}
          onClick={() => void run(`delete:${deleting.id}`, () => props.onDelete(deleting.id)).then(() => setDeleting(undefined))}>
          {busy === `delete:${deleting.id}` && <Spinner size={12} />} Delete App
        </button>
      </div>
    </Modal>}
  </section>;
}

function StartCard({ icon, title, detail, onClick, disabled, busy, badge }: { icon: ReactNode; title: string; detail: string; onClick(): void; disabled?: boolean; busy?: boolean; badge?: string }) {
  return <button type="button" onClick={onClick} disabled={disabled}
    className="group flex items-start gap-3 rounded-xl border border-line bg-surface p-3.5 text-left shadow-card transition-colors hover:border-line-2 hover:bg-hover disabled:opacity-60">
    <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2">{busy ? <Spinner size={14} /> : icon}</span>
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex items-center gap-1.5 text-[13.5px] font-medium text-fg">{title}{badge && <span className="pill">{badge}</span>}</span>
      <span className="text-xs leading-4 text-fg-3">{detail}</span>
    </span>
  </button>;
}
