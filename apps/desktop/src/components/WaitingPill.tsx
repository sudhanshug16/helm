import { KeyRound } from "lucide-react";
import { isWaiting, waitingLabel, type Waiting } from "../lib/attention";
import { cx, Pill } from "./ui";

/** Static amber pill for anything blocked on the owner: a secure-input request. */
export function WaitingPill({ waiting, label, className }: { waiting: Waiting; label?: string; className?: string }) {
  if (!isWaiting(waiting)) return null;
  const title = `${waiting.secrets} secure-input ${waiting.secrets === 1 ? "request" : "requests"}`;
  return <Pill tone="warn" title={title} className={cx("shrink-0 font-medium", className)}>
    <KeyRound size={11} strokeWidth={2.2} aria-hidden />{label ?? waitingLabel(waiting)}
  </Pill>;
}
