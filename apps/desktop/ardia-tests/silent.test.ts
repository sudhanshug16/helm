// On a Mac Ardia puts its own Notification in the page's own world. Whichever of the two comes first, ours must be in effect.
import { expect, mock, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { LOUD_PAGE, SILENT_PAGE } from "../ardia-plugin/src/silent-page";
for (const [name, api] of Object.entries({ cdp: ["attach", "detach", "send"], chrome: ["notify"], scripts: ["registerScript"], storage: ["get", "set"], tabs: ["active", "closed", "list", "opened", "updated"] }))
  mock.module(`ardia/${name}`, () => Object.fromEntries(api.map((key) => [key, () => {}])));
const { siteOf } = await import("../ardia-plugin/src/silent");

/** HELM_ARDIA_SOURCE: a checkout of Ardia's own source. Without it only the stand-in runs. */
const SOURCE = join(process.env.HELM_ARDIA_SOURCE ?? "/nowhere", "crates/ardia-engine/src/page_script.js");
/** The part of Ardia's script that takes over notifications, from its source when that is on this computer. Not copied here. */
const real = () => { const all = readFileSync(SOURCE, "utf8"), from = all.indexOf("let pageNotification = null;"), line = "if (!installNotifications())";
  return `(() => { const { apply } = Reflect, frame = "f", handlers = {}, guard = (run) => run, absolute = (url) => url; const send = (kind, data) => window.got.push(data);
    const asNative = (native, call) => new Proxy(native, { apply: (target, self, args) => call(target, self, args) }); ${all.slice(from, all.indexOf("\n", all.indexOf(line)))} })();`; };
/** The same in small: takes what is there, and puts its own in its place. */
const small = `(() => { const Native = window.Notification; class Page { constructor(title, options = {}) { window.got.push({ title, silent: !!options.silent, body: options.body }); } static get permission() { return Native.permission; } }
  window.Notification = Page; const proto = window.ServiceWorkerRegistration.prototype; proto.showNotification = function (title, options = {}) { window.got.push({ title, silent: !!options.silent, body: options.body }); return Promise.resolve(); }; })();`;

function pageWith(...scripts: string[]) {
  const context = createContext({ EventTarget, Event, setTimeout, queueMicrotask });
  runInContext(`globalThis.window = globalThis; window.got = []; (() => {
    class Notification extends EventTarget { constructor(title, options = {}) { super(); got.push({ title, silent: !!options.silent, body: options.body, native: true }); } static get permission() { return "granted"; } static requestPermission() { return "asked"; } close() {} }
    class ServiceWorkerRegistration { get active() { return {}; } showNotification(title, options = {}) { got.push({ title, silent: !!options.silent, body: options.body, native: true }); return Promise.resolve(); } }
    Object.defineProperty(window, "Notification", { value: Notification, writable: true, configurable: true }); Object.defineProperty(window, "ServiceWorkerRegistration", { value: ServiceWorkerRegistration, writable: true, configurable: true }); })();`, context);
  for (const script of scripts) runInContext(script, context);
  return (code: string) => runInContext(code, context);
}
const RAISE = `got.length = 0; const n = new Notification("a", { body: "words" }); new ServiceWorkerRegistration().showNotification("b", { body: "words", silent: false });
  ({ got: got.map(({ title, silent, body }) => [title, silent, body]), is: n instanceof Notification, permission: Notification.permission })`;

for (const [name, theirs] of [["a small stand-in", () => small], ["Ardia's own script", real]] as const) test.skipIf(theirs === real && !existsSync(SOURCE))(`silent before and after ${name}`, () => {
  for (const order of [[SILENT_PAGE, theirs()], [theirs(), SILENT_PAGE]]) {
    const run = pageWith(...order), silent = [["a", true, "words"], ["b", true, "words"]];
    expect(run(`{ ${RAISE} }`)).toEqual({ got: silent, is: true, permission: "granted" });
    run(LOUD_PAGE); expect(run(`{ ${RAISE} }`).got.map((item: unknown[]) => item[1])).toEqual([false, false]);
    run(SILENT_PAGE); expect(run(`{ ${RAISE} }`).got).toEqual(silent);
    expect(run("got.some((item) => item.native)")).toBe(false);
  }
});

test("a site's own wrapper, put there later, is silent too, and one registration's own function stays with that one", () => {
  const run = pageWith(SILENT_PAGE);
  expect(run(`{ const Was = Notification; Notification = class extends Was {}; ${RAISE} }`).got[0][1]).toBe(true);
  expect(run(`{ const one = new ServiceWorkerRegistration(); one.showNotification = () => "mine"; [one.showNotification(), new ServiceWorkerRegistration().showNotification === one.showNotification] }`)).toEqual(["mine", false]);
});

test("a site's own function that copies the options, or takes more than two things, gets them all", () => {
  const run = pageWith(SILENT_PAGE);
  expect(run(`{ const Was = Notification; let third; window.Notification = function (title, options, more) { third = more; return new Was(title, { ...options }); }; got.length = 0; new Notification("a", { body: "words", tag: "t" }, "more"); [got[0].body, got[0].silent, third] }`)).toEqual(["words", true, "more"]);
});

test("options that a site keeps on a prototype, or leaves out, still get there", () => {
  const run = pageWith(SILENT_PAGE);
  expect(run(`got.length = 0; new Notification("a", Object.create({ body: "inherited" })); new Notification("b"); new Notification("c", null); got.map(({ silent, body }) => [silent, body])`)).toEqual([[true, "inherited"], [true, undefined], [true, undefined]]);
});

test("the script reads and sends nothing", () => expect(SILENT_PAGE).not.toMatch(/fetch|XMLHttp|postMessage|sendBeacon|WebSocket|ardiaPluginBridge|title|body|storage|cookie/i));

test("the site of an address", () => {
  expect(["https://app.slack.com/client/T1", "http://Mail.example:8080", "https://u:p@bank.example/x@y", "https://a.example?q=http://b.example/", "ardia://newtab", "", "file:///x", "https://mail.example./"].map(siteOf))
    .toEqual(["app.slack.com", "mail.example", "bank.example", "a.example", "", "", "", ""]);
});
