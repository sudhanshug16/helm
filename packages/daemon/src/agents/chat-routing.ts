import type { AgentRole, Thread, ThreadMessage } from "@helm/protocol";

// The main model chooses the worker's skill and budget. Keep the same account,
// harness, grants and policy. Never rewrite the owner's saved configuration.
export function routeChat(role: AgentRole, thread: Thread, history: ThreadMessage[]): AgentRole {
  const config = role.modelConfig;
  const job = thread.handoff;
  const codex = config.provider === "acp" && config.acpPreset === "codex-acp";
  const openai = config.provider === "openai" && !config.baseUrl;
  const browser = job?.skill === "browser";
  const prompt = history.findLast((m) => m.authorType === "owner" || m.authorType === "team_member")?.content ?? "";
  const deep = prompt.length > 1200 || /\b(architect|audit|debug|implement|migrate|refactor|investigate|review)\b/i.test(prompt);
  const brief = prompt.length < 180 && /^(hi|hello|thanks|summarize|list|show|when|where|which)\b/i.test(prompt.trim());
  if (!job && (thread.kind === "task_thread" || !prompt || !config.effort || config.effort === "none")) return role;
  const effort = job?.effort ?? (deep ? "high" : brief ? "medium" : config.effort);
  return { ...role, modelConfig: {
    ...config,
    ...(browser && (openai || codex) && { model: "gpt-6.1-terra", fast: true }),
    ...(config.effort !== "none" && { effort }),
  } };
}

export function chatInstructions(thread: Thread): string {
  const job = thread.handoff;
  const common = "Speak as Helm. Keep internal routing, role, model, effort and cost details out of ordinary replies.";
  if (job) return [common,
    "Complete the supplied brief here. Your answer returns to the originating conversation automatically. Do not forward it yourself or spawn another chat.",
    job.skill === "browser" ? "Handle browser work only. Use browser tools and report observations with sources." :
    job.skill === "builder" ? "Build and verify the requested change. Report the result, checks and limitations." :
    "Work within the brief. State any blockers precisely.",
  ].join("\n");
  return [common,
    "For ongoing work, find a matching project with helm_project_list. Reuse it. If a distinct ongoing area needs a project, create one with helm_project_create. Leave one-offs ungrouped.",
    "Use helm_handoff for independent project work, substantial builds and browser tasks when available. Choose the appropriate skill and reasoning effort. Give only the relevant context. Tell the user briefly what started, then stop. Results return here automatically.",
    "For a follow-up, consult prior handoff results or use helm_thread_read and helm_thread_send on the original thread. Do not create duplicate work. Keep ordinary questions here.",
  ].join("\n");
}
