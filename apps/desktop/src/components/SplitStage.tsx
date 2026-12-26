import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ArrowLeftRight, Columns2, Globe, MessageSquare, Plus, Search, Sparkles, SquareKanban, X } from "lucide-react";
import { isTerminalRunStatus, type Attachment, type MessageDelivery, type MessageId, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { focusAddressBar, sortTabs, sortWebApps, urlHost } from "../lib/browser";
import { normalizeAddressWithPrefs } from "../lib/browser-features";
import { chatLabel, draftChatTitle, earliestOwnerMessage } from "../lib/chat-list";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { chatIdFor, postMessage } from "../lib/post-message";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import {
  clampSplitRatio, DEFAULT_SPLIT_RATIO, isPlacePane, MAIN_CHAT_DRAFT_ID, makeSplitDraftId, nativeTabIdForPane,
  otherSplitSide, shouldAutoHideSidebarForSplit, splitPaneKey,
  type SplitGroup, type SplitPaneTarget, type SplitSide,
} from "../lib/split-tabs";
import { isT3WatchLive, primaryT3Watch, t3WatchesForThread } from "../lib/t3-watches";
import { applyEvent, defaultRoleOf, errorText, upsert, useHelmStore } from "../store/useHelmStore";
import { BrowserTabPane, WebAppTabPane } from "../views/BrowserView";
import { ChatPane } from "./ChatPane";
import { SidebarDrawerTrigger } from "./SidebarDrawerTrigger";
import { ChatWelcome, useThreadRead } from "./ThreadMessages";
import { WebAppIcon } from "./WebAppIcon";
import { cx, Spinner } from "./ui";

/**
 * Compact header controls rendered on each Split Tab pane:
 * Swap left/right, Separate back into independent full-width tabs, and Close this pane.
 */
export function SplitPaneActions({
  groupId,
  side,
  isPlace,
  showSwap = false,
}: {
  groupId: string;
  side: SplitSide;
  isPlace?: boolean;
  showSwap?: boolean;
}) {
  const { swapSplitGroup, separateSplitGroup, closeSplitPane } = useHelmStore(useShallow((s) => ({
    swapSplitGroup: s.swapSplitGroup,
    separateSplitGroup: s.separateSplitGroup,
    closeSplitPane: s.closeSplitPane,
  })));
  return (
    <div data-no-drag className="no-drag flex shrink-0 items-center gap-0.5 pl-1">
      {showSwap && (
        <button
          type="button"
          data-no-drag
          data-split-swap={groupId}
          title="Swap left and right panes"
          aria-label="Swap left and right panes"
          onClick={(e) => { e.stopPropagation(); swapSplitGroup(groupId); }}
          className="no-drag icon-btn size-6 text-fg-3 hover:text-fg"
        >
          <ArrowLeftRight size={12} />
        </button>
      )}
      <button
        type="button"
        data-no-drag
        data-split-separate={groupId}
        title="Separate split into independent tabs"
        aria-label="Separate split"
        onClick={(e) => { e.stopPropagation(); separateSplitGroup(groupId); }}
        className="no-drag icon-btn size-6 text-fg-3 hover:text-fg"
      >
        <Columns2 size={12} />
      </button>
      <button
        type="button"
        data-no-drag
        data-split-close={side}
        title={isPlace ? "Keep app full-width (close split)" : "Close this pane"}
        aria-label={isPlace ? "Keep app full-width" : "Close pane"}
        onClick={(e) => { e.stopPropagation(); closeSplitPane(groupId, side); }}
        className="no-drag icon-btn size-6 text-fg-3 hover:text-fg"
      >
        <X size={13} />
      </button>
    </div>
  );
}

/**
 * Canonical Chat or Draft pane inside a Split Tab.
 * Always backed by Helm's single canonical `AgentRuntime` + `ChatPane` (`ThreadMessages`, `ActiveRunBar`, `Composer`).
 * Automatically attaches the peer pane's open Browser tab / Web App tab as live tab context.
 */
export function ChatSplitPane({
  group,
  side,
  pane,
  isActive,
}: {
  group: SplitGroup;
  side: SplitSide;
  pane: Extract<SplitPaneTarget, { kind: "chat" | "draft" }>;
  isActive: boolean;
}) {
  const developerMode = useIsDeveloperMode();
  const state = useHelmStore(useShallow((s) => ({
    threads: s.threads,
    tasks: s.tasks,
    messages: s.messages,
    runs: s.runs,
    t3Watches: s.t3Watches,
    browserTabs: s.browserTabs,
    webApps: s.webApps,
    activeAppTabs: s.activeAppTabs,
    poppedOutTargets: s.poppedOutTargets,
    role: defaultRoleOf(s),
    call: s.call,
    promoteSplitDraft: s.promoteSplitDraft,
  })));

  const thread = pane.kind === "chat"
    ? state.threads.find((t) => t.id === pane.threadId)
    : undefined;
  const peer = group[otherSplitSide(side)];

  const peerTabId = useMemo(
    () => nativeTabIdForPane(peer, {
      browserTabs: state.browserTabs,
      activeAppTabs: state.activeAppTabs,
      poppedOutTargets: state.poppedOutTargets,
    }),
    [peer, state.browserTabs, state.activeAppTabs, state.poppedOutTargets],
  );

  const peerLabel = useMemo(() => {
    if (peer.kind === "tab") {
      const t = state.browserTabs.find((item) => item.tabId === peer.tabId);
      return t?.title?.trim() || (t ? urlHost(t.url) : undefined) || "this page";
    }
    if (peer.kind === "app") {
      return state.webApps.find((item) => item.id === peer.appId)?.name ?? "this app";
    }
    if (peer.kind === "studio") return peer.title || "this app";
    return undefined;
  }, [peer, state.browserTabs, state.webApps]);

  const running = useMemo(
    () => !!thread && state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)),
    [thread, state.runs],
  );

  const t3Live = useMemo(() => {
    if (!developerMode || !thread) return false;
    const w = primaryT3Watch(t3WatchesForThread({ t3Watches: state.t3Watches }, thread.id));
    return !!w && isT3WatchLive(w);
  }, [developerMode, thread, state.t3Watches]);

  useThreadRead(thread?.id);

  const linkedTask = thread?.taskId ? state.tasks.find((t) => t.id === thread.taskId) : undefined;
  const title = thread
    ? chatLabel(thread, earliestOwnerMessage(state.messages[thread.id]), linkedTask).title
    : peerLabel ? `Ask · ${peerLabel}` : "New chat";

  const handleSend = async (
    content: string,
    opts: { delivery?: MessageDelivery; attachments?: Attachment[]; raw: string; messageId: MessageId },
  ) => {
    let threadId: ThreadId | undefined = thread?.id;
    if (!threadId && pane.kind === "draft") {
      const nextTitle = opts.raw.trim() || opts.attachments?.length
        ? draftChatTitle(opts.raw, undefined, opts.attachments)
        : (peerLabel ? `Ask · ${peerLabel}` : "New chat");
      const { thread: created } = await state.call("threads.create", {
        id: chatIdFor(opts.messageId),
        kind: "side_chat",
        title: nextTitle,
      });
      useHelmStore.setState((current) => ({ threads: upsert(current.threads, created) }));
      state.promoteSplitDraft(pane.draftId, created.id);
      threadId = created.id;
    }
    if (!threadId) return;
    const sent = await postMessage(state.call, {
      threadId,
      content,
      wake: true,
      ...(opts.delivery ? { delivery: opts.delivery } : {}),
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      messageId: opts.messageId,
    });
    useHelmStore.setState((current) => applyEvent(current, { type: "message.created", message: sent }));
  };

  const Icon = pane.kind === "draft" ? Sparkles : thread?.taskId ? SquareKanban : MessageSquare;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas" data-split-chat-pane={thread?.id ?? (pane.kind === "draft" ? pane.draftId : "")}>
      <header data-drag-region className="flex h-[40px] shrink-0 items-center justify-between gap-2 border-b border-line bg-rail px-3">
        <div className="flex min-w-0 items-center gap-2">
          {side === "left" && <SidebarDrawerTrigger />}
          {running ? (
            <Spinner size={12} className="shrink-0" />
          ) : (
            <Icon size={13} className={cx("shrink-0", pane.kind === "draft" || isActive ? "text-info" : "text-fg-3")} />
          )}
          <span className="min-w-0 truncate text-[13px] font-semibold text-fg" title={title}>
            {title}
          </span>
          {t3Live && (
            <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-info-soft px-1.5 text-[10px] font-medium text-info">
              <span className="size-1.5 rounded-full bg-info animate-pulse" />
              T3
            </span>
          )}
        </div>
        <SplitPaneActions groupId={group.id} side={side} showSwap={side === "right"} />
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        {state.role ? (
          <ChatPane
            threadId={thread?.id}
            taskId={thread?.taskId}
            role={state.role}
            running={running}
            archived={thread?.status === "archived"}
            autoFocus={isActive}
            autoAttachTabId={peerTabId}
            placeholder={peerLabel ? `Ask about ${peerLabel}…` : "Message Helm…"}
            composerKey={
              pane.kind === "draft"
                ? (pane.draftId === MAIN_CHAT_DRAFT_ID ? "draft" : `split-draft:${pane.draftId}`)
                : undefined
            }
            showMinimap={false}
            emptyState={
              <ChatWelcome
                slug={state.role.slug}
                title={peerLabel ? `Ask about ${peerLabel}` : "New chat"}
              >
                {peerLabel
                  ? "This chat is open right beside your page in a Split Tab — swap, resize, or separate anytime."
                  : "Send a message to start chatting."}
              </ChatWelcome>
            }
            send={handleSend}
          />
        ) : (
          <div className="grid flex-1 place-items-center p-4 text-center text-xs text-fg-3">
            Connect a model in Settings to chat with Helm.
          </div>
        )}
      </div>
    </div>
  );
}

