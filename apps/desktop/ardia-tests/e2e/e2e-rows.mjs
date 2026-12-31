// The marks at the end of a row in the sidebar: each has room of its own, and Ardia's row is there when it is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { ardia, HELM, named, page, rpc, seed, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), pictures = process.env.PICTURES ?? `${app.dir}/rows`; mkdirSync(pictures, { recursive: true });
await until("Ardia", app.tabs, 15000); await until("the plugin", () => app.command("helm.look").then(() => true, () => false), 20000);
const LONG = "Find an IP address location for the office router", ids = await seed({ op: "ids" });
const chatTabs = async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length;
await until("the first chats", async () => await chatTabs() >= 4, 15000); await sleep(500);
for (const id of Object.values(ids)) await rpc("threads.archive", { threadId: id });
await until("an empty list", async () => !await chatTabs());
const make = async (title) => { const { id } = await seed({ op: "chat", text: title }); await seed({ op: "say", id, text: "Hello." }); return id; };
/** From top to bottom: plain, running, waiting and unread, each with a long title and with a short one. */
const chats = {}; for (const kind of ["plain", "running", "waiting", "unread"]) for (const [size, title] of [["long", LONG], ["short", "Rates"]]) chats[`${kind} ${size}`] = await make(title);
const tabOf = async (name) => until(name, async () => (await app.chat(chats[name]))[0]);
const HOME = await until("Work", async () => (await app.tabs()).find((tab) => tab.pinned && tab.title === "Work"));
const rest = () => app.keys("move", 900, 700);
/** Puts a tab on screen, with the pointer away. A page that loads calls itself "Helm" for a moment. */
const show = async (tab) => { await app.call("activate_tab", { tab: tab.id }); rest(); await sleep(900); await until("its name", async () => { const now = await app.active(); return now.id === tab.id && now.title !== "Helm" && !now.loading; }, 30000); await sleep(400); };
for (const name of ["plain long", "plain short"]) await until("read", async () => { await show(await tabOf(name)); return (await rpc("threads.get", { threadId: chats[name] })).thread.unreadCount === 0; }, 40000);
for (const size of ["long", "short"]) { await seed({ op: "run", id: chats[`running ${size}`] }); await seed({ op: "wait", id: chats[`waiting ${size}`] }); }
await show(HOME); await sleep(500);

