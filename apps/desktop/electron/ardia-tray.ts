/** Helm's menu bar item: all there is to see of the app once it is set up. */
import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from "electron";
import { join } from "node:path";
import type { DictationHotkey } from "@helm/protocol";
import type { EngineFacts, SetupView } from "../src/lib/setup-state";
import { formatAcceleratorLabel, isSingleModifierShortcut } from "../src/lib/shortcut-recorder";

export interface ArdiaTrayHost {
  appRoot: string;
  view: () => SetupView | undefined;
  engine: () => EngineFacts;
  connected: () => boolean;
  opensAtLogin: () => boolean | undefined;
  setOpensAtLogin: (on: boolean) => void;
  openArdia: () => void;
  setUp: () => void;
  hotkey: () => DictationHotkey;
  /** Does what {@link hotkeyProblem} says. */
  fixHotkey: () => void;
  quit: () => void;
}

/** One plain line that says whether anything needs the person. */
export function trayStatus(engine: EngineFacts, connected: boolean, view?: SetupView): string {
  if (engine.state === "failed") return view?.problem?.title ?? "Helm isn't running";
  if (engine.state === "starting") return "Helm is starting…";
  if (connected || view?.done) return "Helm is running";
  return "Helm isn't set up yet";
}

/** One line for a dictation key that doesn't work, which a press on it helps with. */
export function hotkeyProblem({ shortcut, state }: DictationHotkey): string | undefined {
  const key = formatAcceleratorLabel(shortcut, process.platform === "darwin").replace(/ \(.*\)$/, "");
  if (state === "permission") return `${key} Needs Accessibility…`;
  if (state === "restart") return `Restart Helm to Use ${key}`;
  if (state === "failed") return isSingleModifierShortcut(shortcut) ? `${key} Stopped Working. Try Again` : `${key} Is Used by Another App…`;
  if (state === "unusable") return `${key} Can't Be Used Here. Choose Another…`;
  return undefined;
}

export function trayTemplate(host: ArdiaTrayHost): MenuItemConstructorOptions[] {
  const login = host.opensAtLogin(), problem = hotkeyProblem(host.hotkey());
  return [
    { label: trayStatus(host.engine(), host.connected(), host.view()), enabled: false },
    ...(problem ? [{ label: problem, click: host.fixHotkey }] : []),
    { type: "separator" },
    { label: "Open Ardia", click: host.openArdia },
    { label: "Set Up…", click: host.setUp },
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
  refresh(): void { if (!this.tray.isDestroyed()) this.tray.setContextMenu(Menu.buildFromTemplate(trayTemplate(this.host))); }
  destroy(): void { this.tray.destroy(); }
}
