import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Keyboard, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { desktopPlatform } from "../lib/desktop-bridge";
import {
  findNavShortcutConflict,
  formatNavShortcut,
  navShortcutTargetLabel,
  setNavShortcutRecording,
  validateNavShortcut,
  type NavShortcutMap,
  type NavShortcutTargetKey,
} from "../lib/nav-shortcuts";
import { keyboardEventToAccelerator } from "../lib/shortcut-recorder";
import { useHelmStore } from "../store/useHelmStore";
import { cx, Modal } from "./ui";

const isMacPlatform = () => {
  const p = desktopPlatform();
  return p === "mac" || (p === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
};

export interface NavShortcutRecorderProps {
  /** Target key being configured (used to detect conflicts with other targets). */
  target?: NavShortcutTargetKey;
  /** Current accelerator value (e.g. `"Alt+S"`). */
  value?: string;
  /** All currently configured navigation shortcuts (defaults to the store's `navShortcuts`). */
  allShortcuts?: NavShortcutMap;
  /** Called with the new accelerator string, or `undefined` when cleared. */
  onChange: (accelerator: string | undefined) => void;
  /** Start recording immediately when mounted (used by the quick modal). */
  autoRecord?: boolean;
  /** Optional accessible name for the trigger button. */
  ariaLabel?: string;
  /** Compact inline style (for Settings table rows). */
  compact?: boolean;
  /** Override macOS formatting (primarily for tests). */
  isMac?: boolean;
}

/**
 * Click-to-record in-app keyboard shortcut control for any Web App, core screen, or project.
 * Pauses live navigation shortcut dispatch while capturing, validates against reserved editing keys,
 * and flags conflicts with another item or a built-in Helm shortcut.
 */
export function NavShortcutRecorder({
  target,
  value,
  allShortcuts,
  onChange,
  autoRecord = false,
  ariaLabel,
  compact = false,
  isMac = isMacPlatform(),
}: NavShortcutRecorderProps) {
  const { storeShortcuts, webApps, projects } = useHelmStore(useShallow((state) => ({
    storeShortcuts: state.navShortcuts,
    webApps: state.webApps,
    projects: state.projects,
  })));
  const shortcuts = allShortcuts ?? storeShortcuts;
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string>();
  const [warning, setWarning] = useState<string>();
  const [conflict, setConflict] = useState<{ accel: string; otherKey: NavShortcutTargetKey; otherLabel: string }>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const recordingRef = useRef(false);

  const setRecordingState = (next: boolean) => {
    if (recordingRef.current === next) return;
    recordingRef.current = next;
    setNavShortcutRecording(next);
    setRecording(next);
  };

  useEffect(() => {
    if (autoRecord) {
      setRecordingState(true);
      const id = window.setTimeout(() => buttonRef.current?.focus(), 0);
      return () => {
        window.clearTimeout(id);
        setRecordingState(false);
      };
    }
    return () => setRecordingState(false);
  }, [autoRecord]);

  const start = () => {
    setError(undefined);
    setWarning(undefined);
    setConflict(undefined);
    if (recording) {
      setRecordingState(false);
      return;
    }
    setRecordingState(true);
    window.setTimeout(() => buttonRef.current?.focus(), 0);
  };

  const stop = () => {
    setRecordingState(false);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();

    // Backspace / Delete without modifiers clears an existing shortcut while recording.
    if ((event.key === "Backspace" || event.key === "Delete") && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      stop();
      setError(undefined);
      setWarning(undefined);
      setConflict(undefined);
      onChange(undefined);
      return;
    }

    const captured = keyboardEventToAccelerator(event, isMac);
    if (!captured.ok) {
      if (captured.reason === "cancel") {
        stop();
        return;
      }
      if (captured.reason === "modifier-only") return;
      if (captured.reason === "needs-modifier") {
        setError(`Include ${isMac ? "⌘, ⌃, or ⌥" : "Ctrl or Alt"} (or use a Function key like F2).`);
      } else {
        setError("That key isn't supported as a shortcut. Try another combination.");
      }
      return;
    }

    const validation = validateNavShortcut(captured.accelerator, isMac);
    if (!validation.ok) {
      setError(validation.error);
      setConflict(undefined);
      setWarning(undefined);
      return;
    }

    const clashKey = findNavShortcutConflict(shortcuts, captured.accelerator, target, isMac);
    if (clashKey) {
      const otherLabel = navShortcutTargetLabel(clashKey, { webApps, projects });
      setError(undefined);
      setWarning(validation.warning);
      setConflict({ accel: captured.accelerator, otherKey: clashKey, otherLabel });
      stop();
      return;
    }

    setError(undefined);
    setConflict(undefined);
    setWarning(validation.warning);
    stop();
    onChange(captured.accelerator);
  };

  const formatted = formatNavShortcut(value, isMac);

  return (
    <div data-nav-shortcut-recorder={target ?? "draft"} className={cx("flex flex-col gap-1.5", compact && "items-end")}>
      <div className="flex items-center gap-1.5">
        <button
          ref={buttonRef}
          type="button"
          data-nav-shortcut-capture={target ?? "draft"}
          data-recording={recording || undefined}
          aria-label={ariaLabel ?? (formatted ? `Change shortcut (${formatted})` : "Record shortcut")}
          onClick={start}
          onBlur={stop}
          onKeyDown={handleKeyDown}
          className={cx(
            "inline-flex items-center gap-1.5 rounded-md border font-mono text-xs transition-colors",
            compact ? "h-7 px-2.5" : "h-8 px-3",
            recording
              ? "border-info bg-info-soft text-info ring-1 ring-info/40"
              : formatted
                ? "border-line-2 bg-field text-fg hover:border-fg-3 hover:bg-hover"
                : "border-line bg-field/60 text-fg-3 hover:border-line-2 hover:bg-hover hover:text-fg-2",
          )}
        >
          <Keyboard size={12} className="shrink-0 opacity-75" />
          <span>{recording ? "Press keys…" : formatted ?? "Set shortcut"}</span>
        </button>
        {formatted && !recording && (
          <button
            type="button"
            data-nav-shortcut-clear={target ?? "draft"}
            aria-label="Clear shortcut"
            title="Clear shortcut"
            onClick={() => {
              setError(undefined);
              setWarning(undefined);
              setConflict(undefined);
              onChange(undefined);
            }}
            className="icon-btn size-7 text-fg-3 hover:text-fg"
          >
            <X size={12} />
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className={cx("text-2xs text-bad", compact && "max-w-[280px] text-right")}>
          {error}
        </p>
      )}
      {conflict && (
        <div role="alert" data-nav-shortcut-conflict className={cx("flex flex-wrap items-center gap-2 text-2xs text-warn", compact && "justify-end")}>
          <span>
            <strong className="font-mono">{formatNavShortcut(conflict.accel, isMac)}</strong> is already used by{" "}
            <strong>{conflict.otherLabel}</strong>.
          </span>
          <button
            type="button"
            data-nav-shortcut-replace
            className="btn h-6 px-2 text-2xs"
            onClick={() => {
              const accel = conflict.accel;
              setConflict(undefined);
              onChange(accel);
            }}
          >
            Replace
          </button>
          <button
            type="button"
            className="btn btn-ghost h-6 px-1.5 text-2xs"
            onClick={() => setConflict(undefined)}
          >
            Cancel
          </button>
        </div>
      )}
      {!error && !conflict && warning && (
        <p className={cx("text-2xs text-warn", compact && "max-w-[280px] text-right")}>
          {warning}
        </p>
      )}
    </div>
  );
}

/**
 * Quick modal opened by right-clicking any sidebar Web App, core screen, or Project → "Set shortcut…".
 * Starts recording immediately so assigning a shortcut takes one key press.
 */
export function NavShortcutModal() {
  const { modal, navShortcuts, webApps, projects, setNavShortcut, openNavShortcutModal, openSettings, notify } = useHelmStore(useShallow((state) => ({
    modal: state.navShortcutModal,
    navShortcuts: state.navShortcuts,
    webApps: state.webApps,
    projects: state.projects,
    setNavShortcut: state.setNavShortcut,
    openNavShortcutModal: state.openNavShortcutModal,
    openSettings: state.openSettings,
    notify: state.notify,
  })));
  if (!modal) return null;

  const isMac = isMacPlatform();
  const label = modal.label ?? navShortcutTargetLabel(modal.target, { webApps, projects });
  const current = navShortcuts[modal.target];
  const close = () => openNavShortcutModal(undefined);

  return (
    <Modal
      title={`Shortcut for ${label}`}
      description={`Jump directly to ${label} from anywhere in Helm — even while locked inside another app or chat's tabs.`}
      width={420}
      onClose={close}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface px-3.5 py-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-fg-2">Press a key combination</span>
            <NavShortcutRecorder
              target={modal.target}
              value={current}
              autoRecord
              isMac={isMac}
              ariaLabel={`Shortcut for ${label}`}
              onChange={(accel) => {
                setNavShortcut(modal.target, accel);
                notify(accel ? `Shortcut for ${label}: ${formatNavShortcut(accel, isMac)}` : `Cleared shortcut for ${label}`);
                close();
              }}
            />
          </div>
          <p className="text-2xs text-fg-3">
            Examples: <span className="font-mono text-fg-2">{isMac ? "⌥ S" : "Alt + S"}</span>,{" "}
            <span className="font-mono text-fg-2">{isMac ? "⇧ ⌘ B" : "Ctrl + Shift + B"}</span>,{" "}
            <span className="font-mono text-fg-2">F2</span>. Press <span className="font-mono">Esc</span> to cancel or{" "}
            <span className="font-mono">Backspace</span> to clear.
          </p>
        </div>

        <div className="flex items-center justify-between border-t border-line pt-3">
          <button
            type="button"
            className="text-xs text-fg-3 hover:text-fg"
            onClick={() => {
              close();
              openSettings("shortcuts");
            }}
          >
            Manage all shortcuts…
          </button>
          <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </Modal>
  );
}
