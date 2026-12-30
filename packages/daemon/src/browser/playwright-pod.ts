import { mkdirSync } from "node:fs";
import type { BrowserAction, BrowserActionResult } from "@helm/protocol";
import type { Logger } from "../util/log";
import { domSelectBody, findRef } from "../../../../apps/desktop/ardia-plugin/src/shared/action-scripts";
import { SNAPSHOT_SCRIPT } from "../../../../apps/desktop/ardia-plugin/src/shared/aria-snapshot";
import { BrowserError } from "./extension-hub";

/* Minimal structural types for the parts of Playwright we use (it is an optional peer dependency). */
interface PwLocator {
  click(o?: { timeout?: number }): Promise<void>;
  hover(o?: { timeout?: number }): Promise<void>;
  fill(v: string, o?: { timeout?: number }): Promise<void>;
  press(k: string, o?: { timeout?: number }): Promise<void>;
  count(): Promise<number>;
}
interface PwKeyboard {
  press(k: string): Promise<void>;
}
interface PwPage {
  keyboard: PwKeyboard;
  goto(url: string, o?: { timeout?: number; waitUntil?: string }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  locator(sel: string): PwLocator;
  evaluate<T>(fn: string): Promise<T>;
  screenshot(o?: { fullPage?: boolean; type?: "png" | "jpeg" }): Promise<Uint8Array>;
  isClosed(): boolean;
  on?(event: "dialog", listener: (dialog: PwDialog) => void): unknown;
}
interface PwDialog {
  type(): string;
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}
interface PwContext {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwModule {
  chromium: { launchPersistentContext(dir: string, o: Record<string, unknown>): Promise<PwContext> };
}

/** Fold CDP modifier bits (Alt=1, Control=2, Meta=4, Shift=8) into a Playwright chord. */
function withModifiers(key: string, modifiers: number): string {
  const names = (["Alt", "Control", "Meta", "Shift"] as const).filter((_, i) => modifiers & (1 << i));
  const present = new Set(key.split("+").slice(0, -1).map((part) => part === "Ctrl" ? "Control" : part));
  return [...names.filter((name) => !present.has(name)), key].join("+");
}

/**
 * Managed Chromium worker for pods without a user Chrome: loads `playwright`
 * dynamically when installed (capability detection otherwise), uses an
 * isolated persistent profile, launches headless (or minimized, unfocused when
 * headed), and adapts Helm's ARIA snapshot / ref actions onto real pages.
 */
/** Default idle time (10 minutes) before managed Chromium closes to reclaim RAM while keeping its persistent profile. */
export const DEFAULT_PLAYWRIGHT_IDLE_MS = 10 * 60_000;

export class PlaywrightPod {
  private mod?: PwModule | null;
  private context?: PwContext;
  private launching?: Promise<PwContext>;
  /** A launch that `close` came too early for: it closes its own browser, and the next launch waits for that. */
  private abandoned?: Promise<unknown>;
  /** How often `close` was called: what began before the last call must not go on. */
  private closes = 0;
  private closeReason = "";
  private readonly pages = new Map<number, PwPage>();
  /** Open JavaScript dialog per tab, answered by `{ kind: "dialog" }`. */
  private readonly dialogs = new Map<number, PwDialog>();
  private nextTabId = 1;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private inFlight = 0;

