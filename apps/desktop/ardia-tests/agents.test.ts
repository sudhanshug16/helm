import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { LARGEST_PICTURE, checkAddress, isClipboardChord, runStep, type Page } from "../ardia-plugin/src/agent-actions";

const HELM = ["http://helm.localhost:4242", "http://127.0.0.1:4242"];
const metrics = (height = 800) => ({ contentSize: { width: 1200 }, cssContentSize: { width: 1200, height }, cssVisualViewport: { pageX: 0, pageY: 400, clientWidth: 1200, clientHeight: 800, scale: 1, zoom: 1 } });
function page(answer: (method: string, params: any) => unknown = () => ({}), picture: Page["picture"] = async () => "x") {
  const calls: [string, any][] = []; let clock = 0;
  const made: Page = { cdp: async (method, params = {}) => { calls.push([method, params]); return answer(method, params) ?? {}; }, undo: async (method, params = {}) => { calls.push([method, params]); return {}; }, picture, pause: async (ms) => { clock += ms; }, now: () => clock, allowed: (url) => checkAddress(url, HELM) };
  return { made, calls, names: () => calls.map(([method]) => method) };
}
const value = (result: unknown, at = "https://a.test/") => ({ result: { value: { at, value: result } } });

test("agents never reach Helm's own pages, by any name for this computer", () => {
  for (const url of ["http://helm.localhost:4242/app/", "http://127.0.0.1:4242/", "http://localhost:4242", "http://LOCALHOST:4242/x", "http://127.1.2.3:4242/", "http://[::1]:4242/", "http://[0:0:0:0:0:0:0:1]:4242/", "http://[0:0::1]:4242/", "http://0.0.0.0:4242/",
    "http://[::ffff:7f00:1]:4242/", "http://foo.localhost:4242/", "http://localhost.:4242/"]) expect(() => checkAddress(url, HELM)).toThrow("Helm's own pages");
  for (const url of ["file:///etc/passwd", "ardia://settings", "chrome://version", "javascript:alert(1)", "data:text/html,x", "https://user:pw@site.test/", "http://helm.localhost:4242@evil.test/", "", "http://",
    // A browser would first rewrite these, to this computer or to another page than the one checked.
    "http://2130706433:4242/", "http://0x7f000001:4242/", "http://0177.0.0.1:4242/", "http://127.1:4242/", "http://localhost:04242/", "http://%6cocalhost:4242/", "http://\uff4cocalhost:4242/", "http://127\u30020.0.1:4242/", "http://[::ffff:127.0.0.1]:4242/", "http://a.test\\@localhost:4242/", "http://local\thost:4242/", " http://localhost:4242/"]) expect(() => checkAddress(url, HELM)).toThrow("Only ordinary web pages");
  for (const url of ["https://mail.example.com/a?b=http://127.0.0.1:4242", "http://localhost:3000/", "https://4242.test:4242/", "http://127.0.0.1:42421/", "https://münchen.de/", "http://8.8.8.8/", "http://[2606:4700::1111]/"]) expect(() => checkAddress(url, HELM)).not.toThrow();
});

test("Helm is recognised whatever address it was set up with, and an unreadable one closes everything", () => {
  for (const [own, url] of [["https://pod.tail.ts.net", "https://pod.tail.ts.net/app/"], ["http://[::1]:4242", "http://localhost:4242/app/"], ["http://[::1]:4242", "http://[::1]:4242/app/"], ["http://127.1:4242", "https://a.test/"]]) expect(() => checkAddress(url!, [own!])).toThrow("Helm's own pages");
  expect(() => checkAddress("https://a.test/", ["https://pod.tail.ts.net"])).not.toThrow();
});

test("agents can't use the clipboard, however the keys are written", async () => {
  for (const [key, modifiers] of [["Control+v"], ["Ctrl+V"], ["Meta+c"], ["Control+Shift+v"], ["v", 2], ["X", 4], ["Shift+Insert"], ["Insert", 8], ["Control+Insert"], ["Shift+Delete"], ["Paste"]] as [string, number?][]) {
    expect(isClipboardChord(key, modifiers)).toBe(true);
    const one = page(() => value(undefined));
    await expect(runStep({ kind: "press", key, modifiers, ref: "e1" }, one.made)).rejects.toThrow("clipboard");
    expect(one.names()).not.toContain("Input.dispatchKeyEvent");
  }
  for (const [key, modifiers] of [["v"], ["Shift+v"], ["Control+a"], ["Delete"], ["Enter"], ["+"]] as [string, number?][]) expect(isClipboardChord(key, modifiers)).toBe(false);
});

