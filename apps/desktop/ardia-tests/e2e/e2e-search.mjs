// Ctrl+P with a real keyboard: from a chat, a web page, the New Tab and the address bar; typing at once, choosing, Esc, and Print.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ardia, cache, named, page, rpc, seed, sleep, suite, until } from "./lib.mjs";
const slot = Number(process.env.SLOT ?? 0), app = ardia(process.env.NAME ?? named("d1")), DEBUG = `http://127.0.0.1:${47248 + 10 * slot}`, own = `${cache}/run/app${slot || ""}`;
const ids = await seed({ op: "ids" }), WEB = "http://127.0.0.1:4391", MARK = "zebracrossing";

let socket;
/** In the panel's page. */
async function panel(expression) {
  if (!socket) {
    const target = await until("the panel's page", async () => (await (await fetch(`${DEBUG}/json`)).json()).find((item) => item.url.includes("/dist/search.html")));
    socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise((done, bad) => { socket.onopen = done; socket.onerror = bad; });
  }
  return new Promise((done) => { socket.onmessage = (event) => done(JSON.parse(event.data).result.result.value); socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } })); });
}
const open = () => panel("document.hasFocus()"), typed = () => panel("document.querySelector('input').value"), text = () => panel("document.querySelector('.card').innerText");
const rows = () => panel("[...document.querySelectorAll('.row .title')].map((row) => row.textContent)"), chosen = () => panel("document.querySelector('[aria-selected=true] .title')?.textContent");
const ctrlP = () => app.keys("ctrl", "p"), opened = () => until("the panel", open), closed = () => until("the panel gone", async () => !(await open()));
const search = async (words) => { ctrlP(); await opened(); app.keys("type", words); await until(`typed ${words}`, async () => (await typed()) === words); };
const active = async () => (await app.active())?.url ?? "", field = async () => page(app, (await app.active()).id, "(() => { const at = document.activeElement; return [at.tagName, at.value, at.selectionStart]; })()");
const composer = async () => { await app.call("activate_tab", { tab: (await app.chat(ids.budget))[0].id }); await until("the chat", async () => page(app, (await app.active()).id, "!!document.querySelector('textarea')")); await sleep(500); app.keys("click", 700, 777); await sleep(300); };
const web = async (name) => { await app.call("new_tab", { url: `${WEB}/${name}` }); await until(name, async () => (await active()).includes(name) && page(app, (await app.active()).id, "document.readyState === 'complete' && document.hasFocus()")); await sleep(300); };
const listen = async () => page(app, (await app.active()).id, "window.__keys = ''; window.__prints = 0; addEventListener('keydown', (event) => { window.__keys += event.key; }, true); addEventListener('beforeprint', () => { window.__prints++; }); 0");
/** A page that is still loading has the keyboard under X11, and nobody hears Ctrl+P. */
const loaded = async (what, check) => { await until(what, async () => check(await active())); await until(`${what}, loaded`, async () => page(app, (await app.active()).id, "document.readyState === 'complete' && document.hasFocus() && !!document.body.innerText")); await sleep(300); };
const prints = async () => page(app, (await app.active()).id, "window.__prints");

const { project } = await rpc("projects.create", { name: "Lighthouse" });
const { id: old } = await seed({ op: "chat", text: "Pancake recipe" }); await rpc("threads.archive", { threadId: old });
await until("chats", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4);
// Under X11 pages hear of Ctrl+P through a script, which Ardia has in place some seconds after its start.
await until("the key in web pages", async () => {
  await web("field.html"); await listen(); ctrlP(); await sleep(700); const ours = await open();
  app.keys("Escape"); await sleep(500); await app.call("close_tab", { tab: (await app.active()).id });
  return ours;
}, 45000);

