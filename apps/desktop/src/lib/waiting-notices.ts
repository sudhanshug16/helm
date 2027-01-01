/**
 * A notification when an agent waits for the person: once for each question, one for each chat. It names the chat and never
 * what is asked for. The hidden page has it; `electron/notices.ts` shows it.
 */
import { isQuietTime } from "@helm/protocol";
import type { HelmState } from "../store/useHelmStore";
import { questions, shortTitle, type Question } from "./attention";
import type { HelmDesktopBridge } from "./desktop-bridge";

/** How long a question is there before it is said: the page that shows its chat tells in that time, and one answered at once needs no word. */
export const ASK_WAIT_MS = 1500;
const QUIET_CHECK_MS = 30_000;
/** A page that shows a chat with a question says so again within this. It can close without a word. */
export const ON_SCREEN_MS = 30_000;
const SAID = "helm.saidQuestions", SAID_MAX = 300;

/** A page can hear of a question a little sooner than this one. */
const SOONER_MS = 3000;

/** Chats with a question that a page has on screen, and when it last said so. */
const onScreen = new Map<string, number>();
export function chatOnScreen(threadId: string, on: boolean, now = Date.now()): void {
  if (on) onScreen.set(threadId, now); else onScreen.delete(threadId);
}

type State = Pick<HelmState, "mode" | "threads" | "tasks" | "secretRequests" | "runs" | "quiet" | "notLoaded">;
type Bridge = Pick<HelmDesktopBridge, "notice" | "noticeAnswered">;
const PARTS: readonly string[] = ["threads", "runs", "secretRequests", "quiet"];
/** Between two connections, or with a list that didn't load, it isn't known what waits. That is not the same as answered. */
const known = ({ mode, notLoaded }: State) => mode === "live" && !notLoaded.some((part) => PARTS.includes(part));

export class WaitingNotices {
  /** Questions already said, also before a restart of the app: helmd keeps them open meanwhile. */
  private said: Set<string>;
  private readonly since = new Map<string, number>();
  /** Where each question that was said has its notification: a chat, or "" without one. */
  private readonly shown = new Map<string, string>();
  private asking = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly bridge: () => Bridge | undefined, private readonly state: () => State, private readonly store: Pick<Storage, "getItem" | "setItem"> = localStorage, private readonly now = Date.now) {
    let saved: unknown;
    try { saved = JSON.parse(store.getItem(SAID) ?? "[]"); } catch { /* starts anew */ }
    this.said = new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : []);
  }

  /** Whether the chat waits for an answer that can be given here. A reply in it needs no notification of its own then. */
  asks(threadId: string): boolean { return this.asking.has(threadId); }

  /** After every change of what waits. */
  update(): void {
    const state = this.state();
    if (!known(state)) return;
    const open = new Map(questions(state, this.now()).map((question) => [question.id, question]));
    this.asking = new Set([...open.values()].flatMap((question) => question.elsewhere ? [] : [chatOf(question)]));
    const before = new Set(this.shown.values());
    for (const [id, chat] of this.shown) {
      const question = open.get(id);
      if (question && chatOf(question) === chat) continue;
      this.shown.delete(id);
      // It shows in another chat now, as its own was archived: said there.
      if (question) this.said.delete(id);
    }
    // Said before this page was loaded: its notification may still be there.
    for (const [id, question] of open) if (this.said.has(id)) this.shown.set(id, chatOf(question));
    const left = new Set(this.shown.values());
    for (const chat of before) if (!left.has(chat)) this.bridge()?.noticeAnswered?.(chat || undefined);
    // A run that went on can wait again, for the same thing.
    const goneOn = new Set(state.runs.flatMap((run) => run.status === "waiting_input" ? [] : [run.id as string]));
    const again = [...this.said].filter((id) => id.startsWith("run:") && goneOn.has(id.split(":")[1]!));
    if (again.length) { for (const id of again) this.said.delete(id); this.save(); }
    for (const id of this.since.keys()) if (!open.has(id)) this.since.delete(id);
    for (const id of open.keys()) if (!this.said.has(id) && !this.since.has(id)) this.since.set(id, this.now());
    this.plan(ASK_WAIT_MS);
  }

  private plan(ms: number): void {
    if (this.since.size && !this.timer) this.timer = setTimeout(() => { this.timer = undefined; this.say(); }, ms);
  }

  private say(): void {
    const state = this.state();
    if (!known(state)) { this.plan(ASK_WAIT_MS); return; }
    // A question still open when Quiet Time ends is said then.
    if (quiet(state)) { this.plan(QUIET_CHECK_MS); return; }
    const due = new Map<string, { question: Question; since: number }>();
    for (const question of questions(state, this.now())) {
      const since = this.since.get(question.id), chat = chatOf(question);
      if (since === undefined || this.now() - since < ASK_WAIT_MS - 50) continue;
      due.set(chat, { question, since: Math.max(since, due.get(chat)?.since ?? 0) });
      this.since.delete(question.id); this.said.add(question.id); this.shown.set(question.id, chat);
    }
    if (due.size) this.save();
    for (const [id, { question: { chat }, since }] of due) {
      // Told after the question came: a page that closed without a word showed only the one before.
      const seen = onScreen.get(id) ?? -Infinity, read = this.now() - seen < ON_SCREEN_MS && seen > since - SOONER_MS;
      this.bridge()?.notice?.({ text: chat ? `Waiting for you · ${shortTitle(chat, state.tasks)}` : "Waiting for you", at: chat ? { place: "chat", id: chat.id } : { place: "settings", tab: "secrets" }, asks: true, ...(read && { read }) });
    }
    this.plan(ASK_WAIT_MS);
  }

  private save(): void {
    this.said = new Set([...this.said].slice(-SAID_MAX));
    try { this.store.setItem(SAID, JSON.stringify([...this.said])); } catch { /* said again after a restart */ }
  }
}

const chatOf = ({ chat }: Question) => chat?.id ?? "";
/** Hours that can't be read hold nothing back: an agent stands still until this is said. */
function quiet({ quiet: config }: State): boolean { try { return isQuietTime(config); } catch { return false; } }