test("navigating is checked before anything is sent, also through history", async () => {
  const direct = page();
  await expect(runStep({ kind: "navigate", url: "http://localhost:4242/app/" }, direct.made)).rejects.toThrow("Helm's own pages");
  expect(direct.calls).toEqual([]);
  const back = page((method) => method === "Page.getNavigationHistory" ? { currentIndex: 1, entries: [{ id: 5, url: "http://helm.localhost:4242/app/" }, { id: 6, url: "https://a.test" }] } : {});
  await expect(runStep({ kind: "go_back" }, back.made)).rejects.toThrow("Helm's own pages");
  expect(back.names()).toEqual(["Page.getNavigationHistory"]);
});

test("nothing is handed back from a page that moved to Helm meanwhile", async () => {
  const moved = page(() => value("- textbox", "http://127.0.0.1:4242/app/"));
  await expect(runStep({ kind: "snapshot_aria" }, moved.made)).rejects.toThrow("Helm's own pages");
  let looks = 0;
  const later = page((method) => method === "Page.getLayoutMetrics" ? metrics() : value(false, ++looks > 1 ? "http://localhost:4242/app/" : undefined));
  await expect(runStep({ kind: "screenshot" }, later.made)).rejects.toThrow("Helm's own pages");
});

test("a click moves, presses and lets go at the element's point", async () => {
  const one = page((_method, params) => params.expression?.includes("return point") ? value({ x: 5, y: 6 }) : value(undefined));
  await runStep({ kind: "click", ref: "e1" }, one.made);
  expect(one.calls.filter(([method]) => method === "Input.dispatchMouseEvent").map(([, params]) => [params.type, params.x, params.y])).toEqual([["mouseMoved", 5, 6], ["mousePressed", 5, 6], ["mouseReleased", 5, 6]]);
});

test("a refused field stops the step before any input", async () => {
  for (const step of [{ kind: "type", ref: "e1", text: "x" }, { kind: "click", ref: "e1" }, { kind: "press", key: "a" }]) {
    const one = page(() => ({ exceptionDetails: { text: "Uncaught", exception: { description: "Error: This element requires human takeover\n    at x" } } }));
    await expect(runStep(step, one.made)).rejects.toThrow(/^This element requires human takeover$/);
    expect(one.names()).toEqual(["Runtime.evaluate"]);
  }
});

test("a screenshot shrinks until it fits, and gives up with a reason", async () => {
  const asked: { quality: number; maxEdge: number }[] = [];
  const layout = (height?: number) => (method: string) => method === "Page.getLayoutMetrics" ? metrics(height) : value(false);
  const big = page(layout(), async (options) => { asked.push(options); return asked.length === 1 ? undefined : "x".repeat(asked.length < 4 ? LARGEST_PICTURE + 1 : 1000); });
  expect((await runStep({ kind: "screenshot" }, big.made)).screenshot!.base64.length).toBe(1000);
  expect(asked).toEqual([{ quality: 80, maxEdge: 1200 }, { quality: 55, maxEdge: 1200 }, { quality: 35, maxEdge: 1200 }, { quality: 35, maxEdge: 840 }]);
  await expect(runStep({ kind: "screenshot" }, page(layout(), async () => undefined).made)).rejects.toThrow("too detailed");
  const secret = page(() => value(true), async () => { throw new Error("taken"); });
  await expect(runStep({ kind: "screenshot" }, secret.made)).rejects.toThrow("human takeover");
});

test("a whole page is laid out tall and always put back", async () => {
  const layout = (method: string) => method === "Page.getLayoutMetrics" ? metrics(3000) : value(false);
  const whole = page(layout);
  await runStep({ kind: "screenshot", fullPage: true }, whole.made);
  expect(whole.calls.filter(([method]) => method.startsWith("Emulation."))).toEqual([["Emulation.setDeviceMetricsOverride", { width: 1200, height: 3000, deviceScaleFactor: 1, mobile: false }], ["Emulation.clearDeviceMetricsOverride", {}]]);
  const broken = page(layout, async () => { throw new Error("gone"); });
  await expect(runStep({ kind: "screenshot", fullPage: true }, broken.made)).rejects.toThrow("gone");
  expect(broken.names().at(-1)).toBe("Emulation.clearDeviceMetricsOverride");
});

