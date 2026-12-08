import { KeyRound, ShieldAlert } from "lucide-react";
import { isWaiting, waitingLabel, type Waiting } from "../lib/attention";
import { cx, Pill } from "./ui";

/** Static amber pill for anything blocked on the owner: an approval, a secure-input request, or both. */
export function WaitingPill({ waiting, label, className }: { waiting: Waiting; label?: string; className?: string }) {
  if (!isWaiting(waiting)) return null;
  const Icon = waiting.approvals ? ShieldAlert : KeyRound;
  const parts = [
    waiting.approvals && `${waiting.approvals} pending ${waiting.approvals === 1 ? "approval" : "approvals"}`,
    waiting.secrets && `${waiting.secrets} secure-input ${waiting.secrets === 1 ? "request" : "requests"}`,
  ].filter(Boolean).join(" · ");
  return <Pill tone="warn" title={parts} className={cx("shrink-0 font-medium", className)}>
    <Icon size={11} strokeWidth={2.2} aria-hidden />{label ?? waitingLabel(waiting)}
  </Pill>;
}
