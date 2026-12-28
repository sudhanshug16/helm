import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import {
  buildLinuxDesktopEntry,
  getDefaultBrowserStatus,
  IncomingWebUrlQueue,
  normalizeIncomingWebUrl,
  openDefaultBrowserOsSettings,
  setAsDefaultBrowser,
  webUrlFromArgv,
  type DefaultBrowserDeps,
} from "../../electron/default-browser";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserSettings } from "../views/BrowserSettings";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

describe("Incoming OS web URL handling", () => {
  test("normalizeIncomingWebUrl validates http(s) URLs and rejects credentials / unsafe schemes", () => {
    expect(normalizeIncomingWebUrl("https://github.com/noscrubs/helm/pull/1?x=1#diff")).toBe("https://github.com/noscrubs/helm/pull/1?x=1#diff");
    expect(normalizeIncomingWebUrl("  http://localhost:3000/test  ")).toBe("http://localhost:3000/test");
    expect(normalizeIncomingWebUrl("https://user:pass@example.com/")).toBeUndefined();
    expect(normalizeIncomingWebUrl("helm://chat/thread/thr_1")).toBeUndefined();
    expect(normalizeIncomingWebUrl("javascript:alert(1)")).toBeUndefined();
    expect(normalizeIncomingWebUrl("file:///etc/passwd")).toBeUndefined();
    expect(normalizeIncomingWebUrl(`https://example.com/${"a".repeat(9000)}`)).toBeUndefined();
  });

  test("webUrlFromArgv extracts URL from Linux/Windows argv while skipping flags", () => {
    expect(webUrlFromArgv(["/usr/bin/helm", "--new-window", "https://linear.app/issue/1"])).toBe("https://linear.app/issue/1");
    expect(webUrlFromArgv(["helm.exe", "--", "https://mail.google.com/mail/u/0/#inbox"])).toBe("https://mail.google.com/mail/u/0/#inbox");
    expect(webUrlFromArgv(["/usr/bin/helm", "--flag=https://ignored.example"])).toBeUndefined();
    expect(webUrlFromArgv(["/usr/bin/helm", "helm://chat/thread/thr_1"])).toBeUndefined();
  });

  test("IncomingWebUrlQueue buffers before shell boot, flushes in order, delivers live, and re-buffers on reset", () => {
    const delivered: string[] = [];
    const queue = new IncomingWebUrlQueue((url) => { delivered.push(url); return true; });

    expect(queue.push("https://one.example/")).toBe(true);
    expect(queue.push("https://two.example/")).toBe(true);
    expect(queue.push("file:///bad")).toBe(false);
    expect(delivered).toEqual([]);
    expect(queue.size()).toBe(2);

    expect(queue.flush()).toBe(2);
    expect(delivered).toEqual(["https://one.example/", "https://two.example/"]);

    // Live delivery once flushed.
    expect(queue.push("https://three.example/")).toBe(true);
    expect(delivered).toEqual(["https://one.example/", "https://two.example/", "https://three.example/"]);

    // Reload resets delivery until next flush.
    queue.reset();
    expect(queue.push("https://four.example/")).toBe(true);
    expect(delivered).toHaveLength(3);
    expect(queue.flush()).toBe(1);
    expect(delivered).toEqual(["https://one.example/", "https://two.example/", "https://three.example/", "https://four.example/"]);
  });
});

