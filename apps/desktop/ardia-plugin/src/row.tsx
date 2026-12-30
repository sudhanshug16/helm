import type { ViewContext } from "ardia/ui";
import { NativeSlot, TabRow } from "ardia/widgets";
import { activate, list, navigate } from "ardia/tabs";
import { chatIcon } from "./icons";
import KeepsPress from "./press";
import { helm } from "./store";
import { svgImage } from "./svg";

type Props = { tabId: string; chat: string };

const arc = (turn: number) => svgImage(
  `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#8293a6" stroke-width="3.6" stroke-linecap="round"><circle cx="12" cy="12" r="9" opacity=".34"/><path d="M12 3a9 9 0 0 1 9 9" transform="rotate(${turn} 12 12)"/></svg>`);
const TURNS = Array.from({ length: 10 }, (_, turn) => arc(turn * 36));

// Every step redraws the window, so all running chats turn on the same beat, and only as often as looks smooth.
// Each row keeps its own timer: Ardia ends it together with the row.
const BEAT = 150;

const DWELL = 130;
/** Ends the last rest. Ardia can lose a "left" event when the window redraws at that moment. */
let leave = () => {};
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
  const resting = cx.useRef<ReturnType<typeof setTimeout> | null>(null);
  const away = () => { if (resting.current) clearTimeout(resting.current); resting.current = null; setHovered(false); };
  // Nothing redraws until the pointer rests, so passing over the sidebar costs nothing.
  const hover = ({ hovered }: { hovered: boolean }) => {
    if (!hovered) { away(); return; }
    leave(); leave = away;
    resting.current = setTimeout(() => { setHovered(true); warm(props.tabId); }, DWELL);
  };
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }

  const { model } = helm.link;
  const thread = model.threads.get(props.chat);
  const mark = helm.link.state === "live" ? model.mark(props.chat) : null;
  const turn = () => { turning.current = setTimeout(() => { turn(); cx.notify(); }, BEAT - Date.now() % BEAT); };
  if (mark === "running" && !turning.current) turn();
  if (mark !== "running" && turning.current) { clearTimeout(turning.current); turning.current = null; }

  // A tab that isn't loaded keeps the title it was made with, so a chat renamed meanwhile is drawn from Helm's
  // title. A name the person gave the tab themselves is theirs, and stays.
  const tab = list().find((item: { id: string }) => item.id === props.tabId);
  const title = thread ? model.title(thread) : undefined;
  const stale = !!tab && !!title && !tab.active && tab.title !== title && tab.title === helm.named[props.chat];
  return (
    <div class="relative w-full" onHover={hover}>
      <KeepsPress label={title ?? tab?.title ?? "Chat"} width={helm.sidebar} />
      {stale
        ? <div class="w-full cursor-pointer" onClick={() => { void activate(props.tabId); }}>
            <TabRow {...tab} title={title} favicon={chatIcon(props.chat, title)} hoverable />
          </div>
        : <NativeSlot class="w-full h-auto" />}
      {mark && !hovered ? (
        <div class="absolute right-3 top-0 bottom-0 w-3 flex items-center justify-center">
          {mark === "running" ? <img src={TURNS[Math.floor(Date.now() / BEAT) % TURNS.length]} class="size-3" />
            : <div class={mark === "waiting" ? "size-2 rounded-sm bg-[#dc9024]" : "size-2 rounded-full bg-[#4984df]"} />}
        </div>
      ) : null}
    </div>
  );
}