/* The screen is 1440 x 900, Ardia's window at 80,40. With Helm's look a row goes from 90 to 294 and is 34 high, one every 37. */
const W = 1440, LEFT = 90, RIGHT = 294, MARK = RIGHT - 17, middle = (name) => 196 + 37 * Object.keys(chats).indexOf(name);
const picture = (name, scale = 1) => { const file = `${pictures}/${name}.png`; app.shot(file); return execFileSync("ffmpeg", ["-v", "error", "-i", file, ...(scale > 1 ? ["-vf", `crop=1360:850:80:40,scale=${1360 / scale}:${850 / scale},pad=1440:900:80:40`] : []), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1e8 }); };
const at = (px, x, y) => [...px.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
const apart = (a, b) => Math.max(...a.map((value, index) => Math.abs(value - b[index])));
/** The columns of a row that hold something, against the empty end of the same line. */
const drawn = (px, y, from, to) => Array.from({ length: to - from }, (_, i) => from + i).filter((x) => Array.from({ length: 17 }, (_, i) => y - 8 + i).some((line) => apart(at(px, x, line), at(px, RIGHT - 5, line)) > 10));
/** The mark has the end of the row to itself, a gap before it, and can be seen. Returns its middle. */
const own = (px, y, what, long = true) => {
  const title = drawn(px, y, 122, RIGHT - 27), mark = drawn(px, y, RIGHT - 27, RIGHT - 5), end = title.at(-1) ?? 0;
  assert.ok(mark.length >= 6, `${what}: a mark is there`);
  if (long) assert.ok(end > RIGHT - 60, `${what}: the title uses its room, to ${end}`);
  assert.ok(mark[0] - end >= 5, `${what}: the title ends at ${end}, the mark begins at ${mark[0]}`);
  const strongest = Math.max(...mark.flatMap((x) => Array.from({ length: 13 }, (_, i) => apart(at(px, x, y - 6 + i), at(px, RIGHT - 5, y - 6 + i)))));
  assert.ok(strongest >= 50, `${what}: the mark stands out by ${strongest}`);
  return (mark[0] + mark.at(-1)) / 2;
};
/** How much ink a title has: a heavier or stronger one has more. */
const ink = (px, y) => { let sum = 0; for (let x = 122; x < 180; x++) for (let line = y - 8; line <= y + 8; line++) sum += apart(at(px, x, line), at(px, RIGHT - 32, line)); return sum; };
const MARKED = ["running", "waiting", "unread"].flatMap((kind) => ["long", "short"].map((size) => `${kind} ${size}`));
/** Two rows look the same in these columns, line by line, shadow included. */
const same = (px, a, other, b, from, to, what, allow = 8) => { for (let line = -18; line <= 18; line++) for (let x = from; x < to; x++) {
  const by = apart(at(px, x, a + line), at(other, x, b + line)); assert.ok(by <= allow, `${what}: ${x},${line} is ${by} apart`); } };
const light = (appearance) => app.call("settings.set", { values: { appearance } }).then(() => sleep(1200));

await suite([
  ...["light", "dark"].map((appearance) => [`${appearance}: no title runs into a mark, chosen or not, and all marks are in one place`, async () => {
    await light(appearance); await show(HOME); const places = []; let px = picture(`${appearance}-none-chosen`);
    for (const name of MARKED) places.push(own(px, middle(name), name, name.endsWith("long")));
    const plain = ink(px, middle("plain long")), more = (name) => ink(px, middle(name)) / plain;
    assert.ok(more("running long") < 1.1 && more("unread long") > 1.35 && more("waiting long") > 1.35, `their titles: ${["running long", "unread long", "waiting long"].map(more)}`);
    for (const name of ["running long", "waiting long", "running short"]) {
      await show(await tabOf(name)); px = picture(`${appearance}-${name.replace(" ", "-")}-chosen`); places.push(own(px, middle(name), `chosen, ${name}`, name.endsWith("long")));
    }
    assert.ok(places.every((place) => Math.abs(place - MARK) <= 1), `their middles: ${places}`);
  }]),
  ["the chosen row keeps Ardia's own shape around a mark, and when the mark goes", async () => {
    const shape = (px, name, plain, what) => { const a = middle(name), b = middle("plain short"); same(px, a, plain, b, LEFT - 6, LEFT + 8, `${what}, its beginning`); same(px, a, plain, b, LEFT + 80, RIGHT - 25, `${what}, its middle`); same(px, a, plain, b, RIGHT - 9, RIGHT + 6, `${what}, its end`); };
    await show(await tabOf("plain short")); const plain = picture("chosen-without-mark"); await show(await tabOf("running short")); shape(picture("chosen-with-mark"), "running short", plain, "with it");
    const { id } = await seed({ op: "run", id: chats["plain short"] }); await show(await tabOf("plain short")); own(picture("chosen-mark-came"), middle("plain short"), "one that came", false);
    await seed({ op: "done", id }); await sleep(1200); const px = picture("chosen-mark-went"); shape(px, "plain short", plain, "without it"); assert.deepEqual(drawn(px, middle("plain short"), RIGHT - 27, RIGHT - 5), []);
  }],
  ["nothing moves when the pointer comes: Ardia's close button takes the mark's place", async () => {
    const button = (px, y) => { const found = drawn(px, y, RIGHT - 28, RIGHT - 5); assert.ok(found.length > 4 && Math.abs((found[0] + found.at(-1)) / 2 - MARK) <= 1, `the button: ${found[0]} to ${found.at(-1)}`); };
    await show(await tabOf("running long")); const y = middle("running long"), before = picture("before-the-pointer"); for (const x of [140, 150, 160, 170, 180]) app.keys("move", x, y); await sleep(500); const px = picture("under-the-pointer");
    same(px, y, before, y, LEFT + 32, RIGHT - 60, "the title", 12); button(px, y); rest(); await sleep(500); own(picture("after-the-pointer"), y, "again");
    const other = middle("unread long"); app.keys("move", 180, other); await sleep(500); const under = picture("under-the-pointer-unread"); button(under, other);
    assert.ok(Math.abs(ink(under, other) / ink(px, other) - 1) < 0.25, `its title stays as heavy: ${ink(px, other)}, ${ink(under, other)}`); rest();
  }],
  ["the mark is back each time the pointer has gone, however short it was there", async () => {
    await show(HOME); const y = middle("running long"), lost = [];
    for (let turn = 0; turn < 14; turn++) { app.keys("move", 180, y); await sleep(20 + turn * 15); rest(); await sleep(350); const mark = drawn(picture("after-a-visit"), y, RIGHT - 27, RIGHT - 5); if (mark.length < 6 || mark[0] < RIGHT - 25) lost.push(turn); }
    assert.deepEqual(lost, [], "visits after which it was not");
  }],
  ["an unread chat on screen, its title a count: one mark, and none of Ardia's beside it", async () => {
    await app.call("settings.set", { values: { appearance: "light" } });
    const tab = await tabOf("unread long"); await seed({ op: "title", id: chats["unread short"], text: "3 new messages" });
    await show(HOME); const px = picture("a-count-in-the-title"); own(px, middle("unread short"), "3 new messages", false); assert.ok(ink(px, middle("unread short")) > 1.2 * ink(px, middle("plain long")), "heavy as well");
    await show(await tabOf("unread short")); await until("its own name", async () => (await app.active()).title === "3 new messages", 20000); await seed({ op: "run", id: chats["unread short"] }); await sleep(900); own(picture("a-count-in-the-title-chosen"), middle("unread short"), "3 new messages, chosen", false);
    // Its page can't say that it was read, as when Ardia isn't in front. Again if the page was loaded anew after that.
    await show(tab); const unread = async () => (await rpc("threads.get", { threadId: chats["unread long"] })).thread.unreadCount > 0;
    for (const appearance of ["light", "dark"]) {
      await light(appearance); let px;
      await until("unread on screen", async () => {
        await page(app, tab.id, `{ const was = window.fetch; window.fetch = (input, init) => /markRead/.test(init?.body ?? "") ? new Promise(() => {}) : was(input, init); } 0`);
        await seed({ op: "say", id: chats["unread long"], text: "One more thing." }); await sleep(1000); px = picture(`${appearance}-unread-long-chosen`); return unread();
      }, 20000);
      own(px, middle("unread long"), `chosen and unread, ${appearance}`);
    }
  }],
  ["in a theme with a see-through selection the chosen shape has no seam: it ends before the mark", async () => {
    await light("dark"); const profile = (await app.call("profiles.list"))[0].id, y = middle("waiting short"); await app.call("profiles.setLook", { profile, theme: "#4c5a3a" });
    try {
      await show(HOME); await show(await tabOf("waiting short")); const px = picture("see-through"), line = Array.from({ length: RIGHT - 32 - 130 }, (_, i) => at(px, 130 + i, y - 12));
      assert.ok(line.every((color) => apart(color, line[0]) <= 6), `one tone: ${line[0]} to ${line.at(-1)}`); assert.ok(drawn(px, y, RIGHT - 20, RIGHT - 5).length > 5, "the mark");
    } finally { await app.call("profiles.setLook", { profile, color: "blue", theme: null }); await sleep(800); }
  }],
  ["what Ardia shows in a row stays in sight: several chosen at once, and where a drag would go", async () => {
    // With its page loaded: Ardia may show a tab as chosen only later when that loads just then.
    await light("light"); await show(await tabOf("waiting short")); await show(HOME); await seed({ op: "say", id: chats["unread long"], text: "And one more." }); await sleep(1200); const names = (await app.tabs()).map((tab) => Object.keys(chats).find((name) => tab.url.endsWith(chats[name]))).filter(Boolean), y = (name) => 196 + 37 * names.indexOf(name);
    const plain = picture("none-of-several"); for (const name of ["unread long", "plain short", "waiting short"]) { app.keys("ctrlclick", 180, y(name)); await sleep(500); } rest();
    let px; const fill = (name, x) => apart(at(px, x, y(name) - 13), at(plain, x, y(name) - 13));
    await until("the chosen ones' shape, to its end", async () => { await sleep(500); px = picture("several-chosen"); return ["unread long", "waiting short"].every((name) => fill(name, 180) > 8 && fill(name, 262) > 8); });
    for (const name of ["unread long", "waiting short"]) { assert.ok(drawn(px, y(name), RIGHT - 20, RIGHT - 5).length > 5, `${name}: its mark is there`); }
    await show(await tabOf("plain short")); await show(HOME); const from = names[names.indexOf("unread long") + 1]; app.keys("hold", 180, y(from), 270, y("unread long")); await sleep(1500);
    const held = picture("a-drag-held"); app.keys("move", 180, y(from)); await sleep(300); app.keys("drop"); await sleep(600);
    for (let x = RIGHT - 27; x < RIGHT - 5; x++) assert.ok(apart(at(held, x, y("unread long")), [31, 111, 229]) > 60, "no mark over Ardia's picture of the split");
    assert.ok(apart(at(held, 180, y("unread long") - 13), at(plain, 180, y("unread long") - 13)) > 8, "that picture is there"); await show(HOME);
  }],
  ["a bigger interface: the same, only bigger", async () => {
    await show(HOME); await seed({ op: "say", id: chats["unread long"], text: "The last one." });
    const names = (await app.tabs()).map((tab) => Object.keys(chats).find((name) => tab.url.endsWith(chats[name]))).filter(Boolean);
    await app.call("settings.set", { values: { interfaceScale: 1.25 } }); await sleep(1500); await show(HOME); const px = picture("bigger", 1.25);
    try {
      const face = [100, 200, 280].map((x) => at(px, x, 103)); for (const color of face) assert.ok(Math.min(...color) > 240, `the chosen bookmark's face: ${face.join(" ")}`);
      for (const name of names.filter((name) => MARKED.includes(name))) own(px, 196 + 37 * names.indexOf(name), `bigger, ${name}`, name.endsWith("long")); } finally { await app.call("settings.set", { values: { interfaceScale: 1 } }); await sleep(1200); }
  }],
  ["a name, a drag, the menu: Ardia's own row does them as before", async () => {
    await light("light"); await show(HOME); const y = middle("waiting short"), named = async (title) => until(title, async () => (await app.chat(chats["waiting short"]))[0].title === title);
    // At once, before the plugin has seen the pointer.
    app.keys("click", 180, y); await until("chosen by a quick press", async () => (await app.active()).url.endsWith(chats["waiting short"]));
    await show(await tabOf("waiting short")); app.keys("click", 180, y); app.keys("click", 180, y); await sleep(400); rest(); await sleep(400); picture("a-new-name"); app.keys("type", "Mine"); app.keys("Return"); await until("its name", async () => /^mine$/i.test((await app.chat(chats["waiting short"]))[0].title));
    await sleep(500); own(picture("the-new-name"), y, "with its new name", false);
    const order = async () => (await app.tabs()).map((tab) => Object.keys(chats).find((name) => tab.url.endsWith(chats[name]))).filter(Boolean);
    const before = await order(); /* A drag that waits becomes a group. */ app.keys("swift", 180, middle("unread long"), 180, middle("plain long") - 12); await sleep(900); rest(); const after = await order(); picture("after-a-drag");
    assert.notDeepEqual(after, before); assert.ok(after.indexOf("unread long") < before.indexOf("unread long"), `${after}`);
    // The close button of a heavy row is ours to look at and Ardia's to press.
    await show(HOME); const at = 196 + 37 * after.indexOf("waiting long"); app.keys("move", 180, at); await sleep(400); app.keys("click", MARK, at); await until("closed", async () => !(await app.chat(chats["waiting long"])).length); rest();
  }],
  ["a tab an agent uses: its mark has room too, and a page that loads shows Ardia's own instead", async () => {
    const role = (await rpc("agents.list", {})).roles[0].slug, tool = (name, args) => rpc("tools.call", { name, arguments: args, asRole: role });
    await until("the plugin", async () => (await rpc("browser.status")).ardia.connected, 15000);
    const slow = createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.write(`<title>${LONG}</title><p>Hello`); if (req.url === "/done") res.end(); }).listen(0, "127.0.0.1"); await until("a page", () => slow.address());
    try {
      const url = `http://127.0.0.1:${slow.address().port}`, opened = (await tool("helm_browser_open", { mode: "user-chrome", url: `${url}/done` })).output.tab.tabId;
      const tab = await until("its tab", async () => (await app.tabs()).find((item) => item.url.startsWith(url) && item.title === LONG)); await show(HOME); await sleep(500);
      const rows = (await app.tabs()).filter((item) => !item.pinned && item.window === tab.window), y = 159 + 37 * rows.findIndex((item) => item.id === tab.id);
      own(picture("an-agents-tab"), y, "an agent's tab"); await show(tab); own(picture("an-agents-tab-chosen"), y, "an agent's tab, chosen");
      void tool("helm_browser_action", { mode: "user-chrome", tabId: opened, action: { kind: "navigate", url: `${url}/slow` } }).catch(() => {}); await sleep(1500); own(picture("an-agents-tab-loading"), y, "while it loads");
    } finally { slow.closeAllConnections(); slow.close(); }
  }],
]);
