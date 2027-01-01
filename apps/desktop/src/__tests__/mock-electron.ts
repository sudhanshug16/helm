import { mock } from "bun:test";

export const mockGlobalShortcuts = new Map<string, () => void>();

/** A mutable stand-in so tests can script macOS TCC status. */
export const mockSystemPreferences: Record<string, unknown> = {};
export const mockShell: { openExternal?: (url: string) => Promise<void> } = {};
export interface MockMenu {
  template: unknown[];
  emit: (event: string) => void;
}
export const mockTrayMenus: MockMenu[] = [];

let installed = false;

/**
 * Install a single shared `"electron"` mock for Bun tests (Bun's `mock.module` is process-global,
 * so separate test files must not clobber each other's named exports).
 */
export function installMockElectron(): void {
  if (installed) return;
  installed = true;
  mock.module("electron", () => ({
    BrowserWindow: class {
      static fromWebContents() { return null; }
    },
    Notification: class {
      static isSupported() { return false; }
    },
    desktopCapturer: { getSources: async () => [] },
    dialog: {},
    clipboard: { readText: () => "", writeText: () => {} },
    globalShortcut: {
      register: (accel: string, cb: () => void) => {
        if (mockGlobalShortcuts.has(accel)) return false;
        mockGlobalShortcuts.set(accel, cb);
        return true;
      },
      unregister: (accel: string) => { mockGlobalShortcuts.delete(accel); },
    },
    screen: {},
    Menu: class {
      static buildFromTemplate(template: unknown[]) {
        const listeners = new Map<string, (() => void)[]>();
        const menu = {
          template,
          on(event: string, fn: () => void) {
            const list = listeners.get(event) ?? [];
            list.push(fn);
            listeners.set(event, list);
          },
          emit(event: string) {
            for (const fn of listeners.get(event) ?? []) fn();
          },
        };
        mockTrayMenus.push(menu);
        return menu;
      }
    },
    nativeTheme: { shouldUseDarkColors: false, on: () => {} },
    powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
    Tray: class {
      private destroyed = false;
      setTitle() {}
      setToolTip() {}
      setContextMenu() {}
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; }
    },
    app: { getPath: () => "/tmp", getVersion: () => "0.0.0", isPackaged: false, isReady: () => false, whenReady: () => new Promise(() => {}), on: () => {}, once: () => {}, focus: () => {} },
    session: { fromPartition: () => ({}) },
    ipcMain: { handle: () => {}, on: () => {} },
    webContents: { fromId: () => undefined },
    shell: mockShell,
    systemPreferences: mockSystemPreferences,
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true, resize: () => ({}) }),
      createEmpty: () => ({}),
    },
  }));
}
