/**
 * Point & Ask, renderer side. The Electron main process owns the overlay and floating popover; this
 * module owns everything that needs the pod: it posts the question with `threads.send` over the
 * store's existing connection, and streams the reply back to the popover by watching the store
 * (messages, streaming deltas, runs) — no second SSE / WebSocket connection.
 */
import type { AgentRole, Attachment, ThreadId, ThreadMessage } from "@helm/protocol";
import { applyEvent, errorText, upsert, useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  getDesktopBridge,
  type DesktopPointAskRegistration,
  type DesktopPointAskSubmit,
  type DesktopReservedShortcut,
} from "./desktop-bridge";
import { getCachedDictationConfig, resolveVoiceAgent, toggleDictation } from "./dictation-recorder";
import {
  formatPointMessage,
  parsePointContext,
  pointAppLabel,
  pointToolStatus,
  readPointAskConfig,
  type PointAgentOption,
  type PointAskConfig,
  type PointChatMessage,
  type PointChatSnapshot,
} from "./point-context";
import { noteDiagnostic } from "./renderer-diagnostics";
import { resolveTheme, useThemePref } from "./theme";

/* ------------------------------ configuration ----------------------------- */

/** Dictate & Paste / Talk to Agent hotkeys Point & Ask must not reuse. */
export function reservedHotkeys(dictation: { enabled?: boolean; shortcut?: string; agentShortcut?: string } | undefined): DesktopReservedShortcut[] {
  if (!dictation?.enabled) return [];
  return [
    { label: "Dictate & Paste", shortcut: dictation.shortcut?.trim() ?? "" },
    { label: "Talk to Agent", shortcut: dictation.agentShortcut?.trim() ?? "" },
  ].filter((entry) => entry.shortcut);
}

/** Composer agent choices: the preferred agent first, then every other permanent agent. */
export function pointAgentOptions(roles: readonly AgentRole[], preferred?: AgentRole): PointAgentOption[] {
  const rest = roles.filter((role) => role.kind === "permanent" && role.id !== preferred?.id);
  return [...(preferred ? [preferred] : []), ...rest].slice(0, 30).map((role) => ({ id: role.id, name: role.name }));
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
  const preferred = resolveVoiceAgent(store, config.agentRoleId || dictation?.agentRoleId);
  try {
    lastRegistration = await api.configure({
      enabled: config.enabled,
      shortcut: config.shortcut,
      reserved: reservedHotkeys(dictation),
      agents: pointAgentOptions(store.roles, preferred),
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

/**
 * Post a Point & Ask question. The first message of a session opens a fresh side chat with the
 * chosen agent and carries the `<helm_point_context>` block + screenshot attachment; follow-ups go
 * to the same thread as plain text.
 */
export async function submitPointAsk(payload: DesktopPointAskSubmit): Promise<void> {
  const text = payload.text?.trim();
  if (!payload.sessionId || !text) return;
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = { sessionId: payload.sessionId, sending: false, optimistic: [] };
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
    const role = resolveVoiceAgent(store, payload.agentRoleId || readPointAskConfig().agentRoleId || getCachedDictationConfig()?.agentRoleId);
    if (!role && !session.threadId) throw new Error("Create an agent first — there is no default agent to ask.");
    if (role && !session.agentName) session.agentName = role.name;
    const first = !session.threadId;
    if (!session.threadId) {
      const title = `Point & Ask · ${pointAppLabel(payload.target)}`.slice(0, 80);
      const { thread } = await store.call("threads.create", { roleId: role!.id, kind: "side_chat", title });
      useHelmStore.setState((current) => ({ threads: upsert(current.threads, thread) }));
      session.threadId = thread.id;
    }
    const content = first ? formatPointMessage({ question: text, target: payload.target, ...(payload.screenshot && { screenshot: payload.screenshot }) }) : text;
    const attachments: Attachment[] = first && payload.screenshot ? [{
      id: `point_${payload.sessionId}`,
      kind: "screenshot",
      name: `${pointAppLabel(payload.target)} screenshot.png`.slice(0, 120),
      mimeType: "image/png",
      url: fileUrl(payload.screenshot.path),
      sizeBytes: payload.screenshot.sizeBytes,
    }] : [];
    watch(session);
    const { message } = await store.call("threads.send", { threadId: session.threadId, content, attachments, wake: true });
    useHelmStore.setState((current) => applyEvent(current, { type: "message.created", message }));
    session.optimistic = session.optimistic.filter((item) => item !== text);
    session.sending = false;
    noteDiagnostic("dictation", "point & ask sent", {
      first, source: payload.target.source, kind: payload.target.kind, chars: content.length, screenshot: Boolean(payload.screenshot),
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
