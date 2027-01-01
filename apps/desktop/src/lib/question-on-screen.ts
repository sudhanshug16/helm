/** Tells the Helm app while this page shows a chat that waits for the person: then its notification isn't needed. */
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { questions } from "./attention";
import { callApp } from "./helm-app";
import { onScreen } from "./on-screen";

/** Matches `ON_SCREEN_MS` in `apps/mac/src/feed.blood`: how long a chat stays marked on screen before timing out. */
export const ON_SCREEN_MS = 30_000;

type State = Pick<HelmState, "mode" | "threadId" | "threads" | "runs" | "secretRequests" | "chatDraft" | "chatHistoryOpen">;
/** The chat with a question that is on screen, and its questions. A tab can show the work a chat handed out: that is the chat's question. */
export function chatAsking(state: State): { chat: string; asked: string } | undefined {
  if (state.mode !== "live" || state.chatDraft || state.chatHistoryOpen || !state.threadId) return undefined;
  const thread = state.threads.find((item) => item.id === state.threadId), chat = thread?.handoff && thread.parentThreadId || state.threadId;
  const asked = questions(state).filter((question) => question.chat?.id === chat).map((question) => question.id).join();
  return asked ? { chat, asked } : undefined;
}

export function tellQuestionOnScreen(tell = (threadId: string, on: boolean) => { void callApp("chat.onScreen", { threadId, on }).catch(() => {}); }): () => void {
  let shown: ReturnType<typeof chatAsking>, seen: State | undefined, timer: ReturnType<typeof setInterval> | undefined;
  const look = () => {
    const state = useHelmStore.getState();
    seen = state;
    // With the keyboard: a page in a window behind another can be visible too, and an agent must not wait unseen.
    const now = onScreen() && document.hasFocus() ? chatAsking(state) : undefined;
    if (now?.chat === shown?.chat && now?.asked === shown?.asked) return;
    if (shown && shown.chat !== now?.chat) tell(shown.chat, false);
    clearInterval(timer);
    shown = now;
    if (now) { tell(now.chat, true); timer = setInterval(() => tell(now.chat, true), ON_SCREEN_MS * 2 / 3); }
  };
  const KEYS = ["mode", "threadId", "threads", "runs", "secretRequests", "chatDraft", "chatHistoryOpen"] as const;
  const off = useHelmStore.subscribe((state) => { if (!seen || KEYS.some((key) => state[key] !== seen![key])) look(); });
  const windowEvents = ["focus", "blur"] as const;
  document.addEventListener("visibilitychange", look);
  for (const name of windowEvents) window.addEventListener(name, look);
  look();
  return () => { off(); document.removeEventListener("visibilitychange", look); for (const name of windowEvents) window.removeEventListener(name, look); clearInterval(timer); if (shown) tell(shown.chat, false); };
}
