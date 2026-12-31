import type { ViewContext } from "ardia/ui";
import { Icon, NativeSlot } from "ardia/widgets";
import { list } from "ardia/tabs";
import { agentState } from "./agents";
import { AtEnd, EndedRow, MarkFace, useWidth } from "./ended";
import { helm } from "./store";

/** A tab agents may use: Ardia's own row, with one quiet mark. It turns amber when an agent waits for the person. */
export default function AgentRow(props: { tabId: string }, cx: ViewContext<{ tabId: string }>) {
  const [hovered, setHovered] = cx.useState(false);
  const wired = cx.useRef(false), redraw = cx.useRef(() => cx.notify()).current;
  if (!wired.current) { wired.current = true; helm.views.add(redraw); }
  helm.pointers.set(props.tabId, { hover: setHovered });
  const state = agentState(props.tabId), tab = list().find((item: { id: string }) => item.id === props.tabId);
  const shown = state && !hovered && !tab?.loading;
  useWidth(cx, !!tab?.active, !!shown);
  if (state) helm.marked.set(props.tabId, redraw); else if (helm.marked.get(props.tabId) === redraw) helm.marked.delete(props.tabId);
  return (
    <div class="relative w-full">
      {shown ? <EndedRow tab={tab} /> : <NativeSlot class="w-full h-auto" />}
      {shown ? <AtEnd>{state.paused ? <MarkFace mark="waiting" /> : <Icon name="sparkles" size={12} color={state.busy ? "accent" : "muted"} />}</AtEnd> : null}
    </div>
  );
}
