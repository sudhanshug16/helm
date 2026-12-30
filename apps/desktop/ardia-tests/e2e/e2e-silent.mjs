// What the desktop is asked to show when a site raises a notification, and whether it may make a sound.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ardia, HELM, named, page, seed, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), part = process.argv[2] ?? "with";
await until("Ardia", app.tabs, 15000); await sleep(1500);
const SLACK = "https://app.slack.com/", MAIL = "https://mail.example/";
const shown = () => readFileSync(`${app.dir}/notify.log`, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const open = async (url) => { const { tab } = await app.call("new_tab", { url }); await app.call("activate_tab", { tab }); await until("its page", () => page(app, tab, `!!window.first && location.href === ${JSON.stringify(url)}`)); return tab; };
let turn = 0;
/** Raises one and returns how the desktop got it. */
const raise = async (tab, how) => { const title = `${how} ${++turn} ${Date.now()}`;
  await page(app, tab, { page: `window.n = new Notification("${title}", { body: "words", tag: "t" }); 0`, registration: `navigator.serviceWorker.ready.then((r) => r.showNotification("${title}", { body: "words", vibrate: [1] })).then(() => 0)`,
    worker: `navigator.serviceWorker.ready.then((r) => { r.active.postMessage("${title}"); return 0; })` }[how]);
  return (await until(title, () => shown().find((item) => item.title === title))).silent; };
const both = async (tab) => [await raise(tab, "page"), await raise(tab, "registration")];

if (part === "before") {
  for (const url of [SLACK, MAIL]) await app.call("sites.set", { origin: url.slice(0, -1), type: "notifications", value: "allow" });
  await suite([["without the plugin Slack's notifications make the system's sound", async () => { const tab = await open(SLACK); assert.deepEqual(await both(tab), [false, false]); await sleep(1500); }]]);
} else if (part === "after") await suite([["the choices are still there after a restart", async () => {
  assert.deepEqual(await both(await open(SLACK)), [false, false]); assert.deepEqual(await both(await open(MAIL)), [true, true]);
}]]);
else await suite([
  ["Slack is silent as soon as the plugin runs, also in a tab from before", async () => {
    const old = (await app.tabs()).find((tab) => tab.url === SLACK); assert.ok(old, "the tab came back"); await app.call("activate_tab", { tab: old.id });
    // The first page after Ardia starts can take many seconds.
    await until("its page", () => page(app, old.id, `!!window.first && location.href === ${JSON.stringify(SLACK)}`), 30000); await sleep(1500);
    assert.deepEqual(await both(old.id), [true, true]); assert.deepEqual(await both(await open(SLACK)), [true, true]);
  }],
  ["everything else about a notification is as before", async () => {
    const tab = await open(SLACK);
    const got = JSON.parse(await page(app, tab, `(async () => { const seen = []; const n = new Notification("click me", { body: "words", tag: "x", data: { a: 1 }, requireInteraction: true });
      for (const type of ["show", "click", "close"]) n.addEventListener(type, () => seen.push(type)); n.onclick = () => seen.push("onclick");
      class Own extends Notification {} const own = new Own("own"); await new Promise((done) => setTimeout(done, 1500)); n.close(); await new Promise((done) => setTimeout(done, 400));
      let empty; try { new Notification(); } catch (error) { empty = error.name; }
      return JSON.stringify({ is: [n instanceof Notification, own instanceof Own && own instanceof Notification], has: [n.title, n.body, n.tag, n.data, n.requireInteraction], seen, permission: Notification.permission, asked: await Notification.requestPermission(), empty, name: Notification.name, max: typeof Notification.maxActions }); })()`));
    assert.deepEqual(got, { is: [true, true], has: ["click me", "words", "x", { a: 1 }, true], seen: ["show", "click", "onclick", "close"], permission: "granted", asked: "granted", empty: "TypeError", name: "Notification", max: "number" });
    assert.ok(shown().some((item) => item.closed));
    // As Ardia does on a Mac, and as a site may: another Notification put in its place later.
    await page(app, tab, "{ const Was = window.Notification, show = ServiceWorkerRegistration.prototype.showNotification; window.Notification = class extends Was {}; ServiceWorkerRegistration.prototype.showNotification = function (...args) { return show.apply(this, args); }; } 0");
    assert.deepEqual(await both(tab), [true, true]);
  }],
  ["one from inside a service worker keeps its sound: no script reaches there", async () => { assert.equal(await raise(await open(SLACK), "worker"), false); }],
  ["other sites keep theirs, and have nothing of ours in the page", async () => {
    const tab = await open(MAIL); assert.deepEqual(await both(tab), [false, false]); assert.equal(await page(app, tab, "!!window[Symbol.for('helm.silent')]"), false);
  }],
  ["the commands switch the site on screen at once, without a reload", async () => {
    const mail = await open(MAIL); await page(app, mail, "window.same = 1"); await app.command("helm.silence"); await until("silent", async () => (await both(mail)).every(Boolean)); app.shot(`${app.dir}/silent.png`);
    const slack = await open(SLACK); await page(app, slack, "window.same = 1"); await app.command("helm.sound"); await until("with sound", async () => (await both(slack)).every((silent) => !silent));
    assert.deepEqual(await both(mail), [true, true]); for (const tab of [mail, slack]) assert.equal(await page(app, tab, "window.same"), 1);
    // A page of theirs that loads later is told once it has loaded.
    for (const [url, silent] of [[MAIL, true], [SLACK, false]]) { const tab = await open(url); await sleep(700); assert.deepEqual(await both(tab), [silent, silent]); }
  }],
  ["Helm's open pages still talk to the plugin after that", async () => {
    const chat = (await app.tabs()).find((tab) => /#thread=/.test(tab.url)); await app.call("activate_tab", { tab: chat.id }); await sleep(1500); 
    const mail = await open(MAIL); await app.command("helm.sound"); await sleep(800); await app.command("helm.silence"); await sleep(1500); await app.call("activate_tab", { tab: chat.id });
    assert.equal(await page(app, chat.id, `new Promise((done) => { addEventListener("message", ({ data }) => { if (data?.helmTheme) done(data.helmTheme); }); postMessage("helm-theme?", location.origin); setTimeout(done, 3000, "no answer"); })`), "light"); await app.call("close_tab", { tab: mail });
  }],
]);
