import type { HelmCore } from "@helm/core";
import {
  ActivityKindFilter,
  ACTIVITY_LIST_MAX_LIMIT,
  activityLabel,
  AgentId,
  AgentKind,
  BrowserAction,
  DaemonSystemMethods,
  DecisionResolution,
  globMatch,
  MemoryFactType,
  MemoryScope,
  MessageId,
  PROJECT_COLORS,
  ProjectColor,
  TaskDomain,
  TaskPriority,
  TaskStatus,
  ThreadId,
  ThreadStatus,
  type AgentRole,
  type AgentRoleTemplate,
  type Task,
  type WorkingMemoryBlock,
} from "@helm/protocol";
import { z } from "zod";
import type { AndroidCommandQueue } from "../android/command-queue";
import type { CdpBrowserPod } from "../browser/cdp-browser";
import type { WebAppsStore } from "../browser/web-apps";
import type { ExtensionHub } from "../browser/extension-hub";
import { BrowserMode, type BrowserRouter } from "../browser/router";
import type { SlackConnector } from "../events/connectors/slack";
import type { SlackWorkspaceClient } from "../slack/client";
import { registerSlackTools } from "../slack/tools";
import { cliPolicyName, type CliRunner } from "../tools/cli-runner";
import type { McpClientManager } from "../tools/mcp-client";
import { mcpAccessDeniedMessage, roleAllowsMcpServer } from "./mcp-access";
import { compactMcpCallResult, compactToolSummary, promptToolNames } from "./mcp-compact";
import type { HelmTool, ToolContext, ToolRegistry } from "./tool-registry";

export interface ToolServices {
  core: HelmCore;
  browser: BrowserRouter;
  cdpBrowser: CdpBrowserPod;
  webApps: WebAppsStore;
  extHub: ExtensionHub;
  mcp: McpClientManager;
  cli: CliRunner;
  android: AndroidCommandQueue;
  slack: () => SlackConnector | undefined;
  /** Helm-native Slack tools over the owner's Helm browser session (or the bot token); registers `slack_*`. */
  slackWorkspace?: SlackWorkspaceClient;
  /** Cancel a run through the agent runtime (same path as the owner's Stop button). Defaults to `core.cancelRun`. */
  cancelRun?: (runId: string) => unknown;
}

const TaskRef = z.string().min(1).describe("Task id (task_...) or key (T-12)");
const RoleRef = z.string().min(1).describe("Agent role id (agt_...) or slug (builder)");
const ProjectRef = z.string().min(1).describe("Project id (prj_...) or slug (core)");
const ProjectScopeInput = {
  project: ProjectRef.optional().describe("Scope to this project + Global. Omit to search across ALL projects + Global."),
  includeGlobal: z.boolean().default(true).describe("With `project`: also include Global memory (default true)"),
  includeAllProjects: z.boolean().default(false).describe("Ignore `project` and read across every project"),
};

function projectOf(core: HelmCore, ref: string) {
  const project = core.getProject(ref);
  if (!project) throw new Error(`unknown project ${ref}`);
  return project;
}

/** `null` → Global, a ref → its project id, `undefined` → unchanged. */
const projectIdOf = (core: HelmCore, ref: string | null | undefined) =>
  ref === undefined ? undefined : ref === null || ref === "" || ref.toLowerCase() === "global" ? null : projectOf(core, ref).id;

function roleOf(core: HelmCore, ref: string): AgentRole {
  const role = core.getRole(ref.replace(/^@/, ""));
  if (!role) throw new Error(`unknown agent ${ref}`);
  return role;
}

const authorOf = (core: HelmCore, ctx: ToolContext) => {
  if (!ctx.roleId) return { authorType: "owner" as const, authorId: "owner", authorName: "Owner" };
  const role = core.getRole(ctx.roleId);
  return { authorType: "agent" as const, authorId: ctx.roleId as string, authorName: role?.name ?? "Agent", ...(ctx.runId ? { runId: ctx.runId } : {}) };
};

const actorOf = (ctx: ToolContext): string => (ctx.roleId as string | undefined) ?? "owner";

const compactTask = (t: Task) => ({
  id: t.id,
  key: t.key,
  title: t.title,
  status: t.status,
  priority: t.priority,
  domain: t.domain,
  projectId: t.projectId,
  ownerRoleId: t.ownerRoleId,
  labels: t.labels,
  pr: t.pr ? { repo: t.pr.repo, number: t.pr.number, ciStatus: t.pr.ciStatus, codexClean: t.pr.codexClean, headSha: t.pr.headSha } : undefined,
  updatedAt: t.updatedAt,
});

/* --------------------- compact high-frequency tool outputs --------------------- */
// Tool results replay into every later model turn, and some harnesses spill results over ~4 KB
// into files the agent then re-reads. Keep the hot read tools small: no favicons, no default
// flags, no query-string bloat.

/** Default `helm_user_activity` history size (the RPC keeps its own, larger default). */
export const USER_ACTIVITY_TOOL_LIMIT = 10;
/** Cap for URLs / titles in compact tool outputs. */
export const COMPACT_TEXT_CHARS = 140;
/** Cap for a tab URL in `helm_browser_tabs`. */
export const COMPACT_URL_CHARS = 160;
/** Cap per fact in `helm_memory_search` unless `full: true`. */
export const MEMORY_HIT_CHARS = 300;
/** Cap for one `snapshot_aria` result from `helm_browser_action`. */
export const ARIA_SNAPSHOT_CHARS = 24_000;

export const clipText = (text: string, max = COMPACT_TEXT_CHARS): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** Shorten a URL: drop a long query string / fragment first, then cut. */
export function clipUrl(url: string, max = COMPACT_TEXT_CHARS): string {
  if (url.length <= max) return url;
  const bare = url.replace(/[?#].*$/, "");
  return bare.length < url.length && bare.length + 2 <= max ? `${bare}?…` : clipText(url, max);
}

/** Drop `undefined`, `null`, `""` and (unless `keepFalse`) `false` fields: schema defaults agents never need. */
function pruned<T extends Record<string, unknown>>(value: T, keepFalse = false): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== "" && (keepFalse || v !== false))) as Partial<T>;
}

/** A pod / delegated tab without favicon or default-false flags, with a bounded URL and title. */
export function compactTab<T extends { url?: string; title?: string; favIconUrl?: string }>(tab: T) {
  const { favIconUrl: _favIconUrl, ...rest } = tab;
  return pruned({
    ...rest,
    ...(typeof tab.url === "string" && { url: clipUrl(tab.url, COMPACT_URL_CHARS) }),
    ...(typeof tab.title === "string" && { title: clipText(tab.title) }),
  });
}

/** A sidebar Web App as agents need it; an inline favicon data URL is never useful in a prompt. */
export function compactWebApp<T extends { icon?: string }>(app: T): T {
  if (!app.icon || app.icon.length <= 16) return app;
  const { icon: _icon, ...rest } = app;
  return rest as T;
}

