import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Globe, Link2, X } from "lucide-react";
import { runOnOf, type AgentRole, type Attachment, type MessageDelivery, type MessageId, type PodBrowserTab, type PodId, type RunOn, type TaskId, type ThreadId, type ThreadMessage, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { movePendingAttachments, useBlockStrayFileDrops, useFileDrop } from "../lib/attachments";
import { pulseCitationHighlight } from "../lib/citation-highlight";
import { addQuoteDraft, moveQuoteDrafts, type MessageCitation } from "../lib/composer-quotes";
import { chatPaneForTyping, clickFocusesComposer } from "../lib/chat-focus";
import { formatMessageWithTabContext, sortTabs, tabContextLabel, urlHost } from "../lib/browser";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { clearSendId, moveDraft, sendIdFor } from "../lib/drafts";
import { uploadWhenLive } from "../lib/when-live";
import { applyEvent, useHelmStore } from "../store/useHelmStore";
import { ActiveRunBar, selectActiveT3Watches, selectLiveRun, selectRunningCommands } from "./ActiveRunBar";
import { DropOverlay } from "./Attachments";
import { BackgroundWork, selectActiveHandoffs } from "./BackgroundWork";
import type { ActiveCitationEdit } from "./ComposerQuotes";
import { ModelSwitcher } from "./ModelSwitcher";
import { useNewChatLine } from "./NewChatLine";
import { RunOnPicker } from "./RunOnPicker";
import { selectThreadSecretRequests } from "./SecretRequestCard";
import { ThreadMessages } from "./ThreadMessages";
import { Composer, cx, useDismiss, type ComposerSeed } from "./ui";

/** The tab a message references, if any. */
export type TabContextChoice = number | undefined;

/**
 * Where a chat's unsent text is kept. By thread whenever there is one, so every surface showing that thread
 * (Board task sheet, Chat) shares the draft; before that, by the surface's own `composerKey`.
 */
export function composerDraftKey(threadId?: ThreadId, composerKey?: string): string | undefined {
  return threadId ? `composer:thread:${threadId}` : composerKey ? `composer:${composerKey}` : undefined;
}

/** Resolve the attached tab (and its Web App) from a chip choice. */
export function resolveTabContext(choice: TabContextChoice, tabs: readonly PodBrowserTab[], apps: readonly WebApp[]) {
  const tab = choice === undefined ? undefined : tabs.find((item) => item.tabId === choice);
  const app = tab?.appId ? apps.find((item) => item.id === tab.appId) : undefined;
  return { tab, app };
}

/** Composer chip: shows the attached tab, `×` detaches, clicking picks an open tab. */
export function TabContextChip({ choice, onChange }: {
  choice: TabContextChoice; onChange: (choice: TabContextChoice) => void;
}) {
  const { browserTabs, webApps } = useHelmStore(useShallow((state) => ({ browserTabs: state.browserTabs, webApps: state.webApps })));
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const { tab, app } = resolveTabContext(choice, browserTabs, webApps);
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
      {tab && <button type="button" aria-label="Detach tab" title="Detach tab" onClick={() => onChange(undefined)} className="grid h-full place-items-center pr-1 pl-0.5 hover:text-fg">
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
      {tab && <button type="button" onClick={() => { onChange(undefined); setOpen(false); }}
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
  /** The computer chosen for the chat this message starts. */
  pinnedPodId?: PodId;
  /** Where the chat this message starts runs (`only`: waits for it; else tries it first). */
  runOn?: RunOn;
};

/**
 * Helm's one chat body, shared by every chat surface (Chat and the Board task sheet): the unified {@link ThreadMessages} transcript (or an empty state before a thread exists), then
 * background work, the active run bar and the Composer with the same toolbar everywhere — tab context
 * chip, model switcher, Follow-up, attachments (also pasted, or dropped anywhere on the pane), dictation and Send / Steer. Callers own only their header and chrome.
 */
export function ChatPane({
  threadId, taskId, role, running = false, archived = false, placeholder = "Message Helm…", autoFocus = false, seed, emptyState,
  onFork, focusMessageId, docked = false, transcriptKey, body, send, composerKey, composerDataAttrs,
  hideRoutineTools, readOnlyBar, centeredWelcome = false, belowWelcome,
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
  /** Shown when there's no thread yet, or the thread has no messages. */
  emptyState?: ReactNode;
  onFork?: (message: ThreadMessage) => Promise<unknown>;
  focusMessageId?: ThreadMessage["id"];
  /** A pinned header sits right above the transcript: extra top room + a soft top fade. */
  docked?: boolean;
  /** Changing it remounts the transcript (pinned to the bottom, following the reply). */
  transcriptKey?: string;
  /** Replaces the transcript region (e.g. the task sheet's Activity pane) while keeping the composer. */
  body?: ReactNode;
  /** Deliver a message; `content` already carries any attached tab context. `false`: it wasn’t sent and stays in the field. */
  send: (content: string, opts: ChatPaneSendOptions) => Promise<unknown>;
  /** Remounts the composer — and resets the attached tab — when the conversation changes. Also keys its draft until there is a thread. */
  composerKey?: string;
  composerDataAttrs?: Record<string, string | undefined>;
  /** Hide routine completed tool-call groups in the transcript while keeping active, failed, and waiting items visible. */
  hideRoutineTools?: boolean;
  /** Replaces the interactive composer (e.g. for archived threads) while keeping live run status visible when present. */
  readOnlyBar?: ReactNode;
  /** A blank draft: `send` starts a new chat. Center `emptyState` and the real Composer (with a subtle breathing halo) together in the canvas when `!threadId`. */
  centeredWelcome?: boolean;
  /** Under the Composer of that centered welcome. */
  belowWelcome?: ReactNode;
}) {
  const developerMode = useIsDeveloperMode();
  const { hasTabs, live } = useHelmStore(useShallow((state) => ({ hasTabs: state.browserTabs.length > 0, live: state.mode === "live" })));
  const hasDockedBanner = useHelmStore((state) => Boolean(
    threadId && !readOnlyBar && (
      selectActiveHandoffs(threadId)(state).length > 0
      || Boolean(selectLiveRun(threadId)(state))
      || selectThreadSecretRequests(threadId, taskId)(state).length > 0
      || (developerMode && selectActiveT3Watches(threadId)(state).length > 0)
    ),
  ));
  const commandsRunning = useHelmStore(selectRunningCommands(threadId));
  const [choice, setChoice] = useState<TabContextChoice>(undefined);
  // An attached tab belongs to one conversation: a new one starts over.
  useEffect(() => { setChoice(undefined); }, [composerKey]);
  const currentRunOn = useHelmStore(useShallow((state) => {
    const thread = threadId ? state.threads.find((item) => item.id === threadId) : undefined;
    return thread ? runOnOf(thread) : undefined;
  }));
  const [draftRunOn, setDraftRunOn] = useState<RunOn>();
  useEffect(() => { setDraftRunOn(undefined); }, [composerKey]);
  const runOn = async (next: RunOn | undefined) => {
    if (!threadId) { setDraftRunOn(next); return; }
    const { thread } = await useHelmStore.getState().call("threads.setPod", { threadId, podId: next?.podId ?? null, only: next?.only ?? true });
    useHelmStore.setState((state) => applyEvent(state, { type: "thread.updated", thread }));
  };

  const draftKey = composerDraftKey(threadId, composerKey);
  const [activeCitationEdit, setActiveCitationEdit] = useState<ActiveCitationEdit | null>(null);
  useEffect(() => { setActiveCitationEdit(null); }, [draftKey, composerKey]);
  const latest = useRef({ composerKey, draftKey });
  latest.current = { composerKey, draftKey };

  const deliver = async (text: string, opts?: { delivery?: MessageDelivery; attachments?: Attachment[] }) => {
    const { browserTabs, webApps } = useHelmStore.getState();
    const { tab, app } = resolveTabContext(choice, browserTabs, webApps);
    const content = formatMessageWithTabContext(text, tab, app);
    // Only Follow-up counts as an option. Steer is what a plain send becomes once its own run is going.
    const messageId = sendIdFor(draftKey, "message", [content, opts?.attachments ?? [], opts?.delivery === "followup"]);
    try {
      const sent = await send(content, {
        ...(opts?.delivery ? { delivery: opts.delivery } : {}), ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}), raw: text, messageId,
        ...(!threadId && draftRunOn && { pinnedPodId: draftRunOn.podId, runOn: draftRunOn }),
      });
      clearSendId(draftKey, messageId);
      return sent;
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
  const clearHighlightRef = useRef<(() => void) | undefined>(undefined);
  const clearHighlight = useCallback(() => {
    clearHighlightRef.current?.();
    clearHighlightRef.current = undefined;
  }, []);
  useEffect(() => clearHighlight, [clearHighlight]);

  const jumpToCitation = useCallback((citation: MessageCitation) => {
    if (!citation.messageId) return;
    const node = document.getElementById(citation.messageId);
    if (!node || (pane.current && !pane.current.contains(node))) return;
    clearHighlight();
    clearHighlightRef.current = pulseCitationHighlight({ source: node, citation });
  }, [clearHighlight]);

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
  const { text: status, line } = useNewChatLine(isCenteredWelcome);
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
    : <Composer key={composerKey} draftKey={draftKey} autoFocus={autoFocus} seed={seed} running={running} commandsRunning={commandsRunning} disabled={archived}
      placeholder={placeholder}
      hint={line ?? (hasTabs ? <TabContextChip choice={choice} onChange={setChoice} /> : undefined)}
      actions={<>
        {(threadId || centeredWelcome) && <RunOnPicker value={threadId ? currentRunOn : draftRunOn} onPick={runOn} disabled={archived} />}
        {role && <ModelSwitcher role={role} compact disabled={archived} />}
      </>}
      bannerStack={bannerStack}
      onJumpToCitation={jumpToCitation}
      activeCitationEdit={activeCitationEdit}
      onActiveCitationEditChange={setActiveCitationEdit}
      welcomeHalo={isCenteredWelcome}
      inputRef={composerInput} canDictate={live} uploadFile={uploadWhenLive} attachRef={attachFiles} send={deliver} />;

  return <div ref={pane} data-chat-pane data-chat-readonly={readOnly || undefined} className="relative flex min-h-0 min-w-0 flex-1 flex-col" {...drop.handlers}
    onClick={(event) => { if (clickFocusesComposer(event)) focusComposer(); }}>
    {isCenteredWelcome ? (
      <div data-centered-welcome data-browser-welcome={!!belowWelcome || undefined} className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-3 pt-4 pb-10 sm:px-4">
        <div className="flex w-full max-w-[740px] flex-col items-center">
          {emptyState}
          <div {...composerDataAttrs} data-chat-pane-footer className="-mt-4 w-full shrink-0">
            {composerSlot}
          </div>
          {belowWelcome}
        </div>
      </div>
    ) : <>
      {body ?? (threadId
        ? <ThreadMessages key={transcriptKey ?? threadId} threadId={threadId} onFork={onFork} focusMessageId={focusMessageId} emptyState={emptyState} docked={docked}
          hideRoutineTools={hideRoutineTools} onJumpToCitation={jumpToCitation}
          onQuote={readOnly || !draftKey ? undefined : (quote, sourceAnchor) => {
            const created = addQuoteDraft(draftKey, quote);
            if (created) setActiveCitationEdit({ quoteId: created.id, isNew: true, sourceAnchor });
          }} />
        : <div className="grid min-h-0 flex-1 place-items-center overflow-y-auto">{emptyState}</div>)}
      <div {...composerDataAttrs} data-chat-pane-footer className="shrink-0 px-3 pb-3 sm:px-4">
        <div className="mx-auto flex w-full max-w-[740px] flex-col">
          {composerSlot}
        </div>
      </div>
    </>}
    {isCenteredWelcome && <span role="status" className="sr-only">{status}</span>}
    {drop.dragging && <DropOverlay />}
  </div>;
}
