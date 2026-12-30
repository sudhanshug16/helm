import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentScreenshotParams } from "../../../../apps/desktop/ardia-plugin/src/shared/agent-screenshot";
import { CdpBrowserPod, detectChromiumBinary, type CdpTransport } from "../browser/cdp-browser";
import { launchChromium } from "../browser/cdp-transport";

setDefaultTimeout(30_000);

describe("agentScreenshotParams", () => {
  const metrics = (density: number, zoom?: number, scale?: number) => ({
    contentSize: { width: 1000 * density }, cssContentSize: { width: 1000, height: 3000 },
    cssVisualViewport: { pageX: 10, pageY: 900, clientWidth: 1000, clientHeight: 700, ...(zoom && { zoom }), ...(scale && { scale }) },
  });
  const clip = (...args: Parameters<typeof agentScreenshotParams>) => {
    const params = agentScreenshotParams(...args);
    return "clip" in params ? params.clip : undefined;
  };

  test("1x and 2x screens both give one pixel per CSS pixel", () => {
    // Nothing to shrink at 1x, so no clip: that is the slower path in Chromium.
    expect(agentScreenshotParams(metrics(1), false)).toEqual({ format: "jpeg", quality: 80, captureBeyondViewport: false });
    expect(agentScreenshotParams(metrics(2), false)).toEqual({
      format: "jpeg", quality: 80, captureBeyondViewport: false, clip: { x: 10, y: 900, width: 1000, height: 700, scale: 0.5 },
    });
    expect(clip(metrics(1), true)).toEqual({ x: 0, y: 0, width: 1000, height: 3000, scale: 1 });
    expect(clip(metrics(2), true)).toEqual({ x: 0, y: 0, width: 1000, height: 3000, scale: 0.5 });
  });

  test("page zoom scales the clip, and a zoomed-out page is never enlarged", () => {
    expect(clip(metrics(0.5, 0.5), false)).toBeUndefined();
    expect(clip(metrics(0.5, 0.5), true)).toEqual({ x: 0, y: 0, width: 500, height: 1500, scale: 1 });
    expect(clip(metrics(3, 1.5), false)).toEqual({ x: 15, y: 1350, width: 1500, height: 1050, scale: 1 / 3 });
  });

  test("pinch zoom keeps the size of the view, and an emulated device scale counts", () => {
    expect(clip(metrics(2, 1, 2), false)?.scale).toBe(1);
    expect(clip(metrics(2, 1, 2), true)?.scale).toBe(0.5);
    expect(clip(metrics(1), false, 2)?.scale).toBe(0.5);
  });
});

const executable = detectChromiumBinary();

/** Red from 1000 to 1100 CSS pixels down, across the whole width; white elsewhere. */
const PAGE = `<!doctype html><title>Shot page</title><style>::-webkit-scrollbar{display:none}body{margin:0;background:#fff}</style>
<div style="height:4000px;overflow:hidden"><div style="margin-top:1000px;height:100px;background:#f00"></div></div>`;

/** `pageZoom` is the browser's page zoom (0.5 for 50%), `deviceScale` the screen's (2 for Retina). */
async function launch(dir: string, { deviceScale, pageZoom }: { deviceScale: number; pageZoom?: number }): Promise<CdpTransport> {
  const profile = join(dir, "profile"), program = join(dir, "chromium");
  mkdirSync(join(profile, "Default"), { recursive: true });
  if (pageZoom) writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({ partition: { default_zoom_level: { x: Math.log(pageZoom) / Math.log(1.2) } } }));
  // Without a container's broken D-Bus address, which Chromium retries forever. Its temp files go where they are cleaned up,
  // directly in the root: Chromium puts a socket there, and a socket's path has to stay under about 108 characters.
  writeFileSync(program, `#!/bin/sh\nunset DBUS_SESSION_BUS_ADDRESS DBUS_SYSTEM_BUS_ADDRESS\nexport TMPDIR="${dirname(dir)}"\nexec "${executable}" --no-sandbox --disable-gpu --password-store=basic --use-mock-keychain --force-device-scale-factor=${deviceScale} "$@"\n`, { mode: 0o755 });
  // The first launch on a fresh machine reads Chromium from a cold disk and can time out.
  return launchChromium(program, profile, true).catch(() => launchChromium(program, profile, true));
}