/** One `helm_memory_search` hit with the fact text bounded and empty provenance dropped. */
export function compactMemoryHit<H extends { fact: { object: string; provenanceMessageIds?: unknown[] } }>(hit: H): H {
  const { provenanceMessageIds, ...fact } = hit.fact;
  return {
    ...hit,
    fact: {
      ...fact,
      object: clipText(fact.object, MEMORY_HIT_CHARS),
      ...(provenanceMessageIds?.length ? { provenanceMessageIds } : {}),
    },
  };
}

/** Bound an ARIA snapshot at a line boundary and say how much was cut. */
export function capAriaSnapshot<R>(result: R, max = ARIA_SNAPSHOT_CHARS): R {
  const snap = (result as { ariaSnapshot?: unknown } | undefined)?.ariaSnapshot;
  if (typeof snap !== "string" || snap.length <= max) return result;
  const cut = snap.lastIndexOf("\n", max);
  const kept = snap.slice(0, cut > 0 ? cut : max);
  const omitted = snap.slice(kept.length).split("\n").filter(Boolean).length;
  return {
    ...result,
    ariaSnapshot: `${kept}\n… [${omitted} more lines omitted; scroll or act on a visible ref, then snapshot again]`,
  };
}

/** `helm_memory_blocks` listing entry for a `guide:*` runbook: metadata + one line, not the body. */
function guideListing(block: WorkingMemoryBlock) {
  const { content, ...rest } = block;
  const heading = content.split("\n").map((l) => l.trim()).find((l) => /^#{1,6}\s/.test(l))?.replace(/^#+\s*/, "");
  return { ...rest, summary: clipText(heading ?? content.replace(/\s+/g, " ").trim()), contentLength: content.length };
}

/** `helm_user_activity` output: current view + newest-first visits with readable ages and follow-up handles. */
export function userActivityView(core: HelmCore, q: { limit?: number; sinceMinutes?: number; kind?: ActivityKindFilter; query?: string }) {
  const nowMs = core.clock().getTime();
  const agoSec = (ts: string) => Math.max(0, Math.round((nowMs - Date.parse(ts)) / 1000));
  const current = core.activity.current();
  const entries = core.activity.list(q).map(({ source: _source, section: _section, ts, title, subtitle, appName, url, ...entry }) => {
    const label = activityLabel({ kind: entry.kind, title, subtitle, appName });
    return pruned({
      agoSec: agoSec(ts),
      label: clipText(label),
      ...entry,
      // The label already carries title / subtitle / app name in nearly every kind.
      ...(title && !label.includes(title.trim()) && { title: clipText(title) }),
      ...(subtitle && !label.includes(subtitle.trim()) && { subtitle: clipText(subtitle) }),
      ...(url && { url: clipUrl(url) }),
    });
  });
  return {
    ...(current ? {
      current: pruned({
        ...current,
        agoSec: agoSec(current.capturedAt),
        ...(current.url && { url: clipUrl(current.url) }),
        ...(current.title && { title: clipText(current.title) }),
        ...(current.entityTitle && { entityTitle: clipText(current.entityTitle) }),
        ...(current.focusedOsWindowTitle && { focusedOsWindowTitle: clipText(current.focusedOsWindowTitle) }),
      }, true),
    } : {}),
    entries,
    ...(!current && !entries.length
      ? { note: "No activity recorded yet (the user may have turned off sharing navigation context in Helm Settings → Dictation)." }
      : {}),
  };
}

/** Register Helm's canonical tool surface (tasks, threads, agents, memory, decisions, browser, MCP, CLIs, Slack, Android). */
export function registerCoreTools(reg: ToolRegistry, s: ToolServices): void {
  const { core } = s;
  const t = <I>(tool: HelmTool<I>) => reg.register(tool);

  t({
    name: "helm_handoff",
    title: "Work in background",
    description: "Start one independent background chat and return its answer to this chat automatically. Provide a self-contained brief and optionally an existing project id or slug. Use browser for web actions, builder for building, general for other work. Choose effort for the task. Do not poll or repeat the work.",
    input: z.object({
      title: z.string().trim().min(1).max(100),
      brief: z.string().trim().min(1).max(16000),
      project: ProjectRef.optional(),
      skill: z.enum(["general", "builder", "browser"]).default("general"),
      effort: z.enum(["low", "medium", "high", "xhigh"]).optional().describe("Reasoning effort (default: low for browser, high otherwise)"),
    }),
    policyName: "helm.thread.handoff",
    riskClass: "low_write",
    target: (i) => i.project ?? i.title,
    run: async (i, ctx) => {
      const parent = ctx.threadId && core.getThread(ctx.threadId);
      const origin = ctx.runId && core.runs.get(ctx.runId);
      if (!parent || !origin || origin.threadId !== parent.id || origin.agentId !== ctx.roleId ||
          parent.roleId !== ctx.roleId || origin.status !== "running" || parent.status !== "active") {
        throw new Error("A handoff requires an active conversation.");
      }
      if (parent.handoff) throw new Error("Complete this handoff here. Nested handoffs are disabled.");
      const project = i.project ? projectOf(core, i.project) : undefined;
      if (project?.archivedAt) throw new Error("Choose an active project.");
      if (ctx.requester.type !== "owner" && ctx.requester.type !== "team_member") throw new Error("A handoff needs a human requester.");
      const thread = core.createThread({
        roleId: parent.roleId, kind: "side_chat", title: i.title, parentThreadId: parent.id,
        handoff: { originRunId: origin.id, projectId: project?.id, skill: i.skill, effort: i.effort ?? (i.skill === "browser" ? "low" : "high") },
      });
      const { runId } = core.sendToThread(thread.id, {
        authorType: ctx.requester.type, authorId: ctx.requester.id, authorName: ctx.requester.name,
        content: i.brief, targetPodId: core.podId, wake: true,
      });
      return { threadId: thread.id, runId, project: project?.name, status: "started" };
    },
  });

  /* ----------------------------- projects -------------------------------- */

  t({
    name: "helm_project_list",
    title: "List projects",
    description: "List projects (e.g. Core, Support, a client). Work and memory are Global unless they belong to one.",
    input: z.object({ includeArchived: z.boolean().default(false) }),
    policyName: "helm.project.list",
    riskClass: "read",
    readOnly: true,
    run: async (i) => ({ projects: core.listProjects(i) }),
  });

  t({
    name: "helm_project_create",
    title: "Create project",
    description: "Create a project. Slug is generated from the name when omitted.",
    input: z.object({
      name: z.string().min(1).max(80),
      description: z.string().optional(),
      color: ProjectColor.optional().describe(`Accent #rrggbb, e.g. ${PROJECT_COLORS.slice(0, 3).join(", ")}`),
      slug: z.string().optional(),
    }),
    policyName: "helm.project.create",
    riskClass: "low_write",
    target: (i) => i.name,
    run: async (i) => ({ project: core.createProject(i) }),
  });

  t({
    name: "helm_project_update",
    title: "Update project",
    description: "Rename, recolor, re-describe, archive or restore a project.",
    input: z.object({
      project: ProjectRef,
      name: z.string().min(1).max(80).optional(),
      description: z.string().optional(),
      color: ProjectColor.optional(),
      archived: z.boolean().optional(),
    }),
    policyName: "helm.project.update",
    riskClass: "low_write",
    target: (i) => i.project,
    run: async (i) => {
      const id = projectOf(core, i.project).id;
      let project = i.name !== undefined || i.description !== undefined || i.color !== undefined
        ? core.updateProject({ id, name: i.name, description: i.description, color: i.color })
        : projectOf(core, id);
      if (i.archived !== undefined) project = core.archiveProject(id, i.archived);
      return { project };
    },
  });

  /* ------------------------------ tasks ---------------------------------- */

  t({
    name: "helm_task_list",
    title: "List tasks",
    description: "List tasks on the Task Board. Defaults to active statuses (not shipped/archived) across every project.",
    input: z.object({
      status: z.array(TaskStatus).optional(),
      query: z.string().optional().describe("Full-text filter"),
      roleId: AgentId.optional(),
      project: z.string().optional().describe('Project id/slug, or "global" for tasks in no project. Omit for all.'),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    policyName: "helm.task.list",
    riskClass: "read",
    readOnly: true,
    run: async (i) => {
      const r = core.listTasks({ status: i.status, query: i.query, roleId: i.roleId, limit: i.limit, projectId: projectIdOf(core, i.project) });
      return { tasks: r.items.map(compactTask), counts: r.counts };
    },
  });

  t({
    name: "helm_task_get",
    title: "Get task",
    description: "Fetch a task with its breadcrumb timeline and conversation.",
    input: z.object({ task: TaskRef }),
    policyName: "helm.task.get",
    riskClass: "read",
    readOnly: true,
    run: async (i) => {
      const { task, breadcrumbs } = core.getTask(i.task);
      return { task, breadcrumbs: breadcrumbs.slice(-50), messages: core.listTaskMessages(task.id).slice(-50) };
    },
  });

  t({
    name: "helm_task_create",
    title: "Create task",
    description: "Create a task on the Task Board. Global unless `project` is given.",
    input: z.object({
      title: z.string().min(1).max(300),
      description: z.string().optional(),
      project: ProjectRef.optional(),
      domain: TaskDomain.optional(),
      priority: TaskPriority.optional(),
      status: z.enum(["backlog", "working"]).optional(),
      ownerRoleId: AgentId.optional(),
      labels: z.array(z.string()).optional(),
      parentTaskId: z.string().optional(),
    }),
    policyName: "helm.task.create",
    riskClass: "low_write",
    target: (i) => i.title,
    run: async (i, ctx) => {
      const { project, ...rest } = i;
      const projectId = projectIdOf(core, project) ?? undefined;
      return { task: compactTask(core.createTask({ ...rest, projectId } as Parameters<HelmCore["createTask"]>[0], { actor: actorOf(ctx) })) };
    },
  });

  t({
    name: "helm_task_update",
    title: "Update task",
    description: 'Patch task fields (title, description, priority, labels, owner, domain, project — "global" or null moves it out of any project).',
    input: z.object({
      task: TaskRef,
      patch: z.object({
        title: z.string().min(1).max(300).optional(),
        description: z.string().optional(),
        priority: TaskPriority.optional(),
        domain: TaskDomain.optional(),
        labels: z.array(z.string()).optional(),
        ownerRoleId: AgentId.nullable().optional(),
        project: z.string().nullable().optional().describe('Project id/slug; null or "global" for Global'),
      }),
    }),
    policyName: "helm.task.update",
    riskClass: "low_write",
    target: (i) => i.task,
    run: async (i, ctx) => {
      const { project, ...patch } = i.patch;
      const projectId = projectIdOf(core, project);
      return { task: compactTask(core.updateTask(i.task, { ...patch, ...(projectId !== undefined ? { projectId } : {}) }, actorOf(ctx))) };
    },
  });

  t({
    name: "helm_task_move",
    title: "Move task status",
    description:
      "Move a task to a new status (validated transitions). Shipping or archiving auto-archives linked side chats; pass `result` to post the outcome to the task board.",
    input: z.object({ task: TaskRef, status: TaskStatus, note: z.string().optional(), result: z.string().optional() }),
    policyName: "helm.task.move",
    riskClass: "low_write",
    target: (i) => `${i.task}:${i.status}`,
    run: async (i, ctx) => {
      const r = core.moveTaskStatus(i.task, i.status, actorOf(ctx), i.note);
      if (i.result) {
        const a = authorOf(core, ctx);
        core.postTaskResult(r.task.id, { ...a, content: i.result });
      }
      return { task: compactTask(r.task), archivedThreadIds: r.archivedThreadIds };
    },
  });

  t({
    name: "helm_task_comment",
    title: "Comment on task",
    description: "Append a comment breadcrumb to a task's timeline.",
    input: z.object({ task: TaskRef, text: z.string().min(1) }),
    policyName: "helm.task.comment",
    riskClass: "low_write",
    target: (i) => i.task,
    run: async (i, ctx) => core.commentOnTask(i.task, i.text, actorOf(ctx)),
  });

  t({
    name: "helm_task_post_result",
    title: "Post task result",
    description: "Post a result to the task's conversation (flags the task for the owner's attention).",
    input: z.object({ task: TaskRef, content: z.string().min(1) }),
    policyName: "helm.task.post_result",
    riskClass: "low_write",
    target: (i) => i.task,
    run: async (i, ctx) => ({ message: core.postTaskResult(i.task, { ...authorOf(core, ctx), content: i.content }) }),
  });

  /* ------------------------------ threads -------------------------------- */

  t({
    name: "helm_thread_list",
    title: "List threads",
    description: "List threads (role main chats, side chats, task threads).",
    input: z.object({ roleId: AgentId.optional(), taskId: z.string().optional(), status: ThreadStatus.optional(), limit: z.number().int().min(1).max(200).default(50) }),
    policyName: "helm.thread.list",
    riskClass: "read",
    readOnly: true,
    run: async (i) => core.listThreads(i as Parameters<HelmCore["listThreads"]>[0]),
  });

  t({
    name: "helm_thread_read",
    title: "Read thread",
    description: "Read another thread's recent messages (oldest first).",
    input: z.object({ threadId: ThreadId, limit: z.number().int().min(1).max(200).default(40) }),
    policyName: "helm.thread.read",
    riskClass: "read",
    readOnly: true,
    run: async (i) => {
      const thread = core.getThread(i.threadId);
      if (!thread) throw new Error(`unknown thread ${i.threadId}`);
      const items = core.listThreadMessages(i.threadId, { limit: i.limit }).items.reverse();
      return { thread, messages: items.map((m) => ({ id: m.id, author: `${m.authorName || m.authorId} (${m.authorType})`, content: m.content, createdAt: m.createdAt })) };
    },
  });

  t({
    name: "helm_thread_create",
    title: "Create side chat",
    description: "Open a side chat with an agent, optionally linked to a task (auto-archives when the task lands).",
    input: z.object({
      roleId: RoleRef,
      title: z.string().default(""),
      taskId: z.string().optional(),
      autoArchiveOnTaskLand: z.boolean().optional(),
    }),
    policyName: "helm.thread.create",
    riskClass: "low_write",
    run: async (i) => {
      const role = roleOf(core, i.roleId);
      const taskId = i.taskId ? core.getTask(i.taskId).task.id : undefined;
      return {
        thread: core.createThread({ roleId: role.id, title: i.title, kind: "side_chat", taskId, autoArchiveOnTaskLand: i.autoArchiveOnTaskLand }),
      };
    },
  });

  t({
    name: "helm_thread_reply",
    title: "Reply in thread",
    description: "Post a message to a thread without waking its agent.",
    input: z.object({ threadId: ThreadId, content: z.string().min(1) }),
    policyName: "helm.thread.reply",
    riskClass: "low_write",
    target: (i) => i.threadId,
    run: async (i, ctx) => ({ message: core.replyToThread(i.threadId, { ...authorOf(core, ctx), content: i.content }) }),
  });

  t({
    name: "helm_thread_send",
    title: "Message thread agent",
    description:
      "Post to a thread and wake its agent (message another agent). If that agent is mid-turn, the message normally queues until " +
      "the turn ends; pass interrupt: true for an urgent correction or stop so its current run is cancelled and it restarts at once " +
      "with this message. The result reports interruptedRunIds and queuedBehindActiveRun.",
    input: z.object({
      threadId: ThreadId,
      content: z.string().min(1),
      wake: z.boolean().default(true),
      interrupt: z.boolean().default(false).describe("Cancel the thread's running turn(s) first so this message takes effect immediately"),
    }),
    policyName: "helm.thread.send",
    riskClass: "low_write",
    target: (i) => i.threadId,
    run: async (i, ctx) => {
      // Never cancel the calling run itself (an agent messaging its own thread).
      const active = core.listActiveRuns().filter((r) => r.threadId === i.threadId && r.id !== ctx.runId);
      const interruptedRunIds: string[] = [];
      if (i.interrupt) {
        for (const run of active) {
          try {
            (s.cancelRun ?? ((id: string) => core.cancelRun(id)))(run.id);
            interruptedRunIds.push(run.id);
          } catch {
            // finished concurrently
          }
        }
      }
      const result = core.sendToThread(i.threadId, { ...authorOf(core, ctx), content: i.content, wake: i.wake });
      const stillActive = core.listActiveRuns().some((r) => r.threadId === i.threadId && r.id !== ctx.runId && r.id !== result.runId);
      return { ...result, interruptedRunIds, queuedBehindActiveRun: !!result.runId && stillActive };
    },
  });

  t({
    name: "helm_thread_branch",
    title: "Branch thread",
    description: "Fork a thread at a message into a new side chat carrying history up to that point.",
    input: z.object({ threadId: ThreadId, messageId: MessageId, title: z.string().optional(), roleId: RoleRef.optional() }),
    policyName: "helm.thread.branch",
    riskClass: "low_write",
    run: async (i) => ({
      thread: core.branchThread(i.threadId, i.messageId, { title: i.title, roleId: i.roleId ? roleOf(core, i.roleId).id : undefined }),
    }),
  });

  t({
    name: "helm_thread_archive",
    title: "Archive thread",
    description: "Archive a thread.",
    input: z.object({ threadId: ThreadId }),
    policyName: "helm.thread.archive",
    riskClass: "low_write",
    target: (i) => i.threadId,
    run: async (i) => ({ thread: core.archiveThread(i.threadId) }),
  });

  /* ------------------------------- agents -------------------------------- */

  t({
    name: "helm_agent_list",
    title: "List agents",
    description: "List agent roles (permanent and ephemeral).",
    input: z.object({}),
    policyName: "helm.agent.list",
    riskClass: "read",
    readOnly: true,
    run: async () => ({
      agents: core.listRoles().map((r) => ({ id: r.id, slug: r.slug, name: r.name, kind: r.kind, description: r.description, defaultDomain: r.defaultDomain })),
    }),
  });

  t({
    name: "helm_agent_message",
    title: "Message agent",
    description: "Send a message to another agent's main chat and wake it.",
    input: z.object({ agent: RoleRef, content: z.string().min(1) }),
    policyName: "helm.agent.message",
    riskClass: "low_write",
    target: (i) => i.agent,
    run: async (i, ctx) => {
      const role = roleOf(core, i.agent);
      const thread = core.ensureRoleMainThread(role.id);
      return { threadId: thread.id, ...core.sendToThread(thread.id, { ...authorOf(core, ctx), content: i.content, wake: true }) };
    },
  });

  t({
    name: "helm_agent_create",
    title: "Create agent",
    description:
      "Create a permanent or ephemeral agent cloned from a base role (model, policy). Agents can only grant tools they hold themselves. With `brief`, opens a side chat (auto-archived when the linked task lands) and starts it.",
    input: z.object({
      slug: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
      name: z.string().min(1),
      description: z.string().default(""),
      systemInstructions: z.string().min(1),
      kind: AgentKind.default("ephemeral"),
      baseRole: RoleRef.optional().describe("Role to clone model + policy from (default: the caller, else orchestrator)"),
      allowedTools: z.array(z.string()).optional(),
      taskId: z.string().optional(),
      brief: z.string().optional().describe("First message; starts the new agent immediately"),
    }),
    policyName: "helm.agent.create",
    riskClass: "low_write",
    target: (i) => i.slug,
    run: async (i, ctx) => {
      const base = i.baseRole ? roleOf(core, i.baseRole) : ctx.roleId ? roleOf(core, ctx.roleId) : roleOf(core, "orchestrator");
      const caller = ctx.roleId ? roleOf(core, ctx.roleId) : undefined;
      const requested = i.allowedTools ?? base.allowedTools;
      const allowedTools = caller ? requested.filter((p) => caller.allowedTools.some((c) => c === p || globMatch(c, p))) : requested;
      const template: AgentRoleTemplate = {
        slug: i.slug,
        name: i.name,
        description: i.description,
        kind: i.kind,
        defaultDomain: base.defaultDomain,
        systemInstructions: i.systemInstructions,
        modelConfig: base.modelConfig,
        allowedTools,
        allowedMcpServers: caller ? base.allowedMcpServers.filter((m) => caller.allowedMcpServers.includes(m)) : base.allowedMcpServers,
        policyProfile: base.policyProfile,
        autoArchiveSideChats: true,
        isDefaultPack: false,
      };
      const { role } = core.upsertRole({ role: template });
      if (!i.brief) return { agent: { id: role.id, slug: role.slug, kind: role.kind } };
      const taskId = i.taskId ? core.getTask(i.taskId).task.id : ctx.taskId;
      const thread = core.createThread({
        roleId: role.id,
        title: i.name,
        kind: "side_chat",
        taskId,
        autoArchiveOnTaskLand: true,
        ...(ctx.threadId ? { parentThreadId: ctx.threadId } : {}),
      });
      const sent = core.sendToThread(thread.id, { ...authorOf(core, ctx), content: i.brief, wake: true });
      return { agent: { id: role.id, slug: role.slug, kind: role.kind }, threadId: thread.id, runId: sent.runId };
    },
  });

  /* ------------------------------- memory -------------------------------- */

  t({
    name: "helm_memory_search",
    title: "Search memory",
    description:
      "Hybrid (full-text + vector + graph) search over current memory facts. Searches every project + Global by default; pass `project` to focus on one project (+ Global).",
    input: z.object({
      query: z.string().min(1),
      limit: z.number().int().min(1).max(50).default(10),
      scopeRoleId: AgentId.optional(),
      full: z.boolean().default(false).describe(`Return full fact text (default: each fact capped at ${MEMORY_HIT_CHARS} chars)`),
      ...ProjectScopeInput,
    }),
    policyName: "memory.search",
    riskClass: "read",
    readOnly: true,
    run: async (i, ctx) => {
      const res = await core.memory.searchMemory({
        query: i.query,
        limit: i.limit,
        scopeRoleId: i.scopeRoleId ?? ctx.roleId,
        projectId: i.project ? projectOf(core, i.project).id : undefined,
        includeGlobal: i.includeGlobal,
        includeAllProjects: i.includeAllProjects,
      });
      return i.full ? res : { hits: res.hits.map(compactMemoryHit) };
    },
  });

  t({
    name: "helm_memory_episodes",
    title: "Search episodes",
    description: "Search raw episodic memory (messages, events) by text, across all projects unless `project` is given.",
    input: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(50).default(10), ...ProjectScopeInput }),
    policyName: "memory.search_episodes",
    riskClass: "read",
    readOnly: true,
    run: async (i) => ({
      hits: await core.memory.searchEpisodes(i.query, {
        limit: i.limit,
        projectId: i.project ? projectOf(core, i.project).id : undefined,
        includeGlobal: i.includeGlobal,
        includeAllProjects: i.includeAllProjects,
      }),
    }),
  });

  t({
    name: "helm_memory_fact_history",
    title: "Fact history",
    description: "Full bi-temporal history of facts about an entity.",
    input: z.object({ entity: z.string().min(1), predicate: z.string().optional() }),
    policyName: "memory.fact_history",
    riskClass: "read",
    readOnly: true,
    run: async (i) => core.memory.getFactHistory(i),
  });

  t({
    name: "helm_memory_fact_upsert",
    title: "Record fact",
    description: "Record a durable fact (entity, predicate, object) with provenance message ids. Supersedes the previous value.",
    input: z.object({
      entity: z.string().min(1),
      predicate: z.string().min(1),
      object: z.string(),
      factType: MemoryFactType.optional(),
      provenanceMessageIds: z.array(MessageId).default([]),
      roleScoped: z.boolean().default(false).describe("Only visible to this agent role"),
      project: ProjectRef.optional().describe("Record as knowledge of this project (default Global)"),
    }),
    policyName: "memory.upsert_fact",
    riskClass: "low_write",
    target: (i) => `${i.entity}.${i.predicate}`,
    run: async (i, ctx) =>
      core.memory.upsertFact({
        entity: i.entity,
        predicate: i.predicate,
        object: i.object,
        factType: i.factType,
        provenanceMessageIds: i.provenanceMessageIds,
        ...(i.roleScoped && ctx.roleId ? { scopeRoleId: ctx.roleId } : {}),
        ...(i.project ? { scopeProjectId: projectOf(core, i.project).id } : {}),
      }),
  });

  t({
    name: "helm_memory_blocks",
    title: "List working memory",
    description:
      "List working-memory blocks (global, project, role, task). All blocks unless `project` narrows to that project + non-project blocks. " +
      "Pass `label` for one block. Guides (`guide:*`) are listed as a one-line summary; read one with helm_memory_block_read.",
    input: z.object({ scope: MemoryScope.optional(), scopeId: z.string().optional(), label: z.string().min(1).optional(), ...ProjectScopeInput }),
    policyName: "memory.blocks.list",
    riskClass: "read",
    readOnly: true,
    run: async (i) => {
      const { blocks } = core.memory.listWorkingBlocks({
        scope: i.scope,
        scopeId: i.scopeId,
        projectId: i.project ? projectOf(core, i.project).id : undefined,
        includeGlobal: i.includeGlobal,
        includeAllProjects: i.includeAllProjects,
      });
      const matched = i.label ? blocks.filter((b) => b.label === i.label) : blocks;
      // A label lookup returns full content; a listing keeps guide runbooks to their summary.
      return { blocks: i.label ? matched : matched.map((b) => b.label.startsWith("guide:") ? guideListing(b) : b) };
    },
  });

  t({
    name: "helm_memory_block_read",
    title: "Read working memory block",
    description:
      'Read one working-memory block\'s full content by label (e.g. a guide: helm_memory_block_read({ label: "guide:vendor-payments" })). ' +
      "Searches this agent's task, role, project and Global blocks unless `scope` narrows it.",
    input: z.object({
      label: z.string().min(1),
      scope: z.enum(["global", "project", "role", "task"]).optional(),
      project: ProjectRef.optional().describe("Project id/slug for project-scoped blocks (default: the thread's project)"),
    }),
    policyName: "memory.blocks.list",
    riskClass: "read",
    readOnly: true,
    run: async (i, ctx) => {
      const thread = ctx.threadId ? core.getThread(ctx.threadId) : undefined;
      const projectId = i.project ? projectOf(core, i.project).id : thread?.handoff?.projectId;
      const scopes: [MemoryScope, string | undefined][] = [
        ["task", ctx.taskId ?? thread?.taskId],
        ["role", ctx.roleId],
        ["project", projectId],
        ["global", "global"],
      ];
      for (const [scope, scopeId] of scopes) {
        if (i.scope && i.scope !== scope) continue;
        const block = scopeId ? core.memory.getWorkingBlock({ scope, scopeId, label: i.label }) : undefined;
        if (block) return { id: block.id, label: block.label, scope: block.scope, scopeId: block.scopeId, version: block.version, content: block.content };
      }
      // Any project's block when the label is unique there (e.g. read without the thread's project).
      if (!i.scope || i.scope === "project") {
        const hits = core.memory.listWorkingBlocks({ scope: "project" }).blocks.filter((b) => b.label === i.label);
        if (hits.length === 1) {
          const [b] = hits as [WorkingMemoryBlock];
          return { id: b.id, label: b.label, scope: b.scope, scopeId: b.scopeId, version: b.version, content: b.content };
        }
      }
      throw new Error(`unknown working-memory block "${i.label}"${i.scope ? ` in scope ${i.scope}` : ""}; list labels with helm_memory_blocks`);
    },
  });

  t({
    name: "helm_memory_block_write",
    title: "Write working memory",
    description:
      'Create or update a working-memory block by (scope, scopeId, label). Use scope "project" with the project id/slug as scopeId for project briefs. Optimistic concurrency: pass the version you read (omit to create).',
    input: z.object({
      scope: MemoryScope,
      scopeId: z.string().default("global"),
      label: z.string().min(1),
      content: z.string(),
      expectedVersion: z.number().int().nonnegative().optional(),
    }),
    policyName: "memory.blocks.write",
    riskClass: "low_write",
    target: (i) => `${i.scope}:${i.scopeId}:${i.label}`,
    run: async (i, ctx) => {
      const scopeId = i.scope === "project" ? projectOf(core, i.scopeId).id : i.scopeId;
      const block = core.memory.ensureWorkingBlock({ scope: i.scope, scopeId, label: i.label, updatedBy: actorOf(ctx) });
      return core.memory.updateWorkingBlock({
        id: block.id,
        content: i.content,
        expectedVersion: i.expectedVersion ?? block.version,
        updatedBy: actorOf(ctx),
      });
    },
  });

  t({
    name: "helm_memory_propose_boundary",
    title: "Propose boundary",
    description: "Propose a rule/boundary learned from interactions. Never binds until the owner approves.",
    input: z.object({
      title: z.string().min(1),
      rationale: z.string().default(""),
      proposedRule: z.string().min(1),
      evidenceMessageIds: z.array(MessageId).default([]),
    }),
    policyName: "memory.propose_boundary",
    riskClass: "low_write",
    run: async (i, ctx) => ({ proposal: core.memory.createBoundaryProposal({ ...i, proposedBy: actorOf(ctx) }) }),
  });

  /* ------------------------------ decisions ------------------------------ */

  t({
    name: "helm_decision_list",
    title: "List decisions",
    description: "List decision requests in the owner's approval inbox.",
    input: z.object({
      status: z.array(z.enum(["pending", "approved_once", "approved_allowance", "denied", "expired"])).optional(),
      project: z.string().optional().describe('Project id/slug, or "global". Omit for all.'),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    policyName: "helm.decision.list",
    riskClass: "read",
    readOnly: true,
    run: async (i) => core.listDecisions({ status: i.status, limit: i.limit, projectId: projectIdOf(core, i.project) }),
  });

  t({
    name: "helm_decision_request",
    title: "Request decision",
    description: "Ask the owner for an explicit decision (one-line summary, exact target, preview).",
    input: z.object({
      summary: z.string().min(1).max(300),
      action: z.string().min(1).describe("Policy tool name the decision is about, e.g. github.merge_pr"),
      target: z.string().default(""),
      preview: z.record(z.string(), z.unknown()).default({}),
      urgent: z.boolean().default(false),
      project: ProjectRef.optional().describe("Defaults to the current task's project (else Global)"),
    }),
    policyName: "helm.decision.request",
    riskClass: "low_write",
    run: async (i, ctx) => {
      if (!ctx.roleId) throw new Error("decisions are requested by agents");
      return core.requestDecision({
        roleId: ctx.roleId,
        requesterType: ctx.requester.type,
        requesterName: ctx.requester.name || ctx.requester.id,
        actionTool: i.action,
        actionTarget: i.target,
        summary: i.summary,
        previewPayload: i.preview,
        urgentBypass: i.urgent,
        ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        ...(i.project ? { projectId: projectOf(core, i.project).id } : {}),
        ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
        ...(ctx.runId ? { runId: ctx.runId } : {}),
      });
    },
  });

  t({
    name: "helm_decision_resolve",
    title: "Resolve decision",
    description: "Owner only: approve once, approve with a standing allowance, or deny.",
    input: z.object({ id: z.string().min(1), resolution: DecisionResolution }),
    policyName: "helm.decision.resolve",
    ownerOnly: true,
    run: async (i) => core.resolveDecision(i.id, i.resolution, "owner"),
  });

  /* ------------------------------- browser ------------------------------- */

  const browserAlias = (primary: string) => `helm.${primary}`;

  t({
    name: "helm_browser_tabs",
    title: "List browser tabs and Web Apps",
    description: "Find configured sidebar Web Apps, pod browser tabs, and delegated Chrome tabs.",
    input: z.object({}),
    policyName: "browser.tabs",
    policyAlias: browserAlias,
    riskClass: "read",
    readOnly: true,
    run: async () => ({
      apps: s.webApps.listApps().map(compactWebApp),
      tabs: (await s.cdpBrowser.listTabs()).map(compactTab),
      chromeTabs: s.extHub.tabs().map(compactTab),
    }),
  });

  t({
    name: "helm_browser_open",
    title: "Open browser tab",
    description:
      "Open a URL, or open a sidebar Web App by appId. mode: managed-pod (isolated pod Chromium, no owner logins; focuses the tab), " +
      "user-chrome (a tab in the owner's Helm Desktop, signed in with their sessions; opens in the BACKGROUND and never steals the " +
      "owner's focus unless activate: true), auto (user-chrome when newTab is set and Helm Desktop is connected, else managed-pod). " +
      'To work in a logged-in Web App without disturbing the owner\'s own tab, open a background sub-tab: { mode: "user-chrome", appId: "slack", newTab: true }, ' +
      "act on the returned tab.tabId with helm_browser_action (mode: user-chrome), then close it with helm_browser_close.",
    input: DaemonSystemMethods["browser.tabs.open"].input.unwrap().extend({
      activate: z.boolean().optional().describe("Bring the tab to the front. Default: true for managed-pod, false for user-chrome."),
      mode: BrowserMode.default("auto"),
      newTab: z.boolean().optional().describe("With appId: open a fresh sub-tab of the Web App instead of reusing its tab."),
    }).default({ mode: "auto" }),
    policyName: "browser.open",
    policyAlias: browserAlias,
    riskClass: "low_write",
    target: (i) => i.appId ? s.webApps.listApps().find(({ id }) => id === i.appId)?.url ?? i.appId : i.url ?? "",
    run: async (i) => {
      const userChrome = i.mode === "user-chrome" || (i.mode === "auto" && i.newTab === true && s.extHub.desktopConnected);
      if (userChrome) {
        const tab = await s.extHub.openTab({
          ...(i.url && { url: i.url }), ...(i.appId && { appId: i.appId }), ...(i.newTab && { newTab: true }), activate: i.activate ?? false,
        });
        return { tab, via: "chrome_extension", mode: "user-chrome" };
      }
      return s.cdpBrowser.openTab({
        ...(i.url && { url: i.url }), ...(i.appId && { appId: i.appId }), ...(i.pinned !== undefined && { pinned: i.pinned }),
        activate: i.activate ?? true,
      });
    },
  });

  t({
    name: "helm_browser_close",
    title: "Close browser tab",
    description:
      "Close a browser tab by tabId. mode: managed-pod (pod Chromium tab), user-chrome (a Helm Desktop tab an agent opened; the owner's own tabs " +
      "are refused), auto (user-chrome when tabId is a delegated Helm Desktop tab, else managed-pod).",
    input: DaemonSystemMethods["browser.tabs.close"].input.extend({ mode: BrowserMode.default("auto") }),
    policyName: "browser.close",
    policyAlias: browserAlias,
    riskClass: "low_write",
    target: (i) => `tab:${i.tabId}`,
    run: async (i) => {
      let userChrome = i.mode === "user-chrome";
      if (i.mode === "auto" && s.extHub.tabs().some(({ tabId }) => tabId === i.tabId)) {
        // Pod and Helm Desktop tab ids are separate spaces: never guess between two live tabs.
        if ((await s.cdpBrowser.listTabs()).some(({ tabId }) => tabId === i.tabId)) {
          throw new Error(`tab ${i.tabId} exists both in the pod browser and in Helm Desktop; pass mode "managed-pod" or "user-chrome"`);
        }
        userChrome = true;
      }
      if (userChrome) return { ...(await s.extHub.closeTab(i.tabId)), via: "chrome_extension", mode: "user-chrome" };
      return s.cdpBrowser.closeTab(i.tabId);
    },
  });

  t({
    name: "helm_browser_status",
    title: "Browser status",
    description: "Browser capabilities across the mesh: delegated Chrome tabs and managed browsers.",
    input: z.object({}),
    policyName: "browser.status",
    policyAlias: browserAlias,
    riskClass: "read",
    readOnly: true,
    run: async () => ({ local: s.browser.localCapabilities(), chrome: s.extHub.status(), tabs: s.extHub.tabs() }),
  });

  t({
    name: "helm_browser_action",
    title: "Browser action",
    description:
      "Act in a browser: snapshot_aria (returns [ref=...] handles; <select>s list their options), click/hover/type/press by ref, select (pick a native <select> option by value or label — use instead of click/type on dropdowns), navigate, screenshot, dialog (accept/dismiss an open alert/confirm/prompt; a result carrying `dialog` means one is open and the page waits for it). mode: user-chrome (owner's delegated tabs), managed-pod (isolated Chromium), auto. Fails over to peer pods.",
    input: z.object({
      mode: BrowserMode.default("auto"),
      affinityPodId: z.string().optional(),
      tabId: z.number().int().optional(),
      action: BrowserAction,
      timeoutMs: z.number().int().positive().max(120_000).default(15_000),
    }),
    policyName: (i) => `browser.${i.action.kind}`,
    policyAlias: browserAlias,
    policyProbe: "browser.navigate",
    riskClass: (i) => (i.action.kind === "snapshot_aria" || i.action.kind === "screenshot" ? "read" : "low_write"),
    target: (i) => (i.action.kind === "navigate" ? i.action.url : i.tabId !== undefined ? `tab:${i.tabId}` : i.mode),
    run: async (i, ctx) => capAriaSnapshot(await s.browser.route({ ...i, ...(ctx.runId ? { runId: ctx.runId } : {}) })),
  });

  t({
    name: "helm_browser_takeover",
    title: "Request human takeover",
    description: "Ask the human to take over a pod browser or delegated Chrome tab. Automation pauses until they resume.",
    input: z.object({ tabId: z.number().int(), reason: z.string().min(1) }),
    policyName: "browser.takeover",
    policyAlias: browserAlias,
    riskClass: "low_write",
    target: (i) => `tab:${i.tabId}`,
    run: async (i) => {
      s.browser.requestTakeover(i.tabId, i.reason);
      return { ok: true, paused: true };
    },
  });

  /* ---------------------------- user activity ---------------------------- */

  t({
    name: "helm_user_activity",
    title: "User's current view & recent Helm activity",
    description:
      "Inspect what the user is currently looking at in Helm (active Web App, Browser tab, Board task, Agent thread, Macro, Clip, or frontmost OS app) and their recent navigation history across all of Helm — not just web pages, including every Helm section, task, thread, macro, and clip they visited. Use it when the user says \"what I'm looking at\", \"this page/order/task\", or \"the thing I checked a minute ago\". Entries are newest first with `agoSec`; follow up with helm_browser_action(tabId), helm_thread_read(entityId), or helm_task_get(entityId).",
    input: z.object({
      limit: z.number().int().min(1).max(ACTIVITY_LIST_MAX_LIMIT).default(USER_ACTIVITY_TOOL_LIMIT).describe(`Max history entries (default ${USER_ACTIVITY_TOOL_LIMIT}, max ${ACTIVITY_LIST_MAX_LIMIT})`),
      sinceMinutes: z.number().positive().max(20_160).optional().describe("Only visits from the last N minutes"),
      kind: ActivityKindFilter.default("all").describe("all | web (Web Apps + Browser tabs) | helm (Helm sections) | one kind: web_app, browser_tab, board, task, agent, thread, inbox, macro, clip, memory, settings, os_app"),
      query: z.string().trim().max(200).optional().describe("Case-insensitive match on title, URL, app name, or entity id"),
    }),
    policyName: "helm.activity.read",
    riskClass: "read",
    readOnly: true,
    run: async (i) => userActivityView(core, i),
  });

  /* ------------------------------ MCP & CLIs ----------------------------- */

  t({
    name: "mcp_list_tools",
    title: "List MCP tools",
    description:
      "List enabled MCP servers and the tools they expose. Returns one compact line per tool by default (\"name(param*, optional): summary\", * = required); pass tool: \"<name>\" for a single tool's full JSON schema (full: true for every schema). Servers you may not call are listed with error \"not_allowed_for_agent\" (an agent setting the owner changes in Edit Agent → MCP servers — not a sign-in problem).",
    input: z.object({
      server: z.string().optional(),
      tool: z.string().optional().describe("Return full inputSchema for this tool (exact name, else substring match)"),
      full: z.boolean().optional().describe("Return every tool's full inputSchema (large)"),
    }),
    policyName: "mcp.list",
    riskClass: "read",
    readOnly: true,
    run: async (i, ctx) => {
      const role = ctx.roleId ? core.getRole(ctx.roleId) : undefined;
      const servers = s.mcp.list().filter((m) => m.enabled && (!i.server || m.id === i.server));
      const out: Record<string, unknown> = {};
      if (i.server && !servers.length) {
        out[i.server] = { error: "not_registered", message: `No enabled MCP server ${i.server} is registered. Registered: ${s.mcp.list().filter((m) => m.enabled).map((m) => m.id).join(", ") || "none"}.` };
      }
      for (const m of servers) {
        if (ctx.roleId && !(role && roleAllowsMcpServer(role, m.id))) {
          out[m.id] = { error: "not_allowed_for_agent", message: mcpAccessDeniedMessage(role?.slug ?? String(ctx.roleId), [m.id]) };
          continue;
        }
        try {
          const tools = await s.mcp.discoverTools(m.id);
          const wanted = i.tool?.trim();
          if (wanted) {
            const exact = tools.filter((x) => x.name === wanted);
            const matched = exact.length ? exact : tools.filter((x) => x.name.toLowerCase().includes(wanted.toLowerCase()));
            if (matched.length) out[m.id] = matched.map((x) => ({ name: x.name, description: x.description, inputSchema: x.inputSchema }));
            // Without a server filter, only servers that have the tool are worth reporting.
            else if (i.server) out[m.id] = { error: "tool_not_found", message: `No tool matching "${wanted}". Tools: ${promptToolNames(tools.map((x) => x.name), 60)}` };
          } else {
            out[m.id] = i.full ? tools.map((x) => ({ name: x.name, description: x.description, inputSchema: x.inputSchema })) : tools.map(compactToolSummary);
          }
        } catch (e) {
          out[m.id] = { error: (e as Error).message };
        }
      }
      if (i.tool && !i.server && !Object.keys(out).length) return { servers: out, error: "tool_not_found", message: `No enabled MCP server exposes a tool matching "${i.tool}".` };
      return { servers: out };
    },
  });

  t({
    name: "mcp_call",
    title: "Call MCP tool",
    description: "Invoke a tool on a registered MCP server (policy-gated as mcp.<server>.<tool>; the server must be in this agent's allowedMcpServers). Returns { result } (the tool's structured/JSON output) or { text }, plus isError / _meta when set.",
    input: z.object({ server: z.string().min(1), tool: z.string().min(1), arguments: z.record(z.string(), z.unknown()).default({}) }),
    policyName: (i) => `mcp.${i.server}.${i.tool}`,
    policyProbe: "mcp.x.y",
    visibleTo: (role) => role.allowedTools.some((p) => globMatch(p, "mcp.x.y")),
    target: (i) => i.server,
    run: async (i, ctx) => {
      if (ctx.roleId) {
        const role = core.getRole(ctx.roleId);
        if (!(role && roleAllowsMcpServer(role, i.server))) throw new Error(mcpAccessDeniedMessage(role?.slug ?? String(ctx.roleId), [i.server]));
      }
      return compactMcpCallResult(await s.mcp.callTool(i.server, i.tool, i.arguments));
    },
  });

  t({
    name: "cli_list",
    title: "List CLIs",
    description: "List CLIs discovered on this pod's PATH plus user-registered CLIs.",
    input: z.object({}),
    policyName: "shell.list",
    riskClass: "read",
    readOnly: true,
    visibleTo: (role) => role.allowedTools.some((p) => globMatch(p, "shell.x.y")),
    run: async () => ({ clis: s.cli.discover().map((c) => ({ name: c.name, description: c.description, custom: c.custom })) }),
  });

  t({
    name: "cli_run",
    title: "Run CLI",
    description:
      "Run a discovered CLI with an argv array (no shell). Policy-gated as shell.<cli>.<subcommand>.<verb>, e.g. `gh pr view 12` → shell.gh.pr.view.",
    input: z.object({
      cli: z.string().min(1),
      args: z.array(z.string()).default([]),
      cwd: z.string().optional(),
      stdin: z.string().optional(),
      timeoutMs: z.number().int().positive().max(600_000).default(60_000),
    }),
    policyName: (i) => cliPolicyName(i.cli, i.args),
    policyProbe: "shell.x.y",
    // A process runs with the daemon user's filesystem and credential access.
    riskClass: "payments_auth_secrets",
    target: (i) => [i.cli, ...i.args].join(" ").slice(0, 500),
    run: async (i) => s.cli.run(i),
  });

  /* ------------------------------- Slack --------------------------------- */

  t({
    name: "slack_post_message",
    title: "Post to Slack",
    description: "Post a message to a Slack channel or thread (external comms: usually needs approval or an allowance).",
    input: z.object({ channel: z.string().min(1), text: z.string().min(1), threadTs: z.string().optional() }),
    policyName: "slack.post_message",
    riskClass: "external_comms",
    target: (i) => i.channel,
    run: async (i) => {
      const slack = s.slack();
      if (slack) return slack.postMessage(i);
      // No bot token: post as the owner through the synced Helm browser session.
      if (s.slackWorkspace?.session.hasSession) {
        const sent = await s.slackWorkspace.sendMessage({ target: i.channel, text: i.text, ...(i.threadTs ? { threadTs: i.threadTs } : {}) });
        return { ok: true, channel: sent.channel, ...("ts" in sent && sent.ts ? { ts: sent.ts } : {}) };
      }
      throw new Error("Slack connector is not configured");
    },
  });

  if (s.slackWorkspace) registerSlackTools(reg, s.slackWorkspace);

  /* ------------------------------ Android -------------------------------- */

  t({
    name: "android_command",
    title: "Android command",
    description:
      "Queue a command for the owner's Android phone (inline_reply, sms_send, launch_intent, accessibility_snapshot, accessibility_tap). The device also confirms with the owner before executing.",
    input: z.object({
      command: z.discriminatedUnion("type", [
        z.object({ type: z.literal("inline_reply"), notificationKey: z.string(), text: z.string().min(1) }),
        z.object({ type: z.literal("sms_send"), to: z.string().min(3), body: z.string().min(1) }),
        z.object({
          type: z.literal("launch_intent"),
          action: z.string(),
          packageName: z.string().optional(),
          data: z.string().optional(),
          extras: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        }),
        z.object({ type: z.literal("accessibility_snapshot"), packageName: z.string().optional() }),
        z.object({ type: z.literal("accessibility_tap"), target: z.union([z.object({ ref: z.string().min(1) }), z.object({ x: z.number(), y: z.number() })]) }),
      ]),
      waitMs: z.number().int().min(0).max(120_000).default(0),
    }),
    policyName: (i) => `android.${i.command.type}`,
    policyProbe: "android.sms_send",
    riskClass: "device_private",
    target: (i) => ("to" in i.command ? i.command.to : "packageName" in i.command ? (i.command.packageName ?? "") : ""),
    run: async (i, ctx) => {
      const rec = s.android.enqueue(i.command as Parameters<AndroidCommandQueue["enqueue"]>[0], actorOf(ctx));
      if (!i.waitMs) return { commandId: rec.command.commandId, status: rec.status };
      const done = await s.android.waitFor(rec.command.commandId, i.waitMs);
      return { commandId: rec.command.commandId, status: done?.status, error: done?.error, snapshot: done?.snapshot };
    },
  });
}

