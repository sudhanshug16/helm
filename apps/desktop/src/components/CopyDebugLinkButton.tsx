import { useEffect, useRef, useState } from "react";
import { Bug, Check, ChevronDown, FileText, Globe, Link2 } from "lucide-react";
import { formatChatDebugUri, type ChatDebugTarget, type HubStatus } from "@helm/protocol";
import { useHelmStore } from "../store/useHelmStore";
import { copyChatDebugLink, hubUsable, readHubStatus, type DebugLinkMode } from "../lib/chat-debug-link";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { cx, Spinner } from "./ui";

/**
 * One-click debug link for any chat header. Click: upload a redacted snapshot to the connected
 * Helm Hub and copy its `https://<hub>/d/<token>` link (falls back to the local `helm://chat/...`
 * link without a Hub). The chevron (or right-click) offers the Hub link, the local link, or the
 * full redacted Markdown report.
 */
export function CopyDebugLinkButton({ target, className, defaultOpen = false, hubStatus }: {
  target: ChatDebugTarget | undefined;
  className?: string;
  /** Static render / tests: start with the menu open. */
  defaultOpen?: boolean;
  /** Static render / tests: a known Hub status instead of asking the pod. */
  hubStatus?: HubStatus | null;
}) {
  const developerMode = useIsDeveloperMode();
  const [open, setOpen] = useState(defaultOpen);
  const [busy, setBusy] = useState<DebugLinkMode>();
  const [copied, setCopied] = useState(false);
  const [hub, setHub] = useState<HubStatus | null | undefined>(hubStatus);
  const root = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open || !developerMode) return;
    if (hubStatus === undefined) void readHubStatus(useHelmStore.getState().callSystem).then(setHub);
    const away = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", away); window.removeEventListener("keydown", escape, true); };
  }, [open, developerMode, hubStatus]);

  if (!developerMode || !target) return null;

  const run = async (mode: DebugLinkMode) => {
    if (busy) return;
    setOpen(false);
    setBusy(mode);
    try {
      const { callSystem, notify } = useHelmStore.getState();
      const result = await copyChatDebugLink(target, mode, { callSystem, notify });
      if (result.ok) {
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1600);
      }
    } finally {
      setBusy(undefined);
    }
  };

  const canHub = hubUsable(hub);
  const item = "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent";
  return <span ref={root} data-copy-debug-link={formatChatDebugUri(target)} className={cx("relative inline-flex shrink-0 items-center", className)}>
    <button type="button" className="icon-btn" aria-label="Copy debug link" title={copied ? "Copied" : "Copy debug link"}
      disabled={!!busy} onClick={() => void run("auto")}
      onContextMenu={(event) => { event.preventDefault(); setOpen(true); }}>
      {busy ? <Spinner size={13} /> : copied ? <Check size={14} className="text-ok" /> : <Bug size={14} />}
    </button>
    <button type="button" className="icon-btn -ml-1 w-4" aria-label="Debug link options" title="Debug link options"
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <ChevronDown size={11} />
    </button>
    {copied && <span role="status" className="sr-only">Copied</span>}
    {open && <span role="menu" aria-label="Debug link"
      className="absolute top-[calc(100%+6px)] right-0 z-50 flex w-[272px] flex-col rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in">
      <button type="button" role="menuitem" className={item} disabled={hub !== undefined && !canHub} onClick={() => void run("hub")}>
        <Globe size={13} className="mt-0.5 shrink-0" />
        <span className="flex min-w-0 flex-col">
          <span className="font-medium text-fg">Copy Hub debug link</span>
          <span className="text-2xs text-fg-3">{hub === undefined ? "Checking company connection…" : canHub ? "Uploads a redacted snapshot · opens anywhere · 7 days" : "Connect your company in Settings › Company to share across computers"}</span>
        </span>
      </button>
      <button type="button" role="menuitem" className={item} onClick={() => void run("local")}>
        <Link2 size={13} className="mt-0.5 shrink-0" />
        <span className="flex min-w-0 flex-col">
          <span className="font-medium text-fg">Copy local helm:// link</span>
          <span className="text-2xs text-fg-3">For agents connected to this pod (helm_debug_chat)</span>
        </span>
      </button>
      <button type="button" role="menuitem" className={item} onClick={() => void run("markdown")}>
        <FileText size={13} className="mt-0.5 shrink-0" />
        <span className="flex min-w-0 flex-col">
          <span className="font-medium text-fg">Copy debug report (Markdown)</span>
          <span className="text-2xs text-fg-3">Full redacted report · paste anywhere, works offline</span>
        </span>
      </button>
    </span>}
  </span>;
}
