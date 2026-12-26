import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bell,
  BellOff,
  ExternalLink,
  GitPullRequest,
  Link2,
  Plus,
  Slack,
  Tag,
  Terminal,
  Webhook,
  X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  THREAD_LINK_KIND_REGEX,
  type HubWebhookSource,
  type TaskId,
  type ThreadId,
  type ThreadLink,
  type ThreadLinkAttachInput,
} from "@helm/protocol";
import { useIsDeveloperMode } from "../lib/dev-mode";
import {
  isDeveloperOnlyLinkKind,
  linksForTask,
  linksForThread,
  mergeThreadLinks,
  parseLinkAttachInput,
  removeThreadLinkById,
  threadLinkDisplayTitle,
  threadLinkKindLabel,
  threadLinkStateTone,
  threadLinkStatusLabel,
  visibleThreadLinks,
} from "../lib/thread-links";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { cx, Dot, openInHelm, Pill, Segmented, Spinner, Toggle, useAction, useOverlayModal } from "./ui";

export interface LinkPopoverAnchor {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const POPOVER_MARGIN = 12;
const POPOVER_GAP = 6;
const FALLBACK_POPOVER_WIDTH = 340;
const FALLBACK_POPOVER_HEIGHT = 280;

/**
 * Compute fixed viewport coordinates for the `+ Link` popover so it never clips inside
 * narrow or scrolling rails (`TaskDetailDrawer` / `TaskTopPanel`), clamping horizontally
 * inside the viewport and auto-flipping above the trigger near the bottom edge.
 */
export function computeLinkPopoverPosition(
  anchor: LinkPopoverAnchor,
  popoverSize: { width: number; height: number },
  viewport: { width: number; height: number },
  align: "left" | "right" = "left",
): { top: number; left: number; flipped: boolean } {
  const width = Math.min(popoverSize.width, Math.max(200, viewport.width - POPOVER_MARGIN * 2));
  const below = anchor.bottom + POPOVER_GAP;
  const fitsBelow = below + popoverSize.height <= viewport.height - POPOVER_MARGIN;
  const fitsAbove = anchor.top - popoverSize.height - POPOVER_GAP >= POPOVER_MARGIN;
  const flipped = !fitsBelow && fitsAbove;
  const top = flipped
    ? Math.max(POPOVER_MARGIN, anchor.top - popoverSize.height - POPOVER_GAP)
    : fitsBelow
      ? below
      : Math.max(POPOVER_MARGIN, viewport.height - popoverSize.height - POPOVER_MARGIN);
  const preferredLeft = align === "right" ? anchor.right - width : anchor.left;
  const maxLeft = Math.max(POPOVER_MARGIN, viewport.width - width - POPOVER_MARGIN);
  const left = Math.min(Math.max(POPOVER_MARGIN, preferredLeft), maxLeft);
  return { top, left, flipped };
}

export interface ThreadLinksBarProps {
  threadId: ThreadId;
  taskId?: TaskId;
  links?: ThreadLink[];
  compact?: boolean;
  align?: "left" | "right";
  className?: string;
  /** Optional preloaded Hub webhook sources (used in tests). */
  initialHubSources?: HubWebhookSource[];
  /** Open the attach popover on initial render (used in tests). */
  defaultOpen?: boolean;
}

type AttachTab = "quick" | "webhook" | "custom";

function openLinkUrl(url: string): void {
  void openInHelm(url).catch((error) => useHelmStore.getState().notify(errorText(error)));
}

function genericLinkIcon(kind: string) {
  switch (kind) {
    case "slack_thread":
      return Slack;
    case "webhook":
      return Webhook;
    case "url":
      return Link2;
    default:
      return Tag;
  }
}

function ciDotTone(meta: Record<string, unknown> | undefined) {
  const ci = typeof meta?.ciStatus === "string" ? meta.ciStatus.toLowerCase() : undefined;
  if (ci === "passed" || ci === "success") return "ok" as const;
  if (ci === "failed" || ci === "failure" || ci === "error") return "bad" as const;
  if (ci === "pending" || ci === "running") return "warn" as const;
  return undefined;
}

/** Single link chip/card inside `ThreadLinksBar`. */
function ThreadLinkItem({
  link,
  compact,
  busy,
  onToggleWatch,
  onDetach,
}: {
  link: ThreadLink;
  compact: boolean;
  busy: boolean;
  onToggleWatch: (link: ThreadLink) => void;
  onDetach: (link: ThreadLink) => void;
}) {
  const title = threadLinkDisplayTitle(link);
  const statusLabel = threadLinkStatusLabel(link.status);
  const statusTone = threadLinkStateTone(link.status);

  if (link.kind === "github_pr") {
    const prTone = statusTone;
    const ciTone = ciDotTone(link.meta);
    const hasDistinctTitle = !!link.title.trim() && link.title.trim() !== link.externalId;
    const tooltip = [
      `GitHub PR · ${link.externalId}`,
      hasDistinctTitle && link.title.trim(),
      statusLabel && `State: ${statusLabel}`,
      link.watchEnabled ? "Watching for comments & merge" : "Watch paused",
      link.lastError && `Last error: ${link.lastError}`,
    ]
      .filter(Boolean)
      .join("\n");
    return (
      <div
        data-thread-link={link.id}
        data-thread-link-kind="github_pr"
        title={tooltip}
        className={cx(
          "group inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-line bg-field text-xs transition-colors hover:border-line-2",
          compact ? "h-7 px-2" : "min-h-8 px-2.5 py-1",
        )}
      >
        <GitPullRequest
          size={12}
          aria-hidden
          className={cx(
            "shrink-0",
            prTone === "ok" ? "text-ok" : prTone === "info" ? "text-info" : prTone === "bad" ? "text-bad" : "text-fg-3",
          )}
        />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-mono font-medium text-fg">{link.externalId}</span>
          {!compact && hasDistinctTitle && (
            <span className="ml-1.5 text-fg-3">{link.title.trim()}</span>
          )}
        </span>
        {ciTone && <Dot tone={ciTone} className="shrink-0" />}
        {statusLabel && <Pill tone={prTone} className="h-[18px] px-1.5 text-[10px]">{statusLabel}</Pill>}
        <button
          type="button"
          data-thread-link-watch={link.id}
          aria-pressed={link.watchEnabled}
          aria-label={link.watchEnabled ? `Pause watch for ${link.externalId}` : `Watch ${link.externalId}`}
          title={link.watchEnabled ? "Watching — click to pause" : "Paused — click to watch"}
          disabled={busy}
          onClick={() => onToggleWatch(link)}
          className={cx(
            "icon-btn size-5 shrink-0",
            link.watchEnabled ? "text-info" : "text-fg-3",
          )}
        >
          {link.watchEnabled ? <Bell size={11} /> : <BellOff size={11} />}
        </button>
        {link.url && (
          <button
            type="button"
            data-thread-link-open={link.id}
            aria-label={`Open ${link.externalId}`}
            title={`Open ${link.url}`}
            onClick={() => openLinkUrl(link.url!)}
            className="icon-btn size-5 shrink-0 text-fg-3 hover:text-fg"
          >
            <ExternalLink size={11} />
          </button>
        )}
        <button
          type="button"
          data-thread-link-remove={link.id}
          aria-label={`Detach ${link.externalId}`}
          title="Detach link"
          disabled={busy}
          onClick={() => onDetach(link)}
          className="icon-btn size-5 shrink-0 text-fg-3 hover:text-bad"
        >
          <X size={11} />
        </button>
      </div>
    );
  }

  if (link.kind === "t3_thread") {
    const isLive = link.status === "running" || link.status === "watching";
    const tooltip = [
      `T3 Code · ${title}`,
      statusLabel && `Status: ${statusLabel}`,
      link.url && "Click open to view in T3 Code",
    ]
      .filter(Boolean)
      .join("\n");
    return (
      <div
        data-thread-link={link.id}
        data-thread-link-kind="t3_thread"
        title={tooltip}
        className={cx(
          "group inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-line bg-field text-xs transition-colors hover:border-line-2",
          compact ? "h-7 px-2" : "min-h-8 px-2.5 py-1",
        )}
      >
        <Dot tone={statusTone} pulse={isLive} className="shrink-0" />
        <Terminal size={11} aria-hidden className="shrink-0 text-fg-3" />
        <span className="min-w-0 flex-1 truncate font-medium text-fg">{title}</span>
        {statusLabel && <Pill tone={statusTone} className="h-[18px] px-1.5 text-[10px]">{statusLabel}</Pill>}
        {link.url && (
          <button
            type="button"
            data-thread-link-open={link.id}
            aria-label={`Open ${title}`}
            title={`Open ${link.url}`}
            onClick={() => openLinkUrl(link.url!)}
            className="icon-btn size-5 shrink-0 text-fg-3 hover:text-fg"
          >
            <ExternalLink size={11} />
          </button>
        )}
        <button
          type="button"
          data-thread-link-remove={link.id}
          aria-label={`Detach ${title}`}
          title="Detach link"
          disabled={busy}
          onClick={() => onDetach(link)}
          className="icon-btn size-5 shrink-0 text-fg-3 hover:text-bad"
        >
          <X size={11} />
        </button>
      </div>
    );
  }

  const Icon = genericLinkIcon(link.kind);
  const kindBadge = threadLinkKindLabel(link.kind);
  const tooltip = [
    `${kindBadge} · ${title}`,
    link.title.trim() && link.title.trim() !== link.externalId && link.externalId,
    statusLabel && `Status: ${statusLabel}`,
    link.watchEnabled ? "Watching for updates" : "Watch paused",
    link.url,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      data-thread-link={link.id}
      data-thread-link-kind={link.kind}
      title={tooltip}
      className={cx(
        "group inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-line bg-field text-xs transition-colors hover:border-line-2",
        compact ? "h-7 px-2" : "min-h-8 px-2.5 py-1",
      )}
    >
      <Icon size={12} aria-hidden className="shrink-0 text-fg-3" />
      <span className="shrink-0 rounded bg-active px-1.5 py-0.5 text-[10px] font-medium text-fg-2">
        {kindBadge}
      </span>
      <span className="min-w-0 flex-1 truncate font-medium text-fg">{title}</span>
      {statusLabel && <Pill tone={statusTone} className="h-[18px] px-1.5 text-[10px]">{statusLabel}</Pill>}
      <button
        type="button"
        data-thread-link-watch={link.id}
        aria-pressed={link.watchEnabled}
        aria-label={link.watchEnabled ? `Pause watch for ${title}` : `Watch ${title}`}
        title={link.watchEnabled ? "Watching — click to pause" : "Paused — click to watch"}
        disabled={busy}
        onClick={() => onToggleWatch(link)}
        className={cx(
          "icon-btn size-5 shrink-0",
          link.watchEnabled ? "text-info" : "text-fg-3",
        )}
      >
        {link.watchEnabled ? <Bell size={11} /> : <BellOff size={11} />}
      </button>
      {link.url && (
        <button
          type="button"
          data-thread-link-open={link.id}
          aria-label={`Open ${title}`}
          title={`Open ${link.url}`}
          onClick={() => openLinkUrl(link.url!)}
          className="icon-btn size-5 shrink-0 text-fg-3 hover:text-fg"
        >
          <ExternalLink size={11} />
        </button>
      )}
      <button
        type="button"
        data-thread-link-remove={link.id}
        aria-label={`Detach ${title}`}
        title="Detach link"
        disabled={busy}
        onClick={() => onDetach(link)}
        className="icon-btn size-5 shrink-0 text-fg-3 hover:text-bad"
      >
        <X size={11} />
      </button>
    </div>
  );
}

/**
 * Generic Chat Links bar + `+ Link` attach popover.
 * Renders external links (GitHub PRs & T3 threads in Developer Mode; Slack threads,
 * Helm Hub webhooks, URLs, and any custom event source in all modes) for a chat thread
 * or task, and lets users attach, watch/mute, open, or detach them.
 */
export function ThreadLinksBar({
  threadId,
  taskId,
  links: linksProp,
  compact = false,
  align = "left",
  className,
  initialHubSources,
  defaultOpen = false,
}: ThreadLinksBarProps) {
  const developerMode = useIsDeveloperMode();
  const {
    call,
    callSystem,
    notify,
    threads,
    storeLinks,
    attachThreadLink,
    updateThreadLink,
    detachThreadLink,
    mode,
    session,
  } = useHelmStore(
    useShallow((state) => ({
      call: state.call,
      callSystem: state.callSystem,
      notify: state.notify,
      threads: state.threads,
      storeLinks: state.threadLinks,
      attachThreadLink: state.attachThreadLink,
      updateThreadLink: state.updateThreadLink,
      detachThreadLink: state.detachThreadLink,
      mode: state.mode,
      session: state.session,
    })),
  );

  // Local optimistic state when `links` prop is explicitly provided (used in unit tests).
  const [localLinks, setLocalLinks] = useState<ThreadLink[]>(() => linksProp ?? []);
  const controlled = linksProp !== undefined;

  useEffect(() => {
    if (linksProp !== undefined) setLocalLinks(linksProp);
  }, [linksProp]);

  // Hydrate thread/task links on live pods so >200 global links in snapshot never hide an older chat's links.
  useEffect(() => {
    if (controlled || mode !== "live") return;
    const controller = new AbortController();
    void call("threads.links.list", taskId ? { taskId } : { threadId }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || !Array.isArray(res?.items) || !res.items.length) return;
        useHelmStore.setState((state) => ({
          threadLinks: res.items.reduce(mergeThreadLinks, state.threadLinks),
        }));
      })
      .catch(() => {
        /* Older pods or offline mocks gracefully rely on already-loaded store links. */
      });
    return () => controller.abort();
  }, [call, controlled, mode, session, threadId, taskId]);

  const allLinks = useMemo(() => {
    if (controlled) return localLinks;
    return taskId
      ? linksForTask(storeLinks, threads, taskId, threadId)
      : linksForThread(storeLinks, threadId);
  }, [controlled, storeLinks, localLinks, threads, taskId, threadId]);

  const visible = useMemo(() => visibleThreadLinks(allLinks, developerMode), [allLinks, developerMode]);

  // Attach popover state
  const [open, setOpen] = useState(defaultOpen);
  const [tab, setTab] = useState<AttachTab>("quick");
  const [quickInput, setQuickInput] = useState("");
  const [quickTitle, setQuickTitle] = useState("");

  const [hubSources, setHubSources] = useState<HubWebhookSource[] | undefined>(initialHubSources);
  const [hubLoading, setHubLoading] = useState(false);
  const [hubUnavailable, setHubUnavailable] = useState(false);
  const [selectedWebhookId, setSelectedWebhookId] = useState("");
  const [webhookExternalId, setWebhookExternalId] = useState("");
  const [webhookTitle, setWebhookTitle] = useState("");

  const [customKind, setCustomKind] = useState("");
  const [customExternalId, setCustomExternalId] = useState("");
  const [customTitle, setCustomTitle] = useState("");
  const [customUrl, setCustomUrl] = useState("");
  const [customWatch, setCustomWatch] = useState(true);
  const [formError, setFormError] = useState<string>();

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>({ top: POPOVER_MARGIN, left: POPOVER_MARGIN });
  const action = useAction();
  useOverlayModal(open);

  const reposition = useCallback(() => {
    const triggerRect = triggerRef.current?.getBoundingClientRect();
    const anchor: LinkPopoverAnchor = triggerRect
      ? { top: triggerRect.top, bottom: triggerRect.bottom, left: triggerRect.left, right: triggerRect.right }
      : { top: POPOVER_MARGIN, bottom: POPOVER_MARGIN + 28, left: POPOVER_MARGIN, right: POPOVER_MARGIN + 64 };
    const popRect = popoverRef.current?.getBoundingClientRect();
    const width = popRect && popRect.width > 0 ? popRect.width : FALLBACK_POPOVER_WIDTH;
    const height = popRect && popRect.height > 0 ? popRect.height : FALLBACK_POPOVER_HEIGHT;
    const viewport = {
      width: typeof window !== "undefined" ? window.innerWidth || 1024 : 1024,
      height: typeof window !== "undefined" ? window.innerHeight || 768 : 768,
    };
    const next = computeLinkPopoverPosition(anchor, { width, height }, viewport, align);
    setPopoverPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : { top: next.top, left: next.left }));
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, tab, hubLoading, formError, quickInput, reposition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (rootRef.current?.contains(target) || popoverRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    const onMove = (event: Event) => {
      if (event.target instanceof Node && popoverRef.current?.contains(event.target)) return;
      reposition();
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open, reposition]);

  useEffect(() => {
    if (!open || tab !== "webhook" || initialHubSources !== undefined) return;
    const controller = new AbortController();
    setHubLoading(true);
    setHubUnavailable(false);
    void callSystem("hub.webhooks.list", {}, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const list = Array.isArray(res?.sources) ? res.sources : [];
        setHubSources(list);
        setHubUnavailable(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setHubSources([]);
        setHubUnavailable(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setHubLoading(false);
      });
    return () => controller.abort();
  }, [open, tab, callSystem, initialHubSources]);

  const selectableHubSources = useMemo(
    () => (hubSources ?? []).filter((s) => s.enabled && (developerMode || s.kind !== "github")),
    [hubSources, developerMode],
  );

  const selectedSource = selectableHubSources.find((s) => s.id === selectedWebhookId);
  const quickParsed = useMemo(() => parseLinkAttachInput(quickInput, developerMode), [quickInput, developerMode]);

  const resetForm = () => {
    setQuickInput("");
    setQuickTitle("");
    setSelectedWebhookId("");
    setWebhookExternalId("");
    setWebhookTitle("");
    setCustomKind("");
    setCustomExternalId("");
    setCustomTitle("");
    setCustomUrl("");
    setCustomWatch(true);
    setFormError(undefined);
  };

  const handleToggleWatch = (link: ThreadLink) => {
    void action.run(async () => {
      const nextWatch = !link.watchEnabled;
      const updated = await updateThreadLink({ id: link.id, watchEnabled: nextWatch });
      if (controlled) setLocalLinks((prev) => mergeThreadLinks(prev, updated));
      notify(nextWatch ? `Watching ${threadLinkDisplayTitle(updated)}` : `Paused watch for ${threadLinkDisplayTitle(updated)}`);
    });
  };

  const handleDetach = (link: ThreadLink) => {
    void action.run(async () => {
      await detachThreadLink(link.id);
      if (controlled) setLocalLinks((prev) => removeThreadLinkById(prev, link.id));
      notify(`Detached ${threadLinkDisplayTitle(link)}`);
    });
  };

  const attachLink = (input: ThreadLinkAttachInput) => {
    void action.run(async () => {
      const result = await attachThreadLink(input);
      if (controlled) setLocalLinks((prev) => mergeThreadLinks(prev, result.link));
      notify(`Linked ${threadLinkDisplayTitle(result.link)}`);
      resetForm();
      setOpen(false);
    });
  };

  const handleQuickSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!quickParsed) {
      setFormError(
        developerMode
          ? "Enter a GitHub PR (owner/repo#123), an http(s) URL, or kind:externalId."
          : "Enter an http(s) URL or kind:externalId (e.g. linear_issue:ENG-42).",
      );
      return;
    }
    setFormError(undefined);
    const title = quickTitle.trim() || quickParsed.title;
    attachLink({
      threadId,
      ...quickParsed,
      ...(title ? { title } : {}),
    });
  };

  const handleWebhookSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const ext = webhookExternalId.trim();
    if (selectedSource) {
      const kind = selectedSource.linkKind ?? (selectedSource.kind === "slack" ? "slack_thread" : selectedSource.kind === "github" ? "github_pr" : "webhook");
      if (!developerMode && isDeveloperOnlyLinkKind(kind)) {
        setFormError("Enable Developer Mode to attach GitHub PR links.");
        return;
      }
      const externalId = ext || selectedSource.slug;
      const title = webhookTitle.trim() || (ext ? `${selectedSource.name} · ${ext}` : selectedSource.name);
      setFormError(undefined);
      attachLink({
        threadId,
        kind,
        externalId,
        title,
        url: selectedSource.webhookUrl,
        watchEnabled: true,
        meta: { hubWebhookSlug: selectedSource.slug, hubWebhookSourceId: selectedSource.id },
      });
      return;
    }
    if (!ext) {
      setFormError("Select a Hub webhook source or enter a webhook slug / external ID.");
      return;
    }
    setFormError(undefined);
    attachLink({
      threadId,
      kind: "webhook",
      externalId: ext,
      ...(webhookTitle.trim() ? { title: webhookTitle.trim() } : {}),
      watchEnabled: true,
    });
  };

  const handleCustomSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const kind = customKind.trim().toLowerCase();
    const externalId = customExternalId.trim();
    if (!THREAD_LINK_KIND_REGEX.test(kind)) {
      setFormError("Kind must use lowercase letters, digits, _, :, or - (e.g. linear_issue).");
      return;
    }
    if (!developerMode && isDeveloperOnlyLinkKind(kind)) {
      setFormError("Enable Developer Mode to attach developer-only link kinds.");
      return;
    }
    if (!externalId) {
      setFormError("Enter an external ID or key.");
      return;
    }
    const url = customUrl.trim();
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad");
      } catch {
        setFormError("URL must start with http:// or https://.");
        return;
      }
    }
    setFormError(undefined);
    attachLink({
      threadId,
      kind,
      externalId,
      ...(customTitle.trim() ? { title: customTitle.trim() } : {}),
      ...(url ? { url } : {}),
      watchEnabled: customWatch,
    });
  };

  return (
    <div
      ref={rootRef}
      data-thread-links-bar={threadId}
      className={cx("relative flex flex-wrap items-center gap-1.5", className)}
    >
      {visible.map((link) => (
        <ThreadLinkItem
          key={link.id}
          link={link}
          compact={compact}
          busy={action.busy}
          onToggleWatch={handleToggleWatch}
          onDetach={handleDetach}
        />
      ))}

      <button
        ref={triggerRef}
        type="button"
        data-thread-links-add
        aria-label="Attach link"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setFormError(undefined);
          setOpen((v) => !v);
        }}
        className={cx(
          "inline-flex shrink-0 items-center gap-1 rounded-lg border border-dashed border-line-2 text-xs font-medium text-fg-3 transition-colors hover:border-line-2 hover:bg-hover hover:text-fg",
          compact ? "h-7 px-2" : "h-7 px-2.5",
          open && "border-solid bg-active text-fg",
        )}
      >
        <Plus size={11} aria-hidden /> Link
      </button>

      {open && (() => {
        const popoverNode = (
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Attach link"
            data-thread-links-popover
            style={{ top: popoverPos.top, left: popoverPos.left }}
            className="no-drag fixed z-50 flex w-[min(340px,calc(100vw-24px))] max-h-[calc(100vh-24px)] flex-col gap-3 overflow-y-auto rounded-xl border border-line-2 bg-raised p-3 text-fg shadow-pop animate-pop-in"
          >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">Attach to thread</span>
            <Segmented
              label="Attach link type"
              size="sm"
              value={tab}
              onChange={(next) => {
                setTab(next);
                setFormError(undefined);
              }}
              options={[
                { value: "quick", label: "Quick" },
                { value: "webhook", label: "Webhook" },
                { value: "custom", label: "Custom" },
              ]}
            />
          </div>

          {tab === "quick" && (
            <form className="flex flex-col gap-2.5" onSubmit={handleQuickSubmit}>
              <label className="label">
                {developerMode ? "GitHub PR, URL, or kind:id" : "URL or kind:id"}
                <input
                  autoFocus
                  aria-label="Link reference"
                  className="field font-mono text-xs"
                  spellCheck={false}
                  value={quickInput}
                  onChange={(e) => {
                    setQuickInput(e.target.value);
                    setFormError(undefined);
                  }}
                  placeholder={
                    developerMode
                      ? "owner/repo#123, https://…, or linear_issue:ENG-42"
                      : "https://… or linear_issue:ENG-42"
                  }
                />
              </label>
              {quickParsed && (
                <div
                  data-thread-links-detected={quickParsed.kind}
                  className="flex items-center gap-1.5 rounded-md border border-line bg-field px-2 py-1 text-2xs text-fg-2"
                >
                  <Pill tone="info" className="h-[18px] px-1.5 text-[10px]">
                    {threadLinkKindLabel(quickParsed.kind)}
                  </Pill>
                  <span className="min-w-0 flex-1 truncate font-mono">{quickParsed.externalId}</span>
                </div>
              )}
              <label className="label">
                Title <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="Link title"
                  className="field text-xs"
                  value={quickTitle}
                  onChange={(e) => setQuickTitle(e.target.value)}
                  placeholder="Custom label"
                />
              </label>
              {formError && (
                <p role="alert" className="text-2xs text-warn">
                  {formError}
                </p>
              )}
              <div className="flex justify-end gap-1.5 pt-1">
                <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary h-7 px-2.5 text-xs" disabled={action.busy || !quickInput.trim()}>
                  {action.busy && <Spinner size={11} className="text-primary-ink" />} Attach
                </button>
              </div>
            </form>
          )}

          {tab === "webhook" && (
            <form className="flex flex-col gap-2.5" onSubmit={handleWebhookSubmit}>
              {hubLoading ? (
                <div className="flex items-center gap-2 py-2 text-xs text-fg-3">
                  <Spinner size={12} /> Loading Helm Hub webhooks…
                </div>
              ) : selectableHubSources.length > 0 ? (
                <label className="label">
                  Helm Hub webhook source
                  <select
                    aria-label="Helm Hub webhook source"
                    className="field text-xs"
                    value={selectedWebhookId}
                    onChange={(e) => {
                      setSelectedWebhookId(e.target.value);
                      setFormError(undefined);
                    }}
                  >
                    <option value="">Choose a Hub webhook…</option>
                    {selectableHubSources.map((src) => (
                      <option key={src.id} value={src.id}>
                        {src.name} (/webhooks/{src.slug}
                        {src.linkKind ? ` → ${src.linkKind}` : ""})
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="text-2xs text-fg-3">
                  {hubUnavailable
                    ? "Helm Hub isn’t connected — enter a webhook slug or external ID manually."
                    : "No enabled Hub webhooks yet. Create one in Settings → Integrations, or enter a slug below."}
                </p>
              )}
              <label className="label">
                {selectedSource?.externalIdPath ? "Object / external ID" : "Webhook slug or external ID"}
                <input
                  aria-label="Webhook slug or external ID"
                  className="field font-mono text-xs"
                  spellCheck={false}
                  value={webhookExternalId}
                  onChange={(e) => {
                    setWebhookExternalId(e.target.value);
                    setFormError(undefined);
                  }}
                  placeholder={selectedSource ? selectedSource.slug : "billing-events"}
                />
              </label>
              <label className="label">
                Title <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="Webhook link title"
                  className="field text-xs"
                  value={webhookTitle}
                  onChange={(e) => setWebhookTitle(e.target.value)}
                  placeholder={selectedSource?.name ?? "Billing webhook"}
                />
              </label>
              {formError && (
                <p role="alert" className="text-2xs text-warn">
                  {formError}
                </p>
              )}
              <div className="flex justify-end gap-1.5 pt-1">
                <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary h-7 px-2.5 text-xs"
                  disabled={action.busy || (!selectedSource && !webhookExternalId.trim())}
                >
                  {action.busy && <Spinner size={11} className="text-primary-ink" />} Attach webhook
                </button>
              </div>
            </form>
          )}

          {tab === "custom" && (
            <form className="flex flex-col gap-2.5" onSubmit={handleCustomSubmit}>
              <div className="grid grid-cols-2 gap-2">
                <label className="label">
                  Kind
                  <input
                    aria-label="Link kind"
                    className="field font-mono text-xs"
                    spellCheck={false}
                    required
                    value={customKind}
                    onChange={(e) => {
                      setCustomKind(e.target.value);
                      setFormError(undefined);
                    }}
                    placeholder="linear_issue"
                  />
                </label>
                <label className="label">
                  External ID
                  <input
                    aria-label="External ID"
                    className="field font-mono text-xs"
                    spellCheck={false}
                    required
                    value={customExternalId}
                    onChange={(e) => {
                      setCustomExternalId(e.target.value);
                      setFormError(undefined);
                    }}
                    placeholder="ENG-42"
                  />
                </label>
              </div>
              <label className="label">
                Title <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="Custom link title"
                  className="field text-xs"
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                  placeholder="Checkout retry bug"
                />
              </label>
              <label className="label">
                URL <span className="text-2xs font-normal text-fg-3">optional</span>
                <input
                  aria-label="Custom link URL"
                  className="field font-mono text-xs"
                  spellCheck={false}
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="https://linear.app/team/issue/ENG-42"
                />
              </label>
              <Toggle
                checked={customWatch}
                onChange={setCustomWatch}
                name="custom-link-watch"
                label="Watch for incoming events"
              />
              {formError && (
                <p role="alert" className="text-2xs text-warn">
                  {formError}
                </p>
              )}
              <div className="flex justify-end gap-1.5 pt-1">
                <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary h-7 px-2.5 text-xs"
                  disabled={action.busy || !customKind.trim() || !customExternalId.trim()}
                >
                  {action.busy && <Spinner size={11} className="text-primary-ink" />} Attach
                </button>
              </div>
            </form>
          )}
          </div>
        );
        return typeof document !== "undefined" ? createPortal(popoverNode, document.body) : popoverNode;
      })()}
    </div>
  );
}
