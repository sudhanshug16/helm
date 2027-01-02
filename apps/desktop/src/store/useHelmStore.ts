import { backgroundOrigin } from "../lib/background-page";
import { isBrowserTab, navigateStandalone, openPlaceTab, tabIsNewChat, tabThread } from "../lib/browser-tab-flag";
import { placeSection, type HelmPlace } from "../lib/places-url";
import {
  DEFAULT_MAIN_AGENT_ID, isQuietTime, isNewerVersion, looksTechnicalError, normalizeMessageOrder, nowIso, ProjectId, projectThreadId, QuietTimeConfig, RunPlacement, stripBidiControls, toPlainError, type AgentId, type Attachment, type AgentRole, type AgentRun, AgentRunStatus, type Breadcrumb,
  type ChatUi, type ClientUpdateRegistration, type ComputerFacts, type ConnectorConfig, type HelmStreamEvent, type LiveMessage, type MessageOrder, type MessageOrderEntry,
  type Matter, type McpServerConfig, type SecretRequest, type MeshUpdateStatus, type PeerSyncProgress, type PodNode, type PodUpdateState,
  type Project, type ProjectCreateInput, type ProjectUpdateInput, type Skill, type SkillId, type SkillUpsertInput, type RpcInput, type RpcMethod, type RunComputer, type Task, type TaskId,
  type TaskStatus, type Thread, type ThreadBulkAction, type ThreadId, type ThreadLink, type ThreadLinkAttachInput, type ThreadLinkId, type ThreadLinkUpdateInput, type ThreadMessage, type MessageDelivery, type MessageId, type TriggerView, type UserHabit,
  type T3CodeWatch, type PodBrowserTab, type WebApp, type ToolCall, isTerminalRunStatus, isToolCallGoing, parseChatDebugUri,
} from "@helm/protocol";
import { create } from "zustand";
import { hasDetectedT3, useDeveloperMode } from "../lib/dev-mode";
import { clearCompanyAppDrafts } from "../lib/drafts";
import { desktopUpdates, mergePodUpdate, type ClientUpdateProgress, type DesktopUpdateRuntime } from "../lib/desktop-updates";
import { DEFAULT_DAEMON, HelmClient, HelmRpcError, normalizeDaemonUrl, PodUnreachableError, type HelmTransport } from "../lib/helm-client";
import { isLoopbackUrl, loadPodConfig, mergePodsIntoConfig, readCachedPodConfig, savePodConfig, tokenForPod, type SharedPodConfig } from "../lib/pod-config";
import { popoutTargetFromSearch, type PopoutTarget } from "../lib/popout";
import { shortTitle, waitingThreadFor } from "../lib/attention";
import { DeltaBuffer } from "../lib/delta-buffer";
import { applyThreadBulk, bulkActionApplies, type ChatListFilter } from "../lib/chat-list";
import {
  addOpenChatTab, hasSavedOpenChatTabs, pruneOpenChatTabs, readOpenChatTabs, removeOpenChatTab, resolveOpenChatTabs, writeOpenChatTabs,
} from "../lib/open-chat-tabs";
import { readChatLastActive, selectChatsToTidy, touchChatActivity, writeChatLastActive } from "../lib/auto-tidy";
import { isUnclearFailure, postMessage } from "../lib/post-message";
import { draftTaskFromPrompt, localTimezone } from "../lib/presentation";

/** The page this tab was opened for (`?popout=<key>&bare=1`); undefined in the Helm app's hidden page and tests. */
const initialPopoutTarget = (): PopoutTarget | undefined =>
  popoutTargetFromSearch(typeof window !== "undefined" && window.location ? window.location.search : "");

/** A tab always shows the section it was opened for. */
export function popoutView(target: PopoutTarget | undefined): Partial<Pick<HelmState, "section">> {
  return target ? { section: target.section } : {};
}

/**
 * In a browser tab every chat has its own tab. A chat a draft just became, and a hand-off (the work inside this chat,
 * with its own way back), stay in the tab they were opened from.
 */
export function opensOwnTab(state: Pick<HelmState, "threads" | "threadId" | "chatDraft">, id: ThreadId): boolean {
  const thread = (wanted?: ThreadId) => state.threads.find((item) => item.id === wanted);
  const here = thread(state.threadId), there = thread(id);
  return !state.chatDraft && !!here && !!there && here.id !== there.id && !there.handoff && !(here.handoff && here.parentThreadId === there.id);
}

type SnapshotTransport = HelmTransport & Pick<HelmClient, "callSystem">;

export const activeStatuses = ["backlog", "working", "needs_decision", "blocked", "in_review", "parked", "ready"] as const satisfies readonly TaskStatus[];
export type HistoryStatus = "shipped" | "archived";
export type Section = "board" | "apps" | "agents" | "clips" | "memory" | "settings";
/**
 * Which part of the Apps section (`section === "apps"`) is showing: Apps built in Studio (the default),
 * existing scripted UI apps (structured / sandbox `kind: "ui"` automations), headless Automations,
 * or Schedules (repeats, one-time reminders and event triggers).
 */
export type AppsMode = "apps" | "schedules";
/** Settings sub-pages (left rail of the Settings view). */
export type SettingsTab = "general" | "habits" | "memory" | "quiet" | "permissions" | "dictation" | "pods" | "hub" | "integrations" | "automations" | "skills" | "harnesses" | "secrets" | "updates";
export type ConnectionMode = "idle" | "connecting" | "offline" | "live";
/**
 * A specific item another surface asked a section view to show: the Apps section selects the automation,
 * Clips opens the clip, Memory opens the Matter. The view consumes and clears it.
 */
export type EntityLink =
  | { kind: "automation"; id: string; nonce: number }
  | { kind: "clip"; id: string; nonce: number }
  | { kind: "matter"; id: string; nonce: number };

interface Snapshot {
  /** Every project, archived included (badges still resolve); pickers show only active ones. */
  projects: Project[];
  /** Skills (archived included), loaded by the Skills settings page and kept live by `skill.updated`. */
  skills: Skill[];
  tasks: Task[];
  threads: Thread[];
  /** Generic external links attached to Helm chats (`threads.links.list` + `thread.link.*`). */
  threadLinks: ThreadLink[];
  roles: AgentRole[];
  /** The default agent (`agents.list` / `agent.default_changed`): Quick Add and the catch-all routing rule use it. */
  defaultRoleId?: AgentId;
  /** Active runs, the newest finished ones, and older ones loaded where they are shown (see `liveRuns`). */
  runs: AgentRun[];
  /** Whether `runs` holds every run, which totals need (see `loadAllRuns`). */
  allRuns: boolean;
  /** User Habits, loaded by Settings → Habits and kept live by `habit.updated` / `habit.deleted`. */
  habits: UserHabit[];
  /** Unified memory: Matters, most recently active first (archived ones included once seen). */
  matters: Matter[];
  pods: PodNode[];
  /** Display names for all known pods (live peers + replicated `mesh.pod.*` identities). */
  podNames: Record<string, string>;
  /** Every computer that can work on chats, also those that are no pod here (only the Hub connects them). */
  computers: RunComputer[];
  /** Known computer facts (`podId` → version, AIs, browsers, OS/arch), including Hub-only computers. */
  computerFacts: Record<string, ComputerFacts>;
  connectors: ConnectorConfig[];
  /** Schedules, reminders and event triggers (`triggers.list`, kept current on `trigger.updated`). */
  triggers: TriggerView[];
  /** Bumped on every `trigger.updated` event so open schedule views reload. */
  triggersRevision: number;
  quiet: QuietTimeConfig;
  /** The order of computers that take a turn (`runPlacement.get`). */
  placement: RunPlacement;
  /** Live op-log sync progress per peer URL (`mesh.sync_status` + `mesh.sync.progress`). */
  syncProgress: Record<string, PeerSyncProgress>;
  updateStatus: MeshUpdateStatus | null;
  /** MCP servers registered on the pod (`mcp.servers.list`). */
  mcpServers: McpServerConfig[];
  /** Pending secure-input cards (`secrets.requests.list` + `secret_request.*`). Metadata only — never values. */
  secretRequests: SecretRequest[];
  /** T3 Code threads linked to Helm chats / tasks (`integrations.t3_code.watches.list` + `t3.watch.updated`). */
  t3Watches: T3CodeWatch[];
  /** The person's Web Apps (`browser.apps.list`). */
  webApps: WebApp[];
  /** Tabs of the pod's own Chromium (`browser.tabs.list`), which a message can refer to. */
  browserTabs: PodBrowserTab[];
}

const emptySnapshot = (): Snapshot => ({
  projects: [], skills: [], tasks: [], threads: [], threadLinks: [], roles: [], defaultRoleId: undefined, runs: [], allRuns: false, habits: [], matters: [],
  pods: [], podNames: {}, computers: [], computerFacts: {}, connectors: [], triggers: [], triggersRevision: 0, quiet: QuietTimeConfig.parse({}), placement: RunPlacement.parse({}),
  syncProgress: {}, updateStatus: null, mcpServers: [], secretRequests: [], t3Watches: [],
  webApps: [], browserTabs: [],
});

const clearedView = () => ({
  taskId: undefined, threadId: undefined, messageId: undefined, memoryEntity: undefined, breadcrumbs: {}, messages: {}, chatUis: {}, streaming: {}, replyNotified: {},
  messageCursors: {}, runCursors: {}, toolDetails: {}, history: { shipped: undefined, archived: undefined }, counts: {},
  movedRuns: {}, checkingRuns: [],
});

export type ProjectModalState = { mode: "create" } | { mode: "edit"; id: ProjectId };

/** Page size for `threads.messages` (newest first). */
export const MESSAGE_PAGE = 100;

/**
 * Characters of tool inputs and outputs that come with a page from another machine, newest message first. Most chats
 * fit whole; in the others an older row loads its values when it is opened (`loadToolDetails`).
 */
export const TOOL_BUDGET_CHARS = 100_000;

/** A pod on this computer sends whole pages: that opens a chat just as fast, and every row at once. */
const messagePage = (origin: string) => ({ limit: MESSAGE_PAGE, ...(!isLoopbackUrl(origin) && { toolRowBudgetChars: TOOL_BUDGET_CHARS }) });

/** Where `toolDetails` keeps the values of a call: another state of the same call may have other values. */
export const toolDetailsKey = (messageId: ThreadMessage["id"], call: Pick<ToolCall, "id" | "status">) => `${messageId}/${call.id}/${call.status}`;

export function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some(({ id }) => id === item.id) ? items.map((old) => old.id === item.id ? item : old) : [item, ...items];
}

export type HelmState = HelmStore;

/** One chronological piece of a streaming reply: a run of text, or a live tool call (by id). */
export type StreamSegment =
  | { kind: "text"; text: string }
  | { kind: "tool"; toolCallId: string };

/** A reply still streaming from the pod, keyed by its message id; finalized by `message.created`. */
/** A line for the person. In a page it is a toast, from the app a system notification. `at`: the place it is about. `reply`: it says no more than what is in that chat. */
export interface Notice { text: string; details?: string; at?: HelmPlace; reply?: boolean }

export interface StreamingMessage {
  threadId: ThreadId;
  runId: AgentRun["id"];
  /** All text so far, concatenated. */
  text: string;
  /** Text and tool calls in the order they happened. */
  segments: StreamSegment[];
  /** Latest live state of every tool call in `segments`. */
  toolCalls: Record<string, ToolCall>;
  /** Canonical interleaved order matching `ThreadMessage.order`. */
  order?: MessageOrder;
  /** Inline UIs attached to this live reply (also cached in `chatUis[threadId]`). */
  uis?: ChatUi[];
  /** The connection dropped: text is missing here unless the pod sends `message.live` (pods before it do not). */
  cut?: boolean;
}

const emptyStream = (threadId: ThreadId, runId: AgentRun["id"]): StreamingMessage => ({ threadId, runId, text: "", segments: [], toolCalls: {} });

/** Convert a store `StreamingMessage` into the canonical protocol `LiveMessage` consumed by `liveParts` and `timeline`. */
export function toLiveMessage(
  messageId: MessageId,
  stream: Pick<StreamingMessage, "threadId" | "runId" | "text"> & Partial<Pick<StreamingMessage, "segments" | "toolCalls" | "order" | "uis">>,
  threadUis?: readonly ChatUi[],
): LiveMessage {
  const segments = stream.segments ?? (stream.text ? [{ kind: "text" as const, text: stream.text }] : []);
  const text = stream.text || segments.filter((seg): seg is Extract<StreamSegment, { kind: "text" }> => seg.kind === "text").map((seg) => seg.text).join("");
  const callMap = stream.toolCalls ?? {};
  const tools: { at: number; call: ToolCall }[] = [];
  let pos = 0;
  const seen = new Set<string>();
  for (const seg of segments) {
    if (seg.kind === "text") {
      pos += seg.text.length;
    } else {
      const call = callMap[seg.toolCallId];
      if (call && !seen.has(call.id)) {
        seen.add(call.id);
        tools.push({ at: pos, call });
      }
    }
  }
  for (const call of Object.values(callMap)) {
    if (!seen.has(call.id)) {
      seen.add(call.id);
      tools.push({ at: pos, call });
    }
  }
  const order = stream.order?.length
    ? stream.order
    : normalizeMessageOrder(
        segments.flatMap((seg): MessageOrderEntry[] => seg.kind === "text" ? (seg.text.length ? [{ text: seg.text.length }] : []) : [{ tool: seg.toolCallId }]),
      );
  const uis = stream.uis?.length ? stream.uis : threadUis?.length ? [...threadUis] : undefined;
  return {
    threadId: stream.threadId,
    runId: stream.runId,
    messageId,
    text,
    tools,
    ...(order.length > 0 && { order }),
    ...(uis && { uis }),
  };
}

