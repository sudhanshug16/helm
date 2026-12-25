import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type BrowserAction, type BrowserActionRequest, type BrowserActionResult, type ChromeExtMessage, type PodBrowserTab } from "@helm/protocol";
import { ExtensionHub, type HubSocket } from "../../../../packages/daemon/src/browser/extension-hub";
import { SNAPSHOT_SCRIPT } from "../../../../packages/daemon/src/browser/aria-snapshot";
import { DOM_CLICK_BODY, TYPE_PREPARE_BODY, domPressScript, domSelectBody, domTypeFallbackBody } from "../../../../packages/daemon/src/browser/action-scripts";
import { createLogger } from "../../../../packages/daemon/src/util/log";
import {
  ALLOWED_CDP_METHODS, BRIDGE_BROWSER, PodBridge, bridgeUrl, guardedCdp, normalizeTabUrl, runBrowserAction, scrubUserAgent, windowOpenKind,
  type ActionContext, type BridgeHost, type BridgeSocket, type CdpDebugger,
} from "../../electron/browser-core";
import { dataDir, readConfig, readOwnerToken, writeConfig } from "../../electron/pods";
import { Sidecar, bundledCandidates, fallbackCandidates, firstExecutable, isHelmHealthResponse, probeLocalHealth, sidecarEnv, sidecarPath } from "../../electron/sidecar";
import { assetNames, checksumFor, githubReleasePath, installation, verifyMacSignature } from "../../electron/updater";
import { hostTarget, resolveTarget, sidecarPlan } from "../../scripts/prepare-sidecar";

const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-electron-test-"));
  temps.push(dir);
  return dir;
};
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/* ------------------------------------------------------------------------ */
/* UA, URLs, popups                                                          */
/* ------------------------------------------------------------------------ */

