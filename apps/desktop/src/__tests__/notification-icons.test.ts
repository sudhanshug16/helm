import { describe, expect, test } from "bun:test";
import { installMockElectron } from "./mock-electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  absoluteIconUrl, appIconEmoji, isSafeImageDataUrl, originFaviconUrl, planNotificationIcon, prewarmSourcesForApp,
} from "../lib/notification-icons";
import { bannerIconHtml, buildBannerHtml } from "../../electron/notification-banner-html";
import { decodeDataUrl, decodeIco, notificationIconSize, sniffImageKind } from "../../electron/icon-codec";
import {
  bannerNotificationOptions, deliverDesktopNotification, liveNotificationCount, MAX_LIVE_NOTIFICATIONS, nativeNotificationOptions,
  type DesktopNotificationDeps,
} from "../../electron/desktop-notifications";

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_DATA_URL = `data:image/png;base64,${PNG_1PX}`;
const slack = { id: "slack", url: "https://app.slack.com/client/T1", icon: undefined as string | undefined };

/* ------------------------------------------------------------------------ */
/* Source precedence                                                         */
/* ------------------------------------------------------------------------ */

describe("notification icon source precedence", () => {
  test("Web App: configured icon URL → live tab favicon → origin favicon → raw notification icon", () => {
    const plan = planNotificationIcon({
      app: { ...slack, icon: "https://cdn.example.com/slack.png" },
      tabFavIconUrl: "https://a.slack-edge.com/favicon-32.png",
      tabUrl: "https://app.slack.com/client/T1/C2",
      rawIcon: "/img/avatar.png",
      pageUrl: "https://app.slack.com/client/T1/C2",
    });
    expect(plan.sources).toEqual([
      "https://cdn.example.com/slack.png",
      "https://a.slack-edge.com/favicon-32.png",
      "https://app.slack.com/favicon.ico",
      "https://app.slack.com/img/avatar.png",
    ]);
    expect(plan.cacheKey).toBe("app:slack");
    expect(plan.emoji).toBeUndefined();
  });

  test("Web App with data:image icon keeps it first; without configured icon the tab favicon leads", () => {
    expect(planNotificationIcon({ app: { ...slack, icon: PNG_DATA_URL } }).sources[0]).toBe(PNG_DATA_URL);
    const plan = planNotificationIcon({ app: slack, tabFavIconUrl: "https://a.slack-edge.com/f.png", rawIcon: "https://x.test/i.png" });
    expect(plan.sources).toEqual(["https://a.slack-edge.com/f.png", "https://app.slack.com/favicon.ico", "https://x.test/i.png"]);
  });

  test("Web App with an emoji icon: emoji for the banner, favicon sources for the NativeImage", () => {
    const plan = planNotificationIcon({ app: { id: "admin", url: "https://admin.example.com/", icon: "🛠️" }, tabFavIconUrl: "https://admin.example.com/fav.png" });
    expect(plan.emoji).toBe("🛠️");
    expect(plan.sources).toEqual(["https://admin.example.com/fav.png", "https://admin.example.com/favicon.ico"]);
  });

  test("Web App with no favicon yet falls back to its origin favicon, then raw icon", () => {
    const plan = planNotificationIcon({ app: { id: "admin", url: "https://admin.example.com/dash", icon: "lucide:shield" }, rawIcon: "https://admin.example.com/n.png" });
    expect(plan.sources).toEqual(["https://admin.example.com/favicon.ico", "https://admin.example.com/n.png"]);
    expect(plan.emoji).toBeUndefined();
  });

  test("plain browser tab: tab favicon → raw icon → tab origin favicon; no app cache key", () => {
    const plan = planNotificationIcon({
      tabFavIconUrl: "https://news.example.com/f.ico",
      tabUrl: "https://news.example.com/a",
      rawIcon: "icons/n.png",
      pageUrl: "https://news.example.com/a/b",
    });
    expect(plan.sources).toEqual(["https://news.example.com/f.ico", "https://news.example.com/a/icons/n.png", "https://news.example.com/favicon.ico"]);
    expect(plan.cacheKey).toBeUndefined();
    expect(planNotificationIcon({ rawIcon: "https://x.test/i.png", pageUrl: "https://y.test/" }).sources[0]).toBe("https://x.test/i.png");
  });

  test("ignores non-image URL schemes and dedupes", () => {
    const plan = planNotificationIcon({
      app: { ...slack, icon: "javascript:alert(1)" },
      tabFavIconUrl: "https://app.slack.com/favicon.ico",
      rawIcon: "file:///etc/passwd",
    });
    expect(plan.sources).toEqual(["https://app.slack.com/favicon.ico"]);
    expect(absoluteIconUrl("javascript:alert(1)", "https://x.test/")).toBeUndefined();
    expect(originFaviconUrl("chrome://settings")).toBeUndefined();
  });

  test("emoji detection and prewarm sources", () => {
    expect(appIconEmoji("💬")).toBe("💬");
    expect(appIconEmoji("👩‍💻")).toBe("👩‍💻");
    expect(appIconEmoji("AB")).toBe("AB");
    expect(appIconEmoji("slack-logo")).toBeUndefined();
    expect(appIconEmoji("https://x.test/a.png")).toBeUndefined();
    expect(prewarmSourcesForApp({ url: "https://mail.example.com/u/0", icon: "https://cdn.test/m.png" }, "https://mail.example.com/f.png"))
      .toEqual(["https://cdn.test/m.png", "https://mail.example.com/f.png", "https://mail.example.com/favicon.ico"]);
  });
});

