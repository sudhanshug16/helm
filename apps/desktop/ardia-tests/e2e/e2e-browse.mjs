// The Browse / Chat pair: the same tab goes between Ardia's New Tab and Helm's New Chat page.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { ardia, HELM, named, page, rpc, run, seed, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1"));
await seed({ op: "ids" });
await until("Ardia", app.tabs, 15000);
await until("chat tabs", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4, 15000);
await app.command("helm.look"); await sleep(1200);

// Where the pair is on the New Tab of this 1440x900 screen, with Helm's look.
const BROWSE = [794, 490], CHAT = [867, 490], WORK = [660, 534];
const NEW = /^(ardia:\/\/newtab\/?)?$/, EMPTY = /&bare=1#new$/, FIELD = "document.querySelector('[data-draft-chat] textarea')";
const type = (text) => app.keys("type", text), click = (at) => app.keys("click", ...at);
const count = async () => (await app.tabs()).length;
const chats = async () => (await rpc("threads.list", { limit: 100 })).items;
const at = (tab, match) => until(String(match), async () => { const now = await app.active(); return now.id === tab && match.test(now.url) && now; });
/** The middle of something on Helm's page, on the screen: the page area starts at 302,90. */
const spot = async (tab, selector) => { const [x, y] = await until(selector, () => page(app, tab, `(() => { const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return box && [box.x + box.width / 2, box.y + box.height / 2]; })()`)); return [Math.round(302 + x), Math.round(90 + y)]; };
const pair = (tab) => page(app, tab, "!!document.querySelector('[data-browse-chat]')");
const fresh = async () => { const { tab } = await app.call("new_tab", { url: "ardia://newtab" }); await app.call("activate_tab", { tab }); await sleep(900); return tab; };
// Nothing looks inside the page while it loads: DevTools joining it then can leave it without the keyboard.
const toChat = async (tab) => { click(CHAT); await at(tab, EMPTY); await sleep(700); await until("its field", () => page(app, tab, `!!${FIELD}`)); };
const toBrowse = async (tab) => { click(await spot(tab, "[data-browse]")); await at(tab, NEW); await sleep(900); };
/** Opens what is typed in Ardia's own field. */
const visit = async (tab) => { type(`${HELM}/health/here`); app.keys("Return"); await at(tab, /\/health\/here$/); };

