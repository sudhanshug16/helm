import { useEffect, useRef, useState } from "react";
import { ArrowUp, Check, FileText, MessageCircle, RotateCcw, TriangleAlert, X } from "lucide-react";
import { type AppDoc, type PageId, studioAskPage, studioAttachedIds, type StudioAskTurn } from "@helm/protocol";
import { cx, Spinner } from "../../components/ui";
import { CopyDebugLinkButton } from "../../components/CopyDebugLinkButton";
import { type Anchor, anchorKey, attachmentTarget, type Ask, pageChat, working } from "./ask";
import { componentTitle } from "./model";
import { catalogIcon, catalogLabel } from "./InsertPalette";

function TurnStatus({ turn }: { turn: StudioAskTurn }) {
  if (working(turn)) return <span className="inline-flex items-center gap-1.5 text-info"><Spinner size={11} />{turn.status === "running" ? "Working" : "Queued"}</span>;
  if (turn.status === "failed") return <span className="inline-flex items-center gap-1 text-bad"><TriangleAlert size={12} />Failed</span>;
  return <span className="inline-flex items-center gap-1 text-ok"><Check size={12} />Applied{turn.revision && ` · r${turn.revision}`}</span>;
}

export function ChatToggle({ chat, open, onClick }: { chat: ReturnType<typeof pageChat>; open: boolean; onClick(): void }) {
  const active = chat.turns.find(working) ?? chat.turns.at(-1);
  return <button type="button" className={cx("btn h-7 gap-1.5 px-2 text-xs", open ? "bg-active" : "btn-ghost")}
    aria-label="Chat" aria-expanded={open} onClick={onClick}>
    <MessageCircle size={14} />Chat
    {chat.sending ? <Spinner size={12} /> : chat.failed ? <span className="text-bad">Send failed</span>
      : active && working(active) ? <TurnStatus turn={active} />
      : chat.drafts.length ? <span className="text-fg-2">Unsent</span>
      : active && !open ? <TurnStatus turn={active} /> : null}
  </button>;
}

function Attachment({ doc, anchor, onClear }: { doc: AppDoc; anchor: Anchor; onClear?(): void }) {
  const component = anchor.kind === "component" && doc.components[anchor.componentId];
  const Icon = component ? catalogIcon(component) : FileText;
  const label = anchor.kind === "component" ? component ? componentTitle(doc, anchor.componentId) : "Removed component"
    : anchor.kind === "page" ? doc.pages[anchor.pageId]?.name ?? "Removed page" : doc.name;
  return <span data-chat-context={anchorKey(anchor)} className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-info-soft px-2 py-1 text-xs font-medium text-info">
    <Icon size={12} className="shrink-0" aria-hidden /><span className="truncate" title={label}>{label}</span>
    {onClear && <button type="button" aria-label="Remove component context" title={`Remove ${label}`} className="shrink-0 rounded p-0.5 hover:bg-hover" onClick={onClear}><X size={12} /></button>}
  </span>;
}

function examples(doc: AppDoc, anchor: Anchor) {
  if (anchor.kind === "page") return ["Add a table and search", "Add an introduction"];
  if (anchor.kind !== "component") return [];
  const c = doc.components[anchor.componentId];
  if (c?.type === "table") return c.query ? ["Sort newest first", "Add a status column"] : ["Show delivered and undelivered orders"];
  if (c?.type === "filters") return ["Search by name", "Filter by date"];
  if (c?.type === "widget" && c.kind === "markdown") return ["Make it a short heading"];
  if (c?.type === "widget" && c.kind === "map") return ["Show pins for each location", "Connect the pins with a route"];
  return [];
}

