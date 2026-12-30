import type { ViewContext } from "ardia/ui";
import { Icon } from "ardia/widgets";
import KeepsPress from "./press";
import { openNewTab } from "./places";
import { helm } from "./store";

export default function NewRow(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  // Private windows are dark whatever the look, and the colours here follow the look.
  const dark = helm.inPrivate;
  return (
    <div class="flex flex-col w-full pt-[3px]">
      <div class="relative w-full">
        <KeepsPress label="New" width={helm.sidebar} />
        <div class="flex flex-row w-full items-center px-[9px] gap-[7px] h-[34px] rounded-lg hover:bg-foreground/5 cursor-pointer"
          onClick={() => { openNewTab().catch((error) => console.warn("[helm] New", String(error))); }}>
          <Icon name="plus" size={16} color={dark ? "#b8bcc2" : "muted"} />
          <div class={`text-[13px] ${dark ? "text-[#e4e6e9]" : "text-foreground/80"}`}>New</div>
        </div>
      </div>
      {helm.link.state === "offline" ? <div class="pt-2 px-2 text-xs text-muted truncate">Helm isn't running</div> : null}
    </div>
  );
}
