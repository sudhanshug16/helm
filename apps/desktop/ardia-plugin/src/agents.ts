// Agents in Ardia's tabs: this plugin's end of helmd's `/ws/chrome-ext`. See docs/ardia/agents-bridge.md for which tabs and why.
import { attach, detach, detached, event as cdpEvent, send as cdpSend } from "ardia/cdp";
import { call, windows as ardiaWindows } from "ardia/browser";
import { notify, registerSlot, unregister } from "ardia/chrome";
import { closed as socketClosed, close as closeSocket, message, send, websocket } from "ardia/net";
import { activate, active, activeChanged, close, closed, list, navigate, open, updated } from "ardia/tabs";
import { checkAddress, runStep, type Dialog, type Step } from "./agent-actions";
import { helm } from "./store";

type Tab = { id: string; url: string; title: string; favicon: string | null; active: boolean; private: boolean; loading: boolean; asleep: boolean; discarded: boolean; unloaded: boolean };
/** A tab agents may use. `opened`: an agent opened it, so an agent may close it. */
type Held = { number: number; opened: boolean; at: string; paused: boolean; busy: boolean; row?: Promise<number>; told?: string };
type Session = { id: number; idle?: ReturnType<typeof setTimeout>; dialog?: Dialog; onDialog?: (dialog: Dialog) => void };

const IDLE_MS = 30_000;
/** On the global object: the row view loads its own copy of this file. */
const held: Map<string, Held> = ((globalThis as any).__helmHeld ??= new Map());
const sessions = new Map<string, Session>();
// helmd numbers tabs across every browser it talks to, and an agent may still hold a number from before a reload.
let next = 1_000_000_000 + (Math.floor(Date.now() / 1000) % 1_000_000) * 1000;
let socket = 0, ready = false, connecting = false, wait = 1000;
let early: { id: number; data: string }[] = [];

/** Whether agents may use this tab. */
export const agentsHold = (id: string) => held.has(id);

const pause = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });
const find = (id: string) => (list() as Tab[]).find((tab) => tab.id === id);
const byNumber = (number: number) => [...held].find(([, item]) => item.number === number)?.[0];
const say = (frame: Record<string, unknown>) => { if (ready) send(socket, JSON.stringify(frame)).catch((error) => console.warn("[helm] agent bridge", String(error))); };
const allowed = (url: string) => { if (url !== "about:blank") checkAddress(url, helm.link.addresses); };

function info(tab: Tab, item: Held) {
  // The person may have gone somewhere agents may not see: then neither the address nor the title is theirs to know.
  try { allowed(tab.url || "about:blank"); } catch { return { tabId: item.number, windowId: 1, url: "about:blank", title: "", active: tab.active, delegated: true, delegatedAt: item.at }; }
  return { tabId: item.number, windowId: 1, url: tab.url || "about:blank", title: tab.title, ...(tab.favicon && tab.favicon.length < 2000 ? { favIconUrl: tab.favicon } : {}), active: tab.active, delegated: true, delegatedAt: item.at };
}

/** The tab as it is now, or the reason an agent may not touch it. Asked before every single DevTools command. */
function usable(id: string): Tab {
  const item = held.get(id), tab = find(id);
  if (!item || !tab) throw new Error("This tab is not shared with Helm.");
  if (item.paused) throw new Error("Human takeover is active");
  if (tab.private) throw new Error("Private tabs can't be used by an agent.");
  allowed(tab.url || "about:blank");
  return tab;
}

function hold(tab: Tab, opened: boolean): Held {
  const item: Held = { number: next++, opened, at: new Date().toISOString(), paused: false, busy: false };
  item.row = registerSlot({ slot: "sidebar.tabRow", key: tab.id, mode: "wrap", view: "src/agent-row.tsx", props: { tabId: tab.id } });
  held.set(tab.id, item);
  return item;
}

function letGo(id: string, tell?: string) {
  const item = held.get(id);
  if (!item) return;
  held.delete(id);
  item.row?.then((handle) => unregister(handle)).catch(() => {});
  void endSession(id);
  if (tell) say({ type: "revoke_tab", tabId: item.number, reason: tell });
}

