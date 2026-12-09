import { memo, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, Code2, Headphones, ImageIcon, Layers3, LoaderCircle, Mic, Orbit, Square, TrendingUp, X, type LucideIcon } from "lucide-react";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { getDesktopBridge, isDesktop } from "../lib/desktop-bridge";
import { getDictationState, subscribeDictationState, toggleDictation } from "../lib/dictation-recorder";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { roleIcons } from "../lib/presentation";

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export function useAction() {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  async function run<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    try {
      return await action();
    } catch (error) {
      useHelmStore.getState().notify(errorText(error));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { busy, run };
}

export type Tone = "ok" | "warn" | "bad" | "info" | "quiet";
const toneClass: Record<Tone, string> = { ok: "pill-ok", warn: "pill-warn", bad: "pill-bad", info: "pill-info", quiet: "" };
const dotClass: Record<Tone, string> = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", info: "bg-info", quiet: "bg-fg-3" };

export function Pill({ children, tone = "quiet", title, className }: { children: ReactNode; tone?: Tone; title?: string; className?: string }) {
  return <span className={cx("pill", toneClass[tone], className)} title={title}>{children}</span>;
}

export function Dot({ tone = "quiet", pulse = false, className }: { tone?: Tone; pulse?: boolean; className?: string }) {
  return <span aria-hidden className={cx("dot", dotClass[tone], pulse && "animate-pulse-dot", className)} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return <LoaderCircle size={size} className={cx("animate-spin text-fg-3", className)} aria-hidden />;
}

/** Calm, actionable empty state. */
export function EmptyState({ icon: Icon, title, children, action, compact = false }: {
  icon?: LucideIcon; title: string; children?: ReactNode; action?: ReactNode; compact?: boolean;
}) {
  return <div className={cx("flex flex-col items-center justify-center text-center", compact ? "gap-2 px-4 py-8" : "gap-3 px-6 py-16")}>
    {Icon && <span className={cx("grid place-items-center rounded-xl border border-line bg-surface text-fg-2 shadow-card", compact ? "size-8" : "size-10")}>
      <Icon size={compact ? 15 : 18} strokeWidth={1.6} /></span>}
    <div className="flex max-w-[340px] flex-col gap-1">
      <p className={cx("font-medium text-fg", compact ? "text-sm" : "text-base")}>{title}</p>
      {children && <div className="text-sm text-fg-3">{children}</div>}
    </div>
    {action && <div className="mt-1 flex items-center gap-2">{action}</div>}
  </div>;
}

/** 52px view header; doubles as the window drag region. */
export function ViewHeader({ title, icon: Icon, children, meta }: { title: string; icon?: LucideIcon; children?: ReactNode; meta?: ReactNode }) {
  return <header data-drag-region className="flex h-[52px] shrink-0 items-center gap-3 border-b border-line pr-[calc(1.25rem+var(--wc-pad,0px))] pl-5">
    <div data-drag-region className="flex min-w-0 items-center gap-2">
      {Icon && <Icon size={15} strokeWidth={1.8} className="text-fg-3" />}
      <h1 data-drag-region className="truncate text-base font-semibold tracking-[-0.01em] text-fg">{title}</h1>
      {meta}
    </div>
    <div data-drag-region className="ml-auto flex items-center gap-2">{children}</div>
  </header>;
}

export function Segmented<T extends string>({ label, value, options, onChange, size = "md" }: {
  label: string; value: T; options: { value: T; label: ReactNode; title?: string; count?: number }[]; onChange: (value: T) => void; size?: "sm" | "md";
}) {
  return <div role="group" aria-label={label} className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-line bg-field p-0.5">
    {options.map((option) => {
      const active = value === option.value;
      return <button key={option.value} type="button" title={option.title} aria-label={option.title} aria-pressed={active}
        onClick={() => onChange(option.value)}
        className={cx("inline-flex items-center gap-1.5 rounded-md font-medium transition-colors duration-100",
          size === "sm" ? "h-[22px] px-2 text-xs" : "h-6 px-2.5 text-sm",
          active ? "bg-active text-fg shadow-[0_1px_0_rgb(255_255_255/0.04)_inset,0_1px_2px_rgb(0_0_0/0.25)]" : "text-fg-3 hover:text-fg-2")}>
        {option.label}
        {option.count !== undefined && <span className={cx("tnum text-2xs", active ? "text-fg-2" : "text-fg-3")}>{option.count}</span>}
      </button>;
    })}
  </div>;
}

/**
 * While mounted, hide native browser tab views (Helm Desktop's `WebContentsView`s
 * always paint above the page, so a dialog would otherwise sit underneath them).
 */
export function useOverlayModal(active = true) {
  useEffect(() => {
    if (!active) return;
    useHelmStore.getState().pushOverlayModal();
    return () => useHelmStore.getState().popOverlayModal();
  }, [active]);
}

export function Modal({ title, description, children, onClose, width = 520, bare = false }: {
  title: string; description?: ReactNode; children: ReactNode; onClose: () => void; width?: number; bare?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  useOverlayModal();
  useEffect(() => {
    previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.showModal();
    return () => { previous.current?.focus({ preventScroll: true }); };
  }, []);
  return <dialog ref={ref} aria-label={title} style={{ width: `min(${width}px, calc(100vw - 32px))` }}
    className="m-auto max-h-[min(760px,calc(100vh-48px))] overflow-hidden rounded-xl border border-line-2 bg-raised p-0 text-fg shadow-pop animate-pop-in backdrop:bg-scrim backdrop:backdrop-blur-[3px] backdrop:animate-fade-in"
    onCancel={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }}
    onMouseDown={(e) => {
      const bounds = e.currentTarget.getBoundingClientRect();
      if (e.target === e.currentTarget && (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom)) onClose();
    }}>
    {bare ? children : <>
      <header className="flex items-start gap-3 px-5 pt-4 pb-3">
        <div className="min-w-0 flex-1"><h2 className="text-base font-semibold tracking-[-0.01em]">{title}</h2>
          {description && <p className="mt-0.5 text-sm text-fg-3">{description}</p>}</div>
        <button type="button" className="icon-btn -mr-1.5 -mt-0.5" aria-label="Close" onClick={onClose}><X size={15} /></button>
      </header>
      <div className="max-h-[calc(min(760px,100vh-48px)-64px)] overflow-y-auto px-5 pb-5">{children}</div>
    </>}
  </dialog>;
}

function ExternalLink({ url, children, className, title }: { url: string; children: ReactNode; className?: string; title?: string }) {
  return <a href={url} target="_blank" rel="noreferrer" className={className} title={title} onClick={(e) => {
    if (isDesktop()) {
      e.preventDefault();
      void openExternal(url).catch((error) => useHelmStore.getState().notify(errorText(error)));
    }
  }}>{children}</a>;
}

/** Inline `data:image/*` URIs render as previews; anything else stays a link (the app CSP never loads remote images). */
export function safeImageSource(src: unknown): { kind: "inline"; src: string } | { kind: "link"; url: string } | undefined {
  if (typeof src !== "string") return undefined;
  if (/^data:image\/(png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(src)) return { kind: "inline", src };
  const url = validWebUrl(src);
  return url ? { kind: "link", url } : undefined;
}

const markdownComponents: Components = {
  a: ({ href, children }) => {
    const url = href && validWebUrl(href);
    return url ? <ExternalLink url={url}>{children}</ExternalLink> : <span>{children}</span>;
  },
  img: ({ src, alt }) => {
    const source = safeImageSource(src);
    const label = alt?.trim() || "Image";
    if (source?.kind === "inline") return <img src={source.src} alt={label} loading="lazy" className="markdown-image" />;
    if (source?.kind === "link") {
      let host = source.url;
      try { host = new URL(source.url).host; } catch { /* validWebUrl already parsed it */ }
      return <ExternalLink url={source.url} className="markdown-image-link" title={source.url}>
        <ImageIcon size={12} aria-hidden /><span className="truncate">{label}</span><span className="text-fg-3">{host}</span>
      </ExternalLink>;
    }
    return <span>{label}</span>;
  },
  input: ({ type, checked }) => type === "checkbox"
    ? <input type="checkbox" checked={!!checked} readOnly disabled aria-label={checked ? "Done" : "Not done"} className="markdown-check" />
    : null,
  table: ({ children }) => <div className="markdown-table"><table>{children}</table></div>,
};
const remarkPlugins = [remarkGfm];
/** Default sanitizing, except an `<img src>` may be an inline raster `data:image/*` (the CSP allows `data:` images). */
const urlTransform: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" && safeImageSource(url)?.kind === "inline" ? url : defaultUrlTransform(url);

/** GitHub-flavored Markdown (tables, task lists, strikethrough, autolinks); raw HTML is never rendered. */
export const Markdown = memo(function Markdown({ content, className }: { content: string; className?: string }) {
  return <div className={cx("markdown", className)}>
    <ReactMarkdown skipHtml remarkPlugins={remarkPlugins} components={markdownComponents} urlTransform={urlTransform}>{content}</ReactMarkdown>
  </div>;
});

export function validWebUrl(value: string) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export async function openExternal(value: string) {
  const url = validWebUrl(value);
  if (!url) throw new Error("This link is not an HTTP or HTTPS URL.");
  const bridge = getDesktopBridge();
  if (bridge) await bridge.externalUrl(url, true);
  else window.open(url, "_blank", "noopener,noreferrer");
}

export function RoleAvatar({ slug, size = "md", live = false }: { slug?: string; size?: "sm" | "md" | "lg"; live?: boolean }) {
  const glyph = slug && roleIcons[slug as keyof typeof roleIcons];
  const Icon = glyph === "Code" ? Code2 : glyph === "Headphones" ? Headphones : glyph === "Layers" ? Layers3
    : glyph === "TrendingUp" ? TrendingUp : Orbit;
  const box = size === "sm" ? "size-[18px] rounded-[5px]" : size === "lg" ? "size-8 rounded-lg" : "size-6 rounded-md";
  const icon = size === "sm" ? 11 : size === "lg" ? 16 : 13;
  return <span className={cx("relative grid shrink-0 place-items-center border border-line-2 text-fg-2", box)}
    style={{ background: "linear-gradient(180deg, color-mix(in srgb, var(--c-fg) 9%, transparent), color-mix(in srgb, var(--c-fg) 3%, transparent))" }}>
    <Icon size={icon} strokeWidth={1.8} />
    {live && <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border-2 border-rail bg-ok animate-pulse-dot" />}
  </span>;
}

export function Initial({ name }: { name: string }) {
  return <span className="grid size-6 shrink-0 place-items-center rounded-full bg-active text-2xs font-semibold text-fg-2">
    {(name.trim().charAt(0) || "•").toUpperCase()}
  </span>;
}

/** Rounded floating composer: Enter sends, Shift+Enter inserts a newline. */
export function Composer({ placeholder, send, disabled = false, hint, actions, autoFocus = false }: {
  placeholder: string; send: (text: string) => Promise<unknown>; disabled?: boolean; hint?: ReactNode; actions?: ReactNode; autoFocus?: boolean;
}) {
  const [value, setValue] = useState("");
  const [dictatingHere, setDictatingHere] = useState(false);
  const [dictationPhase, setDictationPhase] = useState(() => getDictationState().phase);
  const action = useAction();
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => subscribeDictationState((next) => {
    setDictationPhase(next.phase);
    if (next.phase === "idle" || next.phase === "done" || next.phase === "error") setDictatingHere(false);
  }), []);
  useEffect(() => {
    const node = area.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }, [value]);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = value.trim();
    if (text && !disabled) void action.run(async () => { await send(text); setValue(""); });
  };
  const onMicClick = () => {
    if (disabled) return;
    const starting = dictationPhase !== "listening";
    if (starting) setDictatingHere(true);
    void toggleDictation({
      appName: "Helm",
      onText: (text) => {
        setValue((prev) => prev.trim() ? `${prev.trimEnd()} ${text}` : text);
        requestAnimationFrame(() => area.current?.focus());
      },
    });
  };
  const listeningHere = dictatingHere && dictationPhase === "listening";
  const transcribingHere = dictatingHere && (dictationPhase === "transcribing" || dictationPhase === "polishing");
  return <form onSubmit={submit}
    className={cx("rounded-xl border border-line-2 bg-raised shadow-card transition-[border-color,box-shadow] focus-within:border-[color-mix(in_srgb,var(--c-fg)_22%,transparent)] focus-within:shadow-[0_0_0_3px_var(--c-line),var(--shadow-card)]",
      disabled && "opacity-60")}>
    <textarea ref={area} aria-label={placeholder} placeholder={placeholder} rows={1} value={value} autoFocus={autoFocus}
      onChange={(e) => setValue(e.target.value)} disabled={disabled || action.busy}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        // Enter sends (Shift+Enter is a newline); ⌘↵ / Ctrl+↵ always sends; Escape leaves the field.
        if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) submit(e);
        else if (e.key === "Escape") e.currentTarget.blur();
      }}
      className="block max-h-[200px] min-h-[40px] w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1 text-base text-fg outline-none placeholder:text-fg-3" />
    <footer className="flex items-center gap-2 px-2.5 pb-2">
      <span className="flex min-w-0 items-center gap-1.5 text-2xs text-fg-3">{hint ?? <><Kbd>↵</Kbd> send <span className="mx-0.5 opacity-50">·</span> <Kbd>⇧↵</Kbd> newline</>}</span>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {actions}
        <button type="button" aria-label={listeningHere ? "Stop dictation" : "Dictate message"}
          aria-pressed={listeningHere} disabled={disabled || action.busy || transcribingHere}
          title={listeningHere ? "Stop dictating" : "Dictate with voice"}
          onClick={onMicClick}
          className={cx("icon-btn size-7", listeningHere && "bg-bad-soft text-bad")}>
          {transcribingHere ? <LoaderCircle size={13} className="animate-spin" />
            : listeningHere ? <Square size={11} className="fill-current" /> : <Mic size={13} />}
        </button>
        <button type="submit" aria-label="Send" title="Send (Enter or ⌘↵)" disabled={disabled || !value.trim() || action.busy}
          className="grid size-7 place-items-center rounded-lg bg-primary text-primary-ink transition-opacity disabled:opacity-25">
          {action.busy ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowUp size={15} strokeWidth={2.2} />}
        </button>
      </div>
    </footer>
  </form>;
}

