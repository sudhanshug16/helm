import { useEffect } from "react";
import { chatPreview, type MessageId, type TaskId, type ThreadId } from "@helm/protocol";
import { composerDraftKey } from "../components/chat";
import { errorText, useHelmStore, type HelmState, type SettingsTab } from "../store/useHelmStore";
import { isBrowserTab, parseChatHash, tabIsNewChat } from "./browser-tab-flag";
import { chatIconSvg, preferredChatIcon } from "./chat-icons";
import { tellQuestionOnScreen } from "./question-on-screen";
import { clearSendId, getDraft, sendIdFor, setDraft } from "./drafts";
import { parsePlaceHash, placeHash, type HelmPlace } from "./places-url";
import { popoutLabel, type PopoutTarget } from "./popout";

/**
 * Helm served by helmd and opened as an ordinary browser tab: `/app/?popout=section:<name>&bare=1`.
 * The browser already draws the tab, its title and its close button, so the page leaves its own out.
 * A chat tab names its chat in the hash: `#thread=<id>`, or `#new` until the first message creates one
 * (`#new&ask=<words>`: the words to start it with), or `#history` for the list of all chats. The other places name
 * the item they show, see `places-url.ts`.
 */

const ASK_WAIT_MS = 1500;
/** The key the Helm plugin put in the address bar's "Ask Helm" entry; empty when there is no plugin to ask. */
function askKey(): Promise<string> {
  return new Promise((resolve) => {
    const done = (key: string) => { clearTimeout(timer); window.removeEventListener("message", hear); resolve(key); };
    const hear = (event: MessageEvent) => {
      if (event.source === window && event.origin === window.location.origin && typeof event.data?.helmAskKey === "string") done(event.data.helmAskKey);
    };
    const timer = setTimeout(() => done(""), ASK_WAIT_MS);
    window.addEventListener("message", hear);
    window.postMessage("helm-ask-key?", window.location.origin);
  });
}

const DRAFT = composerDraftKey(undefined, "draft")!;
/** Put words in the New Chat field, after what is already there. */
function prefill(text: string) {
  const before = getDraft(DRAFT)?.trimEnd();
  if (before !== text) setDraft(DRAFT, before ? `${before}\n\n${text}` : text);
}

/**
 * Start a chat with words typed in the address bar. Any website can link here too, so without the plugin's own key
 * the words only wait in the field for the person to send them.
 */
async function askHelm(text: string, key: string | undefined) {
  const { call, startNewChat, session } = useHelmStore.getState();
  startNewChat();
  if (!key || key !== await askKey()) { prefill(text); return; }
  // Kept like the New Chat field keeps its own: sending the same words again after a lost reply finds the same chat.
  const free = !getDraft(DRAFT);
  const id = sendIdFor(free ? DRAFT : undefined, "message", [text, [], false]);
  try {
    const { startDraftChat } = await import("../views/AgentsView");
    const thread = await startDraftChat(call, text, text, [], id);
    clearSendId(DRAFT, id);
    const now = useHelmStore.getState();
    if (now.session === session && now.chatDraft) now.openThread(thread.id, undefined, { forceStandalone: true });
  } catch (error) {
    prefill(text);
    useHelmStore.getState().notify(errorText(error));
  }
}

function iconHref(id: string, title: string) {
  const dark = document.documentElement.dataset.theme === "dark";
  return `data:image/svg+xml,${encodeURIComponent(chatIconSvg(preferredChatIcon(id, title), dark))}`;
}

function setFavicon(href: string) {
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) document.head.append(link = Object.assign(document.createElement("link"), { rel: "icon" }));
  if (link.href === href) return;
  link.type = "image/svg+xml";
  link.removeAttribute("sizes");
  link.href = href;
}

type Shown = Pick<HelmState, "taskId" | "appsMode" | "viewDetail" | "settingsTab">;
/** What a page other than a chat shows right now. */
export function shownPlace(section: string, state: Shown): HelmPlace | undefined {
  const item = state.viewDetail?.section === section ? { id: state.viewDetail.entityId } : {};
  switch (section) {
    case "board": return { place: "board", ...(state.taskId && { id: state.taskId }) };
    // The first automation is always selected, so only an App names itself.
    case "apps": return state.appsMode === "apps" ? { place: "apps", ...item } : { place: state.appsMode };
    case "clips": return { place: "clips", ...item };
    case "settings": return { place: "settings", ...(state.settingsTab !== "general" && { tab: state.settingsTab }) };
    case "memory": return { place: "memory" };
    default: return undefined;
  }
}

/** Shows what the address asks for, always in place on the currently mounted section. */
function goTo(want: HelmPlace) {
  const state = useHelmStore.getState();
  if (want.place === "board") {
    useHelmStore.setState({ taskId: want.id as TaskId | undefined, section: "board" });
  }
  // An empty id closes the App or clip on screen.
  else if (want.place === "apps") {
    if (want.id || state.viewDetail) state.openStudioApp(want.id ?? "", want.pageId);
    else state.setAppsMode("apps");
  } else if (want.place === "clips") { if (want.id || state.viewDetail) state.openClip(want.id ?? ""); }
  else if (want.place === "scripted" || want.place === "automations") {
    if (want.id) state.openAutomation(want.id, want.place === "scripted" ? "ui" : "headless");
    else state.openSettings("automations");
  } else if (want.place === "schedules") state.setAppsMode("schedules");
  else if (want.place === "memory") { if (want.id) state.openMatter(want.id); }
  else if (want.place === "settings") {
    useHelmStore.setState({
      section: "settings",
      settingsTab: (want.tab ?? "general") as SettingsTab,
      ...(want.join ? { hubJoinLink: want.join } : {}),
    });
  }
}

