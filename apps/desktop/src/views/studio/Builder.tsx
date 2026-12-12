import { useEffect, useRef, useState } from "react";
import { ArrowUp, Check, History, MessageCircle, RotateCcw, Sparkles, TriangleAlert, X } from "lucide-react";
import type { AppDoc, StudioAskTurn } from "@helm/protocol";
import { cx, Spinner } from "../../components/ui";
import { type Anchor, anchorKey, type Ask, working } from "./ask";
import { componentTitle, pageOf } from "./model";
import { catalogLabel } from "./InsertPalette";

export type BuilderTarget = Anchor | "history";

function anchorTitle(doc: AppDoc, anchor: Anchor) {
  if (anchor.kind === "app") return doc.name;
  if (anchor.kind === "page") return doc.pages[anchor.pageId]?.name ?? "Removed page";
  if (!doc.components[anchor.componentId]) return "Removed component";
  return componentTitle(doc, anchor.componentId);
}

export function AskDot({ active = false }: { active?: boolean }) {
  return <span aria-hidden className="relative size-2 shrink-0 rounded-full bg-info shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-info)_20%,transparent)]">
    {active && <span className="absolute inset-0 animate-ping rounded-full bg-info motion-reduce:hidden" />}
  </span>;
}

function TurnStatus({ turn }: { turn: StudioAskTurn }) {
  if (working(turn)) return <span className="inline-flex items-center gap-1.5 text-info"><Spinner size={11} />{turn.status === "running" ? "Working" : "Queued"}</span>;
  if (turn.status === "failed") return <span className="inline-flex items-center gap-1 text-bad"><TriangleAlert size={12} />Failed</span>;
  return <span className="inline-flex items-center gap-1 text-ok"><Check size={12} />Applied{turn.revision && ` · r${turn.revision}`}</span>;
}

/** Always reachable in Edit, even after the panel is closed, a page changes or an anchor is removed. */
export function AskActivity({ ask, doc, onOpen }: { ask: Ask; doc: AppDoc; onOpen(target: BuilderTarget): void }) {
  const last = ask.turns.find(working) ?? ask.turns.at(-1);
  const latest = ask.sending ?? ask.failed ?? last ?? Object.values(ask.drafts).at(-1);
  return <div className="flex min-w-0 items-center gap-1">
    {latest && <button type="button" title={latest.prompt} onClick={() => onOpen(latest.anchor)}
      className="inline-flex h-7 min-w-0 gap-1.5 items-center rounded-md px-1.5 text-xs text-fg-2 hover:bg-field">
      <span role="status" className="inline-flex shrink-0 items-center gap-1">
        {ask.sending ? <><Spinner size={11} />Sending</> : ask.failed ? <span className="text-bad">Send failed</span>
          : last ? <TurnStatus turn={last} /> : "Unsent"}
      </span>
      <span className="max-w-44 truncate @max-[760px]/studio:hidden">{anchorTitle(doc, latest.anchor)}</span>
    </button>}
    <button type="button" aria-label="Ask history" onClick={() => onOpen("history")} title={ask.syncError ?? "All Ask conversations"}
      className="btn btn-ghost h-7 px-1.5 text-xs"><History size={13} />
      <span className="@max-[680px]/studio:sr-only">Ask history</span>{ask.syncError && <TriangleAlert size={12} className="text-warn" />}</button>
  </div>;
}

function messages(ask: Ask, anchor: Anchor) {
  const key = anchorKey(anchor);
  return ask.turns.filter((turn) => anchorKey(turn.anchor) === key);
}

function Conversations({ ask, doc, onOpen }: { ask: Ask; doc: AppDoc; onOpen(target: BuilderTarget): void }) {
  const list = new Map<string, Anchor>();
  for (const item of [...ask.turns, ...Object.values(ask.drafts), ask.failed, ask.sending]) {
    if (!item) continue;
    const key = anchorKey(item.anchor);
    list.delete(key);
    list.set(key, item.anchor);
  }
  return <div className="min-h-0 overflow-y-auto p-2">
    {list.size === 0 && <p className="p-3 text-sm text-fg-2">Ask about a page or component to start a conversation.</p>}
    {[...list.entries()].reverse().map(([key, anchor]) => {
      const turns = messages(ask, anchor);
      const last = turns.find(working) ?? turns.at(-1);
      const draft = ask.drafts[key];
      const page = anchor.kind === "component" && pageOf(doc, anchor.componentId);
      return <button type="button" key={key} onClick={() => onOpen(anchor)}
        className="flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left text-xs hover:bg-field">
        <span className="flex w-full items-center gap-2">
          <span className="flex-1 truncate text-[13px] font-medium">{anchorTitle(doc, anchor)}</span>
          {draft && <span className="text-fg-2">Unsent</span>}
          {last && <TurnStatus turn={last} />}
        </span>
        <span className="max-w-full truncate text-fg-2">{page ? doc.pages[page]?.name : anchor.kind} · {draft?.prompt || draft?.publish || last?.prompt}</span>
      </button>;
    })}
    <button type="button" className="btn btn-ghost mt-2 w-full" onClick={() => onOpen({ kind: "app" })}><AskDot /> Ask about this App</button>
  </div>;
}

