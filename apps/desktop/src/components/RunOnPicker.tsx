import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Check, ChevronDown, Laptop } from "lucide-react";
import { formatComputerFacts, pickPod, resolveComputerFacts, type PodId, type RunOn } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { computerName, podMachineLabel } from "../lib/pod-config";
import { computerOrder, podAway } from "../lib/run-place";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Dot, Spinner, Toggle, useAction, useDismiss } from "./ui";

const MENU_WIDTH = 264;
const VIEWPORT_PAD = 12;
const MENU_GAP = 4;

/** Compute viewport-clamped `fixed` coordinates for the Run on menu so it never clips or leaves the window. */
export function positionRunOnMenu(
  trigger: { left: number; right: number; top: number; bottom: number },
  viewport: { width: number; height: number },
  menuHeight: number,
  placement: "up" | "down",
): { left: number; width: number; top?: number; bottom?: number; maxHeight: number } {
  const width = Math.min(MENU_WIDTH, Math.max(180, viewport.width - VIEWPORT_PAD * 2));
  const alignRight = placement === "up" || trigger.left + width > viewport.width - VIEWPORT_PAD;
  const rawLeft = alignRight ? trigger.right - width : trigger.left;
  const left = Math.max(VIEWPORT_PAD, Math.min(rawLeft, viewport.width - width - VIEWPORT_PAD));

  const spaceBelow = Math.max(0, viewport.height - trigger.bottom - VIEWPORT_PAD - MENU_GAP);
  const spaceAbove = Math.max(0, trigger.top - VIEWPORT_PAD - MENU_GAP);
  const openUp = placement === "up"
    ? (spaceAbove >= Math.min(menuHeight, 180) || spaceAbove >= spaceBelow)
    : (spaceBelow < menuHeight && spaceAbove > spaceBelow);

  if (openUp) {
    return {
      left,
      width,
      bottom: Math.max(VIEWPORT_PAD, viewport.height - trigger.top + MENU_GAP),
      maxHeight: Math.max(120, spaceAbove),
    };
  }
  return {
    left,
    width,
    top: Math.max(VIEWPORT_PAD, trigger.bottom + MENU_GAP),
    maxHeight: Math.max(120, spaceBelow),
  };
}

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
  const state = useHelmStore(useShallow(({ pods, podNames, computers, computerFacts, podConfig, origin, connectedPodId, placement: runPlacement, openSettings }) =>
    ({ pods, podNames, computers, computerFacts, podConfig, origin, connectedPodId, placement: runPlacement, openSettings })));
  const { placement: runPlacement, connectedPodId } = state;
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const saving = useAction();

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  }, []);

  const dismiss = useCallback(() => {
    const inside = Boolean(root.current?.contains(document.activeElement));
    closeMenu(inside);
  }, [closeMenu]);

  useDismiss(root, open, dismiss);

  const reposition = useCallback(() => {
    const button = triggerRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const measuredHeight = menuRef.current?.scrollHeight || 280;
    const pos = positionRunOnMenu(rect, { width: window.innerWidth, height: window.innerHeight }, measuredHeight, placement);
    setMenuStyle({
      position: "fixed",
      left: pos.left,
      width: pos.width,
      ...(pos.top !== undefined ? { top: pos.top } : {}),
      ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
      maxHeight: pos.maxHeight,
    });
  }, [placement]);

  useLayoutEffect(() => {
    if (!open) { setMenuStyle(undefined); return; }
    reposition();
  }, [open, reposition, value]);

  useEffect(() => {
    if (!open) return;
    const update = () => reposition();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, reposition]);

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
    if (close) closeMenu(true);
    if (!same(nextValue, value)) void saving.run(async () => { await onPick(nextValue); });
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const focusables = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"], input:not(:disabled)') ?? [])];
    if (!focusables.length) return;
    event.preventDefault();
    const index = focusables.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = index < 0 ? (delta > 0 ? 0 : focusables.length - 1) : (index + delta + focusables.length) % focusables.length;
    focusables[nextIndex]?.focus();
  };

  const row = (podId: PodId | undefined, text: string, detail?: string, title?: string) => {
    const selected = podId ? value?.podId === podId : !value;
    return <button key={podId ?? "auto"} type="button" role="menuitemradio" aria-checked={selected} title={title}
      onClick={() => pick(podId ? { podId, only: value?.only ?? true } : undefined)}
      className={cx("flex h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-left text-xs transition-colors hover:bg-hover", selected ? "bg-active text-fg" : "text-fg-2")}>
      <span className="min-w-0 flex-1 truncate font-medium">{text}</span>
      {detail && <span className="max-w-[130px] shrink-0 truncate text-2xs text-fg-3">{detail}</span>}
      {selected && <Check size={12} className="shrink-0 text-fg" />}
    </button>;
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    if (!open) setOpen(true);
    requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]')?.focus();
    });
  };

  const fallbackClass = placement === "down"
    ? "absolute right-0 top-[calc(100%+4px)] w-[264px] max-w-[calc(100vw-24px)]"
    : "absolute right-2 bottom-12 w-[264px] max-w-[calc(100%-16px)]";

  return <div ref={root} className={placement === "down" ? "relative inline-block" : undefined} data-run-on={value ? `${value.podId}:${value.only ? "only" : "first"}` : "auto"}>
    <button ref={triggerRef} type="button" disabled={disabled || saving.busy} aria-haspopup="menu" aria-expanded={open}
      aria-label={`Run on: ${label}${value && !value.only ? " (first)" : ""}${value && away(value.podId) ? " (offline)" : ""}`}
      title={waits || "Run on: the first computer of your order that is online"} onClick={() => setOpen((shown) => !shown)} onKeyDown={onTriggerKeyDown}
      className={cx(
        placement === "down"
          ? "field inline-flex h-7 max-w-full items-center gap-1.5 px-2 text-xs text-fg-2 transition-colors hover:text-fg disabled:opacity-50"
          : "inline-flex h-7 max-w-[176px] items-center gap-1 rounded-lg px-2 text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-50",
        open && "bg-hover text-fg",
      )}>
      {saving.busy ? <Spinner size={11} className="shrink-0" /> : value && away(value.podId) ? <Dot tone="warn" /> : <Laptop size={12} className="shrink-0 text-fg-3" />}
      <span className={cx("truncate", placement === "up" && "max-[480px]:hidden")}>{label}{value && !value.only ? " (first)" : ""}</span>
      <ChevronDown size={11} className={cx("shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
    </button>
    {open && <div ref={menuRef} role="menu" aria-label="Run on" style={menuStyle} onKeyDown={onMenuKeyDown}
      className={cx("z-50 flex flex-col gap-0.5 overflow-y-auto rounded-xl border border-line-2 bg-raised p-1.5 shadow-pop animate-pop-in", !menuStyle && fallbackClass)}>
      <p className="px-2 pt-1 pb-1.5 text-2xs text-fg-3">Run on</p>
      {row(undefined, "Auto", next && `now ${inText(next)}`)}
      {computers.map((podId) => {
        const facts = formatComputerFacts(resolveComputerFacts({
          podId,
          pod: state.pods.find((item) => item.id === podId),
          facts: state.computerFacts[podId],
        }));
        return row(podId, computerName(podId, state), off(podId) ? "Runs no agents" : away(podId) ? "Offline" : undefined, facts.summary);
      })}
      {value && <div className="mt-1 border-t border-line px-2 pt-2 pb-1">
        <Toggle checked={value.only} disabled={disabled || saving.busy} onChange={(only) => pick({ podId: value.podId, only }, false)}
          label={<span className="text-xs font-medium text-fg">Only this computer</span>}
          description={value.only ? "Waits when offline" : "Another computer takes over if offline"} />
      </div>}
      <p className="mt-1 border-t border-line px-2 pt-2 pb-1 text-2xs leading-relaxed text-fg-3">
        {waits || <>Another computer goes on when this one sleeps. <button type="button" className="text-fg-2 underline-offset-2 hover:text-fg hover:underline"
          onClick={() => { closeMenu(); state.openSettings("pods"); }}>Change the order</button></>}
      </p>
    </div>}
  </div>;
}
