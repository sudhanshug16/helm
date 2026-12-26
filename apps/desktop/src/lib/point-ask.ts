/**
 * Point & Ask, renderer side. The Electron main process owns the overlay and floating popover; this
 * module owns everything that needs the pod: it posts the question with `threads.send` over the
 * store's existing connection, and streams the reply back to the popover by watching the store
 * (messages, streaming deltas, runs) — no second SSE / WebSocket connection.
 */
import { PendingId, type Attachment, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { applyEvent, defaultRoleOf, errorText, upsert, useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  getDesktopBridge,
  type DesktopPointAskRegistration,
  type DesktopPointAskSubmit,
  type DesktopReservedShortcut,
} from "./desktop-bridge";
import { getCachedDictationConfig, toggleDictation } from "./dictation-recorder";
import {
  formatPointMessage,
  parsePointContext,
  pointContextLabel,
  pointToolStatus,
  readPointAskConfig,
  type PointAskConfig,
  type PointChatMessage,
  type PointChatSnapshot,
} from "./point-context";
import {
  attachedKeyForApp, attachedKeyForStudio, attachedKeyForTab,
} from "./attached-chats";
import { addOpenChatTab, writeOpenChatTabs } from "./open-chat-tabs";
import { chatIdFor, postMessage } from "./post-message";
import { noteDiagnostic } from "./renderer-diagnostics";
import { resolveTheme, useThemePref } from "./theme";

/* ------------------------------ configuration ----------------------------- */

/** The Dictate & Paste hotkey, which Point & Ask must not reuse. */
export function reservedHotkeys(dictation: { enabled?: boolean; shortcut?: string } | undefined): DesktopReservedShortcut[] {
  if (!dictation?.enabled) return [];
  return [
    { label: "Dictate & Paste", shortcut: dictation.shortcut?.trim() ?? "" },
  ].filter((entry) => entry.shortcut);
}

let lastRegistration: DesktopPointAskRegistration | undefined;

export function getLastPointAskRegistration(): DesktopPointAskRegistration | undefined {
  return lastRegistration;
}

/** Push the Point & Ask hotkey, agents and theme to the main process. */
export async function syncPointAsk(config: PointAskConfig = readPointAskConfig()): Promise<DesktopPointAskRegistration | undefined> {
  const api = getDesktopBridge()?.pointAsk;
  if (!api) return undefined;
  const store = useHelmStore.getState();
  const dictation = getCachedDictationConfig();
  const preferred = defaultRoleOf(store);
  try {
    lastRegistration = await api.configure({
      enabled: config.enabled,
      shortcut: config.shortcut,
      reserved: reservedHotkeys(dictation),
      agents: preferred ? [{ id: preferred.id, name: "Helm" }] : [],
      ...(preferred && { agentRoleId: preferred.id }),
      dictationAvailable: dictation?.enabled === true,
      theme: resolveTheme(useThemePref.getState().theme),
    });
  } catch (error) {
    lastRegistration = { ok: false, registered: false, shortcut: config.shortcut, error: errorText(error) };
  }
  return lastRegistration;
}

/** Command Palette / Settings: open the pointing overlay. */
export async function startPointAsk(): Promise<void> {
  const api = getDesktopBridge()?.pointAsk;
  if (!api) throw new Error("Point & Ask needs Helm Desktop.");
  const res = await api.start();
  if (!res.ok) throw new Error(res.error ?? "Could not start Point & Ask.");
}

/* ------------------------------ live snapshot ----------------------------- */

const ACTIVE_RUN = new Set(["queued", "running"]);

/** Owner-visible text of a message: the question without its `<helm_point_context>` block. */
function visibleText(message: ThreadMessage): string {
  return message.authorType === "agent" ? message.content.trim() : parsePointContext(message.content).body.trim();
}

/**
 * The mini-chat state for one Point & Ask thread, from the store. `optimistic` are questions the
 * popover already shows that the pod has not echoed yet.
 */
export function buildPointChatSnapshot(input: {
  state: Pick<HelmState, "messages" | "streaming" | "runs">;
  sessionId: string;
  threadId?: string;
  agentName?: string;
  sending?: boolean;
  error?: string;
  optimistic?: readonly string[];
}): PointChatSnapshot {
  const { state, sessionId, threadId, agentName } = input;
  const base = { sessionId, ...(threadId && { threadId }), ...(agentName && { agentName }) };
  const thread = threadId ? [...(state.messages[threadId] ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [];
  const messages: PointChatMessage[] = [];
  for (const message of thread) {
    if (message.authorType === "system") continue;
    const text = visibleText(message);
    if (!text) continue;
    messages.push({ id: message.id, role: message.authorType === "agent" ? "agent" : "owner", text });
  }
  for (const pending of input.optimistic ?? []) messages.push({ id: `pending_${messages.length}`, role: "owner", text: pending });
  const streams = threadId ? Object.entries(state.streaming).filter(([, item]) => item.threadId === threadId) : [];
  for (const [id, item] of streams) {
    if (item.text.trim()) messages.push({ id, role: "agent", text: item.text, streaming: true });
  }

  if (input.error) return { ...base, phase: "error", error: input.error, messages };
  if (input.sending) return { ...base, phase: "sending", status: "Sending…", messages };

  const runs = threadId ? state.runs.filter((run) => run.threadId === threadId) : [];
  const latest = [...runs].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "")).at(-1);
  // Live tool calls of the streaming reply first (newest wins), then any persisted running call.
  const liveTools = streams.flatMap(([, item]) => Object.values(item.toolCalls ?? {}));
  const runningTool = [...liveTools].reverse().find((call) => call.status === "running")
    ?? [...thread].reverse().flatMap((message) => message.toolCalls).find((call) => call.status === "running");
  const blockedTool = [...thread].reverse().flatMap((message) => message.toolCalls).find((call) => call.status === "blocked");
  const lastIsOwner = messages.at(-1)?.role === "owner";
  if (latest?.status === "waiting_decision" || (blockedTool && latest && !ACTIVE_RUN.has(latest.status) && latest.status !== "completed")) {
    return { ...base, phase: "waiting", status: "Needs your decision in Helm", messages };
  }
  if (latest?.status === "failed") return { ...base, phase: "error", error: latest.error ?? "The agent run failed.", messages };
  if (latest && ACTIVE_RUN.has(latest.status)) {
    const status = runningTool ? pointToolStatus(runningTool.tool) : streams.some(([, item]) => item.text.trim()) ? undefined : "Thinking…";
    return { ...base, phase: "working", ...(status && { status }), messages };
  }
  // Woken but the run hasn't been reported yet.
  if (lastIsOwner) return { ...base, phase: "working", status: "Thinking…", messages };
  return { ...base, phase: "done", messages };
}

/* ------------------------------- sessions --------------------------------- */

interface PointSessionState {
  sessionId: string;
  threadId?: ThreadId;
  agentName?: string;
  sending: boolean;
  error?: string;
  optimistic: string[];
  /** A question reached the chat, so the pointed-at element and screenshot are already in it. */
  asked: boolean;
  /** Keeps a question's id while it is unclear whether it arrived: asking the same again posts it once. */
  pending: PendingId<"message">;
  unsubscribe?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, PointSessionState>();

function push(session: PointSessionState): void {
  const api = getDesktopBridge()?.pointAsk;
  if (!api) return;
  const chat = buildPointChatSnapshot({
    state: useHelmStore.getState(),
    sessionId: session.sessionId,
    ...(session.threadId && { threadId: session.threadId }),
    ...(session.agentName && { agentName: session.agentName }),
    sending: session.sending,
    ...(session.error && { error: session.error }),
    optimistic: session.optimistic,
  });
  api.update({ sessionId: session.sessionId, chat });
}

function schedulePush(session: PointSessionState): void {
  if (session.timer) return;
  session.timer = setTimeout(() => {
    session.timer = undefined;
    if (sessions.get(session.sessionId) === session) push(session);
  }, 60);
}

function watch(session: PointSessionState): void {
  if (session.unsubscribe) return;
  session.unsubscribe = useHelmStore.subscribe((state, prev) => {
    if (state.messages !== prev.messages || state.streaming !== prev.streaming || state.runs !== prev.runs) schedulePush(session);
  });
}

function endSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.unsubscribe?.();
  clearTimeout(session.timer);
  sessions.delete(sessionId);
}

/** `file://` URL for a local screenshot path (POSIX or Windows). */
export function fileUrl(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const encoded = normalized.split("/").map((part, index) => (index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part))).join("/");
  return `file://${normalized.startsWith("/") ? "" : "/"}${encoded}`;
}