/* ------------------------------------------------------------------------ */
/* Floating banner HTML                                                      */
/* ------------------------------------------------------------------------ */

describe("notification banner icon", () => {
  test("renders a valid PNG data URL app icon instead of the fallback glyph", () => {
    const html = buildBannerHtml("b_1_x", { title: "Ana in #general", body: "hi", iconDataUrl: PNG_DATA_URL });
    expect(html).toContain(`<img class="icon" src="${PNG_DATA_URL}"`);
    expect(html).not.toContain(`<div class="badge">H</div>`);
    expect(html).toContain("img-src data:");
  });

  test("falls back to the H glyph without an icon, and rejects unsafe or non-raster icon URLs", () => {
    expect(buildBannerHtml("b_1_x", { title: "t" })).toContain(`<div class="badge">H</div>`);
    for (const bad of [
      "https://evil.test/x.png",
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      `data:image/png;base64,${PNG_1PX}" onerror="alert(1)`,
      "data:image/png,<svg>",
    ]) {
      expect(isSafeImageDataUrl(bad)).toBe(false);
      const html = bannerIconHtml({ iconDataUrl: bad });
      expect(html).toBe(`<div class="badge">H</div>`);
    }
    expect(isSafeImageDataUrl(PNG_DATA_URL)).toBe(true);
  });

  test("renders an escaped emoji glyph when no image icon is available", () => {
    expect(bannerIconHtml({ iconEmoji: "💬" })).toBe(`<div class="badge emoji">💬</div>`);
    expect(bannerIconHtml({ iconEmoji: "<b>" })).toBe(`<div class="badge emoji">&lt;b&gt;</div>`);
    expect(bannerIconHtml({ iconEmoji: "💬", iconDataUrl: PNG_DATA_URL })).toContain("<img");
  });

  test("still escapes title/body text", () => {
    const html = buildBannerHtml("b_2", { title: "<script>x</script>", body: "a & b" });
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html).toContain("a &amp; b");
  });
});

/* ------------------------------------------------------------------------ */
/* Icon decoding                                                             */
/* ------------------------------------------------------------------------ */

