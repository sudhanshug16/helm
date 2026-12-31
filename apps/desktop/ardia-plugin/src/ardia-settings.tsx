import type { ViewContext } from "ardia/ui";
import { call } from "ardia/browser";
import { list } from "ardia/tabs";
import { Icon } from "ardia/widgets";
import KeepsPress from "./press";
import { pageOf, settingsUrl } from "./model";
import { helm } from "./store";

/** Puts Helm's settings on screen, and their window in front of Ardia's settings. Never in a private window. */
async function show() {
  await helm.show(settingsUrl(helm.link.base), undefined, true);
  const tab = list().find((item: { url: string; active: boolean; private: boolean }) => item.active && !item.private && pageOf(helm.link.base, item.url)?.kind === "settings");
  if (tab) await call("windows.focus", { window: tab.windowId });
}

/** One line at the end of General in Ardia's settings. Only while Helm runs: without it the page would not load. */
export default function HelmLine(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  if (helm.link.state !== "live") return <div />;
  return (
    <div class="relative w-full mt-5">
      <KeepsPress label="Helm settings" width={650} />
      <div class="flex flex-row w-full items-center px-[13px] h-[40px] rounded-xl bg-foreground/3 hover:bg-foreground/8 cursor-pointer"
        onClick={() => { show().catch((error) => console.warn("[helm] Settings", String(error))); }}>
        <div class="text-[13px] text-foreground flex-1">Helm</div>
        <Icon name="arrow.up.right" size={12} color="muted" />
      </div>
    </div>
  );
}
