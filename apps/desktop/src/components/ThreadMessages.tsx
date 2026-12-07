import { useEffect, useRef } from "react";
import { GitBranch, MessageCircle } from "lucide-react";
import type { ThreadId, ThreadMessage } from "@helm/protocol";
import { dateTime } from "../lib/presentation";
import { markThreadRead, useHelmStore } from "../store/useHelmStore";
import { Empty, Markdown, RoleAvatar, useAction } from "./ui";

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

export function ThreadMessages({ threadId, onFork, focusMessageId, stickToBottom = false }: {
  threadId?: ThreadId; focusMessageId?: ThreadMessage["id"]; onFork?: (message: ThreadMessage) => Promise<unknown>; stickToBottom?: boolean;
}) {
  const { roles, threads, messages, streaming } = useHelmStore();
  const messagesForThread = threadId ? messages[threadId] : undefined;
  const pending = Object.entries(streaming).filter(([, item]) => item.threadId === threadId);
  const thread = threads.find((item) => item.id === threadId);
  const agent = roles.find((item) => item.id === thread?.roleId);
  const timeline = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const action = useAction();
  const content = pending.map(([id, item]) => id + item.text).join("");
  useEffect(() => {
    if (stickToBottom && nearBottom.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [stickToBottom, threadId, messagesForThread, content]);
  useEffect(() => {
    if (focusMessageId && messagesForThread?.some((message) => message.id === focusMessageId)) {
      document.getElementById(focusMessageId)?.scrollIntoView({ block: "center" });
    }
  }, [focusMessageId, messagesForThread]);
  const items = [...(messagesForThread ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  return <div className={`message-list ${stickToBottom ? "message-scroll" : ""}`} ref={timeline}
    onScroll={(event) => {
      const node = event.currentTarget;
      nearBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
    }}>
    {!items.length && !pending.length && (stickToBottom ? <Empty>Start the conversation.</Empty>
      : <p className="thread-empty"><MessageCircle size={15} /> No messages yet.</p>)}
    {items.map((message) => <article key={message.id} id={message.id} className="message" data-author={message.authorType} data-evidence={message.id === focusMessageId}>
      {message.authorType === "agent" ? <RoleAvatar slug={roles.find((role) => role.id === message.authorId)?.slug ?? agent?.slug} />
        : <span className="person-avatar">{message.authorName.charAt(0) || "•"}</span>}
      <div className="message-body"><header><strong>{message.authorName || "System"}</strong><time>{dateTime(message.createdAt)}</time>
        {onFork && <button className="icon-btn message-fork" type="button" title="Branch from this message" aria-label="Branch from this message"
          disabled={action.busy} onClick={() => void action.run(() => onFork(message))}><GitBranch size={14} /></button>}
      </header><Markdown content={message.content} />
        {message.attachments.length > 0 && <div className="message-attachments">{message.attachments.map((item) => <span key={item.id}>{item.name}</span>)}</div>}
      </div>
    </article>)}
    {pending.map(([id, item]) => <article key={id} className="message" data-author="agent" aria-live="polite">
      <RoleAvatar slug={agent?.slug} /><div className="message-body"><header><strong>{agent?.name ?? "Agent"}</strong><span className="tone-accent">Streaming</span></header>
        <Markdown content={item.text} /></div>
    </article>)}
  </div>;
}