/** Property row used by inspector rails. */
export function PropRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid min-h-8 grid-cols-[92px_minmax(0,1fr)] items-center gap-2">
    <span className="text-sm text-fg-3">{label}</span>
    <div className="min-w-0 text-sm text-fg">{children}</div>
  </div>;
}

/** Card with a quiet header for bento layouts. */
export function Panel({ title, icon: Icon, actions, children, className, bodyClassName }: {
  title: string; icon?: LucideIcon; actions?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string;
}) {
  return <section className={cx("card flex min-w-0 flex-col overflow-hidden", className)}>
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
      {Icon && <Icon size={14} strokeWidth={1.8} className="text-fg-3" />}
      <h2 className="text-sm font-semibold text-fg">{title}</h2>
      <div className="ml-auto flex items-center gap-1.5">{actions}</div>
    </header>
    <div className={cx("min-h-0 flex-1", bodyClassName)}>{children}</div>
  </section>;
}

export function Toggle({ checked, onChange, label, description, name }: {
  checked: boolean; onChange: (value: boolean) => void; label: ReactNode; description?: ReactNode; name?: string;
}) {
  return <label className="flex cursor-default items-start gap-3">
    <span className="relative mt-0.5 inline-flex shrink-0">
      <input type="checkbox" name={name} className="peer sr-only" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="h-[18px] w-[30px] rounded-full border border-line-2 bg-active transition-colors peer-checked:border-transparent peer-checked:bg-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-line-2" />
      <span className="absolute top-[3px] left-[3px] size-3 rounded-full bg-fg-3 transition-all peer-checked:left-[15px] peer-checked:bg-primary-ink" />
    </span>
    <span className="flex flex-col gap-0.5"><span className="text-sm font-medium text-fg">{label}</span>
      {description && <span className="text-xs text-fg-3">{description}</span>}</span>
  </label>;
}

/**
 * Thin titanium progress bar with a subtle shimmer. Without `percent` it is
 * indeterminate (a sliding segment), e.g. while a sync is still connecting.
 */
export function ProgressBar({ percent, label, className }: { percent?: number; label?: string; className?: string }) {
  const known = percent !== undefined;
  return <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={known ? Math.floor(percent) : undefined}
    className={cx("relative h-1 w-full overflow-hidden rounded-full bg-field shadow-[inset_0_0_0_1px_var(--c-line)]", className)}>
    {known
      ? <div className="relative h-full overflow-hidden rounded-full bg-fg-2 transition-[width] duration-300 ease-out" style={{ width: `${Math.min(100, Math.max(3, percent))}%` }}>
          <span className="absolute inset-0 animate-shimmer bg-[linear-gradient(90deg,transparent,rgb(255_255_255/0.45),transparent)]" />
        </div>
      : <div className="absolute inset-y-0 left-0 w-[35%] animate-indeterminate rounded-full bg-fg-3" />}
  </div>;
}
