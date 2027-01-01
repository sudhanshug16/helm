import { z } from "zod";
import type { ToolRegistry } from "../agents/tool-registry";
import type { RunContinuity } from "./index";

export const WAIT_TOOL = "helm_wait_for_computer";

/** How an agent that went on with a turn here says that only the computer before this one can finish it. */
export function registerWaitTool(tools: ToolRegistry, continuity: () => RunContinuity): void {
  const description = "Only for a turn that came here from another computer (<helm-go-on> says so): let it wait for that computer, because going on here could do something twice or needs what is only there.";
  tools.register({
    name: WAIT_TOOL, title: "Wait for a computer", description, input: z.object({}), readOnly: true,
    run: async (_input, { runId }) => {
      const name = runId && continuity().waitForBefore(runId);
      if (!name) throw new Error("This turn did not come from another computer, so there is none to wait for.");
      return {
        waitingFor: name,
        next: `Do nothing more here. End your turn now with one or two sentences to the owner: what has to wait, and that "We can go on when ${name} is online again." Helm goes on with this turn there by itself.`,
      };
    },
  });
}
