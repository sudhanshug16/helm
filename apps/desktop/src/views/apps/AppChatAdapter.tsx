import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, X } from "lucide-react";
import {
  DEFAULT_MAIN_AGENT_ID,
  deterministicId,
  isTerminalRunStatus,
  type AppDoc,
  type ComponentId,
  type PageId,
  type ThreadId,
  type ThreadMessage,
} from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { ChatPane, type ChatPaneSendOptions } from "../../components/ChatPane";
import { selectLiveRun } from "../../components/ActiveRunBar";
import { cx, type ComposerSeed } from "../../components/ui";
import { postMessage } from "../../lib/post-message";
import { applyEvent, useHelmStore } from "../../store/useHelmStore";
import { appPageThreadId, buildAppContextBlock, partKindLabel, partLabel, suggestionsForPart } from "./app-helpers";

/**
 * Single adapter file bridging the App Editor's side chat to Helm's canonical
 * Thread + AgentRun chat surface.
 *
 * Today this wraps `ChatPane` (`ThreadMessages` + `ActiveRunBar` + `Composer`).
 * When `xd/chat-2` lands, swap `<ChatPane ... />` below to `<ChatSurface size="side" ... />`
 * in this one file — no other A6 file imports chat internals directly.
 */

export interface AppChatAdapterProps {
  doc: AppDoc;
  pageId: PageId;
  selectedId?: ComponentId;
  onClearSelected(): void;
  /** Optional prompt to prefill or send right away (e.g. from Apps home "What should it do?" or "Ask Helm to fix it"). */
  initialPrompt?: { text: string; autoSend?: boolean; nonce: number };
  /** Called after an agent run finishes (or updates the app) so the editor reloads the latest version. */
  onAgentFinished?(): void;
  /** Optional override for tests / played-agent verification without a live daemon LLM. */
  customSend?: (input: {
    threadId: ThreadId;
    content: string;
    raw: string;
    componentId?: ComponentId;
  }) => Promise<void>;
}