async function endSession(id: string) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  clearTimeout(session.idle);
  await detach(session.id).catch(() => {});
}

/** One tab at a time, so that opening several at once still sees how many there are. */
let opening: Promise<unknown> = Promise.resolve();
function sessionFor(id: string): Promise<Session> {
  const turn = opening.then(() => openSession(id));
  opening = turn.catch(() => {});
  return turn;
}

function rest(id: string, session: Session) {
  clearTimeout(session.idle);
  // A page waiting on a dialog must keep the session that saw it: a new one could not answer.
  if (sessions.get(id) === session && !session.dialog) session.idle = setTimeout(() => { if (sessions.get(id) === session && !held.get(id)?.busy) void endSession(id); }, IDLE_MS);
}

async function openSession(id: string): Promise<Session> {
  const there = sessions.get(id);
  if (there) { clearTimeout(there.idle); return there; }
  const tab = usable(id);
  if (tab.asleep || tab.discarded || tab.unloaded) {
    // A tab without a page has nothing to reload, so it is sent to its own address, as Ardia wakes one itself.
    if (tab.discarded) await call("tabs.reload", { tab: id }).catch(() => navigate(id, tab.url));
    else await navigate(id, tab.url);
    for (let i = 0; i < 100 && (find(id)?.asleep || find(id)?.unloaded || find(id)?.loading); i++) await pause(100);
  }
  // Ardia allows a plugin eight sessions: end the longest unused one first.
  if (sessions.size >= 7) { const spare = [...sessions.keys()].find((key) => !held.get(key)?.busy && !sessions.get(key)?.dialog); if (spare) await endSession(spare); }
  let made: { session: number } | undefined;
  for (let i = 0; !made; i++) {
    try { made = await attach(id); } catch (error) {
      // A tab that was just opened has no page for a moment.
      if (i >= 30 || !/no page open/i.test(String(error))) throw new Error(/no page open/i.test(String(error)) ? "This tab's page can't be used by an agent. If it uses the Safari engine, switch it to Chromium." : String(error));
      await pause(100); usable(id);
    }
  }
  const session: Session = { id: made.session };
  sessions.set(id, session);
  await cdpSend(session.id, "Page.enable", {}, null);
  return session;
}

async function act(request: { id: string; tabId: number; action: Step; timeoutMs?: number }) {
  const began = Date.now(), id = byNumber(request.tabId), item = id ? held.get(id) : undefined;
  const result: Record<string, unknown> = { requestId: request.id, ok: false };
  if (!id || !item) return { ...result, error: "This tab is not shared with Helm." };
  if (item.busy) return { ...result, error: "Another agent action is active on this tab" };
  item.busy = true; helm.changed();
  let timer: ReturnType<typeof setTimeout> | undefined, over = false, session: Session | undefined;
  // From the moment it was asked: helmd gives up on time too, and a step done after that would be done twice.
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => { over = true; fail(new Error("Browser action timed out")); }, request.timeoutMs ?? 15_000); });
  late.catch(() => {});
  try {
    usable(id);
    session = await Promise.race([sessionFor(id), late]);
    const live = session;
    if (live.dialog && request.action.kind !== "dialog") return { ...result, dialog: live.dialog, error: "A dialog is open on this page. Answer it first." };
    // Half a page reads like a whole one, so a page that is still loading gets a moment. Some never finish.
    if (request.action.kind !== "dialog") for (let i = 0; i < 30 && !over && usable(id).loading && !live.dialog; i++) await pause(100);
    const cdp = async (method: string, params: Record<string, unknown> = {}) => {
      if (over) throw new Error("Browser action timed out");
      usable(id);
      return ((await cdpSend(live.id, method, params, null)) as { result: any }).result;
    };
    const picture = async (options: { quality: number; maxEdge: number }) => {
      if (over) throw new Error("Browser action timed out");
      usable(id);
      try { return ((await call("tabs.screenshot", { tab: id, format: "jpeg", ...options })) as { data?: string }).data; }
      catch (error) { if (/over the most|ask for less|too (large|big)/i.test(String(error))) return undefined; throw error; }
    };
    const opened = new Promise<{ dialog: Dialog }>((done) => { live.onDialog = (dialog) => done({ dialog }); });
    const undo = async (method: string, params: Record<string, unknown> = {}) => ((await cdpSend(live.id, method, params, null)) as { result: any }).result;
    const step = runStep(request.action, { cdp, undo, picture, pause, now: Date.now, allowed });
    step.catch(() => {});
    const done = await Promise.race([step, opened, late]);
    if (request.action.kind === "dialog") live.dialog = undefined;
    const tab = usable(id);
    return { ...result, ok: true, ...done, url: tab.url, title: tab.title, durationMs: Date.now() - began };
  } catch (error) {
    return { ...result, error: String(error instanceof Error ? error.message : error).slice(0, 500), durationMs: Date.now() - began };
  } finally {
    clearTimeout(timer);
    item.busy = false; helm.changed();
    if (session) { session.onDialog = undefined; rest(id, session); }
  }
}

