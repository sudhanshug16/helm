import { useRef, useState } from "react";
import { Check, ChevronDown, Laptop } from "lucide-react";
import { pickPod, type PodId, type RunOn } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { computerName, podMachineLabel } from "../lib/pod-config";
import { computerOrder, podAway } from "../lib/run-place";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Dot, Spinner, Toggle, useAction, useDismiss } from "./ui";

/**
 * Which computer runs this chat, task or schedule: Auto (the owner's order) or one of them, with
 * "Only this computer" on (waits for it) or off (tries it first, then another computer).
 * Nothing to choose with a single computer unless one is already set.
 */
export function RunOnPicker({
  value, onPick, disabled = false, placement = "up", noun = "chat",
}: {
  value?: RunOn;
  onPick: (runOn: RunOn | undefined) => unknown;
  disabled?: boolean;
  /** `"up"`: opens upward inside a composer footer; `"down"`: opens downward in a form or properties rail. */
  placement?: "up" | "down";
  /** Plain word for the explanatory sentence ("chat", "task", "schedule"). */
  noun?: "chat" | "task" | "schedule";
}) {
  const state = useHelmStore(useShallow(({ pods, podNames, computers, podConfig, origin, connectedPodId, placement: runPlacement, openSettings }) =>
    ({ pods, podNames, computers, podConfig, origin, connectedPodId, placement: runPlacement, openSettings })));
  const { placement: runPlacement, connectedPodId } = state;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const saving = useAction();
  useDismiss(root, open, setOpen);
  if (state.computers.length < 2 && !value) return null;

  const off = (podId: PodId) => runPlacement.off.includes(podId);
  const alwaysOn = state.computers.filter((computer) => computer.alwaysOn).map((computer) => computer.podId);
  const known = [...new Set([...state.computers.map((computer) => computer.podId).filter((podId) => !off(podId)), ...(value ? [value.podId] : [])])];
  const computers = computerOrder(runPlacement, known, alwaysOn).filter((id): id is PodId => id !== "here" && known.includes(id));
  const inText = (podId: string) => podMachineLabel(podId, state)!.label;
  const away = (podId: PodId) => podAway(state, podId);
  const next = pickPod(runPlacement, computers.filter((podId) => !away(podId)), noun === "schedule" ? undefined : connectedPodId, alwaysOn);
  const label = value ? computerName(value.podId, state) : "Auto";
  const waits = value && (
    off(value.podId)
      ? `${inText(value.podId)} runs no agents now. Choose another computer, or change that in Settings.`
      : value.only
        ? `This ${noun} runs only on ${inText(value.podId)}. When that computer sleeps, the ${noun} waits for it.`
        : `This ${noun} starts on ${inText(value.podId)} when it is online. When it sleeps, another computer takes over.`
  );
  const same = (a: RunOn | undefined, b: RunOn | undefined) => a?.podId === b?.podId && a?.only === b?.only;
  const pick = (nextValue: RunOn | undefined, close = true) => {
    if (close) setOpen(false);
    if (!same(nextValue, value)) void saving.run(async () => { await onPick(nextValue); });
  };

  const row = (podId: PodId | undefined, text: string, detail?: string) => {
    const selected = podId ? value?.podId === podId : !value;
    return <button key={podId ?? "auto"} type="button" role="menuitemradio" aria-checked={selected}
      onClick={() => pick(podId ? { podId, only: value?.only ?? true } : undefined)}
      className={cx("flex h-8 items-center gap-2 rounded-lg px-2 text-left text-xs transition-colors hover:bg-hover", selected ? "bg-active text-fg" : "text-fg-2")}>
      <span className="min-w-0 flex-1 truncate font-medium">{text}</span>
      {detail && <span className="max-w-[130px] shrink-0 truncate text-2xs text-fg-3">{detail}</span>}
      {selected && <Check size={12} className="shrink-0 text-fg" />}
    </button>;
  };

  const menuClass = placement === "down"
    ? "absolute left-0 top-[calc(100%+4px)] z-40 flex w-[264px] max-w-[calc(100vw-32px)] flex-col gap-0.5 rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in"
    : "absolute right-2 bottom-12 z-40 flex w-[264px] max-w-[calc(100%-16px)] flex-col gap-0.5 rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in";

  // In a composer (`placement="up"`), placed relative to the composer so it stays on screen in a narrow chat.
  return <div ref={root} className={placement === "down" ? "relative inline-block" : undefined} data-run-on={value ? `${value.podId}:${value.only ? "only" : "first"}` : "auto"}>
    <button type="button" disabled={disabled || saving.busy} aria-haspopup="menu" aria-expanded={open}
      aria-label={`Run on: ${label}${value && !value.only ? " (first)" : ""}${value && away(value.podId) ? " (offline)" : ""}`}
      title={waits || "Run on: the first computer of your order that is online"} onClick={() => setOpen((shown) => !shown)}
      className={cx(
        placement === "down"
          ? "field inline-flex h-7 max-w-full items-center gap-1.5 px-2 text-xs text-fg-2 transition-colors hover:text-fg disabled:opacity-50"
          : "inline-flex h-7 max-w-[140px] items-center gap-1 rounded-lg px-2 text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-50",
        open && "bg-hover text-fg",
      )}>
      {saving.busy ? <Spinner size={11} className="shrink-0" /> : value && away(value.podId) ? <Dot tone="warn" /> : <Laptop size={12} className="shrink-0 text-fg-3" />}
      <span className={cx("truncate", placement === "up" && "max-[480px]:hidden")}>{label}{value && !value.only ? " (first)" : ""}</span>
      <ChevronDown size={11} className={cx("shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
    </button>
    {open && <div role="menu" aria-label="Run on" className={menuClass}>
      <p className="px-2 pt-1 pb-1.5 text-2xs text-fg-3">Run on</p>
      {row(undefined, "Auto", next && `now ${inText(next)}`)}
      {computers.map((podId) => row(podId, computerName(podId, state), off(podId) ? "Runs no agents" : away(podId) ? "Offline" : undefined))}
      {value && <div className="mt-1 border-t border-line px-2 pt-2 pb-1">
        <Toggle checked={value.only} disabled={disabled || saving.busy} onChange={(only) => pick({ podId: value.podId, only }, false)}
          label={<span className="text-xs font-medium text-fg">Only this computer</span>}
          description={value.only ? "Waits when offline" : "Another computer takes over if offline"} />
      </div>}
      <p className="mt-1 border-t border-line px-2 pt-2 pb-1 text-2xs leading-relaxed text-fg-3">
        {waits || <>Another computer goes on when this one sleeps. <button type="button" className="text-fg-2 underline-offset-2 hover:text-fg hover:underline"
          onClick={() => { setOpen(false); state.openSettings("pods"); }}>Change the order</button></>}
      </p>
    </div>}
  </div>;
}
