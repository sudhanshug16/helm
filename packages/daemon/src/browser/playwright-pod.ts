import { mkdirSync } from "node:fs";
import type { BrowserAction, BrowserActionResult, BrowserTabInfo } from "@helm/protocol";
import type { Logger } from "../util/log";
import { BrowserError } from "./extension-hub";

/* Minimal structural types for the parts of Playwright we use (it is an optional peer dependency). */
interface PwLocator {
  click(o?: { timeout?: number }): Promise<void>;
  fill(v: string, o?: { timeout?: number }): Promise<void>;
  press(k: string, o?: { timeout?: number }): Promise<void>;
  count(): Promise<number>;
}
interface PwPage {
  goto(url: string, o?: { timeout?: number; waitUntil?: string }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  locator(sel: string): PwLocator;
  evaluate<T>(fn: string): Promise<T>;
  screenshot(o?: { fullPage?: boolean; type?: "png" | "jpeg" }): Promise<Uint8Array>;
  close(): Promise<void>;
  isClosed(): boolean;
}
interface PwContext {
  newPage(): Promise<PwPage>;
  pages(): PwPage[];
  close(): Promise<void>;
}
interface PwModule {
  chromium: { launchPersistentContext(dir: string, o: Record<string, unknown>): Promise<PwContext> };
}

/**
 * Tags interactive / landmark elements with `data-helm-ref` handles and
 * returns a YAML-ish ARIA outline. Runs in the page.
 */
const SNAPSHOT_SCRIPT = `(() => {
  const interactive = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=combobox],[role=textbox],[contenteditable=true]';
  const structural = 'h1,h2,h3,h4,h5,h6,main,nav,header,footer,form,dialog,[role=dialog],[role=alert],label,p,li,img[alt]';
  const roleOf = (el) => el.getAttribute('role') || ({A:'link',BUTTON:'button',INPUT:(el.type==='checkbox'?'checkbox':el.type==='radio'?'radio':el.type==='submit'||el.type==='button'?'button':'textbox'),SELECT:'combobox',TEXTAREA:'textbox',SUMMARY:'button',H1:'heading',H2:'heading',H3:'heading',H4:'heading',H5:'heading',H6:'heading',MAIN:'main',NAV:'navigation',HEADER:'banner',FOOTER:'contentinfo',FORM:'form',DIALOG:'dialog',LABEL:'label',P:'paragraph',LI:'listitem',IMG:'img'})[el.tagName] || el.tagName.toLowerCase();
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const nameOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') || (el.labels && el.labels[0] && el.labels[0].innerText) || el.innerText || el.value || '').replace(/\\s+/g,' ').trim().slice(0,120);
  document.querySelectorAll('[data-helm-ref]').forEach(e => e.removeAttribute('data-helm-ref'));
  const lines = []; let n = 0;
  for (const el of document.querySelectorAll(interactive + ',' + structural)) {
    if (!visible(el)) continue;
    const isInteractive = el.matches(interactive);
    const name = nameOf(el);
    if (!isInteractive && !name) continue;
    let line = '- ' + roleOf(el) + (name ? ' ' + JSON.stringify(name) : '');
    if (isInteractive) { const ref = 'e' + (++n); el.setAttribute('data-helm-ref', ref); line += ' [ref=' + ref + ']'; }
    if (el.tagName.match(/^H[1-6]$/)) line += ' [level=' + el.tagName[1] + ']';
    if (el.checked) line += ' [checked]';
    if (el.disabled) line += ' [disabled]';
    lines.push(line);
    if (lines.length >= 1500) break;
  }
  return lines.join('\\n');
})()`;

/**
 * Managed Chromium worker for pods without a user Chrome: loads `playwright`
 * dynamically when installed (capability detection otherwise), uses an
 * isolated persistent profile, launches headless (or minimized, unfocused when
 * headed), and adapts Helm's ARIA snapshot / ref actions onto real pages.
 */
export class PlaywrightPod {
  private mod?: PwModule | null;
  private context?: PwContext;
  private launching?: Promise<PwContext>;
  private readonly pages = new Map<number, PwPage>();
  private nextTabId = 1;

  constructor(
    private readonly opts: { profileDir: string; headless: boolean; enabled: boolean; logger: Logger; loader?: () => Promise<unknown> },
  ) {}