describe("browser policy helpers", () => {
  test("scrubs Electron and Helm tokens from the User-Agent", () => {
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Helm/0.4.1 Chrome/140.0.7339.41 Electron/38.1.0 Safari/537.36";
    expect(scrubUserAgent(ua)).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.41 Safari/537.36");
    expect(scrubUserAgent("Mozilla/5.0 (X11) AppleWebKit/537.36 @helm/desktop/0.1.0 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36"))
      .toBe("Mozilla/5.0 (X11) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36");
  });

  test("normalizes tab URLs and refuses non-web schemes or credentials", () => {
    expect(normalizeTabUrl("example.com/a")).toBe("https://example.com/a");
    expect(normalizeTabUrl(" http://localhost:3000 ")).toBe("http://localhost:3000/");
    expect(normalizeTabUrl("about:blank")).toBe("about:blank");
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "https://user:pw@example.com", "", undefined]) {
      expect(normalizeTabUrl(bad)).toBeUndefined();
    }
  });

  test("OAuth / SSO popups stay popups; plain target=_blank links become tabs", () => {
    expect(windowOpenKind({ url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", disposition: "foreground-tab" })).toBe("popup");
    expect(windowOpenKind({ url: "https://slack.com/oauth/v2/authorize", disposition: "foreground-tab" })).toBe("popup");
    expect(windowOpenKind({ url: "https://example.com/page", disposition: "new-window" })).toBe("popup");
    expect(windowOpenKind({ url: "https://example.com/page", disposition: "foreground-tab", features: "width=500,height=600" })).toBe("popup");
    expect(windowOpenKind({ url: "https://github.com/helm", disposition: "foreground-tab" })).toBe("tab");
    expect(windowOpenKind({ url: "https://github.com/helm", disposition: "background-tab" })).toBe("tab");
    expect(windowOpenKind({ url: "javascript:void(0)", disposition: "foreground-tab" })).toBe("deny");
  });

  test("bridge URL targets helmd's extension hub", () => {
    expect(bridgeUrl("http://127.0.0.1:4242")).toBe("ws://127.0.0.1:4242/ws/chrome-ext");
    expect(bridgeUrl("https://pod.tail.ts.net/")).toBe("wss://pod.tail.ts.net/ws/chrome-ext");
  });
});

/* ------------------------------------------------------------------------ */
/* CDP action runner                                                         */
/* ------------------------------------------------------------------------ */

function mockDebugger(reply: (method: string, params?: Record<string, unknown>) => unknown = () => ({})) {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  let attached = false;
  let attachVersion: string | undefined;
  const target: CdpDebugger = {
    isAttached: () => attached,
    attach: (version) => { attached = true; attachVersion = version; },
    sendCommand: async (method, params) => { calls.push({ method, params }); return reply(method, params); },
  };
  return { target, calls, get attachVersion() { return attachVersion; } };
}

const context = (send: ActionContext["send"]): ActionContext => ({ send, check: () => {}, sleep: async () => {} });

describe("CDP action runner", () => {
  test("snapshot_aria evaluates helmd's exact ref-tagging script over CDP 1.3", async () => {
    const dbg = mockDebugger(() => ({ result: { value: "- button \"Send\" [ref=e1]" } }));
    const result = await runBrowserAction(context(guardedCdp(dbg.target)), { kind: "snapshot_aria", interestingOnly: true });
    expect(result.ariaSnapshot).toBe("- button \"Send\" [ref=e1]");
    expect(dbg.attachVersion).toBe("1.3");
    expect(dbg.calls).toEqual([{ method: "Runtime.evaluate", params: { expression: SNAPSHOT_SCRIPT, returnByValue: true, awaitPromise: true } }]);
  });

  test("click on a visible tab resolves the ref, then moves, presses and releases at its centre", async () => {
    const dbg = mockDebugger((method) => method === "Runtime.evaluate" ? { result: { value: { x: 40, y: 12 } } } : {});
    await runBrowserAction({ ...context(guardedCdp(dbg.target)), isVisible: () => true }, { kind: "click", ref: "e3" });
    expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent"]);
    const expression = String(dbg.calls[0]!.params!.expression);
    expect(expression).toContain("data-helm-ref");
    expect(expression).toContain("outside the viewport");
    expect(dbg.calls[1]!.params).toMatchObject({ type: "mouseMoved", x: 40, y: 12 });
    expect(dbg.calls[2]!.params).toMatchObject({ type: "mousePressed", x: 40, y: 12, button: "left" });
    expect(dbg.calls[3]!.params).toMatchObject({ type: "mouseReleased", x: 40, y: 12 });
  });

  test("click on a hidden tab dispatches DOM events in the page instead of CDP mouse input", async () => {
    const dbg = mockDebugger(() => ({ result: { value: { x: 40, y: 12 } } }));
    await runBrowserAction({ ...context(guardedCdp(dbg.target)), isVisible: () => false }, { kind: "click", ref: "e3" });
    expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate"]);
    const expression = String(dbg.calls[0]!.params!.expression);
    expect(expression).toContain('"e3"');
    expect(expression).toContain("pointerdown");
    expect(expression).toContain("el.click()");
  });

  test("hidden-tab DOM click fires a realistic sequence, focuses, and clicks exactly once", () => {
    const events: string[] = [];
    class FakeMouseEvent { constructor(readonly type: string, readonly init: Record<string, unknown>) {} }
    class FakePointerEvent extends FakeMouseEvent {}
    const el = {
      tabIndex: 0, isContentEditable: false,
      scrollIntoView() {},
      getBoundingClientRect: () => ({ left: 1100, right: 1300, top: 100, bottom: 140, width: 200, height: 40 }),
      dispatchEvent: (event: FakeMouseEvent) => { events.push(event.type); return true; },
      focus: () => { events.push("focus"); },
      click: () => { events.push("click"); },
    };
    const run = new Function("el", "innerWidth", "innerHeight", "window", "PointerEvent", "MouseEvent", DOM_CLICK_BODY);
    const point = run(el, 1280, 800, {}, FakePointerEvent, FakeMouseEvent) as { x: number; y: number };
    expect(events).toEqual([
      "pointerover", "mouseover", "pointerenter", "mouseenter", "pointerdown", "mousedown", "focus", "pointerup", "mouseup", "click",
    ]);
    expect(point.x).toBeGreaterThan(1100);
    expect(point.x).toBeLessThan(1280);
    el.getBoundingClientRect = () => ({ left: 1400, right: 1600, top: 100, bottom: 140, width: 200, height: 40 });
    expect(() => run(el, 1280, 800, {}, FakePointerEvent, FakeMouseEvent)).toThrow("outside the viewport");
  });

  test("press with a ref focuses the element first; hidden tabs press via DOM key events", async () => {
    const dbg = mockDebugger(() => ({ result: { value: true } }));
    await runBrowserAction(context(guardedCdp(dbg.target)), { kind: "press", key: "Enter", ref: "e5" });
    expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent"]);
    expect(String(dbg.calls[0]!.params!.expression)).toContain("el.focus()");
    expect(String(dbg.calls[0]!.params!.expression)).toContain('"e5"');

    const hidden = mockDebugger(() => ({ result: { value: true } }));
    await runBrowserAction({ ...context(guardedCdp(hidden.target)), isVisible: () => false }, { kind: "press", key: "Enter", ref: "e5" });
    expect(hidden.calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Runtime.evaluate"]);
    expect(String(hidden.calls[1]!.params!.expression)).toContain("KeyboardEvent('keydown'");
  });

  test("hidden-tab DOM Enter activates buttons, submits forms, and honours preventDefault", () => {
    class FakeKeyboardEvent { constructor(readonly type: string, readonly init: Record<string, unknown>) {} }
    const run = (target: Record<string, unknown>, prevent = false) => {
      const seen: string[] = [];
      Object.assign(target, {
        dispatchEvent: (event: FakeKeyboardEvent) => { seen.push(`${event.type}:${event.init.key}`); return !(prevent && event.type === "keydown"); },
        click: () => { seen.push("click"); },
      });
      const document = { activeElement: target, body: target };
      new Function("document", "KeyboardEvent", `return ${domPressScript("Enter")};`)(document, FakeKeyboardEvent);
      return seen;
    };
    expect(run({ tagName: "BUTTON" })).toEqual(["keydown:Enter", "click", "keyup:Enter"]);
    expect(run({ tagName: "A", hasAttribute: () => true })).toEqual(["keydown:Enter", "click", "keyup:Enter"]);
    const submitted: string[] = [];
    expect(run({ tagName: "INPUT", type: "text", form: { requestSubmit: () => { submitted.push("submit"); } } })).toEqual(["keydown:Enter", "keyup:Enter"]);
    expect(submitted).toEqual(["submit"]);
    expect(run({ tagName: "BUTTON" }, true)).toEqual(["keydown:Enter", "keyup:Enter"]);
    expect(domPressScript("Control+a")).toContain('"ctrlKey":true');
  });

  test("type on a hidden tab falls back to the native value setter when insertText did not land", async () => {
    const dbg = mockDebugger(() => ({ result: { value: true } }));
    await runBrowserAction({ ...context(guardedCdp(dbg.target)), isVisible: () => false }, { kind: "type", ref: "e2", text: "hello", submit: false });
    expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Input.insertText", "Runtime.evaluate"]);
    expect(String(dbg.calls[2]!.params!.expression)).toContain("Object.getOwnPropertyDescriptor(proto, 'value')");

    class FakeInput { declare value: string; isContentEditable = false; events: string[] = []; dispatchEvent(event: { type: string }) { this.events.push(event.type); return true; } }
    Object.defineProperty(FakeInput.prototype, "value", {
      configurable: true,
      get(this: { _v?: string }) { return this._v ?? ""; },
      set(this: { _v?: string; setterHits?: number }, v: string) { this._v = v; this.setterHits = (this.setterHits ?? 0) + 1; },
    });
    class FakeTextArea {}
    class FakeEvent { constructor(readonly type: string, readonly init: unknown) {} }
    const fallback = new Function("el", "HTMLInputElement", "HTMLTextAreaElement", "Event", domTypeFallbackBody("hello"));
    const stale = new FakeInput() as FakeInput & { setterHits?: number };
    expect(fallback(stale, FakeInput, FakeTextArea, FakeEvent)).toBe(true);
    expect(stale.value).toBe("hello");
    expect(stale.setterHits).toBe(1);
    expect(stale.events).toEqual(["input", "change"]);
    const landed = new FakeInput();
    landed.value = "hello";
    expect(fallback(landed, FakeInput, FakeTextArea, FakeEvent)).toBe(false);
    expect(landed.events).toEqual([]);
  });

  test("hover moves the mouse without pressing; hidden tabs hover via DOM pointer events", async () => {
    const dbg = mockDebugger(() => ({ result: { value: { x: 12, y: 34 } } }));
    await runBrowserAction(context(guardedCdp(dbg.target)), { kind: "hover", ref: "e3" });
    expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Input.dispatchMouseEvent"]);
    expect(dbg.calls[1]!.params).toEqual({ x: 12, y: 34, type: "mouseMoved", button: "none", buttons: 0 });

    const hidden = mockDebugger(() => ({ result: { value: { x: 12, y: 34 } } }));
    await runBrowserAction({ ...context(guardedCdp(hidden.target)), isVisible: () => false }, { kind: "hover", ref: "e3" });
    expect(hidden.calls.map((call) => call.method)).toEqual(["Runtime.evaluate"]);
    const expression = String(hidden.calls[0]!.params!.expression);
    expect(expression).toContain("pointerover");
    expect(expression).toContain("mouseenter");
    expect(expression).not.toContain("el.click()");
  });

  test("dialog answers through Page.handleJavaScriptDialog and explains when none is open", async () => {
    const dbg = mockDebugger(() => ({}));
    await runBrowserAction(context(guardedCdp(dbg.target)), { kind: "dialog", accept: true, promptText: "Ada" });
    expect(dbg.calls).toEqual([{ method: "Page.handleJavaScriptDialog", params: { accept: true, promptText: "Ada" } }]);
    const none = mockDebugger(() => { throw new Error("No dialog is showing"); });
    await expect(runBrowserAction(context(guardedCdp(none.target)), { kind: "dialog", accept: false }))
      .rejects.toThrow("No JavaScript dialog is open on this tab (No dialog is showing)");
  });

  test("select runs the in-page select script on visible and hidden tabs without CDP input", async () => {
    for (const isVisible of [() => true, () => false]) {
      const dbg = mockDebugger(() => ({ result: { value: { value: "canceled", label: "Canceled" } } }));
      await runBrowserAction({ ...context(guardedCdp(dbg.target)), isVisible }, { kind: "select", ref: "e7", value: "Canceled" });
      expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate"]);
      const expression = String(dbg.calls[0]!.params!.expression);
      expect(expression).toContain('"e7"');
      expect(expression).toContain("HTMLSelectElement");
      expect(expression).toContain('"Canceled"');
    }
  });

  describe("in-page select script", () => {
    class FakeEvent { constructor(readonly type: string, readonly init: { bubbles?: boolean }) {} }
    class FakeSelect {
      disabled = false;
      events: { type: string; bubbles?: boolean }[] = [];
      setterHits = 0;
      focused = false;
      _v = "";
      constructor(readonly options: { value: string; textContent: string; label: string; disabled: boolean; selected: boolean }[]) {}
      scrollIntoView() {}
      focus() { this.focused = true; }
      dispatchEvent(event: FakeEvent) { this.events.push({ type: event.type, bubbles: event.init.bubbles }); return true; }
    }
    Object.defineProperty(FakeSelect.prototype, "value", {
      configurable: true,
      get(this: FakeSelect) { return this._v; },
      set(this: FakeSelect, v: string) { this._v = v; this.setterHits++; for (const o of this.options) o.selected = o.value === v; },
    });
    const statusSelect = () => new FakeSelect([
      { value: "", textContent: "Choose…", label: "Choose…", disabled: true, selected: true },
      { value: "open", textContent: " Open ", label: "Open", disabled: false, selected: false },
      { value: "pickup_bag_scan", textContent: "Pickup Bag Scan", label: "Pickup Bag Scan", disabled: false, selected: false },
      { value: "canceled", textContent: "Canceled", label: "Canceled", disabled: false, selected: false },
      { value: "archived", textContent: "Archived", label: "Archived", disabled: true, selected: false },
    ]);
    const select = (el: unknown, value: string) =>
      new Function("el", "HTMLSelectElement", "Event", domSelectBody(value))(el, FakeSelect, FakeEvent) as { value: string; label: string };
    const current = (el: FakeSelect & { value?: string }) => (el as unknown as { value: string }).value;

    test("matches by exact value and fires bubbling input + change through the native setter", () => {
      const el = statusSelect();
      expect(select(el, "pickup_bag_scan")).toEqual({ value: "pickup_bag_scan", label: "Pickup Bag Scan" });
      expect(current(el)).toBe("pickup_bag_scan");
      expect(el.setterHits).toBe(1);
      expect(el.focused).toBe(true);
      expect(el.options.find((o) => o.value === "pickup_bag_scan")!.selected).toBe(true);
      expect(el.events).toEqual([{ type: "input", bubbles: true }, { type: "change", bubbles: true }]);
    });

    test("matches by exact trimmed label, then case-insensitively (preserving lowercase 's' and collapsing whitespace)", () => {
      const el = statusSelect();
      el.options.push({ value: "in_progress", textContent: "In   Progress", label: "In   Progress", disabled: false, selected: false });
      expect(select(el, "Pickup Bag Scan").value).toBe("pickup_bag_scan");
      expect(select(el, "In Progress")).toEqual({ value: "in_progress", label: "In Progress" });
      expect(select(el, "  Open ").value).toBe("open");
      expect(select(el, "CANCELED").value).toBe("canceled");
      expect(select(el, "pickup bag scan").value).toBe("pickup_bag_scan");
    });

    test("a missing or disabled option lists the enabled options so the agent can retry", () => {
      const el = statusSelect();
      expect(() => select(el, "Cancelled")).toThrow(/No enabled option matches "Cancelled"\. Available options: "Open" \(value "open"\), "Pickup Bag Scan" \(value "pickup_bag_scan"\), "Canceled" \(value "canceled"\)\./);
      expect(() => select(el, "Archived")).toThrow("No enabled option matches");
      expect(() => select(el, "Archived")).not.toThrow(/"Archived" \(value/);
      expect(el.events).toEqual([]);
      expect(el.setterHits).toBe(0);
    });

    test("caps the listed options at 25", () => {
      const many = new FakeSelect(Array.from({ length: 30 }, (_, i) => ({ value: `v${i}`, textContent: `Zone ${i}`, label: `Zone ${i}`, disabled: false, selected: false })));
      expect(() => select(many, "Nowhere")).toThrow(/"Zone 24" \(value "v24"\), … \(\+5 more\)\.$/);
    });

    test("rejects non-select and disabled select elements", () => {
      expect(() => select({}, "Open")).toThrow("Element is not a select dropdown.");
      const el = statusSelect();
      el.disabled = true;
      expect(() => select(el, "Open")).toThrow("Select element is disabled.");
    });

    test("type on a <select> points the agent at the select action", () => {
      const prepare = new Function("el", "HTMLSelectElement", "HTMLInputElement", "HTMLTextAreaElement", "document", TYPE_PREPARE_BODY);
      expect(() => prepare(statusSelect(), FakeSelect, class {}, class {}, {}))
        .toThrow('Element is a <select> dropdown. Use action kind "select" instead of "type".');
    });
  });

  test("type on a visible tab never runs the DOM fallback", async () => {
    const dbg = mockDebugger(() => ({ result: {} }));
    await runBrowserAction({ ...context(guardedCdp(dbg.target)), isVisible: () => true }, { kind: "type", ref: "e2", text: "hi", submit: false });
    expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Input.insertText"]);
  });

  test("type inserts text and submits with Enter", async () => {
    const dbg = mockDebugger(() => ({ result: {} }));
    await runBrowserAction(context(guardedCdp(dbg.target)), { kind: "type", ref: "e2", text: "hello", submit: true });
    expect(dbg.calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent"]);
    expect(dbg.calls[1]!.params).toEqual({ text: "hello" });
    expect(dbg.calls[2]!.params).toMatchObject({ key: "Enter", type: "keyDown" });
  });

  test("navigate refuses non-web URLs and waits for load; history steps use navigation entries", async () => {
    const dbg = mockDebugger((method) => method === "Page.getNavigationHistory" ? { currentIndex: 1, entries: [{ id: 7 }, { id: 8 }] } : {});
    let loads = 0;
    const ctx = { ...context(guardedCdp(dbg.target)), waitForLoad: async () => { loads++; } };
    await runBrowserAction(ctx, { kind: "navigate", url: "https://example.com/" });
    await runBrowserAction(ctx, { kind: "go_back" });
    await expect(runBrowserAction(ctx, { kind: "go_forward" })).rejects.toThrow("No next page");
    await expect(runBrowserAction(ctx, { kind: "navigate", url: "file:///etc/passwd" } as BrowserAction)).rejects.toThrow();
    expect(dbg.calls.find((call) => call.method === "Page.navigate")?.params).toEqual({ url: "https://example.com/" });
    expect(dbg.calls.find((call) => call.method === "Page.navigateToHistoryEntry")?.params).toEqual({ entryId: 7 });
    expect(loads).toBe(2);
  });

  test("screenshot returns a CSS-size JPEG of what is scrolled into view", async () => {
    const dbg = mockDebugger((method) => method === "Page.getLayoutMetrics" ? {
      contentSize: { width: 1600 }, cssContentSize: { width: 800, height: 2000 },
      cssVisualViewport: { pageX: 0, pageY: 900, clientWidth: 800, clientHeight: 600, scale: 1, zoom: 1 },
    } : { data: "/9j/" });
    const result = await runBrowserAction(context(guardedCdp(dbg.target)), { kind: "screenshot", fullPage: false });
    expect(result.screenshot).toEqual({ mimeType: "image/jpeg", base64: "/9j/" });
    expect(dbg.calls.at(-1)).toMatchObject({
      method: "Page.captureScreenshot",
      params: { format: "jpeg", quality: 80, clip: { x: 0, y: 900, width: 800, height: 600, scale: 0.5 } },
    });
  });

  test("zero cookie or storage reads: the allowlist excludes them and the guard refuses them", async () => {
    for (const method of ALLOWED_CDP_METHODS) expect(method).not.toMatch(/cookie|storage|Network\.|IndexedDB|DOMStorage|CacheStorage/i);
    const dbg = mockDebugger();
    const send = guardedCdp(dbg.target);
    for (const method of ["Network.getCookies", "Network.getAllCookies", "Storage.getCookies", "Network.enable"]) {
      await expect(send(method)).rejects.toThrow("not permitted");
    }
    expect(dbg.calls).toEqual([]);
  });

  test("every action kind only ever sends allowlisted methods", async () => {
    const seen = new Set<string>();
    const dbg = mockDebugger((method) => {
      seen.add(method);
      if (method === "Runtime.evaluate") return { result: { value: true } };
      if (method === "Page.getNavigationHistory") return { currentIndex: 1, entries: [{ id: 1 }, { id: 2 }, { id: 3 }] };
      if (method === "Page.getLayoutMetrics") return { contentSize: { width: 800 }, cssContentSize: { width: 800, height: 2000 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } };
      if (method === "Page.captureScreenshot") return { data: "x" };
      return {};
    });
    const actions: BrowserAction[] = [
      { kind: "snapshot_aria", interestingOnly: true }, { kind: "type", ref: "e1", text: "", submit: false }, { kind: "press", key: "Control+a" },
      { kind: "select", ref: "e1", value: "Open" }, { kind: "scroll", direction: "down", amount: 500 }, { kind: "wait", text: "Done" }, { kind: "wait", ms: 50 },
      { kind: "go_back" }, { kind: "go_forward" }, { kind: "reload" }, { kind: "screenshot", fullPage: true },
      { kind: "hover", ref: "e1" }, { kind: "dialog", accept: true },
    ];
    for (const action of actions) await runBrowserAction(context(guardedCdp(dbg.target)), action);
    for (const method of seen) expect(ALLOWED_CDP_METHODS.has(method)).toBe(true);
  });
});

describe("BrowserManager agent actions on background tabs", () => {
  const manager = readFileSync(join(import.meta.dir, "../../electron/browser-manager.ts"), "utf8");

  test("new hidden tabs get a desktop-sized viewport (of the window hosting them) before they are ever shown", () => {
    const open = manager.slice(manager.indexOf("  openTab(input"), manager.indexOf("  closeTab("));
    expect(open).toContain("view.setVisible(false);");
    expect(open).toContain("const host = this.hostForGroup(input.appId);");
    expect(open).toContain("view.setBounds(this.initialTabBounds(host));");
    expect(manager).toContain("const FALLBACK_TAB_BOUNDS = { width: 1280, height: 800 }");
    const initial = manager.slice(manager.indexOf("  private initialTabBounds("), manager.indexOf("  closeTab("));
    expect(initial).toContain("const win = host.window;");
    expect(initial).toContain("win.getContentBounds()");
    expect(manager).toContain("host.lastStageBounds = rect;");
  });

  test("runAction keeps the tab unthrottled while acting and tells the runner whether the view is visible", () => {
    const run = manager.slice(manager.indexOf("  async runAction("), manager.indexOf("  private activate("));
    expect(run).toContain('typeof contents.setBackgroundThrottling === "function"');
    expect(run).toContain("contents.setBackgroundThrottling(false)");
    expect(run).toMatch(/finally \{[\s\S]*!contents\.isDestroyed\(\)\) contents\.setBackgroundThrottling\(true\)/);
    expect(run).toContain("tab.view.getVisible()");
    expect(run).toContain("runBrowserAction({ send, check, sleep, waitForLoad, isVisible }");
  });

  test("runAction drives tabs through the Playwright driver and falls back to the CDP runner only when it is unavailable", () => {
    const run = manager.slice(manager.indexOf("  async runAction("), manager.indexOf("  private activate("));
    expect(run).toContain("this.driver.runAction(request.tabId, request.action, { timeoutMs: remaining(), isVisible, check })");
    expect(run).toContain("if (!(error instanceof DriverUnavailableError)) throw error;");
    expect(run).toContain("if (this.playwrightUnavailable) return await legacy();");
    expect(run).toContain("error instanceof DialogPendingError && { dialog: error.dialog }");
    const open = manager.slice(manager.indexOf("  openTab(input"), manager.indexOf("  closeTab("));
    expect(open).toContain("this.driver.addTab({");
    const close = manager.slice(manager.indexOf("  closeTab("), manager.indexOf("  updateTab("));
    expect(close.indexOf("this.driver.removeTab(tabId)")).toBeLessThan(close.indexOf("contents.debugger.detach()"));
    expect(manager).toContain("void this.driver.dispose()");
  });
});

/* ------------------------------------------------------------------------ */
/* ChromeExtMessage bridge                                                   */
/* ------------------------------------------------------------------------ */

const tab = (tabId: number, patch: Partial<PodBrowserTab> = {}): PodBrowserTab => ({
  tabId, url: `https://site${tabId}.example/`, title: `Site ${tabId}`, pinned: false, active: tabId === 1, loading: false,
  canGoBack: false, canGoForward: false, paused: false, agentActive: false, ...patch,
});

function fakeHost(tabs: PodBrowserTab[]) {
  const calls: string[] = [];
  const host: BridgeHost & { tabsList: PodBrowserTab[] } = {
    tabsList: tabs,
    tabs: () => host.tabsList,
    runAction: async (request) => {
      calls.push(`run:${request.tabId}:${request.action.kind}`);
      return { requestId: request.id, ok: true, url: host.tabsList.find((item) => item.tabId === request.tabId)?.url, ariaSnapshot: "- main" };
    },
    setPaused: (tabId, paused) => {
      calls.push(`paused:${tabId}:${paused}`);
      host.tabsList = host.tabsList.map((item) => item.tabId === tabId ? { ...item, paused } : item);
    },
    stopAll: (reason) => { calls.push(`stop_all:${reason}`); },
  };
  return { host, calls };
}

class FakeSocket implements BridgeSocket {
  readyState = 0;
  sent: ChromeExtMessage[] = [];
  closed = false;
  onopen: BridgeSocket["onopen"] = null;
  onmessage: BridgeSocket["onmessage"] = null;
  onclose: BridgeSocket["onclose"] = null;
  onerror: BridgeSocket["onerror"] = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  types() { return this.sent.map((message) => message.type); }
}

function bridgeHarness(tabs: PodBrowserTab[]) {
  const { host, calls } = fakeHost(tabs);
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const bridge = new PodBridge({
    host, version: "9.9.9",
    createSocket: (url) => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
  });
  const frame = (message: ChromeExtMessage) => bridge.handle(JSON.stringify(message));
  return { bridge, host, calls, sockets, timers, frame };
}

const POD = newId("pod");
const actionRequest = (tabId: number, action: BrowserAction = { kind: "snapshot_aria", interestingOnly: true }): BrowserActionRequest =>
  ({ id: newId("browserAction"), tabId, action, timeoutMs: 15_000 });

describe("PodBridge (ChromeExtMessage)", () => {
  test("hello identifies Helm Desktop, then every native tab is delegated", async () => {
    const { bridge, sockets, frame } = bridgeHarness([tab(1), tab(2)]);
    bridge.connect("http://127.0.0.1:4242", "owner-token");
    const socket = sockets[0]!;
    expect(socket.url).toBe("ws://127.0.0.1:4242/ws/chrome-ext");
    socket.open();
    expect(socket.sent[0]).toMatchObject({ type: "hello", protocolVersion: 1, browser: BRIDGE_BROWSER, profileLabel: "Helm Desktop", token: "owner-token", extensionVersion: "9.9.9" });
    await frame({ type: "auth_ok", podId: POD, sessionId: "chs_1" });
    expect(bridge.status.state).toBe("connected");
    const delegated = socket.sent.filter((message) => message.type === "delegate_tab");
    expect(delegated.map((message) => message.type === "delegate_tab" && message.tab.tabId)).toEqual([1, 2]);
    expect(delegated[0]).toMatchObject({ tab: { delegated: true, windowId: 1, url: "https://site1.example/", active: true } });
  });

  test("answers ping and list_tabs, runs actions, and refuses paused tabs without touching them", async () => {
    const { bridge, sockets, frame, calls, host } = bridgeHarness([tab(1), tab(2, { paused: true })]);
    bridge.connect("http://127.0.0.1:4242", "t");
    sockets[0]!.open();
    await frame({ type: "auth_ok", podId: POD, sessionId: "s" });
    await frame({ type: "ping", nonce: "n1" });
    expect(sockets[0]!.sent.at(-1)).toEqual({ type: "pong", nonce: "n1" });
    await frame({ type: "list_tabs", requestId: "r1" });
    const list = sockets[0]!.sent.at(-1) as Extract<ChromeExtMessage, { type: "tabs" }>;
    expect(list.tabs.map((item) => [item.tabId, item.delegated])).toEqual([[1, true], [2, true]]);

    const ok = actionRequest(1);
    await frame({ type: "action", request: ok });
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: "action_result", result: { requestId: ok.id, ok: true, ariaSnapshot: "- main" } });
    const paused = actionRequest(2, { kind: "click", ref: "e1" });
    await frame({ type: "action", request: paused });
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: "action_result", result: { requestId: paused.id, ok: false, error: "Human takeover is active on this tab" } });
    expect(calls).toEqual(["run:1:snapshot_aria"]);
    expect(host.tabsList).toHaveLength(2);
  });

  test("human_takeover from helmd pauses the tab; owner pause/resume is mirrored back", async () => {
    const { bridge, sockets, frame, calls, host } = bridgeHarness([tab(1)]);
    bridge.connect("http://127.0.0.1:4242", "t");
    sockets[0]!.open();
    await frame({ type: "auth_ok", podId: POD, sessionId: "s" });
    await frame({ type: "human_takeover", tabId: 1, initiatedBy: "agent", reason: "captcha", active: true });
    expect(calls).toContain("paused:1:true");
    bridge.syncTabs();
    expect(sockets[0]!.types().filter((type) => type === "human_takeover")).toHaveLength(0);
    host.tabsList = [tab(1, { paused: false })];
    bridge.syncTabs();
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: "human_takeover", tabId: 1, initiatedBy: "human", active: false });
  });

  test("stop_all cancels, revokes every tab until the owner resumes it, and closed tabs are revoked", async () => {
    const { bridge, sockets, frame, calls, host } = bridgeHarness([tab(1), tab(2)]);
    bridge.connect("http://127.0.0.1:4242", "t");
    sockets[0]!.open();
    await frame({ type: "auth_ok", podId: POD, sessionId: "s" });
    await frame({ type: "stop_all", reason: "Emergency stop" });
    expect(calls).toContain("stop_all:Emergency stop");
    const before = sockets[0]!.sent.length;
    bridge.syncTabs();
    expect(sockets[0]!.sent.length).toBe(before);
    await frame({ type: "action", request: actionRequest(1) });
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: "action_result", result: { ok: false, error: "tab 1 is not delegated to Helm" } });
    bridge.restore(1);
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: "delegate_tab", tab: { tabId: 1 } });
    host.tabsList = [tab(1)];
    bridge.syncTabs();
    expect(sockets[0]!.types()).not.toContain("revoke_tab"); // tab 2 was never re-delegated, so nothing to revoke
    host.tabsList = [];
    bridge.syncTabs();
    expect(sockets[0]!.sent.at(-1)).toMatchObject({ type: "revoke_tab", tabId: 1 });
  });

  test("reconnects with backoff after a drop, but not after auth_failed", async () => {
    const { bridge, sockets, timers, frame } = bridgeHarness([tab(1)]);
    bridge.connect("http://127.0.0.1:4242", "t");
    sockets[0]!.open();
    sockets[0]!.drop();
    expect(bridge.status.state).toBe("disconnected");
    expect(timers).toHaveLength(1);
    timers[0]!.fn();
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    await frame({ type: "auth_failed", reason: "invalid pairing token" });
    sockets[1]!.drop(4004);
    expect(bridge.status).toMatchObject({ state: "auth_failed", error: "invalid pairing token" });
    expect(timers).toHaveLength(1);
    bridge.disconnect();
    expect(bridge.status.state).toBe("idle");
  });

  test("end to end against helmd's real ExtensionHub: auth, delegation, actions, takeover, stop_all", async () => {
    const hub = new ExtensionHub({ podId: POD, tokens: () => ["chrome-token", "owner-token"], logger: createLogger("silent"), keepaliveMs: 60_000 });
    const { host, calls } = fakeHost([tab(1), tab(2)]);
    let hubSide: HubSocket | undefined;
    let client: FakeSocket | undefined;
    const bridge = new PodBridge({
      host, version: "1.0.0",
      createSocket: (url) => {
        const socket = new (class extends FakeSocket {
          override send(data: string) { super.send(data); queueMicrotask(() => hub.message(hubSide!, data)); }
        })(url);
        client = socket;
        hubSide = {
          send: (data: string) => { queueMicrotask(() => socket.onmessage?.({ data })); },
          close: () => { queueMicrotask(() => socket.drop(1000)); },
        };
        hub.open(hubSide);
        return socket;
      },
      setTimer: () => 0, clearTimer: () => {},
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    bridge.connect("http://127.0.0.1:4242", "owner-token");
    client!.open();
    await settle();
    expect(bridge.status.state).toBe("connected");
    expect(hub.status()).toMatchObject({ connected: true, delegatedTabs: 2, sessions: [{ browser: "helm-electron", profileLabel: "Helm Desktop" }] });

    const result: BrowserActionResult = await hub.action({ tabId: 1, action: { kind: "snapshot_aria", interestingOnly: true }, timeoutMs: 1000 });
    expect(result).toMatchObject({ ok: true, ariaSnapshot: "- main" });
    expect(calls).toContain("run:1:snapshot_aria");

    hub.requestTakeover(2, "captcha");
    await settle();
    expect(host.tabsList.find((item) => item.tabId === 2)?.paused).toBe(true);
    await expect(hub.action({ tabId: 2, action: { kind: "reload" }, timeoutMs: 1000 })).rejects.toThrow("Human takeover");

    hub.stopAll("Emergency stop from Helm");
    await settle();
    expect(calls).toContain("stop_all:Emergency stop from Helm");
    expect(hub.tabs()).toHaveLength(0);
    expect(await hub.refreshTabs(200)).toHaveLength(0);
    bridge.disconnect();
    hub.shutdown();
  });

  test("a wrong token is rejected by the hub and the bridge stops retrying", async () => {
    const hub = new ExtensionHub({ podId: POD, tokens: () => ["chrome-token"], logger: createLogger("silent") });
    const { host } = fakeHost([tab(1)]);
    let timers = 0;
    let client: FakeSocket | undefined;
    const bridge = new PodBridge({
      host, version: "1.0.0", setTimer: () => { timers++; return 0; }, clearTimer: () => {},
      createSocket: (url) => {
        const socket = new (class extends FakeSocket {
          override send(data: string) { super.send(data); queueMicrotask(() => hub.message(side, data)); }
        })(url);
        const side: HubSocket = { send: (data) => queueMicrotask(() => socket.onmessage?.({ data })), close: (code) => queueMicrotask(() => socket.drop(code)) };
        hub.open(side);
        client = socket;
        return socket;
      },
    });
    bridge.connect("http://127.0.0.1:4242", "nope");
    client!.open();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(bridge.status).toMatchObject({ state: "auth_failed", error: "invalid pairing token" });
    expect(timers).toBe(0);
    hub.shutdown();
  });
});

