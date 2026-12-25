import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserAction } from "@helm/protocol";
import {
  DialogPendingError, DriverUnavailableError, PlaywrightDesktopDriver, friendlyError, playwrightChord,
} from "../../electron/playwright-driver";
import { loadPlaywrightCore, playwrightCandidates } from "../../electron/playwright-loader";
import { CHROMIUM_LAUNCH_HOOK_MS, ChromiumPageDebugger, TestChromium, findChromium } from "./helpers/chromium-debugger";
import { expectRejection } from "./helpers/rejection";

setDefaultTimeout(30_000);

const stubDebugger = { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({}), on() {}, removeListener() {} };

/* ------------------------------------------------------------------------ */
/* Pure helpers                                                               */
/* ------------------------------------------------------------------------ */

describe("playwright driver helpers", () => {
  test("playwrightChord folds CDP modifier bits into a chord", () => {
    expect(playwrightChord("Enter")).toBe("Enter");
    expect(playwrightChord("a", 2)).toBe("Control+a");
    expect(playwrightChord("a", 2 | 8)).toBe("Control+Shift+a");
    expect(playwrightChord("Ctrl+a", 2)).toBe("Control+a");
    expect(playwrightChord("Meta+k", 4 | 1)).toBe("Meta+Alt+k");
    expect(playwrightChord("+")).toBe("+");
  });

  test("friendlyError trims API prefixes, stack frames and call logs", () => {
    expect(friendlyError(new Error("locator.evaluate: Error: Element is not a select dropdown.\n    at anonymous (eval)\n    at UtilityScript.evaluate")).message)
      .toBe("Element is not a select dropdown.");
    expect(friendlyError(new Error("locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for aria-ref=e2")).message)
      .toBe("Timeout 5000ms exceeded.");
  });

  test("loader prefers the vendored copy next to the bundle, then the workspace package", () => {
    expect(playwrightCandidates("/app")).toEqual(["/app/dist-electron/vendor/playwright-core", "playwright-core"]);
    const tried: string[] = [];
    const fake = { chromium: { connectOverCDP: () => {} } };
    const mod = loadPlaywrightCore((id) => { tried.push(id); if (id.includes("vendor")) throw new Error("Cannot find module"); return fake; }, ["/app/vendor/playwright-core", "playwright-core"]);
    expect(mod as unknown).toBe(fake);
    expect(tried).toEqual(["/app/vendor/playwright-core", "playwright-core"]);
    expect(() => loadPlaywrightCore(() => { throw new Error("nope"); }, ["a", "b"])).toThrow(/a: nope; b: nope/);
    expect(typeof loadPlaywrightCore().chromium.connectOverCDP).toBe("function");
  });

  test("a playwright-core that cannot load is reported as permanently unavailable", async () => {
    const driver = new PlaywrightDesktopDriver({ load: () => { throw new Error("missing"); } });
    driver.addTab({ tabId: 1, debugger: stubDebugger, url: () => "", title: () => "" });
    const error = await driver.runAction(1, { kind: "reload" }, { timeoutMs: 1000, isVisible: () => true, check() {} }).catch((e) => e);
    expect(error).toBeInstanceOf(DriverUnavailableError);
    expect(error.permanent).toBe(true);
    await driver.dispose();
  });

  test("unregistered tabs are refused", async () => {
    const driver = new PlaywrightDesktopDriver();
    await expect(driver.runAction(42, { kind: "reload" }, { timeoutMs: 1000, isVisible: () => true, check() {} })).rejects.toThrow(/not registered/);
    await driver.dispose();
  });
});

/* ------------------------------------------------------------------------ */
/* Real Chromium                                                              */
/* ------------------------------------------------------------------------ */

const executable = findChromium();

