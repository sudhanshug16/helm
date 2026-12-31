import { active, layout } from "ardia/tabs";
import { snapshot } from "ardia/state";
import { isDark } from "ardia/theme";
import type { ViewContext } from "ardia/ui";
import { Favicon } from "ardia/widgets";
import { helm } from "./store";

type Tile = { id: string; url: string; favicon: string | null; title: string; active: boolean; pinKind: string; folderId: string | null };
type Props = { profile: string };

// 0.2.53 uses pinnedSelectedFill only for unknown icons. With a known icon even Fill
// takes its colour. Paint just the active face, leaving the native grid and hit targets in place.
// Append is anchored at the bottom of the grid. A wrap here takes the whole sidebar height.
export default function Bookmarks({ profile }: Props, cx: ViewContext<Props>) {
  helm.redrawBookmarks = () => cx.notify();
  const selected = active();
  if (selected?.pinKind !== "tile" || selected.profile !== profile || selected.splitId) return null;

  const state = snapshot({ include: ["settings", "windowOrder"] }) as {
    settings: { sidebarWidth: number; balancedTopApps: boolean; minimalismMode: boolean };
    windowOrder: string[];
  };
  const { sidebarWidth, balancedTopApps, minimalismMode } = state.settings;
  // The slot is shared across windows. Keep native selection when it can't be located
  // unambiguously, or the tile has its own split or folder treatment.
  if (state.windowOrder.length !== 1 || balancedTopApps || minimalismMode) return null;
  const grid = layout({ profile, windowId: selected.windowId });
  const tiles: Tile[] = grid?.tabs.filter((tab: Tile) => tab.pinKind === "tile") ?? [];
  const tab = tiles.find((item) => item.active);
  if (!tab || tab.folderId) return null;

  const cells = [...new Set(tiles.map((item) => item.folderId ?? item.id))];
  const index = cells.indexOf(tab.id);
  // Ardia's unbalanced grid uses 9pt side insets, a 50pt minimum, 6pt gaps and 41pt tiles.
  const { scale, text, icon } = helm.rows, at = (points: number) => `${points * scale}px`;
  const gap = 6, height = Math.round(41 * text), room = sidebarWidth - 2 * 9 + gap;
  const columns = Math.min(cells.length, Math.floor(room / (50 + gap)));
  const pitch = Math.floor(room / columns);
  const left = Math.floor((room % columns) / 2) + index % columns * pitch;
  const rowsBelow = Math.ceil(cells.length / columns) - Math.floor(index / columns) - 1;
  const top = -height - rowsBelow * (height + gap);
  const fill = isDark() ? "bg-[#535d70]" : "bg-[#ffffff]";
  return (
    <div class="relative w-full">
      <div class={`absolute left-[${at(left)}] top-[${at(top)}] w-[${at(pitch - gap)}] h-[${at(height)}] rounded-[${at(10)}] flex items-center justify-center shadow-sm ${fill}`}>
        <Favicon url={tab.url} favicon={tab.favicon ?? undefined} title={tab.title} size={icon * scale} />
      </div>
    </div>
  );
}
