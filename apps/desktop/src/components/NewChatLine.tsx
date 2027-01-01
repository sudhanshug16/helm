import { useEffect, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useWaiting } from "../lib/when-live";
import { useHelmStore } from "../store/useHelmStore";

/** Pressing it leaves the cursor in the field. */
const Act = ({ run, disabled, children }: { run: () => void; disabled?: boolean; children: ReactNode }) =>
  <button type="button" disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={run}
    className="ml-1.5 text-fg-2 hover:text-fg disabled:opacity-50">{children}</button>;

/**
 * The one line at New Chat's field while its message waits for helmd, or helmd is away. `text` is for a live region that is
 * always there: one that appears with its words may not be read out.
 */
export function useNewChatLine(on: boolean): { text?: string; line?: ReactNode } {
  const { offline, probing, retryNow } = useHelmStore(useShallow((state) => ({
    offline: state.mode === "offline", probing: state.probing, retryNow: state.retryNow,
  })));
  const takeBack = useWaiting((state) => state.takeBack);
  // The message goes nowhere once its field is gone: what is not on screen must not be sent. Its words are kept as a draft.
  useEffect(() => on ? () => useWaiting.getState().takeBack?.() : undefined, [on]);
  const showWaiting = Boolean(takeBack);
  const text = showWaiting ? "Waiting for Helm… Keep this page open." : on && offline ? "Helm isn’t running." : undefined;
  // It is nearly always over in a blink, and the words would only flash.
  return text ? { text, line: <span data-new-chat-line className="animate-late"><span aria-hidden>{text}</span>
    {takeBack && <Act run={takeBack}>Take back</Act>}
    {on && offline && <Act run={retryNow} disabled={probing}>Retry</Act>}</span> } : {};
}
