// One agent step on one page, over DevTools. No Ardia imports, so it runs under plain tests.
import { FOCUS_REF_BODY, TYPE_PREPARE_BODY, CLICK_POINT_BODY, domSelectBody, findRef } from "./shared/action-scripts";
import type { ScreenshotMetrics } from "./shared/agent-screenshot";
import { SNAPSHOT_SCRIPT } from "./shared/aria-snapshot";
import { keyChord } from "./shared/cdp-input";

export type Cdp = (method: string, params?: Record<string, unknown>) => Promise<any>;
export type Dialog = { type: string; message: string; defaultValue?: string };
export type Step = { kind: string; ref?: string; text?: string; submit?: boolean; value?: string; key?: string; modifiers?: number; direction?: string; amount?: number; ms?: number; url?: string; fullPage?: boolean; accept?: boolean; promptText?: string };
export type Done = { ariaSnapshot?: string; screenshot?: { mimeType: string; base64: string } };
export type Page = { cdp: Cdp; pause(ms: number): Promise<void>; now(): number; allowed(url: string): void;
  /** A JPEG of the tab as base64, or undefined when it came out too large to hand over. */
  picture(options: { quality: number; maxEdge: number }): Promise<string | undefined>;
};

/** Room for the frame around the picture in the plugin's largest message, 512 KB. */
export const LARGEST_PICTURE = 480_000;

const SENSITIVE = `(() => {
  const secret = (el) => el instanceof HTMLInputElement && (el.type === 'password' || el.type === 'file' || /(^|\\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\\s|$)/i.test(el.autocomplete || ''));
  return secret;
})()`;
/** Refuses fields a person should fill in, for the element a step names or, for keys without one, the focused element. */
const guard = (ref: string | undefined) => ref === undefined
  ? `(() => { let el = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; if (el?.tagName === 'IFRAME') throw new Error('Pass the ref of the field to type into, from a fresh ARIA snapshot.'); if (${SENSITIVE}(el)) throw new Error('This element requires human takeover'); })()`
  : findRef(ref, `if (${SENSITIVE}(el) || el.hasAttribute('download')) throw new Error('This element requires human takeover');`);
const SHOWS_SECRET = `[...document.querySelectorAll('input')].some((el) => el.type !== 'file' && ${SENSITIVE}(el) && el.getClientRects().length > 0)`;

/** Runs a script and hands back its value only if the page it ran in is one agents may read: the page itself says where it is. */
export async function evaluate({ cdp, allowed }: Page, expression: string): Promise<any> {
  const reply = await cdp("Runtime.evaluate", { expression: `({ at: location.href, value: (${expression}) })`, returnByValue: true });
  if (reply.exceptionDetails) {
    const text: string = reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text;
    throw new Error(text.split("\n")[0]!.replace(/^Error: /, ""));
  }
  const { at, value } = reply.result?.value ?? {};
  allowed(String(at ?? ""));
  return value;
}

async function screenshot(page: Page, fullPage: boolean): Promise<Done> {
  const { cdp } = page;
  if (await evaluate(page, SHOWS_SECRET)) throw new Error("This page requires human takeover");
  const { cssContentSize: whole, cssVisualViewport: view } = await cdp("Page.getLayoutMetrics") as ScreenshotMetrics;
  if (fullPage && (whole.width > 16_384 || whole.height > 16_384 || whole.width * whole.height > 40_000_000)) throw new Error("Page is too large for a full-page screenshot");
  const tall = fullPage && whole.height > view.clientHeight;
  // DevTools' own capture stalls on a tab in the background, so Ardia takes the picture. It only sees the window's
  // part of the page: for the whole page, the page is laid out that tall for a moment.
  if (tall) await cdp("Emulation.setDeviceMetricsOverride", { width: Math.round(view.clientWidth), height: Math.ceil(whole.height), deviceScaleFactor: 1, mobile: false });
  try {
    if (tall) await page.pause(250);
    const edge = Math.max(view.clientWidth, tall ? whole.height : view.clientHeight);
    for (const [quality, size] of [[80, 1], [55, 1], [35, 1], [35, 0.7], [30, 0.45], [25, 0.25]] as const) {
      const data = await page.picture({ quality, maxEdge: Math.max(64, Math.min(8192, Math.round(edge * size))) });
      await evaluate(page, "0"); // still the page that was checked
      if (data && data.length <= LARGEST_PICTURE) return { screenshot: { mimeType: "image/jpeg", base64: data } };
    }
  } finally {
    if (tall) await cdp("Emulation.clearDeviceMetricsOverride").catch(() => {});
  }
  throw new Error("The page is too detailed for a screenshot. Use a snapshot instead.");
}