/** Vertical split divider driving `group.ratio` smoothly via pointer capture (double-click resets to 50/50). */
export function SplitDivider({
  containerRef,
  ratio,
  inverted = false,
  onChangeRatio,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  ratio: number;
  /** When the flex container is `flex-row-reverse` (Studio on right), drag deltas invert cleanly. */
  inverted?: boolean;
  onChangeRatio: (ratio: number) => void;
}) {
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    setDragging(true);

    const update = (clientX: number) => {
      const raw = (clientX - rect.left) / rect.width;
      const next = clampSplitRatio(inverted ? 1 - raw : raw);
      onChangeRatio(next);
    };
    const onMove = (e: PointerEvent) => update(e.clientX);
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize split panes"
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuemin={25}
      aria-valuemax={75}
      tabIndex={0}
      data-split-divider
      onPointerDown={onPointerDown}
      onDoubleClick={() => onChangeRatio(DEFAULT_SPLIT_RATIO)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") { e.preventDefault(); onChangeRatio(clampSplitRatio(ratio - 0.04)); }
        else if (e.key === "ArrowRight") { e.preventDefault(); onChangeRatio(clampSplitRatio(ratio + 0.04)); }
        else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onChangeRatio(DEFAULT_SPLIT_RATIO); }
      }}
      className={cx(
        "group relative z-20 w-[5px] shrink-0 cursor-col-resize select-none touch-none transition-colors",
        dragging ? "bg-info/25" : "bg-transparent hover:bg-info/15",
      )}
    >
      <span
        aria-hidden
        className={cx(
          "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors",
          dragging ? "w-[2px] bg-info" : "bg-line group-hover:w-[2px] group-hover:bg-info/70",
        )}
      />
    </div>
  );
}

function looksLikeDirectUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^localhost(?::\d+)?(?:\/|$)/i.test(s)) return true;
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#]|$)/i.test(s);
}

type SplitPickerSection = "Quick open" | "Create new" | "Open tabs & chats" | "Web apps";

interface SplitPickerOption {
  id: string;
  section: SplitPickerSection;
  label: string;
  subtitle?: string;
  badge?: string;
  icon: ReactNode;
  dataAttr?: Record<string, string>;
  run: () => void | Promise<void>;
}

/**
 * Interactive pane shown when the user clicks the Split button, presses `⇧⌘\`, or right-clicks
 * the currently active tab/chat → "Open in split view". Lets the user pick an existing tab, chat,
 * Web App, start a new chat/tab, or type any URL/search right in place — zero silent failures.
 */
export function SplitPickerPane({
  group,
  side,
}: {
  group: SplitGroup;
  side: SplitSide;
}) {
  const state = useHelmStore(useShallow((s) => ({
    browserTabs: s.browserTabs,
    threads: s.threads,
    tasks: s.tasks,
    openChatTabs: s.openChatTabs,
    messages: s.messages,
    webApps: s.webApps,
    browserPrefs: s.browserPrefs,
    fulfillSplitPicker: s.fulfillSplitPicker,
    closeSplitPane: s.closeSplitPane,
    openBrowserTab: s.openBrowserTab,
    notify: s.notify,
  })));

  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const anchor = group[otherSplitSide(side)];
  const anchorKey = splitPaneKey(anchor);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [group.id, side]);

  const taskById = useMemo(
    () => new Map(state.tasks.map((t) => [t.id, t])),
    [state.tasks],
  );

  const anchorLabel = useMemo(() => {
    if (anchor.kind === "tab") {
      const t = state.browserTabs.find((item) => item.tabId === anchor.tabId);
      return t?.title?.trim() || (t ? urlHost(t.url) : undefined) || "this tab";
    }
    if (anchor.kind === "chat") {
      const th = state.threads.find((item) => item.id === anchor.threadId);
      return th ? chatLabel(th, earliestOwnerMessage(state.messages[th.id]), th.taskId ? taskById.get(th.taskId) : undefined).title : "this chat";
    }
    if (anchor.kind === "draft") return "New chat";
    if (anchor.kind === "app") {
      return state.webApps.find((item) => item.id === anchor.appId)?.name ?? "this app";
    }
    if (anchor.kind === "studio") return anchor.title || "this app";
    return "this view";
  }, [anchor, state.browserTabs, state.threads, state.messages, state.webApps, taskById]);

  const openNewTabInSplit = async (url?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const opened = await state.openBrowserTab({ ...(url ? { url } : {}), activate: true });
      state.fulfillSplitPicker(group.id, side, { kind: "tab", tabId: opened.tabId });
      if (!url) requestAnimationFrame(() => focusAddressBar());
    } catch (error) {
      state.notify(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const options = useMemo<SplitPickerOption[]>(() => {
    const trimmed = query.trim();
    const q = trimmed.toLowerCase();
    const matchesQuery = (...fields: (string | undefined)[]) =>
      !q || fields.some((f) => !!f && f.toLowerCase().includes(q));

    const out: SplitPickerOption[] = [];

    const urlOption: SplitPickerOption | undefined = trimmed
      ? (() => {
        const resolvedUrl = normalizeAddressWithPrefs(trimmed, state.browserPrefs);
        const direct = looksLikeDirectUrl(trimmed);
        return {
          id: `open-url:${trimmed}`,
          section: "Quick open",
          label: direct ? `Open ${trimmed}` : `Search "${trimmed}" in new tab`,
          subtitle: resolvedUrl || trimmed,
          badge: "URL",
          icon: <Globe size={14} className="shrink-0 text-info" />,
          dataAttr: { "data-split-picker-open-url": resolvedUrl || trimmed },
          run: () => openNewTabInSplit(resolvedUrl || trimmed),
        };
      })()
      : undefined;

    const directUrlFirst = Boolean(urlOption && looksLikeDirectUrl(trimmed));
    if (directUrlFirst && urlOption) out.push(urlOption);

    // Quick create actions (shown at top when query is empty, or when query matches "new chat" / "new tab")
    if (!q || "new chat ask helm".includes(q)) {
      out.push({
        id: "create:new-chat",
        section: "Create new",
        label: "New chat",
        subtitle: `Ask Helm beside ${anchorLabel}`,
        badge: "Chat",
        icon: <Sparkles size={14} className="shrink-0 text-info" />,
        dataAttr: { "data-split-picker-new-chat": "true" },
        run: () => {
          state.fulfillSplitPicker(group.id, side, { kind: "draft", draftId: makeSplitDraftId() });
        },
      });
    }
    if (!q || "new browser tab blank page".includes(q)) {
      out.push({
        id: "create:new-tab",
        section: "Create new",
        label: "New browser tab",
        subtitle: `Open a blank page beside ${anchorLabel}`,
        badge: "Tab",
        icon: <Plus size={14} className="shrink-0 text-fg-2" />,
        dataAttr: { "data-split-picker-new-tab": "true" },
        run: () => openNewTabInSplit(),
      });
    }

    // Open Browser tabs (excluding anchor itself)
    const openTabs = sortTabs(state.browserTabs.filter((t) => !t.appId && `tab:${t.tabId}` !== anchorKey));
    for (const tab of openTabs) {
      const label = tab.title?.trim() || urlHost(tab.url) || "New tab";
      const host = urlHost(tab.url);
      if (!matchesQuery(label, host, tab.url)) continue;
      out.push({
        id: `tab:${tab.tabId}`,
        section: "Open tabs & chats",
        label,
        subtitle: host || tab.url,
        badge: "Tab",
        icon: tab.favIconUrl && /^(https?:|data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);)/.test(tab.favIconUrl)
          ? <img src={tab.favIconUrl} alt="" width={14} height={14} draggable={false} className="shrink-0 rounded-[3px]" />
          : <Globe size={14} className="shrink-0 text-fg-3" />,
        dataAttr: { "data-split-picker-option": `tab:${tab.tabId}` },
        run: () => {
          state.fulfillSplitPicker(group.id, side, { kind: "tab", tabId: tab.tabId });
        },
      });
    }

    // Open & recent Chats (open chat tabs first, then most recent active threads, excluding anchor itself)
    const openChatSet = new Set(state.openChatTabs);
    const eligibleChats = state.threads
      .filter((t) => !t.handoff && t.kind !== "system_internal" && t.status !== "archived" && `chat:${t.id}` !== anchorKey)
      .sort((a, b) => {
        const aOpen = openChatSet.has(a.id) ? 1 : 0;
        const bOpen = openChatSet.has(b.id) ? 1 : 0;
        if (aOpen !== bOpen) return bOpen - aOpen;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, q ? 40 : 12);

    for (const thread of eligibleChats) {
      const linkedTask = thread.taskId ? taskById.get(thread.taskId) : undefined;
      const { title } = chatLabel(thread, earliestOwnerMessage(state.messages[thread.id]), linkedTask);
      if (!matchesQuery(title, thread.title, linkedTask?.key, linkedTask?.title)) continue;
      const ChatIcon = thread.taskId ? SquareKanban : MessageSquare;
      out.push({
        id: `chat:${thread.id}`,
        section: "Open tabs & chats",
        label: title,
        subtitle: thread.kind === "role_main" ? "Main thread" : thread.taskId ? "Task chat" : "Chat",
        badge: "Chat",
        icon: <ChatIcon size={14} className="shrink-0 text-fg-3" />,
        dataAttr: { "data-split-picker-option": `chat:${thread.id}` },
        run: () => {
          state.fulfillSplitPicker(group.id, side, { kind: "chat", threadId: thread.id });
        },
      });
    }

    // Web Apps (excluding anchor itself)
    const apps = sortWebApps(state.webApps).filter((a) => `app:${a.id}` !== anchorKey);
    for (const app of apps) {
      const host = urlHost(app.url);
      if (!matchesQuery(app.name, host, app.url)) continue;
      out.push({
        id: `app:${app.id}`,
        section: "Web apps",
        label: app.name,
        subtitle: host || app.url,
        badge: "App",
        icon: <WebAppIcon app={app} size={14} />,
        dataAttr: { "data-split-picker-option": `app:${app.id}` },
        run: () => {
          state.fulfillSplitPicker(group.id, side, { kind: "app", appId: app.id });
        },
      });
    }

    // Non-URL search fallback goes at the end (or first automatically if nothing else matched)
    if (!directUrlFirst && urlOption) out.push(urlOption);

    return out;
  }, [query, anchorKey, anchorLabel, group.id, side, state.browserTabs, state.threads, state.openChatTabs, state.messages, state.webApps, state.browserPrefs, taskById, busy]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  const safeIdx = options.length > 0 ? Math.min(selectedIdx, options.length - 1) : 0;

  const activateOption = (option: SplitPickerOption | undefined) => {
    if (!option || busy) return;
    void option.run();
  };

  // Group flat options by section while preserving exact global indices for keyboard nav.
  const sections = useMemo(() => {
    const grouped: { title: SplitPickerSection; items: { option: SplitPickerOption; index: number }[] }[] = [];
    for (let i = 0; i < options.length; i++) {
      const option = options[i]!;
      const last = grouped.at(-1);
      if (last && last.title === option.section) last.items.push({ option, index: i });
      else grouped.push({ title: option.section, items: [{ option, index: i }] });
    }
    return grouped;
  }, [options]);

  return (
    <div
      data-split-picker-pane={group.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas"
    >
      <header data-drag-region className="flex h-[40px] shrink-0 items-center justify-between gap-2 border-b border-line bg-rail px-3">
        <div className="flex min-w-0 items-center gap-2">
          {side === "left" && <SidebarDrawerTrigger />}
          <Columns2 size={13} className="shrink-0 text-info" />
          <span className="min-w-0 truncate text-[13px] font-semibold text-fg">
            Open in split view
          </span>
        </div>
        <button
          type="button"
          data-no-drag
          data-split-picker-close
          title="Cancel split view (Esc)"
          aria-label="Cancel split view"
          onClick={(e) => { e.stopPropagation(); state.closeSplitPane(group.id, side); }}
          className="no-drag icon-btn size-6 text-fg-3 hover:text-fg"
        >
          <X size={13} />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-5 py-6">
        <div className="flex w-full max-w-[460px] flex-col gap-4">
          <div className="flex flex-col gap-1">
            <h3 className="text-[14px] font-semibold text-fg">
              Choose what to open beside <span className="text-info">{anchorLabel}</span>
            </h3>
            <p className="text-xs text-fg-3">
              Pick any open tab, chat, or web app — or type a URL to open a new page here.
            </p>
          </div>

          <div className="field relative flex h-9 items-center gap-2 px-2.5 focus-within:border-info/60">
            <Search size={14} className="shrink-0 text-fg-3" />
            <input
              ref={inputRef}
              autoFocus
              type="text"
              spellCheck={false}
              data-split-picker-input
              aria-label="Search tabs, chats, apps, or type a URL"
              placeholder="Search tabs, chats, apps, or type a URL…"
              value={query}
              disabled={busy}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  state.closeSplitPane(group.id, side);
                } else if (e.key === "ArrowDown" && options.length > 0) {
                  e.preventDefault();
                  setSelectedIdx((i) => (i + 1) % options.length);
                } else if (e.key === "ArrowUp" && options.length > 0) {
                  e.preventDefault();
                  setSelectedIdx((i) => (i - 1 + options.length) % options.length);
                } else if (e.key === "Enter" && options.length > 0) {
                  e.preventDefault();
                  activateOption(options[safeIdx]);
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3"
            />
            {busy && <Spinner size={12} className="shrink-0" />}
            {query && !busy && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => { setQuery(""); inputRef.current?.focus(); }}
                className="icon-btn size-5 shrink-0 text-fg-3 hover:text-fg"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div ref={listRef} role="listbox" aria-label="Split view targets" className="flex flex-col gap-3">
            {sections.map((section) => (
              <div key={section.title} className="flex flex-col gap-0.5">
                <span className="px-2 pb-1 text-[10.5px] font-semibold tracking-[0.03em] text-fg-3 uppercase">
                  {section.title}
                </span>
                {section.items.map(({ option, index }) => {
                  const active = index === safeIdx;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      disabled={busy}
                      {...option.dataAttr}
                      onMouseEnter={() => setSelectedIdx(index)}
                      onClick={() => activateOption(option)}
                      className={cx(
                        "flex h-[38px] w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left transition-colors",
                        active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                      )}
                    >
                      <span className="grid size-6 shrink-0 place-items-center rounded-[6px] border border-line bg-surface">
                        {option.icon}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[13px] font-medium leading-[17px] text-fg">{option.label}</span>
                        {option.subtitle && (
                          <span className="truncate text-[11px] leading-[14px] text-fg-3">{option.subtitle}</span>
                        )}
                      </span>
                      {option.badge && (
                        <span className="shrink-0 rounded-[5px] border border-line bg-surface px-1.5 py-0.5 text-[10px] font-medium text-fg-3">
                          {option.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-3 text-[11px] text-fg-3">
            <span>↑↓ Navigate · ↵ Open · Esc Cancel</span>
            <span>Right-click any link → Open Link in Split Tab</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Render one non-Studio pane inside a split layout. */
export function SplitPaneBody({
  group,
  side,
  pane,
  isActive,
}: {
  group: SplitGroup;
  side: SplitSide;
  pane: SplitPaneTarget;
  isActive: boolean;
}): ReactNode {
  const actions = <SplitPaneActions groupId={group.id} side={side} isPlace={isPlacePane(pane)} showSwap={side === "right"} />;
  if (pane.kind === "picker") {
    return <SplitPickerPane group={group} side={side} />;
  }
  if (pane.kind === "tab") {
    return <BrowserTabPane tabId={pane.tabId} splitSide={side} isActiveSplitPane={isActive} splitActions={actions} />;
  }
  if (pane.kind === "app") {
    return <WebAppTabPane appId={pane.appId} splitSide={side} isActiveSplitPane={isActive} splitActions={actions} />;
  }
  if (pane.kind === "chat" || pane.kind === "draft") {
    return <ChatSplitPane group={group} side={side} pane={pane} isActive={isActive} />;
  }
  return null;
}

/** Auto-hide persistent sidebar on narrow laptops (e.g. 1280px Air) while viewing a Split Tab, restoring it on exit. */
export function useAutoHideSidebarForSplit(active: boolean): void {
  const popoutTarget = useHelmStore((s) => s.popoutTarget);
  const setSidebarAutoHiddenForAsk = useHelmStore((s) => s.setSidebarAutoHiddenForAsk);
  const sidebarCollapsed = useSidebarPrefs((s) => s.collapsed);

  useEffect(() => {
    if (!active || popoutTarget || typeof window === "undefined") {
      setSidebarAutoHiddenForAsk(false);
      return;
    }
    const sync = () => {
      if (useSidebarPrefs.getState().collapsed) {
        setSidebarAutoHiddenForAsk(false);
        return;
      }
      setSidebarAutoHiddenForAsk(shouldAutoHideSidebarForSplit(window.innerWidth));
    };
    sync();
    window.addEventListener("resize", sync);
    return () => {
      window.removeEventListener("resize", sync);
      useHelmStore.getState().setSidebarAutoHiddenForAsk(false);
    };
  }, [active, popoutTarget, sidebarCollapsed, setSidebarAutoHiddenForAsk]);
}

/**
 * First-class side-by-side Split Stage for any compatible pair:
 * Browser | Chat, Chat | Chat, Browser | Browser, Web App | Chat, Web App | Browser.
 * (Studio App splits render in-place inside `StudioWorkspace` using `SplitPeerWrapper` so editor state never unmounts.)
 */
export function SplitStage({ group }: { group: SplitGroup }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const { focusSplitSide, setSplitGroupRatio } = useHelmStore(useShallow((s) => ({
    focusSplitSide: s.focusSplitSide,
    setSplitGroupRatio: s.setSplitGroupRatio,
  })));
  useAutoHideSidebarForSplit(true);

  const leftActive = group.activeSide === "left";
  const rightActive = group.activeSide === "right";
  const leftBasis = `${(group.ratio * 100).toFixed(2)}%`;
  const rightBasis = `${((1 - group.ratio) * 100).toFixed(2)}%`;

  return (
    <div
      ref={containerRef}
      data-split-stage={group.id}
      className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden bg-canvas"
    >
      <section
        key={splitPaneKey(group.left)}
        data-split-pane="left"
        data-split-pane-key={splitPaneKey(group.left)}
        data-split-active={leftActive ? "true" : undefined}
        style={{ flexBasis: leftBasis }}
        onMouseDownCapture={() => { if (!leftActive) focusSplitSide(group.id, "left"); }}
        className={cx(
          "relative flex min-h-0 min-w-[260px] flex-1 flex-col overflow-hidden",
          leftActive && "shadow-[inset_0_2px_0_var(--c-info)]",
        )}
      >
        <SplitPaneBody group={group} side="left" pane={group.left} isActive={leftActive} />
      </section>

      <SplitDivider
        containerRef={containerRef}
        ratio={group.ratio}
        onChangeRatio={(next) => setSplitGroupRatio(group.id, next)}
      />

      <section
        key={splitPaneKey(group.right)}
        data-split-pane="right"
        data-split-pane-key={splitPaneKey(group.right)}
        data-split-active={rightActive ? "true" : undefined}
        style={{ flexBasis: rightBasis }}
        onMouseDownCapture={() => { if (!rightActive) focusSplitSide(group.id, "right"); }}
        className={cx(
          "relative flex min-h-0 min-w-[260px] flex-1 flex-col overflow-hidden",
          rightActive && "shadow-[inset_0_2px_0_var(--c-info)]",
        )}
      >
        <SplitPaneBody group={group} side="right" pane={group.right} isActive={rightActive} />
      </section>
    </div>
  );
}
