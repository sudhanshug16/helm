import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Globe, Link2, X } from "lucide-react";
import type { AgentRole, AgentRun, Attachment, MessageDelivery, MessageId, PodBrowserTab, TaskId, ThreadId, ThreadMessage, WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { movePendingAttachments, useBlockStrayFileDrops, useFileDrop, type UploadFile } from "../lib/attachments";
import { addQuoteDraft, moveQuoteDrafts, useQuoteDrafts } from "../lib/composer-quotes";
import { chatPaneForTyping, clickFocusesComposer } from "../lib/chat-focus";
import { formatMessageWithTabContext, sortTabs, tabContextLabel, urlHost } from "../lib/browser";
import { clearSendId, moveDraft, sendIdFor } from "../lib/drafts";
import { runTokenUsage } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";
import { ActiveRunBar, selectActiveT3Watches, selectLiveRun } from "./ActiveRunBar";
import { DropOverlay } from "./Attachments";
import { BackgroundWork } from "./BackgroundWork";
import { useDismiss } from "./BrowserTabMenu";
import { ModelSwitcher } from "./ModelSwitcher";
import { selectThreadSecretRequests } from "./SecretRequestCard";
import { ThreadMessages } from "./ThreadMessages";
import { Composer, cx, type ComposerSeed } from "./ui";

/**
 * Which tab a message references: `undefined` follows the pane's auto-attached tab (if any), `null` is
 * detached, a number pins a picked tab.
 */
export type TabContextChoice = number | null | undefined;

/**
 * Where a chat's unsent text is kept. By thread whenever there is one, so every surface showing that thread
 * (Board task sheet, Chat, ⌘J) shares the draft; before that, by the surface's own `composerKey`.
 */
export function composerDraftKey(threadId?: ThreadId, composerKey?: string): string | undefined {
  return threadId ? `composer:thread:${threadId}` : composerKey ? `composer:${composerKey}` : undefined;
}

/** Resolve the attached tab (and its Web App) from a chip choice. */
export function resolveTabContext(choice: TabContextChoice, fallbackTabId: number | undefined, tabs: readonly PodBrowserTab[], apps: readonly WebApp[]) {
  const id = choice === null ? undefined : choice ?? fallbackTabId;
  const tab = id === undefined ? undefined : tabs.find((item) => item.tabId === id);
  const app = tab?.appId ? apps.find((item) => item.id === tab.appId) : undefined;
  return { tab, app };
}

/** Composer chip: shows the attached tab, `×` detaches, clicking picks any open Web App / Browser tab. */
export function TabContextChip({ choice, onChange, fallbackTabId }: {
  choice: TabContextChoice; onChange: (choice: TabContextChoice) => void; fallbackTabId?: number;
}) {
  const { browserTabs, webApps } = useHelmStore(useShallow((state) => ({ browserTabs: state.browserTabs, webApps: state.webApps })));
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const { tab, app } = resolveTabContext(choice, fallbackTabId, browserTabs, webApps);
  useDismiss(root, open, setOpen);
  if (!browserTabs.length) return null;
  const appFor = (item: PodBrowserTab) => item.appId ? webApps.find((candidate) => candidate.id === item.appId) : undefined;
  return <span ref={root} className="relative inline-flex min-w-0" data-tab-context-chip>
    <span className={cx("inline-flex h-6 min-w-0 items-center rounded-md border text-2xs", tab ? "border-line-2 bg-surface text-fg-2" : "border-dashed border-line text-fg-3")}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} title={tab ? `${tab.title || tab.url}\n${tab.url}` : "Reference an open tab"}
        onClick={() => setOpen((value) => !value)} className="inline-flex min-w-0 items-center gap-1.5 px-1.5 hover:text-fg">
        <Link2 size={11} className="shrink-0" />
        <span className="max-w-[200px] truncate">{tab ? tabContextLabel(tab, app) : "Attach tab"}</span>
      </button>
      {tab && <button type="button" aria-label="Detach tab" title="Detach tab" onClick={() => onChange(null)} className="grid h-full place-items-center pr-1 pl-0.5 hover:text-fg">
        <X size={11} /></button>}
    </span>
    {open && <span role="menu" aria-label="Open tabs"
      className="absolute bottom-[calc(100%+6px)] left-0 z-50 flex w-[260px] flex-col rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in">
      {sortTabs(browserTabs).map((item) => {
        const owner = appFor(item);
        return <button key={item.tabId} role="menuitemradio" aria-checked={tab?.tabId === item.tabId} type="button"
          onClick={() => { onChange(item.tabId); setOpen(false); }}
          className={cx("flex h-8 items-center gap-2 rounded-md px-2 text-left text-xs", tab?.tabId === item.tabId ? "bg-active text-fg" : "text-fg-2 hover:bg-hover")}>
          <Globe size={12} className="shrink-0 text-fg-3" />
          <span className="min-w-0 flex-1 truncate">{owner?.name ?? (item.title || item.url)}</span>
          <span className="max-w-[90px] shrink-0 truncate text-2xs text-fg-3">{urlHost(item.url)}</span>
        </button>;
      })}
      {tab && <button type="button" onClick={() => { onChange(null); setOpen(false); }}
        className="mt-1 flex h-8 items-center gap-2 rounded-md border-t border-line px-2 pt-1 text-left text-xs text-fg-3 hover:text-fg-2">
        <X size={12} /> Don’t reference a tab</button>}
    </span>}
  </span>;
}

