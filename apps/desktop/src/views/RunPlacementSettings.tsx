import { ArrowDown, ArrowUp, Laptop, ListOrdered, TextCursorInput } from "lucide-react";
import type { PodId, RunPlacement } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, Panel, Pill, Toggle, useAction } from "../components/ui";
import { computerName } from "../lib/pod-config";
import { computerOrder, moveComputer, podAway } from "../lib/run-place";
import { useHelmStore } from "../store/useHelmStore";

/** The order of computers for chats set to Auto, and for going on with a turn whose computer went to sleep; and which of them run agents. */
export function RunPlacementSettings() {
  const state = useHelmStore(useShallow(({ pods, podNames, computers, podConfig, origin, connectedPodId, placement, notLoaded, call }) =>
    ({ pods, podNames, computers, podConfig, origin, connectedPodId, placement, notLoaded, call })));
  const { computers, placement, call } = state;
  const saving = useAction();
  if (computers.length < 2) return null;

  const alwaysOn = computers.filter((computer) => computer.alwaysOn).map((computer) => computer.podId);
  const order = computerOrder(placement, computers.map((computer) => computer.podId), alwaysOn);
  const shown = order.filter((item) => item === "here" || computers.some((computer) => computer.podId === item));
  // Until the real order is here, saving would replace it with the standard one.
  const loaded = !state.notLoaded.includes("placement");
  const change = (next: RunPlacement) => void saving.run(async () => {
    if (!loaded) return;
    useHelmStore.setState({ placement: next });
    try {
      useHelmStore.setState({ placement: (await call("runPlacement.set", { placement: next })).placement });
    } catch (error) {
      useHelmStore.setState({ placement });
      throw error;
    }
  });
  const move = (item: string, by: -1 | 1) => change({ ...placement, order: moveComputer(order, shown, item, by) });
  const runsAgents = (podId: PodId, on: boolean) => change({ ...placement, off: [...placement.off.filter((off) => off !== podId), ...(on ? [] : [podId])] });
  const label = (item: "here" | PodId) => item === "here" ? "The computer you write on" : computerName(item, state);

  return <Panel title="Which computer works" icon={ListOrdered}>
    <p className="border-b border-line px-4 py-3 text-xs text-fg-3">
      In a chat set to Auto, the first computer here that is online takes your message. When it goes to sleep in the middle of a turn, the next one goes on with it, if your company connects them.
      A computer that runs no AIs never takes a turn: chats you start there go to the next one.
    </p>
    <ol data-run-placement className="flex flex-col">{shown.map((item, index) => {
      const Icon = item === "here" ? TextCursorInput : Laptop;
      // Never `disabled`: the button that was just pressed keeps the focus, also at the end of the list.
      const arrow = (by: -1 | 1) => {
        const Arrow = by === -1 ? ArrowUp : ArrowDown;
        const end = !loaded || !shown[index + by];
        return <button type="button" aria-label={`Move ${label(item)} ${by === -1 ? "up" : "down"}`} aria-disabled={end || undefined}
          className={cx("icon-btn size-7", end && "opacity-30")} onClick={() => { if (!end) move(item, by); }}><Arrow size={13} /></button>;
      };
      return <li key={item} data-computer={item} className="flex items-center gap-3 border-b border-line px-4 py-2 last:border-0">
        <span className="w-4 shrink-0 text-right text-xs text-fg-3 tnum">{index + 1}</span>
        <Icon size={14} className="shrink-0 text-fg-3" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{label(item)}</span>
        {item !== "here" && alwaysOn.includes(item) && <Pill tone="info">Always on</Pill>}
        {item !== "here" && podAway(state, item) && <span className="shrink-0 text-xs text-fg-3">Offline</span>}
        {item !== "here" && <Toggle checked={!placement.off.includes(item)} disabled={!loaded} onChange={(on) => runsAgents(item, on)}
          label={<span className="text-xs font-normal text-fg-3">Runs agents<span className="sr-only"> on {label(item)}</span></span>} />}
        <span className="flex shrink-0 items-center gap-0.5">{arrow(-1)}{arrow(1)}</span>
      </li>;
    })}</ol>
  </Panel>;
}
