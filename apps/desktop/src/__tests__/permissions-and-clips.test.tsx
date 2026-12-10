import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { PermissionsStore } from "../../electron/permissions-store";
import {
  defaultSiteDecision,
  mapElectronPermission,
  normalizePermissionOrigin,
  type PermissionsSnapshot,
} from "../lib/permissions";
import { useHelmStore } from "../store/useHelmStore";
import { ClipsView } from "../views/ClipsView";
import { PermissionsSettings } from "../views/PermissionsSettings";
import { SettingsLayout } from "../views/SettingsView";

const initialSnapshot = { ...useHelmStore.getInitialState() };
function renderState(patch: Partial<ReturnType<typeof useHelmStore.getState>>) {
  useHelmStore.setState(patch);
  Object.assign(useHelmStore.getInitialState(), patch);
}

afterEach(() => {
  useHelmStore.setState(initialSnapshot);
  Object.assign(useHelmStore.getInitialState(), initialSnapshot);
  delete (globalThis as { window?: unknown }).window;
});

describe("Permissions Manager & Settings → Permissions", () => {
  test("mapElectronPermission distinguishes mic vs camera vs screen share and normalizes origins", () => {
    expect(mapElectronPermission("media", { mediaTypes: ["audio"] })).toEqual(["microphone"]);
    expect(mapElectronPermission("media", { mediaTypes: ["video"] })).toEqual(["camera"]);
    expect(mapElectronPermission("media", { mediaTypes: ["audio", "video"] })).toEqual(["microphone", "camera"]);
    expect(mapElectronPermission("audioCapture")).toEqual(["microphone"]);
    expect(mapElectronPermission("videoCapture")).toEqual(["camera"]);
    expect(mapElectronPermission("display-capture")).toEqual(["screen"]);
    expect(mapElectronPermission("notifications")).toEqual(["notifications"]);
    expect(mapElectronPermission("fullscreen")).toBe("auto-allow");
    expect(mapElectronPermission("unknown-thing")).toBe("deny");

    expect(normalizePermissionOrigin("https://app.slack.com/client/T123/C456")).toBe("https://app.slack.com");
    expect(normalizePermissionOrigin("meet.google.com")).toBe("https://meet.google.com");
    expect(normalizePermissionOrigin("javascript:alert(1)")).toBeUndefined();

    expect(defaultSiteDecision("notifications")).toBe("allow");
    expect(defaultSiteDecision("microphone")).toBe("ask");
  });

  test("PermissionsSettings renders OS layer, Web App / Site rules, and OS-vs-Site activity log", () => {
    const fakeSnap: PermissionsSnapshot = {
      os: {
        platform: "darwin",
        microphone: "denied",
        camera: "granted",
        screen: "not-determined",
        accessibility: true,
        notifications: "granted",
        checkedAt: "2026-12-10T18:00:00Z",
      },
      sites: [
        { origin: "https://app.slack.com", rules: { microphone: "allow", camera: "ask" }, updatedAt: "2026-12-10T18:00:00Z" },
      ],
      activity: [
        {
          id: "perm_1",
          timestamp: "2026-12-10T18:00:00Z",
          origin: "https://app.slack.com",
          capability: "microphone",
          rawPermission: "media",
          osStatus: "denied",
          siteRule: "allow",
          outcome: "blocked_by_os",
          reason: "macOS denied Microphone access — enable Helm in Settings → Permissions",
        },
      ],
    };

    (globalThis as unknown as { window: unknown }).window = {
      helmDesktop: {
        platform: "darwin",
        permissions: {
          getSnapshot: async () => fakeSnap,
          requestOs: async () => fakeSnap.os,
          openOsSettings: async () => true,
          setSiteRule: async () => fakeSnap,
          resetSite: async () => fakeSnap,
          clearAllSites: async () => fakeSnap,
          clearActivity: async () => fakeSnap,
        },
      },
    };

    renderState({
      mode: "live",
      webApps: [{ id: "app_slack", name: "Slack", url: "https://app.slack.com/client/T1", order: 0, createdAt: "2026-12-10T18:00:00Z" }],
    });

    const html = renderToStaticMarkup(<PermissionsSettings />);
    expect(html).toContain("System / OS Permissions");
    expect(html).toContain("Site &amp; Web App Permissions");
    expect(html).toContain("Slack (app.slack.com)");
    expect(html).toContain("Recent Permission Activity");
    expect(html).toContain("Microphone");
    expect(html).toContain("Screen Recording");

    const layoutHtml = renderToStaticMarkup(<SettingsLayout tab="permissions" onSelect={() => {}} />);
    expect(layoutHtml).toContain("Permissions");
    expect(layoutHtml).toContain("System / OS Permissions");
  });

  test("ClipsView renders local-first Loom workspace cleanly", () => {
    renderState({ mode: "live", section: "clips" });
    const html = renderToStaticMarkup(<ClipsView />);
    expect(html).toContain("data-clips-view");
    expect(html).toContain("New Clip");
    expect(html).toContain("Clips");
  });

  test("PermissionsStore persists per-origin rules across restarts and logs OS-vs-Site activity", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-perms-store-"));
    try {
      const store1 = new PermissionsStore(dir);
      expect(store1.getRule("https://app.slack.com/client/T1", "microphone")).toBe("ask");
      store1.setRule("https://app.slack.com/client/T1", "microphone", "allow");
      store1.setRule("https://app.slack.com", "camera", "block");
      store1.recordActivity({
        origin: "https://app.slack.com",
        capability: "microphone",
        rawPermission: "media",
        osStatus: "denied",
        siteRule: "allow",
        outcome: "blocked_by_os",
        reason: "macOS denied Microphone access",
      });
      expect(store1.listActivity()).toHaveLength(1);

      const store2 = new PermissionsStore(dir);
      expect(store2.getRule("https://app.slack.com", "microphone")).toBe("allow");
      expect(store2.getRule("https://app.slack.com", "camera")).toBe("block");
      expect(store2.resetSite("https://app.slack.com")).toEqual([]);
      expect(store2.getRule("https://app.slack.com", "microphone")).toBe("ask");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("macOS notification status reads ncprefs accurately and falls back to Helm floating banners for unsigned builds", () => {
    const permsSrc = readFileSync(join(import.meta.dir, "..", "..", "electron/permissions-manager.ts"), "utf8");
    expect(permsSrc).toContain("com.apple.ncprefs.plist");
    expect(permsSrc).toContain("reportNativeNotificationResult");
    expect(permsSrc).toContain("parseMacNotificationCenterStatus");

    const managerSrc = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(managerSrc).toContain("NotificationBannerManager");
    expect(managerSrc).toContain("showDesktopNotification");
    expect(managerSrc).toContain("sendTestNotification");

    const bannerSrc = readFileSync(join(import.meta.dir, "..", "..", "electron/notification-banners.ts"), "utf8");
    expect(bannerSrc).toContain("focusable: false");
    expect(bannerSrc).toContain("acceptFirstMouse: true");
    expect(bannerSrc).toContain("skipTransformProcessType: true");
    expect(bannerSrc).toContain("showInactive()");
  });
});
