import type { HelmCore } from "@helm/core";
import {
  ActivityKindFilter,
  ACTIVITY_LIST_MAX_LIMIT,
  activityLabel,
  AgentId,
  BrowserAction,
  CiStatus,
  DeployStatus,
  MATTER_SEARCH_EVENT_CHARS,
  MATTER_SEARCH_HEAD_EVENTS,
  MATTER_SEARCH_TAIL_EVENTS,
  MatterId,
  HabitId,
  MessageId,
  PROJECT_COLORS,
  ProjectColor,
  TaskDomain,
  TaskPRInfo,
  TaskPriority,
  TaskStatus,
  ThreadId,
  ThreadLinkId,
  ThreadLinkKind,
  ThreadStatus,
  parseGithubPrRef,
  type MatterDetail,
  type Task,
  BUILTIN_SKILLS,
  SkillEffort,
  SkillSlug,
  formatChatDebugUri,
  messageParts,
  plainText,
} from "@helm/protocol";
import { z } from "zod";
import type { AndroidCommandQueue } from "../android/command-queue";
import type { AttachmentStore } from "../attachments/store";
import type { CdpBrowserPod } from "../browser/cdp-browser";
import type { WebAppsStore } from "../browser/web-apps";
import type { ArdiaHub } from "../browser/ardia-hub";
import { BrowserMode, type BrowserRouter } from "../browser/router";
import type { SlackConnector } from "../events/connectors/slack";
import type { SlackWorkspaceClient } from "../slack/client";
import { registerSlackTools } from "../slack/tools";
import type { CliRunner } from "../tools/cli-runner";
import { captureMcpAppUi, isToolVisibleToModel } from "../tools/mcp-apps";
import { boundRecordedAnswer, recordChatToolProvenance } from "./chat-ui-tools";
import { decodeMcpResult } from "../automations/runner";
import type { McpCallResult, McpClientManager } from "../tools/mcp-client";
import { T3_IDLE_STATUSES, t3ActiveRun, t3LaunchInfo, t3McpPayload, t3ObservedOutcome, t3ThreadMetadata, type T3McpWatcher } from "../integrations/t3-mcp-watcher";
import { mcpAccessDeniedMessage, roleAllowsMcpServer } from "./mcp-access";
import { compactMcpCallResult, compactToolParams, compactToolSummary, promptToolNames } from "./mcp-compact";
import type { SecretRequestManager } from "../secrets/secret-requests";
import { runOrProposeLastingChange } from "./external-event-guard";
import type { HelmTool, ToolContext, ToolRegistry } from "./tool-registry";

export interface ToolServices {
  core: HelmCore;
  secretRequests?: SecretRequestManager;
  browser: BrowserRouter;
  cdpBrowser: CdpBrowserPod;
  publicBrowser?: CdpBrowserPod;
  webApps: WebAppsStore;
  ardiaHub: ArdiaHub;
  mcp: McpClientManager;
  cli: CliRunner;
  attachments: AttachmentStore;
  android: AndroidCommandQueue;
  slack: () => SlackConnector | undefined;
  /** Helm-native Slack tools over the owner's saved Slack sign-in (or the bot token); registers `slack_*`. */
  slackWorkspace?: SlackWorkspaceClient;
  /** Watches T3 Code MCP runs started via `mcp_call` and wakes the calling thread when they settle. */
  t3McpWatcher?: T3McpWatcher;
  /** Learns T3 Code projects from an agent's own `t3_project_list` calls (prompt context). */
  t3Code?: {
    noteProjectList(serverId: string, args: Record<string, unknown> | undefined, raw: McpCallResult): void;
    /** Actionable recovery hint when a T3 Code MCP server refuses the connection. */
    diagnoseConnectionError?(serverId: string, error: unknown): string | undefined;
  };
}

const T3_WATCHED_TOOLS = new Set(["t3_thread_launch", "t3_thread_send"]);
const T3_AUTO_WATCH_NOTE = "Helm is watching this T3 Code run in the background and will wake this thread with the final result. Share the thread link and end your turn; do not poll t3_thread_wait.";
/** Some harnesses send the object as a JSON string, or null when there is nothing to pass. */
const McpArguments = z.preprocess((v) => {
  if (v === null || v === undefined || v === "") return {};
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}, z.record(z.string(), z.unknown()));

/** `Usage: tool(param*: type, …)` for a failed `mcp_call`, or the server's tool names when the tool does not exist. */
async function toolUsage(mcp: ToolServices["mcp"], server: string, tool: string): Promise<string | undefined> {
  try {
    const tools = mcp.cachedTools(server) ?? await mcp.discoverTools(server);
    const found = tools.find((t) => t.name === tool);
    return found ? `Usage: ${tool}(${compactToolParams(found.inputSchema).join(", ")})` : `No tool "${tool}" on ${server}. Tools: ${promptToolNames(tools.map((t) => t.name), 60)}`;
  } catch {
    return undefined;
  }
}

const optStr = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : undefined;

/**
 * After a successful `t3_thread_launch` / `t3_thread_send`, register a background watch so Helm is
 * woken with the result instead of polling `t3_thread_wait`. Only those two link a T3 thread to a Helm
 * chat / task; a `t3_thread_read` just refreshes a link that already exists. Returns the hint to attach, if any.
 */
function autoWatchT3(
  s: ToolServices, server: string, tool: string, args: Record<string, unknown>, raw: unknown, ctx: ToolContext,
): Record<string, unknown> | undefined {
  if (!s.t3McpWatcher || !ctx.threadId) return undefined;
  if (raw && typeof raw === "object" && (raw as { isError?: unknown }).isError) return undefined;
  if (tool === "t3_thread_read") return observeT3Read(s.t3McpWatcher, server, args, raw, ctx.threadId);
  if (!T3_WATCHED_TOOLS.has(tool)) return undefined;
  const info = t3LaunchInfo(raw);
  if (!info?.threadId) return undefined;
  if (info.status && T3_IDLE_STATUSES.has(info.status.toLowerCase())) return undefined;
  const { watch, deduped } = s.t3McpWatcher.watch({
    serverName: server, t3ThreadId: info.threadId, t3RunId: info.runId, environmentId: info.environmentId,
    link: info.link, title: info.title ?? (tool === "t3_thread_launch" ? optStr(args.title) : undefined), t3Status: info.workState ?? info.status, helmThreadId: ctx.threadId,
  });
  return { watching: true, watchId: watch.id, ...(deduped ? { alreadyWatching: true } : {}), note: T3_AUTO_WATCH_NOTE };
}

/**
 * Refresh this Helm thread's link to a T3 thread from a `t3_thread_read`: follow it again when it is back at
 * work, else store its title / link / status. Reading a T3 thread this chat never launched or sent to
 * (peeking at another task's work) links nothing.
 */