/** Append a text delta: extends the last text segment, or opens a new one after a tool call. */
export function appendStreamText(stream: StreamingMessage, delta: string): StreamingMessage {
  const segments = stream.segments ?? (stream.text ? [{ kind: "text" as const, text: stream.text }] : []);
  const last = segments.at(-1);
  const next = last?.kind === "text"
    ? [...segments.slice(0, -1), { kind: "text" as const, text: last.text + delta }]
    : [...segments, { kind: "text" as const, text: delta }];
  return { ...stream, text: stream.text + delta, segments: next, toolCalls: stream.toolCalls ?? {} };
}

/** Upsert a live tool call: updates keep their original place; a new call is appended in order. */
export function upsertStreamTool(stream: StreamingMessage, call: ToolCall): StreamingMessage {
  const segments = stream.segments ?? (stream.text ? [{ kind: "text" as const, text: stream.text }] : []);
  const known = segments.some((segment) => segment.kind === "tool" && segment.toolCallId === call.id);
  return {
    ...stream,
    segments: known ? segments : [...segments, { kind: "tool", toolCallId: call.id }],
    toolCalls: { ...stream.toolCalls, [call.id]: call },
  };
}

/** A reply as the pod has it, with its text and tool calls back in order. */
function liveStream(state: HelmState, { threadId, runId, messageId, text, tools, order, uis }: LiveMessage): StreamingMessage {
  const stored = state.messages[threadId];
  const known = state.streaming[messageId]?.toolCalls;
  let stream = emptyStream(threadId, runId);
  let shown = stored?.some((item) => item.id === messageId) ? text.length : 0;
  const showText = (end: number) => {
    if (end > shown) stream = appendStreamText(stream, text.slice(shown, end));
    shown = Math.max(shown, end);
  };
  for (const { at, call } of tools) {
    showText(at);
    if (toolPersisted(stored, call)) continue;
    const had = known?.[call.id];
    // The pod leaves out large values. Those of a finished call no longer change.
    const full = call.omitted && had && call.finishedAt && had.finishedAt === call.finishedAt;
    stream = upsertStreamTool(stream, full ? had : call.omitted?.includes("input") ? { ...call, input: undefined } : call);
  }
  showText(text.length);
  return {
    ...stream,
    ...(order?.length && !stored?.some((item) => item.id === messageId) && { order }),
    ...(uis?.length && { uis }),
  };
}

/** Drop live tool calls a persisted message now carries; drops an entry left with nothing to show. */
function withoutPersistedTools(streaming: Record<string, StreamingMessage>, message: ThreadMessage): Record<string, StreamingMessage> {
  if (!message.toolCalls?.length) return streaming;
  const persisted = new Set(message.toolCalls.map((call) => call.id));
  let changed = false;
  const out: Record<string, StreamingMessage> = {};
  for (const [id, item] of Object.entries(streaming)) {
    const tools = item.toolCalls ?? {};
    if (item.threadId !== message.threadId || !Object.keys(tools).some((key) => persisted.has(key))) {
      out[id] = item;
      continue;
    }
    changed = true;
    const segments = (item.segments ?? []).filter((segment) => segment.kind === "text" || !persisted.has(segment.toolCallId));
    if (!segments.length && !item.text) continue;
    out[id] = { ...item, segments, toolCalls: Object.fromEntries(Object.entries(tools).filter(([key]) => !persisted.has(key))) };
  }
  return changed ? out : streaming;
}

/** Whether a persisted message in the thread already carries this tool call (a late live frame must not resurrect it). */
function toolPersisted(messages: readonly ThreadMessage[] | undefined, call: ToolCall): boolean {
  return !!messages?.some((message) => message.toolCalls?.some((item) => item.id === call.id));
}

/**
 * The one pod a page talks to: the helmd it came from or, for the app's hidden page, belongs to.
 * Vite's dev page came from Vite.
 */
const ownPod = () => backgroundOrigin() ?? (servedByHelmd() ? window.location.origin : DEFAULT_DAEMON);
const servedByHelmd = () => typeof window !== "undefined" && /^https?:/.test(window.location?.origin ?? "") && !import.meta.env.DEV;

interface HelmStore extends Snapshot {
  origin: string;
  /** Shared pod config (`~/.helm/pods.json` in the app's hidden page, localStorage otherwise). */
  podConfig: SharedPodConfig;
  /** podId of the connected pod (from its health check). */
  connectedPodId?: string;
  /**
   * The `system.update_status` request in flight. `pods` are the per-pod events to replay onto its reply; `base` is
   * the `updateStatus` those events left behind, so any other value means something newer landed and the reply is stale.
   */
  updateStatusWait?: { request: Promise<MeshUpdateStatus | undefined>; base: MeshUpdateStatus | null; pods: PodUpdateState[] };
  /** idle: not started · connecting: first attempt · offline: retrying in the background · live: connected. */
  mode: ConnectionMode;
  probing: boolean;
  nextRetryAt?: number;
  issueCode?: string;
  hasToken: boolean;
  streamOnline: boolean;
  /** True after a live page loses its event stream connection, until it reconnects. */
  streamDisconnected: boolean;
  /** Parts of this pod's data that have not loaded since connecting; they are being asked for again. */
  notLoaded: EssentialPart[];
  session: number;
  issue?: string;
  section: Section;
  /** Create / edit project modal (rendered by the shell so any view can open it). */
  projectModal?: ProjectModalState;
  taskId?: TaskId;
  threadId?: ThreadId;
  messageId?: ThreadMessage["id"];
  memoryEntity?: string;
  /** The Chat view's Chats rail filter (`Recent` / `Unread` / `Archived`). */
  chatListFilter: ChatListFilter;
  /** The Chat view shows a blank draft chat (`+ New chat`); the first message creates the side chat. */
  chatDraft: boolean;
  /** The list of open chats (persisted in localStorage). */
  openChatTabs: ThreadId[];
  /** Remove `id` from `openChatTabs` (never archives or deletes the thread) and switch to a neighbor tab. */
  closeChatTab(id: ThreadId): void;
  /** `+ New chat`: show Chat on a blank draft with the composer focused (no thread yet). */
  startNewChat(): void;
  setChatListFilter(filter: ChatListFilter): void;
  /**
   * Mark read / archive / unarchive many chats in one `threads.bulk` call (one pod transaction), falling back to
   * per-thread `threads.markRead` / `threads.archive` on pods that predate it. Updates `threads` as soon as it lands;
   * archiving the chat on screen moves Chat back to the main thread.
   */
  bulkUpdateThreads(threadIds: readonly ThreadId[], action: ThreadBulkAction): Promise<{ updated: number; threadIds: ThreadId[] }>;
  /** Restore one archived chat. */
  unarchiveThread(threadId: ThreadId): Promise<Thread>;
  /** Link, relink (another task) or unlink (`null`) a side chat and a task through `threads.linkTask`. */
  linkThreadToTask(threadId: ThreadId, taskId: TaskId | null): Promise<{ thread: Thread; task?: Task }>;
  /** Attach an external object or event source to a chat (`threads.links.attach`). */
  attachThreadLink(input: ThreadLinkAttachInput): Promise<{ link: ThreadLink; created: boolean }>;
  /** Update a chat link's metadata, title, status, or watch state (`threads.links.update`). */
  updateThreadLink(input: ThreadLinkUpdateInput): Promise<ThreadLink>;
  /** Detach (soft-remove) a chat link (`threads.links.remove`). */
  detachThreadLink(id: ThreadLinkId): Promise<void>;
  /** Active Settings sub-page. */
  settingsTab: SettingsTab;
  /** A Hub's join link someone opened; Settings › Helm Hub asks about it. */
  hubJoinLink?: string;
  /** Active part of the Apps section; survives leaving and returning to the section. */
  appsMode: AppsMode;
  setAppsMode(mode: AppsMode): void;
  /** A Studio App to open (from a `helm://chat/studio/...` link); Studio consumes and clears it. */
  studioLink?: { appId: string; pageId?: string; nonce: number };
  /** Open a Studio App in the Apps section, optionally on a page. */
  openStudioApp(appId: string, pageId?: string): void;
  clearStudioLink(nonce: number): void;
  /** Item a section view should select once it shows (see `EntityLink`). */
  entityLink?: EntityLink;
  clearEntityLink(nonce: number): void;
  /** Apps section on the automation's part (Scripted for `ui`, Automations for `headless`) with that automation selected. */
  openAutomation(id: string, kind: "ui" | "headless"): void;
  /** Clips with that clip open. */
  openClip(id: string): void;
  /** Memory with that Matter open. */
  openMatter(id: string): void;
  /**
   * Route a `helm://chat/...` link: an Agent thread opens in Agents (a task's thread opens its Board task),
   * a Studio chat opens its App. Returns false for links Helm doesn't understand.
   */
  openDeepLink(url: string): boolean;
  /** Selection a section view reports for activity context (selected automation / clip). */
  viewDetail?: { section: Section; entityId: string; title?: string };
  setViewDetail(detail?: { section: Section; entityId: string; title?: string }): void;
  updateClient?: ClientUpdateRegistration;
  clientUpdating?: string;
  clientUpdateProgress?: ClientUpdateProgress;
  clientUpdateError?: string;
  notices: Notice[];
  /** By running run: the answer message id already announced while a background command keeps the run open. */
  replyNotified: Record<string, MessageId>;
  breadcrumbs: Record<string, Breadcrumb[]>;
  messages: Record<string, ThreadMessage[]>;
  /** Immutable inline UI snapshots per thread (`chats.uis` + `message.ui` + `message.live`). */
  chatUis: Record<string, ChatUi[]>;
  /**
   * `nextCursor` for each thread's next older page. A key that is present with
   * `undefined` means the full history is loaded; a missing key means not loaded yet.
   */
  messageCursors: Record<string, string | undefined>;
  /** `messageCursors` for each thread's own runs, which load a page at a time after its messages. */
  runCursors: Record<string, string | undefined>;
  /**
   * Whole tool calls loaded for rows whose page left values out (`ToolCall.omitted`), by thread and `toolDetailsKey`.
   * Kept apart from `messages` so that opening a row changes nothing else in the transcript.
   */
  toolDetails: Record<string, Record<string, ToolCall>>;
  streaming: Record<string, StreamingMessage>;
  /** Live runs that changed computers while this page looked on: run id → the computer that had it before. */
  movedRuns: Record<string, string>;
  /** Runs the connected pod holds still until another computer has answered (`run.checking`). */
  checkingRuns: AgentRun["id"][];
  history: Record<HistoryStatus, Task[] | undefined>;
  counts: Partial<Record<HistoryStatus, number>>;
  call: HelmTransport["call"];
  callSystem: HelmClient["callSystem"];
  /** Upload a file to the connected pod, to send in a message's `attachments`. */
  uploadAttachment(file: File, signal?: AbortSignal): Promise<Attachment>;
  refreshLive(): Promise<void>;
  /** Connect to one pod. Without a token, a non-loopback pod gets its saved token or the shared mesh token. */
  connect(url: string, token?: string, updateRuntime?: DesktopUpdateRuntime): void;
  /** Load the shared pod config, then connect to the pod this page came from. */
  start(): Promise<void>;
  /** Reload Matters (Memory view open / after a sync). */
  loadMatters(): Promise<void>;
  retryNow(): void;
  stop(): void;
  navigate(section: Section): void;
  /** Open a project's canonical context chat (ensuring it exists on the pod if not already loaded). */
  openProjectChat(projectId: ProjectId): Promise<Thread | undefined>;
  openProjectModal(state?: ProjectModalState): void;
  createProject(input: ProjectCreateInput): Promise<Project>;
  updateProject(input: ProjectUpdateInput): Promise<Project>;
  archiveProject(id: ProjectId, archived?: boolean): Promise<Project>;
  /** Fetch every skill (archived included) into `skills`. */
  loadSkills(): Promise<Skill[]>;
  upsertSkill(input: SkillUpsertInput): Promise<Skill>;
  archiveSkill(id: SkillId, archived?: boolean): Promise<Skill>;
  openTask(id?: TaskId): void;
  openThread(id: ThreadId, messageId?: ThreadMessage["id"], opts?: { forceStandalone?: boolean }): void;
  /** Open Settings, optionally on a sub-page (keeps the last sub-page otherwise). */
  openSettings(tab?: SettingsTab): void;
  /** `at`: the place it is about, where a click on the system notification of it goes. */
  notify(text: string, at?: HelmPlace, reply?: boolean): void;
  dismissNotice(): void;
  loadTask(id: TaskId): Promise<void>;
  /** Load a chat's newest messages and the runs they show. */
  loadMessages(id: ThreadId): Promise<void>;
  /** Fetch the next older page of a thread's history (no-op once everything is loaded). */
  loadOlderMessages(id: ThreadId): Promise<void>;
  loadMessagesUntil(id: ThreadId, targetMessageId: MessageId): Promise<boolean>;
  editMessage(threadId: ThreadId, messageId: MessageId, content: string): Promise<ThreadMessage>;
  /** Load the values a page left out of one tool call into `toolDetails` (no-op once they are there). */
  loadToolDetails(threadId: ThreadId, messageId: ThreadMessage["id"], call: Pick<ToolCall, "id" | "status">): Promise<void>;
  /** Wake a thread's agent again without re-posting a message (e.g. after a failed run). */
  retryThread(id: ThreadId): Promise<void>;
  /** Load every run and set `allRuns`, for as long as something needs totals; that view clears `allRuns` when it closes. */
  loadAllRuns(signal: AbortSignal): Promise<void>;
  loadMcpServers(): Promise<void>;
  loadHistory(status: HistoryStatus): Promise<void>;
  getCounts(): Promise<void>;
  /** Create a task (`dispatch: false` files it in Backlog). `projectId` defaults to Global (`null`). */
  /** Board Quick Add: an unlimited prompt becomes a task (provisional title + full prompt as description) and, when dispatching, the agent's brief. */
  /** `id`: the new task's id, the same when the draft is sent again after a failure. */
  quickAdd(prompt: string, opts?: { projectId?: ProjectId | null; dispatch?: boolean; id?: TaskId }): Promise<Task>;
  sendTaskMessage(task: Task, text: string, opts?: { delivery?: MessageDelivery; attachments?: Attachment[]; messageId?: MessageId }): Promise<ThreadMessage>;
  /** The page shows the list of all chats (`#history`). */
  chatHistoryOpen: boolean;
  setChatHistoryOpen(open: boolean): void;
  /** The page this tab shows (see `lib/popout.ts`). Undefined in the Helm app's hidden page, which owns the app-wide singletons (local pod, updates). */
  popoutTarget?: PopoutTarget;
  /** Last user-viewed timestamp (ms) per chat thread id (drives idle chat auto-tidy). */
  chatLastActiveAt: Record<string, number>;
  /** Take archived/shipped task chats and idle unactioned chats off the list of open chats (All chats keeps them). */
  tidyIdleChats(now?: number): { archived: number; idle: number };
  /** Show Helm's chat: the oldest thread waiting on the owner, else the main thread. */
  openChat(): void;
  /** Open dialogs. While > 0, typing stays out of the chat behind them. */
  overlayModalCount: number;
  pushOverlayModal(): void;
  popOverlayModal(): void;
}