test("waiting for text ends when it shows or the time is up", async () => {
  let looks = 0;
  await runStep({ kind: "wait", text: "Ready" }, page(() => value(++looks > 2)).made);
  expect(looks).toBe(3);
  await expect(runStep({ kind: "wait", text: "Never", ms: 500 }, page(() => value(false)).made)).rejects.toThrow("Timed out");
});

test("ordinary pages are fine, on this computer too; an address without a scheme or with a login is not", () => {
  for (const url of ["https://example.com/a", "http://localhost:3000/"]) expect(() => checkAddress(url, HELM)).not.toThrow();
  for (const url of ["about:blank", "chrome://settings", "https://user:pw@example.com"]) expect(() => checkAddress(url, HELM)).toThrow("Only ordinary web pages");
});

test("going back to a file is refused before the page moves", async () => {
  const file = page((method) => method === "Page.getNavigationHistory" ? { currentIndex: 1, entries: [{ id: 7, url: "file:///etc/passwd" }, { id: 8, url: "https://a.test/" }] } : {});
  await expect(runStep({ kind: "go_back" }, file.made)).rejects.toThrow("Only ordinary web pages");
  expect(file.names()).toEqual(["Page.getNavigationHistory"]);
});

test("answering a dialog when none is open says so", async () => {
  const none = page(() => { throw new Error("No dialog is showing"); });
  await expect(runStep({ kind: "dialog", accept: false }, none.made)).rejects.toThrow("No JavaScript dialog is open on this tab");
});

/** A page made of real elements, where the scripts of a step really run. */
function realPage(html: string) {
  const window = new Window({ url: "https://a.test/" }), { document } = window;
  document.body.innerHTML = html;
  (window.Element.prototype as any).getClientRects = () => [{}];
  const made = page((method, { expression }) => {
    if (method === "Page.getLayoutMetrics") return metrics();
    if (method !== "Runtime.evaluate") return {};
    // Only the element's own place on screen is made up.
    if (expression.includes("return point")) return value({ x: 5, y: 6 });
    try { return { result: { value: new Function("document", "location", "CSS", "HTMLSelectElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Event", `return ${expression}`)(document, window.location, { escape: (text: string) => text.replace(/[^\w-]/g, "\\$&") }, window.HTMLSelectElement, window.HTMLInputElement, window.HTMLTextAreaElement, window.Element, window.Event) } }; }
    catch (error) { return { exceptionDetails: { text: "Uncaught", exception: { description: String(error) } } }; }
  });
  return { ...made, document };
}
const SECRET_INPUTS = ['type="password"', 'type="PASSWORD"', 'type="text" autocomplete="current-password"', 'autocomplete="new-password"', 'autocomplete="one-time-code"', 'autocomplete="cc-number"', 'autocomplete="billing cc-csc"'].map((attributes) => `<input data-helm-ref="e1" ${attributes}>`);
const SECRET_SELECT = '<select data-helm-ref="e1" autocomplete="cc-exp-month"><option>1</option><option>2</option></select>';
const SECRET_FIELDS = [...SECRET_INPUTS, SECRET_SELECT, ...["one-time-code", "cc-number"].map((name) => `<textarea data-helm-ref="e1" autocomplete="${name}"></textarea>`)];

test("password, one-time-code, card and file fields and download links are the person's, and nothing is sent to them", async () => {
  for (const field of [...SECRET_FIELDS, '<input data-helm-ref="e1" type="file">', '<a data-helm-ref="e1" href="/x" download>Get</a>'])
    for (const step of [{ kind: "type", ref: "e1", text: "x" }, { kind: "click", ref: "e1" }, { kind: "hover", ref: "e1" }, { kind: "press", key: "a", ref: "e1" }]) {
      const one = realPage(field);
      await expect(runStep(step, one.made)).rejects.toThrow("This element requires human takeover");
      expect(one.names()).toEqual(["Runtime.evaluate"]);
    }
  const plain = realPage('<input data-helm-ref="e1" autocomplete="email">');
  await runStep({ kind: "type", ref: "e1", text: "me@a.test", submit: true }, plain.made);
  expect(plain.calls.find(([method]) => method === "Input.insertText")![1]).toEqual({ text: "me@a.test" });
});