describe("Default browser registration across platforms", () => {
  test("dev (unpackaged) builds report unsupported by default so dev runs never hijack OS browser", async () => {
    const deps: DefaultBrowserDeps = {
      platform: "darwin",
      env: {},
      app: {
        isPackaged: false,
        isDefaultProtocolClient: () => false,
        setAsDefaultProtocolClient: () => { throw new Error("must not register in dev"); },
      },
    };
    const status = getDefaultBrowserStatus(deps);
    expect(status).toMatchObject({ isDefault: false, supported: false, platform: "darwin" });
    const res = await setAsDefaultBrowser(deps);
    expect(res.isDefault).toBe(false);
    expect(res.supported).toBe(false);
  });

  test("macOS registers http & https, reports prompt note when pending, and opens Desktop & Dock System Settings", async () => {
    const registered: string[] = [];
    let confirmed = false;
    const opened: string[] = [];
    const deps: DefaultBrowserDeps = {
      platform: "darwin",
      env: {},
      openExternal: async (url) => { opened.push(url); },
      app: {
        isPackaged: true,
        isDefaultProtocolClient: (p) => confirmed && (p === "http" || p === "https"),
        setAsDefaultProtocolClient: (p) => { registered.push(p); return true; },
      },
    };

    const res = await setAsDefaultBrowser(deps);
    expect(registered).toEqual(["http", "https"]);
    expect(res).toMatchObject({ isDefault: false, supported: true, requiresOsSettings: true });
    expect(res.message).toContain("macOS");

    expect(await openDefaultBrowserOsSettings(deps)).toBe(true);
    expect(opened).toEqual(["x-apple.systempreferences:com.apple.Desktop-Settings.extension"]);

    // Once user confirms macOS dialog, status flips to true.
    confirmed = true;
    expect(getDefaultBrowserStatus(deps)).toMatchObject({ isDefault: true, supported: true });
  });

  test("Linux AppImage writes ~/.local/share/applications/helm.desktop and calls xdg-settings + xdg-mime", async () => {
    let defaultBrowser = "google-chrome.desktop";
    const written = new Map<string, string>();
    const cmds: string[] = [];
    const deps: DefaultBrowserDeps = {
      platform: "linux",
      homeDir: "/home/alice",
      env: { APPIMAGE: "/home/alice/Apps/Helm 0.1.145.AppImage" },
      fileExists: () => false,
      ensureDir: () => {},
      writeFile: (path, content) => { written.set(path, content); },
      exec: (cmd, args) => {
        cmds.push([cmd, ...args].join(" "));
        if (cmd === "xdg-settings" && args[0] === "get") return { ok: true, stdout: `${defaultBrowser}\n` };
        if (cmd === "xdg-settings" && args[0] === "set") { defaultBrowser = args[2] ?? defaultBrowser; return { ok: true, stdout: "" }; }
        return { ok: true, stdout: "" };
      },
      app: {
        isPackaged: true,
        isDefaultProtocolClient: () => defaultBrowser === "helm.desktop",
        setAsDefaultProtocolClient: () => true,
      },
    };

    expect(getDefaultBrowserStatus(deps)).toMatchObject({ isDefault: false, supported: true, platform: "linux" });
    const res = await setAsDefaultBrowser(deps);
    expect(res).toMatchObject({ isDefault: true, supported: true });

    const desktopEntry = written.get("/home/alice/.local/share/applications/helm.desktop");
    expect(desktopEntry).toBeDefined();
    expect(desktopEntry).toContain('Exec="/home/alice/Apps/Helm 0.1.145.AppImage" %U');
    expect(desktopEntry).toContain("Categories=Network;WebBrowser;Utility;");
    expect(desktopEntry).toContain("x-scheme-handler/https");
    expect(cmds).toContain("xdg-settings set default-web-browser helm.desktop");
    expect(cmds).toContain("xdg-mime default helm.desktop x-scheme-handler/http x-scheme-handler/https");
    expect(buildLinuxDesktopEntry("/usr/bin/helm")).toContain("Exec=/usr/bin/helm %U");
  });

  test("Windows registers protocols and opens ms-settings:defaultapps when OS blocks silent change", async () => {
    const opened: string[] = [];
    const deps: DefaultBrowserDeps = {
      platform: "win32",
      env: {},
      openExternal: async (url) => { opened.push(url); },
      app: {
        isPackaged: true,
        isDefaultProtocolClient: () => false,
        setAsDefaultProtocolClient: () => true,
      },
    };

    const res = await setAsDefaultBrowser(deps);
    expect(res).toMatchObject({ isDefault: false, supported: true, requiresOsSettings: true, openedOsSettings: true });
    expect(opened).toEqual(["ms-settings:defaultapps"]);
  });

  test("electron-builder.yml declares http/https Viewer protocols and Linux WebBrowser category", () => {
    const yml = readFileSync(join(import.meta.dir, "../../electron-builder.yml"), "utf8");
    expect(yml).toContain("schemes: [http, https]");
    expect(yml).toContain("role: Viewer");
    expect(yml).toContain("WebBrowser");
  });
});

describe("BrowserSettings Default Browser UI", () => {
  const { renderState } = storeHarness();
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterAll(async () => { await dom.restore(); });
  afterEach(async () => { await dom.cleanup(); });

  test("shows Set as default browser button, invokes IPC, and flips to Default browser badge on confirmation", async () => {
    let isDefault = false;
    let openedSettings = 0;
    renderState({
      mode: "live",
      nativeBrowser: {
        getDefaultBrowserStatus: async () => ({ isDefault, supported: true, platform: "darwin" }),
        setAsDefaultBrowser: async () => {
          isDefault = true;
          return { isDefault: true, supported: true, platform: "darwin", message: "Helm is now your default browser." };
        },
        openDefaultBrowserSettings: async () => { openedSettings++; return true; },
      } as unknown as HelmState["nativeBrowser"],
    });

    const { container, unmount } = await dom.mount(<BrowserSettings />);
    await act(async () => { await Promise.resolve(); });

    expect(container.querySelector("[data-set-default-browser]")).toBeTruthy();
    expect(container.querySelector("[data-open-default-browser-settings]")).toBeTruthy();

    await click(container.querySelector<HTMLButtonElement>("[data-open-default-browser-settings]")!);
    expect(openedSettings).toBe(1);

    await click(container.querySelector<HTMLButtonElement>("[data-set-default-browser]")!);
    expect(container.querySelector('[data-default-browser-badge="true"]')).toBeTruthy();
    expect(useHelmStore.getState().notices.at(-1)).toBe("Helm is now your default browser.");
    await unmount();
  });
});