  constructor(
    private readonly opts: {
      profileDir: string;
      headless: boolean;
      enabled: boolean;
      logger: Logger;
      loader?: () => Promise<unknown>;
      /** Close Chromium after this many ms of inactivity (`0` disables idle shutdown). Defaults to 10 min. */
      idleTimeoutMs?: number;
    },
  ) {}

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const ms = this.opts.idleTimeoutMs ?? DEFAULT_PLAYWRIGHT_IDLE_MS;
    if (!ms || ms <= 0 || !this.context) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight > 0) {
        this.touchIdleTimer();
        return;
      }
      if (!this.context) return;
      this.opts.logger.info("closing idle managed browser to reclaim RAM", { idleTimeoutMs: ms });
      void this.close();
    }, ms);
    this.idleTimer.unref?.();
  }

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

  private checkClosed(closes: number): void {
    if (this.closes !== closes) throw new BrowserError(this.closeReason, "stopped");
  }

  private async ensureContext(closes: number): Promise<PwContext> {
    if (this.context) return this.context;
    if (this.launching) return this.launching;
    if (!(await this.detect())) throw new BrowserError("Playwright is not installed on this pod", "unavailable");
    this.checkClosed(closes);
    const { abandoned } = this;
    const launching = (async () => {
      await abandoned;
      this.checkClosed(closes);
      mkdirSync(this.opts.profileDir, { recursive: true, mode: 0o700 });
      const ctx = await this.mod!.chromium.launchPersistentContext(this.opts.profileDir, {
        headless: this.opts.headless,
        viewport: { width: 1280, height: 800 },
        args: this.opts.headless ? [] : ["--start-minimized", "--no-first-run", "--no-default-browser-check", "--disable-features=CalculateNativeWinOcclusion"],
      });
      if (this.closes !== closes) await ctx.close().catch(() => undefined);
      this.checkClosed(closes);
      this.context = ctx;
      this.opts.logger.info("managed browser launched", { headless: this.opts.headless });
      this.touchIdleTimer();
      return ctx;
    })().finally(() => {
      if (this.launching === launching) this.launching = undefined;
    });
    this.launching = launching;
    return launching;
  }

  hasTab(tabId: number): boolean {
    return this.pages.get(tabId)?.isClosed() === false;
  }

  async openTab(url?: string): Promise<number> {
    const { closes } = this;
    this.inFlight += 1;
    try {
      const ctx = await this.ensureContext(closes);
      const page = await ctx.newPage();
      this.checkClosed(closes);
      const tabId = this.nextTabId++;
      this.pages.set(tabId, page);
      // A page with a `dialog` listener keeps its dialogs open until the agent answers them.
      page.on?.("dialog", (dialog) => this.dialogs.set(tabId, dialog));
      if (url) await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      return tabId;
    } catch (error) {
      this.checkClosed(closes); // Whatever failed because of a close is reported as stopped.
      throw error;
    } finally {
      this.inFlight -= 1;
      this.touchIdleTimer();
    }
  }

  async action(input: { requestId: string; tabId?: number; action: BrowserAction; timeoutMs?: number }): Promise<BrowserActionResult & { tabId: number }> {
    const started = performance.now();
    this.inFlight += 1;
    try {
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
          case "hover": {
            const loc = page.locator(`[data-helm-ref="${a.ref.replace(/"/g, "")}"]`);
            if ((await loc.count()) === 0) throw new Error("Unknown ref. Take a fresh ARIA snapshot.");
            await loc.hover({ timeout });
            break;
          }
          case "dialog": {
            const dialog = this.dialogs.get(tabId);
            if (!dialog) throw new Error("No JavaScript dialog is open on this tab");
            this.dialogs.delete(tabId);
            if (a.accept) await dialog.accept(a.promptText);
            else await dialog.dismiss();
            break;
          }
          case "type": {
            const loc = page.locator(`[data-helm-ref="${a.ref.replace(/"/g, "")}"]`);
            if ((await loc.count()) === 0) throw new Error("Unknown ref. Take a fresh ARIA snapshot.");
            await loc.fill(a.text, { timeout });
            if (a.submit) await loc.press("Enter", { timeout });
            break;
          }
          case "select":
            // Same in-page matcher as the CDP browser and the Ardia plugin (exact value, exact label, then
            // case-insensitive) with an options-listing error; `locator.selectOption` would instead
            // wait out the whole timeout on a near-miss like "Cancelled" vs "Canceled".
            await page.evaluate(findRef(a.ref, domSelectBody(a.value)));
            break;
          case "press": {
            const key = a.modifiers ? withModifiers(a.key, a.modifiers) : a.key;
            if (a.ref) {
              const loc = page.locator(`[data-helm-ref="${a.ref.replace(/"/g, "")}"]`);
              if ((await loc.count()) === 0) throw new Error("Unknown ref. Take a fresh ARIA snapshot.");
              await loc.press(key, { timeout });
            } else {
              await page.keyboard.press(key);
            }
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
    } finally {
      this.inFlight -= 1;
      this.touchIdleTimer();
    }
  }

  /** Closes the browser, also one that is still starting. */
  async close(reason = "Browser actions stopped"): Promise<void> {
    this.closes++;
    this.closeReason = reason;
    if (this.launching) this.abandoned = this.launching.catch(() => undefined);
    this.launching = undefined;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const ctx = this.context;
    this.context = undefined;
    this.pages.clear();
    this.dialogs.clear();
    await ctx?.close().catch(() => undefined);
  }
}