/* ------------------------------------------------------------------------ */
/* pods.json                                                                 */
/* ------------------------------------------------------------------------ */

describe("electron/pods", () => {
  test("merges mesh-peers.json and the mesh token into pods.json", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "pods.json"), JSON.stringify({ version: 1, mode: "pinned", pinnedUrl: "http://100.1.1.1:4242",
      pods: [{ name: "", baseUrl: "http://100.1.1.1:4242/", token: "own" }] }));
    writeFileSync(join(dir, "mesh-peers.json"), JSON.stringify({ peers: [
      { url: "http://100.1.1.1:4242", podId: "pod_a", podName: "Studio" },
      { url: "http://100.2.2.2:4242/", podId: "pod_b", podName: "Laptop" },
      { url: "ftp://nope", podId: "pod_c" },
    ] }));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ meshToken: "mesh-123", ownerToken: "owner-456" }));
    const config = readConfig(dir) as { mode: string; meshToken: string; pods: Record<string, unknown>[] };
    expect(config.mode).toBe("pinned");
    expect(config.meshToken).toBe("mesh-123");
    expect(config.pods).toEqual([
      { name: "Studio", baseUrl: "http://100.1.1.1:4242/", token: "own", podId: "pod_a" },
      { podId: "pod_b", name: "Laptop", baseUrl: "http://100.2.2.2:4242" },
    ]);
    expect(readOwnerToken(dir)).toBe("owner-456");
  });

  test("missing / corrupt files read as the empty default", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "pods.json"), "{nope");
    expect(readConfig(dir)).toEqual({ version: 1, mode: "auto", pods: [] });
    expect(readOwnerToken(dir)).toBeUndefined();
  });

  test("writes atomically with 0600 permissions and rejects invalid configs", () => {
    const dir = join(tempDir(), "nested", ".helm");
    writeConfig(dir, JSON.stringify({ version: 1, mode: "auto", pods: [{ name: "A", baseUrl: "http://a:4242" }] }));
    const path = join(dir, "pods.json");
    expect(JSON.parse(readFileSync(path, "utf8")).pods[0].name).toBe("A");
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(() => writeConfig(dir, "{\"pods\":3}")).toThrow("expected an object with a pods array");
    expect(() => writeConfig(dir, "not json")).toThrow("Invalid pod config");
  });

  test("HELM_DATA_DIR wins over ~/.helm", () => {
    expect(dataDir({ HELM_DATA_DIR: "/data/helm", HOME: "/home/x" })).toBe("/data/helm");
    expect(dataDir({ HOME: "/home/x" })).toBe(join("/home/x", ".helm"));
    expect(dataDir({})).toBeUndefined();
  });
});

