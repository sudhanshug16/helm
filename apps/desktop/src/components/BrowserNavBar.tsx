import { Brain, LayoutGrid, MessageSquare, Search, Settings, SquareKanban } from "lucide-react";
import type { HelmPlace } from "../lib/places-url";
import type { PopoutSectionId } from "../lib/popout";
import { isMac } from "../lib/presentation";
import { cx, Kbd } from "./ui";
import logo from "../../assets/icons/icon.png";

const NAV_ITEMS: readonly { section: PopoutSectionId; label: string; icon: typeof MessageSquare; place: HelmPlace }[] = [
  { section: "agents", label: "Chat", icon: MessageSquare, place: { place: "new-chat" } },
  { section: "board", label: "Work", icon: SquareKanban, place: { place: "board" } },
  { section: "apps", label: "Apps", icon: LayoutGrid, place: { place: "apps" } },
  { section: "memory", label: "Memory", icon: Brain, place: { place: "memory" } },
  { section: "settings", label: "Settings", icon: Settings, place: { place: "settings" } },
];

/**
 * Slim top navigation shown ONLY when Helm is opened in a normal browser (outside Ardia and the desktop app).
 * Inside Ardia nothing changes: Ardia's own sidebar stays the sole navigation.
 */
export function BrowserNavBar({ activeSection, onNavigate, onOpenSearch }: {
  activeSection: PopoutSectionId;
  onNavigate: (place: HelmPlace) => void;
  onOpenSearch: () => void;
}) {
  return (
    <nav
      aria-label="Helm navigation"
      data-browser-nav
      className="flex h-10 shrink-0 items-center gap-1 border-b border-line bg-rail/80 px-3"
    >
      <button
        type="button"
        onClick={() => onNavigate({ place: "new-chat" })}
        className="mr-1.5 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs font-semibold text-fg hover:bg-hover"
        title="Helm — New Chat"
      >
        <img src={logo} alt="" width={18} height={18} className="size-[18px] rounded-[4px]" draggable={false} />
        <span className="hidden sm:inline">Helm</span>
      </button>

      <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
        {NAV_ITEMS.map(({ section, label, icon: Icon, place }) => {
          const active = activeSection === section;
          return (
            <button
              key={section}
              type="button"
              aria-current={active ? "page" : undefined}
              data-browser-nav-item={section}
              onClick={() => onNavigate(place)}
              className={cx(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
              )}
            >
              <Icon size={13} className={active ? "text-fg" : "text-fg-3"} />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        data-browser-search-trigger
        onClick={onOpenSearch}
        aria-label={`Search Helm (${isMac ? "Cmd+K" : "Ctrl+K"})`}
        className="ml-auto inline-flex h-7 shrink-0 items-center gap-2 rounded-md border border-line bg-field px-2.5 text-xs text-fg-3 transition-colors hover:border-line-2 hover:text-fg"
      >
        <Search size={12} />
        <span className="hidden sm:inline">Search…</span>
        <Kbd>{isMac ? "⌘K" : "Ctrl+K"}</Kbd>
      </button>
    </nav>
  );
}