/** Icons by the words of a chat's title, as its tab would have. */
const PLACE_ICONS: Partial<Record<HelmPlace["place"], [id: string, word: string]>> = {
  "new-chat": ["new", "chat"], board: ["board", "kanban"], settings: ["settings", "settings"], apps: ["apps", "grid"], scripted: ["apps", "grid"],
  automations: ["automations", "automation"], schedules: ["schedules", "timer"], clips: ["clips", "video"], memory: ["memory", "idea"], chats: ["chats", "timer"],
};

export function useBrowserTab(target: PopoutTarget) {
  useEffect(() => {
    if (!isBrowserTab()) return;
    // The plugin's mark for "load this page anew, even if the tab is still on it".
    if (/&again=1(?=&|$)/.test(window.location.search)) window.history.replaceState(null, "", window.location.pathname + window.location.search.replace(/&again=1(?=&|$)/, "") + window.location.hash);
    const { section } = target;
    const chat = section === "agents";
    let opened = -1, last = "", applyingHash = false;
    const name = (title: string, place: HelmPlace["place"]) => {
      if (document.title !== title) document.title = title;
      const icon = PLACE_ICONS[place];
      if (icon) setFavicon(iconHref(...icon));
    };
    const sync = () => {
      if (applyingHash) return;
      const state = useHelmStore.getState();
      if (!chat) {
        if (state.mode === "live" && opened !== state.session) {
          opened = state.session;
          const want = parsePlaceHash(section, window.location.hash);
          applyingHash = true;
          try {
            if (want) goTo(want);
          } finally {
            applyingHash = false;
          }
          const after = shownPlace(section, useHelmStore.getState());
          last = after ? placeHash(after) : "";
          // A join link must leave the address, even when the page was on that tab already.
          if (want?.place === "settings" && want.join) last = "";
        }
        const now = useHelmStore.getState(), shown = shownPlace(section, now);
        const detail = shown && "id" in shown && shown.id && section !== "board" ? now.viewDetail?.title : undefined;
        const label = detail || (shown?.place === "schedules" ? "Schedules" : shown?.place === "automations" ? "Automations" : popoutLabel(target));
        name(label, shown?.place ?? "board");
        if (!shown || now.mode !== "live") return;
        // Written only when the page moves by itself: an App or clip from the address takes a moment to open.
        const hash = placeHash(shown);
        if (hash === last) return;
        last = hash;
        if (window.location.hash !== (hash && `#${hash}`)) window.history.replaceState(null, "", hash ? `#${hash}` : window.location.pathname + window.location.search);
        return;
      }
      if (state.mode !== "live") {
        // New Chat's field needs nothing from helmd.
        const draft = tabIsNewChat();
        if (state.chatDraft !== draft) useHelmStore.setState({ chatDraft: draft });
        if (draft) name("New Chat", "new-chat");
        return;
      }
      if (opened !== state.session) {
        // Connecting clears the chat on screen, so it is opened again for every session.
        opened = state.session;
        const want = parseChatHash(window.location.hash);
        if (state.chatHistoryOpen !== (want?.kind === "history")) state.setChatHistoryOpen(want?.kind === "history");
        if (want?.kind === "thread") state.openThread(want.id as ThreadId, want.messageId as MessageId | undefined, { forceStandalone: true });
        else if (want?.kind === "new" && want.ask) {
          // Taken out of the address at once, so a reload or going back never asks twice.
          window.history.replaceState(null, "", "#new");
          void askHelm(want.ask, want.key);
        } else if (want?.kind === "new") state.startNewChat();
        return;
      }
      if (state.chatHistoryOpen) { name("All chats", "chats"); return; }
      if (state.chatDraft) {
        name("New Chat", "new-chat");
        return;
      }
      const thread = state.threads.find((item) => item.id === state.threadId);
      if (!thread) return;
      const hash = `#thread=${thread.id}`;
      if (window.location.hash !== hash) window.history.replaceState(null, "", hash);
      const task = state.tasks.find((item) => item.id === thread.taskId);
      const preview = chatPreview({ thread, task });
      if (document.title !== preview.shortTitle) document.title = preview.shortTitle;
      setFavicon(iconHref(thread.id, preview.title));
    };
    const moved = () => { opened = -1; sync(); };
    sync();
    const off = useHelmStore.subscribe(sync);
    const theme = new MutationObserver(sync);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("hashchange", moved);
    window.addEventListener("popstate", moved);
    const quiet = chat ? tellQuestionOnScreen() : undefined;
    return () => { quiet?.(); theme.disconnect(); off(); window.removeEventListener("hashchange", moved); window.removeEventListener("popstate", moved); };
  }, [target]);
}
