import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Code2, Headphones, Layers3, LoaderCircle, Orbit, Radio, TrendingUp, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { roleIcons } from "../lib/presentation";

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

export function Badge({ children, tone = "quiet" }: { children: ReactNode; tone?: string }) {
  return <span className={`badge tone-${tone}`}>{children}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty-state"><Radio size={20} strokeWidth={1.4} /><div>{children}</div></div>;
}

export function PageHeading({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return <header className="page-heading"><div><h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>{actions && <div className="page-actions">{actions}</div>}</header>;
}

export function Segment<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: ReactNode; title?: string }[]; onChange: (value: T) => void;
}) {
  return <div className="segment" role="group" aria-label={label}>
    {options.map((option) => <button key={option.value} type="button" title={option.title}
      aria-label={option.title} aria-pressed={value === option.value} data-active={value === option.value}
      onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}

export function Modal({ title, children, onClose, className = "" }: {
  title: string; children: ReactNode; onClose: () => void; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  useEffect(() => {
    previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.showModal();
    return () => { previous.current?.focus({ preventScroll: true }); };
  }, []);
  return <dialog ref={ref} className={`modal ${className}`} aria-label={title}
    onCancel={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }}
    onClick={(e) => {
      const bounds = e.currentTarget.getBoundingClientRect();
      if (e.target === e.currentTarget && (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom)) onClose();
    }}>
    <header className="modal-heading"><h2>{title}</h2><button className="icon-btn" aria-label="Close" onClick={onClose}><X size={17} /></button></header>
    {children}
  </dialog>;
}

export function Markdown({ content }: { content: string }) {
  return <div className="markdown"><ReactMarkdown skipHtml components={{
    a: ({ href, children }) => {
      const url = href && validWebUrl(href);
      return url ? <a href={url} target="_blank" rel="noreferrer" onClick={(e) => {
        if (isTauri()) {
          e.preventDefault();
          void openExternal(url).catch((error) => useHelmStore.getState().notify(errorText(error)));
        }
      }}>{children}</a> : <span>{children}</span>;
    },
    img: ({ alt }) => <span>{alt}</span>,
  }}>{content}</ReactMarkdown></div>;
}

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
  if (isTauri()) await invoke("external_url", { url, open: true });
  else window.open(url, "_blank", "noopener,noreferrer");
}

export function RoleAvatar({ slug, size = 15 }: { slug?: string; size?: number }) {
  const glyph = slug && roleIcons[slug as keyof typeof roleIcons];
  const Icon = glyph === "Code" ? Code2 : glyph === "Headphones" ? Headphones : glyph === "Layers" ? Layers3
    : glyph === "TrendingUp" ? TrendingUp : Orbit;
  return <span className="role-avatar" data-role={slug}><Icon size={size} strokeWidth={1.7} /></span>;
}

export function Composer({ placeholder, send, disabled = false }: {
  placeholder: string; send: (text: string) => Promise<unknown>; disabled?: boolean;
}) {
  const [value, setValue] = useState("");
  const action = useAction();
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = value.trim();
    if (text && !disabled) void action.run(async () => { await send(text); setValue(""); });
  };
  return <form className="composer" onSubmit={submit}>
    <textarea aria-label={placeholder} placeholder={placeholder} rows={2} value={value}
      onChange={(e) => setValue(e.target.value)} disabled={disabled || action.busy}
      onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(e); }} />
    <footer><span>⌘ / Ctrl + Enter</span><button className="btn primary" type="submit" disabled={disabled || !value.trim() || action.busy}>
      {action.busy && <LoaderCircle size={13} className="spinner" />} Send
    </button></footer>
  </form>;
}