await suite([
  ["from a chat field: what is typed at once goes to the panel, and Esc brings the cursor back to its place", async () => {
    await composer(); app.keys("type", "hello"); app.keys("Left"); app.keys("Left"); await until("the cursor", async () => (await field())[2] === 3);
    ctrlP(); app.keys("type", "budget"); await opened(); await until("all letters", async () => (await typed()) === "budget");
    app.shot(`${app.dir}/s-chat.png`); app.keys("Escape"); await closed(); await sleep(200);
    assert.deepEqual(await field(), ["TEXTAREA", "hello", 3]); app.keys("type", "x"); await until("typed there", async () => (await field())[1] === "helxlo");
  }],
  ["Ctrl+P again and a click elsewhere close it too, and nothing typed before is left in it", async () => {
    await search("abc"); ctrlP(); await closed(); await sleep(200); assert.deepEqual(await field(), ["TEXTAREA", "helxlo", 4]);
    ctrlP(); await opened(); assert.equal(await typed(), ""); app.keys("click", 700, 730); await closed();
  }],
  ["Esc and Ctrl+P close it every time, also after a press on a heading", async () => {
    for (let i = 0; i < 6; i++) { ctrlP(); await opened(); app.keys("Escape"); await closed(); await sleep(150); }
    for (let i = 0; i < 3; i++) { ctrlP(); await opened(); await sleep(800); ctrlP(); await closed(); await sleep(150); }
    ctrlP(); await opened(); await until("a heading", () => panel("!!document.querySelector('h2')")); const [x, y] = await panel("(() => { const at = document.querySelector('h2').getBoundingClientRect(); return [screenX + at.x + 60, screenY + at.y + 12]; })()");
    app.keys("click", Math.round(x), Math.round(y)); app.keys("type", "budget"); await until("typed", async () => (await typed()) === "budget"); app.keys("Escape"); await closed();
  }],
  ["from a web page, a frame in it, the New Tab and the address bar", async () => {
    await web("field.html"); await listen();
    ctrlP(); app.keys("type", "budget"); await opened(); await until("all letters", async () => (await typed()) === "budget");
    app.keys("Escape"); await closed(); assert.ok(!/[budget]/.test((await page(app, (await app.active()).id, "window.__keys")).replaceAll("Control", "").replaceAll("Escape", "")));
    await web("frame.html"); app.keys("click", 700, 300); await sleep(300); ctrlP(); await opened(); app.keys("Escape"); await closed();
    await app.call("new_tab", { url: "ardia://newtab" }); await sleep(1200); ctrlP(); await opened(); app.shot(`${app.dir}/s-newtab.png`); app.keys("Escape"); await closed();
    app.keys("ctrl", "l"); await sleep(500); ctrlP(); await opened(); app.keys("Escape"); await closed();
  }],
  ["with nothing typed it lists where the person was last, without the tab in front", async () => {
    await web("notes.html"); await web("mail.html"); ctrlP(); await opened();
    const list = await until("the last places", async () => { const now = await rows(); return now.includes("Quarterly budget") && now; });
    assert.equal(list[0], "Notes"); assert.ok(!list.includes("Mail")); app.keys("Escape"); await closed();
  }],
  ["a chat with an open tab shows once; Enter goes to that tab, in its place", async () => {
    const count = (await app.tabs()).length; await search("quarterly"); await until("found", async () => (await chosen()) === "Quarterly budget");
    assert.equal((await rows()).filter((row) => row === "Quarterly budget").length, 1);
    app.keys("Return"); await until("the chat", async () => (await active()).endsWith(ids.budget)); assert.equal((await app.tabs()).length, count); assert.equal(await open(), false);
  }],
  ["arrows choose, and an archived chat without a tab opens", async () => {
    await search("pancake"); await until("found", async () => (await chosen()) === "Pancake recipe"); assert.match(await text(), /Archived/); app.keys("ctrl", "a");
    app.keys("type", "settings"); await until("settings", async () => (await chosen()) === "Settings"); app.keys("Down"); const second = await until("the second", async () => { const now = await chosen(); return now !== "Settings" && now; });
    app.keys("Up"); await until("back up", async () => (await chosen()) === "Settings"); assert.equal(second, (await rows())[1]);
    app.keys("ctrl", "a"); app.keys("type", "pancake"); await until("found", async () => (await chosen()) === "Pancake recipe"); app.keys("Return"); await loaded("its page", (url) => url.endsWith(old));
  }],
  ["words inside a chat, a project, one of Helm's places, and a bookmark", async () => {
    await search("lighthouse"); await until("the project", async () => (await chosen()) === "Lighthouse"); app.keys("Return");
    const { thread } = await rpc("projects.thread", { projectId: project.id }); await loaded("its chat", (url) => url.endsWith(thread.id));
    await search("all chats"); await until("the place", async () => (await chosen()) === "All Chats"); app.keys("Return"); await loaded("all chats", (url) => url.endsWith("#history"));
    await app.call("bookmarks.add", { url: `${WEB}/studio.html`, title: "Teapot catalogue" }); await search("teapot"); await until("the bookmark", async () => (await chosen()) === "Teapot catalogue");
    app.keys("Return"); await until("its page", async () => (await active()).includes("studio.html"));
  }],
  ["a tab of a second window: that window comes forward, and the panel opens over the one in front only", async () => {
    await web("notes.html"); const from = await app.active();
    const before = new Set((await app.tabs()).map((tab) => tab.window)); await app.call("windows.create", { url: `${WEB}/mail.html` });
    await until("a second window", async () => (await app.tabs()).some((tab) => !before.has(tab.window) && tab.url.includes("mail.html"))); await sleep(1500);
    await search("notes"); await until("found", async () => (await chosen()) === "Notes"); app.keys("Return"); await closed();
    await until("its window in front", async () => (await app.call("windows.get", { window: from.window })).focused);
    for (const tab of await app.tabs()) if (!before.has(tab.window)) await app.call("close_tab", { tab: tab.id });
  }],
  ["in a private window it is Print, and the panel never sees its tabs", async () => {
    app.keys("ctrl", "shift", "n"); await sleep(2500); app.keys("ctrl", "l"); await sleep(300); app.keys("type", `127.0.0.1:4391/form.html?${MARK}private`); app.keys("Return"); await sleep(2000);
    app.keys("click", 700, 500); await sleep(300); ctrlP(); await sleep(1800); assert.equal(await open(), false); app.shot(`${app.dir}/s-private.png`);
    app.keys("Escape"); await sleep(700); app.keys("ctrl", "shift", "w"); await sleep(1500);
    await until("the ordinary window", async () => { app.keys("click", 700, 500); await sleep(200); ctrlP(); await sleep(500); return open(); });
    app.keys("type", "private"); await sleep(400); assert.ok(!(await text()).includes("form")); app.keys("Escape"); await closed();
  }],
  ["closed, its page has forgotten the browser's tabs, and they are in no file of Helm's", async () => {
    await web(`mail.html?${MARK}`); await page(app, (await app.active()).id, `document.title = "${MARK}"; 0`); await web("notes.html");
    await search(MARK); await until("found", async () => (await chosen()) === MARK); app.keys("Escape"); await closed(); await sleep(300);
    assert.ok(!(await panel("document.documentElement.outerHTML")).includes(MARK));
    for (const folder of [`${own}/home`, `${own}/log`, process.env.HELMD_DATA]) {
      let found = ""; try { found = execFileSync("grep", ["-rl", "--binary-files=text", MARK, folder], { encoding: "utf8" }); } catch (error) { if (error.status !== 1) throw error; }
      assert.equal(found, "", `${MARK} is in ${found}`);
    }
  }],
  ["Print in Ardia's menu prints", async () => {
    await web("notes.html"); await listen(); app.keys("click", 247, 70); await sleep(800); app.keys("click", 313, 376); await sleep(2500); app.shot(`${app.dir}/s-menu.png`);
    app.keys("Escape"); await until("Print", async () => (await prints()) === 1); assert.equal(await open(), false);
  }],
  ["Ctrl+P is Print while the app hangs and once it is gone", async () => {
    await web("notes.html"); await listen(); const pid = readFileSync(`${own}/pid`, "utf8").trim(), all = (signal) => execFileSync("pkill", [`-${signal}`, "-g", pid, "electron"]);
    all("STOP"); try { ctrlP(); await sleep(3500); app.shot(`${app.dir}/s-print.png`); } finally { all("CONT"); }
    // The page answers again once its Print dialog is closed.
    app.keys("Escape"); await sleep(1500); assert.equal(await prints(), 1); assert.equal(await open(), false);
    // It answers again, so the key is Helm's again.
    await until("the panel is back", async () => { ctrlP(); await sleep(800); if (await open()) return true; app.keys("Escape"); await sleep(1200); return false; }, 15000); app.keys("Escape"); await closed();
    all("KILL"); await sleep(6000); await web("mail.html"); await listen(); ctrlP(); await sleep(2500); app.keys("Escape"); await until("Print without the app", async () => (await prints()) === 1);
  }],
]);
socket?.close(); process.exit();
