// Bookmarks that are unpinned by accident go back, once, with their page as it was. Unpinned again, they go.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { ardia, cache, named, page, run, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), shots = app.dir;
await until("the plugin", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4, 20000); await sleep(800);
const apply = (...ops) => app.call("apply", { ops }), at = (name) => `http://127.0.0.1:4391/${name}`;
const open = async (name) => (await app.call("new_tab", { url: at(name) })).tab;
const tiles = async () => (await app.tabs()).filter((tab) => tab.pinned === "tile");
const look = (list) => list.map(({ id, tileFolder, pinnedUrl, customTitle }) => [id, tileFolder ?? null, pinnedUrl, customTitle ?? null]);
const unpin = (...tabs) => apply({ op: "tab.unpin", tabs });
const film = (name, seconds) => new Promise((done) => spawn("ffmpeg", ["-v", "error", "-y", "-f", "x11grab", "-framerate", "60", "-draw_mouse", "0", "-video_size", "300x260", "-i", `:${readFileSync(`${app.dir}/display`, "utf8").trim()}+80,40`, "-t", String(seconds), `${shots}/${name}.mkv`], { stdio: "inherit" }).on("close", done));
/** The middle of the nth cell of the grid: Ardia's three columns at Helm's sidebar width. */
const spot = (n) => [116 + (n % 3) * 59, 115 + Math.floor(n / 3) * 47];
/** On the one tab of the group, which comes first in the list. */
const IN_GROUP = [185, 248];
const rest = () => sleep(500);
let form, mail, notes, noise;

