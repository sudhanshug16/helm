import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { agentScreenshotParams } from "../../../../packages/daemon/src/browser/agent-screenshot";
import { guardedCdp, runBrowserAction } from "../../electron/browser-core";
import { PlaywrightDesktopDriver } from "../../electron/playwright-driver";
import { CHROMIUM_LAUNCH_HOOK_MS, ChromiumPageDebugger, TestChromium, findChromium, type TestChromiumOptions } from "./helpers/chromium-debugger";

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

const executable = findChromium();

/** Red from 1000 to 1100 CSS pixels down, across the whole width; white elsewhere. */
const PAGE = `<!doctype html><title>Shot page</title><style>::-webkit-scrollbar{display:none}body{margin:0;background:#fff}</style>
<div style="height:4000px;overflow:hidden"><div style="margin-top:1000px;height:100px;background:#f00"></div></div>`;

describe.skipIf(!executable)("agent screenshots on real Chromium", () => {
  const screens = {
    "1x": { deviceScale: 1 }, "2x": { deviceScale: 2 }, "2x zoomed out to 50%": { deviceScale: 2, pageZoom: 0.5 }, "1x zoomed out to 50%": { deviceScale: 1, pageZoom: 0.5 },
  } satisfies Record<string, TestChromiumOptions>;
  const chromes = new Map<string, TestChromium>();
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(PAGE); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await Promise.all(Object.entries(screens).map(async ([name, options]) => { chromes.set(name, await TestChromium.launch(executable!, options)); }));
  }, CHROMIUM_LAUNCH_HOOK_MS);

  afterAll(async () => {
    await Promise.all([...chromes.values()].map((chrome) => chrome.close()));
    server?.close();
  });

  for (const [screen, { deviceScale, pageZoom = 1 }] of Object.entries(screens) as [string, { deviceScale: number; pageZoom?: number }][]) {
    for (const runner of ["visible tab", "hidden tab", "fallback runner"] as const) {
      test(`${screen}, ${runner}: scrolled view and full page`, async () => {
        const dbg: ChromiumPageDebugger = await chromes.get(screen)!.newPage(url);
        const driver = new PlaywrightDesktopDriver({ relayOptions: { chromeVersion: "140.0.0.0" } });
        try {
          dbg.attach();
          const js = async <T>(expression: string) =>
            ((await dbg.sendCommand("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as { result: { value: T } }).result.value;
          while (!(await js<boolean>("document.readyState === 'complete' && document.title === 'Shot page'"))) await new Promise((r) => setTimeout(r, 25));
          await js("scrollTo(0, 900)");
          const { width, height } = await js<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })");
          expect(await js<number>("devicePixelRatio")).toBeCloseTo(deviceScale * pageZoom);

          driver.addTab({ tabId: 1, debugger: dbg, url: () => url, title: () => "Shot page" });
          const take = async (fullPage: boolean) => {
            const action = { kind: "screenshot", fullPage } as const;
            const { screenshot } = runner === "fallback runner"
              ? await runBrowserAction({ send: guardedCdp(dbg), check() {}, sleep: async () => {} }, action)
              : await driver.runAction(1, action, { timeoutMs: 15_000, isVisible: () => runner === "visible tab", check() {} });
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
        } finally {
          await driver.dispose();
          dbg.close();
        }
      });
    }
  }
});
