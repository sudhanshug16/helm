/** Helm's menu bar item in Ardia mode, when the app itself has no window. */
import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from "electron";
import { join } from "node:path";

export interface ArdiaTrayHost {
  appRoot: string;
  helmdRunning: () => boolean | undefined;
  browserConnected: () => boolean;
  opensAtLogin: () => boolean | undefined;
  setOpensAtLogin: (on: boolean) => void;
  openArdia: () => void;
  openSettings: () => void;
  askHelm: () => void;
  openWindow: () => void;
  leaveMode: () => void;
  quit: () => void;
}

/** One plain line that says whether anything needs the person. */
export function trayStatus(running: boolean | undefined, connected: boolean): string {
  if (connected) return "Helm is running";
  if (running === false) return "Helm isn't running";
  if (running === undefined) return "Helm is starting…";
  return "Turn Helm on in Ardia: Settings › Plugins";
}

export function trayTemplate(host: ArdiaTrayHost): MenuItemConstructorOptions[] {
  const login = host.opensAtLogin();
  return [
    { label: trayStatus(host.helmdRunning(), host.browserConnected()), enabled: false },
    { type: "separator" },
    { label: "Open Ardia", click: host.openArdia },
    { label: "Ask Helm…", click: host.askHelm },
    { label: "Settings…", click: host.openSettings },
    { type: "separator" },
    { label: "Open Helm's Window", click: host.openWindow },
    { label: "Use Helm's Window Instead of Ardia", click: host.leaveMode },
    ...(login === undefined ? [] : [{ label: "Open at Login", type: "checkbox" as const, checked: login, click: () => host.setOpensAtLogin(!login) }]),
    { type: "separator" },
    { label: "Quit Helm", click: host.quit },
  ];
}

export class ArdiaTray {
  private readonly tray: Tray;
  constructor(private readonly host: ArdiaTrayHost) {
    const image = nativeImage.createFromPath(join(host.appRoot, "assets/icons/icon.png"));
    this.tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 18, height: 18 }));
    this.tray.setToolTip("Helm");
    this.refresh();
  }
  refresh(): void { this.tray.setContextMenu(Menu.buildFromTemplate(trayTemplate(this.host))); }
  destroy(): void { this.tray.destroy(); }
}
