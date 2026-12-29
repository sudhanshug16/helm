import type { ViewContext } from "ardia/ui";
import { Icon } from "ardia/widgets";
import { helm } from "./store";

/** Helm's settings, at the foot of the sidebar. */
export default function Footer(_props: {}, cx: ViewContext<{}>) {
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  if (helm.link.state === "unset") return <div />;
  return (
    <div class="flex flex-row w-full px-2">
      <div class="flex items-center justify-center size-8 rounded-lg hover:bg-foreground/10 cursor-pointer"
        onClick={() => { helm.settings().catch((error) => console.warn("[helm] Settings", String(error))); }}>
        <Icon name="gearshape" size={14} color="muted" />
      </div>
    </div>
  );
}