function icoWith(frames: { w: number; h: number; bpp: number; data: Uint8Array }[]): Uint8Array {
  const header = 6 + frames.length * 16;
  const total = header + frames.reduce((n, f) => n + f.data.length, 0);
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, frames.length, true);
  let offset = header;
  frames.forEach((f, i) => {
    const at = 6 + i * 16;
    buf[at] = f.w >= 256 ? 0 : f.w;
    buf[at + 1] = f.h >= 256 ? 0 : f.h;
    view.setUint16(at + 6, f.bpp, true);
    view.setUint32(at + 8, f.data.length, true);
    view.setUint32(at + 12, offset, true);
    buf.set(f.data, offset);
    offset += f.data.length;
  });
  return buf;
}

function bmpFrame(w: number, h: number, pixel: [number, number, number, number]): Uint8Array {
  const maskStride = Math.ceil(w / 32) * 4;
  const data = new Uint8Array(40 + w * h * 4 + maskStride * h);
  const view = new DataView(data.buffer);
  view.setUint32(0, 40, true);
  view.setInt32(4, w, true);
  view.setInt32(8, h * 2, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 32, true);
  for (let i = 0; i < w * h; i++) data.set(pixel, 40 + i * 4);
  return data;
}

describe("icon codec", () => {
  const png = Uint8Array.from(Buffer.from(PNG_1PX, "base64"));

  test("sniffs common favicon formats", () => {
    expect(sniffImageKind(png)).toBe("png");
    expect(sniffImageKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(sniffImageKind(new TextEncoder().encode("<?xml version='1.0'?><svg xmlns='http://www.w3.org/2000/svg'/>"))).toBe("svg");
    expect(sniffImageKind(icoWith([{ w: 16, h: 16, bpp: 32, data: png }]))).toBe("ico");
    expect(sniffImageKind(new TextEncoder().encode("<html>not found</html>"))).toBe("unknown");
  });

  test("picks the largest PNG frame from an ICO", () => {
    const small = bmpFrame(16, 16, [1, 2, 3, 255]);
    const frame = decodeIco(icoWith([{ w: 16, h: 16, bpp: 32, data: small }, { w: 256, h: 256, bpp: 32, data: png }]));
    expect(frame?.kind).toBe("png");
    expect(frame?.width).toBe(256);
  });

  test("decodes a 32bpp BMP ICO frame into top-down BGRA (with AND-mask alpha fallback)", () => {
    const frame = decodeIco(icoWith([{ w: 2, h: 2, bpp: 32, data: bmpFrame(2, 2, [10, 20, 30, 0]) }]));
    expect(frame).toMatchObject({ kind: "bgra", width: 2, height: 2 });
    expect([...frame!.data.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
  });

  test("decodes data URLs and sizes notification icons", () => {
    expect(decodeDataUrl(PNG_DATA_URL)?.mime).toBe("image/png");
    expect(decodeDataUrl("data:image/svg+xml,%3Csvg%2F%3E")).toMatchObject({ mime: "image/svg+xml" });
    expect(new TextDecoder().decode(decodeDataUrl("data:image/svg+xml,%3Csvg%2F%3E")!.bytes)).toBe("<svg/>");
    expect(notificationIconSize(16, 16)).toBe(64);
    expect(notificationIconSize(180, 180)).toBe(128);
  });
});

/* ------------------------------------------------------------------------ */
/* Native Notification delivery                                              */
/* ------------------------------------------------------------------------ */

function fakeImage(empty = false) {
  return { isEmpty: () => empty, tag: "slack-icon" } as unknown as Electron.NativeImage;
}

function harness(opts: { supported?: boolean; failOnShow?: boolean } = {}) {
  const created: Record<string, unknown>[] = [];
  const instances: Array<{ emit(event: string): void }> = [];
  const banners: Record<string, unknown>[] = [];
  class FakeNotification {
    private handlers = new Map<string, (...args: unknown[]) => void>();
    constructor(options: Record<string, unknown>) { created.push(options); instances.push(this); }
    emit(event: string) { this.handlers.get(event)?.({}); }
    static isSupported() { return opts.supported ?? true; }
    on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler); return this; }
    show() {
      if (opts.failOnShow) this.handlers.get("failed")?.({}, "UNErrorDomain error 1");
      else this.handlers.get("show")?.({});
    }
  }
  const deps: DesktopNotificationDeps = {
    Notification: FakeNotification as unknown as DesktopNotificationDeps["Notification"],
    showBanner: (banner) => { banners.push(banner as unknown as Record<string, unknown>); },
    isDisposed: () => false,
    nativeMayBeDropped: false,
  };
  return { created, instances, banners, deps };
}

describe("desktop notification delivery", () => {
  test("native Notification receives the resolved app icon", () => {
    const { created, deps } = harness();
    const icon = fakeImage();
    deliverDesktopNotification({ title: "Ana", subtitle: "Slack", body: "hi", icon, iconDataUrl: PNG_DATA_URL }, deps);
    expect(created).toHaveLength(1);
    expect(created[0]).toEqual({ title: "Ana", subtitle: "Slack", body: "hi", silent: false, icon });
  });

  test("clickable notifications stay referenced until clicked or closed, so the click still routes to the tab", () => {
    const { instances, deps } = harness();
    const start = liveNotificationCount();
    let clicks = 0;
    deliverDesktopNotification({ title: "Ana", onClick: () => { clicks += 1; } }, deps);
    deliverDesktopNotification({ title: "Bo", onClick: () => { clicks += 1; } }, deps);
    deliverDesktopNotification({ title: "No handler" }, deps);
    expect(liveNotificationCount()).toBe(start + 2);
    instances[0]!.emit("click");
    expect(clicks).toBe(1);
    instances[1]!.emit("close");
    expect(liveNotificationCount()).toBe(start);
    for (let i = 0; i < MAX_LIVE_NOTIFICATIONS + 5; i += 1) deliverDesktopNotification({ title: `n${i}`, onClick: () => {} }, deps);
    expect(liveNotificationCount()).toBe(MAX_LIVE_NOTIFICATIONS);
    for (const item of instances.slice(3)) item.emit("close");
    expect(liveNotificationCount()).toBe(0);
  });

  test("empty or missing icons are never passed to Electron", () => {
    expect(nativeNotificationOptions({ title: "t", icon: fakeImage(true) })).not.toHaveProperty("icon");
    expect(nativeNotificationOptions({ title: "t" })).toEqual({ title: "t", body: "", silent: false });
  });

  test("banner fallback carries the app icon data URL (or the configured emoji)", () => {
    const failed = harness({ failOnShow: true });
    deliverDesktopNotification({ title: "Ana", icon: fakeImage(), iconDataUrl: PNG_DATA_URL }, failed.deps);
    expect(failed.banners).toEqual([{ title: "Ana", iconDataUrl: PNG_DATA_URL }]);

    const unsupported = harness({ supported: false });
    deliverDesktopNotification({ title: "Ops", iconEmoji: "🛠️", iconDataUrl: PNG_DATA_URL }, unsupported.deps);
    expect(unsupported.created).toHaveLength(0);
    expect(unsupported.banners).toEqual([{ title: "Ops", iconEmoji: "🛠️" }]);
    expect(bannerNotificationOptions({ title: "x", icon: fakeImage() })).toEqual({ title: "x" });
  });

  test("BrowserManager routes tab notifications through the icon plan with a tight budget", () => {
    const src = readFileSync(join(import.meta.dir, "../../electron/browser-manager.ts"), "utf8");
    expect(src).toContain("planNotificationIcon({");
    expect(src).toContain("tabFavIconUrl: tab.info.favIconUrl");
    expect(src).toContain("rawIcon: raw.icon");
    expect(src).toContain("this.icons.resolve(iconPlan, NOTIFICATION_ICON_BUDGET_MS)");
    expect(src).toContain("this.icons.prewarmApp(app");
  });
});

/* ------------------------------------------------------------------------ */
/* AppIconCache (electron nativeImage mocked)                                */
/* ------------------------------------------------------------------------ */

describe("AppIconCache", () => {
  installMockElectron();
  const pngBytes = Buffer.from(PNG_1PX, "base64");
  const response = (body: Buffer | string, ok = true, type = "image/png") =>
    new Response(ok ? (typeof body === "string" ? body : new Blob([new Uint8Array(body)])) : null, { status: ok ? 200 : 404, headers: { "content-type": type } });

  test("resolves in plan order, normalizes to 64px, and serves later lookups synchronously", async () => {
    const { AppIconCache } = await import("../../electron/app-icons");
    const fetched: string[] = [];
    const cache = new AppIconCache({
      fetchUrl: async (url) => { fetched.push(url); return url.includes("broken") ? response("", false) : response(pngBytes); },
    });
    const plan = { sources: ["https://broken.test/icon.png", "https://app.test/fav.png"], cacheKey: "app:a" };
    expect(cache.peek(plan)).toBeUndefined();
    const icon = await cache.resolve(plan, 1_000);
    expect(icon?.source).toBe("https://app.test/fav.png");
    expect(icon?.image.getSize()).toEqual({ width: 64, height: 64 });
    expect(icon?.dataUrl).toBe("data:image/png;base64,64x64");
    expect(cache.peek(plan)).toBe(icon);
    // Alias: the app's icon is reused even if the tab's favicon URL is not yet known.
    expect(cache.peek({ sources: [], cacheKey: "app:a" })).toBe(icon);
    expect(fetched).toEqual(["https://broken.test/icon.png", "https://app.test/fav.png"]);
  });

  test("never waits longer than the budget; the slow fetch still warms the cache", async () => {
    const { AppIconCache } = await import("../../electron/app-icons");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const cache = new AppIconCache({ fetchUrl: async () => { await gate; return response(pngBytes); } });
    const plan = { sources: ["https://slow.test/f.png"] };
    const started = Date.now();
    expect(await cache.resolve(plan, 30)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(300);
    release();
    await cache.load("https://slow.test/f.png");
    expect(cache.peek(plan)?.source).toBe("https://slow.test/f.png");
  });

  test("rasterizes SVG via the injected rasterizer and decodes data: icons without fetching", async () => {
    const { AppIconCache } = await import("../../electron/app-icons");
    const rasterized: string[] = [];
    const cache = new AppIconCache({
      fetchUrl: async () => response("<svg xmlns='http://www.w3.org/2000/svg'/>", true, "image/svg+xml"),
      rasterize: async (dataUrl, size) => { rasterized.push(`${dataUrl.slice(0, 26)}@${size}`); return "data:image/png;base64,AAAA"; },
    });
    const svg = await cache.load("https://app.test/icon.svg");
    expect(rasterized).toEqual(["data:image/svg+xml;base64,@128"]);
    expect(svg?.image.getSize()).toEqual({ width: 128, height: 128 });
    const inline = await cache.load(PNG_DATA_URL);
    expect(inline?.image.getSize()).toEqual({ width: 64, height: 64 });
  });

  test("caps the cache size (LRU) and skips recently failed URLs", async () => {
    const { AppIconCache } = await import("../../electron/app-icons");
    let calls = 0;
    const cache = new AppIconCache({
      maxEntries: 2,
      fetchUrl: async (url) => { calls++; return url.includes("bad") ? response("<html/>", true, "text/html") : response(pngBytes); },
    });
    await cache.load("https://a.test/1.png");
    await cache.load("https://a.test/2.png");
    await cache.load("https://a.test/3.png");
    expect(cache.get("https://a.test/1.png")).toBeUndefined();
    expect(cache.get("https://a.test/3.png")).toBeDefined();
    expect(await cache.load("https://bad.test/x.ico")).toBeUndefined();
    const before = calls;
    expect(await cache.load("https://bad.test/x.ico")).toBeUndefined();
    expect(calls).toBe(before);
  });
});
