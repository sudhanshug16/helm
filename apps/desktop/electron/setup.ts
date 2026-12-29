/**
 * The setup window: the only window of the Helm app. It opens while something Helm needs is missing, does what the app
 * can do without asking, and closes when all is there. What it says is decided in `src/lib/setup-state.ts`.
 */
import type { BrowserWindow } from "electron";
import { setupView, type SetupAction, type SetupFacts, type SetupView } from "../src/lib/setup-state";
import { EVENTS } from "./channels";
import { diag } from "./diagnostics";
import type { ArdiaSetup } from "./ardia-setup";
import type { Engine } from "./engine";

export interface SetupOptions {
  platform: string;
  ardia: ArdiaSetup;
  engine: Pick<Engine, "facts" | "again" | "restart">;
  ardiaFound: () => Promise<boolean>;
  ardiaRuns: () => Promise<boolean>;
  permissions: () => SetupFacts["permissions"];
  requestPermission: (kind: Extract<SetupAction, { type: "permission" }>["kind"]) => Promise<unknown>;
  createWindow: () => BrowserWindow;
  /** Opens a web page although Ardia may not be there yet. */
  openWeb: (url: string) => void;
  openArdia: (url?: string) => Promise<boolean>;
  /** Ardia on what the person wanted when setup came up, or on Helm (`home`). */
  openHome: (home?: boolean) => Promise<void>;
  /** Setup has just been completed. */
  onDone: () => void;
  onChange?: (view: SetupView) => void;
  pollMs?: number;
  /** How long a plugin that is switched on may need to find helmd again (its longest wait is 30 s). */
  graceMs?: number;
}

export const GET_ARDIA_URL = "https://ardia.dev";
/** By its source Ardia opens its plugin settings for this. On Linux 0.2.53 did not, so there it only comes forward; on a Mac it is untested. */
const PLUGIN_SETTINGS_URL = "ardia://settings/plugins";

export class SetupController {
  view: SetupView | undefined;
  private window?: BrowserWindow;
  private timer?: ReturnType<typeof setTimeout>;
  private looking?: Promise<SetupView>;
  private pluginError?: string;
  /** Opened because something was missing: then it also closes by itself. */
  private closesItself = false;
  /** Something was set up in this window, not only waited out. */
  private hadSteps = false;
  private quietSince = Date.now();

  constructor(private readonly opts: SetupOptions) {}

  get open(): boolean { return !!this.window && !this.window.isDestroyed(); }
  owns(contents: unknown): boolean { return this.open && this.window!.webContents === contents; }

  /** The plugin's link to helmd came or went. */
  connected(on: boolean): void {
    if (on) this.opts.ardia.remember("turnedOn");
    else this.quietSince = Date.now();
    void this.refresh();
  }

  refresh(): Promise<SetupView> { return this.looking ??= this.look().finally(() => { this.looking = undefined; }); }

  private async look(): Promise<SetupView> {
    const { ardia, engine } = this.opts;
    const ardiaFound = await this.opts.ardiaFound();
    // The first time Helm puts itself into Ardia. Taken out by the person, it comes back only when they say so.
    if (ardiaFound && !ardia.added && !this.pluginError) {
      if (ardia.takenByAnother) this.pluginError = "Another Helm on this computer is in Ardia. Add this one to use it instead.";
      else this.add();
    }
    const quietLongEnough = Date.now() - this.quietSince > (this.opts.graceMs ?? 40_000) || !ardia.turnedOn;
    const running = !ardia.connected && quietLongEnough && await this.opts.ardiaRuns();
    const permissions = this.opts.permissions();
    if (permissions && Object.values(permissions).every(Boolean)) ardia.remember("permissionsSeen");
    const before = this.view;
    const view = this.view = setupView({
      platform: this.opts.platform, engine: engine.facts, ardiaFound, ardiaRunning: running,
      plugin: ardia.inPlace ? "added" : ardia.added ? "removed" : "none", ...(this.pluginError && { pluginError: this.pluginError }),
      connected: ardia.connected, turnedOn: ardia.turnedOn, ...(permissions && { permissions }), permissionsSkipped: ardia.permissionsSeen,
    });
    if (JSON.stringify(view) !== JSON.stringify(before)) {
      if (this.open) this.window!.webContents.send(EVENTS.setupChanged, view);
      this.opts.onChange?.(view);
    }
    if (view.done && !before?.done) this.opts.onDone();
    if (view.done && this.open && this.closesItself) this.finish();
    return view;
  }

  private add(): void {
    try {
      this.opts.ardia.add();
      this.pluginError = undefined;
      diag.info("app", "helm added to Ardia");
    } catch (error) {
      this.pluginError = error instanceof Error ? error.message : String(error);
      diag.warn("app", "could not add helm to Ardia", { error: this.pluginError });
    }
  }

  private finish(): void {
    this.closesItself = false;
    // Long enough to see the last tick.
    setTimeout(() => {
      this.window?.close();
      // After a passing problem the person goes back to what they were doing.
      void this.opts.openHome(this.hadSteps);
      this.hadSteps = false;
    }, 900);
  }

  /** Helm was opened: Ardia when all is there, otherwise the setup window. `quiet`: started, but not by the person. */
  async openHelm(quiet = false): Promise<void> {
    // helmd needs a moment after a start. Nothing is shown for it unless it fails.
    for (let i = 0; i < 75 && this.opts.engine.facts.state === "starting"; i++) await new Promise((done) => setTimeout(done, 200));
    const view = await this.refresh();
    if (!view.done) { this.show(true); return; }
    if (!quiet && !(await this.opts.openArdia())) { await this.refresh(); this.show(true); }
  }

  show(closesItself = false): void {
    if (!this.open) {
      this.window = this.opts.createWindow();
      this.window.on("closed", () => { this.window = undefined; clearTimeout(this.timer); });
      diag.info("app", "setup window opened", { step: this.view?.steps.find((step) => step.state === "now")?.id, problem: this.view?.problem?.title });
    } else { this.window!.show(); this.window!.focus(); }
    this.closesItself = closesItself && !this.view?.done;
    this.hadSteps ||= !this.view?.problem && !this.view?.done;
    this.poll();
  }

  private poll(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.refresh().finally(() => { if (this.open) this.poll(); }); }, this.opts.pollMs ?? 1500);
  }

  async act(action: SetupAction): Promise<void> {
    const { ardia, engine, openArdia, openWeb, requestPermission } = this.opts;
    diag.info("app", "setup action", { action: action.type });
    switch (action.type) {
      case "getArdia": openWeb(GET_ARDIA_URL); break;
      case "addPlugin": this.add(); if (this.pluginError) throw new Error(this.pluginError); break;
      case "openPlugins": if (!(this.opts.platform === "darwin" && await openArdia(PLUGIN_SETTINGS_URL)) && !(await openArdia())) throw new Error("Ardia didn't open. Open it yourself."); break;
      case "openArdia": this.window?.close(); await this.opts.openHome(); break;
      case "permission": await requestPermission(action.kind); break;
      case "skipPermissions": ardia.remember("permissionsSeen"); break;
      case "tryAgain": await engine.again(); break;
      case "restartEngine": await engine.restart(); break;
    }
    await this.looking;
    await this.refresh();
  }

  dispose(): void { clearTimeout(this.timer); if (this.open) this.window!.destroy(); }
}