function observeT3Read(
  watcher: T3McpWatcher, server: string, args: Record<string, unknown>, raw: unknown, helmThreadId: string,
): Record<string, unknown> | undefined {
  const payload = t3McpPayload(raw);
  if (!payload) return undefined;
  const info = t3LaunchInfo(raw);
  const t3ThreadId = info?.threadId ?? optStr(args.threadId);
  if (!t3ThreadId || !watcher.findLatest(server, t3ThreadId, helmThreadId)) return undefined;
  const meta = t3ThreadMetadata(payload);
  const base = {
    serverName: server, t3ThreadId, helmThreadId,
    environmentId: info?.environmentId ?? optStr(args.environmentId),
    link: meta.link ?? info?.link, title: meta.title ?? info?.title,
  };
  const active = t3ActiveRun(payload);
  const existing = watcher.findWatching(server, t3ThreadId, helmThreadId);
  // A settled read leaves an active watch's status to its own loop.
  if (existing) watcher.updateMetadata(existing, { title: base.title, link: base.link, ...(active.active && { t3Status: meta.t3Status }) });
  if (active.active) {
    if (existing) return { watching: true, watchId: existing.id, alreadyWatching: true, note: T3_AUTO_WATCH_NOTE };
    const { watch, deduped } = watcher.watch({ ...base, t3RunId: active.runId, t3Status: meta.t3Status ?? "running" });
    return { watching: true, watchId: watch.id, ...(deduped ? { alreadyWatching: true } : {}), note: T3_AUTO_WATCH_NOTE };
  }
  const outcome = t3ObservedOutcome(payload);
  watcher.recordObserved({ ...base, status: outcome.watch, t3Status: outcome.t3Status });
  return undefined;
}

const TaskRef = z.string().min(1).describe("Task id (task_...) or key (T-12)");
const ProjectRef = z.string().min(1).describe("Project id (prj_...) or slug (core)");

function projectOf(core: HelmCore, ref: string) {
  const project = core.getProject(ref);
  if (!project) throw new Error(`unknown project ${ref}`);
  return project;
}

/** `null` → Global, a ref → its project id, `undefined` → unchanged. */
const projectIdOf = (core: HelmCore, ref: string | null | undefined) =>
  ref === undefined ? undefined : ref === null || ref === "" || ref.toLowerCase() === "global" ? null : projectOf(core, ref).id;

/** The single canonical Helm agent: the caller's role, else the default agent, else the first role. */
function helmRoleId(core: HelmCore, ctx: ToolContext): AgentId {
  const id = ctx.roleId ?? core.getDefaultRoleId() ?? core.listRoles()[0]?.id;
  if (!id) throw new Error("Helm has no agent configured.");
  return id as AgentId;
}

/** Peek view of a thread: status metadata plus only its latest message (never the transcript). */
export function threadPeek(core: HelmCore, threadId: string) {
  const thread = core.getThread(threadId);
  if (!thread) throw new Error(`unknown thread ${threadId}`);
  const latest = core.threads.latestMessage(thread.id, "agent") ?? core.threads.latestMessage(thread.id);
  const uis = latest ? core.chatUis.listByThread(thread.id) : [];
  const active = core.listActiveRuns().filter((r) => r.threadId === thread.id);
  return {
    threadId: thread.id,
    title: thread.title,
    kind: thread.kind,
    status: thread.status,
    ...(thread.handoff ? { skill: thread.handoff.skill } : {}),
    ...(thread.parentThreadId ? { parentThreadId: thread.parentThreadId } : {}),
    activeRunStatus: active[0]?.status ?? null,
    messageCount: core.threads.messageCount(thread.id),
    latestMessage: latest
      ? {
          id: latest.id,
          author: `${latest.authorName || latest.authorId} (${latest.authorType})`,
          content: plainText(messageParts(latest, { uis }), { mode: "model", includeContext: false }),
          createdAt: latest.createdAt,
        }
      : null,
  };
}

const authorOf = (core: HelmCore, ctx: ToolContext) => {
  if (!ctx.roleId) return { authorType: "owner" as const, authorId: "owner", authorName: "Owner", ...(ctx.runId ? { runId: ctx.runId } : {}) };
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

/** One `memory_search` hit as agents need it: no bookkeeping fields, compact events and associations. */
export function compactMatterHit(m: MatterDetail) {
  return pruned({
    id: m.id,
    title: m.title,
    summary: m.summary,
    lastOccurredAt: m.lastOccurredAt,
    lockVersion: m.lockVersion,
    associations: m.associations.map((a) => `${a.entityType}:${a.entityId}${a.state === "tentative" ? " (tentative)" : ""}`),
    events: m.events.map((e) => pruned({ at: e.occurredAt, source: e.sourceKind, body: e.body })),
    omittedEvents: m.omittedEvents,
    links: m.links.length ? m.links.map((l) => `${l.kind}:${l.fromMatterId === m.id ? l.toMatterId : l.fromMatterId}`) : undefined,
  });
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
      ? { note: "No activity recorded: Helm does not see what the user looks at in Ardia, so there is no data here. Ask the user which page, task or chat they mean." }
      : {}),
  };
}

