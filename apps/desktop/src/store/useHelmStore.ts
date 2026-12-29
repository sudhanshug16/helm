import { backgroundOrigin } from "../lib/background-page";
import { isBrowserTab, openPlaceTab, tabThread } from "../lib/browser-tab-flag";
import { placeSection, type HelmPlace } from "../lib/places-url";
import {
  DEFAULT_MAIN_AGENT_ID, isQuietTime, isNewerVersion, nowIso, ProjectId, projectThreadId, QuietTimeConfig, type AgentId, type Attachment, type AgentRole, type AgentRun, AgentRunStatus, type Breadcrumb,
  type ClientUpdateRegistration, type ConnectorConfig, type EventRoutingRule, type HelmStreamEvent, type InboundEvent, type LiveMessage,
  type Matter, type McpServerConfig, type SecretRequest, type MeshUpdateStatus, type PeerSyncProgress, type PodNode, type PodUpdateState,
  type Project, type ProjectCreateInput, type ProjectUpdateInput, type Skill, type SkillId, type SkillUpsertInput, type RpcInput, type RpcMethod, type Task, type TaskId,
  type TaskStatus, type Thread, type ThreadBulkAction, type ThreadId, type ThreadLink, type ThreadLinkAttachInput, type ThreadLinkId, type ThreadLinkUpdateInput, type ThreadMessage, type MessageDelivery, type MessageId, type UserHabit,
  type DaemonSystemInput, type T3CodeWatch, type PodBrowserTab, type WebApp, type WebAppUpsertInput, type ToolCall, isTerminalRunStatus, parseChatDebugUri,
} from "@helm/protocol";
import { create } from "zustand";
import { hasDetectedT3, useDeveloperMode } from "../lib/dev-mode";
import { desktopUpdates, mergePodUpdate, type ClientUpdateProgress, type DesktopUpdateRuntime } from "../lib/desktop-updates";
import { HelmClient, HelmRpcError, normalizeDaemonUrl, PodUnreachableError, readDaemonUrl, saveDaemonUrl, type HelmTransport } from "../lib/helm-client";
import {
  candidateUrls, hostOf, isLoopbackUrl, latencyText, loadPodConfig, mergePodsIntoConfig, probePod, probePods, readCachedPodConfig,
  probeUntilFastest, savePodConfig, selectFastest, tokenForPod, type PodMode, type PodProbe, type SharedPodConfig,
} from "../lib/pod-config";
import { appTabsAfterOpen, buildBrowserStreamUrl, buildDictationStreamUrl, currentTab, sortTabs } from "../lib/browser";
import {
  DEFAULT_BROWSER_PREFS,
  type BrowserBookmark,
  type BrowserDownloadItem,
  type BrowserExtensionInfo,
  type BrowserFindResult,
  type BrowserPrefs,
  type BrowserTabMeta,
  type ClosedTabEntry,
} from "../lib/browser-features";
import { desktopLocalPod, LOCAL_POD_URL, readLocalPodAutoStart, saveLocalPodAutoStart, type LocalPodRuntime, type LocalPodStatus } from "../lib/local-pod";
import {
  getDesktopBridge, type DesktopBrowserApi, type DesktopOpenSectionTarget, type DesktopTabNavigateInput, type DesktopTabOpenInput,
} from "../lib/desktop-bridge";
import {
  isBrowserPopoutTarget, isTargetPoppedOut, parsePopoutKey, popoutKeyForApp, poppedOutAppIds, popoutTargetFromSearch, type PopoutKey, type PopoutTarget,
} from "../lib/popout";
import { matchWebAppForUrl, type WebAppBadge } from "../lib/web-app-routing";
import { waitingThreadFor } from "../lib/attention";
import { DeltaBuffer } from "../lib/delta-buffer";
import { CHAT_SEARCH_DRAFT, clearDraft } from "../lib/drafts";
import { applyThreadBulk, bulkActionApplies, type ChatListFilter } from "../lib/chat-list";
import {
  addOpenChatTab, hasSavedOpenChatTabs, pruneOpenChatTabs, readOpenChatTabs, removeOpenChatTab, resolveOpenChatTabs, writeOpenChatTabs,
} from "../lib/open-chat-tabs";
import {
  readChatLastActive, selectChatsToTidy, touchChatActivity, writeChatLastActive,
} from "../lib/auto-tidy";
import { isUnclearFailure, postMessage } from "../lib/post-message";
import { draftTaskFromPrompt } from "../lib/presentation";
import { readSidebarOrder, writeSidebarOrder, type SidebarItemKey } from "../lib/sidebar-order";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { NavScopeLockScheduler, type NavScope } from "../lib/nav-scope";
import {
  assignNavShortcut, navShortcutKeyForApp, readNavShortcuts, writeNavShortcuts, type NavShortcutMap, type NavShortcutTargetKey,
} from "../lib/nav-shortcuts";
import { desktopPlatform } from "../lib/desktop-bridge";
import {
  EMPTY_NAV_HISTORY, locationOf, navLocationLabel, peekNavHistory, recordNavLocation, replaceCurrentLocation, resolveNavLocation, sameLocation, stepNavHistory,
  type NavDirection, type NavHistory, type NavLocation, type NavWorld,
} from "../lib/nav-history";
import {
  formatUnpinNotice, movePlaceSlot, pinPlaceToSlot, readPinnedPlaces, resolvePlaceSlots, suggestWebAppFromTab, swapPlaceSlots, unpinPlace as unpinPlaceState, writePinnedPlaces,
  type PlaceKey, type PinnedPlacesState,
} from "../lib/places";
import {
  attachThreadToTargetRecord, detachThreadRecord, findAttachedRecordForThread, handleAttachedTabClosed, readAttachedChats, selectAttachedThreadRecord,
  setAttachedPaneOpenRecord, writeAttachedChats, type AttachedChatsMap, type AttachedTargetKey, type AttachThreadInput,
} from "../lib/attached-chats";
import {
  insertWorkKeyNearTop, readSidebarWorkOrder, removeWorkKey, reorderSidebarWorkKeys, replaceWorkKey, resolveSidebarWorkItems,
  sidebarWorkItemKey, writeSidebarWorkOrder, type SidebarWorkFilter, type SidebarWorkItemKey,
} from "../lib/work-sidebar";
import {
  activeSplitGroupOf, activeSplitTargetOf, ASK_SPLIT_RATIO, createOrUpdateSplit, findSplitById, findSplitForKey,
  isSidebarSplitGroup, MAIN_CHAT_DRAFT_ID, makeSplitDraftId, makeSplitPickerId, nativeTabIdForPane, otherSplitSide,
  placeAnchorSide, promoteDraftInSplits, readSplitGroups, removePaneFromSplits, replaceSplitSide, separateSplit,
  setSplitActiveSide, setSplitRatio, splitPaneKey, splitSideOfKey, swapSplitSides, writeSplitGroups,
  type SplitGroup, type SplitPaneTarget, type SplitSide,
} from "../lib/split-tabs";

/** The pop-out this shell window was opened for (`?popout=<key>`); undefined in the main window, a browser and tests. */
const initialPopoutTarget = (): PopoutTarget | undefined =>
  popoutTargetFromSearch(typeof window !== "undefined" && window.location ? window.location.search : "");

/** A pop-out window always shows its own target: the section (and Web App) it was opened for. */
export function popoutView(target: PopoutTarget | undefined): Partial<Pick<HelmState, "section" | "activeAppId">> {
  if (!target) return {};
  return target.kind === "app" ? { section: "app", activeAppId: target.appId } : { section: target.section, activeAppId: undefined };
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

/** `poppedOutTargets` and the legacy `poppedOutApps` list, always in sync. */
const poppedOutState = (keys: readonly PopoutKey[]) => ({ poppedOutTargets: [...keys], poppedOutApps: poppedOutAppIds(keys) });

type SnapshotTransport = HelmTransport & Pick<HelmClient, "callSystem">;

export const activeStatuses = ["backlog", "working", "needs_decision", "blocked", "in_review", "parked", "ready"] as const satisfies readonly TaskStatus[];
export type HistoryStatus = "shipped" | "archived";
export type Section = "browser" | "app" | "board" | "apps" | "agents" | "clips" | "memory" | "settings";
/**
 * Which part of the Apps section (`section === "apps"`) is showing: Apps built in Studio (the default),
 * existing scripted UI apps (structured / sandbox `kind: "ui"` automations), or headless Automations.
 */
export type AppsMode = "apps" | "scripted" | "automations";
/** Settings sub-pages (left rail of the Settings view). */
export type SettingsTab = "general" | "habits" | "memory" | "shortcuts" | "quiet" | "permissions" | "dictation" | "browser" | "pods" | "hub" | "integrations" | "skills" | "harnesses" | "secrets" | "updates";
export type ConnectionMode = "idle" | "connecting" | "offline" | "live";
/**
 * A specific item another surface (⌘P) asked a section view to show: the Apps section selects the automation,
 * Clips opens the clip, Memory selects the working block or opens the episode. The view consumes and clears it.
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
  /** User Habits (allow / always ask), loaded by Settings → Habits and kept live by `habit.updated` / `habit.deleted`. */
  habits: UserHabit[];
  /** Unified memory: Matters, most recently active first (archived ones included once seen). */
  matters: Matter[];
  pods: PodNode[];
  /** Display names for all known pods (live peers + replicated `mesh.pod.*` identities). */
  podNames: Record<string, string>;
  connectors: ConnectorConfig[];
  rules: EventRoutingRule[];
  events: InboundEvent[];
  quiet: QuietTimeConfig;
  /** Live op-log sync progress per peer URL (`mesh.sync_status` + `mesh.sync.progress`). */
  syncProgress: Record<string, PeerSyncProgress>;
  updateStatus: MeshUpdateStatus | null;
  /** MCP servers registered on the pod (`mcp.servers.list`). */
  mcpServers: McpServerConfig[];
  /** Pending secure-input cards (`secrets.requests.list` + `secret_request.*`). Metadata only — never values. */
  secretRequests: SecretRequest[];
  /** T3 Code threads linked to Helm chats / tasks (`integrations.t3_code.watches.list` + `t3.watch.updated`). */
  t3Watches: T3CodeWatch[];
  /** Sidebar Web Apps (`browser.apps.list`); empty on pods that predate the browser workspace. */
  webApps: WebApp[];
  /** Live tabs: Helm Desktop's native tabs, else the pod-hosted Chromium (`browser.tabs.list`). */
  browserTabs: PodBrowserTab[];
  browserEngine?: string;
  browserError?: string;
}

const emptySnapshot = (): Snapshot => ({
  projects: [], skills: [], tasks: [], threads: [], threadLinks: [], roles: [], defaultRoleId: undefined, runs: [], allRuns: false, habits: [], matters: [],
  pods: [], podNames: {}, connectors: [], rules: [], events: [], quiet: QuietTimeConfig.parse({}),
  syncProgress: {}, updateStatus: null, mcpServers: [], secretRequests: [], t3Watches: [],
  webApps: [], browserTabs: [], browserEngine: undefined, browserError: undefined,
});

const clearedView = () => ({
  taskId: undefined, threadId: undefined, messageId: undefined, memoryEntity: undefined, breadcrumbs: {}, messages: {}, streaming: {},
  messageCursors: {}, runCursors: {}, toolDetails: {}, history: { shipped: undefined, archived: undefined }, counts: {},
});

export type ProjectModalState = { mode: "create" } | { mode: "edit"; id: ProjectId };
/** Create (no id) or edit a sidebar Web App. */
export type WebAppModalState = { id?: string };
export type BrowserTabOpenInput = DaemonSystemInput<"browser.tabs.open">;
export type BrowserTabUpdateInput = DaemonSystemInput<"browser.tabs.update">;
export type BrowserTabNavigateInput = DaemonSystemInput<"browser.tabs.navigate">;

type BrowserTabsList = { tabs: PodBrowserTab[]; available: boolean; engine?: string; error?: string };
const browserFields = (result: BrowserTabsList) => ({
  browserTabs: result.tabs, browserEngine: result.engine, browserError: result.error,
});

const nativeTabsList = (native: DesktopBrowserApi): Promise<BrowserTabsList> =>
  native.listTabs().then((tabs) => ({ tabs, available: true, engine: "electron" }), (error: unknown): BrowserTabsList =>
    ({ tabs: [], available: false, error: errorText(error) }));

/** Tabs in the pod's own browser; none on a pod that predates it. Any other failure rejects, so loaded tabs are kept. */
const podTabsList = (rpc: Pick<HelmClient, "callSystem">, signal?: AbortSignal): Promise<BrowserTabsList> =>
  rpc.callSystem("browser.tabs.list", {}, signal).catch((error: unknown): BrowserTabsList => {
    if (isMethodMissing(error)) return { tabs: [], available: false };
    throw error;
  });

/** WebSocket URL for the connected pod's live browser stream (token appended when the pod needs one). */
export function browserStreamUrl(state: Pick<HelmState, "origin" | "podConfig">): string {
  return buildBrowserStreamUrl(state.origin, tokenForPod(state.podConfig, state.origin));
}

/** WebSocket URL for the connected pod's live dictation stream (token appended when the pod needs one). */
export function dictationStreamUrl(state: Pick<HelmState, "origin" | "podConfig">): string {
  return buildDictationStreamUrl(state.origin, tokenForPod(state.podConfig, state.origin));
}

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

export interface NoticeAction {
  label: string;
  onClick: () => void;
}

export type HelmState = HelmStore;

/** One chronological piece of a streaming reply: a run of text, or a live tool call (by id). */
export type StreamSegment =
  | { kind: "text"; text: string }
  | { kind: "tool"; toolCallId: string };

/** A reply still streaming from the pod, keyed by its message id; finalized by `message.created`. */
export interface StreamingMessage {
  threadId: ThreadId;
  runId: AgentRun["id"];
  /** All text so far, concatenated. */
  text: string;
  /** Text and tool calls in the order they happened. */
  segments: StreamSegment[];
  /** Latest live state of every tool call in `segments`. */
  toolCalls: Record<string, ToolCall>;
  /** The connection dropped: text is missing here unless the pod sends `message.live` (pods before it do not). */
  cut?: boolean;
}