function examples(doc: AppDoc, anchor: Anchor) {
  if (anchor.kind === "app") return ["Build a weekly report", "Connect my data"];
  if (anchor.kind === "page") return ["Add a table and search", "Add an introduction"];
  const c = doc.components[anchor.componentId];
  if (c?.type === "table") return c.query ? ["Sort newest first", "Add a status column"] : ["Show upcoming sessions"];
  if (c?.type === "filters") return ["Search by name", "Filter by date"];
  if (c?.type === "text") return ["Make it a short heading"];
  if (c?.type === "widget" && c.kind === "map") return ["Show pins for each location", "Connect the pins with a route"];
  return [];
}

function Thread({ doc, anchor, ask, onOpen, publishMessage }: { doc: AppDoc; anchor: Anchor; ask: Ask; onOpen(target: BuilderTarget): void; publishMessage?: string }) {
  const key = anchorKey(anchor);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLOListElement>(null);
  const component = anchor.kind === "component" ? doc.components[anchor.componentId] : undefined;
  const missing = anchor.kind === "component" ? !component : anchor.kind === "page" && !doc.pages[anchor.pageId];
  const noun = component ? catalogLabel(component).toLowerCase() : anchor.kind === "app" ? "App" : anchor.kind;
  const turns = messages(ask, anchor);
  const last = turns.at(-1);
  const failed = ask.failed && anchorKey(ask.failed.anchor) === key ? ask.failed : undefined;
  const draft = ask.drafts[key];
  const [publish, setPublish] = useState(!!publishMessage || (!draft?.prompt && !!draft?.publish));
  const [resolved, setResolved] = useState(false);
  const help = publish && !resolved ? publishMessage : undefined;
  const choices = help?.startsWith("Several MCP servers match.") ? help.split(/(?:Matches|Available servers) include /)[1] : undefined;
  const slot = publish ? "publish" : "prompt";
  const text = draft?.[slot] ?? "";
  const write = (value: string) => ask.write(anchor, value, slot);
  const submit = async () => {
    if (!missing && await ask.send(anchor, text, false, slot)) setResolved(true);
  };
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [last?.id, last?.status, failed]);

  return <>
    {turns.length > 0 && <ol ref={log} aria-label="Conversation" aria-live="polite"
      className="selectable flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3.5 py-3 text-[13px] leading-5 wrap-anywhere">
      {turns.map((turn) => <li key={turn.id} className="flex flex-col gap-2">
        <p className="ml-6 self-end rounded-xl rounded-br-sm bg-active px-3 py-2 whitespace-pre-wrap">{turn.prompt}</p>
        <div className="flex items-center gap-2 text-xs">
          <TurnStatus turn={turn} />
          <time dateTime={turn.createdAt} className="text-fg-3">{new Date(turn.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
        </div>
        {turn.summary && <p className="whitespace-pre-wrap">{turn.summary}</p>}
        {working(turn) && <p className="text-xs text-fg-2">You can close Ask and keep working.</p>}
        {turn.status === "failed" && <>
          <p className="text-fg-2">{turn.error || "The draft couldn’t be updated."}</p>
          {!missing && <div className="flex gap-1">
            <button type="button" className="btn h-6 px-2 text-xs" disabled={!!ask.sending} onClick={() => void ask.send(anchor, turn.prompt, true)}><RotateCcw size={11} />Retry</button>
            {!text && <button type="button" className="btn btn-ghost h-6 px-2 text-xs" onClick={() => { write(turn.prompt); input.current?.focus(); }}>Edit request</button>}
          </div>}
        </>}
      </li>)}
    </ol>}
    {failed && <p role="alert" className="mx-3 my-2 rounded-lg bg-bad-soft p-2 text-xs text-bad wrap-anywhere">
      Couldn’t send. {failed.error} <button type="button" className="font-medium underline" disabled={!!ask.sending} onClick={() => void ask.send(anchor, failed.prompt, failed.prompt !== text, slot)}>Retry</button>
    </p>}
    {help && <div role="note" className="selectable mx-3 mt-3 max-h-28 shrink-0 overflow-y-auto rounded-lg bg-warn-soft px-3 py-2 text-xs text-fg-2 wrap-anywhere">
      <p className="mb-1 font-medium text-fg">{choices ? "Several servers match. Enter the full name or ID of the server to use." : "Publish needs attention"}</p>
      {choices ?? help}
    </div>}
    {missing ? <div className="p-3 text-sm text-fg-2">
      This {noun} was removed. You can still read this conversation.
      {text && <p className="selectable my-2 whitespace-pre-wrap wrap-anywhere">{text}</p>}
      <button type="button" className="btn mt-2" onClick={() => onOpen({ kind: "app" })}>Ask about this App</button>
    </div> : <form className="flex shrink-0 flex-col gap-2 p-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {(publish ? draft?.prompt : draft?.publish || (publishMessage && !resolved)) &&
        <button type="button" className="self-start text-xs font-medium text-info" onClick={() => { setPublish(!publish); input.current?.focus(); }}>
          {publish ? "Resume unsent request" : "Back to publishing issue"}
        </button>}
      {!help && !last && !text && <div className="flex flex-wrap gap-1.5">
        {examples(doc, anchor).map((s) => <button key={s} type="button" className="rounded-full border border-line px-2 py-0.5 text-xs text-fg-2 hover:bg-field"
          onClick={() => { write(s); input.current?.focus(); }}>{s}</button>)}
      </div>}
      <div className="rounded-xl border border-line-2 bg-field p-2.5 focus-within:border-info">
        <textarea ref={input} rows={3} maxLength={4000} aria-label={`Ask about this ${noun}`} placeholder={choices ? "Enter a server name or ID…" : help ? "Describe how to fix this issue…" : last ? "Ask a follow-up…" : `Describe what you want for this ${noun}…`}
          className="block w-full resize-none text-[13.5px] leading-5 outline-none placeholder:text-fg-3 focus-visible:outline-none"
          value={text} onChange={(e) => write(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }} />
        <div className="mt-1 flex items-center justify-between gap-1">
          <span className="text-xs text-fg-2">Changes save to the draft automatically.</span>
          <button type="submit" className="grid size-7 shrink-0 place-items-center rounded-full bg-primary text-primary-ink disabled:opacity-35" aria-label="Send request"
            disabled={!text.trim() || !!ask.sending}>{ask.sending ? <Spinner size={13} /> : <ArrowUp size={15} />}</button>
        </div>
      </div>
      <span className="text-2xs leading-4 text-fg-2">Ask sees the design and available fields. It never receives live rows.</span>
    </form>}
  </>;
}