export type ChatPaneSendOptions = {
  delivery?: MessageDelivery;
  /** Files uploaded with the message; it may have no text then. */
  attachments?: Attachment[];
  /** The text exactly as typed, before any attached tab context was folded in (e.g. to title a new chat). */
  raw: string;
  /** The message's id: the same when this draft is sent again after a failure. Pass it on to the pod. */
  messageId: MessageId;
};

const uploadFile: UploadFile = (file, signal) => useHelmStore.getState().uploadAttachment(file, signal);

const JUMP_FLASH_CLASSES = ["jump-highlight", "ring-2", "ring-info/50", "bg-info-soft"] as const;
const JUMP_FLASH_MS = 1600;

/** Latest run (finished or running) on `threadId` that carries non-zero token counts. */
export function latestTokenRun(runs: readonly AgentRun[], threadId?: ThreadId): AgentRun | undefined {
  if (!threadId) return undefined;
  let best: AgentRun | undefined;
  let bestTime = "";
  for (const run of runs) {
    if (run.threadId !== threadId) continue;
    if (runTokenUsage(run).total <= 0) continue;
    const time = run.startedAt ?? run.finishedAt ?? "";
    if (!best || time > bestTime || (time === bestTime && run.id > best.id)) {
      best = run;
      bestTime = time;
    }
  }
  return best;
}

/**
 * Helm's one chat body, shared by every chat surface (⌘J Ask Helm, Chat and its pop-out, the Board task
 * sheet): the unified {@link ThreadMessages} transcript (or an empty state before a thread exists), then
 * background work, the active run bar and the Composer with the same toolbar everywhere — tab context
 * chip, model switcher, Follow-up, attachments (also pasted, or dropped anywhere on the pane), dictation and Send / Steer. Callers own only their header and chrome.
 */
