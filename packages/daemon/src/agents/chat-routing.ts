import type { PromptMessage } from "@helm/core";
import type { AgentRole, Skill, Thread } from "@helm/protocol";

/** Prompts that genuinely need deep reasoning: long briefs or architecture / coding / debugging work. */
const DEEP_PROMPT = /\b(architect\w*|audit|debug\w*|implement\w*|migrat\w*|refactor\w*|investigat\w*|review\w*|design|root cause|code|bug|fix|build|optimi[sz]e)\b/i;

/** True when the latest owner prompt needs the role's full reasoning budget. */
export function isDeepPrompt(prompt: string): boolean {
  return prompt.length > 1200 || DEEP_PROMPT.test(prompt);
}

// The main model chooses the worker's skill and budget. Keep the same account,
// harness, grants and policy. Never rewrite the owner's saved configuration.
export function routeChat(role: AgentRole, thread: Thread, history: readonly PromptMessage[]): AgentRole {
  const config = role.modelConfig;
  const job = thread.handoff;
  const codex = config.provider === "acp" && config.acpPreset === "codex-acp";
  const openai = config.provider === "openai" && !config.baseUrl;
  const browser = job?.skill === "browser";
  const prompt = history.findLast((m) => m.authorType === "owner" || m.authorType === "team_member")?.content ?? "";
  if (!job && (thread.kind === "task_thread" || !prompt || !config.effort || config.effort === "none")) return role;
  // Explicit handoff effort wins; browser clicks / reads need little reasoning; routine chats step high → medium.
  const effort = job?.effort ?? (browser ? (config.effort && "low") : !job && config.effort === "high" && !isDeepPrompt(prompt) ? "medium" : config.effort);
  return { ...role, modelConfig: {
    ...config,
    ...(browser && (openai || codex) && { model: "gpt-6.1-terra", fast: true }),
    ...(config.effort !== "none" && effort && { effort }),
  } };
}

/** Token-saving tool discipline shared by every chat turn. */
const TOOL_DISCIPLINE = [
  "Tool discipline: use the fewest tool calls that answer the ask (a simple lookup takes about 2-8, not 30+).",
  "Skip speculative discovery (find ~, ls ~/.ssh, cli_list, helm_connector_list, mcp_list_tools) unless the current ask needs it, and never repeat discovery already answered in this thread.",
  "If a required integration, permission or repo is missing, state the exact gap briefly instead of looping through workarounds.",
].join(" ");

/**
 * Chat rules for a thread. A background handoff worker follows its skill: `skill` is the handoff
 * skill's row (its body becomes the worker's instructions); without one, a short built-in fallback.
 */
export function chatInstructions(thread: Thread, skill?: Pick<Skill, "slug" | "title" | "body">): string {
  const job = thread.handoff;
  const common = "Speak as Helm. Keep internal routing, role, model, effort and cost details out of ordinary replies.";
  if (job) return [common,
    "Complete the supplied brief here. Your answer returns to the originating conversation automatically. Do not forward it yourself or spawn another chat.",
    skill?.body.trim() ? `## Skill: ${skill.slug}\n${skill.body.trim()}` :
    job.skill === "browser" ? "Handle browser work only. Use browser tools and report observations with sources." :
    job.skill === "builder" ? "Build and verify the requested change. Report the result, checks and limitations." :
    "Work within the brief. State any blockers precisely.",
    TOOL_DISCIPLINE,
  ].join("\n");
  return [common,
    "For ongoing work, find a matching project with helm_project_list. Reuse it. If a distinct ongoing area needs a project, create one with helm_project_create. Leave one-offs ungrouped.",
    "Use helm_handoff for independent project work, substantial builds and multi-step browser tasks when available. Choose the appropriate skill and reasoning effort. Give only the relevant context. Tell the user briefly what started, then stop. When it finishes you are woken here with its report, to check it and tell the owner what it means.",
    "When the user wants something in a separate, new or different chat, thread or task, or wants to discuss it elsewhere, they mean to carry on there: use helm_thread_create with a brief (and taskId when there is a task), not helm_handoff. Reply with its link and leave that topic to the new chat. If a background chat you already started should have been separate, use helm_thread_detach.",
    "For a quick single-tab read or screenshot, act directly instead of handing off. When you do hand off, do it right away with the tab reference and brief rather than exploring first.",
    "For a follow-up, consult prior handoff results here first. helm_thread_read only peeks at a thread's status and latest message; to ask it a question, request a summary or redirect it, use helm_thread_send on the original thread (interrupt: true to cancel and redirect a running turn). To explore an alternative without disturbing a chat, fork it with helm_thread_branch. Do not create duplicate work. Keep ordinary questions here.",
    TOOL_DISCIPLINE,
  ].join("\n");
}