test("a choice in a card field is the person's and stays as it is; any other choice is made", async () => {
  const card = realPage(SECRET_SELECT), choice = () => (card.document.querySelector("select") as any).value;
  await expect(runStep({ kind: "select", ref: "e1", value: "2" }, card.made)).rejects.toThrow("This element requires human takeover");
  expect(choice()).toBe("1");
  const plain = realPage(SECRET_SELECT.replace("cc-exp-month", "country"));
  await runStep({ kind: "select", ref: "e1", value: "2" }, plain.made);
  expect((plain.document.querySelector("select") as any).value).toBe("2");
});

test("no picture is taken of a page that shows a password, code or card field", async () => {
  for (const field of SECRET_FIELDS) await expect(runStep({ kind: "screenshot" }, realPage(`<form>${field}</form>`).made)).rejects.toThrow("This page requires human takeover");
  expect(await runStep({ kind: "screenshot" }, realPage('<input autocomplete="email">').made)).toMatchObject({ screenshot: { base64: "x" } });
});

test("an agent can't send DevTools commands or scripts of its own", async () => {
  for (const kind of ["cdp", "evaluate", "Network.getCookies", "upload"]) {
    const raw = page();
    await expect(runStep({ kind, method: "Network.getCookies", expression: "1" } as any, raw.made)).rejects.toThrow("is not supported in Ardia");
    expect(raw.calls).toEqual([]);
  }
  // What it writes stays text inside the page scripts.
  const escape = `x') + (globalThis.__ran = true) + ('"\\`;
  const one = realPage('<select data-helm-ref="e1"><option>A</option></select>');
  await expect(runStep({ kind: "click", ref: escape }, one.made)).rejects.toThrow();
  await expect(runStep({ kind: "select", ref: "e1", value: escape }, one.made)).rejects.toThrow("No enabled option");
  expect(new Set(one.names())).toEqual(new Set(["Runtime.evaluate"]));
  expect((globalThis as any).__ran).toBeUndefined();
});

test("hovering only moves the mouse", async () => {
  const one = realPage('<button data-helm-ref="e1">Go</button>');
  await runStep({ kind: "hover", ref: "e1" }, one.made);
  expect(one.calls.filter(([method]) => method.startsWith("Input."))).toEqual([["Input.dispatchMouseEvent", { x: 5, y: 6, type: "mouseMoved", button: "none", buttons: 0 }]]);
  await expect(runStep({ kind: "hover", ref: "e9" }, one.made)).rejects.toThrow("Unknown ref. Take a fresh ARIA snapshot.");
});

test("a key goes down and up like a real one, and submitting presses Enter", async () => {
  const keys = async (step: Parameters<typeof runStep>[0]) => { const one = page(() => value(undefined)); await runStep(step, one.made); return one.calls.filter(([method]) => method === "Input.dispatchKeyEvent").map(([, params]) => params); };
  const enter = [{ type: "keyDown", key: "Enter", text: "\r", windowsVirtualKeyCode: 13 }, { type: "keyUp", key: "Enter", windowsVirtualKeyCode: 13 }];
  expect(await keys({ kind: "press", key: "Enter" })).toMatchObject(enter);
  expect(await keys({ kind: "type", ref: "e1", text: "hi", submit: true })).toMatchObject(enter);
  expect(await keys({ kind: "press", key: "Backspace" })).toMatchObject([{ type: "rawKeyDown", windowsVirtualKeyCode: 8 }, { type: "keyUp" }]);
  expect(await keys({ kind: "press", key: "a", ref: "e1" })).toMatchObject([{ type: "keyDown", text: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, { type: "keyUp" }]);
  expect(await keys({ kind: "press", key: "Control+a" })).toMatchObject([{ type: "rawKeyDown", key: "a", modifiers: 2 }, { type: "keyUp", modifiers: 2 }]);
});
