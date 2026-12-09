import { useEffect, useRef, useState } from "react";
import { Globe, Pencil, Plus, RotateCcw, RotateCw, Star, X } from "lucide-react";
import { isTerminalRunStatus, type AgentRole, type PodBrowserTab, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, roleWaiting, waitingLabel } from "../lib/attention";
import { sortWebApps, urlHost } from "../lib/browser";
import { modKey } from "../lib/presentation";
import { isAwayFromHome } from "../lib/web-app-routing";
import { defaultRoleOf, errorText, useHelmStore } from "../store/useHelmStore";
import { WebAppIcon } from "./WebAppIcon";
import { cx, RoleAvatar } from "./ui";

const row = "group flex h-[30px] w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] transition-colors duration-100";

function SectionHeader({ title, addLabel, onAdd }: { title: string; addLabel: string; onAdd: () => void }) {
  return <div className="group/header flex h-6 items-center px-2">
    <h2 className="section-title flex-1">{title}</h2>
    <button type="button" className="icon-btn size-5 opacity-60 group-hover/header:opacity-100 focus-visible:opacity-100" title={addLabel} aria-label={addLabel} onClick={onAdd}><Plus size={12} /></button>
  </div>;
}

type AppContextMenuState =
  | { kind: "app"; app: WebApp; mainTab?: PodBrowserTab }
  | { kind: "tab"; app: WebApp; tab: PodBrowserTab };

function SubTabFavicon({ tab }: { tab: Pick<PodBrowserTab, "favIconUrl"> }) {
  if (tab.favIconUrl && /^(https?:|data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);)/.test(tab.favIconUrl)) {
    return <img src={tab.favIconUrl} alt="" width={12} height={12} draggable={false} className="shrink-0 rounded-[3px]" />;
  }
  return <Globe size={12} strokeWidth={1.75} className="shrink-0 text-fg-3" />;
}

/**
 * Sidebar Web Apps (Slack, Admin, Gmail…):
 * - The app row itself is its main tab (with inline revert-to-home when navigated away, + for new sub-tab, and right-click menu).
 * - Additional tabs opened inside an app appear as vertical sub-tabs directly beneath the app.
 */