const emptyStream = (threadId: ThreadId, runId: AgentRun["id"]): StreamingMessage => ({ threadId, runId, text: "", segments: [], toolCalls: {} });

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
function liveStream(state: HelmState, { threadId, runId, messageId, text, tools }: LiveMessage): StreamingMessage {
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
  return stream;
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

interface HelmStore extends Snapshot {
  origin: string;
  /** auto: connect to the fastest reachable pod and fail over · pinned: stay on the chosen pod. */
  podMode: PodMode;
  /** Shared pod config (`~/.helm/pods.json` in Helm Desktop, localStorage otherwise). */
  podConfig: SharedPodConfig;
  /** podId of the connected pod (from its health check). */
  connectedPodId?: string;
  /** Last `GET /health` RTT per pod URL (ms). */
  podLatencies: Record<string, number>;
  /** Last probe per pod URL. */
  podProbes: Record<string, PodProbe>;
  /**
   * The `system.update_status` request in flight. `pods` are the per-pod events to replay onto its reply; `base` is
   * the `updateStatus` those events left behind, so any other value means something newer landed and the reply is stale.
   */
  updateStatusWait?: { request: Promise<MeshUpdateStatus | undefined>; base: MeshUpdateStatus | null; pods: PodUpdateState[] };
  /** Probing every known pod to pick one. */
  findingPod: boolean;
  /** Local engine (the helmd Desktop bundles) on this computer; null until first checked or outside Helm Desktop. */
  localPod: LocalPodStatus | null;
  /** Waiting for the local engine to boot. */
  startingLocalPod: boolean;
  /** Start the local engine when Helm opens (auto mode or a loopback pod; persisted, default on). */
  localPodAutoStart: boolean;
  /** Electron bridge for the local engine (injectable for tests). */
  localPodRuntime: LocalPodRuntime;
  refreshLocalPodStatus(): Promise<LocalPodStatus | null>;
  /** Start (or reuse) helmd on this computer and connect to it once it answers. */
  startLocalPod(): Promise<LocalPodStatus | null>;
  /** Stop the helmd this app started (an external helmd keeps running). */
  stopLocalPod(): Promise<LocalPodStatus | null>;
  /** Stop a hung helmd holding the local port (never a non-helmd process), start a fresh one and connect. */
  forceRestartLocalPod(): Promise<LocalPodStatus | null>;
  setLocalPodAutoStart(enabled: boolean): void;
  /** idle: never tried / disconnected · connecting: first attempt · offline: retrying in the background · live: connected. */
  mode: ConnectionMode;
  probing: boolean;
  nextRetryAt?: number;
  issueCode?: string;
  hasToken: boolean;
  streamOnline: boolean;
  /** Parts of this pod's data that have not loaded since connecting; they are being asked for again. */
  notLoaded: EssentialPart[];
  session: number;
  issue?: string;
  section: Section;
  /** Create / edit project modal (rendered by the shell so any view or the palette can open it). */
  projectModal?: ProjectModalState;
  taskId?: TaskId;
  threadId?: ThreadId;
  messageId?: ThreadMessage["id"];
  memoryEntity?: string;
  /** The Chat view's Chats rail filter (`Recent` / `Unread` / `Archived`). */
  chatListFilter: ChatListFilter;
  /** Bumped by `openChatList` so the Chat view reopens its Chats rail. */
  chatListNonce: number;
  /** The Chat view shows a blank draft chat (`+ New chat`); the first message creates the side chat. */
  chatDraft: boolean;
  /** Open working chat tabs in the horizontal ChatTabBar (persisted in localStorage). */
  openChatTabs: ThreadId[];
  /** Remove `id` from `openChatTabs` (never archives or deletes the thread) and switch to a neighbor tab. */
  closeChatTab(id: ThreadId): void;
  /** Close the blank `+ New chat` draft tab, returning to an open chat tab or main thread. */
  closeChatDraft(): void;
  /** Replace the working chat tab list (used for initial seeding). */
  setOpenChatTabs(tabs: readonly ThreadId[]): void;
  /** Cycle through open horizontal chat tabs (+ draft tab if open) with Ctrl+Tab / Ctrl+Shift+Tab. */
  cycleChatTab(delta: 1 | -1): void;
  /** Last-activated timestamp per regular browser tab (drives MRU left-sidebar selection). */
  browserTabLastUsed: Record<number, number>;
  /** `+ New chat`: show Chat on a blank draft with the composer focused (no thread yet). */
  startNewChat(): void;
  setChatListFilter(filter: ChatListFilter): void;
  /** Show Chat with its Chats rail open on a filter (the sidebar's `+N more unread` opens `Unread`). */
  openChatList(filter?: ChatListFilter): void;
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
  /** Active part of the Apps section; survives leaving and returning to the section. */
  appsMode: AppsMode;
  setAppsMode(mode: AppsMode): void;
  /** Go to the Apps section (nav id `automations`), optionally on a given part. */
  openApps(mode?: AppsMode): void;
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
  notices: string[];
  /** Optional inline action button paired by index with `notices` (e.g. Undo on unpin, Keep chat open on tab close). */
  noticeActions: (NoticeAction | undefined)[];
  breadcrumbs: Record<string, Breadcrumb[]>;
  messages: Record<string, ThreadMessage[]>;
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
  history: Record<HistoryStatus, Task[] | undefined>;
  counts: Partial<Record<HistoryStatus, number>>;
  call: HelmTransport["call"];
  callSystem: HelmClient["callSystem"];
  /** Upload a file to the connected pod, to send in a message's `attachments`. */
  uploadAttachment(file: File, signal?: AbortSignal): Promise<Attachment>;
  refreshLive(): Promise<void>;
  /** Connect to one pod. Without a token, a non-loopback pod gets its saved token or the shared mesh token. */
  connect(url: string, token?: string, opts?: DesktopUpdateRuntime | { notice?: string; updateRuntime?: DesktopUpdateRuntime }): void;
  /** Load the shared pod config, then connect: pinned pod, or the fastest reachable pod in auto mode. */
  start(): Promise<void>;
  /** Probe every known pod in parallel and connect to the fastest healthy one. Returns it, if any. */
  probeAndSelectFastestPod(): Promise<PodProbe | undefined>;
  /** Refresh reachability / latency of every known pod without switching. */
  probeKnownPods(): Promise<void>;
  setPodMode(mode: PodMode): void;
  /** Pin and connect to a pod (optionally remembering a hand-entered token). */
  pinPod(baseUrl: string, token?: string, name?: string): void;
  updatePodConfig(update: (config: SharedPodConfig) => SharedPodConfig): void;
  /** Reload Matters (Memory view open / after a sync). */
  loadMatters(): Promise<void>;
  retryNow(): void;
  disconnect(): void;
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
  /** Settings → Pods & Mesh. */
  openPods(): void;
  /** Settings → Updates. */
  openUpdates(): void;
  notify(text: string, action?: NoticeAction): void;
  dismissNotice(): void;
  loadTask(id: TaskId): Promise<void>;
  /** Load a chat's newest messages and the runs they show. */
  loadMessages(id: ThreadId): Promise<void>;
  /** Fetch the next older page of a thread's history (no-op once everything is loaded). */
  loadOlderMessages(id: ThreadId): Promise<void>;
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
  /** Custom user drag-and-drop ordering for sidebar Web Apps and Workspace sections. */
  sidebarOrder: SidebarItemKey[];
  setSidebarOrder(order: SidebarItemKey[]): void;
  /** Unified custom drag-and-drop order across regular Browser tabs and standalone Chats. */
  sidebarWorkOrder: SidebarWorkItemKey[];
  sidebarWorkFilter: SidebarWorkFilter;
  setSidebarWorkFilter(filter: SidebarWorkFilter): void;
  reorderSidebarWork(fromKey: SidebarWorkItemKey, insertIndex: number): void;
  moveSidebarWorkToTop(key: SidebarWorkItemKey): void;
  /** Place a newly opened/created tab or chat at the top of unpinned sidebar items if not already present. */
  prependNewSidebarWork(key: SidebarWorkItemKey): void;
  /** User-assigned in-app navigation shortcuts (`app:<id>`, `section:<id>`, `project:<id>` → Electron accelerator). */
  navShortcuts: NavShortcutMap;
  setNavShortcut(target: NavShortcutTargetKey, accelerator: string | undefined): void;
  clearNavShortcut(target: NavShortcutTargetKey): void;
  resetNavShortcuts(): void;
  /** Quick shortcut editor modal opened from a sidebar item's context menu. */
  navShortcutModal?: { target: NavShortcutTargetKey; label?: string };
  openNavShortcutModal(state?: { target: NavShortcutTargetKey; label?: string }): void;
  /**
   * Requested ⌘1–9 scope (see `lib/nav-scope.ts`): entering a Web App / Browser requests `"item"`,
   * ⌘Esc / Ctrl+Esc and top-level sections request `"global"`. The effective scope also needs ≥ 2 tabs.
   */
  navScope: NavScope;
  /** Set the requested scope right now (⌘Esc / Ctrl+Esc); drops any pending debounced lock. */
  setNavScope(scope: NavScope): void;
  /**
   * A ⌘1–9 jump just landed on a Web App / Browser: stay global and lock onto its tabs only once ⌘ / Ctrl is
   * released and `SCOPE_LOCK_DEBOUNCE_MS` passes without another jump (see `navScopeLock`).
   */
  requestNavScopeLock(): void;
  /** That debounced lock is waiting (⌘1–9 still targets the top-level items). In-memory only. */
  navScopeLockPending: boolean;
  /** ⌘ (macOS) / Ctrl (elsewhere) is held right now, in the shell or a focused native tab. In-memory only, never persisted. */
  navModHeld: boolean;
  setNavModHeld(held: boolean): void;
  /** Sidebar direct-jump modifier (`⌃` Control on macOS, `Alt` elsewhere) is held right now. In-memory only. */
  ctrlModHeld: boolean;
  setCtrlModHeld(held: boolean): void;
  /** Fixed 9-slot Top Places bar configuration (`⌘1–9`), persisted in localStorage. */
  pinnedPlaces: PinnedPlacesState;
  pinPlace(key: PlaceKey, preferredSlot?: number): number;
  /** Promote any open regular browser tab into a Top Bar Web App and pin it (adopting the live tab in-place with zero reload). */
  pinTabToTopBar(tabId: number, preferredSlot?: number): Promise<WebApp | undefined>;
  unpinPlace(key: PlaceKey, label?: string): void;
  swapPlaces(fromSlot: number, toSlot: number): void;
  /** Slide-insert a place from `fromSlot` to boundary `insertIndex` (Chrome-tab shift, not swap). */
  movePlace(fromSlot: number, insertIndex: number): void;
  /** Permanent `All places ▾` popover state on the top bar. */
  allPlacesOpen: boolean;
  allPlacesTargetSlot?: number;
  openAllPlaces(targetSlot?: number): void;
  closeAllPlaces(): void;
  toggleAllPlaces(): void;
  /** Floating `Tabs & chats` drawer state when the persistent sidebar is hidden. */
  sidebarDrawerOpen: boolean;
  setSidebarDrawerOpen(open: boolean): void;
  toggleSidebarDrawer(): void;
  /** True when the persistent sidebar was temporarily auto-hidden on a narrow viewport to make room for Ask Helm. */
  sidebarAutoHiddenForAsk: boolean;
  setSidebarAutoHiddenForAsk(hidden: boolean): void;
  /** Searchable Chat History overlay (`Chat history` in sidebar footer). */
  chatHistoryOpen: boolean;
  setChatHistoryOpen(open: boolean): void;
  toggleChatHistory(): void;
  /** Target key currently showing an empty Ask Helm side pane before its first message creates a thread. */
  askDraftTargetKey?: AttachedTargetKey;
  openAskPaneForTarget(targetKey: AttachedTargetKey): void;
  closeAskPaneForTarget(targetKey: AttachedTargetKey): void;
  /** Active Split Tabs (persisted in localStorage). Supports tab|chat, chat|chat, tab|tab, app|chat/tab, studio|chat/tab. */
  splitGroups: SplitGroup[];
  splitWith(left: SplitPaneTarget, right: SplitPaneTarget, opts?: { ratio?: number; activeSide?: SplitSide; activate?: boolean }): SplitGroup | undefined;
  openInSplitView(target: SplitPaneTarget): SplitGroup | undefined;
  openSplitPicker(anchor?: SplitPaneTarget): SplitGroup | undefined;
  fulfillSplitPicker(groupId: string, side: SplitSide, chosen: SplitPaneTarget): SplitGroup | undefined;
  openAskSplitForTarget(anchor: SplitPaneTarget): SplitGroup | undefined;
  activateSplitGroup(groupId: string, side?: SplitSide): void;
  focusSplitSide(groupId: string, side: SplitSide): void;
  separateSplitGroup(groupId: string): void;
  swapSplitGroup(groupId: string): void;
  setSplitGroupRatio(groupId: string, ratio: number): void;
  promoteSplitDraft(draftId: string, threadId: ThreadId): void;
  closeSplitPane(groupId: string, side: SplitSide): void;
  /** Chats attached to open Browser tabs, Web Apps, or Studio Apps (legacy storage; migrated cleanly alongside Split Tabs). */
  attachedChats: AttachedChatsMap;
  attachThreadToTarget(input: AttachThreadInput): void;
  detachAttachedThread(threadId: ThreadId, opts?: { openStandalone?: boolean }): void;
  setAttachedPaneOpen(targetKey: AttachedTargetKey, open: boolean): void;
  toggleAttachedPane(targetKey: AttachedTargetKey): void;
  selectAttachedThread(targetKey: AttachedTargetKey, threadId: ThreadId): void;
  /** Most-recently-visited locations across Places, Tabs & Chats (newest first) for global `Ctrl+Tab` and empty `⌘P`. */
  recentLocations: NavLocation[];
  cycleRecentLocation(delta?: 1 | -1): boolean;
  /** Temporary overlay sidebar expansion while collapsed (e.g. after ⌘⌘). In-memory only. */
  sidebarPeekOpen: boolean;
  /** Keyboard focus is currently inside the sidebar (⌘⌘ navigation mode). In-memory only. */
  sidebarFocused: boolean;
  /** True while the collapsed sidebar overlay is open or finishing its close glide over native browser views. */
  sidebarOverlayCovering: boolean;
  /** Pre-captured freeze-frame of the visible native tab so the sidebar overlay floats above it with zero reflow. */
  sidebarOverlaySnapshot: { tabId: number; url: string } | null;
  /** Multi-pane freeze-frame snapshots (`tabId -> data URL`) so BOTH halves of a split Browser/WebApp view freeze cleanly. */
  sidebarOverlaySnapshots: Record<number, string>;
  setSidebarOverlayCovering(covering: boolean): void;
  setSidebarOverlaySnapshot(snapshot: { tabId: number; url: string } | null): void;
  setSidebarOverlaySnapshots(snapshots: Record<number, string>): void;
  /** Enter sidebar keyboard focus (and peek-expand the sidebar when collapsed), stepping ⌘1–9 up to global Workspace items. */
  openSidebarFocus(): void;
  /** Exit sidebar keyboard focus & peek, optionally restoring tab scope and refocusing an on-screen native tab. */
  closeSidebarFocus(opts?: { restoreScope?: boolean; refocusTab?: boolean }): void;
  /** Pin a peek-open sidebar permanently open (`sidebarCollapsed = false`, `sidebarPeekOpen = false`). */
  pinSidebarOpen(): void;
  /** Web App shown when `section === "app"`. */
  activeAppId?: string;
  /** Active tab id per Web App (for vertical sub-tabs under an app; defaults to the app's first/main tab). */
  activeAppTabs: Record<string, number>;
  /** Unread notification count per Web App while it is in the background. */
  appUnread: Record<string, number>;
  /** Live unread badge state per Web App (from navigator.setAppBadge / document.title). */
  appBadges: Record<string, WebAppBadge>;
  /**
   * The pop-out this shell window shows (`?popout=app:<id>` / `?popout=section:<id>`; see `lib/popout.ts`).
   * Undefined in the main window. A pop-out never owns app-wide singletons (pod bridge, Web App sync, local pod).
   */
  popoutTarget?: PopoutTarget;
  /** Every target currently popped out into its own window (Web Apps and sections). */
  poppedOutTargets: PopoutKey[];
  /** Web App IDs currently popped out into standalone Electron windows (always `poppedOutTargets`' `app:` ids). */
  poppedOutApps: string[];
  /** Pop a Web App or section out into its own window (or bring its window to the front). */
  popOutTarget(key: PopoutKey): Promise<void>;
  /** Close a target's pop-out window and show it in the main window again. */
  dockTarget(key: PopoutKey): Promise<void>;
  /** Basic browser features (persisted via Electron BrowserStorage & ExtensionManager). */
  browserBookmarks: BrowserBookmark[];
  browserDownloads: BrowserDownloadItem[];
  /** Recently closed & auto-tidied regular browser tabs persisted on disk (drives unified History). */
  browserClosedTabs: ClosedTabEntry[];
  /** Last user-viewed timestamp (ms) per chat thread id (drives idle chat auto-tidy). */
  chatLastActiveAt: Record<string, number>;
  browserPrefs: BrowserPrefs;
  browserExtensions: BrowserExtensionInfo[];
  browserTabMeta: Record<number, BrowserTabMeta>;
  browserFindOpen: boolean;
  /** Bumped on every Find request (⌘F), so an already-open Find bar re-focuses and selects its query. */
  browserFindSeq: number;
  browserFindResult?: BrowserFindResult;
  browserPanel?: "history" | "downloads" | "extensions";
  browserTargetUrl: string;
  setBrowserFindOpen(open: boolean): void;
  setBrowserPanel(panel?: "history" | "downloads" | "extensions"): void;
  toggleBrowserPanel(panel: "history" | "downloads" | "extensions"): void;
  toggleCurrentBookmark(tab: Pick<PodBrowserTab, "url" | "title" | "favIconUrl">): Promise<void>;
  setBrowserPrefs(patch: Partial<BrowserPrefs>): Promise<void>;
  reopenClosedBrowserTab(): Promise<void>;
  restoreClosedTab(id: string): Promise<void>;
  removeClosedTab(id: string): Promise<void>;
  clearClosedTabs(): Promise<void>;
  /** Sweep archived/shipped task chats and idle unactioned chats out of the sidebar (kept in History). */
  tidyIdleChats(now?: number): { archived: number; idle: number };
  /** Trigger an immediate Tab Wrangler + Chat auto-tidy sweep. */
  wrangleIdleNow(): Promise<{ tabs: number; chats: number }>;
  duplicateBrowserTab(tabId: number): Promise<void>;
  toggleTabMute(tabId: number): Promise<void>;
  setTabZoom(tabId: number, action: "in" | "out" | "reset" | number): Promise<void>;
  cycleBrowserTab(delta: 1 | -1): void;
  /** Tab shown when `section === "browser"`. */
  activeBrowserTabId?: number;
  /** Right-hand Agent Drawer beside a Web App / Browser tab. */
  webAppModal?: WebAppModalState;
  openBrowser(tabId?: number): void;
  openWebApp(appId: string, tabId?: number): void;
  /** Open a new vertical sub-tab under a Web App and switch to it. */
  newWebAppTab(appId: string, url?: string): Promise<PodBrowserTab>;
  /** Navigate an app's tab (defaults to its active/main tab) back to its configured home URL. */
  revertWebAppTab(appId: string, tabId?: number): Promise<void>;
  /** Show Helm's chat: the oldest thread waiting on the owner, else the main thread. */
  openChat(): void;
  openWebAppModal(state?: WebAppModalState): void;
  refreshBrowserState(): Promise<void>;
  upsertWebApp(input: WebAppUpsertInput): Promise<WebApp>;
  deleteWebApp(id: string): Promise<void>;
  openBrowserTab(input?: BrowserTabOpenInput & Pick<DesktopTabOpenInput, "newTab" | "homeUrl">): Promise<PodBrowserTab>;
  closeBrowserTab(tabId: number): Promise<void>;
  updateBrowserTab(input: BrowserTabUpdateInput): Promise<PodBrowserTab>;
  navigateBrowserTab(input: DesktopTabNavigateInput): Promise<PodBrowserTab>;
  /** Live `meta` frame from the browser stream. */
  receiveBrowserTab(tab: PodBrowserTab): void;
  /** `closed` frame from the browser stream. */
  dropBrowserTab(tabId: number): void;
  /**
   * Helm Desktop's native browser (Electron `WebContentsView` tabs). When set, tab CRUD goes
   * straight to it, while Web Apps still sync through the pod. Undefined in a plain browser.
   */
  nativeBrowser?: DesktopBrowserApi;
  /** Use a native browser runtime (Electron at startup; fakes in tests) and mirror its tab events. */
  bindNativeBrowser(api: DesktopBrowserApi | undefined): void;
  /** Open modals / palettes. While > 0, native tab views hide so they never cover the overlay. */
  overlayModalCount: number;
  pushOverlayModal(): void;
  popOverlayModal(): void;
  /** Floating context menus / popovers that need the freeze-frame backdrop above live native views. */
  floatingOverlayCount: number;
  pushFloatingOverlay(): void;
  popFloatingOverlay(): void;
  /** Whole-app navigation stack (see `lib/nav-history.ts`). In-memory only. */
  navHistory: NavHistory;
  /**
   * App-stack Back: the previous place in Helm (view, Web App, Browser tab, task, thread, Settings page).
   * Never touches a tab's own page history. Returns whether anything moved.
   */
  goBack(): boolean;
  /** App-stack Forward (never a tab's page history). */
  goForward(): boolean;
  /**
   * Tab-local Back / Forward: the Chromium page history of the Browser / Web App tab on screen. A no-op (false)
   * when no page is on screen or it has no page history left — it never falls out to the app stack.
   */
  goTabHistory(direction: NavDirection): boolean;
  /** Jump straight to a recorded location (⌘P "Recently visited"); recorded as a new step like any navigation. */
  openNavLocation(location: NavLocation): void;
}

let client: HelmClient | undefined;
let unbindNativeBrowser: (() => void) | undefined;
let probeTimer: ReturnType<typeof setTimeout> | undefined;
let missingTimer: ReturnType<typeof setTimeout> | undefined;
let connection: AbortController | undefined;
let epoch = 0;
let retryProbe: (() => void) | undefined;
/** Set while Back / Forward restores a location, so the restore itself is not recorded as a new step. */
let restoringNav = false;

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
 * Add fetched runs. A finished run never changes back, and live ones are kept current by events, so a reply that was
 * overtaken by an event on its way here must not bring an older state back.
 */
export function mergeRuns(current: AgentRun[], fetched: readonly AgentRun[]): AgentRun[] {
  const merged = new Map(current.map((run) => [run.id, run]));
  for (const run of fetched) if (isTerminalRunStatus(run.status) || !merged.has(run.id)) merged.set(run.id, run);
  return [...merged.values()];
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
 * The runs a live view starts from: every active one (Board, sidebar and run bars read only those) and the newest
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

type SnapshotOptions = { syncWebApps?: boolean; lightweight?: boolean; allRuns?: boolean; knownRuns?: readonly AgentRun[] };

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
  quiet: "Quiet Time", rules: "routing rules", connectors: "connectors", mcpServers: "MCP servers",
};
export type EssentialPart = keyof typeof essentialParts;
export const partNames = (parts: readonly EssentialPart[]) =>
  new Intl.ListFormat("en").format(parts.map((part) => essentialParts[part]));

/** Load `only` these parts, or all of them. Parts that fail are left out; the essential ones are named in `missing`. */
export async function snapshotParts(
  source: SnapshotTransport, signal: AbortSignal, native?: DesktopBrowserApi, opts: SnapshotOptions = {}, only?: readonly EssentialPart[],
): Promise<{ data: Partial<Snapshot>; missing: EssentialPart[] }> {
  const rpc = repeatDropped(source, signal);
  const call = <M extends RpcMethod>(method: M, params: RpcInput<M>) => rpc.call(method, params, signal);
  // Browser / Web App pop-out windows need only these two.
  const shell = {
    webApps: async () => {
      const { apps } = await rpc.callSystem("browser.apps.list", {}, signal);
      // Only the main window syncs Web Apps into the main process (pop-outs pass `syncWebApps: false`).
      if (opts.syncWebApps !== false) native?.setWebApps?.(apps);
      return { webApps: apps };
    },
    // Helm Desktop: tabs are native WebContentsViews; Web Apps still sync through the pod.
    browserTabs: async () => browserFields(await (native ? nativeTabsList(native) : podTabsList(rpc, signal))),
  };
  const loaders: Partial<Record<keyof Snapshot, () => Promise<Partial<Snapshot>>>> = opts.lightweight ? shell : {
    ...shell,
    projects: async () => ({ projects: (await call("projects.list", { includeArchived: true })).projects }),
    threads: async () => ({ threads: await allPages((cursor) => call("threads.list", { cursor, limit: 500, includeQuestions: true })) }),
    runs: async () => ({ runs: await (opts.allRuns ? everyRun(rpc, signal) : liveRuns(rpc, signal, opts.knownRuns ?? [])) }),
    quiet: async () => ({ quiet: (await call("quietTime.get", {})).config }),
    rules: async () => ({ rules: (await call("routing.rules.list", {})).rules }),
    connectors: async () => ({ connectors: (await call("connectors.list", {})).connectors }),
    mcpServers: async () => ({ mcpServers: (await rpc.callSystem("mcp.servers.list", {}, signal)).servers }),
    matters: async () => ({ matters: (await call("memory.matters.list", { limit: 200, includeArchived: false })).items }),
    secretRequests: async () => {
      const { items } = await rpc.callSystem("secrets.requests.list", { status: ["pending"] }, signal);
      return { secretRequests: items.filter((item) => item.status === "pending") };
    },
    // These may fail quietly: status that events or their own page bring up to date, or a log of recent activity.
    pods: async () => {
      const res = await call("mesh.pods.list", {});
      return { pods: res.pods, podNames: res.podNames ?? {} };
    },
    events: async () => ({ events: (await call("events.list", { limit: 50 })).items }),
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
  source: SnapshotTransport, signal: AbortSignal, native?: DesktopBrowserApi, opts: SnapshotOptions = {},
): Promise<{ data: Partial<Snapshot> & Pick<Snapshot, "tasks" | "roles" | "defaultRoleId">; missing: EssentialPart[] }> {
  const rpc = repeatDropped(source, signal);
  const [tasks, { roles, defaultRoleId }, { data, missing }] = await Promise.all([
    opts.lightweight ? [] : allPages((cursor) => rpc.call("tasks.list", { status: [...activeStatuses], cursor, limit: 500 }, signal)),
    rpc.call("agents.list", {}, signal),
    snapshotParts(source, signal, native, opts),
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

/** Only alert once, at the originating conversation. Never toast internal progress. */
export function chatNotice(state: HelmState, run: AgentRun): string | undefined {
  const previous = state.runs.find(item => item.id === run.id);
  if (previous && isTerminalRunStatus(previous.status)) return;
  const thread = state.threads.find(t => t.id === run.threadId);
  if (thread?.handoff || run.triggerEventId || run.status === "cancelled") return;
  if (run.status === "failed") return isBrowserTab() && state.threadId !== run.threadId ? undefined : failedRunNotice(run);
  if (!previous || run.status !== "completed" || !thread || state.threads.some(t => t.handoff?.originRunId === run.id)) return;
  return completionNotice(state, thread, run);
}

function completionNotice(state: HelmState, thread: Thread, run: AgentRun) {
  // Every open chat tab would show it, and the browser's sidebar already marks the chat.
  if (isBrowserTab()) return;
  const viewingMain = !state.threadId && thread.kind === "role_main";
  if (state.section === "agents" && (state.threadId === thread.id || viewingMain) ||
      state.section === "board" && thread.taskId && state.taskId === thread.taskId) return;
  const request = state.messages[thread.id]?.findLast(m => m.authorType !== "agent");
  if (request?.authorType !== "owner" || run.triggerEventId) return;
  try { if (isQuietTime(state.quiet)) return; } catch { return; }
  return thread.kind === "role_main" ? "Your reply is ready in Chat" : `Reply ready · ${thread.title || "Chat"}`;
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

function handoffNotice(state: HelmState, answered: NonNullable<ReturnType<typeof handoffAnswered>>) {
  const origin = state.runs.find((run) => run.id === answered.originRunId);
  if (!origin || origin.triggerEventId || isBrowserTab() && state.threadId !== answered.parent.id) return;
  return answered.run.status === "failed" ? "Background work needs attention in Chat" : completionNotice(state, answered.parent, origin);
}

export function applyEvent(state: HelmStore, event: HelmStreamEvent): Partial<HelmStore> {
  // Browser / Web App pop-out shells stay lightweight and skip daemon event accumulation while the Agent Drawer is closed.
  if (isBrowserPopoutTarget(state.popoutTarget)) return {};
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
      const activeSplit = activeSplitGroupOf(state);
      const visibleInSplit = Boolean(
        activeSplit && ((activeSplit.left.kind === "chat" && activeSplit.left.threadId === id)
          || (activeSplit.right.kind === "chat" && activeSplit.right.threadId === id)),
      );
      const viewing = (state.section === "agents" && state.threadId === id && !state.chatDraft) || visibleInSplit;
      if (viewing) return { threads };

      const openChatTabs = state.openChatTabs.includes(id)
        ? state.openChatTabs.filter((item) => item !== id)
        : state.openChatTabs;
      if (openChatTabs !== state.openChatTabs) writeOpenChatTabs(openChatTabs);

      const { groups: splitGroups, dissolved } = removePaneFromSplits(state.splitGroups, `chat:${id}`);
      if (dissolved.length) writeSplitGroups(splitGroups);

      let sidebarWorkOrder = removeWorkKey(state.sidebarWorkOrder, `chat:${id}`);
      for (const item of dissolved) {
        const splitKey: SidebarWorkItemKey = `split:${item.group.id}`;
        const survivorKey: SidebarWorkItemKey | undefined =
          item.survivor.kind === "tab" ? `tab:${item.survivor.tabId}`
            : item.survivor.kind === "chat" ? `chat:${item.survivor.threadId}`
              : item.survivor.kind === "draft" && item.survivor.draftId === MAIN_CHAT_DRAFT_ID ? "draft"
                : undefined;
        if (sidebarWorkOrder.includes(splitKey)) {
          sidebarWorkOrder = survivorKey ? replaceWorkKey(sidebarWorkOrder, splitKey, [survivorKey]) : removeWorkKey(sidebarWorkOrder, splitKey);
        }
      }
      if (sidebarWorkOrder !== state.sidebarWorkOrder) writeSidebarWorkOrder(sidebarWorkOrder);

      return {
        threads,
        ...(openChatTabs !== state.openChatTabs && { openChatTabs }),
        ...(dissolved.length > 0 && { splitGroups }),
        ...(sidebarWorkOrder !== state.sidebarWorkOrder && { sidebarWorkOrder }),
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
    case "message.created": {
      const { id, threadId } = event.message;
      const streaming = { ...state.streaming };
      delete streaming[id];
      const answered = handoffAnswered(state, event.message);
      const notice = answered && handoffNotice(state, answered);
      return {
        ...(notice && { notices: [...state.notices.slice(-2), notice], noticeActions: [...(state.noticeActions ?? []).slice(-2), undefined] }),
        streaming: withoutPersistedTools(streaming, event.message),
        messages: withCachedMessages(state.messages, threadId, upsert(state.messages[threadId] ?? [], event.message), state.threadId),
      };
    }
    case "message.delta": {
      if (state.messages[event.threadId]?.some((item) => item.id === event.messageId)) return {};
      const { cut, ...current } = state.streaming[event.messageId] ?? emptyStream(event.threadId, event.runId);
      return { streaming: { ...state.streaming, [event.messageId]: appendStreamText(current, cut ? ` […] ${event.delta}` : event.delta) } };
    }
    case "message.live": {
      const streaming = event.messages.map((item) => [item.messageId, liveStream(state, item)] as const).filter(([, item]) => item.segments.length);
      return streaming.length || Object.keys(state.streaming).length ? { streaming: Object.fromEntries(streaming) } : {};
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
      // A run that ended without finalizing its reply (cancelled mid-tool-call) must not leave a live row behind.
      const orphaned = isTerminalRunStatus(run.status) && Object.values(state.streaming).some((item) => item.runId === run.id);
      return {
        runs: upsert(state.runs, run),
        ...(orphaned && { streaming: Object.fromEntries(Object.entries(state.streaming).filter(([, item]) => item.runId !== run.id)) }),
      };
    }
    case "run.finished": {
      const { run } = event;
      const notice = chatNotice(state, run);
      return {
        runs: upsert(state.runs, run),
        streaming: Object.fromEntries(Object.entries(state.streaming).filter(([, item]) => item.runId !== run.id)),
        ...(notice && { notices: [...state.notices.slice(-2), notice], noticeActions: [...(state.noticeActions ?? []).slice(-2), undefined] }),
      };
    }
    // Retired click-to-approve chrome: older pods may still emit these; nothing renders them.
    case "decision.requested":
    case "decision.resolved":
    case "allowance.changed":
      return {};
    case "habit.updated":
      return { habits: upsert(state.habits, event.habit) };
    case "habit.deleted":
      return { habits: state.habits.filter((habit) => habit.id !== event.habitId) };
    case "memory.fact.added":
    case "memory.block.updated":
      return {};
    case "memory.matter.updated":
      return { matters: upsert(state.matters, event.matter) };
    case "event.received":
      return { events: upsert(state.events, event.event).slice(0, 100) };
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
    case "system.update.client_command":
    // For Helm's browser plugin.
    case "desktop.show_chat":
    case "desktop.show_page":
    case "heartbeat":
      return {};
  }
}

/**
 * Debounced ⌘1–9 `"item"` lock (see `NavScopeLockScheduler`). Commits only while the jump's lock is still pending
 * and a Web App / Browser / Chat is on screen; any navigation in between cancels it.
 */
export const navScopeLock = new NavScopeLockScheduler({
  commit: () => {
    const state = useHelmStore.getState();
    if (!state.navScopeLockPending) return;
    useHelmStore.setState({
      navScopeLockPending: false,
      ...(isScopedSection(state.section) && { navScope: "item" as const }),
    });
  },
});

/** Sections whose ⌘1–9 can lock onto their own targets: Web App / Browser tabs, Chat's main + nested chats. */
const isScopedSection = (section: string) => section === "browser" || section === "app" || section === "agents";

/** Store patch for a deliberate scope change (click, ⌘Esc, section change): cancels the pending debounced lock. */
const settleNavScope = (navScope: NavScope) => {
  navScopeLock.cancel();
  return { navScope, navScopeLockPending: false };
};

export const useHelmStore = create<HelmStore>()((set, get) => {
  const popoutTarget = initialPopoutTarget();
  /** App-wide singletons (pod bridge, Web App sync, local pod, client self-update) run in the main window only. */
  const isMainWindow = () => !get().popoutTarget;
  const showTab = (target: HelmPlace) => {
    void openPlaceTab(target).then((shown) => { if (!shown) get().notify("Your browser blocked the new tab. Allow pop-ups for Helm."); });
    return true;
  };
  /** A browser tab shows one place. Going to another one opens that place's tab: true when it did, and this page stays as it is. */
  const leave = (target: HelmPlace): boolean => {
    const { popoutTarget: shown, chatHistoryOpen } = get();
    if (!isBrowserTab() || shown?.kind !== "section" || (shown.section === placeSection(target) && !chatHistoryOpen)) return false;
    return showTab(target);
  };
  /** Sync the configured Web Apps into the main process (link routing, preloading, tray): main window only. */
  const syncNativeWebApps = (native: DesktopBrowserApi | undefined, apps: readonly WebApp[]) => {
    if (isMainWindow()) native?.setWebApps?.(apps);
  };
  /**
   * Main process → shell: show a section (a Browser tab, Settings pages, or a section docked back from its pop-out).
   * A pop-out only follows Browser tab routes in its own Browser window; it never switches away from its target.
   */
  const openDesktopSection = (target: DesktopOpenSectionTarget) => {
    const popout = get().popoutTarget;
    if (popout) {
      if (popout.kind === "section" && popout.section === "browser" && target.section === "browser") get().openBrowser(target.tabId);
      else if (popout.kind === "section" && popout.section === "settings") {
        if (target.section === "settings-browser") get().openSettings("browser");
        else if (target.section === "settings-permissions") get().openSettings("permissions");
      }
      return;
    }
    if (target.section === "settings-browser") get().openSettings("browser");
    else if (target.section === "settings-permissions") get().openSettings("permissions");
    else if (target.section === "memory") get().openSettings("memory");
    else if (target.section === "browser") get().openBrowser(target.tabId);
    else if (target.section === "settings") get().openSettings();
    else if (target.section === "apps") get().openApps();
    else get().navigate(target.section);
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
    const { session, popoutTarget } = get();
    if (isBrowserPopoutTarget(popoutTarget)) return;
    await loadRuns([answered.originRunId]);
    const notice = session === get().session && handoffNotice(get(), answered);
    if (notice) get().notify(notice);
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
    set({ podConfig: config, podMode: config.mode });
    if (JSON.stringify(before) === JSON.stringify(config)) return;
    void savePodConfig(config).catch((error) => get().notify(`Could not save the pod list: ${errorText(error)}`));
  };
  const recordProbes = (probes: PodProbe[]) => set((state) => ({
    podProbes: { ...state.podProbes, ...Object.fromEntries(probes.map((probe) => [probe.baseUrl, probe])) },
    podLatencies: { ...state.podLatencies, ...Object.fromEntries(probes.flatMap((probe) => probe.ok && probe.latencyMs !== undefined ? [[probe.baseUrl, probe.latencyMs]] : [])) },
  }));
  /** Start (`ensure`) or force-restart helmd on this computer, then connect once it answers. */
  const bootLocalPod = async (action: "ensure" | "forceRestart"): Promise<LocalPodStatus | null> => {
    const runtime = get().localPodRuntime;
    if (!isMainWindow() || !runtime.available() || get().startingLocalPod) return get().localPod;
    set({ startingLocalPod: true });
    const verb = action === "forceRestart" ? "restart" : "start";
    try {
      const localPod = await runtime[action]();
      set({ localPod });
      if (!localPod.running) {
        get().notify(`Could not ${verb} Helm on this computer${localPod.error ? `: ${localPod.error.split("\n")[0]}` : "."}`);
        return localPod;
      }
      const { mode, origin, podMode, podConfig } = get();
      const pinnedRemote = podMode === "pinned" && !!podConfig.pinnedUrl && !isLoopbackUrl(podConfig.pinnedUrl) && mode === "live";
      if (!pinnedRemote && !(mode === "live" && origin === LOCAL_POD_URL)) {
        get().connect(LOCAL_POD_URL, undefined, mode === "live" ? { notice: "Connected to this computer" } : undefined);
      }
      return localPod;
    } catch (error) {
      get().notify(`Could not ${verb} Helm on this computer: ${errorText(error)}`);
      return get().localPod;
    } finally {
      set({ startingLocalPod: false });
    }
  };
  const podName = (baseUrl: string, podId?: string) => {
    const { podConfig, pods } = get();
    return (podId && pods.find((pod) => pod.id === podId)?.name)
      || podConfig.pods.find((pod) => pod.baseUrl === baseUrl && pod.name)?.name
      || (podId && podConfig.pods.find((pod) => pod.podId === podId && pod.name)?.name)
      || (isLoopbackUrl(baseUrl) ? "Local pod" : hostOf(baseUrl));
  };

  /**
   * Auto mode: the connected pod stopped answering. Probe every other known
   * pod and move to the fastest healthy one, with a short notice. Only pods in
   * the shared config are candidates (helmd records its own loopback URL there).
   */
  let failingOver = false;
  const failover = async (from: string, current: number): Promise<boolean> => {
    const { podMode, podConfig } = get();
    // A page that belongs to one pod waits for it instead.
    if (podMode !== "auto" || failingOver || isBrowserTab() || backgroundOrigin()) return false;
    const urls = podConfig.pods.map((pod) => pod.baseUrl).filter((url) => url !== from);
    if (!urls.length) return false;
    failingOver = true;
    try {
      const probes = await probeUntilFastest(urls, { onProbe: (probe) => recordProbes([probe]) });
      if (epoch !== current) return false;
      const best = selectFastest(probes);
      if (!best) return false;
      get().connect(best.baseUrl, undefined, { notice: `Connected to ${podName(best.baseUrl, best.podId)} · ${latencyText(best.latencyMs)}` });
      return true;
    } finally {
      failingOver = false;
    }
  };

  /** Show a history location again with the same actions a click would use (focus follows the tab views). */
  const restoreNavLocation = (target: NavLocation) => {
    const state = get();
    switch (target.section) {
      case "app":
        if (target.appId) state.openWebApp(target.appId, target.tabId);
        return;
      case "browser":
        state.openBrowser(target.browserTabId);
        if (target.browserTabId !== undefined) void state.updateBrowserTab({ tabId: target.browserTabId, active: true }).catch(() => {});
        return;
      case "board":
        // History is exact: a Board entry without a task lands on the closed Board.
        state.navigate("board");
        get().openTask(target.taskId as TaskId | undefined);
        return;
      case "agents": {
        const id = target.threadId as ThreadId | undefined;
        set((current) => {
          const thread = id ? current.threads.find((item) => item.id === id) : undefined;
          const shouldAdd = !!id && !thread?.handoff && thread?.kind !== "system_internal" && !current.openChatTabs.includes(id);
          const openChatTabs = shouldAdd ? addOpenChatTab(current.openChatTabs, id) : current.openChatTabs;
          if (shouldAdd) writeOpenChatTabs(openChatTabs);
          const sidebarWorkOrder = shouldAdd && id ? computePrependWorkOrder(current, `chat:${id}`) : current.sidebarWorkOrder;
          return {
            section: "agents", threadId: id,
            messageId: undefined,
            chatDraft: false,
            openChatTabs,
            sidebarWorkOrder,
          };
        });
        return;
      }
      case "settings":
        state.openSettings(target.settingsTab as SettingsTab | undefined);
        return;
      case "memory":
        state.openSettings("memory");
        return;
      case "apps":
        state.openApps();
        return;
      default:
        state.navigate(target.section);
    }
  };
  /** One step through the app stack only (pages keep their own history). */
  const runNavStep = (direction: NavDirection): boolean => {
    const state = get();
    const step = stepNavHistory(state.navHistory, direction, navWorld(state), locationOf(state));
    if (!step.target) {
      if (step.history !== state.navHistory) set({ navHistory: step.history });
      return false;
    }
    restoringNav = true;
    try {
      set({ navHistory: step.history });
      restoreNavLocation(step.target);
    } finally {
      restoringNav = false;
    }
    // Record where the step really landed (e.g. the Web App's current sub-tab).
    set((current) => ({ navHistory: replaceCurrentLocation(current.navHistory, locationOf(current)) }));
    return true;
  };

  /**
   * Tabs closed on screen while the browser is still closing them. Snapshots taken before a close went through
   * still list its tab, so ids stay here until every overlapping close has settled.
   */
  let tabCloses = { ids: new Set<number>(), pending: 0 };
  const openTabs = (tabs: PodBrowserTab[]) => tabCloses.ids.size ? tabs.filter((tab) => !tabCloses.ids.has(tab.tabId)) : tabs;

  const pinnedSetsOf = (state: Pick<HelmState, "pinnedPlaces" | "webApps" | "projects" | "sidebarOrder" | "threads">) => {
    const slots = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
    const pinnedProjectIds = new Set(slots.filter((k): k is `project:${string}` => !!k && k.startsWith("project:")).map((k) => k.slice(8)));
    const pinnedChatIds = new Set(slots.filter((k): k is `chat:${ThreadId}` => !!k && k.startsWith("chat:")).map((k) => k.slice(5)));
    return { slots, pinnedProjectIds, pinnedChatIds };
  };

  /** Materialize current unified order and insert a newly opened/created key right after leading pinned tabs. */
  const computePrependWorkOrder = (state: HelmState, key: SidebarWorkItemKey): SidebarWorkItemKey[] => {
    const { pinnedProjectIds, pinnedChatIds } = pinnedSetsOf(state);
    const currentKeys: SidebarWorkItemKey[] = resolveSidebarWorkItems({
      browserTabs: state.browserTabs,
      webApps: state.webApps,
      threads: state.threads,
      openChatTabs: state.openChatTabs,
      threadId: state.threadId,
      chatDraft: state.chatDraft,
      runs: state.runs,
      secretRequests: state.secretRequests,
      attachedChats: state.attachedChats,
      splitGroups: state.splitGroups,
      sidebarWorkOrder: state.sidebarWorkOrder,
      pinnedProjectIds,
      pinnedChatIds,
    }).items.map(sidebarWorkItemKey).filter((k) => k !== "draft");
    if (currentKeys.includes(key)) return state.sidebarWorkOrder;
    const pinnedKeys = new Set<SidebarWorkItemKey>(
      state.browserTabs.filter((t) => !t.appId && t.pinned).map((t): SidebarWorkItemKey => `tab:${t.tabId}`),
    );
    const next = insertWorkKeyNearTop(currentKeys, key, pinnedKeys);
    writeSidebarWorkOrder(next);
    return next;
  };

  return {
    ...emptySnapshot(),
    podMode: readCachedPodConfig().mode, podConfig: readCachedPodConfig(), podLatencies: {}, podProbes: {}, findingPod: false,
    localPod: null, startingLocalPod: false, localPodAutoStart: readLocalPodAutoStart(), localPodRuntime: desktopLocalPod,
    origin: readDaemonUrl(), mode: "idle", probing: false, hasToken: false, session: 0, streamOnline: false, notLoaded: [], section: "board",
    popoutTarget, ...popoutView(popoutTarget),
    breadcrumbs: {}, messages: {}, messageCursors: {}, runCursors: {}, toolDetails: {}, streaming: {}, history: { shipped: undefined, archived: undefined }, counts: {}, notices: [], noticeActions: [], settingsTab: "general", appsMode: "apps",
    chatListFilter: "active", chatListNonce: 0, chatDraft: false,
    openChatTabs: readOpenChatTabs(), browserTabLastUsed: {},
    overlayModalCount: 0, floatingOverlayCount: 0, nativeBrowser: undefined,
    sidebarOrder: readSidebarOrder(),
    setSidebarOrder: (sidebarOrder) => { writeSidebarOrder(sidebarOrder); set({ sidebarOrder }); },
    sidebarWorkOrder: readSidebarWorkOrder(),
    sidebarWorkFilter: "all",
    setSidebarWorkFilter: (sidebarWorkFilter) => set({ sidebarWorkFilter }),
    reorderSidebarWork: (fromKey, insertIndex) => {
      const state = get();
      const { pinnedProjectIds, pinnedChatIds } = pinnedSetsOf(state);
      const { items, visibleRows } = resolveSidebarWorkItems({
        browserTabs: state.browserTabs,
        webApps: state.webApps,
        threads: state.threads,
        openChatTabs: state.openChatTabs,
        threadId: state.threadId,
        chatDraft: state.chatDraft,
        runs: state.runs,
        secretRequests: state.secretRequests,
        attachedChats: state.attachedChats,
        splitGroups: state.splitGroups,
        sidebarWorkOrder: state.sidebarWorkOrder,
        pinnedProjectIds,
        pinnedChatIds,
      }, { filter: state.sidebarWorkFilter });
      const fullKeys = items.map(sidebarWorkItemKey);
      const filteredKeys = visibleRows.map(sidebarWorkItemKey);
      const nextOrder = reorderSidebarWorkKeys(fullKeys, filteredKeys, fromKey, insertIndex);
      writeSidebarWorkOrder(nextOrder);
      set({ sidebarWorkOrder: nextOrder });
    },
    moveSidebarWorkToTop: (key) => {
      const state = get();
      const { pinnedProjectIds, pinnedChatIds } = pinnedSetsOf(state);
      const { items } = resolveSidebarWorkItems({
        browserTabs: state.browserTabs,
        webApps: state.webApps,
        threads: state.threads,
        openChatTabs: state.openChatTabs,
        threadId: state.threadId,
        chatDraft: state.chatDraft,
        runs: state.runs,
        secretRequests: state.secretRequests,
        attachedChats: state.attachedChats,
        splitGroups: state.splitGroups,
        sidebarWorkOrder: state.sidebarWorkOrder,
        pinnedProjectIds,
        pinnedChatIds,
      });
      const fullKeys = items.map(sidebarWorkItemKey);
      const nextOrder = [key, ...fullKeys.filter((item) => item !== key)];
      writeSidebarWorkOrder(nextOrder);
      set({ sidebarWorkOrder: nextOrder });
    },
    prependNewSidebarWork: (key) => set((state) => {
      const sidebarWorkOrder = computePrependWorkOrder(state, key);
      return sidebarWorkOrder === state.sidebarWorkOrder ? {} : { sidebarWorkOrder };
    }),
    navShortcuts: readNavShortcuts(),
    setNavShortcut: (target, accelerator) => set((state) => {
      const isMac = desktopPlatform() === "mac" || (desktopPlatform() === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
      const next = assignNavShortcut(state.navShortcuts, target, accelerator, isMac);
      writeNavShortcuts(next);
      return { navShortcuts: next };
    }),
    clearNavShortcut: (target) => set((state) => {
      if (!(target in state.navShortcuts)) return state;
      const next = { ...state.navShortcuts };
      delete next[target];
      writeNavShortcuts(next);
      return { navShortcuts: next };
    }),
    resetNavShortcuts: () => {
      writeNavShortcuts({});
      set({ navShortcuts: {} });
    },
    navShortcutModal: undefined,
    openNavShortcutModal: (navShortcutModal) => set({ navShortcutModal }),
    navScope: "item",
    navScopeLockPending: false,
    navModHeld: false,
    ctrlModHeld: false,
    setCtrlModHeld: (held) => {
      if (get().ctrlModHeld !== held) set({ ctrlModHeld: held });
    },
    pinnedPlaces: readPinnedPlaces(),
    pinPlace: (key, preferredSlot) => {
      const state = get();
      const resolved = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
      const { next, slot } = pinPlaceToSlot(state.pinnedPlaces, resolved, key, preferredSlot);
      writePinnedPlaces(next);
      set({ pinnedPlaces: next });
      return slot;
    },
    pinTabToTopBar: async (tabId, preferredSlot) => {
      const state = get();
      const tab = state.browserTabs.find((item) => item.tabId === tabId && !item.appId);
      if (!tab) return undefined;
      const suggestion = suggestWebAppFromTab(tab);
      if (!suggestion) {
        state.notify("Open a webpage first to pin it to the top bar");
        return undefined;
      }

      // If an existing Web App already owns this URL and is unpinned, re-pin and adopt this live tab cleanly.
      const matched = matchWebAppForUrl(suggestion.url, state.webApps);
      const existingApp = matched ? state.webApps.find((a) => a.id === matched.appId) : undefined;
      const resolvedBefore = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
      const existingUnpinned = existingApp && !resolvedBefore.includes(`app:${existingApp.id}`);

      const app = existingUnpinned
        ? existingApp
        : await get().upsertWebApp({
          name: suggestion.name,
          url: suggestion.url,
          icon: suggestion.icon,
          preloadOnStart: suggestion.preloadOnStart,
          silentNotifications: suggestion.silentNotifications,
        });

      get().pinPlace(`app:${app.id}`, preferredSlot);

      // Remove this tab from any sidebar work order or split group before adopting it into the Web App.
      const tabWorkKey: SidebarWorkItemKey = `tab:${tabId}`;
      set((current) => {
        const splitRes = removePaneFromSplits(current.splitGroups, tabWorkKey);
        const sidebarWorkOrder = removeWorkKey(current.sidebarWorkOrder, tabWorkKey);
        if (splitRes.dissolved.length) writeSplitGroups(splitRes.groups);
        if (sidebarWorkOrder !== current.sidebarWorkOrder) writeSidebarWorkOrder(sidebarWorkOrder);
        return {
          ...(splitRes.dissolved.length ? { splitGroups: splitRes.groups } : {}),
          ...(sidebarWorkOrder !== current.sidebarWorkOrder ? { sidebarWorkOrder } : {}),
        };
      });

      const native = get().nativeBrowser;
      if (native) {
        // Adopt the live Chromium WebContentsView in-place (zero reload, zero lost compose/scroll state!).
        const { tabs } = await native.updateTab({ tabId, appId: app.id, homeUrl: app.url, active: true });
        set((current) => ({
          browserTabs: openTabs(tabs),
          activeAppTabs: { ...current.activeAppTabs, [app.id]: tabId },
        }));
        get().openWebApp(app.id, tabId);
      } else {
        await get().closeBrowserTab(tabId).catch(() => {});
        get().openWebApp(app.id);
      }

      get().notify(`Pinned ${app.name} to top bar`, {
        label: "Edit",
        onClick: () => {
          get().openWebAppModal({ id: app.id });
          get().dismissNotice();
        },
      });
      return app;
    },
    unpinPlace: (key, label) => {
      const state = get();
      const resolved = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
      const { next, freedSlot, preservedRightSlots } = unpinPlaceState(state.pinnedPlaces, resolved, key);
      if (freedSlot === null) return;
      writePinnedPlaces(next);
      // When unpinning a chat from the top bar, restore it into openChatTabs so it moves back to the left sidebar smoothly.
      if (key.startsWith("chat:")) {
        const threadId = key.slice(5) as ThreadId;
        const openChatTabs = addOpenChatTab(state.openChatTabs, threadId);
        writeOpenChatTabs(openChatTabs);
        set({ pinnedPlaces: next, openChatTabs });
      } else {
        set({ pinnedPlaces: next });
      }
      const mac = desktopPlatform() === "mac" || (desktopPlatform() === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
      const text = formatUnpinNotice(label ?? "Place", preservedRightSlots, mac ? "⌘" : "Ctrl");
      get().notify(text, {
        label: "Undo",
        onClick: () => {
          get().pinPlace(key, freedSlot);
          get().dismissNotice();
        },
      });
    },
    swapPlaces: (fromSlot, toSlot) => {
      const state = get();
      const resolved = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
      const next = swapPlaceSlots(state.pinnedPlaces, resolved, fromSlot, toSlot);
      writePinnedPlaces(next);
      set({ pinnedPlaces: next });
    },
    movePlace: (fromSlot, insertIndex) => {
      const state = get();
      const resolved = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
      const next = movePlaceSlot(state.pinnedPlaces, resolved, fromSlot, insertIndex);
      writePinnedPlaces(next);
      set({ pinnedPlaces: next });
    },
    allPlacesOpen: false,
    allPlacesTargetSlot: undefined,
    openAllPlaces: (targetSlot) => set({ allPlacesOpen: true, allPlacesTargetSlot: targetSlot, sidebarDrawerOpen: false, chatHistoryOpen: false }),
    closeAllPlaces: () => set({ allPlacesOpen: false, allPlacesTargetSlot: undefined }),
    toggleAllPlaces: () => set((state) => state.allPlacesOpen
      ? { allPlacesOpen: false, allPlacesTargetSlot: undefined }
      : { allPlacesOpen: true, allPlacesTargetSlot: undefined, sidebarDrawerOpen: false, chatHistoryOpen: false }),
    sidebarDrawerOpen: false,
    setSidebarDrawerOpen: (open) => set(open ? { sidebarDrawerOpen: true, allPlacesOpen: false, allPlacesTargetSlot: undefined } : { sidebarDrawerOpen: false }),
    toggleSidebarDrawer: () => set((state) => state.sidebarDrawerOpen
      ? { sidebarDrawerOpen: false }
      : { sidebarDrawerOpen: true, allPlacesOpen: false, allPlacesTargetSlot: undefined }),
    sidebarAutoHiddenForAsk: false,
    setSidebarAutoHiddenForAsk: (hidden) => {
      if (get().sidebarAutoHiddenForAsk !== hidden) set({ sidebarAutoHiddenForAsk: hidden });
    },
    chatHistoryOpen: false,
    setChatHistoryOpen: (open) => set(open ? { chatHistoryOpen: true, allPlacesOpen: false, allPlacesTargetSlot: undefined, sidebarDrawerOpen: false } : { chatHistoryOpen: false }),
    toggleChatHistory: () => set((state) => state.chatHistoryOpen
      ? { chatHistoryOpen: false }
      : { chatHistoryOpen: true, allPlacesOpen: false, allPlacesTargetSlot: undefined, sidebarDrawerOpen: false }),
    askDraftTargetKey: undefined,
    openAskPaneForTarget: (targetKey) => {
      const state = get();
      if (state.attachedChats[targetKey]) {
        state.setAttachedPaneOpen(targetKey, true);
        set({ askDraftTargetKey: undefined });
      } else {
        set({ askDraftTargetKey: targetKey });
      }
    },
    closeAskPaneForTarget: (targetKey) => {
      const state = get();
      if (state.attachedChats[targetKey]) state.setAttachedPaneOpen(targetKey, false);
      if (state.askDraftTargetKey === targetKey) set({ askDraftTargetKey: undefined });
    },
    attachedChats: readAttachedChats(),
    splitGroups: readSplitGroups(),
    splitWith: (left, right, opts) => {
      const state = get();
      const { groups, group, displaced } = createOrUpdateSplit(state.splitGroups, left, right, opts);
      if (!group) return undefined;
      writeSplitGroups(groups);

      const sidebarKeyForPane = (pane: SplitPaneTarget): SidebarWorkItemKey | undefined => {
        if (pane.kind === "tab") return `tab:${pane.tabId}`;
        if (pane.kind === "chat") return `chat:${pane.threadId}`;
        if (pane.kind === "draft" && pane.draftId === MAIN_CHAT_DRAFT_ID) return "draft";
        return undefined;
      };

      set((current) => {
        let openChatTabs = current.openChatTabs;
        for (const pane of [group.left, group.right, ...displaced]) {
          if (pane.kind === "chat" && !openChatTabs.includes(pane.threadId)) {
            openChatTabs = addOpenChatTab(openChatTabs, pane.threadId);
          }
        }
        if (openChatTabs !== current.openChatTabs) writeOpenChatTabs(openChatTabs);

        let sidebarWorkOrder = current.sidebarWorkOrder;
        if (isSidebarSplitGroup(group)) {
          const splitKey: SidebarWorkItemKey = `split:${group.id}`;
          const lk = sidebarKeyForPane(group.left);
          const rk = sidebarKeyForPane(group.right);
          // Seed from current resolved order if sidebarWorkOrder hasn't captured these items yet so position stays exact.
          const { pinnedProjectIds, pinnedChatIds } = pinnedSetsOf(current);
          const baseKeys = resolveSidebarWorkItems({
            browserTabs: current.browserTabs,
            webApps: current.webApps,
            threads: current.threads,
            openChatTabs,
            threadId: current.threadId,
            chatDraft: current.chatDraft,
            runs: current.runs,
            secretRequests: current.secretRequests,
            attachedChats: current.attachedChats,
            splitGroups: current.splitGroups,
            sidebarWorkOrder: current.sidebarWorkOrder,
            pinnedProjectIds,
            pinnedChatIds,
          }).items.map(sidebarWorkItemKey);
          const leftIdx = lk ? baseKeys.indexOf(lk) : -1;
          const rightIdx = rk ? baseKeys.indexOf(rk) : -1;
          const anchorKey = leftIdx >= 0 && (rightIdx < 0 || leftIdx <= rightIdx) ? lk : rightIdx >= 0 ? rk : undefined;
          if (anchorKey) {
            sidebarWorkOrder = replaceWorkKey(baseKeys, anchorKey, [splitKey]).filter((k) => k !== lk && k !== rk);
          } else {
            sidebarWorkOrder = insertWorkKeyNearTop(baseKeys, splitKey);
          }
          // Re-insert any displaced sidebar panes right after the split so nothing jumps to the bottom.
          for (const d of displaced) {
            const dk = sidebarKeyForPane(d);
            if (dk && !sidebarWorkOrder.includes(dk)) {
              sidebarWorkOrder = insertWorkKeyNearTop(sidebarWorkOrder, dk);
            }
          }
          writeSidebarWorkOrder(sidebarWorkOrder);
        } else {
          // Place-anchored split: restore any displaced standalone chat into sidebarWorkOrder.
          for (const d of displaced) {
            const dk = sidebarKeyForPane(d);
            if (dk && !sidebarWorkOrder.includes(dk)) {
              sidebarWorkOrder = computePrependWorkOrder({ ...current, openChatTabs, sidebarWorkOrder }, dk);
            }
          }
        }
        return { splitGroups: groups, openChatTabs, sidebarWorkOrder };
      });

      if (opts?.activate !== false) {
        get().activateSplitGroup(group.id, group.activeSide);
      }
      return group;
    },
    openInSplitView: (target) => {
      const state = get();
      if (state.popoutTarget) return undefined;
      const current = activeSplitTargetOf(state);
      // Right-clicking the currently active item, OR right-clicking any item from Board/Settings/Clips:
      // immediately open `target` beside the interactive Split Picker instead of failing silently!
      if (!current || splitPaneKey(current) === splitPaneKey(target)) {
        return state.openSplitPicker(target);
      }
      // If the user already has a Split Picker open beside `current`, fulfill it directly with `target`.
      const existing = findSplitForKey(state.splitGroups, splitPaneKey(current));
      if (existing) {
        if (existing.left.kind === "picker") return state.fulfillSplitPicker(existing.id, "left", target);
        if (existing.right.kind === "picker") return state.fulfillSplitPicker(existing.id, "right", target);
      }
      return state.splitWith(current, target, { activeSide: "right", activate: true });
    },
    openSplitPicker: (anchor) => {
      const state = get();
      if (state.popoutTarget) return undefined;
      const target = anchor ?? activeSplitTargetOf(state);
      if (!target) {
        state.notify("Split view works on browser tabs, chats, web apps, and Studio apps");
        return undefined;
      }
      const targetKey = splitPaneKey(target);
      const existing = findSplitForKey(state.splitGroups, targetKey);
      if (existing) {
        const side = splitSideOfKey(existing, targetKey);
        if (side) {
          const peerSide = otherSplitSide(side);
          if (existing[peerSide].kind === "picker") {
            state.closeSplitPane(existing.id, peerSide);
            return undefined;
          }
        }
        state.activateSplitGroup(existing.id);
        return existing;
      }
      return state.splitWith(target, { kind: "picker", pickerId: makeSplitPickerId() }, {
        ratio: 0.5,
        activeSide: "right",
        activate: true,
      });
    },
    fulfillSplitPicker: (groupId, side, chosen) => {
      const state = get();
      const { groups, group, displaced } = replaceSplitSide(state.splitGroups, groupId, side, chosen, { activeSide: side });
      if (!group) return undefined;
      writeSplitGroups(groups);
      const sidebarKeyForPane = (pane: SplitPaneTarget): SidebarWorkItemKey | undefined => {
        if (pane.kind === "tab") return `tab:${pane.tabId}`;
        if (pane.kind === "chat") return `chat:${pane.threadId}`;
        if (pane.kind === "draft" && pane.draftId === MAIN_CHAT_DRAFT_ID) return "draft";
        return undefined;
      };
      set((current) => {
        let openChatTabs = current.openChatTabs;
        for (const pane of [group.left, group.right, ...displaced]) {
          if (pane.kind === "chat" && !openChatTabs.includes(pane.threadId)) {
            openChatTabs = addOpenChatTab(openChatTabs, pane.threadId);
          }
        }
        if (openChatTabs !== current.openChatTabs) writeOpenChatTabs(openChatTabs);

        let sidebarWorkOrder = current.sidebarWorkOrder;
        const chosenKey = sidebarKeyForPane(chosen);
        const splitKey: SidebarWorkItemKey = `split:${group.id}`;
        if (isSidebarSplitGroup(group)) {
          // Drop the newly absorbed item's old standalone entry so the paired tile keeps its clean slot.
          if (chosenKey) sidebarWorkOrder = removeWorkKey(sidebarWorkOrder, chosenKey);
          for (const d of displaced) {
            const dk = sidebarKeyForPane(d);
            if (dk && !sidebarWorkOrder.includes(dk)) sidebarWorkOrder = insertWorkKeyNearTop(sidebarWorkOrder, dk);
          }
          writeSidebarWorkOrder(sidebarWorkOrder);
        } else {
          // Place-anchored split (`app` or `studio` + chosen): restore the anchor's sidebar slot if this picker had a `split:` entry.
          if (sidebarWorkOrder.includes(splitKey)) {
            const anchorKey = sidebarKeyForPane(group[otherSplitSide(side)]);
            sidebarWorkOrder = anchorKey
              ? replaceWorkKey(sidebarWorkOrder, splitKey, [anchorKey])
              : removeWorkKey(sidebarWorkOrder, splitKey);
            writeSidebarWorkOrder(sidebarWorkOrder);
          }
          for (const d of displaced) {
            const dk = sidebarKeyForPane(d);
            if (dk && !sidebarWorkOrder.includes(dk)) {
              sidebarWorkOrder = computePrependWorkOrder({ ...current, openChatTabs, sidebarWorkOrder }, dk);
            }
          }
        }
        return { splitGroups: groups, openChatTabs, sidebarWorkOrder };
      });
      get().activateSplitGroup(group.id, side);
      return group;
    },
    openAskSplitForTarget: (anchor) => {
      const state = get();
      if (state.popoutTarget) return undefined;
      const anchorKey = splitPaneKey(anchor);
      const existing = findSplitForKey(state.splitGroups, anchorKey);
      if (existing) {
        const anchorSide = splitSideOfKey(existing, anchorKey);
        if (anchorSide) {
          const peerSide = otherSplitSide(anchorSide);
          const peer = existing[peerSide];
          if (peer.kind === "draft") {
            state.closeSplitPane(existing.id, peerSide);
            return undefined;
          }
          if (peer.kind === "chat") {
            state.activateSplitGroup(existing.id, peerSide);
            return existing;
          }
        }
      }
      return state.splitWith(anchor, { kind: "draft", draftId: makeSplitDraftId() }, {
        ratio: ASK_SPLIT_RATIO,
        activeSide: "right",
        activate: true,
      });
    },
    activateSplitGroup: (groupId, side) => {
      const state = get();
      const group = findSplitById(state.splitGroups, groupId);
      if (!group) return;
      const targetSide = side ?? group.activeSide;
      const nextGroups = setSplitActiveSide(state.splitGroups, groupId, targetSide);
      if (nextGroups !== state.splitGroups) {
        writeSplitGroups(nextGroups);
        set({ splitGroups: nextGroups });
      }
      const anchorSide = placeAnchorSide(group);
      const paneToNavigate = anchorSide ? group[anchorSide] : group[targetSide];
      const fallbackPane = group[otherSplitSide(targetSide)];

      const navigatePane = (pane: SplitPaneTarget) => {
        if (pane.kind === "app") {
          const latest = get();
          const appTabs = latest.browserTabs.filter((tab) => tab.appId === pane.appId);
          const tabId = latest.activeAppTabs[pane.appId] ?? appTabs[0]?.tabId;
          const nextUnread = { ...latest.appUnread };
          delete nextUnread[pane.appId];
          set({
            section: "app",
            activeAppId: pane.appId,
            sidebarFocused: false,
            sidebarPeekOpen: false,
            ...settleNavScope("item"),
            appUnread: nextUnread,
            ...(tabId !== undefined && { activeAppTabs: { ...latest.activeAppTabs, [pane.appId]: tabId } }),
          });
          return;
        }
        if (pane.kind === "studio") {
          const latest = get();
          if (!(latest.section === "apps" && latest.appsMode === "apps" && latest.viewDetail?.entityId === pane.studioAppId)) {
            latest.openStudioApp(pane.studioAppId);
          }
          return;
        }
        if (pane.kind === "tab") {
          set((cur) => ({
            section: "browser",
            activeBrowserTabId: pane.tabId,
            sidebarFocused: false,
            sidebarPeekOpen: false,
            ...settleNavScope("item"),
            browserTabLastUsed: { ...cur.browserTabLastUsed, [pane.tabId]: Date.now() },
          }));
          void get().updateBrowserTab({ tabId: pane.tabId, active: true }).catch(() => {});
          return;
        }
        if (pane.kind === "chat") {
          set((cur) => {
            const openChatTabs = cur.openChatTabs.includes(pane.threadId)
              ? cur.openChatTabs
              : addOpenChatTab(cur.openChatTabs, pane.threadId);
            if (openChatTabs !== cur.openChatTabs) writeOpenChatTabs(openChatTabs);
            return {
              section: "agents",
              threadId: pane.threadId,
              messageId: undefined,
              chatDraft: false,
              openChatTabs,
              sidebarFocused: false,
              sidebarPeekOpen: false,
              ...settleNavScope("item"),
            };
          });
          return;
        }
        if (pane.kind === "draft") {
          if (pane.draftId === MAIN_CHAT_DRAFT_ID) {
            set({ section: "agents", chatDraft: true, messageId: undefined, sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("item") });
          } else {
            navigatePane(fallbackPane);
          }
          return;
        }
        if (pane.kind === "picker") {
          navigatePane(fallbackPane);
        }
      };

      navigatePane(paneToNavigate);
      // Hand keyboard focus cleanly when the user specifically focused a native tab pane.
      const focusedPane = group[targetSide];
      const latest = get();
      const focusedTabId = nativeTabIdForPane(focusedPane, latest);
      if (focusedTabId !== undefined) latest.nativeBrowser?.focusTab?.(focusedTabId);
      else if (focusedPane.kind === "chat" || focusedPane.kind === "draft" || focusedPane.kind === "picker" || focusedPane.kind === "studio") {
        latest.nativeBrowser?.focusShell?.();
      }
    },
    focusSplitSide: (groupId, side) => {
      const state = get();
      const group = findSplitById(state.splitGroups, groupId);
      if (!group) return;
      state.activateSplitGroup(groupId, side);
    },
    separateSplitGroup: (groupId) => {
      const state = get();
      const { groups, separated } = separateSplit(state.splitGroups, groupId);
      if (!separated) return;
      writeSplitGroups(groups);
      const sidebarKeyForPane = (pane: SplitPaneTarget): SidebarWorkItemKey | undefined => {
        if (pane.kind === "tab") return `tab:${pane.tabId}`;
        if (pane.kind === "chat") return `chat:${pane.threadId}`;
        if (pane.kind === "draft" && pane.draftId === MAIN_CHAT_DRAFT_ID) return "draft";
        return undefined;
      };
      const focusedPane = separated[separated.activeSide];
      const otherPane = separated[otherSplitSide(separated.activeSide)];

      set((current) => {
        let openChatTabs = current.openChatTabs;
        for (const pane of [separated.left, separated.right]) {
          if (pane.kind === "chat" && !openChatTabs.includes(pane.threadId)) {
            openChatTabs = addOpenChatTab(openChatTabs, pane.threadId);
          }
        }
        if (openChatTabs !== current.openChatTabs) writeOpenChatTabs(openChatTabs);

        const replacements = [sidebarKeyForPane(separated.left), sidebarKeyForPane(separated.right)]
          .filter((k): k is SidebarWorkItemKey => !!k);
        let sidebarWorkOrder = current.sidebarWorkOrder;
        if (replacements.length) {
          const splitKey: SidebarWorkItemKey = `split:${groupId}`;
          if (sidebarWorkOrder.includes(splitKey)) {
            sidebarWorkOrder = replaceWorkKey(sidebarWorkOrder, splitKey, replacements);
            writeSidebarWorkOrder(sidebarWorkOrder);
          } else {
            for (const r of [...replacements].reverse()) {
              sidebarWorkOrder = computePrependWorkOrder({ ...current, splitGroups: groups, openChatTabs, sidebarWorkOrder }, r);
            }
          }
        }
        return { splitGroups: groups, openChatTabs, sidebarWorkOrder };
      });

      // Keep the focused pane on screen full-width (fall back to the other pane if focused was a split-local draft or picker).
      const reveal = (focusedPane.kind === "draft" && focusedPane.draftId !== MAIN_CHAT_DRAFT_ID) || focusedPane.kind === "picker"
        ? otherPane
        : focusedPane;
      if (reveal.kind === "tab") get().openBrowser(reveal.tabId);
      else if (reveal.kind === "chat") get().openThread(reveal.threadId, undefined, { forceStandalone: true });
      else if (reveal.kind === "draft") get().startNewChat();
      else if (reveal.kind === "app") get().openWebApp(reveal.appId);
      else if (reveal.kind === "studio") get().openStudioApp(reveal.studioAppId);
    },
    swapSplitGroup: (groupId) => set((state) => {
      const splitGroups = swapSplitSides(state.splitGroups, groupId);
      writeSplitGroups(splitGroups);
      return { splitGroups };
    }),
    setSplitGroupRatio: (groupId, ratio) => set((state) => {
      const splitGroups = setSplitRatio(state.splitGroups, groupId, ratio);
      if (splitGroups === state.splitGroups) return {};
      writeSplitGroups(splitGroups);
      return { splitGroups };
    }),
    promoteSplitDraft: (draftId, threadId) => set((state) => {
      const { groups, promotedGroup } = promoteDraftInSplits(state.splitGroups, draftId, threadId);
      if (!promotedGroup) return {};
      writeSplitGroups(groups);
      const openChatTabs = state.openChatTabs.includes(threadId)
        ? state.openChatTabs
        : addOpenChatTab(state.openChatTabs, threadId);
      if (openChatTabs !== state.openChatTabs) writeOpenChatTabs(openChatTabs);
      return {
        splitGroups: groups,
        openChatTabs,
        ...(draftId === MAIN_CHAT_DRAFT_ID ? { chatDraft: false, threadId } : {}),
      };
    }),
    closeSplitPane: (groupId, side) => {
      const state = get();
      const group = findSplitById(state.splitGroups, groupId);
      if (!group) return;
      const pane = group[side];
      const survivor = group[otherSplitSide(side)];
      if (pane.kind === "tab") {
        void state.closeBrowserTab(pane.tabId).catch((err) => state.notify(errorText(err)));
        return;
      }
      if (pane.kind === "chat") {
        state.closeChatTab(pane.threadId);
        return;
      }
      if (pane.kind === "app" || pane.kind === "studio") {
        // Top-bar Places cannot be closed like tabs; separate the split and focus the surviving pane.
        state.separateSplitGroup(groupId);
        if (survivor.kind === "tab") get().openBrowser(survivor.tabId);
        else if (survivor.kind === "chat") get().openThread(survivor.threadId, undefined, { forceStandalone: true });
        else if (survivor.kind === "draft") get().startNewChat();
        return;
      }
      // Closing a draft or picker pane dissolves the split cleanly and keeps the survivor right where it was.
      const wasActive = activeSplitGroupOf(state)?.id === groupId;
      const { groups } = removePaneFromSplits(state.splitGroups, splitPaneKey(pane));
      writeSplitGroups(groups);
      const survivorKey: SidebarWorkItemKey | undefined =
        survivor.kind === "tab" ? `tab:${survivor.tabId}`
          : survivor.kind === "chat" ? `chat:${survivor.threadId}`
            : survivor.kind === "draft" && survivor.draftId === MAIN_CHAT_DRAFT_ID ? "draft"
              : undefined;
      set((current) => {
        let sidebarWorkOrder = current.sidebarWorkOrder;
        const splitKey: SidebarWorkItemKey = `split:${groupId}`;
        if (sidebarWorkOrder.includes(splitKey)) {
          sidebarWorkOrder = survivorKey ? replaceWorkKey(sidebarWorkOrder, splitKey, [survivorKey]) : removeWorkKey(sidebarWorkOrder, splitKey);
          writeSidebarWorkOrder(sidebarWorkOrder);
        }
        return {
          splitGroups: groups,
          sidebarWorkOrder,
          ...(pane.kind === "draft" && pane.draftId === MAIN_CHAT_DRAFT_ID ? { chatDraft: false } : {}),
        };
      });
      if (wasActive) {
        if (survivor.kind === "tab") get().openBrowser(survivor.tabId);
        else if (survivor.kind === "chat") get().openThread(survivor.threadId, undefined, { forceStandalone: true });
        else if (survivor.kind === "app") get().openWebApp(survivor.appId);
        else if (survivor.kind === "studio") get().openStudioApp(survivor.studioAppId);
      }
    },
    attachThreadToTarget: (input) => set((state) => {
      const attachedChats = attachThreadToTargetRecord(state.attachedChats, input);
      writeAttachedChats(attachedChats);
      return { attachedChats };
    }),
    detachAttachedThread: (threadId, opts) => {
      const state = get();
      const { next, detached } = detachThreadRecord(state.attachedChats, threadId);
      if (detached) {
        writeAttachedChats(next);
        set({ attachedChats: next });
      }
      if (opts?.openStandalone !== false) {
        get().openThread(threadId, undefined, { forceStandalone: true });
      }
    },
    setAttachedPaneOpen: (targetKey, open) => set((state) => {
      const attachedChats = setAttachedPaneOpenRecord(state.attachedChats, targetKey, open);
      if (attachedChats === state.attachedChats) return {};
      writeAttachedChats(attachedChats);
      return { attachedChats };
    }),
    toggleAttachedPane: (targetKey) => set((state) => {
      const rec = state.attachedChats[targetKey];
      if (!rec) return {};
      const attachedChats = setAttachedPaneOpenRecord(state.attachedChats, targetKey, !rec.paneOpen);
      writeAttachedChats(attachedChats);
      return { attachedChats };
    }),
    selectAttachedThread: (targetKey, threadId) => set((state) => {
      const attachedChats = selectAttachedThreadRecord(state.attachedChats, targetKey, threadId);
      writeAttachedChats(attachedChats);
      return { attachedChats };
    }),
    recentLocations: [],
    cycleRecentLocation: (delta = 1) => {
      const state = get();
      const world = navWorld(state);
      const current = locationOf(state);
      const valid = state.recentLocations.filter((loc) => !sameLocation(loc, current) && !!resolveNavLocation(loc, world));
      if (!valid.length) return false;
      const target = delta >= 0 ? valid[0]! : valid.at(-1)!;
      state.openNavLocation(target);
      return true;
    },
    sidebarPeekOpen: false,
    sidebarFocused: false,
    sidebarOverlayCovering: false,
    sidebarOverlaySnapshot: null,
    sidebarOverlaySnapshots: {},
    setSidebarOverlayCovering: (covering) => {
      if (get().sidebarOverlayCovering !== covering) set({ sidebarOverlayCovering: covering });
    },
    setSidebarOverlaySnapshot: (snapshot) => {
      const prev = get().sidebarOverlaySnapshot;
      if (prev?.tabId === snapshot?.tabId && prev?.url === snapshot?.url) return;
      set({
        sidebarOverlaySnapshot: snapshot,
        sidebarOverlaySnapshots: snapshot ? { [snapshot.tabId]: snapshot.url } : {},
      });
    },
    setSidebarOverlaySnapshots: (snapshots) => {
      const entries = Object.entries(snapshots);
      const first = entries[0];
      set({
        sidebarOverlaySnapshots: snapshots,
        sidebarOverlaySnapshot: first ? { tabId: Number(first[0]), url: first[1] } : null,
      });
    },
    setNavScope: (navScope) => set(settleNavScope(navScope)),
    requestNavScopeLock: () => {
      set({ navScope: "global", navScopeLockPending: true });
      navScopeLock.request(get().navModHeld);
    },
    setNavModHeld: (held) => {
      if (get().navModHeld !== held) set({ navModHeld: held });
      navScopeLock.setModHeld(held);
    },
    openSidebarFocus: () => {
      const collapsed = useSidebarPrefs.getState().collapsed;
      set({
        sidebarFocused: true,
        sidebarPeekOpen: collapsed,
        ...settleNavScope("global"),
      });
      get().nativeBrowser?.focusShell?.();
    },
    closeSidebarFocus: (opts) => {
      const state = get();
      const restoreScope = opts?.restoreScope ?? true;
      const refocusTab = opts?.refocusTab ?? true;
      const hadFocus = state.sidebarFocused || state.sidebarPeekOpen;
      if (hadFocus || restoreScope) {
        const nextScope: Partial<HelmStore> = restoreScope
          ? settleNavScope(isScopedSection(state.section) ? "item" : "global")
          : {};
        if (hadFocus || Object.keys(nextScope).length) {
          set({ sidebarFocused: false, sidebarPeekOpen: false, ...nextScope });
        }
      }
      if (refocusTab) {
        const next = get();
        if (next.nativeBrowser && next.overlayModalCount === 0) {
          const tab = navTab(next);
          if (tab) next.nativeBrowser.focusTab?.(tab.tabId);
        }
      }
    },
    pinSidebarOpen: () => {
      useSidebarPrefs.getState().setSidebarCollapsed(false);
      set({ sidebarPeekOpen: false, sidebarFocused: false });
    },
    activeAppTabs: {}, appUnread: {}, appBadges: {}, poppedOutTargets: [], poppedOutApps: [],
    browserBookmarks: [], browserDownloads: [], browserClosedTabs: [], chatLastActiveAt: readChatLastActive(),
    browserPrefs: DEFAULT_BROWSER_PREFS, browserExtensions: [], browserTabMeta: {},
    browserFindOpen: false, browserFindSeq: 0, browserFindResult: undefined, browserPanel: undefined, browserTargetUrl: "",
    pushOverlayModal: () => set((state) => ({ overlayModalCount: state.overlayModalCount + 1 })),
    popOverlayModal: () => set((state) => ({ overlayModalCount: Math.max(0, state.overlayModalCount - 1) })),
    pushFloatingOverlay: () => set((state) => ({ floatingOverlayCount: state.floatingOverlayCount + 1 })),
    popFloatingOverlay: () => set((state) => ({ floatingOverlayCount: Math.max(0, state.floatingOverlayCount - 1) })),
    navHistory: EMPTY_NAV_HISTORY,
    goBack: () => runNavStep("back"),
    goForward: () => runNavStep("forward"),
    openNavLocation: (location) => restoreNavLocation(location),
    goTabHistory: (direction) => {
      const state = get();
      const tab = navTab(state);
      if (!tab || !(direction === "back" ? tab.canGoBack : tab.canGoForward)) return false;
      void state.navigateBrowserTab({ tabId: tab.tabId, action: direction }).catch((error) => get().notify(errorText(error)));
      return true;
    },
    bindNativeBrowser: (api) => {
      unbindNativeBrowser?.();
      // Another browser: tab ids still closing on the previous one mean nothing here.
      tabCloses = { ids: new Set(), pending: 0 };
      if (api) {
        const unsubTabs = api.onTabsChanged((tabs) => set((state) => {
          const nextTabs = openTabs(tabs);
          const liveRegularIds = new Set(nextTabs.filter((t) => !t.appId).map((t) => t.tabId));
          let splitGroups = state.splitGroups;
          let sidebarWorkOrder = state.sidebarWorkOrder;
          let splitsChanged = false;
          for (const group of state.splitGroups) {
            for (const pane of [group.left, group.right]) {
              if (pane.kind === "tab" && !liveRegularIds.has(pane.tabId)) {
                const res = removePaneFromSplits(splitGroups, `tab:${pane.tabId}`);
                if (res.dissolved.length) {
                  splitGroups = res.groups;
                  splitsChanged = true;
                  for (const item of res.dissolved) {
                    const splitKey: SidebarWorkItemKey = `split:${item.group.id}`;
                    const survivorKey: SidebarWorkItemKey | undefined =
                      item.survivor.kind === "tab" ? `tab:${item.survivor.tabId}`
                        : item.survivor.kind === "chat" ? `chat:${item.survivor.threadId}`
                          : item.survivor.kind === "draft" && item.survivor.draftId === MAIN_CHAT_DRAFT_ID ? "draft"
                            : undefined;
                    if (sidebarWorkOrder.includes(splitKey)) {
                      sidebarWorkOrder = survivorKey ? replaceWorkKey(sidebarWorkOrder, splitKey, [survivorKey]) : removeWorkKey(sidebarWorkOrder, splitKey);
                    }
                  }
                }
                sidebarWorkOrder = removeWorkKey(sidebarWorkOrder, `tab:${pane.tabId}`);
              }
            }
          }
          if (splitsChanged) writeSplitGroups(splitGroups);
          if (sidebarWorkOrder !== state.sidebarWorkOrder) writeSidebarWorkOrder(sidebarWorkOrder);
          return {
            browserTabs: nextTabs,
            browserEngine: "electron",
            browserError: undefined,
            ...(splitsChanged && { splitGroups }),
            ...(sidebarWorkOrder !== state.sidebarWorkOrder && { sidebarWorkOrder }),
          };
        }));
        const unsubRoute = api.onAppRoute?.((route) => {
          const target = get().popoutTarget;
          if (!target) {
            get().openWebApp(route.appId, route.tabId);
            return;
          }
          // A Web App's pop-out follows routes to its own tabs; other pop-outs never switch away from their target.
          if (target.kind === "app" && route.appId === target.appId && route.tabId !== undefined) {
            set((state) => ({ activeAppTabs: { ...state.activeAppTabs, [target.appId]: route.tabId! } }));
          }
        });
        const unsubNotif = api.onNotification?.((notification) => set((state) => {
          const viewingApp = (state.section === "app" && state.activeAppId === notification.appId)
            || (!!notification.appId && state.poppedOutApps.includes(notification.appId));
          const appUnread = notification.appId && !viewingApp
            ? { ...state.appUnread, [notification.appId]: (state.appUnread[notification.appId] ?? 0) + 1 }
            : state.appUnread;
          return { appUnread };
        }));
        const unsubBadge = api.onAppBadge?.((badge) => set((state) => {
          const clearUnread = badge.count === 0 && !badge.hasDot && state.appUnread[badge.appId];
          let appUnread = state.appUnread;
          if (clearUnread) {
            appUnread = { ...state.appUnread };
            delete appUnread[badge.appId];
          }
          return {
            appBadges: { ...state.appBadges, [badge.appId]: { count: badge.count, hasDot: badge.hasDot } },
            ...(clearUnread ? { appUnread } : {}),
          };
        }));
        const clearPoppedUnread = (unread: Record<string, number>, poppedApps: readonly string[]) => {
          let next: Record<string, number> | undefined;
          for (const id of poppedApps) {
            if (unread[id]) {
              next ??= { ...unread };
              delete next[id];
            }
          }
          return next;
        };
        // Legacy Web App list (older preloads): keep the section keys, replace the app keys.
        const unsubPopout = api.onPopoutChanged?.((poppedOutApps) => set((state) => {
          const next = poppedOutState([
            ...state.poppedOutTargets.filter((key) => parsePopoutKey(key)?.kind !== "app"),
            ...poppedOutApps.map(popoutKeyForApp),
          ]);
          const appUnread = clearPoppedUnread(state.appUnread, next.poppedOutApps);
          return appUnread ? { ...next, appUnread } : next;
        }));
        const popouts = getDesktopBridge()?.popout;
        const unsubPopouts = popouts?.onChanged((keys) => set((state) => {
          const next = poppedOutState(keys);
          const appUnread = clearPoppedUnread(state.appUnread, next.poppedOutApps);
          return appUnread ? { ...next, appUnread } : next;
        }));
        const unsubUrlCopied = api.onUrlCopied?.(() => get().notify("Copied URL"));
        const unsubTrayDisabled = api.onTrayDisabled?.((appId) => {
          const app = get().webApps.find((item) => item.id === appId);
          if (!app) return;
          void get().upsertWebApp({
            id: app.id,
            name: app.name,
            url: app.url,
            icon: app.icon ?? null,
            urlPatterns: app.urlPatterns ?? null,
            showInTray: false,
            preloadOnStart: app.preloadOnStart,
            silentNotifications: app.silentNotifications,
            order: app.order,
          }).then(() => get().notify(`${app.name} hidden from status bar`), () => {});
        });
        const unsubFind = api.onFindResult?.((browserFindResult) => set({ browserFindResult }));
        const unsubMeta = api.onTabMetaChanged?.((browserTabMeta) => set({ browserTabMeta }));
        const unsubBookmarks = api.onBookmarksChanged?.((browserBookmarks) => set({ browserBookmarks }));
        const unsubDownloads = api.onDownloadsChanged?.((browserDownloads) => set({ browserDownloads }));
        const unsubClosedTabs = api.onClosedTabsChanged?.((browserClosedTabs) => set({ browserClosedTabs }));
        const unsubPrefs = api.onPrefsChanged?.((browserPrefs) => set({ browserPrefs }));
        const unsubExtensions = api.onExtensionsChanged?.((browserExtensions) => set({ browserExtensions }));
        const unsubTargetUrl = api.onTargetUrl?.(({ url }) => set({ browserTargetUrl: url }));
        const unsubOpenSection = api.onOpenSection?.((target) => openDesktopSection(target));
        const unsubTabFocused = api.onTabFocused?.(({ tabId }) => {
          const state = get();
          const activeSplit = activeSplitGroupOf(state);
          if (!activeSplit) return;
          const leftTabId = nativeTabIdForPane(activeSplit.left, state);
          const rightTabId = nativeTabIdForPane(activeSplit.right, state);
          if (leftTabId === tabId && activeSplit.activeSide !== "left") {
            state.activateSplitGroup(activeSplit.id, "left");
          } else if (rightTabId === tabId && activeSplit.activeSide !== "right") {
            state.activateSplitGroup(activeSplit.id, "right");
          }
        });
        const unsubOpenSplit = api.onOpenSplit?.(({ sourceTabId, sourceAppId, targetTabId }) => {
          const state = get();
          if (state.popoutTarget) return;
          const left: SplitPaneTarget = sourceAppId ? { kind: "app", appId: sourceAppId } : { kind: "tab", tabId: sourceTabId };
          const right: SplitPaneTarget = { kind: "tab", tabId: targetTabId };
          state.splitWith(left, right, { ratio: 0.5, activeSide: "right", activate: true });
        });
        unbindNativeBrowser = () => {
          unsubTabs();
          unsubRoute?.();
          unsubNotif?.();
          unsubBadge?.();
          unsubPopout?.();
          unsubPopouts?.();
          unsubUrlCopied?.();
          unsubTrayDisabled?.();
          unsubFind?.();
          unsubMeta?.();
          unsubBookmarks?.();
          unsubDownloads?.();
          unsubClosedTabs?.();
          unsubPrefs?.();
          unsubExtensions?.();
          unsubTargetUrl?.();
          unsubOpenSection?.();
          unsubTabFocused?.();
          unsubOpenSplit?.();
        };
        syncNativeWebApps(api, get().webApps);
        void popouts?.list().then((keys) => { if (get().nativeBrowser === api) set(poppedOutState(keys)); }).catch(() => {});
        void api.listBookmarks?.().then((browserBookmarks) => { if (get().nativeBrowser === api) set({ browserBookmarks }); }).catch(() => {});
        void api.listDownloads?.().then((browserDownloads) => { if (get().nativeBrowser === api) set({ browserDownloads }); }).catch(() => {});
        void api.listClosedTabs?.().then((browserClosedTabs) => { if (get().nativeBrowser === api) set({ browserClosedTabs }); }).catch(() => {});
        void api.getPrefs?.().then((browserPrefs) => { if (get().nativeBrowser === api) set({ browserPrefs }); }).catch(() => {});
        void api.listExtensions?.().then((browserExtensions) => { if (get().nativeBrowser === api) set({ browserExtensions }); }).catch(() => {});
        void api.getTabMeta?.().then((browserTabMeta) => { if (get().nativeBrowser === api) set({ browserTabMeta }); }).catch(() => {});
      } else {
        unbindNativeBrowser = undefined;
      }
      set({ nativeBrowser: api });
      if (api) void nativeTabsList(api).then((result) => { if (get().nativeBrowser === api) set({ ...browserFields(result), browserTabs: openTabs(result.tabs) }); });
    },
    setBrowserFindOpen: (browserFindOpen) => set((state) => (browserFindOpen
      ? { browserFindOpen, browserFindSeq: state.browserFindSeq + 1 }
      : { browserFindOpen: false, browserFindResult: undefined })),
    setBrowserPanel: (browserPanel) => set({ browserPanel }),
    toggleBrowserPanel: (panel) => set((state) => ({ browserPanel: state.browserPanel === panel ? undefined : panel })),
    toggleCurrentBookmark: async (tab) => {
      const native = get().nativeBrowser;
      if (!native?.toggleBookmark || !tab.url || tab.url === "about:blank") return;
      const res = await native.toggleBookmark({ url: tab.url, title: tab.title, favIconUrl: tab.favIconUrl });
      set({ browserBookmarks: res.bookmarks });
      get().notify(res.bookmarked ? "Bookmarked page" : "Removed bookmark");
    },
    setBrowserPrefs: async (patch) => {
      const native = get().nativeBrowser;
      if (!native?.setPrefs) {
        set((state) => ({ browserPrefs: { ...state.browserPrefs, ...patch } }));
        return;
      }
      const browserPrefs = await native.setPrefs(patch);
      set({ browserPrefs });
    },
    reopenClosedBrowserTab: async () => {
      const native = get().nativeBrowser;
      if (!native?.reopenClosedTab) return;
      const res = await native.reopenClosedTab();
      set({ browserTabs: openTabs(res.tabs) });
      const popout = get().popoutTarget;
      const canShowBrowserHere = !popout || (popout.kind === "section" && popout.section === "browser");
      if (res.tab && !res.tab.appId && canShowBrowserHere) get().openBrowser(res.tab.tabId);
      else if (!res.tab) get().notify("No recently closed tabs");
    },
    restoreClosedTab: async (id) => {
      const native = get().nativeBrowser;
      if (native?.restoreClosedTab) {
        const res = await native.restoreClosedTab(id);
        set({ browserTabs: openTabs(res.tabs), browserClosedTabs: res.closedTabs });
        if (res.tab && !res.tab.appId) get().openBrowser(res.tab.tabId);
        return;
      }
      const entry = get().browserClosedTabs.find((c) => c.id === id);
      if (!entry) return;
      const opened = await get().openBrowserTab({ url: entry.url, activate: true });
      set((state) => ({ browserClosedTabs: state.browserClosedTabs.filter((c) => c.id !== id) }));
      get().openBrowser(opened.tabId);
    },
    removeClosedTab: async (id) => {
      const native = get().nativeBrowser;
      if (native?.removeClosedTab) {
        const browserClosedTabs = await native.removeClosedTab(id);
        set({ browserClosedTabs });
        return;
      }
      set((state) => ({ browserClosedTabs: state.browserClosedTabs.filter((c) => c.id !== id) }));
    },
    clearClosedTabs: async () => {
      const native = get().nativeBrowser;
      if (native?.clearClosedTabs) {
        const browserClosedTabs = await native.clearClosedTabs();
        set({ browserClosedTabs });
        return;
      }
      set({ browserClosedTabs: [] });
    },
    tidyIdleChats: (now = Date.now()) => {
      const state = get();
      if (state.popoutTarget || state.openChatTabs.length === 0) return { archived: 0, idle: 0 };
      const activeSplit = activeSplitGroupOf(state);
      const idleMs = Math.max(1, state.browserPrefs.autoTidyAfterMinutes ?? DEFAULT_BROWSER_PREFS.autoTidyAfterMinutes) * 60_000;
      const { pinnedChatIds } = pinnedSetsOf(state);
      const { archivedIds, idleIds, removeIds } = selectChatsToTidy({
        openChatTabs: state.openChatTabs,
        threads: state.threads,
        tasks: state.tasks,
        runs: state.runs,
        secretRequests: state.secretRequests,
        t3Watches: state.t3Watches,
        activeSplitGroup: activeSplit,
        section: state.section,
        activeThreadId: state.chatDraft ? undefined : state.threadId,
        chatLastActiveAt: state.chatLastActiveAt,
        now,
        idleMs,
        enabled: state.browserPrefs.autoTidyTabs !== false,
        pinnedChatIds,
      });
      if (removeIds.length === 0) return { archived: 0, idle: 0 };
      const removeSet = new Set(removeIds);
      set((current) => {
        const openChatTabs = current.openChatTabs.filter((id) => !removeSet.has(id));
        writeOpenChatTabs(openChatTabs);
        let splitGroups = current.splitGroups;
        let sidebarWorkOrder = current.sidebarWorkOrder;
        let splitsChanged = false;
        for (const id of removeIds) {
          sidebarWorkOrder = removeWorkKey(sidebarWorkOrder, `chat:${id}`);
          const res = removePaneFromSplits(splitGroups, `chat:${id}`);
          if (res.dissolved.length) {
            splitGroups = res.groups;
            splitsChanged = true;
            for (const item of res.dissolved) {
              const splitKey: SidebarWorkItemKey = `split:${item.group.id}`;
              const survivorKey: SidebarWorkItemKey | undefined =
                item.survivor.kind === "tab" ? `tab:${item.survivor.tabId}`
                  : item.survivor.kind === "chat" ? `chat:${item.survivor.threadId}`
                    : item.survivor.kind === "draft" && item.survivor.draftId === MAIN_CHAT_DRAFT_ID ? "draft"
                      : undefined;
              if (sidebarWorkOrder.includes(splitKey)) {
                sidebarWorkOrder = survivorKey ? replaceWorkKey(sidebarWorkOrder, splitKey, [survivorKey]) : removeWorkKey(sidebarWorkOrder, splitKey);
              }
            }
          }
        }
        if (splitsChanged) writeSplitGroups(splitGroups);
        if (sidebarWorkOrder !== current.sidebarWorkOrder) writeSidebarWorkOrder(sidebarWorkOrder);
        return {
          openChatTabs,
          ...(splitsChanged && { splitGroups }),
          ...(sidebarWorkOrder !== current.sidebarWorkOrder && { sidebarWorkOrder }),
          ...(current.threadId && removeSet.has(current.threadId) && current.section !== "agents" ? { threadId: undefined } : {}),
        };
      });
      return { archived: archivedIds.length, idle: idleIds.length };
    },
    wrangleIdleNow: async () => {
      const native = get().nativeBrowser;
      let tabs = 0;
      if (native?.wrangleIdleTabs) {
        const res = await native.wrangleIdleTabs();
        tabs = res.wrangled;
        set({ browserTabs: openTabs(res.tabs) });
      }
      const chatRes = get().tidyIdleChats();
      return { tabs, chats: chatRes.archived + chatRes.idle };
    },
    duplicateBrowserTab: async (tabId) => {
      const native = get().nativeBrowser;
      if (!native?.duplicateTab) return;
      const res = await native.duplicateTab(tabId);
      set({ browserTabs: openTabs(res.tabs) });
      if (res.tab.appId) get().openWebApp(res.tab.appId, res.tab.tabId);
      else get().openBrowser(res.tab.tabId);
    },
    toggleTabMute: async (tabId) => {
      const native = get().nativeBrowser;
      if (!native?.toggleMute) return;
      const { muted } = await native.toggleMute(tabId);
      set((state) => ({
        browserTabMeta: {
          ...state.browserTabMeta,
          [tabId]: { zoomFactor: 1, audible: false, ...state.browserTabMeta[tabId], muted },
        },
      }));
    },
    setTabZoom: async (tabId, action) => {
      const native = get().nativeBrowser;
      if (!native?.setZoom) return;
      const { zoomFactor } = await native.setZoom({ tabId, action });
      set((state) => ({
        browserTabMeta: {
          ...state.browserTabMeta,
          [tabId]: { audible: false, muted: false, ...state.browserTabMeta[tabId], zoomFactor },
        },
      }));
    },
    cycleBrowserTab: (delta) => {
      const state = get();
      const ordered = sortTabs(state.browserTabs.filter((t) => !t.appId));
      if (ordered.length < 2) return;
      const idx = ordered.findIndex((t) => t.tabId === state.activeBrowserTabId);
      const next = ordered[(Math.max(0, idx) + delta + ordered.length) % ordered.length]!;
      state.openBrowser(next.tabId);
      void state.updateBrowserTab({ tabId: next.tabId, active: true }).catch(() => {});
    },
    popOutTarget: async (key) => {
      const popouts = getDesktopBridge()?.popout;
      if (popouts) {
        set(poppedOutState((await popouts.open(key)).poppedOut));
        return;
      }
      // Older preloads pop out Web Apps only.
      const target = parsePopoutKey(key);
      const native = get().nativeBrowser;
      if (target?.kind !== "app" || !native?.popOutApp) return;
      const { poppedOut } = await native.popOutApp(target.appId);
      set((state) => poppedOutState([...state.poppedOutTargets.filter((item) => parsePopoutKey(item)?.kind !== "app"), ...poppedOut.map(popoutKeyForApp)]));
    },
    dockTarget: async (key) => {
      const popouts = getDesktopBridge()?.popout;
      if (popouts) {
        set(poppedOutState((await popouts.dock(key)).poppedOut));
        return;
      }
      const target = parsePopoutKey(key);
      const native = get().nativeBrowser;
      if (target?.kind !== "app" || !native?.dockApp) return;
      const { poppedOut } = await native.dockApp(target.appId);
      set((state) => poppedOutState([...state.poppedOutTargets.filter((item) => parsePopoutKey(item)?.kind !== "app"), ...poppedOut.map(popoutKeyForApp)]));
    },
    // `taskId` is the Board's open task: it only shows while `section === "board"`, so leaving the Board keeps it and
    // coming back restores the task exactly as it was. Only `openTask()` (close) or a Back / Forward step clears it.
    navigate: (section) => {
      if (section !== "browser" && section !== "app" && leave({ place: section === "agents" ? "new-chat" : section })) return;
      const leaving = get();
      const chatStamp = leaving.section === "agents" && section !== "agents" && leaving.threadId && !leaving.chatDraft
        ? (() => {
          const next = touchChatActivity(leaving.chatLastActiveAt, leaving.threadId);
          writeChatLastActive(next);
          return { chatLastActiveAt: next };
        })()
        : {};
      if (section === "memory") {
        set({ section: "settings", settingsTab: "memory", sidebarFocused: false, sidebarPeekOpen: false, ...chatStamp, ...settleNavScope("global") });
        return;
      }
      set({ section, sidebarFocused: false, sidebarPeekOpen: false, ...chatStamp, ...settleNavScope(isScopedSection(section) ? "item" : "global") });
    },
    openBrowser: (tabId) => set((state) => {
      const nextId = tabId ?? state.activeBrowserTabId;
      const regular = nextId !== undefined && !state.browserTabs.find((tab) => tab.tabId === nextId)?.appId;
      let splitGroups = state.splitGroups;
      if (regular && nextId !== undefined) {
        const hit = findSplitForKey(splitGroups, `tab:${nextId}`);
        const side = hit ? splitSideOfKey(hit, `tab:${nextId}`) : undefined;
        if (hit && side && hit.activeSide !== side) {
          splitGroups = setSplitActiveSide(splitGroups, hit.id, side);
          writeSplitGroups(splitGroups);
        }
      }
      const chatStamp = state.section === "agents" && state.threadId && !state.chatDraft
        ? (() => {
          const next = touchChatActivity(state.chatLastActiveAt, state.threadId);
          writeChatLastActive(next);
          return { chatLastActiveAt: next };
        })()
        : {};
      return {
        section: "browser",
        sidebarFocused: false,
        sidebarPeekOpen: false,
        ...chatStamp,
        ...settleNavScope("item"),
        activeBrowserTabId: nextId,
        splitGroups,
        ...(regular && { browserTabLastUsed: { ...state.browserTabLastUsed, [nextId]: Date.now() } }),
      };
    }),
    openWebApp: (activeAppId, tabId) => {
      const state = get();
      const appTabs = state.browserTabs.filter((tab) => tab.appId === activeAppId);
      const targetTabId = tabId ?? state.activeAppTabs[activeAppId] ?? appTabs[0]?.tabId;
      const alreadyViewing = state.section === "app"
        && state.activeAppId === activeAppId
        && !state.appUnread[activeAppId]
        && (targetTabId === undefined || state.activeAppTabs[activeAppId] === targetTabId);
      if (alreadyViewing) {
        // Re-selecting the Web App on screen: hand keyboard focus back to its page, not the sidebar.
        // `focusTab` is a pure focus move (no activate / route echo), so this can't ping-pong with main.
        if (state.navScope !== "item" || state.navScopeLockPending || state.sidebarFocused || state.sidebarPeekOpen) {
          set({ ...settleNavScope("item"), sidebarFocused: false, sidebarPeekOpen: false });
        }
        if (targetTabId !== undefined) state.nativeBrowser?.focusTab?.(targetTabId);
        return;
      }
      const nextUnread = { ...state.appUnread };
      delete nextUnread[activeAppId];
      const chatStamp = state.section === "agents" && state.threadId && !state.chatDraft
        ? (() => {
          const next = touchChatActivity(state.chatLastActiveAt, state.threadId);
          writeChatLastActive(next);
          return { chatLastActiveAt: next };
        })()
        : {};
      set({
        section: "app",
        activeAppId,
        sidebarFocused: false,
        sidebarPeekOpen: false,
        ...chatStamp,
        ...settleNavScope("item"),
        appUnread: nextUnread,
        ...(targetTabId !== undefined && { activeAppTabs: { ...state.activeAppTabs, [activeAppId]: targetTabId } }),
      });
      if (targetTabId !== undefined && state.nativeBrowser) {
        void state.nativeBrowser.updateTab({ tabId: targetTabId, active: true }).catch(() => {});
      }
    },
    newWebAppTab: async (appId, url) => {
      const app = get().webApps.find((item) => item.id === appId);
      const targetUrl = url ?? app?.url;
      const tab = await get().openBrowserTab({ appId, ...(targetUrl && { url: targetUrl }), ...(app && { homeUrl: app.url }), newTab: true, activate: true });
      const nextUnread = { ...get().appUnread };
      delete nextUnread[appId];
      set((state) => ({
        section: "app",
        activeAppId: appId,
        ...settleNavScope("item"),
        appUnread: nextUnread,
        activeAppTabs: { ...state.activeAppTabs, [appId]: tab.tabId },
      }));
      return tab;
    },
    revertWebAppTab: async (appId, tabId) => {
      const state = get();
      const app = state.webApps.find((item) => item.id === appId);
      if (!app) return;
      const appTabs = state.browserTabs.filter((tab) => tab.appId === appId);
      const targetId = tabId ?? state.activeAppTabs[appId] ?? appTabs[0]?.tabId;
      if (targetId === undefined) return;
      await state.navigateBrowserTab({ tabId: targetId, url: app.url });
    },
    openChat: () => {
      const state = get();
      const chats = state.threads.filter((thread) => !thread.handoff);
      const thread = waitingThreadFor(state, chats) ?? chats.find((item) => item.kind === "role_main");
      const wasOpen = Boolean(thread && state.openChatTabs.includes(thread.id));
      const openChatTabs = thread && !thread.handoff && thread.kind !== "system_internal"
        ? (state.openChatTabs.length === 0 && !state.chatDraft
          ? resolveOpenChatTabs([], state.threads, thread.id, false)
          : addOpenChatTab(state.openChatTabs, thread.id))
        : state.openChatTabs;
      if (openChatTabs !== state.openChatTabs) writeOpenChatTabs(openChatTabs);
      const sidebarWorkOrder = thread && !wasOpen && !thread.handoff && thread.kind !== "system_internal"
        ? computePrependWorkOrder(state, `chat:${thread.id}`)
        : state.sidebarWorkOrder;
      set({
        section: "agents",
        threadId: thread?.id,
        messageId: undefined,
        chatDraft: false,
        openChatTabs,
        sidebarWorkOrder,
        sidebarFocused: false,
        sidebarPeekOpen: false,
        ...settleNavScope("item"),
      });
    },
    startNewChat: () => void (leave({ place: "new-chat" }) || set({ section: "agents", chatDraft: true, messageId: undefined, sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("item") })),
    setOpenChatTabs: (tabs) => {
      const next = [...new Set(tabs)];
      writeOpenChatTabs(next);
      set({ openChatTabs: next });
    },
    cycleChatTab: (delta) => {
      const state = get();
      const openIds = resolveOpenChatTabs(state.openChatTabs, state.threads, state.threadId, state.chatDraft);
      const total = openIds.length + (state.chatDraft ? 1 : 0);
      if (total < 2) return;
      const currentIdx = state.chatDraft
        ? openIds.length
        : Math.max(0, openIds.indexOf(state.threadId ?? openIds[0]!));
      const nextIdx = (currentIdx + delta + total) % total;
      if (nextIdx === openIds.length) {
        state.startNewChat();
      } else {
        state.openThread(openIds[nextIdx]!);
      }
    },
    closeChatTab: (id) => {
      // An unread chat keeps its row, so removing one also reads it.
      void markThreadRead(id).catch((error) => get().notify(errorText(error)));
      set((state) => {
        const activeSplitBefore = activeSplitGroupOf(state);
        const { groups: splitGroups, dissolved } = removePaneFromSplits(state.splitGroups, `chat:${id}`);
        if (dissolved.length) writeSplitGroups(splitGroups);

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

        let sidebarWorkOrder = removeWorkKey(state.sidebarWorkOrder, `chat:${id}`);
        for (const item of dissolved) {
          const splitKey: SidebarWorkItemKey = `split:${item.group.id}`;
          const survivorKey: SidebarWorkItemKey | undefined =
            item.survivor.kind === "tab" ? `tab:${item.survivor.tabId}`
              : item.survivor.kind === "chat" ? `chat:${item.survivor.threadId}`
                : item.survivor.kind === "draft" && item.survivor.draftId === MAIN_CHAT_DRAFT_ID ? "draft"
                  : undefined;
          if (sidebarWorkOrder.includes(splitKey)) {
            sidebarWorkOrder = survivorKey ? replaceWorkKey(sidebarWorkOrder, splitKey, [survivorKey]) : removeWorkKey(sidebarWorkOrder, splitKey);
          }
        }
        if (sidebarWorkOrder !== state.sidebarWorkOrder) writeSidebarWorkOrder(sidebarWorkOrder);

        // If this chat was half of the currently active Split Tab, expand the surviving half full-width!
        const activeDissolved = activeSplitBefore ? dissolved.find((d) => d.group.id === activeSplitBefore.id) : undefined;
        if (activeDissolved) {
          const { survivor } = activeDissolved;
          if (survivor.kind === "tab") {
            return { openChatTabs: open, sidebarWorkOrder, splitGroups, section: "browser", activeBrowserTabId: survivor.tabId, messageId: undefined };
          }
          if (survivor.kind === "chat") {
            return { openChatTabs: open, sidebarWorkOrder, splitGroups, section: "agents", threadId: survivor.threadId, chatDraft: false, messageId: undefined };
          }
          if (survivor.kind === "app") {
            return { openChatTabs: open, sidebarWorkOrder, splitGroups, section: "app", activeAppId: survivor.appId, messageId: undefined };
          }
          if (survivor.kind === "studio") {
            return { openChatTabs: open, sidebarWorkOrder, splitGroups };
          }
        }
        if (effectiveActive !== id) {
          return { openChatTabs: open, sidebarWorkOrder, splitGroups };
        }
        if (nextActive) {
          return { openChatTabs: open, sidebarWorkOrder, splitGroups, threadId: nextActive, messageId: undefined, chatDraft: false };
        }
        return { openChatTabs: open, sidebarWorkOrder, splitGroups, threadId: undefined, messageId: undefined, chatDraft: true };
      });
    },
    closeChatDraft: () => {
      const state = get();
      const activeSplitBefore = activeSplitGroupOf(state);
      const { groups: splitGroups, dissolved } = removePaneFromSplits(state.splitGroups, `draft:${MAIN_CHAT_DRAFT_ID}`);
      if (dissolved.length) {
        writeSplitGroups(splitGroups);
        let sidebarWorkOrder = state.sidebarWorkOrder;
        for (const item of dissolved) {
          const splitKey: SidebarWorkItemKey = `split:${item.group.id}`;
          const survivorKey: SidebarWorkItemKey | undefined =
            item.survivor.kind === "tab" ? `tab:${item.survivor.tabId}`
              : item.survivor.kind === "chat" ? `chat:${item.survivor.threadId}`
                : undefined;
          if (sidebarWorkOrder.includes(splitKey)) {
            sidebarWorkOrder = survivorKey ? replaceWorkKey(sidebarWorkOrder, splitKey, [survivorKey]) : removeWorkKey(sidebarWorkOrder, splitKey);
          }
        }
        writeSidebarWorkOrder(sidebarWorkOrder);
        const activeDissolved = activeSplitBefore ? dissolved.find((d) => d.group.id === activeSplitBefore.id) : undefined;
        if (activeDissolved) {
          const { survivor } = activeDissolved;
          if (survivor.kind === "tab") {
            set({ chatDraft: false, splitGroups, sidebarWorkOrder, section: "browser", activeBrowserTabId: survivor.tabId });
            return;
          }
          if (survivor.kind === "chat") {
            set({ chatDraft: false, splitGroups, sidebarWorkOrder, section: "agents", threadId: survivor.threadId });
            return;
          }
        }
        set({ splitGroups, sidebarWorkOrder });
      }
      if (!state.chatDraft) return;
      const validOpen = state.threads.length > 0
        ? pruneOpenChatTabs(state.openChatTabs, state.threads)
        : state.openChatTabs;
      const target = state.threadId && validOpen.includes(state.threadId) ? state.threadId : validOpen.at(-1);
      if (target) {
        set({ chatDraft: false, threadId: target, messageId: undefined });
        return;
      }
      const fallback = state.threads.find((thread) => thread.kind === "role_main" && !thread.handoff)
        ?? [...state.threads]
            .filter((thread) => thread.status === "active" && !thread.handoff && thread.kind !== "system_internal")
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (fallback) {
        const openChatTabs = addOpenChatTab(state.openChatTabs, fallback.id);
        writeOpenChatTabs(openChatTabs);
        set({ chatDraft: false, threadId: fallback.id, messageId: undefined, openChatTabs });
      } else {
        set({ chatDraft: false });
      }
    },
    openWebAppModal: (webAppModal) => set({ webAppModal }),
    refreshBrowserState: async () => {
      const session = get().session;
      const native = get().nativeBrowser;
      const [apps, tabs] = await Promise.all([
        // A transient failure must not wipe the sidebar's Web Apps: keep the loaded list.
        get().callSystem("browser.apps.list", {}).catch(() => undefined),
        native ? nativeTabsList(native) : podTabsList(get()).catch(() => undefined),
      ]);
      if (session === get().session) {
        if (apps) syncNativeWebApps(native, apps.apps);
        set({ ...(apps && { webApps: apps.apps }), ...(tabs && { ...browserFields(tabs), browserTabs: openTabs(tabs.tabs) }) });
      }
    },
    upsertWebApp: async (input) => {
      const { app, apps } = await get().callSystem("browser.apps.upsert", { app: input });
      syncNativeWebApps(get().nativeBrowser, apps);
      set({ webApps: apps });
      return app;
    },
    deleteWebApp: async (id) => {
      const { apps } = await get().callSystem("browser.apps.delete", { id });
      const native = get().nativeBrowser;
      syncNativeWebApps(native, apps);
      const appTabs = native ? get().browserTabs.filter((tab) => tab.appId === id) : [];
      for (const appTab of appTabs) {
        void native!.closeTab(appTab.tabId).then(({ tabs }) => set({ browserTabs: openTabs(tabs) }), () => {});
      }
      set((state) => {
        const activeAppTabs = { ...state.activeAppTabs };
        delete activeAppTabs[id];
        const appUnread = { ...state.appUnread };
        delete appUnread[id];
        const appBadges = { ...state.appBadges };
        delete appBadges[id];
        const appShortcutKey = navShortcutKeyForApp(id);
        let navShortcuts = state.navShortcuts;
        if (appShortcutKey in navShortcuts) {
          navShortcuts = { ...navShortcuts };
          delete navShortcuts[appShortcutKey];
          writeNavShortcuts(navShortcuts);
        }
        const { groups: splitGroups, dissolved } = removePaneFromSplits(state.splitGroups, `app:${id}`);
        if (dissolved.length) writeSplitGroups(splitGroups);
        let openChatTabs = state.openChatTabs;
        for (const d of dissolved) {
          if (d.survivor.kind === "chat" && !openChatTabs.includes(d.survivor.threadId)) {
            openChatTabs = addOpenChatTab(openChatTabs, d.survivor.threadId);
          }
        }
        if (openChatTabs !== state.openChatTabs) writeOpenChatTabs(openChatTabs);
        return {
          webApps: apps,
          splitGroups,
          openChatTabs,
          activeAppTabs,
          appUnread,
          appBadges,
          navShortcuts,
          ...poppedOutState(state.poppedOutTargets.filter((key) => key !== popoutKeyForApp(id))),
          ...(state.activeAppId === id && { activeAppId: undefined, ...(state.section === "app" && { section: "browser" as const }) }),
        };
      });
    },
    openBrowserTab: async (input = { activate: true }) => {
      const native = get().nativeBrowser;
      const app = input.appId ? get().webApps.find((item) => item.id === input.appId) : undefined;
      const appUrl = app && !input.url ? app.url : undefined;
      const { newTab, homeUrl, ...rpcInput } = input;
      const { tab, tabs } = native
        ? await native.openTab({ ...input, ...(appUrl && { url: appUrl }), ...(app && !homeUrl && { homeUrl: app.url }) })
        : await get().callSystem("browser.tabs.open", rpcInput);
      set((state) => {
        const sidebarWorkOrder = !input.appId
          ? computePrependWorkOrder(state, `tab:${tab.tabId}`)
          : state.sidebarWorkOrder;
        return {
          browserTabs: openTabs(tabs),
          sidebarWorkOrder,
          ...(!input.appId && { activeBrowserTabId: tab.tabId }),
          ...(!input.appId && input.activate !== false && { browserTabLastUsed: { ...state.browserTabLastUsed, [tab.tabId]: Date.now() } }),
          // Opening another tab in the Browser on screen re-locks ⌘1–9 onto it.
          ...(!input.appId && input.activate !== false && state.section === "browser" && settleNavScope("item")),
          ...(input.appId && { activeAppTabs: appTabsAfterOpen(state.activeAppTabs, input, tab, tabs) }),
        };
      });
      return tab;
    },
    closeBrowserTab: async (tabId) => {
      const closes = tabCloses;
      if (closes.ids.has(tabId)) return;
      closes.ids.add(tabId);
      closes.pending++;
      const before = get();
      const index = before.browserTabs.findIndex((tab) => tab.tabId === tabId);
      const closed = before.browserTabs[index];
      // Take the tab off screen first: the next ⌘W has to see the next tab, not wait for this close.
      set((state) => {
        const activeSplitBefore = activeSplitGroupOf(state);
        const { groups: splitGroups, dissolved } = !closed?.appId
          ? removePaneFromSplits(state.splitGroups, `tab:${tabId}`)
          : { groups: state.splitGroups, dissolved: [] };
        if (dissolved.length) writeSplitGroups(splitGroups);

        const browserTabs = state.browserTabs.filter((tab) => tab.tabId !== tabId);
        let sidebarWorkOrder = removeWorkKey(state.sidebarWorkOrder, `tab:${tabId}`);
        for (const item of dissolved) {
          const splitKey: SidebarWorkItemKey = `split:${item.group.id}`;
          const survivorKey: SidebarWorkItemKey | undefined =
            item.survivor.kind === "tab" ? `tab:${item.survivor.tabId}`
              : item.survivor.kind === "chat" ? `chat:${item.survivor.threadId}`
                : item.survivor.kind === "draft" && item.survivor.draftId === MAIN_CHAT_DRAFT_ID ? "draft"
                  : undefined;
          if (sidebarWorkOrder.includes(splitKey)) {
            sidebarWorkOrder = survivorKey ? replaceWorkKey(sidebarWorkOrder, splitKey, [survivorKey]) : removeWorkKey(sidebarWorkOrder, splitKey);
          }
        }
        if (sidebarWorkOrder !== state.sidebarWorkOrder) writeSidebarWorkOrder(sidebarWorkOrder);
        const next: Partial<HelmState> = { browserTabs, sidebarWorkOrder, splitGroups };

        // If this tab was half of the currently active Split Tab, expand the surviving half full-width!
        const activeDissolved = activeSplitBefore ? dissolved.find((d) => d.group.id === activeSplitBefore.id) : undefined;
        if (activeDissolved) {
          const { survivor } = activeDissolved;
          if (survivor.kind === "tab") {
            next.section = "browser";
            next.activeBrowserTabId = survivor.tabId;
            next.browserTabLastUsed = { ...state.browserTabLastUsed, [survivor.tabId]: Date.now() };
            return next;
          }
          if (survivor.kind === "chat") {
            next.section = "agents";
            next.threadId = survivor.threadId;
            next.chatDraft = false;
            next.messageId = undefined;
            if (!state.openChatTabs.includes(survivor.threadId)) {
              const openChatTabs = addOpenChatTab(state.openChatTabs, survivor.threadId);
              writeOpenChatTabs(openChatTabs);
              next.openChatTabs = openChatTabs;
            }
            return next;
          }
          if (survivor.kind === "app") {
            next.section = "app";
            next.activeAppId = survivor.appId;
            return next;
          }
          if (survivor.kind === "studio") {
            return next;
          }
        }

        if (closed?.appId && state.activeAppTabs[closed.appId] === tabId) {
          const at = state.browserTabs.filter((tab) => tab.appId === closed.appId).findIndex((tab) => tab.tabId === tabId);
          const remaining = browserTabs.filter((tab) => tab.appId === closed.appId);
          const fallback = remaining[Math.min(Math.max(at - 1, 0), remaining.length - 1)];
          const activeAppTabs = { ...state.activeAppTabs };
          if (fallback) activeAppTabs[closed.appId] = fallback.tabId;
          else delete activeAppTabs[closed.appId];
          next.activeAppTabs = activeAppTabs;
        }
        if (state.activeBrowserTabId === tabId) {
          const at = state.browserTabs.filter((tab) => !tab.appId).findIndex((tab) => tab.tabId === tabId);
          const browsing = browserTabs.filter((tab) => !tab.appId);
          const fallbackId = browsing[Math.min(Math.max(at, 0), browsing.length - 1)]?.tabId;
          next.activeBrowserTabId = fallbackId;
          if (fallbackId !== undefined) {
            next.browserTabLastUsed = { ...state.browserTabLastUsed, [fallbackId]: Date.now() };
          }
        }
        return next;
      });
      // Clean up any chats attached to this closed browser tab: live/waiting threads promote into Chats,
      // while idle threads stay safely stored in Chat history with a one-click "Keep chat open" toast.
      if (closed && !closed.appId) {
        const afterClose = handleAttachedTabClosed(before.attachedChats, tabId, before.runs, before.secretRequests);
        if (afterClose.next !== before.attachedChats) {
          writeAttachedChats(afterClose.next);
          set((state) => {
            let openChatTabs = state.openChatTabs;
            let sidebarWorkOrder = state.sidebarWorkOrder;
            for (const id of afterClose.promotedThreadIds) {
              openChatTabs = addOpenChatTab(openChatTabs, id);
              sidebarWorkOrder = computePrependWorkOrder({ ...state, sidebarWorkOrder }, `chat:${id}`);
            }
            if (openChatTabs !== state.openChatTabs) writeOpenChatTabs(openChatTabs);
            return { attachedChats: afterClose.next, openChatTabs, sidebarWorkOrder };
          });
          if (afterClose.promotedThreadIds.length > 0) {
            get().notify("Agent still running — moved chat to Chats");
          } else if (afterClose.savedThreadIds.length > 0) {
            const savedId = afterClose.savedThreadIds.at(-1)!;
            get().notify("Chat saved in Chat history", {
              label: "Keep chat open",
              onClick: () => {
                get().openThread(savedId, undefined, { forceStandalone: true });
                get().dismissNotice();
              },
            });
          }
        }
      }
      const optimistic = get();
      try {
        const native = before.nativeBrowser;
        const { tabs } = native ? await native.closeTab(tabId) : await before.callSystem("browser.tabs.close", { tabId });
        if (closes === tabCloses) set({ browserTabs: openTabs(tabs) });
      } catch (error) {
        closes.ids.delete(tabId);
        // Still open: put it back where it was, and on screen unless the user has moved on since.
        if (closed && closes === tabCloses) set((state) => {
          const { appId } = closed;
          return {
            ...(!state.browserTabs.some((tab) => tab.tabId === tabId) && { browserTabs: state.browserTabs.toSpliced(index, 0, closed) }),
            ...(before.activeBrowserTabId === tabId && state.activeBrowserTabId === optimistic.activeBrowserTabId && { activeBrowserTabId: tabId }),
            ...(appId && before.activeAppTabs[appId] === tabId && state.activeAppTabs[appId] === optimistic.activeAppTabs[appId]
              && { activeAppTabs: { ...state.activeAppTabs, [appId]: tabId } }),
          };
        });
        throw error;
      } finally {
        if (--closes.pending === 0) closes.ids.clear();
      }
    },
    updateBrowserTab: async (input) => {
      const native = get().nativeBrowser;
      const { tab, tabs } = native ? await native.updateTab(input) : await get().callSystem("browser.tabs.update", input);
      set({ browserTabs: openTabs(tabs) });
      return tab;
    },
    navigateBrowserTab: async (input) => {
      const native = get().nativeBrowser;
      if (native) {
        const { tab } = await native.navigateTab(input);
        get().receiveBrowserTab(tab);
        return tab;
      }
      const action = input.action === "hard-reload" ? "reload" : input.action === "stop" ? undefined : input.action;
      if (!action && input.url === undefined) {
        const existing = get().browserTabs.find((item) => item.tabId === input.tabId);
        if (existing) return existing;
      }
      const { tab } = await get().callSystem("browser.tabs.navigate", { tabId: input.tabId, ...(input.url !== undefined && { url: input.url }), ...(action && { action }) });
      get().receiveBrowserTab(tab);
      return tab;
    },
    receiveBrowserTab: (tab) => set((state) => {
      if (tabCloses.ids.has(tab.tabId)) return {};
      const known = state.browserTabs.some((item) => item.tabId === tab.tabId);
      return { browserTabs: known ? state.browserTabs.map((item) => item.tabId === tab.tabId ? tab : item) : [...state.browserTabs, tab] };
    }),
    dropBrowserTab: (tabId) => set((state) => state.browserTabs.some((item) => item.tabId === tabId)
      ? { browserTabs: state.browserTabs.filter((item) => item.tabId !== tabId) } : {}),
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
      || set(taskId ? { taskId, section: "board", sidebarFocused: false, sidebarPeekOpen: false } : { taskId })),
    openThread: (threadId, messageId, opts) => {
      const state = get();
      const place: HelmPlace = { place: "chat", id: threadId, ...(messageId && { messageId }) };
      // `forceStandalone` in a browser tab: this page itself shows the chat.
      if (isBrowserTab() && !opts?.forceStandalone && (leave(place) || (opensOwnTab(state, threadId) && showTab(place)))) return;
      // Split view and chats attached to a tab belong to Helm's own window.
      if (!opts?.forceStandalone && !isBrowserTab()) {
        const splitHit = findSplitForKey(state.splitGroups, `chat:${threadId}`);
        if (splitHit) {
          const chatSide = splitSideOfKey(splitHit, `chat:${threadId}`);
          if (chatSide) {
            state.activateSplitGroup(splitHit.id, chatSide);
            if (messageId) set({ messageId });
            return;
          }
        }
        const attached = findAttachedRecordForThread(state.attachedChats, threadId);
        if (attached) {
          if (attached.kind === "tab" && attached.tabId !== undefined && state.browserTabs.some((t) => t.tabId === attached.tabId)) {
            state.selectAttachedThread(attached.targetKey, threadId);
            state.openBrowser(attached.tabId);
            void state.updateBrowserTab({ tabId: attached.tabId, active: true }).catch(() => {});
            return;
          }
          if (attached.kind === "app" && attached.appId && state.webApps.some((a) => a.id === attached.appId)) {
            state.selectAttachedThread(attached.targetKey, threadId);
            state.openWebApp(attached.appId, attached.tabId);
            return;
          }
          if (attached.kind === "studio" && attached.studioAppId) {
            state.selectAttachedThread(attached.targetKey, threadId);
            state.openStudioApp(attached.studioAppId);
            return;
          }
        }
      }
      set((current) => {
        let splitGroups = current.splitGroups;
        const splitHit = findSplitForKey(splitGroups, `chat:${threadId}`);
        const chatSide = splitHit ? splitSideOfKey(splitHit, `chat:${threadId}`) : undefined;
        if (splitHit && chatSide && splitHit.activeSide !== chatSide) {
          splitGroups = setSplitActiveSide(splitGroups, splitHit.id, chatSide);
          writeSplitGroups(splitGroups);
        }
        const thread = current.threads.find((item) => item.id === threadId);
        const usable = !thread?.handoff && thread?.kind !== "system_internal";
        const openChatTabs = usable
          ? (current.openChatTabs.length === 0 && !current.chatDraft
            ? resolveOpenChatTabs([], current.threads, threadId, false, undefined, { allowEmpty: hasSavedOpenChatTabs() })
            : current.openChatTabs.includes(threadId) ? current.openChatTabs : addOpenChatTab(current.openChatTabs, threadId))
          : current.openChatTabs;
        if (openChatTabs !== current.openChatTabs) writeOpenChatTabs(openChatTabs);
        const sidebarWorkOrder = usable && !current.openChatTabs.includes(threadId) && !splitHit
          ? computePrependWorkOrder(current, `chat:${threadId}`)
          : current.sidebarWorkOrder;
        const now = Date.now();
        let chatLastActiveAt = touchChatActivity(current.chatLastActiveAt, threadId, now);
        if (current.section === "agents" && current.threadId && current.threadId !== threadId) {
          chatLastActiveAt = touchChatActivity(chatLastActiveAt, current.threadId, now);
        }
        writeChatLastActive(chatLastActiveAt);
        return { section: "agents", threadId, messageId, chatDraft: false, openChatTabs, sidebarWorkOrder, splitGroups, chatLastActiveAt, sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("item") };
      });
    },
    setChatListFilter: (chatListFilter) => set({ chatListFilter }),
    openChatList: (filter) => {
      const state = get();
      // Coming from elsewhere, an old search must not hide the chats being asked for.
      if (state.section !== "agents") { clearDraft(CHAT_SEARCH_DRAFT); state.openChat(); }
      set((current) => ({ ...(filter && { chatListFilter: filter }), chatListNonce: current.chatListNonce + 1 }));
    },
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
      section: "apps", appsMode: "apps", sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global"),
      studioLink: { appId, ...(pageId ? { pageId } : {}), nonce: Date.now() + Math.random() },
    })),
    clearStudioLink: (nonce) => { if (get().studioLink?.nonce === nonce) set({ studioLink: undefined }); },
    clearEntityLink: (nonce) => { if (get().entityLink?.nonce === nonce) set({ entityLink: undefined }); },
    openAutomation: (id, kind) => void (leave({ place: kind === "ui" ? "scripted" : "automations", id }) || set({
      section: "apps", appsMode: kind === "ui" ? "scripted" : "automations", sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global"),
      entityLink: { kind: "automation", id, nonce: Date.now() + Math.random() },
    })),
    openClip: (id) => void (leave({ place: "clips", id }) || set({
      section: "clips", sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global"), entityLink: { kind: "clip", id, nonce: Date.now() + Math.random() },
    })),
    // Settings has a Memory page of its own.
    openMatter: (id) => void (get().popoutTarget?.key !== "section:settings" && leave({ place: "memory", id }) || set({
      section: "settings", settingsTab: "memory", memoryEntity: id, sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global"),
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
    openApps: (mode) => void (leave({ place: mode ?? "apps" }) || set((state) => ({ section: "apps", appsMode: mode ?? state.appsMode, sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global") }))),
    openSettings: (tab) => void (leave({ place: "settings", tab }) || set((state) => ({ section: "settings", settingsTab: tab ?? state.settingsTab, sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global") }))),
    openPods: () => void (leave({ place: "settings", tab: "pods" }) || set({ section: "settings", settingsTab: "pods", sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global") })),
    openUpdates: () => void (leave({ place: "settings", tab: "updates" }) || set({ section: "settings", settingsTab: "updates", sidebarFocused: false, sidebarPeekOpen: false, ...settleNavScope("global") })),
    notify: (text, action) => set((state) => ({
      notices: [...state.notices.slice(-2), text],
      noticeActions: [...state.noticeActions.slice(-2), action],
    })),
    dismissNotice: () => set((state) => ({
      notices: state.notices.slice(1),
      noticeActions: state.noticeActions.slice(1),
    })),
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
    disconnect: () => {
      get().stop();
      if (isMainWindow()) void get().nativeBrowser?.disconnectPodBridge().catch(() => {});
      set({ ...emptySnapshot(), mode: "idle", probing: false, findingPod: false, nextRetryAt: undefined, streamOnline: false, issue: undefined,
        issueCode: undefined, hasToken: false, connectedPodId: undefined, updateClient: undefined, session: get().session + 1, ...clearedView(),
        ...popoutView(get().popoutTarget) });
    },
    start: async () => {
      get().stop();
      const begin = epoch;
      const config = await loadPodConfig();
      if (epoch !== begin) return;
      // Before anything else: connecting writes the pod list back, and the cached copy it starts with has no tokens in it.
      set({ podConfig: config, podMode: config.mode });
      // This page came from a pod, or belongs to one: that pod is the one to talk to, never another it finds nearby.
      const own = backgroundOrigin() ?? (isBrowserTab() ? window.location.origin : undefined);
      if (own) { get().connect(own); return; }
      // Local engine first, so a fresh install (or auto mode next to a remote pod) finds 127.0.0.1:4242 on the first probe.
      // A pod pinned to a remote URL stays pinned: nothing local starts.
      const { localPodRuntime, localPodAutoStart, origin } = get();
      const target = config.mode === "pinned" ? config.pinnedUrl ?? origin : origin;
      // The main window owns the local engine: a pop-out just connects to whatever is running.
      if (isMainWindow() && localPodRuntime.available() && localPodAutoStart && (config.mode === "auto" || isLoopbackUrl(target))) {
        set({ startingLocalPod: true });
        try {
          const localPod = await localPodRuntime.ensure();
          if (epoch === begin) set({ localPod });
        } catch { /* fall through to the usual probe */ } finally {
          set({ startingLocalPod: false });
        }
        if (epoch !== begin) return;
      }
      if (config.mode === "pinned" && config.pinnedUrl) {
        get().connect(config.pinnedUrl);
        return;
      }
      const best = await get().probeAndSelectFastestPod();
      // Nothing answered: keep retrying the last pod (auto mode still fails over on each retry).
      if (!best && epoch === begin) get().connect(get().origin);
    },
    probeAndSelectFastestPod: async () => {
      const begin = epoch;
      set({ findingPod: true, ...(get().mode !== "live" && { mode: "connecting", probing: true, issue: undefined, issueCode: undefined }) });
      try {
        const probes = await probeUntilFastest(candidateUrls(get().podConfig), { onProbe: (probe) => recordProbes([probe]) });
        if (epoch !== begin) return undefined;
        const best = selectFastest(probes);
        if (!best) {
          if (get().mode === "connecting") set({ mode: "offline", probing: false, issue: "No pod answered. Start helmd here or check your tailnet." });
          return undefined;
        }
        const state = get();
        if (!(state.mode === "live" && state.origin === best.baseUrl)) {
          get().connect(best.baseUrl, undefined, state.mode === "live" ? { notice: `Connected to ${podName(best.baseUrl, best.podId)} · ${latencyText(best.latencyMs)}` } : undefined);
        }
        return best;
      } finally {
        set({ findingPod: false });
      }
    },
    refreshLocalPodStatus: async () => {
      const runtime = get().localPodRuntime;
      if (!runtime.available()) return null;
      const localPod = await runtime.status();
      set({ localPod });
      return localPod;
    },
    startLocalPod: () => bootLocalPod("ensure"),
    forceRestartLocalPod: () => bootLocalPod("forceRestart"),
    stopLocalPod: async () => {
      const runtime = get().localPodRuntime;
      if (!runtime.available()) return null;
      const localPod = await runtime.stop();
      set({ localPod });
      return localPod;
    },
    setLocalPodAutoStart: (localPodAutoStart) => {
      saveLocalPodAutoStart(localPodAutoStart);
      set({ localPodAutoStart });
    },
    probeKnownPods: async () => {
      recordProbes(await probePods(candidateUrls(get().podConfig)));
    },
    setPodMode: (podMode) => {
      const { podConfig, origin } = get();
      persistPods({ ...podConfig, mode: podMode, ...(podMode === "pinned" ? { pinnedUrl: origin } : { pinnedUrl: undefined }) });
      if (podMode === "auto") void get().probeAndSelectFastestPod();
    },
    pinPod: (baseUrl, token, name) => {
      const origin = normalizeDaemonUrl(baseUrl);
      let config: SharedPodConfig = { ...get().podConfig, mode: "pinned", pinnedUrl: origin };
      if (token || !config.pods.some((pod) => pod.baseUrl === origin)) {
        config = mergePodsIntoConfig(config, [{ baseUrl: origin, ...(name && { name }), ...(token && { token }) }]);
      }
      persistPods(config);
      get().connect(origin, token);
    },
    updatePodConfig: (update) => persistPods(update(get().podConfig)),
    loadMatters: async () => {
      const session = get().session;
      const { items } = await get().call("memory.matters.list", { limit: 200, includeArchived: true });
      if (session !== get().session) return;
      set({ matters: items });
    },
    retryNow: () => { retryProbe?.(); },
    connect: (url, explicitToken, optsOrRuntime) => {
      const opts = optsOrRuntime && "describe" in optsOrRuntime ? { updateRuntime: optsOrRuntime } : (optsOrRuntime ?? {});
      const updateRuntime = opts.updateRuntime ?? desktopUpdates;
      const origin = normalizeDaemonUrl(url);
      const token = explicitToken ?? tokenForPod(get().podConfig, origin);
      saveDaemonUrl(origin);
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
        // One self-update per app: only the main window acts on update commands.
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
          get().notify(`Helm Desktop update failed. ${errorText(error)}`);
        }).finally(() => set({ clientUpdating: undefined, clientUpdateProgress: undefined }));
      };
      set({ ...emptySnapshot(), origin, mode: "connecting", probing: true, nextRetryAt: undefined, streamOnline: false,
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
      /** Stream dropped while live: if the pod itself is gone, fail over (auto mode). */
      let checking = false;
      const checkPod = async () => {
        if (checking || get().podMode !== "auto" || !get().podConfig.pods.length) return;
        checking = true;
        try {
          const probe = await probePod(origin);
          if (epoch === current && !probe.ok) await failover(origin, current);
        } finally {
          checking = false;
        }
      };
      const isLightweightPopout = () => isBrowserPopoutTarget(get().popoutTarget);
      /**
       * Start `system.update_status` without holding anything up: one sleeping paired pod delays it by seconds. Call the
       * returned function once the snapshot and its buffered events are applied. A failure leaves the status as it is.
       */
      const requestUpdateStatus = () => {
        if (isLightweightPopout()) return async () => {};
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
          const opts = { syncWebApps: isMainWindow(), lightweight: isLightweightPopout(), allRuns, knownRuns };
          const { data, missing } = await (only ? snapshotParts(live, signal, get().nativeBrowser, opts, only)
            : snapshot(live, signal, get().nativeBrowser, opts));
          if (epoch !== current) return;
          retryLater(missing);
          set((state) => ({ ...data, notLoaded: state.notLoaded.filter((part) => missing.includes(part)),
            // Keep the finished runs loaded so far; only the pod knows which ones are still live.
            ...(data.runs && { runs: mergeRuns(state.runs.filter((run) => isTerminalRunStatus(run.status)), data.runs) }),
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
          const started = performance.now();
          const health = await live.health(signal);
          if (epoch !== current) return;
          const latency = Math.max(0, Math.round(performance.now() - started));
          set((state) => ({ connectedPodId: health.podId, podLatencies: { ...state.podLatencies, [origin]: latency } }));
          pendingEvents = [];
          live.connect({
            event: receive,
            online: () => set({ streamOnline: true }),
            offline: () => {
              set({ streamOnline: false });
              if (get().mode === "live") void checkPod();
            },
            reconnect: () => {
              deltas.flush();
              set(({ streaming }) => ({ streaming: Object.fromEntries(Object.entries(streaming).map(([id, item]) => [id, { ...item, cut: true }])) }));
              if (get().mode === "live") void refreshOnce();
            },
          });
          const applyUpdateStatus = requestUpdateStatus();
          // A chat tab shows one chat: its messages show with the lists instead of after them.
          // Opening it loads them once more, for what arrived before the event stream was up.
          const chat = tabThread() as ThreadId | undefined;
          const chatPage = chat && live.call("threads.messages", { threadId: chat, ...messagePage(origin) }, signal).catch(() => undefined);
          const { data, missing } = await snapshot(live, signal, get().nativeBrowser, { syncWebApps: isMainWindow(), lightweight: isLightweightPopout() });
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
          // Hand Helm Desktop's native tabs to this pod's agents (loopback pods pair via helmd's owner token). Main window only.
          if (isMainWindow()) void get().nativeBrowser?.connectPodBridge({ origin, ...(token && { token }) }).catch(() => {});
          if (opts.notice) get().notify(opts.notice);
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
          // Auto mode: an unreachable pod hands over to another healthy pod instead of waiting.
          if (delay !== undefined) void failover(origin, current);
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
      const { items, nextCursor } = await get().call("threads.messages", { threadId, ...messagePage(get().origin) });
      if (session !== get().session) return;
      set((state) => ({
        messages: withCachedMessages(state.messages, threadId, (state.messages[threadId] ?? []).reduce(upsert, items), state.threadId),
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
      const { runId } = await get().callSystem("run.dispatch", { threadId });
      get().notify("Retrying the agent run…");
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
        if (routed.action === "ignore" || !routed.matchedRuleId) {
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
  return `Agent run failed: ${detail ? (detail.length > 200 ? `${detail.slice(0, 200)}…` : detail) : "unknown error"}`;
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

// Helm Desktop: tabs live in Electron's native browser.
{
  const native = getDesktopBridge()?.browser;
  if (native) useHelmStore.getState().bindNativeBrowser(native);
}

/* ------------------------------------------------------------------------ */
/* Whole-app Back / Forward history (see `lib/nav-history.ts`)              */
/* ------------------------------------------------------------------------ */

/** What history entries can still land on (and their names for tooltips). */
export function navWorld(state: HelmState): NavWorld {
  return {
    webApps: state.webApps, browserTabs: state.browserTabs, activeAppTabs: state.activeAppTabs,
    tasks: state.tasks, history: state.history, threads: state.threads,
  };
}

/**
 * The Browser / Web App page on screen (its `WebContentsView` is showing): tab-scoped Back / Forward step its own
 * page history. Undefined on native views, the Browser start page and a popped-out Web App's placeholder.
 */
export function navTab(state: HelmState): PodBrowserTab | undefined {
  // The main window shows a placeholder for a popped-out Web App / Browser; the pop-out window itself shows the page.
  if (!state.popoutTarget) {
    const activeSplit = activeSplitGroupOf(state);
    if (activeSplit) {
      const focusedPane = activeSplit[activeSplit.activeSide];
      const tabId = nativeTabIdForPane(focusedPane, state);
      if (tabId !== undefined) return state.browserTabs.find((tab) => tab.tabId === tabId);
      // If focused pane is Chat / Draft / Studio, return undefined so browser shortcuts don't hijack typing.
      return undefined;
    }
    if (state.section === "app" && state.activeAppId && state.poppedOutApps.includes(state.activeAppId)) return undefined;
    if (state.section === "browser" && isTargetPoppedOut(state.poppedOutTargets ?? [], "section:browser")) return undefined;
  }
  return state.section === "app" || state.section === "browser" ? currentTab(state) : undefined;
}

export interface NavButtonState {
  /** App stack only — never the tab on screen's `canGoBack` / `canGoForward`. */
  canBack: boolean;
  canForward: boolean;
  /** Where the app-stack step lands (tooltip). */
  backLabel?: string;
  forwardLabel?: string;
}

/** Enabled state + destination names for the sidebar's ‹ › (the app stack only). */
export function navButtonState(state: HelmState): NavButtonState {
  const world = navWorld(state);
  const current = locationOf(state);
  const back = peekNavHistory(state.navHistory, "back", world, current);
  const forward = peekNavHistory(state.navHistory, "forward", world, current);
  return {
    canBack: !!back, canForward: !!forward,
    ...(back && { backLabel: navLocationLabel(back, world) }),
    ...(forward && { forwardLabel: navLocationLabel(forward, world) }),
  };
}

const NAV_TRACKED_KEYS = [
  "section", "activeAppId", "activeAppTabs", "activeBrowserTabId", "browserTabs", "taskId", "threadId", "settingsTab",
] as const satisfies readonly (keyof HelmState)[];

/** Record one navigation (no-op while Back / Forward is restoring a location). */
export function recordNavigation(state: HelmState = useHelmStore.getState()): void {
  const loc = locationOf(state);
  const prevRecent = state.recentLocations;
  const alreadyTop = prevRecent[0] && sameLocation(prevRecent[0], loc);
  const recentLocations = alreadyTop
    ? prevRecent
    : [loc, ...prevRecent.filter((item) => !sameLocation(item, loc))].slice(0, 20);
  if (restoringNav) {
    if (!alreadyTop) useHelmStore.setState({ recentLocations });
    return;
  }
  const next = recordNavLocation(state.navHistory, loc);
  if (next !== state.navHistory || !alreadyTop) {
    useHelmStore.setState({ ...(next !== state.navHistory && { navHistory: next }), recentLocations });
  }
}

/** Follow navigation anywhere in Helm into `navHistory` (call once from the shell). Returns a stop function. */
export function startNavHistoryTracking(): () => void {
  let last: Partial<Record<(typeof NAV_TRACKED_KEYS)[number], unknown>> = {};
  const observe = (state: HelmState) => {
    // Streaming deltas and other unrelated updates keep every tracked field's identity: skip them cheaply.
    if (NAV_TRACKED_KEYS.every((key) => last[key] === state[key])) return;
    last = Object.fromEntries(NAV_TRACKED_KEYS.map((key) => [key, state[key]]));
    recordNavigation(state);
  };
  observe(useHelmStore.getState());
  return useHelmStore.subscribe(observe);
}

/** Whether this build can pop targets out into their own windows (a native browser, or the shell's pop-out bridge). */
export function canPopOut(state: Pick<HelmState, "nativeBrowser">): boolean {
  return !!state.nativeBrowser || !!getDesktopBridge()?.popout;
}

/**
 * Whether the main window has handed `key` to a pop-out window (it shows a placeholder there instead).
 * Always false inside a pop-out window. Web Apps also honour the legacy `poppedOutApps` list.
 */
export function shownElsewhere(state: Pick<HelmState, "popoutTarget" | "poppedOutTargets" | "poppedOutApps">, key: PopoutKey): boolean {
  if (state.popoutTarget) return false;
  if (isTargetPoppedOut(state.poppedOutTargets ?? [], key)) return true;
  const target = parsePopoutKey(key);
  return target?.kind === "app" && (state.poppedOutApps ?? []).includes(target.appId);
}