/** How long the question waits for its screenshot to reach the pod before going out with the local file instead. */
const UPLOAD_TIMEOUT_MS = 20_000;

/** The screenshot as stored on the connected pod, so remote pods and Chat can show it; undefined when it can't be. */
async function uploadScreenshot(bytes: Uint8Array<ArrayBuffer> | undefined, name: string): Promise<Attachment | undefined> {
  if (!bytes?.byteLength) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stored = await Promise.race([
      useHelmStore.getState().uploadAttachment(new File([bytes], name, { type: "image/png" })),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The upload timed out.")), UPLOAD_TIMEOUT_MS); }),
    ]);
    return { ...stored, kind: "screenshot" };
  } catch (error) {
    noteDiagnostic("dictation", "point & ask screenshot upload failed", { error: errorText(error) }, "warn");
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Post a Point & Ask question. The first message of a session opens a fresh side chat with the
 * Helm and carries the `<helm_point_context>` block + screenshot attachment (stored on the pod, or a
 * `file://` link when the pod can't take uploads); follow-ups go to the same thread as plain text.
 */
export async function submitPointAsk(payload: DesktopPointAskSubmit): Promise<void> {
  const text = payload.text?.trim();
  if (!payload.sessionId || !text) return;
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = { sessionId: payload.sessionId, sending: false, optimistic: [], asked: !!payload.threadId, pending: new PendingId("message") };
    sessions.set(payload.sessionId, session);
  }
  if (payload.threadId && !session.threadId) session.threadId = payload.threadId as ThreadId;
  session.sending = true;
  session.error = undefined;
  session.optimistic.push(text);
  push(session);
  try {
    const store = useHelmStore.getState();
    if (store.mode !== "live") throw new Error("Helm isn't connected to a pod right now.");
    const role = defaultRoleOf(store);
    if (!role && !session.threadId) throw new Error("Connect Helm to a model before starting a chat.");
    if (role && !session.agentName) session.agentName = "Helm";
    const first = !session.asked;
    const messageId = session.pending.for(text);
    const { target } = payload;
    const screenshot = first && target ? payload.screenshot : undefined;
    const screenshotName = target ? `${pointContextLabel(target)} screenshot`.replace(/[\\/:*?"<>|]+/g, " ").slice(0, 116) + ".png" : "";
    const uploading = uploadScreenshot(screenshot?.bytes, screenshotName);
    if (!session.threadId) {
      const title = target ? `Ask · ${pointContextLabel(target)}`.slice(0, 80) : text.slice(0, 70);
      const { thread } = await store.call("threads.create", { id: chatIdFor(messageId), kind: "side_chat", title });
      useHelmStore.setState((current) => ({ threads: upsert(current.threads, thread) }));
      session.threadId = thread.id;
      // Attach conversations started on a Helm Browser tab, Web App, or Studio App directly to that tab/app
      // so they appear in the attached Ask Helm side pane (and never duplicate in the Chats list).
      // Questions asked on Helm internal pages (Board, Settings, Clips…) or outside Helm remain standalone chats.
      if (target?.source === "helm-tab") {
        if (target.appId) {
          store.attachThreadToTarget({
            targetKey: attachedKeyForApp(target.appId),
            kind: "app",
            appId: target.appId,
            ...(target.tabId !== undefined && { tabId: target.tabId }),
            threadId: thread.id,
            openPane: true,
            ...(target.url && { sourceUrl: target.url }),
            sourceTitle: target.windowTitle ?? target.appName ?? pointContextLabel(target),
          });
        } else if (target.tabId !== undefined) {
          store.attachThreadToTarget({
            targetKey: attachedKeyForTab(target.tabId),
            kind: "tab",
            tabId: target.tabId,
            threadId: thread.id,
            openPane: true,
            ...(target.url && { sourceUrl: target.url }),
            sourceTitle: target.windowTitle ?? target.appName ?? pointContextLabel(target),
          });
        }
      } else if (
        target?.source === "helm-shell"
        && store.section === "apps"
        && store.appsMode === "apps"
        && store.viewDetail?.section === "apps"
        && store.viewDetail.entityId.startsWith("app_")
      ) {
        store.attachThreadToTarget({
          targetKey: attachedKeyForStudio(store.viewDetail.entityId),
          kind: "studio",
          studioAppId: store.viewDetail.entityId,
          threadId: thread.id,
          openPane: true,
          sourceTitle: store.viewDetail.title ?? target.windowTitle ?? "Studio App",
        });
      } else {
        // Standalone chat (Board, Settings, Clips, Chat, or external OS app): put right at the top of the sidebar.
        store.prependNewSidebarWork(`chat:${thread.id}`);
        useHelmStore.setState((current) => {
          const openChatTabs = addOpenChatTab(current.openChatTabs, thread.id);
          if (openChatTabs !== current.openChatTabs) writeOpenChatTabs(openChatTabs);
          return { openChatTabs };
        });
      }
    }
    const stored = await uploading;
    const attachments: Attachment[] = stored ? [stored] : screenshot ? [{
      id: `point_${payload.sessionId}`,
      kind: "screenshot",
      name: screenshotName,
      mimeType: "image/png",
      url: fileUrl(screenshot.path),
      sizeBytes: screenshot.sizeBytes,
    }] : [];
    const content = first && target ? formatPointMessage({
      question: text, target,
      ...(screenshot && { screenshot: { width: screenshot.width, height: screenshot.height, ...(!stored && { path: screenshot.path }) } }),
    }) : text;
    watch(session);
    const message = await postMessage(store.call, { threadId: session.threadId, messageId, content, attachments, wake: true });
    session.pending.clear(messageId);
    session.asked = true;
    useHelmStore.setState((current) => applyEvent(current, { type: "message.created", message }));
    session.optimistic = session.optimistic.filter((item) => item !== text);
    session.sending = false;
    noteDiagnostic("dictation", "point & ask sent", {
      first, source: target?.source, kind: target?.kind, chars: content.length, screenshot: Boolean(screenshot), uploaded: Boolean(stored),
    });
  } catch (error) {
    session.sending = false;
    session.optimistic = session.optimistic.filter((item) => item !== text);
    session.error = errorText(error);
    noteDiagnostic("dictation", "point & ask failed", { error: session.error }, "warn");
  }
  push(session);
}

/** Listen for main-process Point & Ask events; returns a cleanup. */
export function installPointAskBridge(): () => void {
  const api = getDesktopBridge()?.pointAsk;
  if (!api) return () => {};
  const offs = [
    api.onSubmit((payload) => { void submitPointAsk(payload); }),
    api.onOpenThread(({ threadId }) => {
      if (typeof threadId === "string" && threadId) useHelmStore.getState().openThread(threadId as ThreadId);
    }),
    api.onDictate(({ sessionId }) => {
      void toggleDictation({
        appName: "Point & Ask",
        onText: (text) => { if (text.trim()) api.update({ sessionId, insertText: text }); },
      }).catch((error) => useHelmStore.getState().notify(`Dictation failed: ${errorText(error)}`));
    }),
    api.onClosed(({ sessionId }) => endSession(sessionId)),
  ];
  return () => {
    for (const off of offs) off();
    for (const id of [...sessions.keys()]) endSession(id);
  };
}