export function ChatPane({
  threadId, taskId, role, running = false, archived = false, placeholder = "Message Helm…", autoFocus = false, seed, emptyState,
  onFork, focusMessageId, docked = false, autoAttachTabId, transcriptKey, body, send, composerKey, composerDataAttrs,
  hideRoutineTools, showMinimap, readOnlyBar, centeredWelcome = false,
}: {
  threadId?: ThreadId;
  taskId?: TaskId;
  /** Helm's role: drives the model switcher (omitted → no switcher). */
  role?: AgentRole;
  /** The thread has a non-terminal run: sends steer it (or queue with Follow-up). */
  running?: boolean;
  archived?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  seed?: ComposerSeed;
  /** Shown when there's no thread yet, or the thread has no messages. A function gets whether a tab is attached. */
  emptyState?: ReactNode | ((context: { attached: boolean }) => ReactNode);
  onFork?: (message: ThreadMessage) => Promise<unknown>;
  focusMessageId?: ThreadMessage["id"];
  /** A pinned header sits right above the transcript: extra top room + a soft top fade. */
  docked?: boolean;
  /** Follow this tab by default (⌘J: the tab on screen); without it the pane starts detached ("Attach tab"). */
  autoAttachTabId?: number;
  /** Changing it remounts the transcript (pinned to the bottom, following the reply). */
  transcriptKey?: string;
  /** Replaces the transcript region (e.g. the task sheet's Activity pane) while keeping the composer. */
  body?: ReactNode;
  /** Deliver a message; `content` already carries any attached tab context. */
  send: (content: string, opts: ChatPaneSendOptions) => Promise<unknown>;
  /** Remounts the composer — and resets the attached tab — when the conversation changes. Also keys its draft until there is a thread. */
  composerKey?: string;
  composerDataAttrs?: Record<string, string | undefined>;
  /** Hide routine completed tool-call groups in the transcript while keeping active, failed, and waiting items visible. */
  hideRoutineTools?: boolean;
  /** Whether to show the right-edge timeline minimap on long threads. */
  showMinimap?: boolean;
  /** Replaces the interactive composer (e.g. for archived threads) while keeping live run status visible when present. */
  readOnlyBar?: ReactNode;
  /** Center `emptyState` and the real Composer (with a subtle breathing halo) together in the canvas when `!threadId`. */
  centeredWelcome?: boolean;
}) {
  const { hasTabs } = useHelmStore(useShallow((state) => ({ hasTabs: state.browserTabs.length > 0 })));
  const tokenRun = useHelmStore((state) => latestTokenRun(state.runs, threadId));
  const contextUsage = useMemo(() => tokenRun ? runTokenUsage(tokenRun) : undefined, [tokenRun]);
  const hasDockedBanner = useHelmStore((state) => Boolean(
    threadId && !readOnlyBar && (
      state.threads.some((t) => t.parentThreadId === threadId && t.handoff)
      || Boolean(selectLiveRun(threadId)(state))
      || selectThreadSecretRequests(threadId, taskId)(state).length > 0
      || selectActiveT3Watches(threadId)(state).length > 0
    ),
  ));
  const [choice, setChoice] = useState<TabContextChoice>(undefined);
  // An attached tab belongs to one conversation and one on-screen tab: a new one starts over.
  useEffect(() => { setChoice(undefined); }, [autoAttachTabId, composerKey]);
  const attached = useHelmStore((state) => !!resolveTabContext(choice, autoAttachTabId, state.browserTabs, state.webApps).tab);
  const empty = typeof emptyState === "function" ? emptyState({ attached }) : emptyState;

  const draftKey = composerDraftKey(threadId, composerKey);
  const quotes = useQuoteDrafts(draftKey);
  const latest = useRef({ composerKey, draftKey });
  latest.current = { composerKey, draftKey };

  const deliver = async (text: string, opts?: { delivery?: MessageDelivery; attachments?: Attachment[] }) => {
    const { browserTabs, webApps } = useHelmStore.getState();
    const { tab, app } = resolveTabContext(choice, autoAttachTabId, browserTabs, webApps);
    const content = formatMessageWithTabContext(text, tab, app);
    // Only Follow-up counts as an option. Steer is what a plain send becomes once its own run is going.
    const messageId = sendIdFor(draftKey, "message", [content, opts?.attachments ?? [], opts?.delivery === "followup"]);
    try {
      await send(content, {
        ...(opts?.delivery ? { delivery: opts.delivery } : {}), ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}), raw: text, messageId,
      });
      clearSendId(draftKey, messageId);
    } catch (error) {
      // The thread was created but its first message wasn't sent: the unsent text, quotes and files belong to that thread now.
      const now = latest.current;
      if (!threadId && draftKey && now.draftKey && now.composerKey === composerKey) {
        moveDraft(draftKey, now.draftKey);
        moveQuoteDrafts(draftKey, now.draftKey);
        movePendingAttachments(draftKey, now.draftKey);
      }
      throw error;
    }
  };

  const readOnly = archived || Boolean(readOnlyBar);
  const attachFiles = useRef<((files: File[]) => void) | null>(null);
  const drop = useFileDrop(readOnly ? undefined : (files) => attachFiles.current?.(files));
  useBlockStrayFileDrops();

  const pane = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const flash = useRef<{ node: HTMLElement; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const clearFlash = useCallback(() => {
    if (!flash.current) return;
    clearTimeout(flash.current.timer);
    flash.current.node.classList.remove(...JUMP_FLASH_CLASSES);
    flash.current = undefined;
  }, []);
  useEffect(() => clearFlash, [clearFlash]);

  const jumpToMessage = useCallback((messageId: string) => {
    const node = document.getElementById(messageId);
    if (!node || (pane.current && !pane.current.contains(node))) return;
    node.scrollIntoView?.({ behavior: "smooth", block: "center" });
    clearFlash();
    node.classList.add(...JUMP_FLASH_CLASSES);
    const timer = setTimeout(() => {
      node.classList.remove(...JUMP_FLASH_CLASSES);
      if (flash.current?.node === node) flash.current = undefined;
    }, JUMP_FLASH_MS);
    flash.current = { node, timer };
  }, [clearFlash]);

  const focusComposer = () => {
    const input = composerInput.current;
    if (readOnly || !input || input.disabled || document.activeElement === input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  };
  // Typing anywhere in the chat writes a message. Focus moves during `keydown` and the event goes on, so the
  // browser inserts that first character into the composer itself.
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (pane.current && chatPaneForTyping(event) === pane.current) focusComposer();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [readOnly]);

  const isCenteredWelcome = Boolean(centeredWelcome && !threadId && !body);
  const bannerStack = threadId && !readOnlyBar && hasDockedBanner
    ? <>
      <BackgroundWork parent={threadId} docked />
      <ActiveRunBar threadId={threadId} taskId={taskId} docked />
    </>
    : undefined;

  const composerSlot = readOnlyBar
    ? <>
      {threadId && <BackgroundWork parent={threadId} />}
      {threadId && <ActiveRunBar threadId={threadId} taskId={taskId} />}
      {readOnlyBar}
    </>
    : <Composer key={composerKey} draftKey={draftKey} autoFocus={autoFocus} seed={seed} running={running} disabled={archived}
      placeholder={placeholder}
      hint={hasTabs ? <TabContextChip choice={choice} onChange={setChoice} fallbackTabId={autoAttachTabId} /> : undefined}
      actions={role && <ModelSwitcher role={role} compact disabled={archived} />}
      bannerStack={bannerStack}
      contextUsage={contextUsage}
      onJumpToMessage={jumpToMessage}
      welcomeHalo={isCenteredWelcome}
      inputRef={composerInput} uploadFile={uploadFile} attachRef={attachFiles} send={deliver} />;

  return <div ref={pane} data-chat-pane data-chat-readonly={readOnly || undefined} className="relative flex min-h-0 min-w-0 flex-1 flex-col" {...drop.handlers}
    onClick={(event) => { if (clickFocusesComposer(event)) focusComposer(); }}>
    {isCenteredWelcome ? (
      <div data-centered-welcome className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-3 pt-4 pb-10 sm:px-4">
        <div className="flex w-full max-w-[740px] flex-col items-center">
          {empty}
          <div {...composerDataAttrs} data-chat-pane-footer className="-mt-4 w-full shrink-0">
            {composerSlot}
          </div>
        </div>
      </div>
    ) : <>
      {body ?? (threadId
        ? <ThreadMessages key={transcriptKey ?? threadId} threadId={threadId} onFork={onFork} focusMessageId={focusMessageId} emptyState={empty} docked={docked}
          stagedQuoteCount={quotes.items.length} hideRoutineTools={hideRoutineTools} showMinimap={showMinimap}
          onQuote={readOnly || !draftKey ? undefined : (quote) => { addQuoteDraft(draftKey, quote); focusComposer(); }} />
        : <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">{empty}</div>)}
      <div {...composerDataAttrs} data-chat-pane-footer className="shrink-0 px-3 pb-3 sm:px-4">
        <div className="mx-auto flex w-full max-w-[740px] flex-col">
          {composerSlot}
        </div>
      </div>
    </>}
    {drop.dragging && <DropOverlay />}
  </div>;
}
