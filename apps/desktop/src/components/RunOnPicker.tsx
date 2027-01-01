import { useRef, useState } from "react";
import { Check, ChevronDown, Laptop } from "lucide-react";
import { pickPod, type PodId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { computerName, podMachineLabel } from "../lib/pod-config";
import { computerOrder, podAway } from "../lib/run-place";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Dot, Spinner, useAction, useDismiss } from "./ui";

/** Which computer runs this chat: Auto (the owner's order) or one of them. Nothing to choose with a single computer. */
export function RunOnPicker({ value, onPick, disabled = false }: { value?: PodId; onPick: (podId: PodId | undefined) => unknown; disabled?: boolean }) {
  const state = useHelmStore(useShallow(({ pods, podNames, computers, podConfig, origin, connectedPodId, placement, openSettings }) =>
    ({ pods, podNames, computers, podConfig, origin, connectedPodId, placement, openSettings })));
  const { placement, connectedPodId } = state;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const saving = useAction();
  useDismiss(root, open, setOpen);
  if (state.computers.length < 2 && !value) return null;

  const off = (podId: PodId) => placement.off.includes(podId);
  const known = [...new Set([...state.computers.map((computer) => computer.podId).filter((podId) => !off(podId)), ...(value ? [value] : [])])];
  const computers = computerOrder(placement, known).filter((id): id is PodId => id !== "here" && known.includes(id));
  const inText = (podId: string) => podMachineLabel(podId, state)!.label;
  const away = (podId: PodId) => podAway(state, podId);
  const next = pickPod(placement, computers.filter((podId) => !away(podId)), connectedPodId);
  const label = value ? computerName(value, state) : "Auto";
  const waits = value && (off(value) ? `${inText(value)} runs no agents now. Choose another computer, or change that in Settings.` : `This chat runs only on ${inText(value)}. When that computer sleeps, the chat waits for it.`);
  const pick = (podId: PodId | undefined) => {
    setOpen(false);
    if (podId !== value) void saving.run(async () => { await onPick(podId); });
  };

  const row = (podId: PodId | undefined, text: string, detail?: string) => {
    const selected = podId === value;
    return <button key={podId ?? "auto"} type="button" role="menuitemradio" aria-checked={selected} onClick={() => pick(podId)}
      className={cx("flex h-8 items-center gap-2 rounded-lg px-2 text-left text-xs transition-colors hover:bg-hover", selected ? "bg-active text-fg" : "text-fg-2")}>
      <span className="min-w-0 flex-1 truncate font-medium">{text}</span>
      {detail && <span className="max-w-[130px] shrink-0 truncate text-2xs text-fg-3">{detail}</span>}
      {selected && <Check size={12} className="shrink-0 text-fg" />}
    </button>;
  };

  // Placed in the composer, not the button: it must stay on screen in a narrow chat.
  return <div ref={root} data-run-on={value ?? "auto"}>
    <button type="button" disabled={disabled || saving.busy} aria-haspopup="menu" aria-expanded={open}
      aria-label={`Run on: ${label}${value && away(value) ? " (offline)" : ""}`}
      title={waits || "Run on: the first computer of your order that is online"} onClick={() => setOpen((shown) => !shown)}
      className={cx("inline-flex h-7 max-w-[130px] items-center gap-1 rounded-lg px-2 text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-50", open && "bg-hover text-fg")}>
      {saving.busy ? <Spinner size={11} className="shrink-0" /> : value && away(value) ? <Dot tone="warn" /> : <Laptop size={12} className="shrink-0 text-fg-3" />}
      <span className="truncate max-[480px]:hidden">{label}</span>
      <ChevronDown size={11} className={cx("shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
    </button>
    {open && <div role="menu" aria-label="Run on"
      className="absolute right-2 bottom-12 z-40 flex w-[264px] max-w-[calc(100%-16px)] flex-col gap-0.5 rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in">
      <p className="px-2 pt-1 pb-1.5 text-2xs text-fg-3">Run on</p>
      {row(undefined, "Auto", next && `now ${inText(next)}`)}
      {computers.map((podId) => row(podId, computerName(podId, state), off(podId) ? "Runs no agents" : away(podId) ? "Offline" : undefined))}
      <p className="mt-1 border-t border-line px-2 pt-2 pb-1 text-2xs leading-relaxed text-fg-3">
        {waits || <>Another computer goes on when this one sleeps. <button type="button" className="text-fg-2 underline-offset-2 hover:text-fg hover:underline"
          onClick={() => { setOpen(false); state.openSettings("pods"); }}>Change the order</button></>}
      </p>
    </div>}
  </div>;
}