/** Register Helm's canonical tool surface (tasks, threads, agents, memory, browser, MCP, CLIs, Slack, Android). */
export function registerCoreTools(reg: ToolRegistry, s: ToolServices): void {
  const { core } = s;
  const t = <I>(tool: HelmTool<I>) => reg.register(tool);

  t({
    name: "helm_handoff",
    title: "Work in background",
    description: "Start one background worker that reports to this chat: every answer it gives comes back here and wakes you. For work the owner still follows here. When they want it in a separate, new or different chat or thread, or to discuss it elsewhere, use helm_thread_create instead. Provide a self-contained brief and optionally an existing project id or slug. Pick a skill: browser for web actions, builder for building, general for other work, or any other skill slug from your skill index. Choose effort for the task. Do not poll or repeat the work.",
    input: z.object({
      title: z.string().trim().min(1).max(100),
      brief: z.string().trim().min(1).max(16000),
      project: ProjectRef.optional(),
      skill: SkillSlug.default("general").describe("Skill slug the worker follows (general, builder, browser, or a custom skill)"),
      effort: SkillEffort.optional().describe("Reasoning effort (default: the skill's default, else high)"),
    }),
    run: async (i, ctx) => {
      const parent = ctx.threadId && core.getThread(ctx.threadId);
      const origin = ctx.runId && core.runs.get(ctx.runId);
      if (!parent || !origin || origin.threadId !== parent.id || origin.agentId !== ctx.roleId ||
          parent.roleId !== ctx.roleId || origin.status !== "running" || parent.status !== "active") {
        throw new Error("A handoff requires an active conversation.");
      }
      if (parent.handoff) throw new Error("Complete this handoff here. Nested handoffs are disabled.");
      const inheritedProject = !i.project && parent.projectId ? core.getProject(parent.projectId) : undefined;
      const project = i.project
        ? projectOf(core, i.project)
        : inheritedProject && !inheritedProject.archivedAt
          ? inheritedProject
          : undefined;
      if (project?.archivedAt) throw new Error("Choose an active project.");
      // Built-in worker skills always work, even before their seed op has projected on this pod.
      const skill = core.skills.getBySlug(i.skill) ?? BUILTIN_SKILLS.find((b) => b.slug === i.skill);
      if (!skill || ("archivedAt" in skill && skill.archivedAt)) throw new Error(`Unknown skill "${i.skill}". Use general, builder, browser, or a slug from skill_list.`);
      if (ctx.requester.type !== "owner" && ctx.requester.type !== "team_member") throw new Error("A handoff needs a human requester.");
      const thread = core.createThread({
        roleId: parent.roleId, kind: "side_chat", title: i.title, parentThreadId: parent.id,
        handoff: { originRunId: origin.id, projectId: project?.id, skill: skill.slug, effort: i.effort ?? skill.defaultEffort ?? "high" },
      });
      const { runId } = core.sendToThread(thread.id, {
        authorType: ctx.requester.type, authorId: ctx.requester.id, authorName: ctx.requester.name,
        content: i.brief, targetPodId: core.podId, wake: true, runId: ctx.runId,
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
    description: "List tasks in Work (the owner may call it the board). Defaults to active statuses (not shipped/archived) across every project.",
    input: z.object({
      status: z.array(TaskStatus).optional(),
      query: z.string().optional().describe("Full-text filter"),
      roleId: AgentId.optional(),
      project: z.string().optional().describe('Project id/slug, or "global" for tasks in no project. Omit for all.'),
      limit: z.number().int().min(1).max(200).default(50),
    }),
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
    readOnly: true,
    run: async (i) => {
      const { task, breadcrumbs } = core.getTask(i.task);
      const uis = task.threadId ? core.chatUis.listByThread(task.threadId) : [];
      const messages = core.listTaskMessages(task.id).slice(-50).map((m) => ({
        ...m,
        content: plainText(messageParts(m, { uis }), { mode: "model", includeContext: false }),
      }));
      return { task, breadcrumbs: breadcrumbs.slice(-50), messages };
    },
  });

  t({
    name: "helm_task_create",
    title: "Create task",
    description: "Create a task in Work (the task board). Global unless `project` is given.",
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
      linkCurrentThread: z.boolean().optional().describe(
        "Called from an unlinked side chat, the new task is linked to it automatically; pass false to leave the chat unlinked, or true to relink an already-linked side chat.",
      ),
    }),
    run: async (i, ctx) => {
      const { project, linkCurrentThread, ...rest } = i;
      const caller = ctx.threadId ? core.getThread(ctx.threadId) : undefined;
      const explicitProjectId = projectIdOf(core, project);
      const inheritedProjectId = caller?.projectId ?? caller?.handoff?.projectId;
      const projectId = explicitProjectId === undefined ? inheritedProjectId : (explicitProjectId ?? undefined);
      const created = core.createTask(
        { ...rest, projectId } as Parameters<HelmCore["createTask"]>[0],
        { actor: actorOf(ctx), ...(ctx.runId ? { byRunId: ctx.runId } : {}) },
      );
      // Never link or take over a project chat when spinning off a tracked task from it.
      if (caller?.kind === "side_chat" && !caller.projectId && (linkCurrentThread === true || (linkCurrentThread !== false && !caller.taskId))) {
        const { task } = core.linkThreadToTask(caller.id, created.id);
        const linked = task ?? created;
        return { task: { ...compactTask(linked), threadId: linked.threadId }, linkedThreadId: caller.id };
      }
      return { task: compactTask(created) };
    },
  });

  t({
    name: "helm_task_update",
    title: "Update task",
    description: 'Patch task fields (title, description, priority, labels, owner, domain, project — "global" or null moves it out of any project — or pr to link/update/unlink a pull request).',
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
        pr: z.object({
          repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/).describe("owner/name, e.g. noscrubs-dev/noscrubs"),
          number: z.number().int().positive(),
          url: z.url().optional().describe("Defaults to https://github.com/<repo>/pull/<number>"),
          headSha: z.string().min(7).optional(),
          ciStatus: CiStatus.optional(),
          codexReviewSha: z.string().optional(),
          codexClean: z.boolean().optional(),
          hasUxChanges: z.boolean().optional(),
          screenshotsAttached: z.boolean().optional(),
          deployStatus: DeployStatus.optional(),
        }).nullable().optional().describe("Attach or update the task's pull request (pass null to unlink)"),
      }),
    }),
    run: async (i, ctx) => {
      const { project, pr: prPatch, ...patch } = i.patch;
      const projectId = projectIdOf(core, project);
      let pr: TaskPRInfo | null | undefined;
      if (prPatch === null) {
        pr = null;
      } else if (prPatch) {
        const existing = core.tasks.get(i.task)?.pr;
        const base = existing && existing.repo === prPatch.repo && existing.number === prPatch.number ? existing : undefined;
        pr = TaskPRInfo.parse({
          ...base,
          ...prPatch,
          url: prPatch.url ?? base?.url ?? `https://github.com/${prPatch.repo}/pull/${prPatch.number}`,
        });
      }
      return {
        task: compactTask(core.updateTask(i.task, {
          ...patch,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(pr !== undefined ? { pr } : {}),
        }, actorOf(ctx), ctx.runId)),
      };
    },
  });

  t({
    name: "helm_task_move",
    title: "Move task status",
    description:
      "Move a task straight to the status it is really in; no intermediate steps. needs_decision = the owner must choose something (this is what puts it in front of them, from any active status, including a PR waiting for their call). " +
      "shipped = finished and in effect: for code, merged with the main branch's checks green after the merge, not merely merged. Until then leave it in_review. " +
      "Shipping or archiving auto-archives linked side chats; pass `result` to post the outcome to Work (the task board).",
    input: z.object({ task: TaskRef, status: TaskStatus, note: z.string().optional(), result: z.string().optional() }),
    run: async (i, ctx) => {
      const r = core.moveTaskStatus(i.task, i.status, actorOf(ctx), i.note, ctx.runId);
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
    run: async (i, ctx) => {
      const res = core.commentOnTask(i.task, i.text, actorOf(ctx));
      if (ctx.runId && core.startedByOutsideEvent(ctx.runId)) {
        core.tasks.setFromOutside(res.breadcrumb.taskId, true);
      }
      return res;
    },
  });

  t({
    name: "helm_task_post_result",
    title: "Post task result",
    description: "Post a result to the task's conversation (flags the task for the owner's attention).",
    input: z.object({ task: TaskRef, content: z.string().min(1) }),
    run: async (i, ctx) => ({ message: core.postTaskResult(i.task, { ...authorOf(core, ctx), content: i.content }) }),
  });

  /* ------------------------------ threads -------------------------------- */

  t({
    name: "helm_thread_list",
    title: "List threads",
    description: "List threads (role main chats, side chats, task threads).",
    input: z.object({ roleId: AgentId.optional(), taskId: z.string().optional(), status: ThreadStatus.optional(), limit: z.number().int().min(1).max(200).default(50) }),
    readOnly: true,
    run: async (i) => core.listThreads(i as Parameters<HelmCore["listThreads"]>[0]),
  });

  t({
    name: "helm_thread_read",
    title: "Peek at thread",
    description:
      "Peek at a thread: its status (title, kind, skill, active run status, message count) and only its single latest message " +
      "(the latest agent message, else the latest message). It never returns the full transcript. To ask that thread for a " +
      "summary, a status update or a follow-up answer, use helm_thread_send instead.",
    input: z.object({ threadId: ThreadId }),
    readOnly: true,
    run: async (i) => threadPeek(core, i.threadId),
  });

  t({
    name: "helm_thread_create",
    title: "Create separate chat",
    description:
      "Open a separate chat that the owner continues in, optionally linked to a task. Use it when they ask to take something to a separate, new or different chat, thread or task. " +
      "Pass `brief` to start Helm working there right away; nothing from that chat comes back here. Give the owner the returned `link`. " +
      "For background work that should report back here, use helm_handoff.",
    input: z.object({
      title: z.string().default(""),
      taskId: z.string().optional().describe("Task id or key this chat is about"),
      autoArchiveOnTaskLand: z.boolean().optional(),
      brief: z.string().trim().min(1).max(16000).optional().describe(
        "Starts Helm in the new chat with this as its first message. It cannot see this chat: include the goal, what is already decided and the owner's own words",
      ),
    }),
    run: async (i, ctx) => {
      const from = ctx.threadId ? core.getThread(ctx.threadId) : undefined;
      if (i.brief && from?.handoff) throw new Error("Complete this handoff here. A background worker cannot start another chat.");
      if (i.brief && ctx.requester.type !== "owner" && ctx.requester.type !== "team_member") throw new Error("Starting a chat needs a human requester.");
      const task = i.taskId ? core.getTask(i.taskId).task : undefined;
      const thread = core.createThread({
        roleId: helmRoleId(core, ctx), title: i.title, kind: "side_chat", taskId: task?.id, autoArchiveOnTaskLand: i.autoArchiveOnTaskLand,
        ...(from && { parentThreadId: from.id, projectId: task ? task.projectId : from.projectId }),
      });
      const link = formatChatDebugUri({ kind: "thread", threadId: thread.id });
      if (!i.brief) return { thread, link };
      const { runId } = core.sendToThread(thread.id, {
        authorType: ctx.requester.type, authorId: ctx.requester.id, authorName: ctx.requester.name,
        content: i.brief, targetPodId: core.podId, wake: true, runId: ctx.runId,
      });
      return { thread, link, runId, status: "started" };
    },
  });

  t({
    name: "helm_thread_detach",
    title: "Make chat independent",
    description: "Turn a background worker started with helm_handoff into the owner's own separate chat: it keeps its history and any running work, and stops reporting back to the chat that started it.",
    input: z.object({ threadId: ThreadId }),
    run: async (i) => ({ thread: core.detachThread(i.threadId), link: formatChatDebugUri({ kind: "thread", threadId: i.threadId }) }),
  });

  t({
    name: "helm_thread_reply",
    title: "Reply in thread",
    description: "Post a message to a thread without waking its agent. `files` shows the owner screenshots and other files of this computer, in this chat too: say in `content` what they are.",
    input: z.object({ threadId: ThreadId, content: z.string().min(1), files: z.array(z.string()).max(10).optional().describe("Full paths, 25 MB each at most") }),
    run: async (i, ctx) => ({
      message: core.replyToThread(i.threadId, { ...authorOf(core, ctx), content: i.content, attachments: i.files?.map((path) => s.attachments.saveFile(path)) }),
    }),
  });

  t({
    name: "helm_thread_send",
    title: "Message thread agent",
    description:
      "Post to a thread and wake its agent: steer a background handoff or fork, ask it a follow-up question, or ask for a summary " +
      "(helm_thread_read only peeks at the latest message). If that agent is mid-turn, the message normally queues until the turn " +
      "ends; pass interrupt: true for an urgent correction or stop so its current run is cancelled, which also ends the commands it has " +
      "running, and it restarts at once with this message (cancel-and-redirect). The result reports interruptedRunIds and queuedBehindActiveRun.",
    input: z.object({
      threadId: ThreadId,
      content: z.string().min(1),
      wake: z.boolean().default(true),
      interrupt: z.boolean().default(false).describe("Cancel the thread's running turn(s) first so this message takes effect immediately"),
    }),
    run: async (i, ctx) => {
      // Never cancel the calling run itself (an agent messaging its own thread).
      const active = core.listActiveRuns().filter((r) => r.threadId === i.threadId && r.id !== ctx.runId);
      const interruptedRunIds: string[] = [];
      if (i.interrupt) {
        for (const run of active) {
          try {
            core.cancelRun(run.id);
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
    title: "Fork thread",
    description:
      "Fork a thread: copy its history up to and including messageId into a new, independent side chat with Helm, so an " +
      "alternative direction can run in parallel without disturbing the original. The fork does not start a run; use " +
      "helm_thread_send on the returned thread to continue it.",
    input: z.object({ threadId: ThreadId, messageId: MessageId, title: z.string().optional() }),
    run: async (i) => {
      const thread = core.branchThread(i.threadId, i.messageId, { title: i.title });
      return { thread, forkedFrom: { threadId: i.threadId, messageId: i.messageId }, copiedMessages: core.threads.transcript(thread.id).length };
    },
  });

  t({
    name: "helm_thread_archive",
    title: "Archive thread",
    description: "Archive a thread.",
    input: z.object({ threadId: ThreadId }),
    run: async (i) => ({ thread: core.archiveThread(i.threadId) }),
  });

  t({
    name: "helm_thread_link_task",
    title: "Link thread to task",
    description: "Link, relink, or unlink a side chat thread and a task. Defaults `thread` to the current thread; pass `task: null` to unlink.",
    input: z.object({
      thread: z.string().optional().describe("Side chat thread id (defaults to the current thread)"),
      task: TaskRef.nullable(),
    }),
    run: async (i, ctx) => {
      const threadId = i.thread ?? ctx.threadId;
      if (!threadId) throw new Error("No current thread: pass `thread` with the side chat id to link.");
      const { thread, task } = core.linkThreadToTask(threadId, i.task);
      return { thread, ...(task ? { task: { ...compactTask(task), threadId: task.threadId } } : {}) };
    },
  });

  /* ---------------------------- chat links ------------------------------- */

  t({
    name: "helm_chat_links_list",
    title: "List chat links",
    description:
      "List external objects / event sources attached to a chat thread or task (github_pr, t3_thread, slack_thread, webhook, url, or custom kinds). " +
      "Defaults to the current thread when no threadId, taskId, kind, or externalId filter is provided.",
    input: z.object({
      threadId: ThreadId.optional().describe("Filter by chat thread id (defaults to current thread when no other filter is set)"),
      taskId: TaskRef.optional().describe("List links across all threads of this task (task id or T-N key)"),
      kind: ThreadLinkKind.optional().describe("Filter by link kind (github_pr, t3_thread, slack_thread, webhook, url, or custom)"),
      externalId: z.string().trim().min(1).max(512).optional().describe("Filter by canonical external id"),
      watchEnabled: z.boolean().optional(),
      includeRemoved: z.boolean().default(false),
      limit: z.number().int().min(1).max(500).default(200),
    }),
    readOnly: true,
    run: async (i, ctx) => {
      const taskId = i.taskId ? core.getTask(i.taskId).task.id : undefined;
      const defaultThreadId = !i.threadId && !taskId && !i.kind && !i.externalId ? ctx.threadId : undefined;
      const links = core.listThreadLinks({
        threadId: i.threadId ?? defaultThreadId,
        taskId,
        kind: i.kind,
        externalId: i.externalId,
        watchEnabled: i.watchEnabled,
        includeRemoved: i.includeRemoved,
        limit: i.limit,
      });
      return { links };
    },
  });

  t({
    name: "helm_chat_link_attach",
    title: "Attach chat link",
    description:
      "Attach (or idempotently update / restore) an external object or event source on a chat thread so inbound updates flow into that chat " +
      "(supports github_pr, t3_thread, slack_thread, webhook, url, or any custom kind). Defaults `threadId` to the current thread.",
    input: z.object({
      threadId: ThreadId.optional().describe("Chat thread id (defaults to the current thread)"),
      kind: ThreadLinkKind.describe("Link kind: github_pr, t3_thread, slack_thread, webhook, url, or a custom snake_case identifier"),
      externalId: z.string().trim().min(1).max(512).describe("Canonical external key (e.g. owner/repo#5307 or full PR URL for github_pr, channel:ts for slack_thread, a Hub webhook's id, or URL)"),
      url: z.string().trim().min(1).max(2048).optional(),
      title: z.string().max(500).optional(),
      status: z.string().trim().min(1).max(64).optional(),
      meta: z.record(z.string(), z.unknown()).optional(),
      watchEnabled: z.boolean().optional(),
    }),
    run: async (i, ctx) => {
      const threadId = i.threadId ?? ctx.threadId;
      if (!threadId) throw new Error("No current thread: pass `threadId` to attach a link.");
      let externalId = i.externalId;
      let url = i.url;
      let meta = i.meta;
      if (i.kind === "github_pr") {
        const parsed = parseGithubPrRef(i.externalId) ?? (i.url ? parseGithubPrRef(i.url) : undefined);
        if (parsed) {
          externalId = parsed.externalId;
          url = url ?? parsed.url;
          meta = { repo: parsed.repo, number: parsed.number, ...meta };
        }
      }
      return core.attachThreadLink({
        threadId,
        kind: i.kind,
        externalId,
        url,
        title: i.title,
        status: i.status,
        meta,
        watchEnabled: i.watchEnabled,
        createdBy: actorOf(ctx),
      });
    },
  });

  t({
    name: "helm_chat_link_update",
    title: "Update chat link",
    description: "Update a chat link's title, url, status, metadata, or watchEnabled flag.",
    input: z.object({
      id: ThreadLinkId,
      url: z.string().trim().min(1).max(2048).nullish(),
      title: z.string().max(500).optional(),
      status: z.string().trim().min(1).max(64).nullish(),
      meta: z.record(z.string(), z.unknown()).optional(),
      mergeMeta: z.boolean().optional(),
      watchEnabled: z.boolean().optional(),
    }),
    run: async (i) => {
      const { id, ...patch } = i;
      return { link: core.updateThreadLink(id, patch) };
    },
  });

  t({
    name: "helm_chat_link_remove",
    title: "Remove chat link",
    description: "Detach (soft-remove) a linked external object from a chat thread.",
    input: z.object({ id: ThreadLinkId }),
    run: async (i) => ({ ok: true as const, link: core.removeThreadLink(i.id) }),
  });

  /* ------------------------------- memory -------------------------------- */

  t({
    name: "memory_search",
    title: "Search memory",
    description:
      "Search Helm's memory (Matters: remembered decisions, preferences, people, ongoing situations) with hybrid full-text + fuzzy vector search. " +
      "Your context already lists the 20 most recent Matter summaries; use this for full details, older history, or Matters linked to an entity / project. " +
      `Each hit has its active associations and up to ${MATTER_SEARCH_HEAD_EVENTS + MATTER_SEARCH_TAIL_EVENTS} evidence events (first ${MATTER_SEARCH_HEAD_EVENTS} + last ${MATTER_SEARCH_TAIL_EVENTS}, ${MATTER_SEARCH_EVENT_CHARS} chars each). ` +
      "Memory is past evidence: live records (tasks, threads, connectors) win when they disagree.",
    input: z.object({
      query: z.string().trim().max(500).optional().describe("What to look for (omit to list the most recent Matters matching the filters)"),
      entityType: z.string().trim().min(1).optional().describe("Only Matters associated with this entity type (project, thread, task, role, person, ...)"),
      entityId: z.string().trim().min(1).optional().describe("Only Matters associated with this entity id"),
      project: ProjectRef.optional().describe("Only Matters associated with this project (id or slug)"),
      limit: z.number().int().min(1).max(20).default(5),
    }),
    readOnly: true,
    run: async (i) => {
      const matters = await core.matters.search({
        query: i.query,
        entityType: i.entityType,
        entityId: i.entityId,
        projectId: i.project ? projectOf(core, i.project).id : undefined,
        limit: i.limit,
      });
      return { matters: matters.map(compactMatterHit) };
    },
  });

  t({
    name: "memory_remember",
    title: "Remember",
    description:
      'Save something to memory right away. Use ONLY when the user explicitly asks you to remember a fact ("remember this", "note that the Austin lease ends in May"); ' +
      "everything else is captured in the background. A fact goes here; how the owner wants things done ('remember that I prefer X', 'never do Y') goes to helm_habit_save, because only habits are in every later chat. " +
      "Pass `matterId` (from your context or memory_search) to add to an existing Matter instead of creating a new one.",
    input: z.object({
      text: z.string().trim().min(1).max(4000).describe("What to remember, in the user's words where possible"),
      title: z.string().trim().min(1).max(120).optional().describe("Concise title for a new Matter (or a new title for matterId)"),
      summary: z.string().trim().min(1).max(300).optional().describe("One-line summary shown in every agent's context"),
      matterId: MatterId.optional().describe("Existing Matter to append to"),
      project: ProjectRef.optional().describe("Associate with this project (default: the thread's project)"),
    }),
    run: async (i, ctx) => {
      const thread = ctx.threadId ? core.getThread(ctx.threadId) : undefined;
      const projectId = i.project
        ? projectOf(core, i.project).id
        : (thread?.projectId ?? thread?.handoff?.projectId);
      const associations = [
        ...(projectId ? [{ entityType: "project", entityId: projectId, state: "confirmed" as const, origin: "explicit" as const }] : []),
      ];
      const evidence = {
        sourceKind: "explicit_remember" as const,
        sourceKey: ctx.threadId ?? actorOf(ctx),
        body: i.text,
        metadata: { by: actorOf(ctx), ...(ctx.threadId ? { threadId: ctx.threadId } : {}), ...(ctx.roleId ? { roleId: ctx.roleId } : {}) },
      };
      return runOrProposeLastingChange(
        { core, secretRequests: s.secretRequests },
        ctx,
        {
          title: `Remember "${clipText(i.title ?? i.text, 60)}"?`,
          summary: `Would save a lasting memory note: "${clipText(i.text, 140)}".`,
        },
        () => {
          const matter = i.matterId
            ? core.matters.append({ matterId: i.matterId, evidence, title: i.title, summary: i.summary, associations })
            : core.matters.create({
                title: i.title ?? clipText(i.text.split("\n")[0] ?? i.text, 80),
                summary: i.summary ?? clipText(i.text.replace(/\s+/g, " "), 200),
                evidence,
                associations,
              });
          return { matter: { id: matter.id, title: matter.title, summary: matter.summary, lockVersion: matter.lockVersion, created: !i.matterId } };
        },
      );
    },
  });

  /* -------------------------------- habits ------------------------------- */

  t({
    name: "helm_habit_list",
    title: "List habits",
    description:
      "List the owner's Habits & Preferences: plain-English standing preferences already included in your context. Use it to find a habit's id before editing or deleting it.",
    input: z.object({}),
    readOnly: true,
    run: async () => ({ habits: core.habits.list().map((h) => ({ id: h.id, text: h.contextSummary })) }),
  });

  t({
    name: "helm_habit_save",
    title: "Save habit",
    description:
      "Create a habit, or update one by id: a plain-English standing preference added to every Helm agent's context " +
      '(e.g. "Always open PRs without merging and include test output", "Ask me in chat before posting to #general on Slack"). ' +
      'Use when the owner states how they like things done ("always…", "never…", "I prefer…", "check with me before…"), including when they say "remember", or asks you to add / change a habit.',
    input: z.object({
      id: HabitId.optional().describe("Existing habit to update (from helm_habit_list); omit to create a new habit"),
      text: z.string().trim().min(1).max(1000).describe("The habit in plain English, ideally in the owner's words"),
    }),
    readOnly: false,
    run: async (i, ctx) =>
      runOrProposeLastingChange(
        { core, secretRequests: s.secretRequests },
        ctx,
        {
          title: `${i.id ? "Update" : "Save"} habit?`,
          summary: `Would add a standing instruction to future chats: "${clipText(i.text, 140)}".`,
        },
        () => {
          const habit = core.habits.upsert({ ...(i.id ? { id: i.id } : {}), contextSummary: i.text });
          return { habit: { id: habit.id, text: habit.contextSummary }, created: !i.id };
        },
      ),
  });

  t({
    name: "helm_habit_delete",
    title: "Delete habit",
    description: "Delete one of the owner's habits by id (from helm_habit_list). Only when the owner asks to drop or forget that habit.",
    input: z.object({ id: HabitId.describe("Habit id from helm_habit_list") }),
    readOnly: false,
    run: async (i, ctx) => {
      const habit = core.habits.require(i.id);
      return runOrProposeLastingChange(
        { core, secretRequests: s.secretRequests },
        ctx,
        {
          title: "Delete habit?",
          summary: `Would remove standing instruction: "${clipText(habit.contextSummary, 140)}".`,
        },
        () => {
          core.habits.delete(habit.id);
          return { ok: true, deleted: { id: habit.id, text: habit.contextSummary } };
        },
      );
    },
  });

  /* -------------------------------- skills ------------------------------- */

  t({
    name: "skill_list",
    title: "List skills",
    description: "List available skills (on-demand runbooks): slug, title, description and whether it is built in. Read one with skill_read only when the current task matches it.",
    input: z.object({}),
    readOnly: true,
    run: async () => ({
      skills: core.skills.list().map((sk) => ({ slug: sk.slug, title: sk.title, description: sk.description, builtin: sk.builtin })),
    }),
  });

  t({
    name: "skill_read",
    title: "Read skill",
    description: 'Read one skill\'s full instructions by slug (or id), e.g. skill_read({ slug: "vendor-payments" }). Available skills are listed in your context and by skill_list.',
    input: z.object({
      slug: z.string().trim().min(1).max(80).optional().describe("Skill slug, e.g. vendor-payments"),
      id: z.string().trim().min(1).max(80).optional().describe("Skill id (skl_...)"),
    }).refine((v) => !!(v.slug || v.id), { message: "pass slug or id" }),
    readOnly: true,
    run: async (i) => {
      const ref = (i.id ?? i.slug) as string;
      const skill = core.skills.resolve(ref);
      if (!skill || skill.archivedAt) throw new Error(`unknown skill "${ref}"; the available skills are listed in your context (or call skill_list)`);
      return { id: skill.id, slug: skill.slug, title: skill.title, description: skill.description, builtin: skill.builtin, body: skill.body };
    },
  });

  /* ------------------------------- browser ------------------------------- */

  t({
    name: "helm_browser_tabs",
    title: "List browser tabs and Web Apps",
    description: "Find the owner's saved Web Apps, the tabs of the pod's Chromium (`tabs`) and of its Blood Browser (`publicTabs`), and the tabs agents may use in the owner's browser, Ardia (`ardiaTabs`).",
    input: z.object({}),
    readOnly: true,
    run: async () => ({
      apps: s.webApps.listApps().map(compactWebApp),
      tabs: (await s.cdpBrowser.listTabs()).map(compactTab),
      ...(s.publicBrowser && { publicTabs: (await s.publicBrowser.listTabs()).map(compactTab) }),
      ardiaTabs: s.ardiaHub.tabs().map(compactTab),
    }),
  });

  t({
    name: "helm_browser_open",
    title: "Open browser tab",
    description:
      "Open a URL, or open a saved Web App by appId. The modes are different browsers that share no cookies or logins:\n" +
      "- public: Blood Browser, a light browser for signed-out public pages, on computers that have it. Its encryption is unaudited: " +
      "NEVER type a password, code, key or other secret there. A page it can't show (the site blocks it or asks for a captcha, it stays blank, " +
      "or it has audio or video) opens in managed-pod instead, and `note` says why. " +
      "So the address may be loaded twice: for links that work once or carry a login (magic links, password resets, private shares) choose managed-pod.\n" +
      "- managed-pod: the pod's own Chromium, without the owner's logins; focuses the tab. For signing in, forms with private data, media and downloads.\n" +
      "- user-chrome: a tab in the owner's own browser, Ardia, signed in with their sessions; opens in the BACKGROUND and never steals the owner's focus unless activate: true. " +
      "Fails with \"Ardia is not connected\" when their Ardia isn't open on this computer: ask them to open it for pages that need their login.\n" +
      "- auto: user-chrome when newTab is set and Ardia is connected; else public for a URL when this computer has it; else managed-pod.\n" +
      "`engine` in the result says which of the pod's browsers has the tab (blood or chromium). It stays there: to move on in another browser, open the page again with that mode. " +
      'To work in a logged-in Web App without disturbing the owner\'s own tab, open a background sub-tab: { mode: "user-chrome", appId: "slack", newTab: true }, ' +
      "act on the returned tab.tabId with helm_browser_action (mode: user-chrome), then close it with helm_browser_close.",
    input: z.object({
      url: z.string().trim().min(1).optional(),
      appId: z.string().trim().min(1).optional(),
      pinned: z.boolean().optional(),
      activate: z.boolean().optional().describe("Bring the tab to the front. Default: true in the pod's browsers, false for user-chrome."),
      mode: BrowserMode.default("auto"),
      newTab: z.boolean().optional().describe("In user-chrome every tab is a new one; with mode auto this picks user-chrome when Ardia is connected."),
    }).default({ mode: "auto" }),
    run: async (i) => {
      const userChrome = i.mode === "user-chrome" || (i.mode === "auto" && i.newTab === true && s.ardiaHub.connected);
      if (userChrome) {
        const tab = await s.ardiaHub.openTab({
          ...(i.url && { url: i.url }), ...(i.appId && { appId: i.appId }), activate: i.activate ?? false,
        });
        return { tab, via: "chrome_extension", mode: "user-chrome" };
      }
      return s.browser.openPodTab({
        mode: i.mode, ...(i.url && { url: i.url }), ...(i.appId && { appId: i.appId }), ...(i.pinned !== undefined && { pinned: i.pinned }),
        activate: i.activate ?? true,
      });
    },
  });

  t({
    name: "helm_browser_close",
    title: "Close browser tab",
    description:
      "Close a browser tab by tabId. mode: managed-pod or public (a tab of the pod's own browsers), user-chrome (a tab an agent opened in Ardia; the owner's own tabs " +
      "are refused), auto (user-chrome when tabId is a delegated tab there, else the pod's).",
    input: z.object({ tabId: z.number().int().nonnegative(), mode: BrowserMode.default("auto") }),
    run: async (i) => {
      let userChrome = i.mode === "user-chrome";
      if (i.mode === "auto" && s.ardiaHub.tabs().some(({ tabId }) => tabId === i.tabId)) {
        // The pod's tabs and the owner's are numbered separately: never guess between two live tabs.
        if (s.browser.hasPodTab(i.tabId)) {
          throw new Error(`tab ${i.tabId} exists both in the pod browser and in the owner's browser; pass mode "managed-pod" or "user-chrome"`);
        }
        userChrome = true;
      }
      if (userChrome) return { ...(await s.ardiaHub.closeTab(i.tabId)), via: "chrome_extension", mode: "user-chrome" };
      return s.browser.closePodTab(i.tabId);
    },
  });

  t({
    name: "helm_browser_status",
    title: "Browser status",
    description: "What browsers this computer has: whether the owner's Ardia is connected (`ardia.connected`, needed for mode user-chrome), the tabs agents may use there, the pod's own browser, and whether it has Blood Browser for public pages (`public`).",
    input: z.object({}),
    readOnly: true,
    run: async () => ({ local: s.browser.localCapabilities(), public: !!s.publicBrowser, ardia: s.ardiaHub.status(), tabs: s.ardiaHub.tabs() }),
  });

  t({
    name: "helm_browser_action",
    title: "Browser action",
    description:
      "Act in a browser: snapshot_aria (returns [ref=...] handles; <select>s list their options), click/hover/type/press by ref, select (pick a native <select> option by value or label — use instead of click/type on dropdowns), navigate, screenshot, dialog (accept/dismiss an open alert/confirm/prompt; a result carrying `dialog` means one is open and the page waits for it). mode: user-chrome (the tabs agents may use in the owner's Ardia), managed-pod (the pod's Chromium), public (Blood Browser, signed out: NEVER type passwords or secrets there, its encryption is unaudited), auto (the first, else the pod's browser that the last page was opened in). Pass the tabId from helm_browser_open: a tab is always acted on in the browser it is in, whatever the mode. Without a tabId it fails over to other computers of the owner; when none has Ardia connected, user-chrome fails with \"Ardia is not connected\".",
    input: z.object({
      mode: BrowserMode.default("auto"),
      affinityPodId: z.string().optional(),
      tabId: z.number().int().optional(),
      action: BrowserAction,
      timeoutMs: z.number().int().positive().max(120_000).default(15_000),
    }),
    run: async (i, ctx) => capAriaSnapshot(await s.browser.route({ ...i, ...(ctx.runId ? { runId: ctx.runId } : {}) })),
  });

  t({
    name: "helm_browser_takeover",
    title: "Request human takeover",
    description:
      "Ask the human to take over a tab in their own browser (one opened with mode user-chrome, or one they handed over), for example to sign in. Automation in it pauses until they resume. " +
      "Not for the pod's own browser: nobody sees it, so open the page with mode user-chrome first.",
    input: z.object({ tabId: z.number().int(), reason: z.string().min(1) }),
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
      "Only has data when the user works in Helm's own interface; Helm records nothing about what they look at in Ardia. An empty result means there is no data, and an old agoSec means it is not what they see now: then ask them. " +
      "What the user was last looking at in Helm (active Web App, Browser tab, task in Work, Agent thread, App or Automation, Clip, or frontmost OS app) and their recent navigation history across all of Helm — not just web pages, including every Helm section, task, thread, app, automation, and clip they visited. Use it when the user says \"what I'm looking at\", \"this page/order/task\", or \"the thing I checked a minute ago\". Entries are newest first with `agoSec`; follow up with helm_browser_action(tabId), helm_thread_read(entityId), or helm_task_get(entityId).",
    input: z.object({
      limit: z.number().int().min(1).max(ACTIVITY_LIST_MAX_LIMIT).default(USER_ACTIVITY_TOOL_LIMIT).describe(`Max history entries (default ${USER_ACTIVITY_TOOL_LIMIT}, max ${ACTIVITY_LIST_MAX_LIMIT})`),
      sinceMinutes: z.number().positive().max(20_160).optional().describe("Only visits from the last N minutes"),
      kind: ActivityKindFilter.default("all").describe("all | web (Web Apps + Browser tabs) | helm (Helm sections) | one kind: web_app, browser_tab, board (Work), task, agent, thread, inbox, app, clip, memory, settings, os_app"),
      query: z.string().trim().max(200).optional().describe("Case-insensitive match on title, URL, app name, or entity id"),
    }),
    readOnly: true,
    run: async (i) => userActivityView(core, i),
  });

  /* ------------------------------ MCP & CLIs ----------------------------- */

  t({
    name: "mcp_list_tools",
    title: "List MCP tools",
    description:
      "List enabled MCP servers and the tools they expose. Returns one compact line per tool by default (\"name(param*, optional): summary\"; * = required, `: […]` / `: {…}` = a list / object of that shape, a|b = allowed values); pass tool: \"<name>\" for a single tool's full JSON schema (full: true for every schema). Servers you may not call are listed with error \"not_allowed_for_agent\" (an agent setting the owner changes in Edit Agent → MCP servers — not a sign-in problem).",
    input: z.object({
      server: z.string().optional(),
      tool: z.string().optional().describe("Return full inputSchema for this tool (exact name, else substring match)"),
      full: z.boolean().optional().describe("Return every tool's full inputSchema (large)"),
    }),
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
          const tools = (await s.mcp.discoverTools(m.id)).filter(isToolVisibleToModel);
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
    description: "Invoke a tool on a registered MCP server (the server must be in this agent's allowedMcpServers). Returns { result } (the tool's structured/JSON output) or { text }, plus isError / _meta when set.",
    input: z.object({ server: z.string().min(1), tool: z.string().min(1), arguments: McpArguments.describe("Object with the tool's own parameters") }),
    run: async (i, ctx) => {
      if (ctx.roleId) {
        const role = core.getRole(ctx.roleId);
        if (!(role && roleAllowsMcpServer(role, i.server))) throw new Error(mcpAccessDeniedMessage(role?.slug ?? String(ctx.roleId), [i.server]));
      }
      let raw: McpCallResult;
      try {
        raw = await s.mcp.callTool(i.server, i.tool, i.arguments);
      } catch (error) {
        let hint: string | undefined;
        try {
          hint = s.t3Code?.diagnoseConnectionError?.(i.server, error);
        } catch {
          // Diagnosis is best-effort; surface the original failure.
        }
        if (hint) throw new Error(hint, { cause: error });
        // Only a server that answered can explain itself; an outage keeps its own message.
        const usage = /MCP tools\/call failed/.test((error as Error).message) ? await toolUsage(s.mcp, i.server, i.tool) : undefined;
        if (usage) throw new Error(`${(error as Error).message}\n${usage}`, { cause: error });
        throw error;
      }
      const out = compactMcpCallResult(raw);
      if (raw.isError && /schema|argument|parameter|property|required|unknown (?:tool|or hidden field)|invalid_input/i.test(JSON.stringify(out).slice(0, 2_000))) {
        const usage = await toolUsage(s.mcp, i.server, i.tool);
        if (usage) out.usage = usage;
      }
      if (!raw.isError && ctx.threadId) {
        try {
          let cached = s.mcp.cachedTools(i.server)?.find((t) => t.name === i.tool);
          if (!cached && !s.mcp.cachedTools(i.server)) {
            const discovered = await s.mcp.discoverTools(i.server).catch(() => []);
            cached = discovered.find((t) => t.name === i.tool);
          }
          // Record strictly read-only tool provenance (with bounded recordedAnswer) so `helm_show` + "Keep as app" can prove liveness.
          const isRecordsRead = i.tool === "records_query" || i.tool === "records_get" || i.tool === "records_aggregate";
          const isStrictlyReadOnly =
            isRecordsRead ||
            (cached?.annotations?.readOnlyHint === true && cached?.annotations?.destructiveHint !== true);
          if (isStrictlyReadOnly) {
            let sampleKeys: string[] | undefined;
            let recordedAnswer: unknown;
            try {
              const decoded = decodeMcpResult(raw);
              recordedAnswer = boundRecordedAnswer(decoded);
              const rows = Array.isArray(decoded)
                ? decoded
                : decoded && typeof decoded === "object" && Array.isArray((decoded as Record<string, unknown>).rows)
                  ? ((decoded as Record<string, unknown>).rows as unknown[])
                  : decoded && typeof decoded === "object" && Array.isArray((decoded as Record<string, unknown>).items)
                    ? ((decoded as Record<string, unknown>).items as unknown[])
                    : undefined;
              if (rows && rows.length > 0 && rows[0] && typeof rows[0] === "object") {
                sampleKeys = Object.keys(rows[0] as Record<string, unknown>).slice(0, 40);
              } else if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
                sampleKeys = Object.keys(decoded as Record<string, unknown>).slice(0, 40);
              }
            } catch { /* ignore */ }
            recordChatToolProvenance(
              { threadId: ctx.threadId, runId: ctx.runId },
              {
                server: i.server,
                tool: i.tool,
                ...(i.arguments && Object.keys(i.arguments).length ? { arguments: i.arguments } : {}),
                ...(sampleKeys?.length ? { sampleKeys } : {}),
                ...(recordedAnswer !== undefined ? { recordedAnswer } : {}),
              },
            );
          }
          const captured = await captureMcpAppUi({
            server: i.server,
            tool: i.tool,
            toolInfo: cached,
            args: i.arguments,
            result: raw,
            mcp: s.mcp,
            core,
            attachments: s.attachments,
            ctx,
          });
          if (captured) {
            out.uiId = captured.ui.id;
            if (captured.blockedDomains.length) {
              out.uiNotice = `External network addresses requested by ${i.server} (${captured.blockedDomains.join(", ")}) are blocked in this version.`;
            }
          }
        } catch {
          // MCP App view loading is progressive enhancement; never fail the tool call itself.
        }
      }
      try {
        const helmAutoWatch = autoWatchT3(s, i.server, i.tool, i.arguments, raw, ctx);
        if (helmAutoWatch) out.helmAutoWatch = helmAutoWatch;
        if (i.tool === "t3_project_list") s.t3Code?.noteProjectList(i.server, i.arguments, raw);
      } catch {
        // Watching / project caching is best-effort; the call itself succeeded.
      }
      return out;
    },
  });

  t({
    name: "cli_list",
    title: "List CLIs",
    description: "List CLIs discovered on this pod's PATH plus user-registered CLIs.",
    input: z.object({}),
    readOnly: true,
    run: async () => ({ clis: s.cli.discover().map((c) => ({ name: c.name, description: c.description, custom: c.custom })) }),
  });

  t({
    name: "cli_run",
    title: "Run CLI",
    description:
      "Run a CLI installed on this pod with an argv array (no shell). Your context lists the well-known CLIs this pod does not have.",
    input: z.object({
      cli: z.string().min(1),
      args: z.array(z.string()).default([]),
      cwd: z.string().optional(),
      stdin: z.string().optional(),
      timeoutMs: z.number().int().positive().max(600_000).default(60_000),
    }),
    run: async (i, ctx) => s.cli.run(i, { runId: ctx.runId, signal: ctx.signal }),
  });

  /* ------------------------------- Slack --------------------------------- */

  t({
    name: "slack_post_message",
    title: "Post to Slack",
    description: "Post a message to a Slack channel or thread.",
    input: z.object({ channel: z.string().min(1), text: z.string().min(1), threadTs: z.string().optional() }),
    run: async (i) => {
      const slack = s.slack();
      if (slack) return slack.postMessage(i);
      // No bot token: post as the owner through the saved Slack sign-in.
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
    run: async (i, ctx) => {
      const rec = s.android.enqueue(i.command as Parameters<AndroidCommandQueue["enqueue"]>[0], actorOf(ctx));
      if (!i.waitMs) return { commandId: rec.command.commandId, status: rec.status };
      const done = await s.android.waitFor(rec.command.commandId, i.waitMs);
      return { commandId: rec.command.commandId, status: done?.status, error: done?.error, snapshot: done?.snapshot };
    },
  });
}

