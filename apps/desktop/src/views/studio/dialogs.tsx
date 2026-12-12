import { useEffect, useRef, useState, type ReactNode } from "react";
import { CircleDot, History, Rocket, RotateCcw, Sparkles } from "lucide-react";
import type { StudioHistoryEntry, StudioIssue } from "@helm/protocol";
import { cx, Modal, Spinner } from "../../components/ui";
import type { StudioApi } from "./api";
import type { DraftController, DraftState } from "./draft";

export function relative(iso: string, now: number): string {
  const diff = Math.max(0, now - new Date(iso).getTime());
  if (!Number.isFinite(diff)) return "recently";
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export const PUBLISH_DESCRIPTION = "Publish makes this draft live on this pod.";

export type PublishResult = Awaited<ReturnType<DraftController["publish"]>>;

/** A failed publish leaves Live untouched. Go straight to an editable request with the issue in context. */
export function PublishError({ result, onAsk, onRetry, onClose }: {
  result: Extract<PublishResult, { ok: false }>;
  onAsk(issue?: StudioIssue): void;
  onRetry(): void;
  onClose(): void;
}) {
  const issues = result.reason === "blocked" ? result.issues.filter((issue) => issue.severity !== "warning") : [];
  const singleAppIssue = issues.length === 1 && issues[0]?.code === "sample_connection";
  return <Modal title="Couldn’t publish" description={result.message === issues[0]?.message && !singleAppIssue ? undefined : result.message} width={500} onClose={onClose}>
    {!singleAppIssue && issues.length > 0 && <ul className="mb-4 divide-y divide-line">
      {issues.map((issue, index) => <li key={index} className="flex items-center gap-2 py-2 text-sm text-fg-2">
        <span className="min-w-0 flex-1 wrap-anywhere">{issue.message}</span>
        <button type="button" className="btn h-7" onClick={() => onAsk(issue)}><Sparkles size={12} /> Ask</button>
      </li>)}
    </ul>}
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
      {result.reason !== "stale_revision" && <button type="button" className="btn" onClick={() => onAsk()}><Sparkles size={12} /> Ask about this App</button>}
      {result.reason === "error" && <button type="button" className="btn btn-primary" onClick={onRetry}>Retry publish</button>}
    </div>
  </Modal>;
}

const HISTORY_LABEL: Record<StudioHistoryEntry["kind"], string> = { create: "Created", save: "Saved", restore: "Restored", publish: "Published" };

export function HistoryDialog({ api, controller, state, onClose, initialItems }: {
  api: StudioApi; controller: DraftController; state: DraftState; onClose(): void; initialItems?: StudioHistoryEntry[];
}) {
  const [items, setItems] = useState<StudioHistoryEntry[] | undefined>(initialItems);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<number>();
  const now = Date.now();
  const load = () => {
    setError(undefined);
    api.history(state.confirmed.id, 100).then(({ items: list }) => setItems(list), (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(() => { if (!initialItems) load(); }, []);
  const published = state.summary.publishedRevision;
  return <Modal title="History" description="Every save is a revision. Restoring saves that content as a new revision, so nothing is lost." onClose={onClose} width={520}>
    {error ? <div className="flex flex-col items-start gap-2 text-sm"><p className="text-bad">Couldn’t load history: {error}</p><button type="button" className="btn" onClick={load}>Retry</button></div>
      : !items ? <div className="flex items-center gap-2 py-6 text-sm text-fg-3"><Spinner /> Loading history…</div>
      : items.length === 0 ? <p className="py-6 text-sm text-fg-3">No history yet.</p>
      : <ol className="flex flex-col">
        {items.map((entry, i) => {
          const current = entry.kind !== "publish" && entry.revision === state.confirmed.revision && i === items.findIndex((e) => e.kind !== "publish");
          return <li key={`${entry.revision}-${entry.kind}-${i}`} className="grid grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-2.5 border-b border-line py-2.5 last:border-b-0">
            <span className={cx("mt-0.5 grid size-[18px] place-items-center rounded-full", entry.kind === "publish" ? "bg-ok-soft text-ok" : "bg-active text-fg-3")}>
              {entry.kind === "publish" ? <Rocket size={10} /> : entry.kind === "restore" ? <RotateCcw size={10} /> : <CircleDot size={10} />}
            </span>
            <div className="min-w-0">
              <p className="text-[12.5px] text-fg">
                <b className="font-medium">{HISTORY_LABEL[entry.kind]}</b>
                {entry.kind === "restore" && entry.restoredFrom !== undefined ? ` revision ${entry.restoredFrom}` : ""}
                <span className="text-fg-3"> · r{entry.revision} · {relative(entry.at, now)}</span>
                {current && <span className="ml-1.5 pill">Current draft</span>}
                {entry.kind === "publish" && entry.revision === published && <span className="ml-1.5 pill pill-ok">Live</span>}
              </p>
              {entry.summary && <p className="mt-0.5 truncate text-xs text-fg-2">{entry.summary}</p>}
            </div>
            {!current && entry.kind !== "publish" && <button type="button" className="btn h-6 px-2 text-xs" disabled={busy !== undefined || !!state.offline}
              onClick={async () => { setBusy(entry.revision); const ok = await controller.restore(entry.revision); setBusy(undefined); if (ok) onClose(); }}>
              {busy === entry.revision ? <Spinner size={11} /> : <History size={11} />} Restore
            </button>}
          </li>;
        })}
      </ol>}
  </Modal>;
}

/** A small anchored menu (page picker, More). Closes on outside click and Escape; arrow keys move focus. */
export function MenuButton({ label, button, children, align = "left", width = 300, className, buttonClassName, open: controlledOpen, onOpenChange }: {
  label: string; button: ReactNode; children: (close: () => void) => ReactNode; align?: "left" | "right"; width?: number; className?: string; buttonClassName?: string;
  open?: boolean; onOpenChange?(open: boolean): void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => { setLocalOpen(next); onOpenChange?.(next); };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); ref.current?.querySelector<HTMLButtonElement>("button")?.focus(); } };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey, true); };
  }, [open]);
  return <div ref={ref} className={cx("relative", className)}>
    <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label={label} className={buttonClassName} onClick={() => setOpen(!open)}>{button}</button>
    {open && <div role="menu" aria-label={label} style={{ width: `min(${width}px, calc(100vw - 24px))` }}
      className={cx("absolute top-[calc(100%+6px)] z-50 max-h-[min(62vh,480px)] overflow-y-auto rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in", align === "right" ? "right-0" : "left-0")}
      onKeyDown={(e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        const items = [...(e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])"))];
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
        next?.focus();
        e.preventDefault();
      }}>
      {children(() => setOpen(false))}
    </div>}
  </div>;
}

export function MenuItem({ icon, title, detail, meta, onClick, disabled, tone, current }: {
  icon?: ReactNode; title: ReactNode; detail?: ReactNode; meta?: ReactNode; onClick(): void; disabled?: boolean; tone?: "bad"; current?: boolean;
}) {
  return <button type="button" role="menuitem" disabled={disabled} aria-current={current || undefined} onClick={onClick}
    className={cx("flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] hover:bg-hover focus-visible:bg-hover focus-visible:outline-none disabled:opacity-45", tone === "bad" ? "text-bad" : "text-fg", current && "font-medium")}>
    {icon && <span className={cx("shrink-0", tone === "bad" ? "text-bad" : "text-fg-2")}>{icon}</span>}
    <span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{title}</span>{detail && <span className="text-2xs leading-[14px] font-normal text-fg-3">{detail}</span>}</span>
    {meta && <span className="ml-auto shrink-0 text-2xs text-fg-3">{meta}</span>}
  </button>;
}

export function MenuSection({ children }: { children: ReactNode }) {
  return <div className="section-title px-2 pt-1.5 pb-1">{children}</div>;
}
