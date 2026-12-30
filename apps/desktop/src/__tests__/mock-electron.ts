import { mock } from "bun:test";

export const mockGlobalShortcuts = new Map<string, () => void>();

/** Mutable stand-ins so tests can script dialog answers and macOS TCC status. */
export const mockDialog: {
  showMessageBox: (...args: unknown[]) => Promise<{ response: number; checkboxChecked?: boolean }>;
} = {
  showMessageBox: async () => ({ response: 2 }),
};
export const mockSystemPreferences: Record<string, unknown> = {};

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
    dialog: {
      showMessageBox: (...args: unknown[]) => mockDialog.showMessageBox(...args),
    },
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
    Menu: class {},
    nativeTheme: { shouldUseDarkColors: false, on: () => {} },
    powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
    Tray: class {},
    app: { getPath: () => "/tmp", getVersion: () => "0.0.0", isPackaged: false, isReady: () => false, whenReady: () => new Promise(() => {}), on: () => {}, once: () => {}, focus: () => {} },
    session: { fromPartition: () => ({}) },
    ipcMain: { handle: () => {}, on: () => {} },
    webContents: { fromId: () => undefined },
    shell: {},
    systemPreferences: mockSystemPreferences,
    nativeImage: {},
  }));
}
