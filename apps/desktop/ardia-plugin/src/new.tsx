import type { ViewContext } from "ardia/ui";
import { Icon } from "ardia/widgets";
import { activate, active, list, open } from "ardia/tabs";
import { helm } from "./store";

const BLANK = /^(ardia:\/\/newtab\/?)?$/;
/** Ardia's New Tab page. One that is already open and unused in this window is shown instead of adding another. */
async function newTab() {
  const here = active();
  const unused = list().find((tab: { url: string; windowId: string; profile: string; pinned: boolean }) =>
    BLANK.test(tab.url) && !tab.pinned && tab.windowId === here?.windowId && tab.profile === here?.profile);
  if (unused) await activate(unused.id);
  else await open("ardia://newtab");
}

export default function NewRow(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  return (
    <div class="flex flex-col w-full pt-[3px]">
      <div class="flex flex-row w-full items-center px-[9px] gap-[7px] h-[34px] rounded-lg hover:bg-foreground/5 cursor-pointer"
        onClick={() => { newTab().catch((error) => console.warn("[helm] New", String(error))); }}>
        <Icon name="plus" size={16} color="muted" />
        <div class="text-[13px] text-foreground/80">New</div>
      </div>
      {helm.link.state === "offline" ? <div class="pt-2 px-2 text-xs text-muted truncate">Helm isn't running</div> : null}
    </div>
  );
}
