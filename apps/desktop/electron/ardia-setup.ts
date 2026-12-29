/**
 * "Add to Ardia": puts Helm's plugin into the Ardia browser on this computer, keeps it current, and takes it out again.
 *
 * Ardia reads plugins from `<config>/plugins/<id>` and never runs one until the person switches it on in Ardia's
 * Settings › Plugins, which Helm neither can nor should do for them.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { DesktopArdiaStatus as FullStatus } from "../src/lib/desktop-bridge";

export const ARDIA_BUNDLE_ID = "dev.ardia.browser";
const PLUGIN_ID = "helm";

type DesktopArdiaStatus = Omit<FullStatus, "windowShown">;

/** Kept in the app's own data folder (0600). */
interface Saved {
  /** The person added Helm to Ardia. */
  added: boolean;
  /** Pages in Ardia send this with every call to the app. */
  key?: string;
  /** What the app wrote, so a copy someone changed is recognised. */
  files?: Record<string, string>;
  /** No main window: Ardia is the interface. */
  mode: boolean;
  /** Ardia mode, not the person, made Helm open at login. */
  login?: boolean;
}

export interface ArdiaSetupOptions {
  /** `app.getPath("userData")`. */
  userData: string;
  /** The plugin this app ships. */
  pluginSource: string;
  /** Address Helm's pages open at. */
  pageUrl: string;
  home: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Where Ardia is, or undefined (tests replace it). */
  findApp?: () => string | undefined;
}

export function ardiaConfigDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.HELM_ARDIA_CONFIG) return env.HELM_ARDIA_CONFIG;
  const base = env.XDG_CONFIG_HOME;
  return join(base && isAbsolute(base) ? base : join(home, ".config"), "ardia");
}

export function findArdiaApp(home: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env.HELM_ARDIA_APP) return existsSync(env.HELM_ARDIA_APP) ? env.HELM_ARDIA_APP : undefined;
  const places = platform === "darwin" ? ["/Applications/Ardia.app", join(home, "Applications/Ardia.app")]
    : platform === "win32" ? []
      : [...(env.PATH ?? "").split(":").filter(Boolean).map((dir) => join(dir, "ardia")), "/usr/bin/ardia"];
  return places.find((path) => existsSync(path));
}

/** Whether Ardia is on this computer at all. On a Mac it may also sit outside the usual folders, where macOS still opens it. */
export async function hasArdia(home: string): Promise<boolean> {
  if (findArdiaApp(home)) return true;
  if (process.platform !== "darwin" || process.env.HELM_ARDIA_APP) return false;
  return new Promise((resolve) => execFile("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == '${ARDIA_BUNDLE_ID}'`], { timeout: 5000 },
    (error, stdout) => resolve(!error && !!stdout.trim())));
}

/** Every file below `root` with its content hash; undefined when there is no folder. Links are never followed. */
export function fingerprint(root: string): Record<string, string> | undefined {
  try { if (!lstatSync(root).isDirectory()) return undefined; } catch { return undefined; }
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name !== ".DS_Store") {
        files[relative(root, path).replaceAll("\\", "/")] = entry.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "link";
      }
    }
  };
  walk(root);
  return files;
}

const same = (a: Record<string, string> | undefined, b: Record<string, string> | undefined) => {
  if (!a || !b) return false;
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
};

function writePrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const next = `${path}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, path);
}

export class ArdiaSetup {
  private saved: Saved;
  private readonly file: string;
  private readonly configDir: string;
  /** Helm's plugin is switched on in Ardia and talking to helmd. */
  connected = false;

  constructor(private readonly opts: ArdiaSetupOptions) {
    this.file = join(opts.userData, "ardia.json");
    this.configDir = ardiaConfigDir(opts.home, opts.env);
    this.saved = { added: false, mode: false };
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Saved>;
      this.saved = {
        added: raw.added === true, mode: raw.added === true && raw.mode === true, ...(raw.login === true && { login: true }),
        ...(typeof raw.key === "string" && { key: raw.key }), ...(raw.files && typeof raw.files === "object" && { files: raw.files }),
      };
    } catch { /* never added */ }
  }

  private get pluginDir() { return join(this.configDir, "plugins", PLUGIN_ID); }
  private get addressFile() { return join(this.configDir, "helm.json"); }
  private app() { return (this.opts.findApp ?? (() => findArdiaApp(this.opts.home, this.opts.env, this.opts.platform)))(); }

  get added(): boolean { return this.saved.added; }
  get mode(): boolean { return this.saved.mode; }
  get setsLogin(): boolean { return this.saved.login === true; }
  setLogin(login: boolean): void { this.save({ ...this.saved, login }); }
  get key(): string | undefined { return this.saved.added ? this.saved.key : undefined; }

  /** `ours`: exactly what this app wrote. `changed`: someone edited it, or put another copy (or a link) there. */
  private copy(): "none" | "ours" | "changed" {
    try { lstatSync(this.pluginDir); } catch { return "none"; }
    return same(fingerprint(this.pluginDir), this.saved.files) ? "ours" : "changed";
  }

  status(): DesktopArdiaStatus {
    const copy = this.copy();
    return {
      supported: (this.opts.platform ?? process.platform) !== "win32",
      installed: !!this.app(), added: this.saved.added && copy !== "none", missing: this.saved.added && copy === "none", changed: copy === "changed", connected: this.connected, mode: this.saved.mode,
      current: copy === "ours" && same(this.saved.files, fingerprint(this.opts.pluginSource)),
    };
  }

  /** The person clicked Add (or Add again). A copy that is not ours is kept beside Ardia's plugins, never deleted. */
  add(): DesktopArdiaStatus {
    if (!this.app()) throw new Error("Ardia isn't installed on this computer. Get it from ardia.dev, then try again.");
    if (this.copy() === "changed") this.setAside();
    const key = randomBytes(32).toString("base64url");
    const files = this.place();
    writePrivate(this.addressFile, { url: this.opts.pageUrl, key });
    this.save({ ...this.saved, added: true, key, files });
    return this.status();
  }

  /** On launch: after a Helm update, replace the copy we wrote. One that was changed or removed is left alone. */
  keepCurrent(): "off" | "current" | "updated" | "changed" | "removed" {
    if (!this.saved.added) return "off";
    const copy = this.copy();
    if (copy === "none") return "removed";
    if (copy === "changed") return "changed";
    if (same(this.saved.files, fingerprint(this.opts.pluginSource))) return "current";
    this.save({ ...this.saved, files: this.place() });
    return "updated";
  }

  remove(): DesktopArdiaStatus {
    const copy = this.copy();
    if (copy === "changed") this.setAside();
    else if (copy === "ours") rmSync(this.pluginDir, { recursive: true, force: true });
    try {
      const address = JSON.parse(readFileSync(this.addressFile, "utf8")) as { key?: unknown };
      if (address.key === this.saved.key) rmSync(this.addressFile, { force: true });
    } catch { /* gone, or not ours */ }
    this.connected = false;
    this.save({ added: false, mode: false });
    return this.status();
  }

  setMode(mode: boolean): void {
    if (mode && !this.saved.added) throw new Error("Add Helm to Ardia first.");
    this.save({ ...this.saved, mode });
  }

  private place(): Record<string, string> {
    const source = this.opts.pluginSource;
    const files = fingerprint(source);
    if (!files?.["plugin.json"]) throw new Error("This build of Helm has no Ardia plugin in it.");
    // Written beside the plugins folder and moved in whole: Ardia reloads a plugin as soon as its files change.
    const next = join(this.configDir, `.helm-plugin-${process.pid}`);
    rmSync(next, { recursive: true, force: true });
    mkdirSync(join(this.configDir, "plugins"), { recursive: true });
    cpSync(source, next, { recursive: true });
    rmSync(this.pluginDir, { recursive: true, force: true });
    renameSync(next, this.pluginDir);
    return files;
  }

  private setAside(): void {
    const base = join(this.configDir, "helm-plugin-kept");
    let target = base;
    for (let n = 2; existsSync(target); n++) target = `${base}-${n}`;
    renameSync(this.pluginDir, target);
  }

  private save(next: Saved): void {
    this.saved = next;
    writePrivate(this.file, next);
  }
}

/** Command that brings Ardia to the front, with an address when given. */
export interface OpenCommand { command: string; args: string[]; /** The program is Ardia itself, not a helper that ends at once. */ stays?: boolean }
export function openArdiaCommand(app: string | undefined, url: string | undefined, platform: NodeJS.Platform = process.platform): OpenCommand | undefined {
  const args = url ? [url] : [];
  if (platform === "darwin") return { command: "/usr/bin/open", args: app ? ["-a", app, ...args] : ["-b", ARDIA_BUNDLE_ID, ...args] };
  return app && statSync(app, { throwIfNoEntry: false })?.isFile() ? { command: app, args, stays: true } : undefined;
}

/** True once Ardia was asked to open. Ardia started here must outlive Helm and never fill a pipe Helm holds. */
export function runOpenCommand(open: OpenCommand | undefined): Promise<boolean> {
  if (!open) return Promise.resolve(false);
  return new Promise((resolve) => {
    if (open.stays) {
      const child = spawn(open.command, open.args, { detached: true, stdio: "ignore" });
      child.once("error", () => resolve(false));
      child.once("spawn", () => { child.unref(); resolve(true); });
    } else execFile(open.command, open.args, { timeout: 10_000 }, (error) => resolve(!error));
  });
}
