import { useEffect } from "react";
import type { ThreadId } from "@helm/protocol";
import { composerDraftKey } from "../components/ChatPane";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { isBrowserTab, parseChatHash } from "./browser-tab-flag";
import { chatIconSvg, preferredChatIcon } from "./chat-icons";
import { chatLabel } from "./chat-list";
import { clearSendId, getDraft, sendIdFor, setDraft } from "./drafts";
import { popoutLabel, type PopoutTarget } from "./popout";

/**
 * Helm served by helmd and opened as an ordinary browser tab: `/app/?popout=section:<name>&bare=1`.
 * The browser already draws the tab, its title and its close button, so the page leaves its own out.
 * A chat tab names its chat in the hash: `#thread=<id>`, or `#new` until the first message creates one
 * (`#new&ask=<words>`: the words to start it with).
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

export function useBrowserTab(target: PopoutTarget) {
  useEffect(() => {
    if (!isBrowserTab()) return;
    const chat = target.key === "section:agents";
    let opened = -1;
    const sync = () => {
      const state = useHelmStore.getState();
      if (!chat) {
        document.title = popoutLabel(target, state.webApps);
        if (target.key === "section:board") setFavicon(iconHref("board", "kanban"));
        else if (target.key === "section:settings") setFavicon(iconHref("settings", "settings"));
        return;
      }
      if (state.mode !== "live") return;
      if (opened !== state.session) {
        // Connecting clears the chat on screen, so it is opened again for every session.
        opened = state.session;
        const want = parseChatHash(window.location.hash);
        if (want?.kind === "thread") state.openThread(want.id as ThreadId, undefined, { forceStandalone: true });
        else if (want?.kind === "new" && want.ask) {
          // Taken out of the address at once, so a reload or going back never asks twice.
          window.history.replaceState(null, "", "#new");
          void askHelm(want.ask, want.key);
        } else if (want?.kind === "new") state.startNewChat();
        return;
      }
      if (state.chatDraft) {
        document.title = "New Chat";
        setFavicon(iconHref("new", "chat"));
        return;
      }
      const thread = state.threads.find((item) => item.id === state.threadId);
      if (!thread) return;
      const hash = `#thread=${thread.id}`;
      if (window.location.hash !== hash) window.history.replaceState(null, "", hash);
      const { title } = chatLabel(thread, undefined, state.tasks.find((task) => task.id === thread.taskId));
      if (document.title !== title) document.title = title;
      setFavicon(iconHref(thread.id, title));
    };
    const moved = () => { opened = -1; sync(); };
    sync();
    const off = useHelmStore.subscribe(sync);
    const theme = new MutationObserver(sync);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("hashchange", moved);
    return () => { theme.disconnect(); off(); window.removeEventListener("hashchange", moved); };
  }, [target]);
}
