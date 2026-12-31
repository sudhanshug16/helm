// What a person does with the mouse and the keyboard, as they do it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { ardia, HELM, named, page, rpc, seed, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1"));
const ids = await seed({ op: "ids" });
await until("Ardia", app.tabs, 15000);
await until("chat tabs", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4, 15000);
await app.command("helm.look"); await sleep(1200);

const BLANK = /^(ardia:\/\/newtab\/?)?$/;
const click = (x, y) => app.keys("click", x, y);
/** Rests the pointer without pressing. */
const point = (...places) => app.keys("move", ...places);
const type = (text) => app.keys("type", text);
/** Rows are 37 high, under one row of bookmarks. */
const row = async (id) => [180, 158 + 37 * (await app.tabs()).filter((tab) => !tab.pinned).findIndex((tab) => tab.id === id)];
const newTab = async () => [138, 158 + 37 * (await app.tabs()).filter((tab) => !tab.pinned).length + 5];
/** The pixels where Ardia draws the address. */
const address = () => { const file = `${app.dir}/address.png`; app.shot(file); return createHash("sha1").update(execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", "crop=240:30:410:54", "-f", "rawvideo", "-pix_fmt", "gray", "-"])).digest("hex"); };
const crop = (area) => { const file = `${app.dir}/crop.png`; app.shot(file); return createHash("sha1").update(execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `crop=${area}`, "-f", "rawvideo", "-pix_fmt", "gray", "-"])).digest("hex"); };
const chatOf = async (id) => (await app.chat(id))[0];
const chats = async () => (await rpc("threads.list", { limit: 100 })).items;

await suite([
  ["resting on a sleeping chat loads it, and the click then shows it", async () => {
    const tab = await chatOf(ids.budget); assert.equal(tab.page, "idle");
    const [x, y] = await row(tab.id); point(x, y);
    await until("loaded", async () => (await chatOf(ids.budget)).page === "loaded");
    assert.equal((await app.active()).id === tab.id, false);
    await until("its messages", async () => /draft budget/.test(await page(app, tab.id, "document.body.innerText")));
    const began = Date.now(); click(x, y);
    await until("on screen", async () => (await app.active()).id === tab.id); return `${Date.now() - began} ms after the click`;
  }],
  ["what is typed after a click on a chat goes into its field", async () => {
    const tab = await chatOf(ids.email); click(...await row(tab.id)); await until("on screen", async () => (await app.active()).id === tab.id);
    await until("its field", () => page(app, tab.id, "!!document.querySelector('textarea')")); await sleep(600); type("kiwi");
    await until("the word", () => page(app, tab.id, "document.querySelector('textarea').value === 'kiwi'")); await page(app, tab.id, "document.querySelector('textarea').select()"); app.keys("BackSpace");
  }],
  ["passing over chats loads none of them", async () => {
    const tab = await chatOf(ids.login), [x, y] = await row(tab.id);
    point(x, y, 700, 500); await sleep(500); assert.equal((await chatOf(ids.login)).page, "idle");
  }],
  ["the address bar says Helm for every chat, and shows the address under the pointer", async () => {
    await app.call("activate_tab", { tab: (await chatOf(ids.budget)).id }); await sleep(1000); const budget = address();
    const other = await chatOf(ids.login); await app.call("activate_tab", { tab: other.id });
    await until("the same label on another chat", () => address() === budget);
    const closed = crop("400:60:260:40"); point(520, 69); await until("the address", () => address() !== budget);
    app.keys("click", 520, 69); await sleep(500); assert.notEqual(crop("400:60:260:40"), closed, "the address opens for editing"); app.shot(`${app.dir}/address-open.png`); app.keys("Escape"); app.keys("Escape"); await sleep(200);
    point(700, 500); await until("the label again", () => address() === budget);
  }],
  ["the gear opens Helm's settings", async () => {
    click(113, 835); await until("settings", async () => /section:settings/.test((await app.active()).url));
    await until("title", async () => (await app.active()).title === "Settings");
    const { id } = await app.active(); await until("the page", async () => /Appearance|General/.test(await page(app, id, "document.body.innerText")));
    click(113, 835); await sleep(400); assert.equal((await app.tabs()).filter((tab) => /section:settings/.test(tab.url)).length, 1);
  }],
  ["typing h, a space and a question in a New Tab starts that chat", async () => {
    const before = (await chats()).length; click(...await newTab()); await sleep(700);
    type("h plan the trip"); await sleep(300); const began = Date.now(); app.keys("Return");
    const tab = await until("chat", async () => { const now = await app.active(); return /#thread=/.test(now.url) && now; });
    const took = Date.now() - began;
    await until("its title", async () => (await app.active()).title === "plan the trip");
    assert.equal((await chats()).length, before + 1);
    assert.match(await until("reply", async () => { const text = await page(app, tab.id, "document.body.innerText"); return /scripted reply/.test(text) && text; }), /plan the trip/);
    assert.doesNotMatch(await page(app, tab.id, "document.body.innerText"), /Reply ready/); return `${took} ms after Enter`;
  }],
  ["a website's link only fills in the words", async () => {
    const before = (await chats()).length;
    const { tab } = await app.call("new_tab", { url: `${HELM}/app/?popout=section:agents&bare=1#new&key=guess&ask=delete%20everything` });
    await until("filled in", () => page(app, tab, "document.querySelector('textarea')?.value === 'delete everything'"));
    assert.equal(await page(app, tab, "location.hash"), "#new"); await sleep(500);
    assert.equal((await chats()).length, before);
    await page(app, tab, "document.querySelector('textarea').select()"); await app.call("close_tab", { tab });
  }],
  ["closing a running chat leaves the other running marks turning", async () => {
    const { release, login } = ids; await seed({ op: "run", id: login }); await sleep(600);
    const turns = async (id) => { const [, y] = await row((await chatOf(id)).id); const seen = new Set(); for (let i = 0; i < 6; i++) { seen.add(crop(`24:24:263:${y - 12}`)); await sleep(70); } return seen.size > 1; };
    point(700, 500); assert.ok(await turns(release)); assert.ok(await turns(login));
    await app.call("close_tab", { tab: (await chatOf(release)).id }); await sleep(600); assert.ok(await turns(login), "still turning");
  }],
  ["an Ask Helm entry the person removed stays away", async () => {
    const entry = async () => (await app.call("settings.get", { keys: ["omniboxProviders"] })).omniboxProviders;
    const before = await entry(); assert.equal(before.length, 1);
    await app.call("settings.set", { values: { omniboxProviders: [] } }); await sleep(600); assert.deepEqual(await entry(), []);
    await app.call("settings.set", { values: { omniboxProviders: before } }); await until("back", async () => (await entry()).length === 1);
  }],
  ["a search stays a search", async () => {
    click(...await newTab()); await sleep(700); type("helm chart"); await sleep(300);
    app.shot(`${app.dir}/search.png`); assert.ok(BLANK.test((await app.active()).url)); app.keys("Escape");
  }],
  ["a chat can still be dragged to another place", async () => {
    const order = async () => (await app.tabs()).filter((tab) => !tab.pinned).map((tab) => tab.id).join(), before = await order();
// From below another row to above its middle: on the middle itself, before or after is a toss-up.
    const chats = (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)), top = await row(chats[0].id), bottom = await row(chats.at(-1).id);
    app.keys("swift", ...bottom, top[0], top[1] - 12); await until("moved", async () => await order() !== before);
  }],
]);