export function Builder({ doc, target: anchor, ask, onOpen, onSent, publishMessage, pageId = studioAskPage(doc, anchor) ?? doc.homePageId }: {
  publishMessage?: string;
  doc: AppDoc; pageId?: PageId; target: Anchor; ask: Ask; onOpen(target: Anchor): void; onSent?(anchor: Anchor): void;
}) {
  const key = anchorKey(anchor);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLOListElement>(null);
  const component = anchor.kind === "component" ? doc.components[anchor.componentId] : undefined;
  const ids = studioAttachedIds(anchor);
  const noun = ids.length > 1 ? "these components" : component ? `this ${catalogLabel(component).toLowerCase()}` : "this page";
  const { turns, failed, drafts } = pageChat(doc, pageId, ask);
  const last = turns.at(-1);
  const canTarget = (target: Anchor) => studioAskPage(doc, target) === pageId && studioAttachedIds(target).every((id) => doc.pages[pageId]?.components.includes(id));
  const draft = ask.drafts[key];
  const [publish, setPublish] = useState(!!publishMessage || (!draft?.prompt && !!draft?.publish));
  const [resolved, setResolved] = useState(false);
  const help = publish && !resolved ? publishMessage : undefined;
  const choices = help?.startsWith("Several MCP servers match.") ? help.split(/(?:Matches|Available servers) include /)[1] : undefined;
  const slot = publish ? "publish" : "prompt";
  const text = draft?.[slot] ?? "";
  const write = (value: string) => ask.write(anchor, value, slot);
  const submit = async () => {
    if (await ask.send(anchor, text, false, slot)) {
      setResolved(true);
      if (!publish) onSent?.(anchor);
    }
  };
  useEffect(() => {
    setPublish(!!publishMessage || (!draft?.prompt && !!draft?.publish));
    setResolved(false);
  }, [key, publishMessage]);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [last?.id, last?.status, failed]);

  return <aside aria-label="Page chat" data-studio-builder
    className="flex min-h-0 min-w-0 flex-col overflow-y-auto rounded-xl border border-line bg-raised text-fg shadow-card"
    onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") input.current?.blur(); }}>
    <header className="flex h-[41px] shrink-0 items-center gap-2 border-b border-line px-3">
      <MessageCircle size={14} className="shrink-0 text-fg-2" />
      <h3 className="shrink-0 text-[13px] font-semibold" aria-label="Chat">Chat</h3>
      <span className="truncate text-xs text-fg-3">{doc.pages[pageId]?.name}</span>
      {last && <span className="ml-auto shrink-0 text-xs"><TurnStatus turn={turns.find(working) ?? last} /></span>}
      <CopyDebugLinkButton className={last ? "-mr-1.5" : "-mr-1.5 ml-auto"}
        target={{ kind: "studio", appId: doc.id, pageId, ...((turns.find(working) ?? last) ? { turnId: (turns.find(working) ?? last)!.id } : {}) }} />
    </header>
    {ask.syncError && <p role="alert" className="m-2 rounded-lg bg-warn-soft p-2 text-xs text-fg-2">
      Couldn’t refresh chat. {ask.syncError} <button type="button" className="font-medium underline" onClick={() => void ask.refresh()}>Retry</button>
    </p>}
    <ol ref={log} aria-label="Conversation" aria-live="polite"
      className="selectable flex min-h-12 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-2 text-[13px] leading-5 wrap-anywhere">
      {!last && <li className="text-fg-2">Click components above to attach them, or ask about the whole page.</li>}
      {turns.map((turn) => <li key={turn.id} className="flex flex-col gap-2">
        <div className="ml-6 flex min-w-0 flex-col items-start gap-1.5 self-end rounded-xl rounded-br-sm bg-active px-3 py-2">
          {turn.anchor.kind === "app" && <Attachment doc={doc} anchor={turn.anchor} />}
          {turn.anchor.kind === "component" && <div className="flex flex-wrap gap-1">
            {studioAttachedIds(turn.anchor).map((componentId) => <Attachment key={componentId} doc={doc} anchor={{ kind: "component", componentId }} />)}
          </div>}
          <p className="whitespace-pre-wrap">{turn.prompt}</p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <TurnStatus turn={turn} />
          <time dateTime={turn.createdAt} className="text-fg-3">{new Date(turn.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
        </div>
        {turn.summary && <p className="whitespace-pre-wrap">{turn.summary}</p>}
        {working(turn) && <p className="text-xs text-fg-2">You can close chat and keep working.</p>}
        {turn.status === "failed" && <>
          <p className="text-fg-2">{turn.error || "The draft couldn’t be updated."}</p>
          {canTarget(turn.anchor) && <div className="flex gap-1">
            <button type="button" className="btn h-6 px-2 text-xs" disabled={!!ask.sending} onClick={() => void ask.send(turn.anchor, turn.prompt, true)}><RotateCcw size={11} />Retry</button>
            {!text && !ask.drafts[anchorKey(turn.anchor)]?.prompt && <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => {
              onOpen(turn.anchor);
              ask.write(turn.anchor, turn.prompt);
              setPublish(false);
              input.current?.focus();
            }}>Edit request</button>}
          </div>}
        </>}
      </li>)}
      {drafts.filter((d) => anchorKey(d.anchor) !== key).map((d) =>
        <li key={anchorKey(d.anchor)} className="text-xs text-fg-2">
          <span className="font-medium">Unsent</span> · {d.prompt || d.publish}
          {canTarget(d.anchor) && <button type="button" className="btn btn-ghost ml-1 h-6 px-2 text-xs" onClick={() => onOpen(d.anchor)}>Resume</button>}
        </li>)}
    </ol>
    {failed && <p role="alert" className="mx-3 my-2 rounded-lg bg-bad-soft p-2 text-xs text-bad wrap-anywhere">
      Couldn’t send. {failed.error} {canTarget(failed.anchor) && <button type="button" className="font-medium underline" disabled={!!ask.sending}
        onClick={() => void ask.send(failed.anchor, failed.prompt, failed.prompt !== text || anchorKey(failed.anchor) !== key, slot)}>Retry</button>}
    </p>}
    {help && <div role="note" className="selectable mx-3 mt-3 max-h-28 shrink-0 overflow-y-auto rounded-lg bg-warn-soft px-3 py-2 text-xs text-fg-2 wrap-anywhere">
      <p className="mb-1 font-medium text-fg">{choices ? "Several servers match. Enter the full name or ID of the server to use." : "Publish needs attention"}</p>
      {choices ?? help}
    </div>}
    <form className="flex shrink-0 flex-col gap-1.5 px-2.5 pb-2.5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {(publish ? draft?.prompt : draft?.publish || (publishMessage && !resolved)) &&
        <button type="button" className="self-start text-xs font-medium text-info" onClick={() => { setPublish(!publish); input.current?.focus(); }}>
          {publish ? "Resume unsent request" : "Back to publishing issue"}
        </button>}
      {!help && !last && !text && ids.length === 0 && <div className="flex flex-wrap gap-1.5 @max-[720px]/studio:hidden">
        {examples(doc, anchor).map((s) => <button key={s} type="button" className="rounded-full border border-line px-2 py-0.5 text-xs text-fg-2 hover:bg-field"
          onClick={() => { write(s); input.current?.focus(); }}>{s}</button>)}
      </div>}
      <div className="rounded-xl border border-line-2 bg-field p-2.5 focus-within:border-info">
        {ids.length > 0 && <div className="mb-1.5 flex max-h-16 flex-wrap gap-1 overflow-y-auto">
          {ids.map((componentId) => <Attachment key={componentId} doc={doc} anchor={{ kind: "component", componentId }}
            onClear={() => onOpen(attachmentTarget(pageId, ids.filter((id) => id !== componentId)))} />)}
        </div>}
        <textarea ref={input} rows={2} maxLength={4000} aria-label={`Ask about ${noun}`} placeholder={choices ? "Enter a server name or ID…" : help ? "Describe how to fix this issue…" : last ? "Ask a follow-up…" : `Describe what you want for ${noun}…`}
          className="block w-full resize-none text-[13.5px] leading-5 outline-none placeholder:text-fg-3 focus-visible:outline-none"
          value={text} onChange={(e) => write(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }} />
        <div className="mt-1 flex items-center justify-between gap-1">
          <span className="text-xs text-fg-2">Edits save to the draft automatically.</span>
          <button type="submit" className="grid size-7 shrink-0 place-items-center rounded-full bg-primary text-primary-ink disabled:opacity-35" aria-label="Send request"
            disabled={!text.trim() || !!ask.sending}>{ask.sending ? <Spinner size={13} /> : <ArrowUp size={15} />}</button>
        </div>
      </div>
    </form>
  </aside>;
}
