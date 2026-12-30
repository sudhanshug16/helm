import type { ViewContext } from "ardia/ui";
import { isDark } from "ardia/theme";
import KeepsPress from "./press";
import { helm } from "./store";
import { svgImage } from "./svg";

// Helm's own mark, as in the app icon, in the quiet colour the gear had. It fills its box, and a gap keeps the flare
// apart from the letter, or both run together at this size. (Ardia's plugin views have no tooltip to name it.)
const FLARE = "M145 666Q356 450 716 412Q777 393 808 287Q797 402 905 421Q788 435 756 551Q766 464 719 466Q439 521 145 666Z";
const mark = (color: string) => svgImage(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="135 150 780 750" width="72" height="69"><mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024"><rect width="1024" height="1024" fill="#fff"/><path d="${FLARE}" fill="#000" stroke="#000" stroke-width="64"/></mask><g fill="${color}"><path mask="url(#m)" d="M310 315L465 231 378 758 224 835Z M589 291L745 216 647 754 490 830Z"/><path d="${FLARE}"/></g></svg>`);
const LIGHT = mark("#5f6e7d"), DARK = mark("#a3afbd");

/** Opens Helm's settings, at the foot of the sidebar. Beside it, for a few seconds, bookmarks that keep.ts put back. */
export default function Footer(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  const kept = helm.inPrivate ? [] : helm.kept, ready = helm.link.state !== "unset";
  if (!ready && !kept.length) return <div />;
  return (
    <div class="flex flex-row w-full px-2 items-center">
      {ready ? <div class="relative shrink-0">
        <KeepsPress label="Helm settings" />
        <div class="flex items-center justify-center size-8 rounded-lg hover:bg-foreground/10 cursor-pointer"
          onClick={() => { helm.settings().catch((error) => console.warn("[helm] Settings", String(error))); }}>
          <img src={isDark() ? DARK : LIGHT} class="w-[19px] h-[18px]" />
        </div>
      </div> : null}
      {kept.length ? (
        <div class="flex flex-col flex-1 min-w-0 pl-1 text-[11px]">
          <div class="text-foreground/80 truncate">{kept.length === 1 ? `Kept ${kept[0]}` : `Kept ${kept.length} bookmarks`}</div>
          <div class="text-muted truncate">Unpin again to remove</div>
        </div>
      ) : null}
    </div>
  );
}