export async function runStep(step: Step, page: Page): Promise<Done> {
  const { cdp } = page;
  const press = async (key: string, modifiers?: number) => { for (const event of keyChord(key, modifiers)) await cdp("Input.dispatchKeyEvent", event); };
  const history = async (by: -1 | 1) => {
    const { currentIndex, entries } = await cdp("Page.getNavigationHistory");
    const entry = entries[currentIndex + by];
    if (!entry) return;
    page.allowed(entry.url);
    await cdp("Page.navigateToHistoryEntry", { entryId: entry.id });
  };
  switch (step.kind) {
    case "snapshot_aria": return { ariaSnapshot: await evaluate(page, SNAPSHOT_SCRIPT) };
    case "screenshot": return screenshot(page, step.fullPage === true);
    case "click":
    case "hover": {
      await evaluate(page, guard(step.ref!));
      const point = await evaluate(page, findRef(step.ref!, CLICK_POINT_BODY));
      await cdp("Input.dispatchMouseEvent", { ...point, type: "mouseMoved", button: "none", buttons: 0 });
      if (step.kind === "hover") return {};
      await cdp("Input.dispatchMouseEvent", { ...point, type: "mousePressed", button: "left", clickCount: 1, buttons: 1 });
      await cdp("Input.dispatchMouseEvent", { ...point, type: "mouseReleased", button: "left", clickCount: 1, buttons: 0 });
      return {};
    }
    case "type":
      await evaluate(page, guard(step.ref!));
      await evaluate(page, findRef(step.ref!, TYPE_PREPARE_BODY));
      if (step.text) await cdp("Input.insertText", { text: step.text });
      else await press("Backspace");
      if (step.submit) await press("Enter");
      return {};
    case "select": await evaluate(page, findRef(step.ref!, domSelectBody(step.value!))); return {};
    case "press":
      await evaluate(page, guard(step.ref));
      if (step.ref) await evaluate(page, findRef(step.ref, FOCUS_REF_BODY));
      await press(step.key!, step.modifiers);
      return {};
    case "scroll": {
      const { direction = "down", amount = 500 } = step;
      await evaluate(page, `window.scrollBy(${direction === "left" ? -amount : direction === "right" ? amount : 0}, ${direction === "up" ? -amount : direction === "down" ? amount : 0})`);
      return {};
    }
    case "wait": {
      if (!step.text) { await page.pause(step.ms ?? 500); return {}; }
      const end = page.now() + (step.ms ?? 30_000);
      while (!(await evaluate(page, `document.body?.innerText.includes(${JSON.stringify(step.text)}) ?? false`))) {
        if (page.now() >= end) throw new Error("Timed out waiting for browser text");
        await page.pause(100);
      }
      return {};
    }
    case "navigate": {
      page.allowed(step.url!);
      const { errorText, isDownload } = await cdp("Page.navigate", { url: step.url });
      if (errorText || isDownload) throw new Error(errorText ?? "Navigation opened a download");
      return {};
    }
    case "go_back": await history(-1); return {};
    case "go_forward": await history(1); return {};
    case "reload": await cdp("Page.reload"); return {};
    case "dialog":
      await cdp("Page.handleJavaScriptDialog", { accept: step.accept === true, ...(step.promptText !== undefined && { promptText: step.promptText }) })
        .catch(() => { throw new Error("No JavaScript dialog is open on this tab"); });
      return {};
    default: throw new Error(`Action "${step.kind}" is not supported in Ardia.`);
  }
}

/** Only ordinary web pages, and never Helm's own: those can change the Helm app's settings. `helm` lists its addresses. */
export function checkAddress(url: string, helm: readonly string[]): void {
  const match = /^(https?):\/\/(?:([^/?#@]*)@)?([^/?#@:]+|\[[^\]]+\])(?::(\d+))?(?=[/?#]|$)/i.exec(url);
  if (!match || match[2] !== undefined) throw new Error("Only ordinary web pages can be used by an agent.");
  const host = match[3]!.toLowerCase().replace(/\.$/, ""), port = match[4] ?? (match[1]!.toLowerCase() === "https" ? "443" : "80");
  const local = host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "[::1]" || host === "0.0.0.0" || /^\d+$|^0x/i.test(host) || /^\[::ffff:/i.test(host);
  for (const own of helm) {
    const [, ownHost = "", ownPort = "80"] = /^https?:\/\/([^/:]+)(?::(\d+))?/i.exec(own) ?? [];
    const ownLocal = ownHost === "localhost" || ownHost.endsWith(".localhost") || ownHost.startsWith("127.");
    if (port === ownPort && (host === ownHost.toLowerCase() || (local && ownLocal))) throw new Error("Helm's own pages can't be used by an agent.");
  }
}
