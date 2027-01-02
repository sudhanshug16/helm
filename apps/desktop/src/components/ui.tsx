import { memo, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type ComponentProps, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  AlertCircle, ArrowUp, Check, Code2, Copy, Headphones, ImageIcon, Layers3, LoaderCircle, Mic, Orbit, Paperclip,
  RotateCcw, Square, TrendingUp, X, type LucideIcon,
} from "lucide-react";
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  classifyMarkdownImage,
  detectSpoofedLink,
  hasBidiControls,
  parseChatDebugUri,
  plainErrorMessage,
  safePublicWebUrl,
  stripBidiControls,
  type Attachment,
  type SpoofedLinkInfo,
} from "@helm/protocol";
import {
  addPendingAttachments, filesFromClipboard, removePendingAttachments, retryPendingAttachment, useFileDrop, usePendingAttachments, type UploadFile,
} from "../lib/attachments";
import { clickFocusesComposer } from "../lib/chat-focus";
import { getHostShell } from "../lib/browser-tab-flag";
import {
  applyComposerFormat, continueMarkdownOnNewline, indentComposerLines, pasteUrlAsLink, type ComposerTextState, type FormatAction,
} from "../lib/composer-format";
import { clearQuoteDrafts, formatQuotesForMessage, getQuoteDrafts, removeQuoteDraft, updateQuoteComment, useQuoteDrafts, type MessageCitation } from "../lib/composer-quotes";
import { appendDraftFromView, clearSentDraft, useDraft } from "../lib/drafts";
import { getDictationState, subscribeDictationState, toggleDictation } from "../lib/dictation-recorder";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { isMac, roleIcons } from "../lib/presentation";
import { createTextCache } from "../lib/text-cache";
import { DropOverlay, PendingAttachments } from "./Attachments";
import { ComposerQuotes, type ActiveCitationEdit } from "./ComposerQuotes";
import { ComposerSendSplit } from "./ComposerSendSplit";
import { convertSlackDeepLink, externalAppUrl } from "../lib/web-app-routing";

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export function useAction() {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  async function run<T>(action: () => Promise<T>, opts?: { silent?: boolean }): Promise<T | undefined> {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    try {
      return await action();
    } catch (error) {
      if (!opts?.silent) useHelmStore.getState().notify(errorText(error));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { busy, run };
}

/** Copy text to the clipboard; `copied` flips on for a moment so the button can show a check. */
export function useCopy(resetMs = 1600) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = (text: string, done?: () => void) => {
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(() => {
        done?.();
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), resetMs);
      }, () => useHelmStore.getState().notify("Couldn’t copy to the clipboard"));
  };
  return { copied, copy };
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

/** While `open`, close a popover on a press outside `ref` or on Escape. Pass a stable `close`. */
export function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, close: (open: false) => void): void {
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) close(false); };
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(false); } };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", away); window.removeEventListener("keydown", escape, true); };
  }, [ref, open, close]);
}

export function Toast({ text, details, belowNav = false, onDismiss, onDetailsChange }: {
  text: string; details?: string; belowNav?: boolean; onDismiss: () => void; onDetailsChange?: (open: boolean) => void;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const { copied, copy } = useCopy(1400);
  useEffect(() => { setShowDetails(false); onDetailsChange?.(false); }, [text, details, onDetailsChange]);
  const toggleDetails = () => {
    const next = !showDetails;
    setShowDetails(next);
    onDetailsChange?.(next);
  };
  return <div role="status" data-toast
    className={cx("fixed right-4 z-[100] flex w-auto max-w-[min(420px,calc(100vw-32px))] flex-col gap-1.5 rounded-[10px] border border-line-2 bg-raised py-2.5 pr-2.5 pl-3.5 text-[13px] text-fg shadow-pop animate-pop-in",
      belowNav ? "top-12" : "top-4")}>
    <div className="flex items-start gap-2.5">
      <span className="min-w-0 flex-1 line-clamp-3 break-words leading-[18px]">{text}</span>
      {details && (
        <button type="button" data-toast-details-toggle aria-expanded={showDetails} onClick={toggleDetails}
          className="shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium text-fg-3 transition-colors hover:bg-hover hover:text-fg">
          {showDetails ? "Hide" : "Details"}
        </button>
      )}
      <button type="button" className="icon-btn -mt-0.5 size-6 shrink-0" aria-label="Dismiss notification" onClick={onDismiss}><X size={13} /></button>
    </div>
    {showDetails && details && (
      <div data-toast-details className="flex flex-col gap-1.5 border-t border-line pt-2">
        <pre className="max-h-40 overflow-auto rounded-md bg-field p-2 font-mono text-2xs whitespace-pre-wrap break-all text-fg-2 selectable">{details}</pre>
        <div className="flex justify-end">
          <button type="button" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => copy(details)}>
            {copied ? <Check size={11} className="text-ok" /> : <Copy size={11} />} {copied ? "Copied" : "Copy details"}
          </button>
        </div>
      </div>
    )}
  </div>;
}

