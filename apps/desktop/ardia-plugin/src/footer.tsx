import type { ViewContext } from "ardia/ui";
import { isDark } from "ardia/theme";
import { Icon } from "ardia/widgets";
import KeepsPress from "./press";
import { helm } from "./store";
import { svgImage } from "./svg";

// Helm's own mark, as in the app icon, in the quiet colour the gear had. It fills its box, and a gap keeps the flare
// apart from the letter, or both run together at this size. (Ardia's plugin views have no tooltip to name it.)
const FLARE = "M145 666Q356 450 716 412Q777 393 808 287Q797 402 905 421Q788 435 756 551Q766 464 719 466Q439 521 145 666Z";
const mark = (color: string) => svgImage(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="135 150 780 750" width="72" height="69"><mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024"><rect width="1024" height="1024" fill="#fff"/><path d="${FLARE}" fill="#000" stroke="#000" stroke-width="64"/></mask><g fill="${color}"><path mask="url(#m)" d="M310 315L465 231 378 758 224 835Z M589 291L745 216 647 754 490 830Z"/><path d="${FLARE}"/></g></svg>`);
const LIGHT = mark("#5f6e7d"), DARK = mark("#a3afbd");

/** One thing to press at the foot of the sidebar. */
function Button({ label, press, children }: { label: string; press: () => Promise<void>; children: unknown }) {
  return (
    <div class="relative shrink-0">
      <KeepsPress label={label} />
      <div class="flex items-center justify-center size-8 rounded-lg hover:bg-foreground/10 cursor-pointer"
        onClick={() => { press().catch((error) => console.warn(`[helm] ${label}`, String(error))); }}>{children}</div>
    </div>
  );
}

/** Helm's settings and its folder, at the foot of the sidebar. Beside them, for a few seconds, what a person should know. */
export default function Footer(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  const kept = helm.inPrivate ? [] : helm.kept, ready = helm.link.state !== "unset", dark = isDark();
  if (!ready && !kept.length) return <div />;
  const note = helm.noFolder ? ["The folder didn't open", "Is Helm running?"]
    : kept.length ? [kept.length === 1 ? `Kept ${kept[0]}` : `Kept ${kept.length} bookmarks`, "Unpin again to remove"] : null;
  return (
    <div class="flex flex-row w-full px-2 items-center">
      {ready ? <Button label="Helm settings" press={helm.settings}><img src={dark ? DARK : LIGHT} class="w-[19px] h-[18px]" /></Button> : null}
      {ready && (helm.app || helm.noFolder) ? <Button label="Helm folder" press={helm.openFolder}><Icon name="folder" size={17} color={dark ? "#a3afbd" : "#5f6e7d"} /></Button> : null}
      {note ? (
        <div class="flex flex-col flex-1 min-w-0 pl-1 text-[11px] leading-[15px]">
          <div class="text-foreground/80 truncate">{note[0]}</div>
          <div class="text-muted truncate">{note[1]}</div>
        </div>
      ) : null}
    </div>
  );
}
