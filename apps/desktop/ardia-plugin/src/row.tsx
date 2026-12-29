import type { ViewContext } from "ardia/ui";
import { NativeSlot, TabRow } from "ardia/widgets";
import { activate, list, navigate } from "ardia/tabs";
import { chatIcon } from "./icons";
import { helm } from "./store";
import { svgImage } from "./svg";

type Props = { tabId: string; chat: string };

const arc = (turn: number) => svgImage(
  `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#8293a6" stroke-width="3.6" stroke-linecap="round"><circle cx="12" cy="12" r="9" opacity=".34"/><path d="M12 3a9 9 0 0 1 9 9" transform="rotate(${turn} 12 12)"/></svg>`);
const TURNS = Array.from({ length: 10 }, (_, turn) => arc(turn * 36));

// Every step redraws the window, so all running chats turn together, and only as often as looks smooth.
const spinning = new Set<() => void>();
let clock: ReturnType<typeof setInterval> | null = null;
let step = 0;
function spin(redraw: () => void) {
  spinning.add(redraw);
  clock ??= setInterval(() => { step = (step + 1) % TURNS.length; for (const draw of spinning) draw(); }, 150);
}
function rest(redraw: () => void) {
  spinning.delete(redraw);
  if (!spinning.size && clock) { clearInterval(clock); clock = null; }
}

const DWELL = 130;
/** A pointer that rests on a chat is about to open it: load its page now, so the click shows it at once. */
function warm(id: string) {
  const tab = list().find((item: { id: string }) => item.id === id);
  if (!tab || tab.active || !(tab.asleep || tab.discarded || tab.unloaded)) return;
  navigate(id, tab.url).catch((error: unknown) => console.warn("[helm] couldn't load a chat early", String(error)));
}

/** Ardia's own tab row, with Helm's one mark at its end. */
export default function ChatRow(props: Props, cx: ViewContext<Props>) {
  const [hovered, setHovered] = cx.useState(false);
  const turning = cx.useRef<(() => void) | null>(null);
  const wired = cx.useRef(false);
  const resting = cx.useRef<ReturnType<typeof setTimeout> | null>(null);
  const hover = ({ hovered }: { hovered: boolean }) => {
    setHovered(hovered);
    if (resting.current) clearTimeout(resting.current);
    resting.current = hovered ? setTimeout(() => warm(props.tabId), DWELL) : null;
  };
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }

  const { model } = helm.link;
  const thread = model.threads.get(props.chat);
  const mark = helm.link.state === "live" ? model.mark(props.chat) : null;
  if (mark === "running" && !turning.current) { turning.current = () => cx.notify(); spin(turning.current); }
  if (mark !== "running" && turning.current) { rest(turning.current); turning.current = null; }

  // A tab that isn't loaded keeps the title it was made with, so a chat renamed meanwhile is drawn from Helm's
  // title. A name the person gave the tab themselves is theirs, and stays.
  const tab = list().find((item: { id: string }) => item.id === props.tabId);
  const title = thread ? model.title(thread) : undefined;
  const stale = !!tab && !!title && !tab.active && tab.title !== title && tab.title === helm.named[props.chat];
  return (
    <div class="relative w-full" onHover={hover}>
      {stale
        ? <div class="w-full cursor-pointer" onClick={() => { void activate(props.tabId); }}>
            <TabRow {...tab} title={title} favicon={chatIcon(props.chat, title)} hoverable />
          </div>
        : <NativeSlot class="w-full h-auto" />}
      {mark && !hovered ? (
        <div class="absolute right-3 top-0 bottom-0 w-3 flex items-center justify-center">
          {mark === "running" ? <img src={TURNS[step]} class="size-3" />
            : <div class={mark === "waiting" ? "size-2 rounded-sm bg-[#dc9024]" : "size-2 rounded-full bg-[#4984df]"} />}
        </div>
      ) : null}
    </div>
  );
}
