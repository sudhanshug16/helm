import { useEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "../../components/ui";

/** A small anchored menu (page picker, More). Closes on outside click and Escape; arrow keys move focus. */
export function MenuButton({ label, button, children, align = "left", width = 300, className, buttonClassName }: {
  label: string; button: ReactNode; children: (close: () => void) => ReactNode; align?: "left" | "right"; width?: number; className?: string; buttonClassName?: string;
}) {
  const [open, setOpen] = useState(false);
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