/** The pixels under Ardia's field. */
const under = () => { const file = `${app.dir}/crop.png`; app.shot(file); return createHash("sha1").update(execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", "crop=600:90:530:468", "-f", "rawvideo", "-pix_fmt", "gray", "-"])).digest("hex"); };

await suite([
  ["Browse goes back in the same tab, with the cursor in Ardia's field", async () => {
    const tab = await fresh(), before = await count(); await toChat(tab); await toBrowse(tab);
    assert.equal(await count(), before); await visit(tab); await app.call("close_tab", { tab });
  }],
  ["Chat opens the New Chat page in this tab, and what is typed there starts a chat", async () => {
    // Ardia hands the keyboard over while the page changes. Keys typed in that moment go nowhere, longer on a slow computer.
    const tab = await fresh(), before = await count(), had = (await chats()).length;
    click(CHAT); await sleep(1200); type("plan the harvest"); await sleep(700);
    await until("its field", () => page(app, tab, `!!${FIELD}`)); await until("all the words", () => page(app, tab, `${FIELD}.value === "plan the harvest"`)); assert.equal(await count(), before); assert.equal(await pair(tab), true);
    app.keys("Return"); await at(tab, /#thread=/);
    await until("the pair goes with the first message", async () => !await pair(tab));
    assert.equal((await chats()).length, had + 1); assert.equal(await count(), before);
  }],
  ["back and forth keeps the words, one tab and no empty chats", async () => {
    const tab = await fresh(), before = await count(), had = (await chats()).length;
    await toChat(tab); type("half a thought");
    for (let i = 0; i < 3; i++) {
      await toBrowse(tab); await toChat(tab); type(`${i}`); await sleep(100);
      await until("the words", () => page(app, tab, `${FIELD}.value === 'half a thought${"012".slice(0, i + 1)}'`));
    }
    assert.equal(await count(), before); assert.equal((await chats()).length, had);
    app.keys("Return"); await at(tab, /#thread=/); assert.equal((await chats()).length, had + 1);
  }],
  ["with a file in the message, Browse leaves the page and opens beside it", async () => {
    const tab = await fresh(), before = await count(); await toChat(tab);
    await page(app, tab, `(() => { const data = new DataTransfer(); data.items.add(new File(["x"], "notes.txt", { type: "text/plain" })); ${FIELD}.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); })()`);
    await until("the file", () => page(app, tab, "/notes\\.txt/.test(document.body.innerText)"));
    click(await spot(tab, "[data-browse]")); await until("a New Tab", async () => { const now = await app.active(); return now.id !== tab && NEW.test(now.url); });
    assert.ok(await count() <= before + 1); assert.equal(await page(app, tab, "/notes\\.txt/.test(document.body.innerText)"), true);
    await app.call("close_tab", { tab });
  }],
  ["on the chat page Browse is reached with Tab and pressed with Enter", async () => {
    const tab = await fresh(); await toChat(tab); let steps = 0;
    while (!await page(app, tab, "document.activeElement?.matches('[data-browse]')")) { assert.ok(++steps < 15, "Tab reaches it"); app.keys("Tab"); await sleep(60); }
    app.keys("Return"); await at(tab, NEW); await sleep(900); await visit(tab); await app.call("close_tab", { tab }); return `${steps} times Tab`;
  }],
  ["the selected side does nothing: the cursor stays in Ardia's field", async () => {
    const tab = await fresh(), before = await count(); click(BROWSE); await sleep(300); await at(tab, NEW); assert.equal(await count(), before);
    await visit(tab); await app.call("close_tab", { tab });
  }],
  ["a page opened from a link under the pair has the keyboard", async () => {
    const tab = await fresh(); click(WORK); const work = await until("Work", async () => { const now = await app.active(); return /section:board/.test(now.url) && now; }); await sleep(1200);
    assert.equal(await page(app, work.id, "document.hasFocus()"), true); if (work.id !== tab) await app.call("close_tab", { tab });
  }],
  ["h and a space still ask Helm, also from a New Tab that Browse opened", async () => {
    const next = await fresh(); type("h plan the voyage"); await sleep(300); app.keys("Return"); await at(next, /#thread=/); assert.equal(await pair(next), false);
    // The chat page is still behind that New Tab.
    const third = await fresh(), had = (await chats()).length; await toChat(third); await toBrowse(third); type("h plan the return"); await sleep(300); app.keys("Return");
    await at(third, /#thread=/); await until("its title", async () => (await app.active()).title === "plan the return"); assert.equal((await chats()).length, had + 1);
  }],
  ["All chats after Browse is the list, not the chat page behind the New Tab", async () => {
    const tab = await fresh(); await toChat(tab); await toBrowse(tab); click([836, 534]);
    const list = await until("the list", async () => { const now = await app.active(); return /&bare=1#history$/.test(now.url) && now; });
    await until("its name", async () => (await app.active()).title === "All chats"); await app.call("close_tab", { tab: list.id });
  }],
  ["no pair in a page the plugin isn't in, nor in other places of Helm", async () => {
    await app.command("helm.settings"); const { id } = await until("settings", async () => { const now = await app.active(); return /section:settings/.test(now.url) && now; });
    // Nor can such a page send its tab away.
    await page(app, id, "postMessage({ helmBrowse: 'here' }, location.origin)"); await sleep(500);
    assert.match((await app.active()).url, /section:settings/); assert.equal(await pair(id), false);
  }],
  ["without Helm running there is no Chat to press", async () => {
    const tab = await fresh(), before = under(); run("helmd-scratch", ["stop"]); await until("nothing under the field", () => under() !== before); app.shot(`${app.dir}/browse-off.png`);
    for (const place of [CHAT, [700, 534]]) { click(place); await sleep(400); await at(tab, NEW); }
  }],
]);
