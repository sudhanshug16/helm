import type { ViewContext } from "ardia/ui";
import { Icon, NativeSlot } from "ardia/widgets";
import { agentState } from "./agents";
import { helm } from "./store";

/** A tab agents may use: Ardia's own row, with one quiet mark. It turns amber when an agent waits for the person. */
export default function AgentRow(props: { tabId: string }, cx: ViewContext<{ tabId: string }>) {
  const [hovered, setHovered] = cx.useState(false);
  const wired = cx.useRef(false);
  if (!wired.current) { wired.current = true; helm.views.add(() => cx.notify()); }
  const state = agentState(props.tabId);
  return (
    <div class="relative w-full" onHover={(event: { hovered: boolean }) => setHovered(event.hovered)}>
      <NativeSlot class="w-full h-auto" />
      {state && !hovered ? (
        <div class="absolute right-3 top-0 bottom-0 w-3 flex items-center justify-center">
          {state.paused ? <div class="size-2 rounded-sm bg-[#dc9024]" /> : <Icon name="sparkles" size={11} color={state.busy ? "accent" : "muted"} />}
        </div>
      ) : null}
    </div>
  );
}