/* ------------------------------------------------------------------------ */
/* helmd sidecar                                                             */
/* ------------------------------------------------------------------------ */

describe("electron/sidecar", () => {
  test("recognizes a helmd /health response", () => {
    expect(isHelmHealthResponse(200, JSON.stringify({ ok: true, service: "helmd", podId: "pod_1" }))).toBe(true);
    expect(isHelmHealthResponse(503, JSON.stringify({ service: "helmd" }))).toBe(false);
    expect(isHelmHealthResponse(200, JSON.stringify({ service: "other" }))).toBe(false);
    expect(isHelmHealthResponse(200, "<html>")).toBe(false);
  });

  test("probes a live helmd and fails fast when nothing listens", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true, service: "helmd" }) });
    try {
      expect(await probeLocalHealth(server.port!)).toBe(true);
    } finally {
      server.stop(true);
    }
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ service: "nginx" }) });
    const port = other.port!;
    try {
      expect(await probeLocalHealth(port)).toBe(false);
    } finally {
      other.stop(true);
    }
    expect(await probeLocalHealth(port, 300)).toBe(false);
  });

  test("resolves the bundled binary, then ~/.local/bin, then PATH", () => {
    const resources = tempDir();
    const home = tempDir();
    const pathDir = tempDir();
    const exec = (path: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "#!/bin/sh\nexit 0\n"); chmodSync(path, 0o755); };
    expect(firstExecutable(bundledCandidates(resources, undefined, "helmd"))).toBeUndefined();
    exec(join(pathDir, "helmd"));
    const fallbacks = fallbackCandidates(home, pathDir, "helmd");
    expect(firstExecutable(fallbacks)).toBe(join(pathDir, "helmd"));
    exec(join(home, ".local", "bin", "helmd"));
    expect(firstExecutable(fallbacks)).toBe(join(home, ".local", "bin", "helmd"));
    exec(join(resources, "bin", "helmd"));
    expect(firstExecutable(bundledCandidates(resources, "/nowhere", "helmd"))).toBe(join(resources, "bin", "helmd"));
    if (process.platform !== "win32") {
      writeFileSync(join(pathDir, "plain"), "data");
      expect(firstExecutable([join(pathDir, "plain")])).toBeUndefined();
    }
  });

  test("enriches a Finder/Dock-stripped PATH for helmd with Homebrew and user tool dirs", () => {
    const path = sidecarPath("/usr/bin:/bin:/usr/sbin:/sbin", "/Users/t", "darwin").split(":");
    expect(path.slice(0, 4)).toEqual(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
    for (const dir of ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/Users/t/.local/bin", "/Users/t/.bun/bin", "/Users/t/.volta/bin", "/Users/t/.mise/shims", "/Users/t/.asdf/shims"]) {
      expect(path).toContain(dir);
    }
    expect(new Set(path).size).toBe(path.length);
    expect(sidecarPath("/opt/homebrew/bin:/custom", undefined, "darwin").split(":").slice(0, 2)).toEqual(["/opt/homebrew/bin", "/custom"]);
    expect(sidecarPath(undefined, undefined, "linux").split(":")).not.toContain("");
    expect(sidecarPath("C:\\Windows", "C:\\Users\\t", "win32")).toBe("C:\\Windows");
    expect(sidecarEnv(4242, { PATH: "/usr/bin", HOME: "/Users/t" }, "darwin")).toMatchObject({ HELM_PORT: "4242", HELM_HOST: "auto", PATH: expect.stringContaining("/opt/homebrew/bin") });
    expect(sidecarEnv(4242, { Path: "C:\\Windows" }, "win32")).toEqual({ Path: "C:\\Windows", HELM_PORT: "4242", HELM_HOST: "auto" });
  });

  test("reuses an external helmd and never stops it", async () => {
    let spawned = 0;
    const sidecar = new Sidecar({ port: 1, probe: async () => true, findBinary: () => { spawned++; return "/opt/helmd"; } });
    expect(await sidecar.ensure()).toMatchObject({ running: true, managed: false, bundled: true, url: "http://127.0.0.1:1" });
    expect(await sidecar.stop()).toMatchObject({ running: true, managed: false });
    await sidecar.shutdownManaged();
    expect(spawned).toBeGreaterThan(0); // only looked up, never started
  });

  test("reports a missing binary instead of spawning", async () => {
    const sidecar = new Sidecar({ port: 1, probe: async () => false, findBinary: () => undefined });
    expect(await sidecar.ensure()).toEqual({ bundled: false, running: false, managed: false, url: "http://127.0.0.1:1", error: "Bundled helmd binary not found." });
  });

  test("starts the managed child, waits for health, and stops only it", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const binary = join(dir, "helmd");
    writeFileSync(binary, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(binary, 0o755);
    let healthy = false;
    const previous = process.env.HELM_DATA_DIR;
    process.env.HELM_DATA_DIR = dir;
    try {
      const sidecar = new Sidecar({ port: 1, findBinary: () => binary, probe: async () => healthy, startTimeoutMs: 2000 });
      setTimeout(() => { healthy = true; }, 150);
      const started = await sidecar.ensure();
      expect(started).toMatchObject({ running: true, managed: true, binaryPath: binary });
      expect(typeof started.pid).toBe("number");
      healthy = false;
      const stopped = await sidecar.stop();
      expect(stopped).toMatchObject({ running: false, managed: false });
      expect(() => process.kill(started.pid!, 0)).toThrow();
    } finally {
      if (previous === undefined) delete process.env.HELM_DATA_DIR; else process.env.HELM_DATA_DIR = previous;
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Updater + packaging                                                       */
/* ------------------------------------------------------------------------ */

describe("electron/updater", () => {
  test("installer names match release-client's desktop asset suffixes", () => {
    expect(assetNames("1.2.3", "darwin", "arm64")).toEqual(["Helm_1.2.3_aarch64.dmg"]);
    expect(assetNames("1.2.3", "linux", "x64")).toEqual(["Helm_1.2.3_amd64.AppImage"]);
    expect(assetNames("1.2.3", "win32", "x64")).toEqual(["Helm_1.2.3_x64-setup.exe"]);
    expect(assetNames("1.2.3", "freebsd", "x64")).toEqual([]);
  });

  test("electron-builder emits exactly those artifact names", () => {
    const yml = readFileSync(join(import.meta.dir, "../../electron-builder.yml"), "utf8");
    for (const name of ["Helm_${version}_aarch64.${ext}", "Helm_${version}_amd64.${ext}", "Helm_${version}_x64-setup.${ext}"]) expect(yml).toContain(name);
  });

  test("installers ship the helmd folder without source maps", () => {
    const yml = readFileSync(join(import.meta.dir, "../../electron-builder.yml"), "utf8");
    const { extraResources } = Bun.YAML.parse(yml) as { extraResources: { from: string; filter: string[] }[] };
    expect(extraResources.find(({ from }) => from === "resources/bin")?.filter).toEqual(["**/*", "!**/*.map"]);
  });

  test("checksums: exactly one SHA-256 per asset", () => {
    const hash = "a".repeat(64);
    expect(checksumFor(`${hash}  *Helm.AppImage\r\n`, "Helm.AppImage")).toBe(hash);
    expect(() => checksumFor(`${hash}  other`, "Helm.AppImage")).toThrow("Missing");
    expect(() => checksumFor(`${hash}  Helm.AppImage\n${hash}  *Helm.AppImage`, "Helm.AppImage")).toThrow("Duplicate");
  });

  test("release URLs bind to github.com, the tag, and the asset", () => {
    expect(githubReleasePath("https://github.com/Owner/repo/releases/download/v1.2.3/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toEqual(["owner", "repo"]);
    expect(() => githubReleasePath("https://github.com.example/o/r/releases/download/v1.2.3/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toThrow();
    expect(() => githubReleasePath("https://github.com/o/r/releases/download/v1.2.2/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toThrow();
    expect(() => githubReleasePath("http://github.com/o/r/releases/download/v1.2.3/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toThrow();
  });

  test("dev builds never self-update; an AppImage install can", () => {
    expect(installation({ isPackaged: false, execPath: "/x" })).toBeUndefined();
    const dir = tempDir();
    const appImage = join(dir, "Helm.AppImage");
    writeFileSync(appImage, "x");
    expect(installation({ isPackaged: true, execPath: "/tmp/.mount/helm" }, { APPIMAGE: appImage }, "linux")).toBeDefined();
    expect(installation({ isPackaged: true, execPath: "/Applications/Helm.app/Contents/MacOS/Helm" }, {}, "darwin")).toBe("/Applications/Helm.app");
    expect(installation({ isPackaged: true, execPath: "/Users/me/Downloads/Helm.app/Contents/MacOS/Helm" }, {}, "darwin")).toBeUndefined();
  });

  test("prepare:sidecar writes resources/bin/helmd for each target", () => {
    expect(sidecarPlan("linux-x64", "/app").outfile).toBe(join("/app", "resources", "bin", "helmd"));
    expect(sidecarPlan("windows-x64", "/app")).toMatchObject({ bunTarget: "bun-windows-x64", outfile: join("/app", "resources", "bin", "helmd.exe") });
    expect(resolveTarget("aarch64-apple-darwin")).toBe("darwin-arm64");
    expect(resolveTarget("plan9-x64")).toBeUndefined();
    expect(hostTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(hostTarget("win32", "x64")).toBe("windows-x64");
  });

  test("a staged Helm.app is only published when its signature verifies (unsigned dev builds pass)", () => {
    type Result = { status: number; stderr: string };
    const fake = (results: Record<string, Result>) => {
      const calls: string[] = [];
      const spawn = ((_program: string, args: string[]) => {
        calls.push(args.join(" "));
        return { pid: 0, output: [], stdout: "", signal: null, ...results[args[0]!]! };
      }) as unknown as Parameters<typeof verifyMacSignature>[1];
      return { calls, spawn };
    };
    const signed = { status: 0, stderr: "Signature=adhoc" };
    const good = fake({ "-dv": signed, "--verify": { status: 0, stderr: "" } });
    verifyMacSignature("/tmp/Helm.app", good.spawn);
    expect(good.calls).toEqual(["-dv /tmp/Helm.app", "--verify --deep --strict /tmp/Helm.app"]);
    const broken = fake({ "-dv": signed, "--verify": { status: 1, stderr: "a sealed resource is missing or invalid" } });
    expect(() => verifyMacSignature("/tmp/Helm.app", broken.spawn)).toThrow("a sealed resource is missing or invalid");
    const unsigned = fake({ "-dv": { status: 1, stderr: "/tmp/Helm.app: code object is not signed at all" } });
    verifyMacSignature("/tmp/Helm.app", unsigned.spawn);
    expect(unsigned.calls).toEqual(["-dv /tmp/Helm.app"]);
  });
});
