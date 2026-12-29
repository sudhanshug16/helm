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

const press = (name: string, work: Promise<unknown>) => { work.catch((error) => console.warn(`[helm] ${name}`, String(error))); };

function Button(props: { icon: string; label: string; onClick: () => void }) {
  return (
    <div class="flex flex-1 min-w-0 flex-row items-center justify-center gap-1.5 h-[34px] rounded-lg bg-foreground/5 hover:bg-foreground/10 cursor-pointer" onClick={props.onClick}>
      <Icon name={props.icon} size={13} color="foreground" />
      <div class="text-xs text-foreground/80 truncate">{props.label}</div>
    </div>
  );
}

export default function NewRow(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  return (
    <div class="flex flex-col w-full pt-2">
      <div class="flex flex-row w-full gap-1.5">
        <Button icon="plus" label="New Tab" onClick={() => press("New Tab", newTab())} />
        {helm.link.state === "unset" ? null : <Button icon="bubble.left" label="New Chat" onClick={() => press("New Chat", helm.newChat())} />}
      </div>
      {helm.link.state === "offline" ? <div class="pt-2 px-2 text-xs text-muted truncate">Helm isn't running</div> : null}
    </div>
  );
}
