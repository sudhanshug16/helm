import { useEffect, useRef } from "react";
import { GitBranch, MessageSquare, Paperclip, Wrench } from "lucide-react";
import type { ThreadId, ThreadMessage, ToolCall } from "@helm/protocol";
import { dateTime, shortTime } from "../lib/presentation";
import { markThreadRead, useHelmStore } from "../store/useHelmStore";
import { cx, EmptyState, Initial, Markdown, Pill, RoleAvatar, useAction, type Tone } from "./ui";

export function useThreadRead(id?: ThreadId) {
  const thread = useHelmStore((state) => state.threads.find((item) => item.id === id));
  const load = useHelmStore((state) => state.loadMessages);
  const notify = useHelmStore((state) => state.notify);
  useEffect(() => {
    if (id) void load(id).catch((error: Error) => notify(error.message));
  }, [id, load, notify]);
  useEffect(() => {
    if (id && thread?.unreadCount) void markThreadRead(id).catch((error: Error) => notify(error.message));
  }, [id, thread?.unreadCount, notify]);
}

const toolTone: Record<ToolCall["status"], Tone> = { pending: "quiet", running: "info", succeeded: "ok", failed: "bad", blocked: "warn" };

function ToolCalls({ calls }: { calls: ToolCall[] }) {
  if (!calls.length) return null;
  return <div className="mt-2 flex flex-wrap gap-1">{calls.map((call) =>
    <Pill key={call.id} tone={toolTone[call.status]} title={call.error ?? `${call.tool} · ${call.status}`}>
      <Wrench size={10} /><span className="font-mono">{call.tool}</span>{call.status === "blocked" && " · needs decision"}
    </Pill>)}</div>;
}

/**
 * Thread transcript. `chat` is the roomy agent canvas; `document` is the compact
 * inline form used inside the task inspector. Neither uses chat bubbles for agents.
 */
export function ThreadMessages({ threadId, onFork, focusMessageId, variant = "chat" }: {
  threadId?: ThreadId; focusMessageId?: ThreadMessage["id"]; onFork?: (message: ThreadMessage) => Promise<unknown>; variant?: "chat" | "document";
}) {
  const { roles, threads, messages, streaming } = useHelmStore();
  const messagesForThread = threadId ? messages[threadId] : undefined;
  const pending = Object.entries(streaming).filter(([, item]) => item.threadId === threadId);
  const thread = threads.find((item) => item.id === threadId);
  const agent = roles.find((item) => item.id === thread?.roleId);
  const timeline = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const action = useAction();
  const chat = variant === "chat";
  const content = pending.map(([id, item]) => id + item.text).join("");
  useEffect(() => {
    if (chat && nearBottom.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [chat, threadId, messagesForThread, content]);
  useEffect(() => {
    if (focusMessageId && messagesForThread?.some((message) => message.id === focusMessageId)) {
      document.getElementById(focusMessageId)?.scrollIntoView({ block: "center" });
    }
  }, [focusMessageId, messagesForThread]);
  const items = [...(messagesForThread ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  const list = <div className={cx("flex flex-col", chat ? "mx-auto w-full max-w-[760px] gap-6 px-8 py-8" : "gap-5")}>
    {!items.length && !pending.length && (chat
      ? <EmptyState icon={MessageSquare} title={`Start a conversation${agent ? ` with ${agent.name}` : ""}`}>
        Ask a question, hand off work, or paste context. Replies stream in live.</EmptyState>
      : <p className="text-sm text-fg-3">{threadId ? "No messages yet. Reply below to brief the agent." : "No thread yet. Your first reply creates one and dispatches the owner role."}</p>)}
    {items.map((message) => {
      const isAgent = message.authorType === "agent";
      const role = isAgent ? roles.find((item) => item.id === message.authorId) ?? agent : undefined;
      const owner = message.authorType === "owner" || message.authorType === "team_member";
      return <article key={message.id} id={message.id}
        className={cx("group relative flex gap-3", message.id === focusMessageId && "-mx-3 rounded-lg bg-info-soft px-3 py-2")}>
        {isAgent ? <RoleAvatar slug={role?.slug} /> : <Initial name={message.authorName || "System"} />}
        <div className="min-w-0 flex-1">
          <header className="flex h-6 items-center gap-2">
            <strong className="text-sm font-semibold text-fg">{message.authorName || (message.authorType === "system" ? "Helm" : "Unknown")}</strong>
            {message.authorType === "system" && <Pill>system</Pill>}
            <time className="text-2xs text-fg-3 tnum" title={dateTime(message.createdAt)}>{shortTime(message.createdAt)}</time>
            {onFork && <button className="icon-btn ml-auto size-6 opacity-0 group-hover:opacity-100" type="button" title="Branch a side chat from here"
              aria-label="Branch from this message" disabled={action.busy} onClick={() => void action.run(() => onFork(message))}><GitBranch size={12} /></button>}
          </header>
          <div className={cx(owner && chat && "mt-1 rounded-lg border border-line bg-surface px-3.5 py-2.5")}>
            <Markdown content={message.content} />
          </div>
          <ToolCalls calls={message.toolCalls} />
          {message.attachments.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{message.attachments.map((item) =>
            <Pill key={item.id}><Paperclip size={10} />{item.name}</Pill>)}</div>}
        </div>
      </article>;
    })}
    {pending.map(([id, item]) => <article key={id} aria-live="polite" className="flex gap-3">
      <RoleAvatar slug={agent?.slug} live />
      <div className="min-w-0 flex-1">
        <header className="flex h-6 items-center gap-2"><strong className="text-sm font-semibold text-fg">{agent?.name ?? "Agent"}</strong>
          <span className="flex items-center gap-1 text-2xs text-info"><span className="size-1.5 animate-pulse rounded-full bg-info" />Streaming</span></header>
        <div className="relative">
          <Markdown content={item.text || "…"} />
          <span aria-hidden className="ml-0.5 inline-block h-4 w-[2px] translate-y-0.5 animate-pulse bg-fg-2" />
        </div>
      </div>
    </article>)}
  </div>;

  if (!chat) return list;
  return <div ref={timeline} className="min-h-0 flex-1 overflow-y-auto"
    onScroll={(event) => {
      const node = event.currentTarget;
      nearBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
    }}>{list}</div>;
}