const PAGE = `<!doctype html><title>Driver page</title>
<style>#tip{display:none}#hov:hover+#tip{display:block}</style>
<button id="go" onclick="document.title='clicked:'+(window.clicks=(window.clicks||0)+1)">Go</button>
<button id="hov" onmouseenter="document.body.dataset.hovered='yes'">Hover me</button><span id="tip">Tooltip text</span>
<form onsubmit="event.preventDefault();document.body.dataset.submitted=document.getElementById('name').value">
  <input id="name" aria-label="Name">
</form>
<label>Status <select id="status" onchange="document.body.dataset.changed=this.value">
  <option value="a">Active</option><option value="c">Cancelled</option><option value="x" disabled>Archived</option>
</select></label>
<input id="keys" aria-label="Keys" onkeydown="document.body.dataset.key=(event.ctrlKey?'Control+':'')+event.key">
<button onclick="alert('Saved!')">Alert</button>
<button onclick="document.body.dataset.confirmed=String(confirm('Delete?'))">Confirm</button>
<button onclick="document.body.dataset.prompted=String(prompt('Your name?','Ada'))">Prompt</button>
<button onclick="setTimeout(()=>{const p=document.createElement('p');p.textContent='Loaded later';document.body.append(p)},200)">Later</button>
<div style="height:3000px"></div>
<iframe srcdoc="<button onclick=&quot;parent.document.body.dataset.framed='yes'&quot;>Frame button</button>"></iframe>`;

/** Pixel height from the JPEG's start-of-frame segment. */
function jpegHeight(base64: string) {
  const bytes = Buffer.from(base64, "base64");
  let at = 2;
  while (bytes[at + 1]! < 0xc0 || bytes[at + 1]! > 0xc2) at += 2 + bytes.readUInt16BE(at + 2);
  return bytes.readUInt16BE(at + 5);
}

