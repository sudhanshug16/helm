import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { PodBrowserTab } from "@helm/protocol";
import { sortTabs, urlHost } from "../lib/browser";
import { tabContextMenuItems, type TabMenuAction, type TabMenuEntry } from "../lib/browser-overlays";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { useFloatingOverlay } from "./ui";

/** While `open`, close a popover on a press outside `ref` or on Escape. Pass a stable `close`. */
export function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, close: (open: false) => void): void {
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) close(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(false); } };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", away); window.removeEventListener("keydown", escape, true); };
  }, [ref, open, close]);
}

type MenuEntry<A extends string> = { type: "separator" } | { type?: "item"; action: A; label: string; enabled: boolean };

/**
 * Right-click menu (DOM fallback; Helm Desktop pops up a native OS menu instead). A fixed-position popover
 * anchored at the click: it never pushes the sidebar rows, the Address Bar or the page.
 */
export function MenuPopover<A extends string>({ kind, label, entries, anchor, onClose, onAction }: {
  kind: string;
  label: string;
  entries: readonly MenuEntry<A>[];
  anchor: { x: number; y: number };
  onClose: () => void;
  onAction: (action: A) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(anchor);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof window === "undefined") return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      x: Math.max(8, Math.min(anchor.x, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(anchor.y, window.innerHeight - height - 8)),
    });
  }, [anchor.x, anchor.y]);
  useDismiss(ref, true, onClose);
  useFloatingOverlay(true);
  return <div ref={ref} role="menu" aria-label={`${label} options`} {...{ [`data-${kind}-context-menu`]: true }}
    style={{ left: pos.x, top: pos.y }}
    className="no-drag fixed z-[70] flex w-[220px] flex-col gap-px rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-pop-in">
    {entries.map((entry, idx) => entry.type === "separator"
      ? <div key={`sep-${idx}`} role="separator" className="my-0.5 h-px bg-line" />
      : <button key={entry.action} type="button" role="menuitem" data-menu-item={entry.action} disabled={!entry.enabled}
        onClick={() => { onClose(); onAction(entry.action); }}
        className="flex h-7 items-center rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent">
        {entry.label}
      </button>)}
  </div>;
}

/** Run a tab-menu item (native OS menu or DOM fallback) on a regular Browser tab. */
export function runBrowserTabMenuAction(kind: TabMenuAction, target: PodBrowserTab): void {
  const state = useHelmStore.getState();
  const fail = (err: unknown) => state.notify(errorText(err));
  const native = state.nativeBrowser;
  if (kind === "split") state.openInSplitView({ kind: "tab", tabId: target.tabId });
  else if (kind === "reload") void state.navigateBrowserTab({ tabId: target.tabId, action: "reload" }).catch(fail);
  else if (kind === "duplicate") void state.duplicateBrowserTab(target.tabId).catch(fail);
  else if (kind === "pin") void state.updateBrowserTab({ tabId: target.tabId, pinned: !target.pinned }).catch(fail);
  else if (kind === "pin-top-bar") void state.pinTabToTopBar(target.tabId).catch(fail);
  else if (kind === "mute") void state.toggleTabMute(target.tabId).catch(fail);
  else if (kind === "sleep") void native?.sleepTab?.(target.tabId).catch(fail);
  else if (kind === "copy") void navigator.clipboard?.writeText(target.url).then(() => state.notify("Copied tab URL"), () => {});
  else if (kind === "close") void state.closeBrowserTab(target.tabId).catch(fail);
  else if (kind === "close-others") void native?.closeOtherTabs?.(target.tabId);
  else if (kind === "close-right") void native?.closeTabsToRight?.(target.tabId);
  else if (kind === "reopen") void state.reopenClosedBrowserTab().catch(fail);
}

/** DOM-fallback menu entries for a regular Browser tab, in sidebar (pinned-first) order. */
export function browserTabMenuEntries(target: PodBrowserTab): TabMenuEntry[] {
  const state = useHelmStore.getState();
  const ordered = sortTabs(state.browserTabs.filter((item) => !item.appId));
  const index = ordered.findIndex((item) => item.tabId === target.tabId);
  return tabContextMenuItems({
    pinned: target.pinned,
    muted: !!state.browserTabMeta[target.tabId]?.muted,
    url: target.url,
    hasOthers: ordered.some((item) => item.tabId !== target.tabId && !item.pinned),
    hasRight: ordered.slice(index + 1).some((item) => !item.pinned),
    canReopen: !!state.nativeBrowser?.reopenClosedTab,
    canSplit: !state.popoutTarget,
  });
}

/**
 * Right-click menu for regular Browser tabs. In Helm Desktop it pops the native OS menu (drawn above every
 * `WebContentsView`, zero layout shift) and runs the picked item here; otherwise it renders the fixed
 * DOM popover. Mount once, where Browser tabs are listed (the sidebar), so picks land on every screen.
 */
export function useBrowserTabMenu(): { open: (tab: PodBrowserTab, point: { x: number; y: number }, anchor: { x: number; y: number; height: number }) => void; menu: ReactNode } {
  const native = useHelmStore((state) => state.nativeBrowser);
  const tabs = useHelmStore((state) => state.browserTabs);
  const [contextMenu, setContextMenu] = useState<{ tabId: number; x: number; y: number }>();
  const close = useCallback(() => setContextMenu(undefined), []);

  // Items picked from the native tab menu come back here, so both menus share one implementation.
  useEffect(() => native?.onTabContextAction?.(({ tabId, action }) => {
    const target = useHelmStore.getState().browserTabs.find((item) => item.tabId === tabId && !item.appId);
    if (target) runBrowserTabMenuAction(action, target);
  }), [native]);

  const open = useCallback((tab: PodBrowserTab, point: { x: number; y: number }, anchor: { x: number; y: number; height: number }) => {
    if (native?.showTabContextMenu) {
      native.showTabContextMenu({ tabId: tab.tabId, x: point.x, y: point.y });
      return;
    }
    setContextMenu((cur) => (cur?.tabId === tab.tabId ? undefined : { tabId: tab.tabId, x: anchor.x, y: anchor.y + anchor.height + 4 }));
  }, [native]);

  const target = contextMenu ? tabs.find((item) => item.tabId === contextMenu.tabId && !item.appId) : undefined;
  const menu = target && contextMenu
    ? <MenuPopover kind="tab" label={target.title || urlHost(target.url) || "Tab"} entries={browserTabMenuEntries(target)} anchor={contextMenu}
      onClose={close} onAction={(kind) => runBrowserTabMenuAction(kind, target)} />
    : null;
  return { open, menu };
}
