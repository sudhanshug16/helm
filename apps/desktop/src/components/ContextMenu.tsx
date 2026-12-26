import { useCallback, useState, type ReactNode } from "react";
import { getDesktopBridge } from "../lib/desktop-bridge";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { MenuPopover } from "./BrowserTabMenu";

export interface ContextMenuItem { action: string; label: string; onSelect: () => void }
interface OpenMenu { label: string; items: ContextMenuItem[]; point: { x: number; y: number } }

/**
 * A right-click menu: the OS's own in Helm Desktop, a popover in a plain browser. The OS menu draws above web
 * pages and is never under a window drag area, which swallows clicks on anything floating there.
 */
export function useContextMenu(kind: string): { open: (label: string, items: ContextMenuItem[], point: { x: number; y: number }) => void; menu: ReactNode } {
  const [current, setCurrent] = useState<OpenMenu>();
  const close = useCallback(() => setCurrent(undefined), []);
  const open = useCallback((label: string, items: ContextMenuItem[], point: { x: number; y: number }) => {
    const bridge = getDesktopBridge();
    if (!bridge?.showMenu) return setCurrent({ label, items, point });
    void bridge.showMenu({ items: items.map((item) => ({ id: item.action, label: item.label })), ...point })
      .then((id) => items.find((item) => item.action === id)?.onSelect())
      .catch((error) => useHelmStore.getState().notify(errorText(error)));
  }, []);
  const menu = current && <MenuPopover kind={kind} label={current.label} anchor={current.point} onClose={close}
    entries={current.items.map((item) => ({ action: item.action, label: item.label, enabled: true }))}
    onAction={(action) => current.items.find((item) => item.action === action)?.onSelect()} />;
  return { open, menu };
}
