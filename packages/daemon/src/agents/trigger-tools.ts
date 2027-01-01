import type { HelmCore } from "@helm/core";
import type { Triggers } from "../triggers";
import type { ToolRegistry } from "./tool-registry";

/** `helm_schedule_*`. */
export function registerTriggerTools(_registry: ToolRegistry, _deps: { core: HelmCore; triggers: Triggers }): void {}