export function AppsNav() {
  const {
    webApps, browserTabs, activeAppId, activeAppTabs, appUnread,
    openWebApp, newWebAppTab, revertWebAppTab, closeBrowserTab, navigateBrowserTab, openWebAppModal, notify,
  } = useHelmStore(useShallow((state) => ({
    webApps: state.webApps,
    browserTabs: state.browserTabs,
    activeAppId: state.section === "app" ? state.activeAppId : undefined,
    activeAppTabs: state.activeAppTabs,
    appUnread: state.appUnread,
    openWebApp: state.openWebApp,
    newWebAppTab: state.newWebAppTab,
    revertWebAppTab: state.revertWebAppTab,
    closeBrowserTab: state.closeBrowserTab,
    navigateBrowserTab: state.navigateBrowserTab,
    openWebAppModal: state.openWebAppModal,
    notify: state.notify,
  })));
  const [menu, setMenu] = useState<AppContextMenuState>();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenu(undefined);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); setMenu(undefined); }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const apps = sortWebApps(webApps);
  const fail = (error: unknown) => notify(errorText(error));

  return <nav aria-label="Apps" className="relative mt-4 flex flex-col gap-px px-2.5">
    <SectionHeader title="Apps" addLabel="Add web app" onAdd={() => openWebAppModal({})} />
    {apps.map((app, index) => {
      const appTabs = browserTabs.filter((item) => item.appId === app.id);
      const mainTab = appTabs[0];
      const subTabs = appTabs.slice(1);
      const activeTabId = activeAppId === app.id ? (activeAppTabs[app.id] ?? mainTab?.tabId) : undefined;
      const mainActive = app.id === activeAppId && (!mainTab || activeTabId === mainTab.tabId);
      const away = mainTab ? isAwayFromHome(mainTab.url, app.url) : false;
      const unread = appUnread[app.id] ?? 0;
      const shortcut = index + 4 <= 9 ? `  ${modKey}${index + 4}` : "";

      return <div key={app.id} data-app-id={app.id} className="flex flex-col">
        <div
          onContextMenu={(event) => { event.preventDefault(); setMenu({ kind: "app", app, mainTab }); }}
          className={cx("group relative flex items-center rounded-md", mainActive ? "bg-active" : "hover:bg-hover")}>
          <button type="button" aria-current={mainActive ? "page" : undefined}
            onClick={() => openWebApp(app.id, mainTab?.tabId)}
            title={`${app.name}${shortcut}\n${mainTab?.url || app.url}\nRight-click for options`}
            className={cx(row, away ? "pr-12" : "pr-7", mainActive ? "text-fg" : "text-fg-2 group-hover:text-fg")}>
            <WebAppIcon app={app} favIconUrl={mainTab?.favIconUrl} />
            <span className="min-w-0 flex-1 truncate">{app.name}</span>
            {unread > 0
              ? <span className="tnum shrink-0 rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info group-hover:opacity-0" aria-label={`${unread} unread notifications`}>{unread}</span>
              : mainTab?.agentActive && <span className="size-1.5 shrink-0 rounded-full bg-info transition-opacity group-hover:opacity-0 group-focus-within:opacity-0" role="img"
                aria-label="An agent is using this app" title="An agent is using this app" />}
          </button>
          <div className="absolute right-1 flex items-center gap-0.5">
            {away && mainTab && <button type="button"
              className="icon-btn size-5 text-fg-3 hover:text-fg"
              title={`Revert to ${app.url}`} aria-label={`Revert ${app.name} to home URL`}
              onClick={() => void revertWebAppTab(app.id, mainTab.tabId).catch(fail)}>
              <RotateCcw size={11} />
            </button>}
            <button type="button"
              className="icon-btn size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              title={`New tab in ${app.name}`} aria-label={`New tab in ${app.name}`}
              onClick={() => void newWebAppTab(app.id).catch(fail)}>
              <Plus size={11} />
            </button>
          </div>
        </div>

        {menu?.kind === "app" && menu.app.id === app.id && <div ref={menuRef} role="menu" aria-label={`${app.name} options`}
          className="z-30 mt-1 mb-1 flex flex-col gap-0.5 rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-fade-in">
          <button type="button" role="menuitem" disabled={!mainTab || !away}
            onClick={() => { setMenu(undefined); if (mainTab) void revertWebAppTab(app.id, mainTab.tabId).catch(fail); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40">
            <RotateCcw size={12} /> Revert to home URL
          </button>
          <button type="button" role="menuitem"
            onClick={() => { setMenu(undefined); void newWebAppTab(app.id).catch(fail); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
            <Plus size={12} /> New tab
          </button>
          <button type="button" role="menuitem" disabled={!mainTab}
            onClick={() => { setMenu(undefined); if (mainTab) void navigateBrowserTab({ tabId: mainTab.tabId, action: "reload" }).catch(fail); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40">
            <RotateCw size={12} /> Reload
          </button>
          <div className="my-0.5 h-px bg-line" />
          <button type="button" role="menuitem"
            onClick={() => { setMenu(undefined); openWebAppModal({ id: app.id }); }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
            <Pencil size={12} /> Edit {app.name}
          </button>
        </div>}

        {subTabs.length > 0 && <div role="group" aria-label={`${app.name} tabs`}
          className="mt-0.5 mb-1 ml-3.5 flex flex-col gap-px border-l border-line pl-2">
          {subTabs.map((subTab) => {
            const subActive = app.id === activeAppId && activeTabId === subTab.tabId;
            const subLabel = subTab.title || urlHost(subTab.url) || app.name;
            return <div key={subTab.tabId} data-app-subtab={subTab.tabId} className="flex flex-col">
              <div
                onContextMenu={(event) => { event.preventDefault(); setMenu({ kind: "tab", app, tab: subTab }); }}
                onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); void closeBrowserTab(subTab.tabId).catch(fail); } }}
                className={cx("group/sub relative flex items-center rounded-md", subActive ? "bg-active" : "hover:bg-hover")}>
                <button type="button" aria-current={subActive ? "page" : undefined}
                  onClick={() => openWebApp(app.id, subTab.tabId)}
                  title={`${subLabel}\n${subTab.url}`}
                  className={cx("flex h-[26px] w-full items-center gap-2 rounded-md pr-6 pl-1.5 text-left text-xs transition-colors",
                    subActive ? "text-fg" : "text-fg-3 group-hover/sub:text-fg-2")}>
                  <SubTabFavicon tab={subTab} />
                  <span className="min-w-0 flex-1 truncate">{subLabel}</span>
                </button>
                <button type="button"
                  className="icon-btn absolute right-0.5 size-5 opacity-0 group-hover/sub:opacity-100 focus-visible:opacity-100"
                  title={`Close ${subLabel}`} aria-label={`Close ${subLabel}`}
                  onClick={() => void closeBrowserTab(subTab.tabId).catch(fail)}>
                  <X size={10} />
                </button>
              </div>
              {menu?.kind === "tab" && menu.tab.tabId === subTab.tabId && <div ref={menuRef} role="menu" aria-label={`${subLabel} options`}
                className="z-30 mt-1 mb-1 flex flex-col gap-0.5 rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-fade-in">
                <button type="button" role="menuitem"
                  onClick={() => { setMenu(undefined); void navigateBrowserTab({ tabId: subTab.tabId, action: "reload" }).catch(fail); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
                  <RotateCw size={12} /> Reload
                </button>
                <button type="button" role="menuitem" disabled={!isAwayFromHome(subTab.url, app.url)}
                  onClick={() => { setMenu(undefined); void revertWebAppTab(app.id, subTab.tabId).catch(fail); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40">
                  <RotateCcw size={12} /> Revert to home URL
                </button>
                <button type="button" role="menuitem"
                  onClick={() => { setMenu(undefined); void closeBrowserTab(subTab.tabId).catch(fail); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg">
                  <X size={12} /> Close tab
                </button>
              </div>}
            </div>;
          })}
        </div>}
      </div>;
    })}
    {!apps.length && <button type="button" onClick={() => openWebAppModal({})} className={cx(row, "text-fg-3 hover:bg-hover hover:text-fg-2")}>
      <Plus size={13} /><span className="truncate">Add web app (Slack, Admin, Gmail…)</span></button>}
  </nav>;
}

/** Permanent agents first (the default agent leads), then temporary ones. */
export function sidebarAgents(roles: readonly AgentRole[], defaultRoleId?: AgentRole["id"]): AgentRole[] {
  const rank = (role: AgentRole) => (role.id === defaultRoleId ? 0 : role.kind === "permanent" ? 1 : 2);
  return [...roles].sort((a, b) => rank(a) - rank(b));
}

/** Every agent, one click from its chat. */
export function AgentsNav({ onCreate }: { onCreate: () => void }) {
  const { roles, webAppsCount, defaultId, activeRoleId, liveAgents, decisions, secretRequests, unread, openAgent } = useHelmStore(useShallow((state) => ({
    roles: state.roles, webAppsCount: state.webApps.length, defaultId: defaultRoleOf(state)?.id, decisions: state.decisions, secretRequests: state.secretRequests, openAgent: state.openAgent,
    activeRoleId: state.section === "agents"
      ? state.threads.find((thread) => thread.id === state.threadId)?.roleId ?? state.agentRoleId ?? defaultRoleOf(state)?.id : undefined,
    // Strings (not arrays) so unrelated store updates keep this selector shallow-equal.
    liveAgents: [...new Set(state.runs.filter((run) => !isTerminalRunStatus(run.status)).map((run) => run.agentId))].sort().join(" "),
    unread: state.threads.filter((thread) => thread.unreadCount > 0).map((thread) => `${thread.roleId}:${thread.unreadCount}`).sort().join(" "),
  })));
  const pending = { decisions, secretRequests };
  const unreadFor = (id: AgentRole["id"]) => unread.split(" ").filter((item) => item.startsWith(`${id}:`))
    .reduce((sum, item) => sum + Number(item.slice(id.length + 1)), 0);
  return <nav aria-label="Agents" className="mt-4 flex flex-col gap-px px-2.5">
    <SectionHeader title="Agents" addLabel="New agent" onAdd={onCreate} />
    {sidebarAgents(roles, defaultId).map((role, index) => {
      const active = role.id === activeRoleId;
      const waiting = roleWaiting(pending, role.id);
      const blocked = isWaiting(waiting);
      const live = liveAgents.split(" ").includes(role.id);
      const temp = role.kind !== "permanent";
      const count = unreadFor(role.id);
      const shortcutNum = 4 + webAppsCount + index;
      const shortcut = shortcutNum <= 9 ? `  ${modKey}${shortcutNum}` : "";
      return <button key={role.id} type="button" data-agent-id={role.id} data-waiting={blocked || undefined} data-temp={temp || undefined}
        aria-current={active ? "page" : undefined} onClick={() => openAgent(role.id)} title={`${role.description || role.name}${shortcut}`}
        className={cx(row, active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg")}>
        <RoleAvatar slug={role.slug} size="sm" />
        <span className={cx("min-w-0 flex-1 truncate", temp && "text-fg-3 group-hover:text-fg-2")}>{role.name}</span>
        {role.id === defaultId && <Star size={10} className="shrink-0 fill-current text-fg-3" aria-label="Default agent" />}
        {temp && <span className="pill h-4 shrink-0 px-1 text-2xs" title="Temporary agent">temp</span>}
        {live && <span className="size-1.5 shrink-0 rounded-full bg-ok" role="img" aria-label="Running" title="Running" />}
        {blocked && <span className="size-1.5 shrink-0 rounded-full bg-warn" role="img" aria-label={waitingLabel(waiting)} title={waitingLabel(waiting)} />}
        {count > 0 && !blocked && <span className="tnum rounded-[5px] bg-info-soft px-1 text-2xs font-semibold text-info">{count}</span>}
      </button>;
    })}
    {!roles.length && <button type="button" onClick={onCreate} className={cx(row, "text-fg-3 hover:bg-hover hover:text-fg-2")}>
      <Plus size={13} /><span>New agent</span></button>}
  </nav>;
}