  /** Whether Playwright can be loaded on this host (cached). */
  async detect(): Promise<boolean> {
    if (!this.opts.enabled) return false;
    if (this.mod !== undefined) return this.mod !== null;
    try {
      const name = "playwright";
      const loaded = (await (this.opts.loader ? this.opts.loader() : import(name))) as PwModule & { default?: PwModule };
      const mod = loaded.chromium ? loaded : loaded.default;
      this.mod = mod?.chromium ? mod : null;
    } catch {
      this.mod = null;
    }
    return this.mod !== null;
  }

  get available(): boolean {
    return !!this.mod;
  }

  get running(): boolean {
    return !!this.context;
  }

  private async ensureContext(): Promise<PwContext> {
    if (this.context) return this.context;
    if (this.launching) return this.launching;
    if (!(await this.detect())) throw new BrowserError("Playwright is not installed on this pod", "unavailable");
    this.launching = (async () => {
      mkdirSync(this.opts.profileDir, { recursive: true, mode: 0o700 });
      const ctx = await this.mod!.chromium.launchPersistentContext(this.opts.profileDir, {
        headless: this.opts.headless,
        viewport: { width: 1280, height: 800 },
        args: this.opts.headless ? [] : ["--start-minimized", "--no-first-run", "--no-default-browser-check", "--disable-features=CalculateNativeWinOcclusion"],
      });
      this.context = ctx;
      this.opts.logger.info("managed browser launched", { headless: this.opts.headless });
      return ctx;
    })().finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  async tabs(): Promise<BrowserTabInfo[]> {
    const out: BrowserTabInfo[] = [];
    for (const [tabId, page] of this.pages) {
      if (page.isClosed()) {
        this.pages.delete(tabId);
        continue;
      }
      out.push({ tabId, windowId: 0, url: page.url(), title: await page.title().catch(() => ""), active: false, delegated: true });
    }
    return out;
  }

  async openTab(url?: string): Promise<number> {
    const ctx = await this.ensureContext();
    const page = await ctx.newPage();
    const tabId = this.nextTabId++;
    this.pages.set(tabId, page);
    if (url) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    return tabId;
  }

  async action(input: { requestId: string; tabId?: number; action: BrowserAction; timeoutMs?: number }): Promise<BrowserActionResult & { tabId: number }> {
    const started = performance.now();
    let tabId = input.tabId ?? [...this.pages.keys()].at(-1);
    if (tabId === undefined || !this.pages.has(tabId)) tabId = await this.openTab();
    const page = this.pages.get(tabId)!;
    const timeout = Math.min(input.timeoutMs ?? 15_000, 60_000);
    const a = input.action;
    const base = { requestId: input.requestId as BrowserActionResult["requestId"], tabId };
    try {
      let extra: Partial<BrowserActionResult> = {};
      switch (a.kind) {
        case "navigate":
          await page.goto(a.url, { waitUntil: "domcontentloaded", timeout });
          break;
        case "snapshot_aria":
          extra = { ariaSnapshot: await page.evaluate<string>(SNAPSHOT_SCRIPT) };
          break;
        case "click": {
          const loc = page.locator(`[data-helm-ref="${a.ref.replace(/"/g, "")}"]`);
          if ((await loc.count()) === 0) throw new Error("Unknown ref. Take a fresh ARIA snapshot.");
          await loc.click({ timeout });
          break;
        }
        case "type": {
          const loc = page.locator(`[data-helm-ref="${a.ref.replace(/"/g, "")}"]`);
          if ((await loc.count()) === 0) throw new Error("Unknown ref. Take a fresh ARIA snapshot.");
          await loc.fill(a.text, { timeout });
          if (a.submit) await loc.press("Enter", { timeout });
          break;
        }
        case "screenshot": {
          const bytes = await page.screenshot({ fullPage: a.fullPage, type: "png" });
          extra = { screenshot: { mimeType: "image/png", base64: Buffer.from(bytes).toString("base64") } };
          break;
        }
      }
      return {
        ...base,
        ok: true,
        ...extra,
        url: page.url(),
        title: await page.title().catch(() => ""),
        durationMs: performance.now() - started,
      };
    } catch (e) {
      return { ...base, ok: false, error: (e as Error).message, durationMs: performance.now() - started };
    }
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = undefined;
    this.pages.clear();
    await ctx?.close().catch(() => undefined);
  }
}