export function AppChatAdapter({
  doc,
  pageId,
  selectedId,
  onClearSelected,
  initialPrompt,
  onAgentFinished,
  customSend,
}: AppChatAdapterProps) {
  const threadId = useMemo(() => appPageThreadId(doc.id, pageId), [doc.id, pageId]);
  const { threads, runs, roles, defaultRoleId, call, loadMessages, messages } = useHelmStore(
    useShallow((s) => ({
      threads: s.threads,
      runs: s.runs,
      roles: s.roles,
      defaultRoleId: s.defaultRoleId,
      call: s.call,
      loadMessages: s.loadMessages,
      messages: s.messages[threadId],
    })),
  );

  const thread = useMemo(() => threads.find((t) => t.id === threadId), [threads, threadId]);
  const liveRun = useHelmStore(selectLiveRun(threadId));
  const role = useMemo(
    () => roles.find((r) => r.id === (thread?.roleId ?? defaultRoleId ?? DEFAULT_MAIN_AGENT_ID)) ?? roles[0],
    [roles, thread?.roleId, defaultRoleId],
  );

  const [seed, setSeed] = useState<ComposerSeed | undefined>();
  const [sendError, setSendError] = useState<string>();
  const sentNonceRef = useRef<number | undefined>(undefined);
  const prevRunStatusRef = useRef<string | undefined>(undefined);
  const onFinishedRef = useRef(onAgentFinished);
  onFinishedRef.current = onAgentFinished;

  // Load existing history whenever the thread exists on the pod.
  useEffect(() => {
    if (!thread) return;
    void loadMessages(threadId).catch(() => {});
  }, [thread?.id, threadId, loadMessages]);

  // Watch runs on this thread: when a run transitions to terminal (completed), refresh the app doc.
  const latestRun = useMemo(() => {
    const mine = runs.filter((r) => r.threadId === threadId);
    if (!mine.length) return undefined;
    return mine.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.id.localeCompare(a.id))[0];
  }, [runs, threadId]);

  useEffect(() => {
    const status = latestRun?.status;
    const prev = prevRunStatusRef.current;
    prevRunStatusRef.current = status;
    if (prev && !isTerminalRunStatus(prev as never) && status && isTerminalRunStatus(status)) {
      onFinishedRef.current?.();
    }
  }, [latestRun?.status]);

  const send = useCallback(
    async (content: string, opts: ChatPaneSendOptions) => {
      setSendError(undefined);
      const contextBlock = buildAppContextBlock({ doc, pageId, componentId: selectedId });
      const withContext = `${contextBlock}\n${content}`;

      if (customSend) {
        try {
          await customSend({ threadId, content: withContext, raw: opts.raw, componentId: selectedId });
          onFinishedRef.current?.();
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setSendError(msg);
          throw err;
        }
      }

      try {
        // Lazily create (or fetch existing) deterministic thread for this app page.
        if (!useHelmStore.getState().threads.some((t) => t.id === threadId)) {
          const pageName = doc.pages[pageId]?.name ?? "Home";
          const created = await call("threads.create", {
            id: threadId,
            title: `${doc.name} · ${pageName}`,
            kind: "side_chat",
            ...(opts.runOn ? (opts.runOn.only ? { pinnedPodId: opts.runOn.podId } : { firstPodId: opts.runOn.podId }) : {}),
          });
          useHelmStore.setState((s) => applyEvent(s, { type: "thread.created", thread: created.thread }));
        }
        const message = await postMessage(call, {
          threadId,
          content: withContext,
          messageId: opts.messageId,
          ...(opts.delivery ? { delivery: opts.delivery } : {}),
          ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
        });
        useHelmStore.setState((s) => applyEvent(s, { type: "message.created", message }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Couldn't send your message. Try again.";
        setSendError(msg);
        throw err;
      }
    },
    [call, customSend, doc, pageId, selectedId, threadId],
  );

  // Handle initialPrompt (e.g. from Apps home "What should it do?" box or "Ask Helm to fix it").
  useEffect(() => {
    if (!initialPrompt || sentNonceRef.current === initialPrompt.nonce) return;
    sentNonceRef.current = initialPrompt.nonce;
    if (initialPrompt.autoSend) {
      const msgId = `msg_${deterministicId("message", `auto:${threadId}:${initialPrompt.nonce}`).slice(4)}` as ThreadMessage["id"];
      void send(initialPrompt.text, { raw: initialPrompt.text, messageId: msgId }).catch(() => {
        // If auto-send fails (e.g. offline), put the text in the box so nothing is lost.
        setSeed({ text: initialPrompt.text, nonce: initialPrompt.nonce });
      });
    } else {
      setSeed({ text: initialPrompt.text, nonce: initialPrompt.nonce });
    }
  }, [initialPrompt, send, threadId]);

  const selectedComp = selectedId ? doc.components[selectedId] : undefined;
  const suggestions = useMemo(() => suggestionsForPart(doc, pageId, selectedId), [doc, pageId, selectedId]);
  const hasMessages = Boolean(messages && messages.length > 0);

  const pickSuggestion = (text: string) => {
    setSeed({ text, nonce: Date.now() });
  };

  const emptyState = (
    <div className="flex max-w-[300px] flex-col items-start gap-2.5 px-4 py-6 text-left">
      <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
        <Sparkles size={13} className="text-info" />
        <span>Tell Helm what to change</span>
      </div>
      <p className="text-xs leading-relaxed text-fg-3">
        {selectedComp
          ? `Pointing at ${partLabel(selectedComp)}. Say what should change, or pick an idea below.`
          : "Describe what you want on this page, or click any part on the left to point at it."}
      </p>
      <div className="flex w-full flex-col gap-1.5 pt-0.5" data-app-chat-suggestions>
        {suggestions.map((suggestion) => (
          <button
            key={suggestion}
            type="button"
            onClick={() => pickSuggestion(suggestion)}
            className="rounded-lg border border-line bg-field px-2.5 py-1.5 text-left text-xs text-fg-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-fg"
          >
            {suggestion}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-rail" data-app-chat-adapter data-thread-id={threadId}>
      {/* Pointed part chip + quick ideas bar when pointing at a part */}
      {selectedComp && (
        <div
          className="flex flex-col gap-1.5 border-b border-line bg-surface/70 px-3 py-2"
          data-pointed-part={selectedId}
        >
          <div className="flex items-center gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-info/30 bg-info-soft px-2 py-0.5 text-xs font-medium text-fg">
              <span className="size-1.5 shrink-0 rounded-full bg-info" />
              <span className="truncate">{partLabel(selectedComp)}</span>
              <span className="text-2xs font-normal text-fg-3">{partKindLabel(selectedComp)}</span>
            </span>
            <button
              type="button"
              onClick={onClearSelected}
              aria-label="Stop pointing at this part"
              className="icon-btn ml-auto size-6 shrink-0"
            >
              <X size={12} />
            </button>
          </div>
          {hasMessages && (
            <div className="flex flex-wrap gap-1" data-pointed-suggestions>
              {suggestions.slice(0, 3).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => pickSuggestion(s)}
                  className="rounded-md border border-line bg-field px-2 py-0.5 text-2xs text-fg-2 hover:border-line-2 hover:bg-hover hover:text-fg"
                >
                  {s}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {sendError && (
        <div role="alert" className="flex items-center gap-2 border-b border-bad/25 bg-bad-soft px-3 py-2 text-xs text-bad">
          <span className="min-w-0 flex-1">{sendError}</span>
          <button type="button" className="text-xs underline hover:no-underline" onClick={() => setSendError(undefined)}>
            Dismiss
          </button>
        </div>
      )}

      <div className={cx("flex min-h-0 flex-1 flex-col")}>
        <ChatPane
          threadId={thread ? threadId : undefined}
          role={role}
          running={Boolean(liveRun)}
          placeholder={selectedComp ? `Change ${partLabel(selectedComp)}…` : "Say what should change…"}
          seed={seed}
          emptyState={emptyState}
          composerKey={`app:${doc.id}:${pageId}`}
          hideRoutineTools
          send={send}
        />
      </div>
    </div>
  );
}
