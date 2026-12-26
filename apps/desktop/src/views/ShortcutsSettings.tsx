import { Blocks, Brain, FolderOpen, Globe, Keyboard, LayoutGrid, MessageSquare, RotateCcw, Settings2, Video, type LucideIcon } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { NavShortcutRecorder } from "../components/ShortcutRecorder";
import { WebAppIcon } from "../components/WebAppIcon";
import { desktopPlatform } from "../lib/desktop-bridge";
import {
  formatNavShortcut,
  navShortcutKeyForApp,
  navShortcutKeyForProject,
  navShortcutKeyForSection,
  type NavShortcutSectionId,
  type NavShortcutTargetKey,
} from "../lib/nav-shortcuts";
import { modKey } from "../lib/presentation";
import { resolveSidebarItems } from "../lib/sidebar-order";
import { useHelmStore } from "../store/useHelmStore";
import { SettingsGroup } from "./SettingsGeneral";
import { Kbd } from "../components/ui";

const isMacPlatform = () => {
  const p = desktopPlatform();
  return p === "mac" || (p === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
};

const CORE_META: Record<NavShortcutSectionId, { label: string; icon: LucideIcon; defaultHint?: string; subtitle?: string }> = {
  browser: { label: "Browser", icon: Globe },
  board: { label: "Board", icon: LayoutGrid },
  apps: { label: "Apps", icon: Blocks },
  agents: { label: "Chat", icon: MessageSquare },
  clips: { label: "Clips", icon: Video, defaultHint: `⇧${modKey}2` },
  memory: { label: "Memory", icon: Brain, subtitle: "Settings → Memory" },
  settings: { label: "Settings", icon: Settings2, defaultHint: `${modKey},` },
};

function ShortcutRow({
  target,
  icon,
  label,
  subtitle,
  value,
  onChange,
  isMac,
}: {
  target: NavShortcutTargetKey;
  icon: React.ReactNode;
  label: string;
  subtitle?: string;
  value?: string;
  onChange: (accel: string | undefined) => void;
  isMac: boolean;
}) {
  return (
    <div data-shortcut-row={target} className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-0">
      <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-2">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-fg">{label}</p>
        {subtitle && <p className="truncate text-2xs text-fg-3">{subtitle}</p>}
      </div>
      <NavShortcutRecorder
        target={target}
        value={value}
        compact
        isMac={isMac}
        ariaLabel={`Keyboard shortcut for ${label}`}
        onChange={onChange}
      />
    </div>
  );
}

/** Settings → Shortcuts: assign a direct keyboard shortcut to any Web App, screen, or project. */
export function ShortcutsSettings() {
  const { webApps, sidebarOrder, projects, navShortcuts, setNavShortcut, resetNavShortcuts, notify } = useHelmStore(useShallow((state) => ({
    webApps: state.webApps,
    sidebarOrder: state.sidebarOrder,
    projects: state.projects,
    navShortcuts: state.navShortcuts,
    setNavShortcut: state.setNavShortcut,
    resetNavShortcuts: state.resetNavShortcuts,
    notify: state.notify,
  })));
  const isMac = isMacPlatform();
  const primary = resolveSidebarItems(webApps, sidebarOrder);
  const activeProjects = projects.filter((p) => !p.archivedAt);
  const customCount = Object.keys(navShortcuts).length;

  const update = (target: NavShortcutTargetKey, label: string, accel: string | undefined) => {
    setNavShortcut(target, accel);
    notify(accel ? `Shortcut for ${label}: ${formatNavShortcut(accel, isMac)}` : `Cleared shortcut for ${label}`);
  };

  const secondaryScreens: NavShortcutSectionId[] = ["clips", "memory", "settings"];

  return (
    <div className="flex flex-col gap-8" data-shortcuts-settings>
      <SettingsGroup
        title="Workspace & sites"
        description="Assign a direct shortcut to jump to any Web App or workspace screen from anywhere in Helm, even while locked inside another section's tabs."
        actions={customCount > 0 ? (
          <button
            type="button"
            data-reset-nav-shortcuts
            className="btn btn-ghost h-7 px-2.5 text-xs text-fg-3 hover:text-fg"
            onClick={() => {
              resetNavShortcuts();
              notify("Cleared all custom navigation shortcuts");
            }}
          >
            <RotateCcw size={12} /> Reset all ({customCount})
          </button>
        ) : undefined}
      >
        <div className="card flex flex-col overflow-hidden">
          {primary.map((entry, index) => {
            const posHint = index < 9 ? `Sidebar position ${modKey}${index + 1}` : "Sidebar item";
            if (entry.kind === "app") {
              const target = navShortcutKeyForApp(entry.app.id);
              return (
                <ShortcutRow
                  key={target}
                  target={target}
                  icon={<WebAppIcon app={entry.app} size={15} />}
                  label={entry.app.name}
                  subtitle={`${posHint} · ${entry.app.url.replace(/^https?:\/\//, "")}`}
                  value={navShortcuts[target]}
                  isMac={isMac}
                  onChange={(accel) => update(target, entry.app.name, accel)}
                />
              );
            }
            const meta = CORE_META[entry.sectionId];
            const Icon = meta.icon;
            const target = navShortcutKeyForSection(entry.sectionId);
            return (
              <ShortcutRow
                key={target}
                target={target}
                icon={<Icon size={14} />}
                label={meta.label}
                subtitle={posHint}
                value={navShortcuts[target]}
                isMac={isMac}
                onChange={(accel) => update(target, meta.label, accel)}
              />
            );
          })}
          {(() => {
            const chatIndex = primary.length;
            const chatTarget = navShortcutKeyForSection("agents");
            return (
              <ShortcutRow
                key={chatTarget}
                target={chatTarget}
                icon={<MessageSquare size={14} />}
                label="Chat"
                subtitle={chatIndex < 9 ? `Sidebar position ${modKey}${chatIndex + 1}` : "Sidebar item"}
                value={navShortcuts[chatTarget]}
                isMac={isMac}
                onChange={(accel) => update(chatTarget, "Chat", accel)}
              />
            );
          })()}
        </div>
      </SettingsGroup>

      <SettingsGroup title="Other screens" description="Quick jumps for secondary screens in the bottom sidebar.">
        <div className="card flex flex-col overflow-hidden">
          {secondaryScreens.map((sectionId) => {
            const meta = CORE_META[sectionId];
            const Icon = meta.icon;
            const target = navShortcutKeyForSection(sectionId);
            return (
              <ShortcutRow
                key={target}
                target={target}
                icon={<Icon size={14} />}
                label={meta.label}
                subtitle={meta.subtitle ?? (meta.defaultHint ? `Built-in: ${meta.defaultHint}` : "No built-in shortcut")}
                value={navShortcuts[target]}
                isMac={isMac}
                onChange={(accel) => update(target, meta.label, accel)}
              />
            );
          })}
        </div>
      </SettingsGroup>

      {activeProjects.length > 0 && (
        <SettingsGroup title="Projects" description="Jump straight to a project's context chat.">
          <div className="card flex flex-col overflow-hidden">
            {activeProjects.map((project) => {
              const target = navShortcutKeyForProject(project.id);
              return (
                <ShortcutRow
                  key={target}
                  target={target}
                  icon={<FolderOpen size={14} style={{ color: project.color }} />}
                  label={project.name}
                  subtitle="Project chat"
                  value={navShortcuts[target]}
                  isMac={isMac}
                  onChange={(accel) => update(target, project.name, accel)}
                />
              );
            })}
          </div>
        </SettingsGroup>
      )}

      <SettingsGroup title="Navigation shortcuts" description="Built-in keyboard controls across Top Places, Tabs, Chats, and Ask Helm.">
        <div className="card divide-y divide-line text-xs">
          {[
            { label: "Jump to pinned Top Place (slots 1–9)", keys: `${modKey}1 – ${modKey}9` },
            { label: "Jump to sidebar Tabs & Chats (hold modifier to preview badges)", keys: isMac ? "⌃1 – ⌃9" : "Alt+1 – Alt+9" },
            { label: "Step up / down through Tabs & Chats", keys: isMac ? "⌥⌘↑ / ⌥⌘↓" : "Ctrl+Alt+↑ / ↓" },
            { label: "Open Split View beside current tab, chat, or app", keys: isMac ? "⇧⌘\\" : "Ctrl+Shift+\\" },
            { label: "Switch focus between left & right Split Tab panes", keys: isMac ? "⌥⌘← / ⌥⌘→" : "Ctrl+Alt+← / →" },
            { label: "Open a sidebar tab or chat in Split View", keys: isMac ? "⌥+Click or drag onto row" : "Alt+Click or drag onto row" },
            { label: "Open any webpage link directly in a Split Tab", keys: "Right-click link → Open Link in Split Tab" },
            { label: "Close any tab, chat, or split half", keys: `${modKey}W or Middle-click` },
            { label: "Reopen last closed browser tab", keys: `⇧${modKey}T` },
            { label: "Switch between recent Places, Tabs & Chats", keys: "Ctrl+Tab / Ctrl+Shift+Tab" },
            { label: "Jump to next waiting item", keys: isMac ? "⇧⌘U" : "Ctrl+Shift+U" },
            { label: "Toggle sidebar open / hidden", keys: `${modKey}\\` },
            { label: "Ask Helm in Split View beside current page / app", keys: `${modKey}J` },
            { label: "New standalone chat", keys: `${modKey}N` },
            { label: "New browser tab", keys: `${modKey}T` },
            { label: "Command Palette (search everything)", keys: `${modKey}P` },
            { label: "Previous / Next view", keys: `${modKey}[ / ${modKey}]` },
          ].map((item) => (
            <div key={item.label} className="flex items-center justify-between gap-4 px-4 py-2.5">
              <span className="flex items-center gap-2 text-fg-2">
                <Keyboard size={12} className="shrink-0 text-fg-3" />
                {item.label}
              </span>
              <span className="shrink-0"><Kbd>{item.keys}</Kbd></span>
            </div>
          ))}
        </div>
      </SettingsGroup>
    </div>
  );
}
