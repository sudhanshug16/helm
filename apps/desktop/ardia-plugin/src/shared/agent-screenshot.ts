/**
 * `Page.captureScreenshot` parameters for the images agents look at, shared by helmd's CDP
 * browser, Helm Desktop and the Chrome extension. Models shrink large images anyway, so a
 * capture is a JPEG with one image pixel per CSS pixel instead of a full Retina PNG.
 */
export const AGENT_SCREENSHOT = { mimeType: "image/jpeg", format: "jpeg", quality: 80 } as const;

/** The parts of `Page.getLayoutMetrics` a capture needs. */
export interface ScreenshotMetrics {
  /** Device pixels. */
  contentSize: { width: number };
  cssContentSize: { width: number; height: number };
  /** `scale` is pinch zoom, `zoom` is page zoom. */
  cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number; scale?: number; zoom?: number };
}

/**
 * `emulatedDeviceScale`: the `deviceScaleFactor` of an active `Emulation.setDeviceMetricsOverride`,
 * which the metrics do not reflect.
 */
export function agentScreenshotParams(metrics: ScreenshotMetrics, fullPage: boolean, emulatedDeviceScale?: number) {
  const { contentSize, cssContentSize, cssVisualViewport: view } = metrics;
  const zoom = view.zoom ?? 1;
  // Device pixels per CSS pixel. Below 1 (a zoomed-out page) the capture keeps its own size.
  const density = emulatedDeviceScale ? emulatedDeviceScale * zoom : contentSize.width / cssContentSize.width;
  const scale = density > 1 ? 1 / density : 1;
  const params = { format: AGENT_SCREENSHOT.format, quality: AGENT_SCREENSHOT.quality, captureBeyondViewport: fullPage };
  // Nothing to shrink: without a clip Chromium returns the same view, and does so faster.
  if (!fullPage && scale === 1) return params;
  // The clip starts at the scroll position (0,0 is blank on a scrolled hidden tab), and Chromium
  // measures it in CSS pixels times the page zoom.
  const clip = fullPage
    ? { x: 0, y: 0, width: cssContentSize.width * zoom, height: cssContentSize.height * zoom, scale }
    : { x: view.pageX * zoom, y: view.pageY * zoom, width: view.clientWidth * zoom, height: view.clientHeight * zoom, scale: scale * (view.scale ?? 1) };
  return { ...params, clip };
}
