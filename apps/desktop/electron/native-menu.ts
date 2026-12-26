import { Menu, type BrowserWindow } from "electron";
import type { DesktopMenuInput } from "../src/lib/desktop-bridge";

/** Pop up an OS menu for the shell and answer with the picked item's id, or `null` when it was dismissed. */
export function popUpMenu(window: BrowserWindow, input: DesktopMenuInput): Promise<string | null> {
  return new Promise((resolve) => {
    const items = input.items.map((item): Electron.MenuItemConstructorOptions => "type" in item
      ? { type: "separator" }
      : { label: String(item.label), enabled: item.enabled !== false, click: () => resolve(item.id) });
    Menu.buildFromTemplate(items).popup({
      window, x: Math.round(input.x), y: Math.round(input.y),
      // macOS can report the close before the click that caused it.
      callback: () => { setTimeout(() => resolve(null), 100); },
    });
  });
}