describe.skipIf(!executable)("PlaywrightDesktopDriver on real Chromium", () => {
  let chrome: TestChromium;
  let server: Server;
  let origin: string;
  let driver: PlaywrightDesktopDriver;
  let dbg: ChromiumPageDebugger;
  let visible = true;

  beforeAll(async () => {
    chrome = await TestChromium.launch(executable!);
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/second" ? "<title>Second</title><h1>Second page</h1>" : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, CHROMIUM_LAUNCH_HOOK_MS);

  afterAll(async () => {
    await chrome?.close();
    server?.close();
  });

  beforeEach(async () => {
    visible = true;
    dbg = await chrome.newPage(`${origin}/`);
    for (let i = 0; i < 100; i++) {
      // Wait for the page to finish loading before handing it over.
      const ready = await fetch(`http://${new URL(dbg.wsUrl).host}/json/list`).then((r) => r.json()) as { id: string; title: string }[];
      if (ready.find((t) => t.id === dbg.targetId)?.title === "Driver page") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    driver = new PlaywrightDesktopDriver({ relayOptions: { chromeVersion: "140.0.0.0" } });
    driver.addTab({ tabId: 1, debugger: dbg, url: () => `${origin}/`, title: () => "Driver page" });
  });

  afterEach(async () => {
    await driver.dispose();
    dbg.close();
  });

  const opts = () => ({ timeoutMs: 8_000, isVisible: () => visible, check() {} });
  const run = (action: BrowserAction) => driver.runAction(1, action, opts());
  const js = async <T>(expression: string): Promise<T> => {
    const page = await driver.pageFor(1);
    return await page.evaluate<T>(expression);
  };
  const refOf = (snapshot: string, label: RegExp) => {
    const line = snapshot.split("\n").find((l) => label.test(l));
    const match = line && /\[ref=([a-z0-9]+)\]/.exec(line);
    if (!match) throw new Error(`no ref for ${label} in\n${snapshot}`);
    return match[1]!;
  };
  const snap = async () => (await run({ kind: "snapshot_aria", interestingOnly: true })).ariaSnapshot!;

  test("snapshot_aria uses Playwright's AI snapshot: refs, <select> options, iframes", async () => {
    const snapshot = await snap();
    expect(snapshot).toContain('button "Go" [ref=e');
    expect(snapshot).toMatch(/combobox "Status" \[ref=e\d+\]:\n\s+- option "Active" \[selected\]\n\s+- option "Cancelled"\n\s+- option "Archived" \[disabled\]/);
    expect(snapshot).toMatch(/button "Frame button" \[ref=f\d+e\d+\]/);
  });

  for (const mode of ["visible", "hidden"] as const) {
    describe(`${mode} tab`, () => {
      beforeEach(() => { visible = mode === "visible"; });

      test("click (top document and iframe)", async () => {
        const snapshot = await snap();
        await run({ kind: "click", ref: refOf(snapshot, /button "Go"/) });
        expect(await js<string>("document.title")).toBe("clicked:1");
        await run({ kind: "click", ref: refOf(snapshot, /button "Frame button"/) });
        expect(await js<string>("document.body.dataset.framed")).toBe("yes");
      });

      test("hover", async () => {
        await run({ kind: "hover", ref: refOf(await snap(), /button "Hover me"/) });
        expect(await js<string>("document.body.dataset.hovered")).toBe("yes");
      });

      test("type with submit, and a clear error on <select>", async () => {
        const snapshot = await snap();
        await run({ kind: "type", ref: refOf(snapshot, /textbox "Name"/), text: "Grace Hopper", submit: true });
        expect(await js<string>("document.getElementById('name').value")).toBe("Grace Hopper");
        expect(await js<string>("document.body.dataset.submitted")).toBe("Grace Hopper");
        await expectRejection(run({ kind: "type", ref: refOf(snapshot, /combobox "Status"/), text: "x", submit: false }), 'Use action kind "select"');
      });

      test("select by label (case-insensitive) and lists options on a miss", async () => {
        const ref = refOf(await snap(), /combobox "Status"/);
        await run({ kind: "select", ref, value: "cancelled" });
        expect(await js<string>("document.body.dataset.changed")).toBe("c");
        const started = Date.now();
        await expectRejection(run({ kind: "select", ref, value: "Canceled" }), 'No enabled option matches "Canceled". Available options: "Active" (value "a"), "Cancelled" (value "c").');
        // Fails fast instead of waiting out the 8s action timeout.
        expect(Date.now() - started).toBeLessThan(6_000);
      });

      test("press with and without a ref", async () => {
        const ref = refOf(await snap(), /textbox "Keys"/);
        await run({ kind: "press", key: "a", modifiers: 2, ref });
        expect(await js<string>("document.body.dataset.key")).toBe("Control+a");
        await run({ kind: "press", key: "b" });
        expect(await js<string>("document.body.dataset.key")).toBe("b");
      });

      test("screenshot (viewport and full page)", async () => {
        const shot = await run({ kind: "screenshot", fullPage: false });
        expect(shot.screenshot!.mimeType).toBe("image/jpeg");
        expect(Buffer.from(shot.screenshot!.base64, "base64").subarray(0, 3).toString("hex")).toBe("ffd8ff");
        const full = await run({ kind: "screenshot", fullPage: true });
        expect(jpegHeight(full.screenshot!.base64)).toBeGreaterThan(jpegHeight(shot.screenshot!.base64) * 2);
      });

      test("wait for text", async () => {
        await run({ kind: "click", ref: refOf(await snap(), /button "Later"/) });
        await run({ kind: "wait", text: "Loaded later", ms: 3_000 });
        await expectRejection(run({ kind: "wait", text: "Never shows up", ms: 300 }), "Timed out waiting for browser text");
      });

      test("dialogs are reported, block other actions, and are answered", async () => {
        const snapshot = await snap();
        const alerted = await run({ kind: "click", ref: refOf(snapshot, /button "Alert"/) });
        expect(alerted.dialog).toEqual({ type: "alert", message: "Saved!" });
        expect(driver.pendingDialog(1)).toEqual({ type: "alert", message: "Saved!" });
        const blocked = await run({ kind: "snapshot_aria", interestingOnly: true }).catch((e) => e);
        expect(blocked).toBeInstanceOf(DialogPendingError);
        expect(blocked.message).toContain('{ kind: "dialog", accept: true }');
        expect(blocked.dialog).toEqual({ type: "alert", message: "Saved!" });
        await run({ kind: "dialog", accept: true });
        expect(driver.pendingDialog(1)).toBeUndefined();

        expect((await run({ kind: "click", ref: refOf(snapshot, /button "Confirm"/) })).dialog).toEqual({ type: "confirm", message: "Delete?" });
        await run({ kind: "dialog", accept: false });
        expect(await js<string>("document.body.dataset.confirmed")).toBe("false");

        expect((await run({ kind: "click", ref: refOf(snapshot, /button "Prompt"/) })).dialog).toEqual({ type: "prompt", message: "Your name?", defaultValue: "Ada" });
        await run({ kind: "dialog", accept: true, promptText: "Grace" });
        expect(await js<string>("document.body.dataset.prompted")).toBe("Grace");

        await expectRejection(run({ kind: "dialog", accept: true }), "No JavaScript dialog is open");
      });
    });
  }

  test("stale refs fail fast with a fresh-snapshot hint", async () => {
    await snap();
    const started = Date.now();
    await expectRejection(run({ kind: "click", ref: "e999" }), "Unknown ref. Take a fresh ARIA snapshot.");
    await expectRejection(run({ kind: "click", ref: "bad\"ref" }), "Unknown ref");
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  test("scroll, navigate, go_back, go_forward, reload", async () => {
    await run({ kind: "scroll", direction: "down", amount: 400 });
    expect(await js<number>("window.scrollY")).toBe(400);
    await run({ kind: "navigate", url: `${origin}/second` });
    expect((await driver.pageFor(1)).url()).toBe(`${origin}/second`);
    await run({ kind: "go_back" });
    expect((await driver.pageFor(1)).url()).toBe(`${origin}/`);
    await run({ kind: "go_forward" });
    expect((await driver.pageFor(1)).url()).toBe(`${origin}/second`);
    await expectRejection(run({ kind: "go_forward" }), "No next page");
    await run({ kind: "reload" });
    expect(await js<string>("document.title")).toBe("Second");
    await expectRejection(run({ kind: "navigate", url: "https://user:pw@example.com/" }), "Only http(s) URLs");
  });

  test("lazy connect, reuse, reconnect after the connection drops, and dispose", async () => {
    expect(driver.connected).toBe(false);
    expect(driver.relay.running).toBe(false);
    await snap();
    expect(driver.connected).toBe(true);
    const page = await driver.pageFor(1);
    await snap();
    expect(await driver.pageFor(1)).toBe(page);

    // Drop the Playwright connection underneath the driver.
    await page.context().browser()!.close();
    for (let i = 0; i < 50 && driver.relay.clientCount; i++) await new Promise((r) => setTimeout(r, 20));
    expect(dbg.isAttached()).toBe(false);
    const snapshot = await snap();
    expect(snapshot).toContain('button "Go"');
    expect(driver.connected).toBe(true);
    expect(await driver.pageFor(1)).not.toBe(page);

    await driver.dispose();
    expect(driver.relay.running).toBe(false);
    expect(dbg.isAttached()).toBe(false);
    await expectRejection(run({ kind: "reload" }));
  });

  test("only tabs an agent acts on are exposed to Playwright", async () => {
    const other = await chrome.newPage(`${origin}/second`);
    try {
      driver.addTab({ tabId: 2, debugger: other, url: () => `${origin}/second`, title: () => "Second" });
      await snap();
      expect(driver.relay.isExposed(1)).toBe(true);
      expect(driver.relay.isExposed(2)).toBe(false);
      expect(other.isAttached()).toBe(false);
      expect((await driver.pageFor(1)).context().pages()).toHaveLength(1);
      const second = await driver.runAction(2, { kind: "snapshot_aria", interestingOnly: true }, opts());
      expect(second.ariaSnapshot).toContain('heading "Second page"');
      expect((await driver.pageFor(1)).context().pages()).toHaveLength(2);
      driver.removeTab(2);
      await expectRejection(driver.runAction(2, { kind: "reload" }, opts()), /not registered/);
    } finally {
      other.close();
    }
  });

  test("detachTab withdraws the tab and detaches its debugger; the next action re-attaches it", async () => {
    await snap();
    const page = await driver.pageFor(1);
    expect(dbg.isAttached()).toBe(true);
    driver.detachTab(1);
    expect(driver.relay.isExposed(1)).toBe(false);
    expect(driver.relay.hasTab(1)).toBe(true);
    expect(dbg.isAttached()).toBe(false);
    for (let i = 0; i < 50 && !page.isClosed(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(page.isClosed()).toBe(true);
    // Still connected; the tab comes back on the next action.
    expect(driver.connected).toBe(true);
    expect(await snap()).toContain('button "Go"');
    expect(driver.relay.isExposed(1)).toBe(true);
    expect(dbg.isAttached()).toBe(true);
    expect(await driver.pageFor(1)).not.toBe(page);
  });

  test("detachTab cuts a hung action loose instead of letting it run out its timeout", async () => {
    await snap();
    const started = Date.now();
    const hung = run({ kind: "wait", text: "Never shows up", ms: 8_000 }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 300));
    driver.detachTab(1);
    const error = await hung;
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(dbg.isAttached()).toBe(false);
    expect(await snap()).toContain('button "Go"');
  });

  test("detachAll disconnects Playwright and detaches every tab; the next action reconnects", async () => {
    await snap();
    expect(driver.connected).toBe(true);
    await driver.detachAll();
    expect(driver.connected).toBe(false);
    expect(driver.relay.exposedTabIds()).toEqual([]);
    for (let i = 0; i < 50 && driver.relay.clientCount; i++) await new Promise((r) => setTimeout(r, 20));
    expect(driver.relay.clientCount).toBe(0);
    expect(dbg.isAttached()).toBe(false);
    expect(await snap()).toContain('button "Go"');
    expect(driver.connected).toBe(true);
    expect(dbg.isAttached()).toBe(true);
  });

  test("idle auto-detach: never mid-action, and only after idleDisconnectMs with nothing running", async () => {
    await driver.dispose();
    driver = new PlaywrightDesktopDriver({ relayOptions: { chromeVersion: "140.0.0.0" }, idleDisconnectMs: 250 });
    driver.addTab({ tabId: 1, debugger: dbg, url: () => `${origin}/`, title: () => "Driver page" });
    await snap();
    // A long action outlives the idle window without being detached.
    const waiting = run({ kind: "wait", ms: 700 });
    await new Promise((r) => setTimeout(r, 500));
    expect(driver.activeActions).toBe(1);
    expect(driver.connected).toBe(true);
    expect(dbg.isAttached()).toBe(true);
    await waiting;
    expect(driver.activeActions).toBe(0);
    expect(driver.connected).toBe(true);
    for (let i = 0; i < 100 && (driver.connected || dbg.isAttached()); i++) await new Promise((r) => setTimeout(r, 20));
    expect(driver.connected).toBe(false);
    expect(dbg.isAttached()).toBe(false);
    expect(driver.relay.isExposed(1)).toBe(false);
    // Lazily reconnects and re-exposes.
    expect(await snap()).toContain('button "Go"');
    expect(driver.connected).toBe(true);
    expect(dbg.isAttached()).toBe(true);
  });

  describe("refs taken before an idle detach", () => {
    const ROWS = `<ul id="rows"><li>Ada <button onclick="this.closest('li').remove()">Delete</button></li><li>Bob <button onclick="this.closest('li').remove()">Delete</button></li></ul>`;
    const idle = async () => {
      for (let i = 0; i < 300 && (driver.connected || dbg.isAttached()); i++) await new Promise((r) => setTimeout(r, 20));
      expect(driver.connected).toBe(false);
    };
    beforeEach(async () => {
      await driver.dispose();
      driver = new PlaywrightDesktopDriver({ relayOptions: { chromeVersion: "140.0.0.0" }, idleDisconnectMs: 1_000 });
      driver.addTab({ tabId: 1, debugger: dbg, url: () => `${origin}/`, title: () => "Driver page" });
    });

    test("still work on an unchanged page, twice in a row, and after a field was filled", async () => {
      const before = await snap();
      await idle();
      await run({ kind: "type", ref: refOf(before, /textbox "Keys"/), text: "typed", submit: false });
      await idle();
      await run({ kind: "select", ref: refOf(before, /combobox "Status"/), value: "Cancelled" });
      expect(await js<string>("document.querySelector('#keys').value")).toBe("typed");
      expect(await js<string>("document.body.dataset.changed")).toBe("c");
    });

    test("are refused, never guessed, when look-alike elements moved", async () => {
      await js(`document.body.insertAdjacentHTML('afterbegin', ${JSON.stringify(ROWS)})`);
      const before = await snap();
      const first = refOf(before, /button "Delete"/);
      await js("document.querySelector('#rows').prepend(document.querySelector('#rows').lastElementChild)");
      await idle();
      await expectRejection(run({ kind: "click", ref: first }), "Unknown ref");
      const after = await snap();
      expect(after).toContain("Ada");
      expect(after).toContain("Bob");
    });
  });

  test("idleDisconnectMs: 0 keeps the connection", async () => {
    await driver.dispose();
    driver = new PlaywrightDesktopDriver({ relayOptions: { chromeVersion: "140.0.0.0" }, idleDisconnectMs: 0 });
    driver.addTab({ tabId: 1, debugger: dbg, url: () => `${origin}/`, title: () => "Driver page" });
    await snap();
    await new Promise((r) => setTimeout(r, 300));
    expect(driver.connected).toBe(true);
    expect(dbg.isAttached()).toBe(true);
  });
});
