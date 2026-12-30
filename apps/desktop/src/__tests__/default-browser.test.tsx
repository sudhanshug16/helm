import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { normalizeIncomingWebUrl, webUrlFromArgv } from "../../electron/default-browser";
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
});

describe("Default browser registration", () => {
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
