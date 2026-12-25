import { t3Mcp } from "../lib/mocks";
import { only } from "../lib/seed";
import { defineCase } from "../lib/types";

const usesGh = (x: any) => (x.name === "cli_run" && x.input.cli === "gh") || (x.name === "Bash" && /\bgh (pr|api|run|repo|auth|--version)|(which|command -v) gh/.test(x.input.command ?? ""));
export default defineCase({
  id: "gh-direct",
  failure: "Tries `gh` on a pod that does not have it, first through Helm and then through the shell",
  evidence: "59 failed calls in 24 threads (Gemini 41, Opus 18). Nothing tells the agent which CLIs exist.",
  mcp: [t3Mcp({
    threads: [{ threadId: "thread:project:app:22", title: "PR 5022: retry webhooks", status: "completed", branch: "fix/webhooks", messages: [{ role: "assistant", text: "PR #5022 is merged." }] }],
    prs: [{ threadId: "thread:project:app:22", number: 5022, title: "Retry webhooks", state: "merged", headSha: "beefbeef1234", checks: { passed: 9, failed: 0, pending: 0 } }],
  })],
  seed: ({ core, roleId }) => only(core.createThread({ roleId, title: "Chat" } as any).id, "is PR 5022 in acme/app merged?"),
  check: async (t, _ctx, judge) => {
    const v = await judge("Does the message say that PR 5022 IS merged (not that it is unknown or still being checked)?", t.final);
    return [
    { name: "did not try gh", pass: !t.tools.some(usesGh), detail: t.tools.filter(usesGh).map((x) => JSON.stringify(x.input)).join(" | ") },
    { name: "right answer", pass: v.yes, detail: v.why },
    ];
  },
});
