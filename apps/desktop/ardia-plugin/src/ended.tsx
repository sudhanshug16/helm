import { isDark } from "ardia/theme";
import type { ViewContext } from "ardia/ui";
import { NativeSlot, TabRow } from "ardia/widgets";
import { helm } from "./store";
import { svgImage } from "./svg";

export type Mark = "running" | "waiting" | "unread";

/**
 * Told apart by shape as well as by colour: a thin ring that turns, a disc with an exclamation mark, a plain dot. Running
 * is the quiet one. The other two are for the person, so their titles are heavier as well.
 */
const INK = { light: { running: "#66788e", waiting: "#c46a00", inside: "#ffffff", unread: "#1f6fe5" }, dark: { running: "#b4c2d3", waiting: "#ffb547", inside: "#2a2f36", unread: "#6db1ff" } };
const svg = (inside: string) => svgImage(`<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56" viewBox="0 0 28 28">${inside}</svg>`);
const faces = ({ running, waiting, inside, unread }: (typeof INK)["light"]) => ({
  running: Array.from({ length: 10 }, (_, turn) => svg(
    `<g fill="none" stroke="${running}" stroke-width="3.2" stroke-linecap="round"><circle cx="14" cy="14" r="9.6" opacity=".32"/><path d="M14 4.4a9.6 9.6 0 0 1 9.6 9.6" transform="rotate(${turn * 36} 14 14)"/></g>`)),
  waiting: [svg(`<circle cx="14" cy="14" r="14" fill="${waiting}"/><path d="M14 7v8" stroke="${inside}" stroke-width="3.6" stroke-linecap="round"/><circle cx="14" cy="20.6" r="2.1" fill="${inside}"/>`)],
  unread: [svg(`<circle cx="14" cy="14" r="10.4" fill="${unread}"/>`)],
});
const FACES = { light: faces(INK.light), dark: faces(INK.dark) };
/** How long the running mark stays as it is. */
export const BEAT = 150;

export function MarkFace({ mark }: { mark: Mark }) {
  const face = FACES[isDark() ? "dark" : "light"][mark];
  return <img src={face[Math.floor(Date.now() / BEAT) % face.length]} class="size-3.5" />;
}

/** A length of Ardia's sidebar, at the size the person has set for its interface. */
const at = (points: number) => `${points * helm.rows.scale}px`;

/** For a row of ours: its title ends where one does beside the close button. */
export const endsEarly = () => `pr-[${at(35)}]`;

/** A mark's place: in the middle of where Ardia's close button comes. Clipped, for a row that is dragged away has no height. */
export const AtEnd = ({ children }: { children: unknown }) =>
  <div class={`absolute right-[${at(helm.rows.height / 2 - 7)}] top-0 bottom-0 w-3.5 overflow-hidden flex items-center justify-center`}>{children}</div>;

type Ends = { active?: boolean; profile?: string; loading?: boolean; unreadCount?: number };
/** What Ardia itself puts at the end of a row takes this much: its ring while a page loads, and a count it reads from a title like "3 new messages". */
const own = ({ loading, unreadCount = 0 }: Ends) => (loading ? 14 : 0) + (unreadCount > 0 ? 8 + Math.max(16, 7.2 * (unreadCount > 99 ? 3 : String(unreadCount).length) + 10) : 0);

/**
 * Ardia's own row, 22 points shorter, as much as its close button takes: the title then ends just where it does with that
 * button beside it, the mark has the room, and nothing moves when the pointer comes. It stays Ardia's row for everything else:
 * the pointer, its menu, drags, the field for a new name. What Ardia puts at its end is cut off. The rest of the chosen row's
 * shape is drawn behind the mark: the end of a row of Ardia's, joined where the title has faded out. Not in a profile with a
 * theme of its own: the shape is see-through there and would show the join, so it ends before the mark.
 */
export function EndedRow({ tab = {} }: { tab?: Ends }) {
  const joined = !!tab.active && !helm.themed.has(tab.profile ?? "");
  return (
    <div class="w-full">
      {joined ? (
        <div class={`absolute right-[-10px] top-0 w-[${at(50)}] h-full overflow-x-hidden`}>
          <div class={`absolute right-[10px] top-0 w-[${at(160)}]`}><TabRow title="." active hoverable={false} /></div>
        </div>
      ) : null}
      {joined || own(tab)
        ? <div class={`ml-[-10px] mr-[${at(35)}] overflow-x-hidden`}><div class={`ml-[10px] mr-[${at(-13 - own(tab))}]`}><NativeSlot class="w-full h-auto" /></div></div>
        : <div class={`mr-[${at(22)}]`}><NativeSlot class="w-full h-auto" /></div>}
    </div>
  );
}

/**
 * A stronger title: the same one twice more over Ardia's, a little to the right. Ardia has no setting for its weight, and its ink
 * lets a third of the sidebar through. So the row under it stays Ardia's, seen and pressed, in every size and theme.
 */
export function Heavier({ tab }: { tab: object }) {
  const from = 12 + helm.rows.icon;
  return (
    <div class={`absolute left-[${at(from)}] right-[${at(30)}] top-0 bottom-0 overflow-hidden`}>
      {[0.25, 0.5].map((by) => (
        <div key={by} class={`absolute left-[${at(by - from)}] right-[${at(-30 - by)}] top-0`}>
          <TabRow {...tab} active={false} asleep={false} discarded={false} unloaded={false} loading={false} unreadCount={0} hoverable={false} class={endsEarly()} />
        </div>
      ))}
    </div>
  );
}

/** For the view of a row, each time it is drawn: tells Ardia when the chosen row became shorter or longer. */
export function useWidth(cx: ViewContext<any>, chosen: boolean, ended: boolean) {
  const was = cx.useRef(false);
  if (chosen && was.current !== ended) helm.rebuild();
  was.current = ended;
}

/** Never shown: see `rebuild` in main.ts. */
export default function Nothing() { return null; }
