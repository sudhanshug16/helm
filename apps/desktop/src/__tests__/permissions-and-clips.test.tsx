import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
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
import { installMockElectron, mockDialog, mockSystemPreferences } from "./mock-electron";

installMockElectron();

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

/* ------------------------------------------------------------------------ */
/* Check vs Request handlers (Slack Huddle "Permission denied" regression)   */
/* ------------------------------------------------------------------------ */

const SLACK = "https://app.slack.com";
const slackContents = { getURL: () => `${SLACK}/client/T1/C2`, isDestroyed: () => false } as never;
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
}

describe("PermissionsManager check/request handlers", () => {
  let dir: string;
  let dialogCalls: Array<{ message?: string; buttons?: string[] }>;
  let osBlocked: Array<{ capability: string; outcome: string }>;

  async function makeManager() {
    const { PermissionsManager } = await import("../../electron/permissions-manager");
    return new PermissionsManager(dir, () => undefined, {
      onOsBlocked: (entry) => osBlocked.push({ capability: entry.capability, outcome: entry.outcome }),
    });
  }

  function answerDialog(...responses: number[]) {
    mockDialog.showMessageBox = async (...args: unknown[]) => {
      const opts = (args.length > 1 ? args[1] : args[0]) as { message?: string; buttons?: string[] };
      dialogCalls.push(opts);
      return { response: responses.length > 1 ? responses.shift()! : responses[0] ?? 2 };
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "helm-perms-mgr-"));
    dialogCalls = [];
    osBlocked = [];
    answerDialog(2);
    for (const key of Object.keys(mockSystemPreferences)) delete mockSystemPreferences[key];
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", realPlatform);
    setSystemTime();
    rmSync(dir, { recursive: true, force: true });
  });

  test("check handler reports mic / camera / screen / location as available while the site rule is \"ask\"", async () => {
    const pm = await makeManager();
    // Electron's check handler is boolean-only: `false` reads as "denied" in navigator.permissions.query,
    // so Slack Huddles / Meet never called getUserMedia() and Helm's prompt never appeared.
    expect(pm.store.getRule(SLACK, "microphone")).toBe("ask");
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK, { mediaType: "audio" })).toBe(true);
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK, { mediaType: "video" })).toBe(true);
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK)).toBe(true);
    expect(pm.handlePermissionCheck(slackContents, "display-capture", SLACK)).toBe(true);
    expect(pm.handlePermissionCheck(slackContents, "geolocation", SLACK)).toBe(true);
    // Falls back to the tab URL when Chromium omits requestingOrigin.
    expect(pm.handlePermissionCheck(slackContents, "media", "", { mediaType: "audio" })).toBe(true);
  });

  test("check handler returns false only when the site is explicitly blocked", async () => {
    const pm = await makeManager();
    pm.setSiteRule(SLACK, "microphone", "block");
    pm.setSiteRule(SLACK, "screen", "block");
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK, { mediaType: "audio" })).toBe(false);
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK)).toBe(false); // mic + camera pair, mic blocked
    expect(pm.handlePermissionCheck(slackContents, "display-capture", SLACK)).toBe(false);
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK, { mediaType: "video" })).toBe(true);
    pm.setSiteRule(SLACK, "camera", "allow");
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK, { mediaType: "video" })).toBe(true);
    expect(pm.handlePermissionCheck(slackContents, "unknown-thing", SLACK)).toBe(false);
    expect(pm.handlePermissionCheck(slackContents, "media", "javascript:alert(1)", { mediaType: "audio" })).toBe(false);
  });

  test("check handler stays strict for notifications & clipboard (paths without a request round-trip)", async () => {
    const pm = await makeManager();
    // Defaults are "allow" for both.
    expect(pm.handlePermissionCheck(slackContents, "notifications", SLACK)).toBe(true);
    expect(pm.handlePermissionCheck(slackContents, "clipboard-read", SLACK)).toBe(true);
    pm.setSiteRule(SLACK, "notifications", "ask");
    pm.setSiteRule(SLACK, "clipboard", "ask");
    expect(pm.handlePermissionCheck(slackContents, "notifications", SLACK)).toBe(false);
    expect(pm.handlePermissionCheck(slackContents, "clipboard-read", SLACK)).toBe(false);
    expect(pm.handlePermissionCheck(slackContents, "clipboard-sanitized-write", SLACK)).toBe(false);
  });

  test("check handler defers macOS OS denial to the request path (so the System Settings banner can fire)", async () => {
    setPlatform("darwin");
    mockSystemPreferences.getMediaAccessStatus = () => "denied";
    const pm = await makeManager();
    pm.setSiteRule(SLACK, "microphone", "allow");
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK, { mediaType: "audio" })).toBe(true);
  });

  test("request on \"ask\" shows a host-labelled Allow/Block/Not now prompt and persists Allow", async () => {
    const pm = await makeManager();
    answerDialog(0);
    const allowed = await pm.handlePermissionRequest(slackContents, "media", { requestingUrl: `${SLACK}/huddle`, mediaTypes: ["audio"] });
    expect(allowed).toBe(true);
    expect(dialogCalls).toHaveLength(1);
    expect(dialogCalls[0]!.buttons).toEqual(["Allow for app.slack.com", "Block", "Not now"]);
    expect(dialogCalls[0]!.message).toContain("app.slack.com wants to use your Microphone");
    expect(pm.store.getRule(SLACK, "microphone")).toBe("allow");

    // Saved Allow → no second prompt.
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] })).toBe(true);
    expect(dialogCalls).toHaveLength(1);
    expect(pm.store.listActivity().map((a) => a.outcome)).toEqual(expect.arrayContaining(["prompted_allow", "allowed"]));
  });

  test("request on \"ask\" persists Block and never grants afterwards, without re-prompting", async () => {
    const pm = await makeManager();
    answerDialog(1);
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio", "video"] })).toBe(false);
    expect(pm.store.getRule(SLACK, "microphone")).toBe("block");
    expect(pm.store.getRule(SLACK, "camera")).toBe("block");
    expect(dialogCalls[0]!.message).toContain("Microphone & Camera");

    answerDialog(0);
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] })).toBe(false);
    expect(dialogCalls).toHaveLength(1);
    expect(pm.handlePermissionCheck(slackContents, "media", SLACK, { mediaType: "audio" })).toBe(false);
  });

  test("\"Not now\" denies without saving, coalesces concurrent asks, and re-prompts on a fresh click", async () => {
    const pm = await makeManager();
    setSystemTime(new Date("2026-12-11T10:00:00Z"));
    answerDialog(2);
    const [a, b] = await Promise.all([
      pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] }),
      pm.handlePermissionRequest(slackContents, "audioCapture"),
    ]);
    expect([a, b]).toEqual([false, false]);
    expect(dialogCalls).toHaveLength(1);
    expect(pm.store.getRule(SLACK, "microphone")).toBe("ask");

    // Immediate automatic retry burst is swallowed…
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] })).toBe(false);
    expect(dialogCalls).toHaveLength(1);

    // …but a deliberate click a few seconds later prompts again.
    setSystemTime(new Date("2026-12-11T10:00:03Z"));
    answerDialog(0);
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] })).toBe(true);
    expect(dialogCalls).toHaveLength(2);
  });

  test("request enforces macOS OS denial first: no prompt, no grant (even with a saved Allow), banner fires", async () => {
    setPlatform("darwin");
    mockSystemPreferences.getMediaAccessStatus = () => "denied";
    const pm = await makeManager();
    pm.setSiteRule(SLACK, "microphone", "allow");
    answerDialog(0);
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] })).toBe(false);
    expect(dialogCalls).toHaveLength(0);
    expect(osBlocked).toEqual([{ capability: "microphone", outcome: "blocked_by_os" }]);
    expect(pm.store.listActivity()[0]?.outcome).toBe("blocked_by_os");
  });

  test("request asks macOS for media access when not-determined and denies cleanly if refused", async () => {
    setPlatform("darwin");
    let osAsks = 0;
    mockSystemPreferences.getMediaAccessStatus = () => "not-determined";
    mockSystemPreferences.askForMediaAccess = async () => {
      osAsks += 1;
      return false;
    };
    const pm = await makeManager();
    answerDialog(0);
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] })).toBe(false);
    expect(osAsks).toBe(1);
    expect(dialogCalls).toHaveLength(0);

    mockSystemPreferences.askForMediaAccess = async () => {
      osAsks += 1;
      return true;
    };
    expect(await pm.handlePermissionRequest(slackContents, "media", { mediaTypes: ["audio"] })).toBe(true);
    expect(osAsks).toBe(2);
    expect(dialogCalls).toHaveLength(1);
  });

  test("Web App right-click menu offers Site Permissions… routed to Settings → Permissions", () => {
    const managerSrc = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(managerSrc).toContain('label: "Site Permissions…"');
    expect(managerSrc).toContain('section: "settings-permissions"');
    const storeSrc = readFileSync(join(import.meta.dir, "..", "store/useHelmStore.ts"), "utf8");
    expect(storeSrc).toContain('target.section === "settings-permissions") get().openSettings("permissions")');
  });
});