describe.skipIf(!executable || process.platform === "win32")("agent screenshots on real Chromium", () => {
  const screens = {
    "1x": { deviceScale: 1 }, "2x": { deviceScale: 2 }, "2x zoomed out to 50%": { deviceScale: 2, pageZoom: 0.5 }, "1x zoomed out to 50%": { deviceScale: 1, pageZoom: 0.5 },
  } as Record<string, { deviceScale: number; pageZoom?: number }>;
  const transports = new Map<string, CdpTransport>();
  let root: string;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "shot-"));
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
    await Promise.all(Object.entries(screens).map(async ([name, options], i) => {
      const dir = join(root, String(i));
      mkdirSync(dir);
      transports.set(name, await launch(dir, options));
    }));
  }, 60_000);

  afterAll(async () => {
    await Promise.all([...transports.values()].map((transport) => transport.close()));
    server?.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  for (const [screen, { deviceScale, pageZoom = 1 }] of Object.entries(screens)) {
    test(`${screen}: scrolled view and full page`, async () => {
      const transport = transports.get(screen)!, url = server.url.href;
      const browser = new CdpBrowserPod({ profileDir: "/unused", headless: true, transport, webApps: { listApps: () => [] } });
      const { tab: { tabId } } = await browser.openTab({ url: url });
      // A second DevTools session on the same page, to look at it and at the pictures.
      const { targetInfos } = await transport.send<{ targetInfos: { targetId: string; url: string }[] }>("Target.getTargets");
      const { targetId } = targetInfos.find((target) => target.url === url)!;
      const { sessionId } = await transport.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const js = async <T>(expression: string) =>
        (await transport.send<{ result: { value: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
      while (!(await js<boolean>("document.readyState === 'complete' && document.title === 'Shot page'"))) await Bun.sleep(25);
      await js("scrollTo(0, 900)");
      const { width, height } = await js<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })");
      expect(await js<number>("devicePixelRatio")).toBeCloseTo(deviceScale * pageZoom);

      const take = async (fullPage: boolean) => {
        const { screenshot, error } = await browser.action({ requestId: "shot", tabId, action: { kind: "screenshot", fullPage } });
        expect(error).toBeUndefined();
        expect(screenshot!.mimeType).toBe("image/jpeg");
        // Size of the image, and the rows where its left and right edges are red.
        return await js<{ width: number; height: number; left: number[]; right: number[] }>(`(async () => {
          const image = new Image(); image.src = "data:image/jpeg;base64,${screenshot!.base64}"; await image.decode();
          const canvas = new OffscreenCanvas(image.width, image.height), draw = canvas.getContext("2d"); draw.drawImage(image, 0, 0);
          const red = (x) => { const { data } = draw.getImageData(x, 0, 1, image.height), rows = [];
            for (let y = 0; y < image.height; y++) if (data[y * 4] > 200 && data[y * 4 + 1] < 60) rows.push(y);
            return [rows[0], rows.at(-1) + 1]; };
          return { width: image.width, height: image.height, left: red(2), right: red(image.width - 3) };
        })()`);
      };
      // CSS size, or the page's own size on screen when that is smaller.
      const ratio = Math.min(1, deviceScale * pageZoom);
      const near = (actual: number, css: number) => expect(Math.abs(actual - css * ratio)).toBeLessThanOrEqual(2);
      for (const [fullPage, top, cssHeight] of [[false, 100, height], [true, 1000, 4000]] as const) {
        const shot = await take(fullPage);
        near(shot.width, width);
        near(shot.height, cssHeight);
        for (const edge of [shot.left, shot.right]) {
          near(edge[0]!, top);
          near(edge[1]!, top + 100);
        }
      }
    });
  }
});