const make = async () => {
  form = await open("keep.html"); mail = await open("mail.html"); notes = await open("notes.html"); noise = await open("login.html");
  await apply({ op: "tab.pin", tabs: [form, mail, notes, noise], as: "tile" }); await sleep(900);
};
const stays = [
  ["an unpinned tile is back where it was, with the same page, its words and its playing video", async () => {
    await make(); await apply({ op: "tab.rename", tab: mail, title: "Post" }); await app.call("activate_tab", { tab: form });
    await until("playing", () => page(app, form, "window.v && v.currentTime > 0.3"), 8000); await rest();
    await page(app, form, "document.querySelector('#f').value = 'half a sentence'; 0"); const was = await page(app, form, "JSON.stringify([born, v.currentTime])").then(JSON.parse);
    const before = look(await tiles()), filming = film("active", 2.5); await sleep(700); await unpin(form);
    await until("back", async () => JSON.stringify(look(await tiles())) === JSON.stringify(before), 3000); await filming; app.shot(`${shots}/notice.png`);
    const now = await page(app, form, "JSON.stringify([born, v.currentTime, document.querySelector('#f').value, v.paused, window.left ?? 0])").then(JSON.parse);
    assert.equal(now[0], was[0], "the same page"); assert.ok(now[1] > was[1] + 1, "the video went on"); assert.deepEqual(now.slice(2), ["half a sentence", false, 0]);
    assert.equal((await app.active()).id, form, "still the tab on screen");
  }],
  ["unpinned again soon after, it goes", async () => {
    await unpin(form); await sleep(1500); const tab = (await app.tabs()).find((item) => item.id === form); assert.equal(tab.pinned, null); assert.ok(!(await tiles()).some((item) => item.id === form));
    await apply({ op: "tab.pin", tabs: [form], as: "tile" }); await rest();
  }],
  ["one with a name of its own, in the middle and not on screen, keeps name, place and home", async () => {
    const before = look(await tiles()); await unpin(mail); await until("back", async () => JSON.stringify(look(await tiles())) === JSON.stringify(before), 3000); await rest();
  }],
  ["a folder that is unpinned comes back as one, in its place", async () => {
    await app.call("pins.createFolder", { tabs: [notes, noise], name: "Two" }); await sleep(900); const before = look(await tiles()); assert.ok(before.some((item) => item[1]));
    await unpin(notes, noise); await until("both back", async () => (await tiles()).length === before.length, 3000); await sleep(600); app.shot(`${shots}/folder.png`);
    const after = look(await tiles()), same = (list) => list.map((item) => [item[0], !!item[1], item[2]]); assert.deepEqual(same(after), same(before));
    assert.equal(new Set(after.map((item) => item[1]).filter(Boolean)).size, 1); assert.deepEqual((await app.call("pins.folders")).map((folder) => folder.name), ["Two"]);
  }],
  ["dragged out into the list, it comes back", async () => {
    const before = look(await tiles()), cells = [...new Set(before.map((item) => item[1] ?? item[0]))], [x, y] = spot(cells.indexOf(form)); app.keys("drag", x, y, 175, 330); await sleep(900); app.shot(`${shots}/dragged.png`);
    await until("back", async () => JSON.stringify(look(await tiles())) === JSON.stringify(before), 3000); assert.equal((await app.tabs()).filter((tab) => tab.id === form).length, 1);
  }],
  ["a new order and a new folder are the person's, and stay", async () => {
    const ids = async () => (await tiles()).map((tab) => tab.id), before = await ids(); app.keys("drag", ...spot(0), spot(1)[0] + 22, spot(1)[1]); await sleep(900); const after = await ids();
    assert.notDeepEqual(after, before, "the drag moved one"); await sleep(700); assert.deepEqual(await ids(), after);
    await app.call("pins.createFolder", { tabs: [form, mail], name: "Mine" }); await rest(); const now = look(await tiles()); await sleep(700); assert.deepEqual(look(await tiles()), now); assert.equal(now.filter((item) => item[1] && [form, mail].includes(item[0])).length, 2);
    await app.call("pins.removeFromFolder", { tabs: [form, mail] }); await rest(); assert.ok((await tiles()).filter((item) => [form, mail].includes(item.id)).every((item) => !item.tileFolder));
  }],
  ["closing one, or taking a folder apart, is left alone", async () => {
    const count = (await tiles()).length; await app.call("close_tab", { tab: mail }); await sleep(900); assert.equal((await tiles()).length, count);
    const [folder] = await app.call("pins.folders"); await app.call("pins.removeFolder", { folder: folder.id }); await sleep(900); assert.equal((await app.call("pins.folders")).length, 0); assert.equal((await tiles()).length, count);
  }],
];
const ways = [
  ["by the menu of a tile: the first time it comes back, the second it goes", async () => {
    await make(); const before = look(await tiles());
    const menu = async () => { app.keys("rclick", ...spot(1)); await sleep(900); app.shot(`${shots}/menu.png`); app.keys("click", 282, 279); await sleep(1300); };
    await menu(); assert.deepEqual(look(await tiles()), before); app.shot(`${shots}/kept.png`);
    await menu(); assert.ok(!(await tiles()).some((tab) => tab.id === form), "the menu does unpin"); await apply({ op: "tab.pin", tabs: [form], as: "tile" }); await rest();
  }],
  ["dragged into a group it comes back too; the second time it is in there", async () => {
    const tab = await open("field.html"); await apply({ op: "group.create", tabs: [tab], name: "Read" }); await sleep(900); app.shot(`${shots}/group.png`);
    const before = look(await tiles()), at = before.findIndex((item) => item[0] === notes), drag = async () => { app.keys("drag", ...spot(at), ...IN_GROUP); await sleep(1500); };
    await drag(); assert.deepEqual(look(await tiles()), before); app.keys("move", 700, 600); await sleep(500); app.shot(`${shots}/group-kept.png`);
    await drag(); const now = (await app.tabs()).find((item) => item.id === notes); assert.ok(now.group && !now.pinned, `${now.group} ${now.pinned}`);
    await apply({ op: "tab.pin", tabs: [notes], as: "tile" }); await rest();
  }],
  ["by the keyboard shortcut", async () => {
    const before = look(await tiles()); await app.call("activate_tab", { tab: mail }); await rest(); await app.command("togglePin"); await sleep(1200); assert.deepEqual(look(await tiles()), before); app.shot(`${shots}/shortcut.png`);
    await app.command("togglePin"); await sleep(1200); assert.ok(!(await tiles()).some((tab) => tab.id === mail), "twice is meant"); await apply({ op: "tab.pin", tabs: [mail], as: "tile" }); await rest();
  }],
  ["with two windows no bookmark is ever doubled", async () => {
    await app.call("windows.create", {}); const urls = async () => { const all = {}; for (const tab of await tiles()) (all[tab.window] ??= []).push(tab.pinnedUrl); return Object.values(all); };
    await sleep(2500); const before = await urls(); await unpin(notes); await sleep(1500); const after = await urls();
    for (const window of after) assert.equal(new Set(window).size, window.length, JSON.stringify(after));
    const windows = [...new Set((await app.tabs()).map((tab) => tab.window))]; await app.call("windows.close", { window: windows.at(-1) }); await sleep(1200);
    if (!(await tiles()).some((tab) => tab.id === notes)) await apply({ op: "tab.pin", tabs: [notes], as: "tile" }); await sleep(600); return `${JSON.stringify(before.map((list) => list.length))} then ${JSON.stringify(after.map((list) => list.length))}`;
  }],
  ["after a restart the bookmarks are as they were, and still kept", async () => {
    const before = look(await tiles()).map((item) => item.slice(1)); run("ardia-scratch", ["stop", app.name], { KEEPX: "1" }); run("ardia-scratch", ["start", app.name]);
    await until("back up", async () => (await tiles()).length === before.length, 20000); await sleep(3000); assert.deepEqual(look(await tiles()).map((item) => item.slice(1)), before);
    const now = look(await tiles()), last = now.at(-1)[0]; await unpin(last); await until("kept while asleep", async () => JSON.stringify(look(await tiles())) === JSON.stringify(now), 3000);
  }],
];
await suite(process.env.PART === "ways" ? ways : stays, true);