export function ViewHeader({ title, icon: Icon, children, meta }: { title: string; icon?: LucideIcon; children?: ReactNode; meta?: ReactNode }) {
  return <header className="flex h-[52px] shrink-0 items-center gap-3 border-b border-line px-5">
    <div className="flex min-w-0 items-center gap-2">
      {Icon && <Icon size={15} strokeWidth={1.8} className="text-fg-3" />}
      <h1 className="truncate text-base font-semibold tracking-[-0.01em] text-fg">{title}</h1>
      {meta}
    </div>
    <div className="ml-auto flex items-center gap-2">{children}</div>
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
          size === "sm" ? "h-6 px-2 text-xs" : "h-7 px-2.5 text-sm",
          active ? "bg-active text-fg shadow-[0_1px_0_rgb(255_255_255/0.04)_inset,0_1px_2px_rgb(0_0_0/0.25)]" : "text-fg-3 hover:text-fg-2")}>
        {option.label}
        {option.count !== undefined && <span className={cx("tnum text-2xs", active ? "text-fg-2" : "text-fg-3")}>{option.count}</span>}
      </button>;
    })}
  </div>;
}

/** While mounted, counts as an open dialog (`overlayModalCount`): typing stays out of the chat behind it. */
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

/** `url` must have passed `validWebUrl`, `safePublicWebUrl`, or `externalAppUrl`. */
export function ExternalLink({ url, children, className, title }: { url: string; children: ReactNode; className?: string; title?: string }) {
  return <a href={url} target="_blank" rel="noreferrer" className={className} title={title}>{children}</a>;
}

function SpoofedExternalLink({ url, spoofed, children }: { url: string; spoofed: SpoofedLinkInfo; children: ReactNode }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={url}
      data-spoofed-link={spoofed.targetHost}
      onClick={(e) => {
        const msg = `Open ${spoofed.targetHost}?\n\nThis link says "${spoofed.label}", but it leads to ${spoofed.targetHost}.\n\n${url}`;
        if (typeof globalThis.confirm === "function" && !globalThis.confirm(msg)) {
          e.preventDefault();
        }
      }}
    >
      {children}
      <span className="ml-1 text-2xs text-warn" data-spoofed-target>({spoofed.targetHost})</span>
    </a>
  );
}

/**
 * Classifies a Markdown image source using the shared `@helm/protocol` safety rules:
 * - Safe inline `data:image/*` (<= 2 MB and <= 4,096 px) -> renders as a preview.
 * - Oversized `data:image/*` -> `{ kind: "too_large" }` (never renders an `<img>`).
 * - Public non-local `http(s)://` URL -> stays a link (the app CSP never loads remote images).
 * - Local/LAN/loopback addresses, credentials, BiDi/controls, or disallowed schemes -> `undefined`.
 */
export function safeImageSource(
  src: unknown,
): { kind: "inline"; src: string } | { kind: "link"; url: string; host: string } | { kind: "too_large"; reason: "bytes" | "dimensions" } | undefined {
  if (typeof src !== "string") return undefined;
  const decision = classifyMarkdownImage(src);
  if (decision.kind === "inline") return { kind: "inline", src: decision.src };
  if (decision.kind === "external") return { kind: "link", url: decision.url, host: decision.host };
  if (decision.kind === "too_large") return { kind: "too_large", reason: decision.reason };
  return undefined;
}

function markdownLinkUrl(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || hasBidiControls(trimmed)) return undefined;
  return safePublicWebUrl(trimmed) ?? (convertSlackDeepLink(trimmed) ? trimmed : undefined) ?? externalAppUrl(trimmed)?.url;
}

