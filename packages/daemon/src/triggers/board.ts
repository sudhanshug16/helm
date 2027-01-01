import type { HelmCore } from "@helm/core";
import type { DaemonSystemMethods, DaemonSystemOutput } from "@helm/protocol";
import type { z } from "zod";

/** Start a task from Work in its own chat. Sending the same `requestId` again answers with the first run. */
export function dispatchTask(_core: HelmCore, _input: z.output<(typeof DaemonSystemMethods)["board.dispatch"]["input"]>): DaemonSystemOutput<"board.dispatch"> {
  throw new Error("not built yet");
}