let client: HelmClient | undefined;
let probeTimer: ReturnType<typeof setTimeout> | undefined;
let missingTimer: ReturnType<typeof setTimeout> | undefined;
let connection: AbortController | undefined;
let epoch = 0;
let retryProbe: (() => void) | undefined;

async function allPages<T>(
  request: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>,
): Promise<T[]> {
  const items: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const response = await request(cursor);
    items.push(...response.items);
    cursor = response.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error("Daemon returned a repeated page cursor.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return items;
}

/** Finished runs loaded on connect; older ones load where they are shown. */
export const RECENT_RUNS = 100;
/** Wait before asking again for data that failed to load; doubles each time. */
const MISSING_RETRY_MS = 3000;
const activeRunStatuses = AgentRunStatus.options.filter((status) => !isTerminalRunStatus(status));

/**
 * Add fetched runs. Live ones are kept current by events, so a reply that was overtaken by an event on its way here must
 * not bring an older state back. Only a higher epoch (the run changed computers) or its end is always news.
 */
export function mergeRuns(current: AgentRun[], fetched: readonly AgentRun[]): AgentRun[] {
  const merged = new Map(current.map((run) => [run.id, run]));
  for (const run of fetched) {
    const known = merged.get(run.id);
    if (!known || run.epoch > known.epoch || (isTerminalRunStatus(run.status) && (run.epoch === known.epoch || run.status === "cancelled"))) merged.set(run.id, run);
  }
  return [...merged.values()];
}

/** The computer `run` was on until now, when it just moved to another one. */
function movedFrom(state: Pick<HelmState, "runs">, run: AgentRun): string | undefined {
  const known = state.runs.find((item) => item.id === run.id);
  return known && run.epoch > known.epoch && run.podId !== known.podId ? known.podId : undefined;
}

/** `movedRuns` after `runs` came in. */
function noteMoves(state: Pick<HelmState, "runs" | "movedRuns">, runs: readonly AgentRun[]): Record<string, string> {
  const moved = runs.flatMap((run) => { const from = movedFrom(state, run); return from ? [[run.id, from] as const] : []; });
  return moved.length ? { ...state.movedRuns, ...Object.fromEntries(moved) } : state.movedRuns;
}

const everyRun = (rpc: HelmTransport, signal?: AbortSignal) =>
  allPages((cursor) => rpc.call("runs.list", { cursor, limit: 500 }, signal));

/** Runs by id; ones the pod does not have are left out. A pod without `runs.get` answers with its whole history. */
async function runsById(rpc: SnapshotTransport, ids: readonly AgentRun["id"][], signal?: AbortSignal): Promise<AgentRun[]> {
  if (!ids.length) return [];
  const results = await Promise.allSettled(ids.map((runId) => rpc.callSystem("runs.get", { runId }, signal)));
  if (results.some((result) => result.status === "rejected" && isMethodMissing(result.reason))) return everyRun(rpc, signal);
  return results.flatMap((result) => result.status === "fulfilled" ? [result.value.run] : []);
}

/**
 * The runs a live view starts from: every active one (Board and run bars read only those) and the newest
 * finished ones. `known` are the runs a refresh already has: any still live there that the pod no longer lists are
 * read again, so they end instead of staying live.
 */
async function liveRuns(rpc: SnapshotTransport, signal: AbortSignal, known: readonly AgentRun[]): Promise<AgentRun[]> {
  const [recent, active] = await Promise.all([
    rpc.call("runs.list", { limit: RECENT_RUNS }, signal),
    allPages((cursor) => rpc.call("runs.list", { status: activeRunStatuses, cursor, limit: 500 }, signal)),
  ]);
  const knownIds = new Set(known.map((run) => run.id));
  // More than a page of runs started since the last look: the ones in between would be missing.
  if (known.length && recent.nextCursor && !recent.items.some((run) => knownIds.has(run.id))) return everyRun(rpc, signal);
  const listed = mergeRuns(recent.items, active);
  const listedIds = new Set(listed.map((run) => run.id));
  const ended = known.filter((run) => !isTerminalRunStatus(run.status) && !listedIds.has(run.id)).map((run) => run.id);
  return mergeRuns(listed, await runsById(rpc, ended, signal));
}

/** Keep only the active thread's (and any live streaming threads') inline UI payloads in memory so leaving a heavy chat frees RAM immediately. */
function pruneChatUis(
  current: Record<string, ChatUi[]>,
  keepThreadId: string | undefined,
  streaming: Record<string, StreamingMessage>,
): Record<string, ChatUi[]> {
  const keys = Object.keys(current);
  if (!keys.length) return current;
  const keep = new Set<string>();
  if (keepThreadId) keep.add(keepThreadId);
  for (const s of Object.values(streaming)) keep.add(s.threadId);
  let dropped = false;
  const next: Record<string, ChatUi[]> = {};
  for (const key of keys) {
    if (keep.has(key)) next[key] = current[key]!;
    else dropped = true;
  }
  return dropped ? next : current;
}

/** Drop cached per-thread tool details once a thread is no longer on screen. */
function pruneToolDetails(
  current: Record<string, Record<string, ToolCall>>,
  keepThreadId: string | undefined,
): Record<string, Record<string, ToolCall>> {
  const keys = Object.keys(current);
  if (!keys.length) return current;
  if (keepThreadId && keys.length === 1 && keys[0] === keepThreadId) return current;
  return keepThreadId && current[keepThreadId] ? { [keepThreadId]: current[keepThreadId]! } : {};
}

/** Keep at most this many threads' message histories resident in renderer memory (never evicts the active thread). */
const MAX_CACHED_MESSAGE_THREADS = 40;

function withCachedMessages(
  current: Record<string, ThreadMessage[]>,
  threadId: string,
  nextMessages: ThreadMessage[],
  keepThreadId?: string,
): Record<string, ThreadMessage[]> {
  const next: Record<string, ThreadMessage[]> = {};
  for (const [id, list] of Object.entries(current)) {
    if (id !== threadId) next[id] = list;
  }
  next[threadId] = nextMessages;
  const keys = Object.keys(next);
  if (keys.length <= MAX_CACHED_MESSAGE_THREADS) return next;
  let excess = keys.length - MAX_CACHED_MESSAGE_THREADS;
  for (const key of keys) {
    if (excess <= 0) break;
    if (key === threadId || key === keepThreadId) continue;
    delete next[key];
    excess--;
  }
  return next;
}

type SnapshotOptions = { allRuns?: boolean; knownRuns?: readonly AgentRun[] };

/** Ask once more when the connection broke: every request here only reads. Silence and the pod's own errors are not repeated. */
function repeatDropped(rpc: SnapshotTransport, signal: AbortSignal): SnapshotTransport {
  const twice = <T>(request: () => Promise<T>) => request().catch((error: unknown) => {
    if (!(error instanceof PodUnreachableError) || signal.aborted) throw error;
    return request();
  });
  return {
    call: (method, params, from) => twice(() => rpc.call(method, params, from)),
    callSystem: (method, params, from) => twice(() => rpc.callSystem(method, params, from)),
  };
}

/**
 * Parts of a live view that would be wrong when missing: an empty list reads as "you have none", and saving a form
 * over a default loses the real setting. When one fails, the owner is told and it is asked for again (`refresh`).
 */
const essentialParts = {
  threads: "chats", runs: "agent runs", projects: "projects", secretRequests: "secret requests", webApps: "Web Apps", matters: "memory",
  quiet: "Quiet Time", placement: "the order of your computers", connectors: "connectors", mcpServers: "MCP servers",
};
export type EssentialPart = keyof typeof essentialParts;
const partNames = (parts: readonly EssentialPart[]) =>
  new Intl.ListFormat("en").format(parts.map((part) => essentialParts[part]));

/** Load `only` these parts, or all of them. Parts that fail are left out; the essential ones are named in `missing`. */
export async function snapshotParts(
  source: SnapshotTransport, signal: AbortSignal, opts: SnapshotOptions = {}, only?: readonly EssentialPart[],
): Promise<{ data: Partial<Snapshot>; missing: EssentialPart[] }> {
  const rpc = repeatDropped(source, signal);
  const call = <M extends RpcMethod>(method: M, params: RpcInput<M>) => rpc.call(method, params, signal);
  const loaders: Partial<Record<keyof Snapshot, () => Promise<Partial<Snapshot>>>> = {
    webApps: async () => ({ webApps: (await rpc.callSystem("browser.apps.list", {}, signal)).apps }),
    browserTabs: async () => ({ browserTabs: (await rpc.callSystem("browser.tabs.list", {}, signal)).tabs }),
    projects: async () => ({ projects: (await call("projects.list", { includeArchived: true })).projects }),
    threads: async () => ({ threads: await allPages((cursor) => call("threads.list", { cursor, limit: 500, includeQuestions: true })) }),
    runs: async () => ({ runs: await (opts.allRuns ? everyRun(rpc, signal) : liveRuns(rpc, signal, opts.knownRuns ?? [])) }),
    quiet: async () => ({ quiet: (await call("quietTime.get", {})).config }),
    placement: async () => ({ placement: (await call("runPlacement.get", {})).placement }),
    connectors: async () => ({ connectors: (await call("connectors.list", {})).connectors }),
    triggers: async () => ({ triggers: (await rpc.callSystem("triggers.list", {}, signal)).items }),
    mcpServers: async () => ({ mcpServers: (await rpc.callSystem("mcp.servers.list", {}, signal)).servers }),
    matters: async () => ({ matters: (await call("memory.matters.list", { limit: 200, includeArchived: false })).items }),
    secretRequests: async () => {
      const { items } = await rpc.callSystem("secrets.requests.list", { status: ["pending"] }, signal);
      return { secretRequests: items.filter((item) => item.status === "pending") };
    },
    // These may fail quietly: status that events or their own page bring up to date, or a log of recent activity.
    pods: async () => {
      const res = await call("mesh.pods.list", {});
      return { pods: res.pods, podNames: res.podNames ?? {}, computers: res.computers, computerFacts: res.computerFacts ?? {} };
    },
    syncProgress: async () => {
      const sync = await rpc.callSystem("mesh.sync_status", {}, signal);
      return sync ? { syncProgress: Object.fromEntries(sync.peers.map((peer) => [peer.peerUrl, peer])) } : {};
    },
    t3Watches: async () => ({ t3Watches: (await rpc.callSystem("integrations.t3_code.watches.list", { limit: 100 }, signal)).items }),
    threadLinks: async () => ({ threadLinks: (await call("threads.links.list", { limit: 200 })).items }),
  };
  const missing: EssentialPart[] = [];
  const parts = await Promise.all(Object.entries(loaders).filter(([part]) => !only || only.includes(part as EssentialPart)).map(([part, load]) =>
    load().catch((error: unknown): Partial<Snapshot> => {
      // A pod without the method has nothing to load.
      if (part in essentialParts && !isMethodMissing(error)) missing.push(part as EssentialPart);
      return {};
    })));
  return { data: Object.assign({}, ...parts) as Partial<Snapshot>, missing };
}

/**
 * Hydrate everything a live view needs from one pod (exported for tests). Going live waits for all of it, so
 * `system.update_status` (the pod asks every paired pod) is not part of it: see `requestUpdateStatus`.
 * Rejects without tasks and agents; other parts that fail are left out and named in `missing`.
 */
export async function snapshot(
  source: SnapshotTransport, signal: AbortSignal, opts: SnapshotOptions = {},
): Promise<{ data: Partial<Snapshot> & Pick<Snapshot, "tasks" | "roles" | "defaultRoleId">; missing: EssentialPart[] }> {
  const rpc = repeatDropped(source, signal);
  const [tasks, { roles, defaultRoleId }, { data, missing }] = await Promise.all([
    allPages((cursor) => rpc.call("tasks.list", { status: [...activeStatuses], cursor, limit: 500 }, signal)),
    rpc.call("agents.list", {}, signal),
    snapshotParts(source, signal, opts),
  ]);
  return { data: { ...data, tasks, roles, defaultRoleId }, missing };
}

/** Hydrated sync status, keeping any streamed entry that is fresher (peers the pod no longer lists drop out). */
export function mergeSyncProgress(current: Record<string, PeerSyncProgress>, hydrated: Record<string, PeerSyncProgress>): Record<string, PeerSyncProgress> {
  return Object.fromEntries(Object.entries(hydrated).map(([url, item]) => {
    const live = current[url];
    return [url, live && live.updatedAt > item.updatedAt ? live : item];
  }));
}

/** Drop a (resolved) secret request; keeps the same array when it was not there. */
export function withoutSecretRequest(items: SecretRequest[], id: string): SecretRequest[] {
  return items.some((item) => item.id === id) ? items.filter((item) => item.id !== id) : items;
}

const isMissedRun = (run: Pick<AgentRun, "status" | "error">) => run.status === "skipped" && Boolean(run.error?.trim());

const isOnceTrigger = (state: Pick<HelmState, "triggers">, run: Pick<AgentRun, "triggerId">): boolean =>
  Boolean(run.triggerId && state.triggers.find((item) => item.id === run.triggerId)?.when.kind === "once");

const heldByQuietTime = (state: Pick<HelmState, "quiet" | "triggers">, run: Pick<AgentRun, "triggerId">): boolean => {
  if (isOnceTrigger(state, run)) return false;
  try { return isQuietTime(state.quiet); } catch { return true; }
};

/** True when the most recent finished turn before `run` for the same trigger was also missed. */
function hadConsecutiveMiss(state: Pick<HelmState, "runs">, run: AgentRun): boolean {
  const sameScope = state.runs.filter((item) => item.id !== run.id && isTerminalRunStatus(item.status)
    && (run.triggerId ? item.triggerId === run.triggerId : item.threadId === run.threadId));
  if (!sameScope.length) return false;
  sameScope.sort((a, b) =>
    (b.dueAt ?? b.finishedAt ?? b.startedAt ?? "").localeCompare(a.dueAt ?? a.finishedAt ?? a.startedAt ?? "")
    || b.id.localeCompare(a.id));
  return isMissedRun(sameScope[0]!);
}

/** True when the given chat's transcript (and its FailedRunBanner / MissedRunBanner) is already open on screen. */
function isThreadVisibleOnPage(state: HelmState, threadId: ThreadId): boolean {
  if (state.section === "agents" && !state.chatHistoryOpen && !state.chatDraft && state.threadId === threadId) return true;
  if (state.section === "board" && state.taskId) {
    const task = state.tasks.find((item) => item.id === state.taskId);
    if (task && taskPrimaryThread(task, state.threads, task.id)?.id === threadId) return true;
  }
  return false;
}

/** Only alert once, at the originating conversation. Never toast internal progress or errors already shown on the page. */
export function chatNotice(state: HelmState, run: AgentRun): Notice | undefined {
  const previous = state.runs.find(item => item.id === run.id);
  if (previous && isTerminalRunStatus(previous.status)) return;
  const thread = state.threads.find(t => t.id === run.threadId);
  if (thread?.handoff || run.status === "cancelled") return;
  if (run.status === "skipped") {
    if (!isMissedRun(run) || hadConsecutiveMiss(state, run) || heldByQuietTime(state, run)) return;
    if (isThreadVisibleOnPage(state, run.threadId)) return;
    if (isBrowserTab() && state.threadId !== run.threadId) return;
    const trigger = run.triggerId ? state.triggers.find((item) => item.id === run.triggerId) : undefined;
    const detail = run.error!.trim();
    const label = trigger?.name ?? (thread ? shortTitle(thread, state.tasks) : "Schedule");
    return { text: `${label} · ${detail.length > 200 ? `${detail.slice(0, 200)}…` : detail}`, ...(thread && { at: chatPlace(thread) }) };
  }
  if (run.status === "failed") {
    if (run.triggerId && heldByQuietTime(state, run)) return;
    // Already shown right on the page via FailedRunBanner / ConnectAiCard — never duplicate in a toast.
    if (isThreadVisibleOnPage(state, run.threadId)) return;
    if (isBrowserTab() && state.threadId !== run.threadId) return;
    return { ...formatToastNotice(failedRunNotice(run)), ...(thread && { at: chatPlace(thread) }) };
  }
  if (!previous || run.status !== "completed" || !thread || state.threads.some(t => t.handoff?.originRunId === run.id)) return;
  if (state.replyNotified?.[run.id]) return;
  return completionNotice(state, thread, run);
}

const chatPlace = (thread: Thread): HelmPlace => ({ place: "chat", id: thread.id });

function latestNonAgent(messages: readonly ThreadMessage[] | undefined): ThreadMessage | undefined {
  return messages?.reduce<ThreadMessage | undefined>((best, m) =>
    m.authorType === "agent" ? best : !best || m.createdAt > best.createdAt || (m.createdAt === best.createdAt && m.id > best.id) ? m : best, undefined);
}

function completionNotice(state: HelmState, thread: Thread, run: AgentRun): Notice | undefined {
  // Every open chat tab would show it, and the browser's sidebar already marks the chat.
  if (isBrowserTab()) return;
  if (!run.triggerId) {
    const request = latestNonAgent(state.messages[thread.id]);
    if (request?.authorType !== "owner") return;
  }
  if (heldByQuietTime(state, run)) return;
  return { text: thread.kind === "role_main" ? "Your reply is ready in Chat" : `Reply ready · ${shortTitle(thread, state.tasks)}`, at: chatPlace(thread), reply: true };
}

/** A running turn answered while only background commands keep it open: notify now rather than waiting for them to exit. */
function answerNotice(state: HelmState, message: ThreadMessage): Notice | undefined {
  if (message.authorType !== "agent" || !message.runId || !message.content.trim()) return;
  const run = state.runs.find((item) => item.id === message.runId);
  const thread = run?.status === "running" && run.threadId === message.threadId ? state.threads.find((t) => t.id === run.threadId) : undefined;
  if (!run || !thread || thread.handoff || run.triggerId || run.topic || state.threads.some((t) => t.handoff?.originRunId === run.id)) return;
  const going = Object.values(state.streaming)
    .filter((item) => item.runId === run.id)
    .flatMap((item) => Object.values(item.toolCalls ?? {}))
    .filter(isToolCallGoing);
  if (!going.length || !going.every((call) => call.background)) return;
  const request = latestNonAgent(state.messages[thread.id]);
  if (!request || message.createdAt < request.createdAt || (message.createdAt === request.createdAt && message.id <= request.id)) return;
  return completionNotice(state, thread, run);
}

function withoutReplyNotified(current: Record<string, MessageId> | undefined, runId: string): Record<string, MessageId> | undefined {
  if (!current || !(runId in current)) return undefined;
  const next = { ...current };
  delete next[runId];
  return next;
}

/** The background handoff whose answer `message` is, when it is news to the chat that started it. */
function handoffAnswered(state: HelmState, message: ThreadMessage) {
  const run = message.runId && state.runs.find((item) => item.id === message.runId);
  const source = run && state.threads.find((thread) => thread.id === run.threadId);
  if (!run || !source?.handoff || source.parentThreadId !== message.threadId) return;
  if (state.messages[message.threadId]?.some((item) => item.id === message.id)) return;
  const parent = state.threads.find((thread) => thread.id === message.threadId);
  return parent && { run, parent, originRunId: source.handoff.originRunId };
}

function handoffNotice(state: HelmState, answered: NonNullable<ReturnType<typeof handoffAnswered>>): Notice | undefined {
  const origin = state.runs.find((run) => run.id === answered.originRunId);
  if (!origin || isBrowserTab() && state.threadId !== answered.parent.id) return;
  return answered.run.status === "failed" ? { text: "Background work needs attention in Chat", at: chatPlace(answered.parent) } : completionNotice(state, answered.parent, origin);
}

export function applyEvent(state: HelmStore, event: HelmStreamEvent): Partial<HelmStore> {
  switch (event.type) {
    case "task.created":
    case "task.updated": {
      const task = event.task;
      const inStatus = (status: HistoryStatus) => {
        const cached = state.history[status];
        return cached && (task.status === status ? upsert(cached, task) : cached.filter((item) => item.id !== task.id));
      };
      const tasks = task.status === "shipped" || task.status === "archived"
        ? state.tasks.filter((item) => item.id !== task.id) : upsert(state.tasks, task);
      return { tasks, history: { shipped: inStatus("shipped"), archived: inStatus("archived") } };
    }
    case "breadcrumb.added": {
      const { taskId } = event.breadcrumb;
      return { breadcrumbs: { ...state.breadcrumbs, [taskId]: upsert(state.breadcrumbs[taskId] ?? [], event.breadcrumb) } };
    }
    case "thread.created":
    case "thread.updated": {
      const firstQuestion = state.threads.find(t => t.id === event.thread.id)?.firstQuestion;
      const threads = upsert(state.threads, firstQuestion ? { ...event.thread, firstQuestion } : event.thread);
      if (event.thread.status !== "archived") return { threads };
      const id = event.thread.id;
      if (state.section === "agents" && state.threadId === id && !state.chatDraft) return { threads };

      const openChatTabs = state.openChatTabs.includes(id)
        ? state.openChatTabs.filter((item) => item !== id)
        : state.openChatTabs;
      if (openChatTabs !== state.openChatTabs) writeOpenChatTabs(openChatTabs);
      return {
        threads,
        ...(openChatTabs !== state.openChatTabs && { openChatTabs }),
        ...(state.threadId === id && { threadId: undefined }),
      };
    }
    case "thread.link.updated":
      return {
        threadLinks: event.link.removedAt
          ? state.threadLinks.filter((item) => item.id !== event.link.id)
          : upsert(state.threadLinks, event.link),
      };
    case "thread.link.removed":
      return { threadLinks: state.threadLinks.filter((item) => item.id !== event.linkId) };
    case "message.updated": {
      const { threadId } = event.message;
      const list = state.messages[threadId];
      if (!list?.some((item) => item.id === event.message.id)) return {};
      return {
        messages: withCachedMessages(state.messages, threadId, upsert(list, event.message), state.threadId),
      };
    }
    case "message.created": {
      const { id, threadId } = event.message;
      const streaming = { ...state.streaming };
      delete streaming[id];
      const known = state.messages[threadId]?.some((item) => item.id === id);
      const answered = handoffAnswered(state, event.message);
      const notice = answered ? handoffNotice(state, answered) : !known ? answerNotice(state, event.message) : undefined;
      const runId = event.message.runId;
      const replyNotified = !answered && runId && !known && event.message.authorType === "agent" && event.message.content.trim()
        ? notice
          ? { ...state.replyNotified, [runId]: id }
          : withoutReplyNotified(state.replyNotified, runId)
        : undefined;
      return {
        ...(notice && { notices: [...state.notices.slice(-2), notice] }),
        ...(replyNotified && { replyNotified }),
        streaming: withoutPersistedTools(streaming, event.message),
        messages: withCachedMessages(state.messages, threadId, upsert(state.messages[threadId] ?? [], event.message), state.threadId),
      };
    }
    case "message.ui": {
      const { ui } = event;
      return { chatUis: { ...state.chatUis, [ui.threadId]: upsert(state.chatUis[ui.threadId] ?? [], ui) } };
    }
    case "message.delta": {
      if (state.messages[event.threadId]?.some((item) => item.id === event.messageId)) return {};
      const { cut, ...current } = state.streaming[event.messageId] ?? emptyStream(event.threadId, event.runId);
      return { streaming: { ...state.streaming, [event.messageId]: appendStreamText(current, cut ? ` […] ${event.delta}` : event.delta) } };
    }
    case "message.live": {
      const streaming = event.messages.map((item) => [item.messageId, liveStream(state, item)] as const).filter(([, item]) => item.segments.length);
      let chatUis: Record<string, ChatUi[]> | undefined;
      for (const item of event.messages) {
        if (!item.uis?.length) continue;
        chatUis ??= { ...state.chatUis };
        chatUis[item.threadId] = item.uis.reduce(upsert, chatUis[item.threadId] ?? []);
      }
      return streaming.length || Object.keys(state.streaming).length || chatUis
        ? { ...(streaming.length || Object.keys(state.streaming).length ? { streaming: Object.fromEntries(streaming) } : {}), ...(chatUis && { chatUis }) }
        : {};
    }
    case "message.tool_call": {
      // A direct-API run posts an iteration's text before its tools run, so tool frames may follow that
      // message's `message.created`: they still stream (as their own live row) until a message carries them.
      if (toolPersisted(state.messages[event.threadId], event.toolCall)) return {};
      const run = state.runs.find((item) => item.id === event.runId);
      if (run && isTerminalRunStatus(run.status)) return {};
      const current = state.streaming[event.messageId] ?? emptyStream(event.threadId, event.runId);
      return { streaming: { ...state.streaming, [event.messageId]: upsertStreamTool(current, event.toolCall) } };
    }
    case "project.created":
    case "project.updated":
    case "project.archived":
      return { projects: upsert(state.projects, event.project) };
    case "skill.updated":
      return { skills: upsert(state.skills, event.skill) };
    case "agent.deleted":
      return { roles: state.roles.filter((role) => role.id !== event.agentId) };
    case "agent.default_changed":
      return { defaultRoleId: event.defaultRoleId ?? undefined };
    case "run.started":
    case "run.updated": {
      const { run } = event;
      const terminal = isTerminalRunStatus(run.status);
      // A run that ended without finalizing its reply (cancelled mid-tool-call) must not leave a live row behind. Nor may
      // one the connected pod lost: what it had written since its last saved step is not part of the reply.
      const lost = !!state.connectedPodId && movedFrom(state, run) === state.connectedPodId;
      const orphaned = (terminal || lost) && Object.values(state.streaming).some((item) => item.runId === run.id);
      const replyNotified = terminal ? withoutReplyNotified(state.replyNotified, run.id) : undefined;
      return {
        runs: upsert(state.runs, run),
        movedRuns: noteMoves(state, [run]),
        ...(orphaned && { streaming: Object.fromEntries(Object.entries(state.streaming).filter(([, item]) => item.runId !== run.id)) }),
        ...(replyNotified && { replyNotified }),
      };
    }
    case "run.finished": {
      const { run } = event;
      const notice = chatNotice(state, run);
      const replyNotified = withoutReplyNotified(state.replyNotified, run.id);
      return {
        runs: upsert(state.runs, run),
        streaming: Object.fromEntries(Object.entries(state.streaming).filter(([, item]) => item.runId !== run.id)),
        ...(notice && { notices: [...state.notices.slice(-2), notice] }),
        ...(replyNotified && { replyNotified }),
      };
    }
    case "run.checking":
      return { checkingRuns: event.runIds };
    case "run.computers":
      return { computers: event.computers };
    case "habit.updated":
      return { habits: upsert(state.habits, event.habit) };
    case "habit.deleted":
      return { habits: state.habits.filter((habit) => habit.id !== event.habitId) };
    case "memory.matter.updated":
      return { matters: upsert(state.matters, event.matter) };
    case "connector.status":
      return { connectors: state.connectors.map((item) => item.id === event.connectorId ? { ...item, status: event.status } : item) };
    case "pod.status":
      return { pods: state.pods.map((item) => item.id === event.podId ? { ...item, status: event.status } : item) };
    case "quiet_time.changed":
      return { quiet: event.config };
    case "mesh.sync.progress": {
      const { progress } = event;
      const current = state.syncProgress[progress.peerUrl];
      // Ignore a stale frame (e.g. replayed after a fresher `mesh.sync_status` hydrate).
      if (current && current.updatedAt > progress.updatedAt) return {};
      return { syncProgress: { ...state.syncProgress, [progress.peerUrl]: progress } };
    }
    case "system.update.status": {
      if ("pods" in event.status) return { updateStatus: event.status, updateStatusWait: undefined };
      const updateStatus = state.updateStatus && mergePodUpdate(state.updateStatus, event.status);
      const wait = state.updateStatusWait;
      return {
        ...(updateStatus && { updateStatus }),
        ...(wait && wait.base === state.updateStatus && { updateStatusWait: { ...wait, base: updateStatus, pods: [...wait.pods, event.status] } }),
      };
    }
    case "secret_request.created":
      return { secretRequests: event.request.status === "pending"
        ? upsert(state.secretRequests, event.request) : withoutSecretRequest(state.secretRequests, event.request.id) };
    case "secret_request.resolved":
      return { secretRequests: withoutSecretRequest(state.secretRequests, event.request.id) };
    case "t3.watch.updated": {
      const current = state.t3Watches.find((w) => w.id === event.watch.id);
      // Ignore a stale frame (replayed after a fresher hydrate).
      if (current && current.updatedAt > event.watch.updatedAt) return {};
      return { t3Watches: upsert(state.t3Watches, event.watch) };
    }
    // A notice, see `onEvent`.
    case "hub.signed_out":
    case "hub.notice":
    case "mesh.ticket.used":
    case "system.update.client_command":
    // For Helm's browser plugin.
    case "desktop.show_chat":
    case "desktop.show_page":
    case "desktop.show_tab":
    case "trigger.updated":
      return { triggersRevision: state.triggersRevision + 1 };
    case "heartbeat":
      return {};
  }
}

export const useHelmStore = create<HelmStore>()((set, get) => {
  const popoutTarget = initialPopoutTarget();
  /** App-wide singletons (local pod, client self-update) run in the Helm app's hidden page only. */
  const isMainWindow = () => !get().popoutTarget;
  const showTab = (target: HelmPlace) => {
    void openPlaceTab(target).then((shown) => { if (!shown) get().notify("Your browser blocked the new tab. Allow pop-ups for Helm."); });
    return true;
  };
  /** A browser tab shows one place. Going to another one navigates in-tab in a normal browser, or opens its tab in Ardia. */
  const leave = (target: HelmPlace): boolean => {
    const { popoutTarget: shown, chatHistoryOpen } = get();
    if (!isBrowserTab() || !shown || (shown.section === placeSection(target) && !chatHistoryOpen)) return false;
    if (navigateStandalone(target)) return true;
    return showTab(target);
  };
  let syncRefresh: ReturnType<typeof setTimeout> | undefined;
  const seenUpdateCommands = new Set<string>();
  const deltas = new DeltaBuffer((events) =>
    set((state) => events.reduce<HelmStore>((next, event) => ({ ...next, ...applyEvent(next, event) }), state)));
  /** Fetch runs by id into the store, unless the pod changed meanwhile. */
  const loadRuns = async (ids: readonly AgentRun["id"][]) => {
    const { session, call, callSystem } = get();
    const runs = await runsById({ call, callSystem }, ids).catch(() => []);
    if (runs.length && session === get().session) set((state) => ({ runs: mergeRuns(state.runs, runs) }));
  };
  /** `applyEvent` could not tell whether to announce this answer: the run that asked for it is not loaded. */
  const noticeOldHandoff = async (answered: NonNullable<ReturnType<typeof handoffAnswered>>) => {
    const { session } = get();
    await loadRuns([answered.originRunId]);
    const notice = session === get().session && handoffNotice(get(), answered);
    if (notice) get().notify(notice.text, notice.at, notice.reply);
  };
  /** One page of a chat's own runs, newest first. A failure only leaves its runs out. */
  const loadRunPage = async (threadId: ThreadId, cursor?: string) => {
    const { session, call } = get();
    const page = await call("runs.list", { threadId, cursor, limit: MESSAGE_PAGE }).catch(() => undefined);
    if (!page || session !== get().session) return;
    set((state) => ({
      runs: mergeRuns(state.runs, page.items),
      // As with `messageCursors`, a reload of the newest page must not rewind paging already done.
      ...((cursor || !Object.hasOwn(state.runCursors, threadId)) && { runCursors: { ...state.runCursors, [threadId]: page.nextCursor } }),
    }));
  };
  /**
   * Load the runs behind a page of messages, once those are on screen so they never wait for this: a page of the chat's
   * own (its newest may have failed without a message), then any others the messages name. Those belong to another chat:
   * a background handoff's answer names the worker's run, and a fork's copied messages the runs of the original chat.
   */
  const loadChatRuns = async (threadId: ThreadId, { older = false } = {}) => {
    const { session, threads, runCursors } = get();
    const cursor = older ? runCursors[threadId] : undefined;
    const missing = () => {
      const { messages, runs } = get();
      const known = new Set<string>(runs.map((run) => run.id));
      return [...new Set((messages[threadId] ?? []).flatMap(({ runId }) => runId && !known.has(runId) ? [runId] : []))];
    };
    if (!older || cursor) await loadRunPage(threadId, cursor);
    if (session !== get().session) return;
    const thread = threads.find((item) => item.id === threadId);
    if (thread?.branchFromMessageId && thread.parentThreadId && missing().length) await loadRunPage(thread.parentThreadId);
    if (session === get().session) await loadRuns(missing());
  };
  const accept = (event: HelmStreamEvent) => {
    // The first text of a reply shows at once; the rest is merged into a few updates a second.
    if (event.type === "message.delta" && get().streaming[event.messageId]) return deltas.push(event);
    deltas.flush();
    const before = event.type === "mesh.sync.progress" ? get().syncProgress[event.progress.peerUrl] : undefined;
    const answered = event.type === "message.created" ? handoffAnswered(get(), event.message) : undefined;
    set((state) => {
      const patch = applyEvent(state, event);
      // Setting even an empty patch runs every selector in the app: a heartbeat must not.
      return Object.keys(patch).length ? patch : state;
    });
    if (answered && !get().runs.some((run) => run.id === answered.originRunId)) void noticeOldHandoff(answered);
    if (event.type === "trigger.updated") {
      const { session } = get();
      void get().callSystem("triggers.list", {}).then(({ items }) => {
        if (session === get().session) set({ triggers: items });
      }).catch(() => {});
    }
    if (event.type === "hub.signed_out") {
      clearCompanyAppDrafts();
      get().notify(event.message, { place: "settings", tab: "hub" });
    }
    if (event.type === "hub.notice") get().notify(event.message, event.place === "automations" ? { place: "automations" } : { place: "settings", tab: "hub" });
    if (event.type === "t3.watch.updated") {
      useDeveloperMode.getState().setDetectedT3(hasDetectedT3(get()));
    }
    // Ops applied by a backfill do not stream as task/thread events: reload once a sync that moved data lands.
    if (event.type === "mesh.sync.progress" && event.progress.phase === "idle" && event.progress.appliedOps > 0
        && before && before.phase !== "idle" && before.phase !== "error") {
      clearTimeout(syncRefresh);
      syncRefresh = setTimeout(() => { void get().refreshLive().catch(() => {}); }, 250);
    }
    if (event.type === "task.updated" && event.changed.includes("status") && get().counts.shipped !== undefined) {
      void get().getCounts().catch(() => {});
    }
  };
  let countsGeneration = 0;
  const loadingOlder = new Set<string>();
  /** `threads.message` requests on their way, so a row open in two places loads once. */
  const loadingTools = new Map<string, Promise<void>>();
  let refreshLive: (() => Promise<void>) | undefined;
  const withLiveClient = async <T>(request: (source: HelmClient) => Promise<T>): Promise<T> => {
    const source = client;
    if (!source || get().mode !== "live") throw new Error("Connect to a Helm pod first.");
    const result = await request(source);
    if (source !== client) throw new Error("The pod connection changed while this request was running. Check its current state.");
    return result;
  };

  /** Persist the shared pod config (Helm Desktop file + localStorage); never throws. */
  const persistPods = (config: SharedPodConfig) => {
    const before = get().podConfig;
    set({ podConfig: config });
    if (JSON.stringify(before) === JSON.stringify(config)) return;
    void savePodConfig(config).catch((error) => get().notify(`Could not save the pod list: ${errorText(error)}`, { place: "settings", tab: "pods" }));
  };
  return {
    ...emptySnapshot(),
    podConfig: readCachedPodConfig(), origin: ownPod(), mode: "idle", probing: false, hasToken: false, session: 0, streamOnline: false, streamDisconnected: false, notLoaded: [], section: "board",
    popoutTarget, ...popoutView(popoutTarget),
    breadcrumbs: {}, messages: {}, chatUis: {}, messageCursors: {}, runCursors: {}, toolDetails: {}, streaming: {}, replyNotified: {}, movedRuns: {}, checkingRuns: [], history: { shipped: undefined, archived: undefined }, counts: {}, notices: [], settingsTab: "general", appsMode: "apps",
    chatListFilter: "active", chatDraft: popoutTarget?.section === "agents" && tabIsNewChat(),
    openChatTabs: readOpenChatTabs(),
    overlayModalCount: 0,
    chatHistoryOpen: false,
    setChatHistoryOpen: (open) => set({ chatHistoryOpen: open }),
    chatLastActiveAt: readChatLastActive(),
    pushOverlayModal: () => set((state) => ({ overlayModalCount: state.overlayModalCount + 1 })),
    popOverlayModal: () => set((state) => ({ overlayModalCount: Math.max(0, state.overlayModalCount - 1) })),
    tidyIdleChats: (now = Date.now()) => {
      const state = get();
      if (state.popoutTarget || state.openChatTabs.length === 0) return { archived: 0, idle: 0 };
      const { archivedIds, idleIds, removeIds } = selectChatsToTidy({
        openChatTabs: state.openChatTabs,
        threads: state.threads,
        tasks: state.tasks,
        runs: state.runs,
        secretRequests: state.secretRequests,
        t3Watches: state.t3Watches,
        section: state.section,
        activeThreadId: state.chatDraft ? undefined : state.threadId,
        chatLastActiveAt: state.chatLastActiveAt,
        now,
      });
      if (removeIds.length === 0) return { archived: 0, idle: 0 };
      const removeSet = new Set(removeIds);
      set((current) => {
        const openChatTabs = current.openChatTabs.filter((id) => !removeSet.has(id));
        writeOpenChatTabs(openChatTabs);
        return {
          openChatTabs,
          ...(current.threadId && removeSet.has(current.threadId) && current.section !== "agents" ? { threadId: undefined } : {}),
        };
      });
      return { archived: archivedIds.length, idle: idleIds.length };
    },
    // `taskId` is the Board's open task: it only shows while `section === "board"`, so leaving the Board keeps it and
    // coming back restores the task exactly as it was. Only `openTask()` (close) clears it.
    navigate: (section) => {
      if (leave({ place: section === "agents" ? "new-chat" : section })) return;
      const leaving = get();
      const chatStamp = leaving.section === "agents" && section !== "agents" && leaving.threadId && !leaving.chatDraft
        ? (() => {
          const next = touchChatActivity(leaving.chatLastActiveAt, leaving.threadId);
          writeChatLastActive(next);
          return { chatLastActiveAt: next };
        })()
        : {};
      const pruned = section !== "agents"
        ? { chatUis: pruneChatUis(leaving.chatUis, undefined, leaving.streaming), toolDetails: pruneToolDetails(leaving.toolDetails, undefined) }
        : {};
      if (section === "memory") {
        set({ section: "settings", settingsTab: "memory", ...chatStamp, ...pruned });
        return;
      }
      set({ section, ...chatStamp, ...pruned });
    },
    openChat: () => {
      const state = get();
      const chats = state.threads.filter((thread) => !thread.handoff);
      const thread = waitingThreadFor(state, chats) ?? chats.find((item) => item.kind === "role_main");
      const openChatTabs = thread && !thread.handoff && thread.kind !== "system_internal"
        ? (state.openChatTabs.length === 0 && !state.chatDraft
          ? resolveOpenChatTabs([], state.threads, thread.id, false)
          : addOpenChatTab(state.openChatTabs, thread.id))
        : state.openChatTabs;
      if (openChatTabs !== state.openChatTabs) writeOpenChatTabs(openChatTabs);
      set({
        section: "agents",
        threadId: thread?.id,
        messageId: undefined,
        chatDraft: false,
        openChatTabs,
        chatUis: pruneChatUis(state.chatUis, thread?.id, state.streaming),
        toolDetails: pruneToolDetails(state.toolDetails, thread?.id),
      });
    },
    startNewChat: () => void (leave({ place: "new-chat" }) || set((state) => ({
      section: "agents",
      chatDraft: true,
      messageId: undefined,
      chatUis: pruneChatUis(state.chatUis, undefined, state.streaming),
      toolDetails: pruneToolDetails(state.toolDetails, undefined),
    }))),
    closeChatTab: (id) => {
      // An unread chat keeps its row, so removing one also reads it.
      void markThreadRead(id).catch((error) => get().notify(errorText(error)));
      set((state) => {
        const effectiveActive = state.chatDraft
          ? undefined
          : state.threadId
            ?? state.threads.find((thread) => thread.kind === "role_main" && !thread.handoff)?.id
            ?? [...state.threads]
                .filter((thread) => thread.status === "active" && !thread.handoff && thread.kind !== "system_internal")
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.id;
        const baseOpen = state.openChatTabs.includes(id)
          ? (state.threads.length > 0 ? pruneOpenChatTabs(state.openChatTabs, state.threads, effectiveActive) : state.openChatTabs)
          : resolveOpenChatTabs(state.openChatTabs, state.threads, effectiveActive, state.chatDraft);
        const { open, nextActive } = removeOpenChatTab(baseOpen, id, effectiveActive);
        writeOpenChatTabs(open);
        if (effectiveActive !== id) return { openChatTabs: open };
        if (nextActive) return { openChatTabs: open, threadId: nextActive, messageId: undefined, chatDraft: false };
        return { openChatTabs: open, threadId: undefined, messageId: undefined, chatDraft: true };
      });
    },
    openProjectChat: async (projectId) => {
      const state = get();
      const parsedId = ProjectId.safeParse(projectId);
      const canonicalId = parsedId.success ? projectThreadId(parsedId.data) : undefined;
      const existing = state.threads.find((item) =>
        item.status === "active" && !item.handoff
        && ((canonicalId && item.id === canonicalId) || (item.projectId === projectId && !item.parentThreadId)));
      if (existing) {
        get().openThread(existing.id);
        return existing;
      }
      const project = state.projects.find((item) => item.id === projectId);
      let thread: Thread;
      try {
        ({ thread } = await state.call("projects.thread", { projectId }));
      } catch (error) {
        if (!isMethodMissing(error)) throw error;
        ({ thread } = await state.call("threads.create", {
          ...(canonicalId && { id: canonicalId }),
          kind: "side_chat",
          projectId,
          title: project?.name || "Project",
        }));
      }
      set((current) => ({ threads: upsert(current.threads, { ...thread, ...keepFirstQuestion(current.threads, thread.id) }) }));
      get().openThread(thread.id);
      return thread;
    },
    openProjectModal: (projectModal) => set({ projectModal }),
    createProject: async (input) => {
      const { project } = await get().call("projects.create", input);
      accept({ type: "project.created", project });
      return project;
    },
    updateProject: async (input) => {
      const { project } = await get().call("projects.update", input);
      accept({ type: "project.updated", project });
      return project;
    },
    loadSkills: async () => {
      const { skills } = await get().call("skills.list", { includeArchived: true });
      set({ skills });
      return skills;
    },
    upsertSkill: async (input) => {
      const { skill } = await get().call("skills.upsert", input);
      accept({ type: "skill.updated", skill });
      return skill;
    },
    archiveSkill: async (id, archived = true) => {
      const { skill } = await get().call("skills.archive", { id, archived });
      accept({ type: "skill.updated", skill });
      return skill;
    },
    archiveProject: async (id, archived = true) => {
      const { project } = await get().call("projects.archive", { id, archived });
      accept({ type: archived ? "project.archived" : "project.updated", project });
      return project;
    },
    openTask: (taskId) => void (taskId && leave({ place: "board", id: taskId })
      || set(taskId ? { taskId, section: "board" } : { taskId })),
    openThread: (threadId, messageId, opts) => {
      const state = get();
      const place: HelmPlace = { place: "chat", id: threadId, ...(messageId && { messageId }) };
      // `forceStandalone` in a browser tab: this page itself shows the chat.
      if (isBrowserTab() && !opts?.forceStandalone && (leave(place) || (opensOwnTab(state, threadId) && showTab(place)))) return;
      set((current) => {
        const thread = current.threads.find((item) => item.id === threadId);
        const usable = !thread?.handoff && thread?.kind !== "system_internal";
        const openChatTabs = usable
          ? (current.openChatTabs.length === 0 && !current.chatDraft
            ? resolveOpenChatTabs([], current.threads, threadId, false, undefined, { allowEmpty: hasSavedOpenChatTabs() })
            : current.openChatTabs.includes(threadId) ? current.openChatTabs : addOpenChatTab(current.openChatTabs, threadId))
          : current.openChatTabs;
        if (openChatTabs !== current.openChatTabs) writeOpenChatTabs(openChatTabs);
        const now = Date.now();
        let chatLastActiveAt = touchChatActivity(current.chatLastActiveAt, threadId, now);
        if (current.section === "agents" && current.threadId && current.threadId !== threadId) {
          chatLastActiveAt = touchChatActivity(chatLastActiveAt, current.threadId, now);
        }
        writeChatLastActive(chatLastActiveAt);
        return {
          section: "agents",
          threadId,
          messageId,
          chatDraft: false,
          openChatTabs,
          chatLastActiveAt,
          chatUis: pruneChatUis(current.chatUis, threadId, current.streaming),
          toolDetails: pruneToolDetails(current.toolDetails, threadId),
        };
      });
    },
    setChatListFilter: (chatListFilter) => set({ chatListFilter }),
    bulkUpdateThreads: async (threadIds, action) => {
      const ids = [...new Set(threadIds)];
      if (!ids.length) return { updated: 0, threadIds: [] };
      const state = get();
      let changed: ThreadId[];
      try {
        const chunks: ThreadId[][] = [];
        for (let i = 0; i < ids.length; i += 500) chunks.push(ids.slice(i, i + 500));
        changed = [];
        for (const chunk of chunks) changed.push(...(await state.call("threads.bulk", { threadIds: chunk, action })).threadIds);
      } catch (error) {
        if (!isMethodMissing(error)) throw error;
        changed = await bulkFallback(state, ids, action);
      }
      if (changed.length) {
        set((current) => {
          const threads = applyThreadBulk(current.threads, changed, action, nowIso());
          // Archiving the chat on screen lands on the default agent's main thread instead of a read-only transcript.
          const away = action === "archive" && current.threadId && changed.includes(current.threadId);
          const main = away ? threads.find((thread) => thread.kind === "role_main") : undefined;
          let openChatTabs = current.openChatTabs;
          if (action === "archive") {
            const archivedSet = new Set(changed);
            const filtered = openChatTabs.filter((id) => !archivedSet.has(id));
            openChatTabs = away && main ? addOpenChatTab(filtered, main.id) : filtered;
            writeOpenChatTabs(openChatTabs);
          }
          return { threads, openChatTabs, ...(away && { threadId: main?.id, messageId: undefined }) };
        });
      }
      return { updated: changed.length, threadIds: changed };
    },
    unarchiveThread: async (threadId) => {
      const state = get();
      try {
        const { thread } = await state.call("threads.unarchive", { threadId });
        set((current) => ({ threads: upsert(current.threads, { ...thread, ...keepFirstQuestion(current.threads, thread.id) }) }));
        return thread;
      } catch (error) {
        if (isMethodMissing(error)) throw new Error("This pod can’t restore archived chats yet. Update Helm on it, or fork the chat instead.");
        throw error;
      }
    },
    linkThreadToTask: async (threadId, taskId) => {
      const result = await get().call("threads.linkTask", { threadId, taskId });
      const { thread, task } = result;
      set((current) => {
        const threads = upsert(current.threads, { ...thread, ...keepFirstQuestion(current.threads, thread.id) });
        // A task that pointed at this chat and is no longer its link loses the pointer (the pod cleared it too).
        let tasks = current.tasks.map((item) => item.id !== task?.id && item.threadId === threadId
          ? (({ threadId: _dropped, ...rest }) => rest as Task)(item) : item);
        if (task && task.status !== "shipped" && task.status !== "archived") tasks = upsert(tasks, task);
        return { threads, tasks };
      });
      return task ? { thread, task } : { thread };
    },
    attachThreadLink: async (input) => {
      const result = await get().call("threads.links.attach", input);
      accept({ type: "thread.link.updated", link: result.link });
      return result;
    },
    updateThreadLink: async (input) => {
      const { link } = await get().call("threads.links.update", input);
      accept({ type: "thread.link.updated", link });
      return link;
    },
    detachThreadLink: async (id) => {
      const { link } = await get().call("threads.links.remove", { id });
      accept({ type: "thread.link.removed", linkId: id, threadId: link.threadId });
    },
    openStudioApp: (appId, pageId) => void (leave({ place: "apps", id: appId, pageId }) || set({
      section: "apps", appsMode: "apps",
      studioLink: { appId, ...(pageId ? { pageId } : {}), nonce: Date.now() + Math.random() },
    })),
    clearStudioLink: (nonce) => { if (get().studioLink?.nonce === nonce) set({ studioLink: undefined }); },
    clearEntityLink: (nonce) => { if (get().entityLink?.nonce === nonce) set({ entityLink: undefined }); },
    openAutomation: (id) => void (leave({ place: "automations", id }) || set({
      section: "settings", settingsTab: "automations",
      entityLink: { kind: "automation", id, nonce: Date.now() + Math.random() },
    })),
    openClip: (id) => void (leave({ place: "clips", id }) || set({
      section: "clips", entityLink: { kind: "clip", id, nonce: Date.now() + Math.random() },
    })),
    // Settings has a Memory page of its own.
    openMatter: (id) => void (get().popoutTarget?.key !== "section:settings" && leave({ place: "memory", id }) || set({
      section: "settings", settingsTab: "memory", memoryEntity: id,
      entityLink: { kind: "matter", id, nonce: Date.now() + Math.random() },
    })),
    openDeepLink: (url) => {
      const target = parseChatDebugUri(url);
      if (!target) return false;
      const state = get();
      if (target.kind === "studio") {
        state.openStudioApp(target.appId, target.pageId);
        return true;
      }
      const thread = state.threads.find((item) => item.id === target.threadId);
      if (!thread && state.mode === "live" && isBrowserTab()) {
        state.notify("That chat isn’t in Helm on this computer.");
        return true;
      }
      if (thread?.kind === "task_thread" && thread.taskId) state.openTask(thread.taskId);
      else state.openThread(target.threadId as ThreadId);
      if (!thread && state.mode === "live") state.notify("That chat isn’t on the connected pod. Switch to the pod that owns it, or ask for its Hub debug link.");
      return true;
    },
    setViewDetail: (viewDetail) => {
      const current = get().viewDetail;
      if (current?.section === viewDetail?.section && current?.entityId === viewDetail?.entityId && current?.title === viewDetail?.title) return;
      set({ viewDetail });
    },
    setAppsMode: (appsMode) => set({ appsMode }),
    openSettings: (tab) => void (leave({ place: "settings", tab }) || set((state) => ({ section: "settings", settingsTab: tab ?? state.settingsTab }))),
    notify: (text, at, reply) => set((state) => {
      const formatted = formatToastNotice(text);
      if (state.notices.some((existing) => existing.text === formatted.text)) return state;
      return { notices: [...state.notices.slice(-2), { ...formatted, ...(at && { at }), ...(reply && { reply }) }] };
    }),
    dismissNotice: () => set((state) => ({ notices: state.notices.slice(1) })),
    stop: () => {
      epoch++;
      clearTimeout(probeTimer);
      clearTimeout(missingTimer);
      connection?.abort();
      deltas.clear();
      client?.close();
      client = undefined;
      retryProbe = undefined;
      refreshLive = undefined;
      set({ updateStatusWait: undefined, notLoaded: [] });
    },
    start: async () => {
      get().stop();
      const begin = epoch;
      const config = await loadPodConfig();
      if (epoch !== begin) return;
      // Before anything else: connecting writes the pod list back, and the cached copy it starts with has no tokens in it.
      set({ podConfig: config });
      get().connect(ownPod());
    },
    loadMatters: async () => {
      const session = get().session;
      const { items } = await get().call("memory.matters.list", { limit: 200, includeArchived: true });
      if (session !== get().session) return;
      set({ matters: items });
    },
    retryNow: () => {
      if (retryProbe) retryProbe();
      else client?.reconnectNow();
    },
    connect: (url, explicitToken, updateRuntime = desktopUpdates) => {
      const origin = normalizeDaemonUrl(url);
      const token = explicitToken ?? tokenForPod(get().podConfig, origin);
      get().stop();
      const current = epoch;
      const controller = new AbortController();
      const { signal } = controller;
      connection = controller;
      let live: HelmClient;
      const describe = updateRuntime.describe();
      let pendingEvents: HelmStreamEvent[] | undefined;
      const receive = (event: HelmStreamEvent) => {
        if (event.type !== "system.update.client_command") {
          if (pendingEvents) pendingEvents.push(event);
          else accept(event);
          return;
        }
        // One self-update per app: only the hidden page acts on update commands.
        if (!isMainWindow()) return;
        const { command } = event;
        const { updateClient, clientUpdating } = get();
        if (!updateClient?.canSelfUpdate || clientUpdating || seenUpdateCommands.has(command.commandId) ||
            (command.targetClientIds && !command.targetClientIds.includes(updateClient.clientId)) ||
            !isNewerVersion(command.targetVersion, updateClient.version)) return;
        seenUpdateCommands.add(command.commandId);
        if (seenUpdateCommands.size > 256) seenUpdateCommands.delete(seenUpdateCommands.values().next().value!);
        set({ clientUpdating: command.targetVersion, clientUpdateProgress: { phase: "downloading", detail: `Starting v${command.targetVersion} update…` }, clientUpdateError: undefined });
        void updateRuntime.install(command, updateClient, (progress) => set({ clientUpdateProgress: progress })).catch((error) => {
          set({ clientUpdateError: errorText(error) });
          get().notify(`Helm Desktop update failed. ${errorText(error)}`, { place: "settings", tab: "updates" });
        }).finally(() => set({ clientUpdating: undefined, clientUpdateProgress: undefined }));
      };
      set({ ...emptySnapshot(), origin, mode: "connecting", probing: true, nextRetryAt: undefined, streamOnline: false, streamDisconnected: false,
        issue: undefined, issueCode: undefined, updateClient: undefined, hasToken: !!token, connectedPodId: undefined, session: get().session + 1, ...clearedView(),
        ...popoutView(get().popoutTarget) });
      /** Remember the connected pod, its mesh view, and a working hand-entered token in the shared config. */
      const rememberPods = (podId: string, meshPods: PodNode[] | undefined) => {
        const self = meshPods?.find((pod) => pod.id === podId);
        persistPods(mergePodsIntoConfig(get().podConfig, [
          ...(meshPods ?? []).map((pod) => ({ podId: pod.id, name: pod.name, baseUrl: pod.baseUrl, lastSeenAt: pod.lastHeartbeatAt })),
          { podId, baseUrl: origin, lastSeenAt: nowIso(), ...(self && { name: self.name }), ...(isLoopbackUrl(origin) && { isLocal: true }),
            ...(explicitToken && !isLoopbackUrl(origin) && explicitToken !== get().podConfig.meshToken && { token: explicitToken }) },
        ]));
      };
      /**
       * Start `system.update_status` without holding anything up: one sleeping paired pod delays it by seconds. Call the
       * returned function once the snapshot and its buffered events are applied. A failure leaves the status as it is.
       */
      const requestUpdateStatus = () => {
        const request = live.callSystem("system.update_status", {}, signal).catch(() => undefined);
        set({ updateStatusWait: { request, base: get().updateStatus, pods: [] } });
        return async () => {
          const { session } = get();
          const status = await request;
          if (epoch !== current || session !== get().session) return;
          set(({ updateStatus, updateStatusWait: wait }) => wait?.request !== request ? {} : {
            updateStatusWait: undefined,
            ...(status && wait.base === updateStatus && { updateStatus: wait.pods.reduce(mergePodUpdate, status) }),
          });
        };
      };
      let misses = 0;
      /** Ask again for what failed (`undefined`: a whole refresh), waiting longer each time. */
      const retryLater = (missing: readonly EssentialPart[] | undefined) => {
        clearTimeout(missingTimer);
        if (missing && !missing.length) { misses = 0; return; }
        missingTimer = setTimeout(() => {
          // A refresh already on its way settles what is missing by itself.
          if (!refreshing) retrying = refresh(missing).finally(() => { retrying = undefined; });
        }, Math.min(300_000, MISSING_RETRY_MS * 2 ** misses++));
      };
      /** Load everything again, or `only` the parts that failed before. What cannot be loaded stays as it was. */
      const refresh = async (only?: readonly EssentialPart[]) => {
        clearTimeout(missingTimer);
        pendingEvents = [];
        const applyUpdateStatus = only ? async () => {} : requestUpdateStatus();
        try {
          const { allRuns, runs: knownRuns } = get();
          const opts = { allRuns, knownRuns };
          const { data, missing } = await (only ? snapshotParts(live, signal, opts, only)
            : snapshot(live, signal, opts));
          if (epoch !== current) return;
          retryLater(missing);
          set((state) => ({ ...data, notLoaded: state.notLoaded.filter((part) => missing.includes(part)),
            // Keep the finished runs loaded so far; only the pod knows which ones are still live.
            ...(data.runs && { movedRuns: noteMoves(state, data.runs), runs: mergeRuns(state.runs.filter((run) => isTerminalRunStatus(run.status)), data.runs) }),
            ...(data.syncProgress && { syncProgress: mergeSyncProgress(state.syncProgress, data.syncProgress) }) }));
          useDeveloperMode.getState().setDetectedT3(hasDetectedT3(get()));
          if (only) return;
          const { taskId, threadId, history } = get();
          if (taskId) void get().loadTask(taskId).catch(() => {});
          if (threadId) void get().loadMessages(threadId).catch(() => {});
          for (const status of ["shipped", "archived"] as const) {
            if (history[status]) void get().loadHistory(status).catch(() => {});
          }
          void get().getCounts().catch(() => {});
        } catch (error) {
          if (epoch === current) {
            set({ issue: errorText(error) });
            retryLater(only);
          }
        } finally {
          const events = pendingEvents ?? [];
          pendingEvents = undefined;
          if (epoch === current) {
            events.forEach(accept);
            void applyUpdateStatus();
          }
        }
      };
      let refreshing: Promise<void> | undefined;
      let retrying: Promise<void> | undefined;
      const refreshOnce = () => refreshing ??= (retrying ? retrying.then(() => refresh()) : refresh()).finally(() => { refreshing = undefined; });

      let attempts = 0;
      let probing = false;
      const probe = async () => {
        if (probing || epoch !== current) return;
        probing = true;
        set({ probing: true, nextRetryAt: undefined });
        try {
          if (!live) {
            const registration = await describe;
            if (epoch !== current) return;
            live = new HelmClient(origin, undefined, token, registration);
            client = live;
            set({ updateClient: registration });
          }
          const health = await live.health(signal);
          if (epoch !== current) return;
          set({ connectedPodId: health.podId });
          pendingEvents = [];
          live.connect({
            event: receive,
            online: () => set({ streamOnline: true, streamDisconnected: false }),
            offline: () => set({ streamOnline: false, streamDisconnected: true }),
            reconnect: () => {
              deltas.flush();
              set(({ streaming }) => ({ checkingRuns: [], streaming: Object.fromEntries(Object.entries(streaming).map(([id, item]) => [id, { ...item, cut: true }])) }));
              if (get().mode === "live") void refreshOnce();
            },
          });
          const applyUpdateStatus = requestUpdateStatus();
          // A chat tab shows one chat: its messages show with the lists instead of after them.
          // Opening it loads them once more, for what arrived before the event stream was up.
          const chat = tabThread() as ThreadId | undefined;
          const chatPage = chat && live.call("threads.messages", { threadId: chat, ...messagePage(origin) }, signal).catch(() => undefined);
          const { data, missing } = await snapshot(live, signal);
          const page = await chatPage;
          if (epoch !== current) return;
          refreshLive = async () => {
            await refreshing;
            if (epoch === current) await refreshOnce();
          };
          set({ ...emptySnapshot(), ...data, notLoaded: missing, mode: "live", probing: false, issue: undefined, issueCode: undefined,
            session: get().session + 1, ...clearedView(), ...popoutView(get().popoutTarget),
            ...(chat && page && { messages: { [chat]: page.items.reduce(upsert, [] as ThreadMessage[]) }, messageCursors: { [chat]: page.nextCursor } }) });
          useDeveloperMode.getState().setDetectedT3(hasDetectedT3(get()));
          retryProbe = undefined;
          rememberPods(health.podId, data.pods);
          if (missing.length) get().notify(`Could not load ${partNames(missing)} from this pod. Trying again…`);
          retryLater(missing);
          const events = pendingEvents;
          pendingEvents = undefined;
          events.forEach(accept);
          void applyUpdateStatus();
        } catch (error) {
          if (epoch !== current) return;
          live?.close();
          pendingEvents = undefined;
          const code = error instanceof HelmRpcError ? error.code : undefined;
          // A rejected token will not fix itself; wait for the owner instead of hammering the pod.
          const delay = code === "unauthorized" || code === "forbidden" ? undefined : Math.min(30_000, 2000 * 2 ** attempts++);
          set({ mode: "offline", probing: false, issue: errorText(error), issueCode: code,
            nextRetryAt: delay === undefined ? undefined : Date.now() + delay });
          if (delay !== undefined) probeTimer = setTimeout(() => { void probe(); }, delay);
        } finally {
          probing = false;
        }
      };
      retryProbe = () => {
        clearTimeout(probeTimer);
        void probe();
      };
      retryProbe();
    },
    call: (method, params, signal) => withLiveClient((source) => source.call(method, params, signal)),
    callSystem: (method, params, signal) => withLiveClient((source) => source.callSystem(method, params, signal)),
    uploadAttachment: (file, signal) => withLiveClient((source) => source.uploadAttachment(file, signal)),
    refreshLive: async () => { await refreshLive?.(); },
    loadTask: async (id) => {
      const { task, breadcrumbs } = await get().call("tasks.get", { id });
      set((state) => ({
        tasks: task.status === "shipped" || task.status === "archived" ? state.tasks : upsert(state.tasks, task),
        breadcrumbs: { ...state.breadcrumbs, [id]: (state.breadcrumbs[id] ?? []).reduce(upsert, breadcrumbs) },
      }));
      return;
    },
    loadMessages: async (threadId) => {
      const session = get().session;
      const [{ items, nextCursor }, uisRes] = await Promise.all([
        get().call("threads.messages", { threadId, ...messagePage(get().origin) }),
        get().callSystem("chats.uis", { threadId, includePayloads: true }).catch(() => undefined),
      ]);
      if (session !== get().session) return;
      set((state) => ({
        messages: withCachedMessages(state.messages, threadId, (state.messages[threadId] ?? []).reduce(upsert, items), state.threadId),
        ...(uisRes?.items.length && { chatUis: { ...state.chatUis, [threadId]: uisRes.items.reduce(upsert, state.chatUis[threadId] ?? []) } }),
        // Only the first load sets the cursor: a refresh of the newest page must not rewind paging already done.
        ...(!Object.hasOwn(state.messageCursors, threadId) && { messageCursors: { ...state.messageCursors, [threadId]: nextCursor } }),
      }));
      await loadChatRuns(threadId);
    },
    loadOlderMessages: async (threadId) => {
      const { session, messageCursors } = get();
      const cursor = messageCursors[threadId];
      if (!cursor || loadingOlder.has(threadId)) return;
      loadingOlder.add(threadId);
      try {
        const { items, nextCursor } = await get().call("threads.messages", { threadId, cursor, ...messagePage(get().origin) });
        if (session !== get().session) return;
        set((state) => {
          const known = state.messages[threadId] ?? [];
          const seen = new Set(known.map((item) => item.id));
          const older = items.filter((item) => !seen.has(item.id));
          return {
            messages: { ...state.messages, [threadId]: [...known, ...older] },
            messageCursors: { ...state.messageCursors, [threadId]: nextCursor && nextCursor !== cursor ? nextCursor : undefined },
          };
        });
        void loadChatRuns(threadId, { older: true });
      } finally {
        loadingOlder.delete(threadId);
      }
    },
    loadMessagesUntil: async (threadId, targetMessageId) => {
      for (let page = 0; page < 40; page++) {
        const current = get();
        if (current.messages[threadId]?.some((m) => m.id === targetMessageId)) return true;
        if (!current.messageCursors[threadId]) return false;
        await current.loadOlderMessages(threadId);
      }
      return Boolean(get().messages[threadId]?.some((m) => m.id === targetMessageId));
    },
    editMessage: async (threadId, messageId, content) => {
      const { message } = await get().call("threads.editMessage", { threadId, messageId, content, wake: true });
      set((state) => applyEvent(state, { type: "message.updated", message }));
      return message;
    },
    loadToolDetails: (threadId, messageId, { id, status }) => {
      const { session, call: request } = get();
      const key = toolDetailsKey(messageId, { id, status });
      if (get().toolDetails[threadId]?.[key]) return Promise.resolve();
      const loadingKey = `${session}/${threadId}/${key}`;
      const known = loadingTools.get(loadingKey);
      if (known) return known;
      const ask = () => request("threads.message", { threadId, messageId, toolCallId: id });
      const loading = ask().catch((error: unknown) => {
        // The connection broke: ask once more, as `repeatDropped` does.
        if (!(error instanceof PodUnreachableError) || session !== get().session) throw error;
        return ask();
      }).then(({ message }) => {
        const call = message.toolCalls.find((item) => item.id === id);
        if (!call) throw new Error("The pod no longer has this tool call.");
        if (session !== get().session) return;
        set((state) => ({
          toolDetails: {
            // Chats dropped from `messages` take their loaded values with them.
            ...Object.fromEntries(Object.entries(state.toolDetails).filter(([thread]) => state.messages[thread])),
            [threadId]: { ...state.toolDetails[threadId], [key]: call },
          },
        }));
      }).finally(() => { loadingTools.delete(loadingKey); });
      loadingTools.set(loadingKey, loading);
      return loading;
    },
    retryThread: async (threadId) => {
      const timezone = localTimezone();
      const { runId } = await get().callSystem("run.dispatch", { threadId, ...(timezone && { timezone }) });
      get().notify("Retrying…");
      void get().call("runs.list", { threadId, limit: 5 }).then(({ items }) => {
        const run = items.find((item) => item.id === runId);
        if (run) set((state) => ({ runs: upsert(state.runs, run) }));
      }).catch(() => {});
    },
    loadAllRuns: async (signal) => {
      const { session, call } = get();
      const runs = await everyRun({ call }, signal);
      if (!signal.aborted && session === get().session) set((state) => ({ allRuns: true, runs: mergeRuns(state.runs, runs) }));
    },
    loadMcpServers: async () => {
      const session = get().session;
      const { servers } = await get().callSystem("mcp.servers.list", {});
      if (session === get().session) {
        set({ mcpServers: servers });
        useDeveloperMode.getState().setDetectedT3(hasDetectedT3(get()));
      }
    },
    loadHistory: async (status) => {
      const session = get().session;
      const items = await allPages((cursor) => get().call("tasks.list", { status: [status], limit: 500, cursor }));
      if (session === get().session) set((state) => ({ history: { ...state.history, [status]: items }, counts: { ...state.counts, [status]: items.length } }));
    },
    getCounts: async () => {
      const generation = ++countsGeneration;
      const session = get().session;
      // Every reply carries board-wide counts by status; page through the tasks only if the pod leaves them out.
      const { counts } = await get().call("tasks.list", { limit: 1 });
      const count = async (status: HistoryStatus) => counts ? counts[status] ?? 0
        : (await allPages((cursor) => get().call("tasks.list", { status: [status], limit: 500, cursor }))).length;
      const [shipped, archived] = await Promise.all([count("shipped"), count("archived")]);
      if (generation === countsGeneration && session === get().session) set({ counts: { shipped, archived } });
    },
    quickAdd: async (rawPrompt, opts = {}) => {
      const draft = draftTaskFromPrompt(rawPrompt);
      const content = { ...(opts.id && { id: opts.id }), title: draft.title, ...(draft.description ? { description: draft.description } : {}) };
      const dispatch = opts.dispatch ?? true;
      const state = get();
      const projectId = opts.projectId ?? null;
      if (!dispatch) {
        const role = defaultRoleOf(state);
        const { task } = await state.call("tasks.create", {
          ...content, domain: "hybrid", ownerRoleId: role?.id, status: "backlog", ...(projectId && { projectId }),
        });
        accept({ type: "task.created", task });
        get().notify(`${task.key} added to Backlog`);
        return task;
      }
      // Route Board dispatches through the unified EventBus (`board.dispatch`) so routing rules decide the agent.
      const { task } = await state.call("tasks.create", {
        ...content, domain: "hybrid", status: "backlog", ...(projectId && { projectId }),
      });
      accept({ type: "task.created", task });
      try {
        const dispatchTask = () => state.callSystem("board.dispatch", { taskId: task.id, body: draft.prompt, requestId: task.id });
        // A pod that kept our task id also knows `requestId`: asking again cannot dispatch twice.
        const routed = await dispatchTask().catch((error: unknown) => {
          if (task.id === opts.id && isUnclearFailure(error)) return dispatchTask();
          throw error;
        });
        accept({ type: "task.updated", task: routed.task, changed: ["status", "ownerRoleId", "projectId"] });
        if (routed.threadId) {
          void state.call("threads.list", { taskId: task.id, limit: 10 }).then(({ items }) => {
            if (items.length) set((s) => ({ threads: items.reduce(upsert, s.threads) }));
          }).catch(() => {});
        }
        if (!routed.runId && !routed.threadId) {
          get().notify(`${routed.task.key} parked in Backlog`);
        } else {
          get().notify(`${routed.task.key} created and dispatched`);
        }
        return routed.task;
      } catch (error) {
        get().notify(`${task.key} created. Dispatch failed: ${errorText(error)}`);
        return task;
      }
    },
    sendTaskMessage: async (task, content, opts) => {
      const state = get();
      let threadId = task.threadId ?? taskPrimaryThread(task, state.threads.filter((item) => item.status === "active"))?.id;
      if (!threadId) {
        const { thread } = await state.call("threads.create", { taskId: task.id, kind: "task_thread", title: task.title });
        threadId = thread.id;
        accept({ type: "thread.created", thread });
      }
      const message = await postMessage(state.call, {
        threadId, content, wake: true, ...(opts?.delivery ? { delivery: opts.delivery } : {}), ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
        ...(opts?.messageId && { messageId: opts.messageId }),
      });
      accept({ type: "message.created", message });
      return message;
    },
  };
});

/**
 * The task's primary chat: the thread its `threadId` points at (a dedicated `task_thread`, or a side chat
 * linked to it), else its dedicated task thread, else any active chat linked to it.
 */
export function taskPrimaryThread(task: Pick<Task, "id" | "threadId"> | undefined, threads: readonly Thread[], taskId = task?.id): Thread | undefined {
  if (!taskId) return undefined;
  return (task?.threadId ? threads.find((t) => t.id === task.threadId) : undefined)
    ?? threads.find((t) => t.taskId === taskId && t.kind === "task_thread")
    ?? threads.find((t) => t.taskId === taskId && t.status === "active");
}

/** Helm, the one agent (`DEFAULT_MAIN_AGENT_ID`); an older pod may still report another id as its only agent. */
export function defaultRoleOf(state: Pick<Snapshot, "roles" | "defaultRoleId">): AgentRole | undefined {
  return state.roles.find((item) => item.id === DEFAULT_MAIN_AGENT_ID)
    ?? (state.defaultRoleId && state.roles.find((item) => item.id === state.defaultRoleId))
    ?? state.roles[0];
}

export function failedRunNotice(run: Pick<AgentRun, "error">) {
  const detail = run.error?.trim();
  return `Turn failed: ${detail ? (detail.length > 200 ? `${detail.slice(0, 200)}…` : detail) : "unknown error"}`;
}

/**
 * Keep toast text concise and plain-English (at most 3 lines); raw technical/JSON dumps
 * move behind the toast's collapsed "Details" toggle.
 */
export function formatToastNotice(raw: string): { text: string; details?: string } {
  const trimmed = stripBidiControls(raw).trim();
  if (!trimmed) return { text: "Something went wrong." };
  const hasManyLines = trimmed.split(/\r?\n/).length > 3;
  const technical = looksTechnicalError(trimmed);
  if (technical) {
    const plain = toPlainError(trimmed, { fallback: "Something went wrong. Try again." });
    return {
      text: plain.message,
      details: plain.details ?? (trimmed !== plain.message ? trimmed : undefined),
    };
  }
  if (hasManyLines || trimmed.length > 240) {
    const compact = trimmed.replace(/\s+/g, " ");
    return {
      text: compact.length > 220 ? `${compact.slice(0, 217).trimEnd()}…` : compact,
      details: trimmed,
    };
  }
  return { text: trimmed };
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** An older pod that doesn't know an RPC method yet (`unknown method …`). */
export function isMethodMissing(error: unknown): boolean {
  return /unknown method|method_not_found/i.test(errorText(error));
}

const keepFirstQuestion = (threads: readonly Thread[], id: ThreadId) => {
  const firstQuestion = threads.find((thread) => thread.id === id)?.firstQuestion;
  return firstQuestion ? { firstQuestion } : {};
};

/**
 * `threads.bulk` on a pod that predates it: one `threads.markRead` / `threads.archive` per chat that would change
 * (a few at a time). Returns the ids that succeeded; throws only when none did. Unarchive has no older equivalent.
 */
async function bulkFallback(state: Pick<HelmState, "call" | "threads">, ids: readonly ThreadId[], action: ThreadBulkAction): Promise<ThreadId[]> {
  if (action === "unarchive") throw new Error("This pod can’t restore archived chats yet. Update Helm on it, or fork the chat instead.");
  const byId = new Map(state.threads.map((thread) => [thread.id, thread]));
  const targets = ids.filter((id) => { const thread = byId.get(id); return !!thread && bulkActionApplies(thread, action); });
  const done: ThreadId[] = [];
  let failure: unknown;
  for (let i = 0; i < targets.length; i += 8) {
    const batch = targets.slice(i, i + 8);
    const results = await Promise.allSettled(batch.map((threadId) => action === "mark_read"
      ? state.call("threads.markRead", { threadId }) : state.call("threads.archive", { threadId })));
    results.forEach((result, index) => {
      if (result.status === "fulfilled") done.push(batch[index]!);
      else failure ??= result.reason;
    });
  }
  if (failure && !done.length) throw failure;
  return done;
}

export async function markThreadRead(threadId: ThreadId) {
  const state = useHelmStore.getState();
  const thread = state.threads.find((item) => item.id === threadId);
  if (!thread?.unreadCount) return;
  await state.call("threads.markRead", { threadId });
  useHelmStore.setState((current) => {
    const latest = current.threads.find((item) => item.id === threadId);
    return latest === thread ? { threads: upsert(current.threads, { ...thread, unreadCount: 0, lastReadAt: nowIso() }) } : {};
  });
}
