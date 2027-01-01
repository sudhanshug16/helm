import type { HelmCore } from "@helm/core";
import type { AgentRun } from "@helm/protocol";

/** What the agent is told about the trigger that started `run`. Undefined when the message says it all. */
export function triggerNote(_core: HelmCore, _run: AgentRun, _now: Date): string | undefined {
  return undefined;
}