/** `language-ts` → `ts`; anything else (no class, `hljs`, …) → `code`. */
export function codeLanguage(className: unknown): string {
  const match = typeof className === "string" ? /(?:^|\s)language-([\w#+.-]+)/.exec(className) : null;
  return match?.[1]?.toLowerCase() || "code";
}

type HastLike = { type?: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastLike[] };
const hastText = (node: HastLike | undefined): string =>
  !node ? "" : node.type === "text" ? node.value ?? "" : (node.children ?? []).map(hastText).join("");

/** A fenced code block as a card: language on the left, one-click Copy on the right. */
export function CodeBlock({ language, code, children }: { language: string; code: string; children: ReactNode }) {
  const { copied, copy } = useCopy();
  return <div className="code-card" data-code-block={language}>
    <div className="code-card-bar">
      <span className="code-card-lang">{language}</span>
      <button type="button" className="code-card-copy" data-copied={copied || undefined} aria-label={copied ? "Copied code" : "Copy code"}
        title="Copy code" onClick={() => copy(code)}>
        {copied ? <Check size={12} strokeWidth={2.2} /> : <Copy size={12} />}{copied ? "Copied" : "Copy"}
      </button>
    </div>
    <pre>{children}</pre>
  </div>;
}

function MarkdownPre({ node, children }: ComponentProps<"pre"> & ExtraProps) {
  const code = (node?.children as HastLike[] | undefined)?.find((child) => child.type === "element" && child.tagName === "code");
  const className = code?.properties?.className;
  const language = codeLanguage(Array.isArray(className) ? className.join(" ") : className);
  return <CodeBlock language={language} code={hastText(code ?? (node as HastLike | undefined)).replace(/\n$/, "")}>{children}</CodeBlock>;
}

const markdownComponents: Components = {
  pre: MarkdownPre,
  a: ({ href, node, children }) => {
    // A chat Helm links to (`helm://chat/thread/<id>`) opens in place.
    if (href && !hasBidiControls(href) && parseChatDebugUri(href)) {
      return <a href={href} onClick={(e) => { e.preventDefault(); useHelmStore.getState().openDeepLink(href); }}>{children}</a>;
    }
    const url = markdownLinkUrl(href);
    if (!url) return <span>{children}</span>;
    const labelText = hastText(node as HastLike | undefined);
    const spoofed = detectSpoofedLink(labelText, url);
    if (spoofed) return <SpoofedExternalLink url={url} spoofed={spoofed}>{children}</SpoofedExternalLink>;
    return <ExternalLink url={url}>{children}</ExternalLink>;
  },
  img: ({ src, alt }) => {
    const source = safeImageSource(src);
    const label = stripBidiControls(alt?.trim() || "Image");
    if (source?.kind === "inline") return <img src={source.src} alt={label} loading="lazy" className="markdown-image" />;
    if (source?.kind === "too_large") {
      return <span className="text-fg-3" data-image-too-large={source.reason}>Image is too large to show here</span>;
    }
    if (source?.kind === "link") {
      return <ExternalLink url={source.url} className="markdown-image-link" title={source.url}>
        <ImageIcon size={12} aria-hidden /><span className="truncate">{label}</span><span className="text-fg-3">{source.host}</span>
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
/** Default sanitizing, except validated inline `data:image/*` previews, public web URLs, and validated desktop-app links (`slack://`, `t3-thread://`, …). */
const urlTransform: UrlTransform = (url, key, node) => {
  if (key === "src" && node.tagName === "img") {
    const source = safeImageSource(url);
    if (source?.kind === "inline") return source.src;
    if (source?.kind === "link") return source.url;
    if (source?.kind === "too_large") return url;
    return "";
  }
  if (key === "href" && node.tagName === "a") {
    if (!hasBidiControls(url) && parseChatDebugUri(url)) return url.trim();
    return markdownLinkUrl(url) ?? "";
  }
  return defaultUrlTransform(url);
};

const markdownOptions = { skipHtml: true, remarkPlugins, components: markdownComponents, urlTransform };

/**
 * Parsed Markdown by text, so reopening a chat doesn't parse every message again. `ReactMarkdown` has no hooks and
 * its options are constants, so the elements it returns depend only on the text. Links, Copy buttons and images are
 * components inside those elements: they still render, and hold their own state, on every mount.
 */
export const markdownCache = createTextCache((text) => ReactMarkdown({ ...markdownOptions, children: stripBidiControls(text) }),
  { maxEntries: 300, maxChars: 500_000, maxTextChars: 20_000 });

/**
 * GitHub-flavored Markdown (tables, task lists, strikethrough, autolinks); raw HTML is never rendered.
 * Set `cached` only for finished text: streaming text would add an entry for every delta.
 */
export const Markdown = memo(function Markdown({ content, className, cached = false }: { content: string; className?: string; cached?: boolean }) {
  return <div className={cx("markdown", className)}>
    {cached ? markdownCache.get(content) : <ReactMarkdown {...markdownOptions}>{stripBidiControls(content)}</ReactMarkdown>}
  </div>;
});

export function validWebUrl(value: string) {
  if (/[\u0000-\u001f\u007f]/.test(value) || hasBidiControls(value)) return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Open a web address in a new browser tab. */
export async function openExternal(value: string) {
  const url = validWebUrl(value);
  if (!url) throw new Error("This link is not an HTTP or HTTPS URL.");
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Open a link of any kind: a web address, a `slack://` link as its web page, or another app's own link. */
export async function openInHelm(value: string) {
  const raw = value.trim();
  const ext = externalAppUrl(raw);
  if (ext) window.open(ext.url, "_blank", "noopener,noreferrer");
  else await openExternal(convertSlackDeepLink(raw) ?? raw);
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

/** Text a starter chip drops into a composer; bump `nonce` to re-apply the same text. */
export type ComposerSeed = { text: string; nonce: number };

/** How a message sent while Helm is running reaches it (`threads.send` `delivery`). */
export type ComposerDelivery = "steer" | "followup";

/** `⌘⇧↵` on macOS, `Ctrl+Shift+↵` elsewhere: always queues a follow-up while Helm is running. */
export const FOLLOWUP_SHORTCUT = isMac ? "⌘⇧↵" : "Ctrl+Shift+↵";

/**
 * What a key press in the composer does: Enter sends (Shift+Enter is a newline), ⌘↵ / Ctrl+↵ always
 * sends, ⌘⇧↵ / Ctrl+Shift+↵ queues a follow-up (a plain send when Helm is idle), Escape leaves the field.
 */
export function composerKeyAction(e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }): "send" | "followup" | "blur" | undefined {
  if (e.key === "Enter" && e.shiftKey && (e.metaKey || e.ctrlKey)) return "followup";
  if (e.key === "Enter" && (!e.shiftKey || e.metaKey || e.ctrlKey)) return "send";
  if (e.key === "Escape") return "blur";
  return undefined;
}

/** `threads.send` delivery for a composer send: none while idle, else Steer unless Follow-up is on or forced. */
export function composerDelivery(running: boolean, followupOn: boolean, forceFollowup = false): ComposerDelivery | undefined {
  if (!running) return undefined;
  return forceFollowup || followupOn ? "followup" : "steer";
}

const FORMAT_SHORTCUTS: readonly { action: FormatAction; shift?: boolean; key: string }[] = [
  { action: "bold", key: "b" },
  { action: "italic", key: "i" },
  { action: "strike", shift: true, key: "x" },
  { action: "code", key: "e" },
  { action: "codeblock", shift: true, key: "e" },
  { action: "bullet", shift: true, key: "8" },
  { action: "ordered", shift: true, key: "7" },
  { action: "quote", shift: true, key: "9" },
  { action: "link", key: "k" },
];

/** The format a composer shortcut toggles. Exactly the platform's modifier: on macOS, Ctrl+B / Ctrl+E… move the caret. */
export function composerFormatShortcut(
  e: { key: string; code?: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, mac = isMac,
): FormatAction | undefined {
  if (e.altKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return undefined;
  // Shift turns the digits into symbols that depend on the keyboard layout.
  const key = e.shiftKey && /^Digit\d$/.test(e.code ?? "") ? e.code!.slice(5) : e.key.toLowerCase();
  return FORMAT_SHORTCUTS.find((format) => format.key === key && !!format.shift === e.shiftKey)?.action;
}

/** Replace what differs through the browser's own editing, so ⌘Z undoes it. False where that isn't available. */
function editNatively(node: HTMLTextAreaElement, value: string): boolean {
  if (typeof document.execCommand !== "function") return false;
  const old = node.value;
  let from = 0;
  while (from < old.length && from < value.length && old[from] === value[from]) from++;
  let tail = 0;
  while (tail < old.length - from && tail < value.length - from && old[old.length - 1 - tail] === value[value.length - 1 - tail]) tail++;
  const text = value.slice(from, value.length - tail);
  node.focus({ preventScroll: true });
  node.setSelectionRange(from, old.length - tail);
  if (text) document.execCommand("insertText", false, text);
  else document.execCommand("delete");
  return node.value === value;
}

type FailedSendAttempt = {
  text: string;
  error: string;
  opts: { delivery?: ComposerDelivery; attachments?: Attachment[] };
  attachmentIds: string[];
  quoteIds: string[];
  draftValue: string;
  submitKey: string | undefined;
};

/**
 * Chat composer. While `running` (the thread has an active run), Enter / Send steers that run right
 * away (`delivery: "steer"`); the split Steer / Queue CTA or `⌘⇧↵` (`Ctrl+Shift+↵`) queues the message
 * to run after it instead (`delivery: "followup"`). Idle, it sends normally and shows no extra controls.
 * With `uploadFile`, files can be picked, pasted or dropped; they upload right away and are sent with the message.
 * Passages quoted from the chat (`lib/composer-quotes`) appear as numbered citation chips with optional notes.
 * Markdown keyboard shortcuts (bold, italic, code, lists, links, URL paste) always work.
 */
export function Composer({
  placeholder, send, disabled = false, hint, actions, autoFocus = false, seed, running = false, commandsRunning = 0, draftKey, inputRef, uploadFile, attachRef,
  appendDraftRef, draftNote, onDismissDraftNote,
  onJumpToCitation, activeCitationEdit, onActiveCitationEditChange, bannerStack, welcomeHalo = false, canDictate = true, compact = false,
}: {
  placeholder: string; send: (text: string, opts?: { delivery?: ComposerDelivery; attachments?: Attachment[] }) => Promise<unknown>; disabled?: boolean; hint?: ReactNode; actions?: ReactNode; autoFocus?: boolean;
  /** Prefill (and focus) the field, e.g. from a starter prompt chip. */
  seed?: ComposerSeed;
  /** The thread has a non-terminal run: sends steer it by default (or queue with Follow-up). */
  running?: boolean;
  /** Commands that run has going. Sending a message does not stop them, which the composer says. */
  commandsRunning?: number;
  /** Keeps the unsent text under this key (see `lib/drafts`) across navigation; without it the text is local. */
  draftKey?: string;
  /** The message field, for callers that move focus into it. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** Store a file on the pod. Without it the composer takes text only. */
  uploadFile?: UploadFile;
  /** Receives the function that attaches files, for a parent that is the drop zone instead of the composer. */
  attachRef?: RefObject<((files: File[]) => void) | null>;
  /** Receives the function that appends text from an inline view below the current draft and focuses the box. */
  appendDraftRef?: RefObject<((text: string) => void) | null>;
  /** Short quiet note shown above the field (e.g. "From the view above") when a view populated a draft. */
  draftNote?: string;
  /** Dismiss `draftNote` (also called when the draft is cleared or sent). */
  onDismissDraftNote?: () => void;
  /** Jump to and pulse-highlight a cited message passage in the transcript. */
  onJumpToCitation?: (citation: MessageCitation) => void;
  /** Controlled active citation comment editor (opened directly when clicking Cite). */
  activeCitationEdit?: ActiveCitationEdit | null;
  onActiveCitationEditChange?: (next: ActiveCitationEdit | null) => void;
  /** Live banners (active run, background work) docked flush inside the top of the composer card. */
  bannerStack?: ReactNode;
  /** Subtle breathing focus halo used on the centered welcome dock. */
  welcomeHalo?: boolean;
  /** The pod is there to write down what is said. */
  canDictate?: boolean;
  /** Narrow side-panel layout: omits the keyboard send hint so model picker and send button never clip. */
  compact?: boolean;
}) {
  const [value, setValue] = useDraft(draftKey);
  const [followup, setFollowup] = useState(false);
  const [failedSend, setFailedSend] = useState<FailedSendAttempt | null>(null);
  // Follow-up is a per-run choice: back to Steer once the run ends.
  useEffect(() => { if (!running) setFollowup(false); }, [running]);
  const [dictatingHere, setDictatingHere] = useState(false);
  const [dictationPhase, setDictationPhase] = useState(() => getDictationState().phase);
  const action = useAction();
  const ownArea = useRef<HTMLTextAreaElement>(null);
  const area = inputRef ?? ownArea;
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
  // A selection to restore once the edited text is in the field.
  const nextSelection = useRef<[number, number]>(undefined);
  useLayoutEffect(() => {
    if (!nextSelection.current) return;
    area.current?.setSelectionRange(...nextSelection.current);
    nextSelection.current = undefined;
  });
  /** Apply an edit made from the field's text and selection; false when `edit` has nothing to change. */
  const editText = (edit: (state: ComposerTextState) => ComposerTextState | undefined): boolean => {
    const node = area.current;
    if (!node || node.disabled) return false;
    const next = edit({ value: node.value, start: node.selectionStart, end: node.selectionEnd });
    if (!next) return false;
    if (next.value !== node.value && !editNatively(node, next.value)) {
      nextSelection.current = [next.start, next.end];
      setValue(next.value);
      node.focus({ preventScroll: true });
    } else {
      node.focus({ preventScroll: true });
      node.setSelectionRange(next.start, next.end);
    }
    return true;
  };
  const onShortcut = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const format = composerFormatShortcut(e);
    if (format) {
      // In a standalone browser with an empty composer, let Cmd/Ctrl+K open Quick Search.
      if (format === "link" && getHostShell() === "browser" && !area.current?.value.trim()) return false;
      e.stopPropagation();
      if (!e.repeat) editText((state) => applyComposerFormat(state, format));
      return true;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    if (e.key === "Enter" && e.shiftKey) return editText(continueMarkdownOnNewline);
    if (e.key === "Tab") return editText((state) => indentComposerLines(state, e.shiftKey));
    return false;
  };
  // Coming back to a half-written message: continue at its end, and clear stale error banners from other threads.
  useEffect(() => {
    setFailedSend(null);
    const node = area.current;
    if (node && node === document.activeElement) node.setSelectionRange(node.value.length, node.value.length);
  }, [draftKey]);
  // Only seeds that arrive after mount apply, so a remount (new thread, new agent) never re-applies a stale one.
  const seenSeed = useRef(seed?.nonce);
  useEffect(() => {
    if (!seed || seed.nonce === seenSeed.current) return;
    seenSeed.current = seed.nonce;
    if (action.busy) return;
    setValue(seed.text);
    requestAnimationFrame(() => {
      const node = area.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(node.value.length, node.value.length);
    });
  }, [seed]);
  const pending = usePendingAttachments(draftKey);
  const uploaded = pending.items.filter((item) => item.status === "ready");
  const quotes = useQuoteDrafts(draftKey);
  const uploading = pending.items.some((item) => item.status === "uploading");
  const picker = useRef<HTMLInputElement>(null);
  const canAttach = !!uploadFile && !disabled && !action.busy;
  const attach = (files: File[]) => {
    if (!canAttach || !files.length) return;
    addPendingAttachments(pending.key, files, uploadFile);
    area.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!attachRef) return;
    attachRef.current = attach;
    return () => { if (attachRef.current === attach) attachRef.current = null; };
  });
  useEffect(() => {
    if (!appendDraftRef) return;
    const append = (incoming: string) => {
      if (disabled || action.busy) return;
      setValue((prev) => appendDraftFromView(prev, incoming));
      const focusEnd = () => {
        const node = area.current;
        if (!node || node.disabled) return;
        node.focus({ preventScroll: true });
        node.setSelectionRange(node.value.length, node.value.length);
      };
      focusEnd();
      requestAnimationFrame(focusEnd);
    };
    appendDraftRef.current = append;
    return () => { if (appendDraftRef.current === append) appendDraftRef.current = null; };
  });
  useEffect(() => {
    if (draftNote && !value.trim()) onDismissDraftNote?.();
  }, [draftNote, value, onDismissDraftNote]);
  const drop = useFileDrop(canAttach && !attachRef ? attach : undefined);
  const onPaste = (e: ClipboardEvent) => {
    const files = filesFromClipboard(e.clipboardData);
    if (!files.length) {
      if (e.target === area.current && editText((state) => pasteUrlAsLink(state, e.clipboardData.getData("text/plain")))) e.preventDefault();
      return;
    }
    if (!canAttach) return;
    // Text copied along with an image (e.g. from a document) still pastes.
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    attach(files);
  };
  const ready = (!!value.trim() || uploaded.length > 0 || quotes.items.length > 0) && !uploading && !disabled && !action.busy;
  const executeSend = (attempt: Omit<FailedSendAttempt, "error">) => {
    setFailedSend(null);
    void action.run(async () => {
      try {
        // Not sent, and nothing went wrong: it stays in the field.
        if (await (attempt.opts.delivery || attempt.opts.attachments?.length ? send(attempt.text, attempt.opts) : send(attempt.text)) === false) {
          requestAnimationFrame(() => area.current?.focus({ preventScroll: true }));
          return;
        }
        setFailedSend(null);
        removePendingAttachments(pending.key, attempt.attachmentIds);
        clearQuoteDrafts(quotes.key, attempt.quoteIds);
        if (attempt.submitKey === undefined) setValue("");
        else clearSentDraft(attempt.submitKey, attempt.draftValue);
        onDismissDraftNote?.();
      } catch (error) {
        setFailedSend({ ...attempt, error: plainErrorMessage(error) || errorText(error) });
        throw error;
      }
    }, { silent: true });
  };
  const submit = (e?: FormEvent, queue = false) => {
    e?.preventDefault();
    // Read fresh quotes synchronously so `Send ⌘↵` from the floating comment editor includes the just-saved comment.
    const currentQuotes = getQuoteDrafts(quotes.key);
    const canSubmit = (!!value.trim() || uploaded.length > 0 || currentQuotes.length > 0) && !uploading && !disabled && !action.busy;
    if (!canSubmit) return;
    const text = formatQuotesForMessage(currentQuotes, value);
    const delivery = composerDelivery(running, followup, queue);
    // One message at a time: the next message starts in Steer again.
    setFollowup(false);
    // The first message of a chat creates its thread, which changes `draftKey` before `send` resolves (or
    // unmounts this composer): clear the draft that was sent, not the one on screen by then.
    const submitKey = draftKey;
    const attachments = uploaded.flatMap((item) => item.attachment ?? []);
    const opts = { ...(delivery && { delivery }), ...(attachments.length > 0 && { attachments }) };
    executeSend({
      text,
      opts,
      attachmentIds: uploaded.map((item) => item.id),
      quoteIds: currentQuotes.map((item) => item.id),
      draftValue: value,
      submitKey,
    });
  };
  const retryFailedSend = () => {
    if (!failedSend || disabled || action.busy) return;
    const { error: _ignored, ...attempt } = failedSend;
    executeSend(attempt);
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
  const goOn = commandsRunning === 1 ? "the running command goes on" : `the ${commandsRunning} running commands go on`;
  const listeningHere = dictatingHere && dictationPhase === "listening";
  const transcribingHere = dictatingHere && (dictationPhase === "transcribing" || dictationPhase === "polishing");
  return <form onSubmit={submit} data-composer onPaste={onPaste} {...drop.handlers}
    onClick={(event) => {
      const input = area.current;
      if (!disabled && input && !input.disabled && document.activeElement !== input && clickFocusesComposer(event)) {
        input.focus({ preventScroll: true });
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }}
    className={cx("relative cursor-text rounded-2xl border border-line-2 bg-raised shadow-composer transition-[border-color,box-shadow] duration-150",
      "focus-within:border-[color-mix(in_srgb,var(--c-fg)_24%,transparent)] focus-within:shadow-[0_0_0_3px_var(--c-line),var(--shadow-composer)]",
      welcomeHalo && "composer-welcome-halo",
      disabled && "cursor-default opacity-60")}>
    {drop.dragging && <DropOverlay className="rounded-2xl" />}
    {bannerStack && (
      <div data-composer-banner-stack className="cursor-default overflow-hidden rounded-t-2xl border-b border-line empty:hidden">
        {bannerStack}
      </div>
    )}
    <ComposerQuotes
      items={quotes.items}
      disabled={disabled || action.busy}
      activeEdit={activeCitationEdit}
      onActiveEditChange={onActiveCitationEditChange}
      onRemove={(id) => {
        removeQuoteDraft(quotes.key, id);
      }}
      onUpdateComment={(id, comment) => updateQuoteComment(quotes.key, id, comment)}
      onSaveAndSend={uploading || disabled || action.busy ? undefined : (id, comment) => {
        updateQuoteComment(quotes.key, id, comment);
        submit();
      }}
      onJumpToCitation={onJumpToCitation}
      onRestoreFocus={() => area.current?.focus({ preventScroll: true })}
    />
    {uploadFile && <PendingAttachments items={pending.items} disabled={action.busy} onRemove={(id) => removePendingAttachments(pending.key, [id])}
      onRetry={(id) => retryPendingAttachment(pending.key, id, uploadFile)} />}
    {draftNote && value.trim() && (
      <div
        role="status"
        data-composer-draft-note
        className="flex cursor-default items-center justify-between gap-2 border-b border-line bg-field px-3.5 py-1.5 text-xs text-fg-2 first:rounded-t-[15px]"
      >
        <span className="min-w-0 truncate">{draftNote}</span>
        {onDismissDraftNote && (
          <button
            type="button"
            aria-label="Dismiss note"
            title="Dismiss"
            onClick={onDismissDraftNote}
            className="grid size-5 shrink-0 place-items-center rounded-md text-fg-3 transition-colors hover:bg-hover hover:text-fg"
          >
            <X size={11} />
          </button>
        )}
      </div>
    )}
    {failedSend && (
      <div
        role="alert"
        data-failed-send
        className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-bad/25 bg-bad-soft px-2.5 py-1.5 text-xs text-bad animate-fade-in"
      >
        <AlertCircle size={13} aria-hidden className="shrink-0" />
        <span className="min-w-0 flex-1 truncate" title={failedSend.error}>{failedSend.error}</span>
        <button
          type="button"
          data-failed-send-retry
          disabled={disabled || action.busy}
          onClick={retryFailedSend}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-bad/30 bg-raised/70 px-2 text-2xs font-medium text-fg transition-colors hover:bg-raised disabled:opacity-45"
        >
          <RotateCcw size={11} />
          Retry
        </button>
        <button
          type="button"
          data-failed-send-dismiss
          aria-label="Dismiss send error"
          title="Dismiss"
          onClick={() => setFailedSend(null)}
          className="grid size-5 shrink-0 place-items-center rounded-md text-bad/80 transition-colors hover:bg-bad/15 hover:text-bad"
        >
          <X size={12} />
        </button>
      </div>
    )}
    <textarea ref={area} aria-label={placeholder} rows={1} value={value} autoFocus={autoFocus}
      placeholder={running && !disabled ? (followup ? "Queue a follow-up for after this run…" : commandsRunning ? `Message Helm… ${goOn}` : `Steer Helm… (${FOLLOWUP_SHORTCUT} to queue follow-up)`) : placeholder}
      onChange={(e) => setValue(e.target.value)} disabled={disabled || action.busy}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (onShortcut(e)) { e.preventDefault(); return; }
        const act = composerKeyAction(e);
        if (act === "followup") submit(e, true);
        else if (act === "send") submit(e);
        else if (act === "blur") e.currentTarget.blur();
      }}
      className="block max-h-[200px] min-h-[40px] w-full resize-none bg-transparent px-4 pt-3 pb-1 text-[14px] leading-[21px] text-fg outline-none placeholder:text-fg-3" />
    <footer className="flex min-h-11 items-center gap-2 pt-1 pr-2 pb-2 pl-3">
      {hint !== null && (!compact || hint) && (
        <span className="flex min-w-0 flex-1 basis-0 items-center gap-1.5 text-2xs text-fg-3">
          {hint ?? (
            <span className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
              {running && !disabled
                ? <><Kbd>↵</Kbd> {followup ? "queue" : commandsRunning ? "send, commands go on" : "steer"} <span className="mx-0.5 opacity-50">·</span> <Kbd>{FOLLOWUP_SHORTCUT}</Kbd> follow-up</>
                : <><Kbd>↵</Kbd> send <span className="mx-0.5 opacity-50">·</span> <Kbd>⇧↵</Kbd> newline</>}
            </span>
          )}
        </span>
      )}
      <div className="ml-auto flex min-w-0 items-center gap-1 [&>button]:shrink-0">
        {actions}
        {uploadFile && <>
          <input ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden data-attach-input
            onChange={(e) => { attach([...(e.target.files ?? [])]); e.target.value = ""; }} />
          <button type="button" aria-label="Attach files" title="Attach images or files" disabled={!canAttach}
            onClick={() => picker.current?.click()} className="icon-btn size-8 rounded-full"><Paperclip size={15} /></button>
        </>}
        <button type="button" aria-label={listeningHere ? "Stop dictation" : "Dictate message"}
          aria-pressed={listeningHere} disabled={disabled || action.busy || transcribingHere || !(canDictate || listeningHere)}
          title={listeningHere ? "Stop dictating" : canDictate ? "Dictate with voice" : "Dictating needs Helm, which isn’t connected yet"}
          onClick={onMicClick}
          className={cx("icon-btn size-8 rounded-full", listeningHere && "bg-bad-soft text-bad hover:bg-bad-soft hover:text-bad")}>
          {transcribingHere ? <LoaderCircle size={14} className="animate-spin" />
            : listeningHere ? <Square size={11} className="fill-current" /> : <Mic size={15} />}
        </button>
        {running && !disabled ? (
          <ComposerSendSplit
            followup={followup}
            onChangeFollowup={setFollowup}
            ready={ready}
            busy={action.busy}
            uploading={uploading}
            followupShortcut={FOLLOWUP_SHORTCUT}
            note={commandsRunning ? goOn : undefined}
            onCloseMenu={() => area.current?.focus({ preventScroll: true })}
          />
        ) : (
          <button type="submit" aria-label="Send"
            title={uploading ? "Waiting for the upload to finish" : "Send (Enter or ⌘↵)"}
            disabled={!ready} data-ready={ready || undefined}
            className="grid size-8 place-items-center rounded-full bg-primary text-primary-ink shadow-[0_1px_2px_rgb(0_0_0/0.25)] transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-primary-hover active:scale-95 disabled:bg-active disabled:text-fg-3 disabled:shadow-none">
            {action.busy ? <LoaderCircle size={15} className="animate-spin" /> : <ArrowUp size={16} strokeWidth={2.3} />}
          </button>
        )}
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
    <header className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        {Icon && <Icon size={14} strokeWidth={1.8} className="shrink-0 text-fg-3" />}
        <h2 className="truncate text-sm font-semibold text-fg">{title}</h2>
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-1.5">{actions}</div>
    </header>
    <div className={cx("min-h-0 flex-1", bodyClassName)}>{children}</div>
  </section>;
}

export function Toggle({ checked, onChange, label, description, name, disabled }: {
  checked: boolean; onChange: (value: boolean) => void; label: ReactNode; description?: ReactNode; name?: string; disabled?: boolean;
}) {
  return <label className={cx("flex cursor-default items-start gap-3", disabled && "opacity-60")}>
    <span className="relative mt-0.5 inline-flex shrink-0">
      <input type="checkbox" name={name} disabled={disabled} className="peer sr-only" checked={checked} onChange={(event) => onChange(event.target.checked)} />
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