export function Builder({ doc, target, ask, onOpen, onClose, publishMessage }: {
  publishMessage?: string;
  doc: AppDoc; target: BuilderTarget; ask: Ask; onOpen(target: BuilderTarget): void; onClose(): void;
}) {
  const title = target === "history" ? "Ask history" : `Ask · ${anchorTitle(doc, target)}`;
  return <aside role="dialog" aria-label={title} data-studio-builder
    className={cx("flex min-h-0 w-[344px] shrink-0 flex-col overflow-y-auto rounded-xl border border-line-2 bg-raised text-fg shadow-card",
      "@max-[1040px]/studio:absolute @max-[1040px]/studio:right-3 @max-[1040px]/studio:bottom-3 @max-[1040px]/studio:z-40 @max-[1040px]/studio:max-h-[72%] @max-[1040px]/studio:shadow-pop",
      "@max-[600px]/studio:inset-x-2 @max-[600px]/studio:w-auto")}
    onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") onClose(); }}>
    <header className="flex shrink-0 items-center gap-2 border-b border-line py-2 pr-2 pl-3">
      <Sparkles size={14} className="shrink-0 text-info" /><h3 className="flex-1 truncate text-[13px] font-semibold" title={title}>{title}</h3>
      {target !== "history" && <button type="button" className="icon-btn" aria-label="All conversations" title="Ask history" onClick={() => onOpen("history")}><MessageCircle size={14} /></button>}
      <button type="button" className="icon-btn" aria-label="Close Ask" onClick={onClose}><X size={14} /></button>
    </header>
    {ask.syncError && <p role="alert" className="m-2 rounded-lg bg-warn-soft p-2 text-xs text-fg-2">
      Couldn’t refresh Ask. {ask.syncError} <button type="button" className="font-medium underline" onClick={() => void ask.refresh()}>Retry</button>
    </p>}
    {target === "history" ? <Conversations ask={ask} doc={doc} onOpen={onOpen} />
      : <Thread key={`${anchorKey(target)}:${!!publishMessage}`} publishMessage={publishMessage} doc={doc} anchor={target} ask={ask} onOpen={onOpen} />}
  </aside>;
}
