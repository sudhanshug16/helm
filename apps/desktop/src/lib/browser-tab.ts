import { useEffect } from "react";
import type { ThreadId } from "@helm/protocol";
import { useHelmStore } from "../store/useHelmStore";
import { isBrowserTab } from "./browser-tab-flag";
import { chatIconSvg, preferredChatIcon } from "./chat-icons";
import { chatLabel } from "./chat-list";
import { popoutLabel, type PopoutTarget } from "./popout";

/**
 * Helm served by helmd and opened as an ordinary browser tab: `/app/?popout=section:<name>&bare=1`.
 * The browser already draws the tab, its title and its close button, so the page leaves its own out.
 * A chat tab names its chat in the hash: `#thread=<id>`, or `#new` until the first message creates one.
 */

export type ChatHash = { kind: "thread"; id: string } | { kind: "new" } | undefined;
export function parseChatHash(hash: string): ChatHash {
  const value = new URLSearchParams(hash.replace(/^#/, ""));
  const id = value.get("thread");
  if (id) return { kind: "thread", id };
  return value.has("new") ? { kind: "new" } : undefined;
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
        else if (want?.kind === "new") state.startNewChat();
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
