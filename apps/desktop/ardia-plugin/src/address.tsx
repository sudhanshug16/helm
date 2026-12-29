import type { ViewContext } from "ardia/ui";
import { NativeSlot } from "ardia/widgets";
import { svgImage } from "./svg";

const MARK = svgImage(
  `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#6b7f95" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-12.3 7.4L3 21l2.1-5.7A8.4 8.4 0 1 1 21 11.5z"/></svg>`);

/**
 * "Helm" where Ardia shows an address like 127.0.0.1:4242. Ardia's own field stays in place, only unseen until the
 * pointer rests on it, so it takes every click, drag and menu, and its popovers keep their place.
 */
export default function Address(_props: {}, cx: ViewContext<{}>) {
  const [hovered, setHovered] = cx.useState(false);
  const resting = cx.useRef<ReturnType<typeof setTimeout> | null>(null);
  const hover = (event: { hovered: boolean }) => {
    if (resting.current) clearTimeout(resting.current);
    resting.current = event.hovered ? setTimeout(() => setHovered(true), 60) : null;
    if (!event.hovered) setHovered(false);
  };
  return (
    <div class="relative w-full h-full" onHover={hover}>
      <div class={hovered ? "w-full h-full" : "w-full h-full opacity-0"}><NativeSlot class="w-full h-full" /></div>
      {hovered ? null : (
        <div class="absolute left-0 top-0 right-0 bottom-0 flex flex-row items-center gap-1.5 pl-2">
          <img src={MARK} class="size-3.5" />
          <div class="text-sm font-medium text-foreground">Helm</div>
        </div>
      )}
    </div>
  );
}