async function hear(raw: string) {
  const frame = JSON.parse(raw);
  switch (frame.type) {
    case "auth_ok":
      ready = true; wait = 1000;
      for (const [id, item] of held) {
        item.told = undefined;
        tell(id);
        if (item.paused) say({ type: "human_takeover", tabId: item.number, initiatedBy: "agent", reason: "Waiting for the person", active: true });
      }
      break;
    case "auth_failed": closeSocket(socket); break;
    case "ping": say({ type: "pong", nonce: frame.nonce }); break;
    case "list_tabs":
      say({ type: "tabs", requestId: frame.requestId, tabs: [...held].flatMap(([id, item]) => { const tab = find(id); return tab ? [info(tab, item)] : []; }) });
      break;
    case "action": say({ type: "action_result", result: await act(frame.request) }); break;
    case "open_tab": {
      const answer = { type: "open_tab_result", requestId: frame.requestId };
      try {
        const url: string = frame.url ?? "about:blank";
        allowed(url);
        const windowId = await mainWindow();
        const id = await open(url, { background: frame.activate !== true, windowId });
        const tab = id ? find(id) : undefined;
        if (!id || !tab) throw new Error("Ardia didn't open the tab.");
        try { allowed(tab.url || "about:blank"); } catch (error) { await close(id); throw error; }
        say({ ...answer, ok: true, tab: info(tab, hold(tab, true)) });
      } catch (error) { say({ ...answer, ok: false, error: String(error instanceof Error ? error.message : error) }); }
      break;
    }
    case "close_tab": {
      const id = byNumber(frame.tabId), answer = { type: "close_tab_result", requestId: frame.requestId };
      if (!id || !held.get(id)?.opened) { say({ ...answer, ok: false, error: "Only tabs agents opened can be closed." }); break; }
      letGo(id);
      await close(id);
      say({ ...answer, ok: true });
      break;
    }
    case "human_takeover": {
      const id = byNumber(frame.tabId), item = id ? held.get(id) : undefined;
      if (!id || !item || frame.active !== true) break;
      item.paused = true; helm.changed();
      await endSession(id);
      await bringForward(id);
      await notify("Helm needs you in this tab", `${String(frame.reason).replace(/[.\s]*$/, "")}. When you're done, choose Let Helm Use This Tab.`);
      break;
    }
    case "revoke_tab": { const id = byNumber(frame.tabId); if (id) letGo(id); break; }
    case "stop_all": for (const id of [...held.keys()]) letGo(id); break;
  }
  helm.changed();
}

async function connect() {
  if (connecting || socket || helm.link.state !== "live") return;
  connecting = true;
  try {
    const { token } = await helm.link.rpc("browser.pairing");
    early = [];
    const { id } = await websocket(helm.link.socketUrl("/ws/chrome-ext"), {});
    socket = id;
    await send(id, JSON.stringify({ type: "hello", protocolVersion: 1, extensionVersion: "ardia-1", browser: "helm-ardia", token }));
    for (const item of early.splice(0)) if (item.id === id) void hear(item.data);
  } catch (error) {
    console.warn("[helm] agent bridge didn't connect", String(error));
    socket = 0;
    setTimeout(() => void connect(), wait); wait = Math.min(wait * 2, 30_000);
  } finally { connecting = false; }
}

