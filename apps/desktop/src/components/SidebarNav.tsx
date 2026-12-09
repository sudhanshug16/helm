import { Pencil, Plus, Star } from "lucide-react";
import { isTerminalRunStatus, type AgentRole } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, roleWaiting, waitingLabel } from "../lib/attention";
import { defaultRoleOf, useHelmStore } from "../store/useHelmStore";
import { WebAppIcon } from "./WebAppIcon";
import { cx, RoleAvatar } from "./ui";

const row = "group flex h-[30px] w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] transition-colors duration-100";

function SectionHeader({ title, addLabel, onAdd }: { title: string; addLabel: string; onAdd: () => void }) {
  return <div className="group/header flex h-6 items-center px-2">
    <h2 className="section-title flex-1">{title}</h2>
    <button type="button" className="icon-btn size-5 opacity-60 group-hover/header:opacity-100 focus-visible:opacity-100" title={addLabel} aria-label={addLabel} onClick={onAdd}><Plus size={12} /></button>
  </div>;
}

/** Sidebar Web Apps (Slack, Admin, Gmail…): each opens its persistent pod tab. */
export function AppsNav() {
  const { webApps, browserTabs, activeAppId, openWebApp, openWebAppModal } = useHelmStore(useShallow((state) => ({
    webApps: state.webApps, browserTabs: state.browserTabs, activeAppId: state.section === "app" ? state.activeAppId : undefined,
    openWebApp: state.openWebApp, openWebAppModal: state.openWebAppModal,
  })));
  const apps = [...webApps].sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
  return <nav aria-label="Apps" className="mt-4 flex flex-col gap-px px-2.5">
    <SectionHeader title="Apps" addLabel="Add web app" onAdd={() => openWebAppModal({})} />
    {apps.map((app) => {
      const tab = browserTabs.find((item) => item.appId === app.id);
      const active = app.id === activeAppId;
      return <div key={app.id} data-app-id={app.id} className={cx("group relative flex items-center rounded-md", active ? "bg-active" : "hover:bg-hover")}>
        <button type="button" aria-current={active ? "page" : undefined} onClick={() => openWebApp(app.id)} title={`${app.name}\n${app.url}`}
          className={cx(row, "pr-7", active ? "text-fg" : "text-fg-2 group-hover:text-fg")}>
          <WebAppIcon app={app} favIconUrl={tab?.favIconUrl} />
          <span className="min-w-0 flex-1 truncate">{app.name}</span>
          {tab && <span className={cx("size-1.5 shrink-0 rounded-full transition-opacity group-hover:opacity-0 group-focus-within:opacity-0", tab.agentActive ? "bg-info" : "bg-ok")} role="img"
            aria-label={tab.agentActive ? "An agent is using this app" : "Open in the pod browser"} title={tab.agentActive ? "An agent is using this app" : "Open in the pod browser"} />}
        </button>
        <button type="button" className="icon-btn absolute right-1 size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" title={`Edit ${app.name}`} aria-label={`Edit ${app.name}`}
          onClick={() => openWebAppModal({ id: app.id })}><Pencil size={11} /></button>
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
  const { roles, defaultId, activeRoleId, liveAgents, decisions, secretRequests, unread, openAgent } = useHelmStore(useShallow((state) => ({
    roles: state.roles, defaultId: defaultRoleOf(state)?.id, decisions: state.decisions, secretRequests: state.secretRequests, openAgent: state.openAgent,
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
    {sidebarAgents(roles, defaultId).map((role) => {
      const active = role.id === activeRoleId;
      const waiting = roleWaiting(pending, role.id);
      const blocked = isWaiting(waiting);
      const live = liveAgents.split(" ").includes(role.id);
      const temp = role.kind !== "permanent";
      const count = unreadFor(role.id);
      return <button key={role.id} type="button" data-agent-id={role.id} data-waiting={blocked || undefined} data-temp={temp || undefined}
        aria-current={active ? "page" : undefined} onClick={() => openAgent(role.id)} title={role.description || role.name}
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
