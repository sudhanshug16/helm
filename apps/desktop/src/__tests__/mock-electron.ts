import { mock } from "bun:test";

export interface MockNativeImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(o: { width?: number; height?: number }): MockNativeImage;
  toDataURL(): string;
}

const makeImg = (w: number, h: number): MockNativeImage => ({
  isEmpty: () => w === 0,
  getSize: () => ({ width: w, height: h }),
  resize: (o) => makeImg(o.width ?? Math.round((w * (o.height ?? h)) / h), o.height ?? Math.round((h * (o.width ?? w)) / w)),
  toDataURL: () => `data:image/png;base64,${w}x${h}`,
});

export const mockGlobalShortcuts = new Map<string, () => void>();

/** Mutable stand-ins so tests can script dialog answers and macOS TCC status. */
export const mockDialog: {
  showMessageBox: (...args: unknown[]) => Promise<{ response: number; checkboxChecked?: boolean }>;
} = {
  showMessageBox: async () => ({ response: 2 }),
};
export const mockSystemPreferences: Record<string, unknown> = {};
/** Every `clipboard.writeText` call, in order (tests may clear it). */
export const mockClipboardWrites: string[] = [];
/** Every `Menu.buildFromTemplate(...).popup(...)`: the template and popup options (tests may clear it). */
export const mockMenuPopups: { template: Array<Record<string, unknown>>; options?: Record<string, unknown> }[] = [];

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
    clipboard: { readText: () => "", writeText: (text: string) => { mockClipboardWrites.push(text); } },
    globalShortcut: {
      register: (accel: string, cb: () => void) => {
        if (mockGlobalShortcuts.has(accel)) return false;
        mockGlobalShortcuts.set(accel, cb);
        return true;
      },
      unregister: (accel: string) => { mockGlobalShortcuts.delete(accel); },
    },
    screen: {},
    // Inert stand-ins so modules like `browser-manager.ts` can be imported (only their pure methods are exercised).
    Menu: class {
      static buildFromTemplate(template: Array<Record<string, unknown>> = []) {
        const appended: unknown[] = [];
        // Match real Electron: lone separators are stripped, and `append(undefined)` throws `TypeError: Invalid item`.
        const items = template.filter((item) => item.type !== "separator" || template.length > 1);
        return {
          popup: (options?: Record<string, unknown>) => { mockMenuPopups.push({ template: [...template, ...appended as Array<Record<string, unknown>>], options }); },
          append: (item: unknown) => {
            if (!item || typeof item !== "object") throw new TypeError("Invalid item");
            appended.push(item);
          },
          items,
        };
      }
    },
    WebContentsView: class {},
    MenuItem: class {
      constructor(public readonly options: Record<string, unknown> = {}) {
        Object.assign(this, options);
      }
    },
    protocol: { handle: () => {}, registerSchemesAsPrivileged: () => {} },
    net: { fetch: async () => new Response("") },
    nativeTheme: { shouldUseDarkColors: false, on: () => {} },
    BaseWindow: class {},
    powerMonitor: { on: () => {} },
    powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
    Tray: class {},
    app: { getPath: () => "/tmp", getVersion: () => "0.0.0", isPackaged: false, isReady: () => false, whenReady: () => new Promise(() => {}), on: () => {}, once: () => {}, focus: () => {} },
    session: { fromPartition: () => ({}) },
    ipcMain: { handle: () => {}, on: () => {} },
    webContents: { fromId: () => undefined },
    shell: {},
    systemPreferences: mockSystemPreferences,
    nativeImage: {
      createFromBuffer: (buf: Buffer) => (buf[0] === 0x89 ? makeImg(32, 32) : makeImg(0, 0)),
      createFromBitmap: (_b: Buffer, o: { width: number; height: number }) => makeImg(o.width, o.height),
      createFromDataURL: () => makeImg(128, 128),
    },
  }));
}
