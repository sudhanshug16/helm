import type { ViewContext } from "ardia/ui";
import { NativeSlot, TabRow } from "ardia/widgets";
import { activate, list, navigate } from "ardia/tabs";
import { AtEnd, BEAT, endsEarly, EndedRow, Heavier, MarkFace, useWidth } from "./ended";
import { chatIcon } from "./icons";
import KeepsPress from "./press";
import { helm } from "./store";

type Props = { tabId: string; chat: string };

const DWELL = 130, SOON = 40;
/** Ends the last row's turn as the place where something dragged would go. */
let dropped = () => {};
/** A pointer that rests on a chat is about to open it: load its page now, so the click shows it at once. */
function warm(id: string) {
  const tab = list().find((item: { id: string }) => item.id === id);
  if (!tab || tab.active || !(tab.asleep || tab.discarded || tab.unloaded)) return;
  navigate(id, tab.url).catch((error: unknown) => console.warn("[helm] couldn't load a chat early", String(error)));
}

/** Ardia's own tab row, with Helm's one mark at its end. */
export default function ChatRow(props: Props, cx: ViewContext<Props>) {
  const [hovered, setHovered] = cx.useState(false);
  const turning = cx.useRef<ReturnType<typeof setTimeout> | null>(null);
  const wired = cx.useRef(false);
  /** Whether the pointer is on the row, as far as Ardia told. */
  const over = cx.useRef(false);
  const resting = cx.useRef<ReturnType<typeof setTimeout> | null>(null);
  const away = () => { if (resting.current) clearTimeout(resting.current); resting.current = null; over.current = false; setHovered(false); };
  const current = () => list().find((item: { id: string }) => item.id === props.tabId);
  // Someone types a new name in Ardia's field: the old one may not lie over it. Until the name changes, or the pointer comes again.
  const [name, setName] = cx.useState<string | null>(null);
  const typed = () => { const now = current()?.title ?? ""; if (now !== name) setName(now); };
  // Nothing redraws until the pointer rests, so passing over the sidebar costs nothing. A row with a mark waits less: Ardia's
  // close button comes in its place.
  const hover = (hovered: boolean) => {
    dropped(); dropped = () => {};
    if (!hovered) { away(); return; }
    over.current = true;
    if (name !== null) setName(null);
    const rested = () => { setHovered(true); warm(props.tabId); };
    resting.current = marked.current
      ? setTimeout(() => { setHovered(true); resting.current = setTimeout(rested, DWELL - SOON); }, SOON)
      : setTimeout(rested, DWELL);
  };
  // While something is dragged over a row, Ardia shows in it where that would go, so the row is Ardia's alone. Ardia tells of
  // the pointer's moves then, but not that it came. It ends with the pointer's next visit, here or at another row.
  const [target, setTarget] = cx.useState(false);
  const ends = cx.useRef<ReturnType<typeof setTimeout> | null>(null);
  const done = cx.useRef(() => { if (ends.current) clearTimeout(ends.current); ends.current = null; setTarget(false); }).current;
  const held = () => !over.current && !ends.current;
  const moved = () => {
    if (held()) setTimeout(() => {
      if (!held()) return;
      dropped(); dropped = done; ends.current = setTimeout(done, 10_000); setTarget(true);
    }, SOON);
  };
  const marked = cx.useRef(false), redraw = cx.useRef(() => cx.notify()).current;
  if (!wired.current) { wired.current = true; helm.views.add(redraw); }

  const { model } = helm.link;
  const thread = model.threads.get(props.chat);
  const mark = helm.link.state === "live" ? model.mark(props.chat) : null;
  // A tab that isn't loaded keeps the title it was made with, so a chat renamed meanwhile is drawn from Helm's
  // title, and so is one that loads in the background: its page calls itself "Helm" until it knows its chat. A name the
  // person gave the tab themselves is theirs, and stays.
  const tab = current(), title = thread ? model.title(thread) : undefined, label = thread ? model.label(thread) : undefined;
  const stale = !!tab && !!title && !tab.active && tab.title !== title && (tab.title === helm.named[props.chat] || tab.title === "Helm");
  const shown = mark && !hovered && !target ? mark : null;
  // Every step redraws the window, so all running chats turn on the same beat, and only as often as looks smooth.
  // Each row keeps its own timer: Ardia ends it together with the row.
  const turn = () => { turning.current = setTimeout(() => { turn(); cx.notify(); }, BEAT - Date.now() % BEAT); };
  const turns = mark === "running" && (!!shown || stale);
  if (turns && !turning.current) turn();
  if (!turns && turning.current) { clearTimeout(turning.current); turning.current = null; }
  // Unread and waiting are for the person, except where they already are.
  const heavy = !!mark && mark !== "running" && !!tab && !tab.active && !target && !(name !== null && name === tab.title);
  marked.current = !!mark;
  helm.pointers.set(props.tabId, { hover, moved, typed });
  useWidth(cx, !!tab?.active, !!shown && !stale);
  if (mark) helm.marked.set(props.tabId, redraw); else if (helm.marked.get(props.tabId) === redraw) helm.marked.delete(props.tabId);
  const face = stale ? { ...tab, title, favicon: chatIcon(props.chat, label ?? title) } : tab;
  return (
    <div class="relative w-full">
      <KeepsPress label={title ?? tab?.title ?? "Chat"} width={helm.sidebar} />
      {stale
        ? <div class="w-full cursor-pointer" onClick={() => { void activate(props.tabId); }}><TabRow {...face} {...(mark && { loading: false, unreadCount: 0 })} hoverable class={mark ? endsEarly() : ""} /></div>
        : shown ? <EndedRow tab={tab} /> : <NativeSlot class="w-full h-auto" />}
      {heavy ? <Heavier tab={face} /> : null}
      {shown || (stale && mark) ? <AtEnd><MarkFace mark={mark!} /></AtEnd> : null}
    </div>
  );
}