/** The last ordinary window: Little Ardia has no sidebar, so a tab there would be one nobody sees. */
export async function mainWindow(): Promise<string> {
  const all = (ardiaWindows() as { id: string; focused: boolean; private: boolean }[]).filter((window) => !window.private);
  for (const { id } of all.sort((a, b) => Number(b.focused) - Number(a.focused))) {
    const { kind } = (await call("windows.get", { window: id })) as { kind: string };
    if (kind === "normal") return id;
  }
  throw new Error("Open an Ardia window first.");
}

/** `activate` alone only changes the tab inside its own window, which may be behind another. */
async function bringForward(id: string) { await call("tabs.focus", { tab: id }).catch(() => activate(id)); }

/** Keep helmd's picture of a shared tab current: agents look for a tab by its address and title. */
function tell(id: string) {
  const item = held.get(id), tab = item && find(id);
  if (!item || !tab || !ready) return;
  const now = info(tab, item), key = JSON.stringify(now);
  if (key === item.told) return;
  item.told = key;
  say({ type: "delegate_tab", tab: now });
}

/** Hand the tab in front to agents, take it back, or let them go on after they asked for help. */
export async function handOver() {
  const tab = active() as Tab | null;
  if (!tab) return;
  const item = held.get(tab.id);
  if (item?.paused) { item.paused = false; say({ type: "human_takeover", tabId: item.number, initiatedBy: "human", reason: "Done", active: false }); }
  else if (item === undefined && [...held.values()].some((one) => one.paused)) {
    // The person is answering a request for help, but another tab is in front. Handing that one over would be a surprise.
    await bringForward([...held].find(([, one]) => one.paused)![0]);
    await notify("Helm is waiting in this tab", "Choose Let Helm Use This Tab here when you're done.");
  } else if (item) letGo(tab.id, "The person took this tab back");
  else {
    if (tab.private) throw new Error("Private tabs can't be shared with Helm.");
    checkAddress(tab.url, helm.link.addresses);
    hold(tab, false);
    tell(tab.id);
  }
  helm.changed();
}

export async function stopAgents() {
  for (const id of [...held.keys()]) letGo(id);
  say({ type: "stop_all", reason: "The person stopped agents in Ardia" });
  helm.changed();
}

export const agentState = (id: string) => held.get(id);

export function startAgents() {
  message.on((item: { id: number; data: string }) => {
    if (item.id === socket) void hear(item.data).catch((error) => console.warn("[helm] agent bridge", String(error)));
    else if (connecting) early.push(item);
  });
  socketClosed.on(({ id }: { id: number }) => {
    if (id !== socket) return;
    socket = 0; ready = false;
    setTimeout(() => void connect(), wait); wait = Math.min(wait * 2, 30_000);
  });
  cdpEvent.on((item: { session: number; method: string; params?: any }) => {
    const session = [...sessions.values()].find((one) => one.id === item.session);
    if (!session) return;
    if (item.method === "Page.javascriptDialogOpening") {
      session.dialog = { type: item.params.type, message: item.params.message, ...(item.params.defaultPrompt ? { defaultValue: item.params.defaultPrompt } : {}) };
      session.onDialog?.(session.dialog);
    } else if (item.method === "Page.javascriptDialogClosed") {
      session.dialog = undefined;
      const id = [...sessions].find(([, one]) => one === session)?.[0];
      if (id && !held.get(id)?.busy) rest(id, session);
    }
  });
  detached.on(({ session }: { session: number }) => { for (const [id, one] of sessions) if (one.id === session) { clearTimeout(one.idle); sessions.delete(id); } });
  closed.on(({ id }: { id: string }) => letGo(id, "Tab was closed"));
  updated.on((tab: Tab) => tell(tab.id));
  activeChanged.on(() => { for (const id of held.keys()) tell(id); });
  helm.link.onChange(() => void connect());
  void connect();
}
