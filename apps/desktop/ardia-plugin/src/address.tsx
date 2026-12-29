import { call } from "ardia/browser";
import type { ViewContext } from "ardia/ui";
import { NativeSlot } from "ardia/widgets";
import { svgImage } from "./svg";

const MARK = svgImage(
  `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#6b7f95" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-12.3 7.4L3 21l2.1-5.7A8.4 8.4 0 1 1 21 11.5z"/></svg>`);

/** "Helm" where Ardia shows an address like 127.0.0.1:4242. Under the pointer it is Ardia's own field again. */
export default function Address(_props: {}, cx: ViewContext<{}>) {
  const [hovered, setHovered] = cx.useState(false);
  return (
    <div class="relative w-full h-full" onHover={(event: { hovered: boolean }) => setHovered(event.hovered)}>
      {hovered ? <NativeSlot class="w-full h-full" /> : (
        <div class="w-full h-full flex flex-row items-center gap-1.5 pl-2 cursor-pointer"
          onClick={() => { call("run", { command: "openCommandBar" }).catch((error: unknown) => console.warn("[helm] address", String(error))); }}>
          <img src={MARK} class="size-3.5" />
          <div class="text-sm font-medium text-foreground">Helm</div>
        </div>
      )}
    </div>
  );
}
