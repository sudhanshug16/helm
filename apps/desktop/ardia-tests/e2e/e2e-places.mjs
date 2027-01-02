// Every place of Helm can be reached in Ardia, and a link in one opens the other's tab.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { ardia, HELM, named, ownerToken, page, rpc, seed, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1"));
const ids = await seed({ op: "ids" });
const { task } = await rpc("tasks.create", { title: "Plan the offsite", status: "working" });
await rpc("threads.linkTask", { threadId: ids.email, taskId: task.id });
const { draft: studio } = await rpc("studio.create", { name: "Budget tracker" });
const old = (await seed({ op: "chat", text: "Old travel notes" })).id;
await seed({ op: "say", id: old, text: "Booked." }); await rpc("threads.archive", { threadId: old });
await seed({ op: "say", id: ids.budget, text: `See [the login chat](helm://chat/thread/${ids.login}), [the tracker](helm://chat/studio/${studio.id}).` });
await until("Ardia", app.tabs, 15000);
await until("chat tabs", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4, 15000);
await app.command("helm.look"); await sleep(1200);

const section = async (name) => (await app.tabs()).filter((tab) => tab.url.includes(`section:${name}&`));
const on = (what, match) => until(what, async () => { const tab = await app.active(); return match.test(tab.url) && tab; });
const see = (tab, script) => until(script, () => page(app, tab.id, script), 8000);
const text = (tab, match) => until(String(match), async () => match.test(await page(app, tab.id, "document.body.innerText")), 8000);
const press = (tab, selector) => see(tab, `(() => { const found = document.querySelector(${JSON.stringify(selector)}); found?.click(); return !!found; })()`);
const say = (tab, words, tag = "button") => see(tab, `(() => { const found = [...document.querySelectorAll("${tag}")].find((item) => ${words}.test(item.textContent)); if (!found || found.disabled) return false; found.click(); return true; })()`);
const shot = (name) => app.shot(`${app.dir}/${name}.png`);
const crop = (area) => { shot("crop"); return createHash("sha1").update(execFileSync("ffmpeg", ["-v", "error", "-i", `${app.dir}/crop.png`, "-vf", `crop=${area}`, "-f", "rawvideo", "-pix_fmt", "gray", "-"])).digest("hex"); };
const newTab = async () => { await app.call("new_tab", { url: "ardia://newtab" }); await sleep(900); };

/** Stands in for the Helm app on helmd's link to it. */
function helmApp() {
  const dir = `${process.env.HELMD_DATA}/helm`, { ownerToken } = JSON.parse(readFileSync(`${dir}/${readdirSync(dir).find((name) => /credential/.test(name))}`, "utf8"));
  const socket = new WebSocket(`${HELM.replace("http", "ws")}/ws/desktop`), calls = [];
  socket.onopen = () => socket.send(JSON.stringify({ type: "hello", token: ownerToken, version: "0", platform: "linux" }));
  socket.onmessage = ({ data }) => {
    const { type, id, method, key } = JSON.parse(data); if (type !== "call") return; calls.push([method, key]);
    socket.send(JSON.stringify({ type: "result", id, ok: true, result: { config: { enabled: true, shortcut: "CommandOrControl+J" }, registration: { ok: true, registered: true, shortcut: "CommandOrControl+J" } } }));
  };
  return { calls, close: () => socket.close() };
}

await suite([
  ["a closed Work comes back as a bookmark", async () => {
    await app.command("helm.board"); const board = await on("board", /section:board/); await sleep(300);
    assert.equal((await section("board")).length, 1);
    await app.call("apply", { ops: [{ op: "tab.unpin", tabs: [board.id] }] }); await app.call("close_tab", { tab: board.id });
    await until("closed", async () => (await section("board")).length === 0);
    await app.command("helm.board"); const back = await on("board again", /section:board/); assert.equal(back.pinned, "tile");
    await text(back, /Plan the offsite/); await until("its name", async () => (await app.active()).title === "Work");
  }],
  ["a sleeping tile still named Board becomes Work once, in its place, and a person's own name stays", async () => {
    const [{ id }] = await section("board"), [chat] = await app.chat(ids.budget);
    const op = async (...ops) => { const reply = await app.call("apply", { ops }); assert.equal(reply.ok, true, JSON.stringify(reply.error)); };
    const tile = async () => (await app.tabs()).find((tab) => tab.id === id), tiles = async () => (await app.tabs()).filter((tab) => tab.pinned === "tile").map((tab) => tab.id);
    let turn = 0; const news = async () => { await seed({ op: "title", id: ids.hindi, text: `news ${++turn}` }); await sleep(900); };
    // Other tiles on both sides, to see that the order stays.
    for (const url of [`${HELM}/health?one`, `${HELM}/health?two`]) await op({ op: "open", urls: [url], pin: "tile" });
    const [one, two] = (await tiles()).filter((other) => other !== id); await op({ op: "tab.move", tabs: [one], before: id }, { op: "tab.move", tabs: [two], after: id });
    assert.deepEqual(await tiles(), [one, id, two]);
    // As an earlier version left it: the page's own title was Board when it went to sleep.
    // Ardia takes a new name only while it differs from the page's.
    await op({ op: "tab.rename", tab: id, title: "Board" }); assert.equal((await tile()).customTitle, "Board");
    await page(app, id, "document.title = 'Board'"); await until("old name", async () => (await tile()).title === "Board"); await app.call("activate_tab", { tab: chat.id }); await op({ op: "tab.sleep", tabs: [id] });
    await until("asleep", async () => (await tile()).page === "asleep");
    await news(); assert.deepEqual([(await tile()).customTitle, (await tile()).title], ["Board", "Board"], "a person's own Board");
    await op({ op: "tab.rename", tab: id, title: "My tasks" }); await news(); assert.equal((await tile()).customTitle, "My tasks");
    await op({ op: "tab.rename", tab: id, title: null }); await news();
    await until("Work", async () => (await tile())?.title === "Work"); const now = await tile();
    assert.deepEqual([now.customTitle, now.page, now.pinned], [null, "asleep", "tile"]); assert.deepEqual(await tiles(), [one, id, two]);
    assert.equal((await section("board")).length, 1); assert.equal((await app.active()).id, chat.id, "nothing comes to the front");
    await app.call("activate_tab", { tab: id }); await text(now, /Plan the offsite/); assert.equal((await tile()).title, "Work");
    await op({ op: "tab.unpin", tabs: [one, two] }, { op: "tab.close", tabs: [one, two] });
  }],
  ["each command opens its place once, with a name and an icon", async () => {
    for (const [command, match, title] of [["helm.apps", /section:apps/, "Apps"], ["helm.chats", /#history$/, "All chats"], ["helm.clips", /section:clips/, "Clips"], ["helm.settings", /section:settings/, "Settings"]]) {
      await app.command(command); const { id } = await on(title, match);
      await until(`title ${title}`, async () => (await app.active()).title === title);
      await until(`icon of ${title}`, () => page(app, id, "document.querySelector('link[rel=icon]').href.startsWith('data:image/svg')"));
      await sleep(300); shot(`place-${title.replace(" ", "-").toLowerCase()}`);
      await app.command("helm.newChat"); await on("elsewhere", /#new$/); await app.command(command); await on(title, match);
      assert.equal((await app.tabs()).filter((item) => match.test(item.url)).length, 1, `${title} once`); assert.equal((await app.active()).id, id);
    }
  }],
  ["helm:// links in a chat go to the chat's tab and to the App", async () => {
    const [budget] = await app.chat(ids.budget), [login] = await app.chat(ids.login);
    await app.call("activate_tab", { tab: budget.id }); await text(budget, /the login chat/);
    const began = Date.now(); await say(budget, "/login chat/", "a"); await until("login chat", async () => (await app.active()).id === login.id); const took = Date.now() - began;
    assert.equal((await app.chat(ids.login)).length, 1); assert.equal((await app.chat(ids.budget)).length, 1);
    const count = (await section("apps")).length;
    await app.call("activate_tab", { tab: budget.id }); await say(budget, "/the tracker/", "a");
    const tab = await on("the App", /section:apps.*#app=/); await until("its name", async () => (await app.active()).title === "Budget tracker", 8000);
    assert.equal((await section("apps")).length, count, "the Apps tab is used"); assert.ok(tab.url.endsWith(`#app=${studio.id}`)); return `${took} ms`;
  }],
  ["a chat opens its task in Work, and the address follows the drawer", async () => {
    const [email] = await app.chat(ids.email); await app.call("activate_tab", { tab: email.id });
    await see(email, "!!document.querySelector('[data-linked-task]')");
    await page(app, email.id, "document.querySelector('[data-linked-task][aria-expanded=false]')?.click()");
    await press(email, "[aria-label='Open in Work']"); const board = await on("board", /section:board.*#task=/);
    assert.ok(board.url.endsWith(`#task=${task.id}`)); assert.equal((await section("board")).length, 1);
    await text(board, /Plan the offsite/); await sleep(300); shot("place-task");
    await page(app, board.id, "location.hash = ''"); await until("drawer closed", async () => /bare=1#?$/.test((await app.active()).url));
  }],
  ["Settings opens on a tab, and a request there opens its chat", async () => {
    await app.command("helm.settings"); const tab = await on("settings", /section:settings/);
    await page(app, tab.id, "location.hash = 'tab=secrets'"); await text(tab, /Staging API key/); await say(tab, "/Open thread/");
    await until("its chat", async () => (await app.active()).url.endsWith(`#thread=${ids.email}`));
    assert.ok((await section("settings"))[0].url.endsWith("#tab=secrets"));
  }],
  ["All chats finds an archived chat, opens it beside, and its tab stays", async () => {
    await app.command("helm.chats"); const list = await on("list", /#history$/); await say(list, "/^Archived/");
    await press(list, `[data-chat-row="${old}"] button`); await until("the old chat", async () => (await app.active()).url.endsWith(`#thread=${old}`));
    await text(await app.active(), /Booked/); await seed({ op: "title", id: ids.hindi, text: "x" }); await sleep(900);
    assert.equal((await app.chat(old)).length, 1); assert.equal((await app.tabs()).filter((tab) => tab.url.endsWith("#history")).length, 1);
  }],
  ["a new project starts from All chats and gets its chat", async () => {
    await app.command("helm.chats"); const list = await on("list", /#history$/); await press(list, "[data-new-project]");
    await see(list, "(() => { const field = document.querySelector('dialog input'); field?.focus(); return !!field; })()");
    await page(app, list.id, ["Input.insertText", { text: "Goa" }]); await say(list, "/^Create project/");
    const chat = await on("its chat", /#thread=/); await text(chat, /Goa/);
  }],
  ["the session button shows only when something runs elsewhere", async () => {
    const [budget] = await app.chat(ids.budget); await app.call("activate_tab", { tab: budget.id });
    await press(budget, "[data-session-toggle]"); await text(budget, /Release checklist/); await sleep(300); shot("place-session"); await press(budget, "[data-session-toggle]");
    await seed({ op: "done" }); await see(budget, "!document.querySelector('[data-session-toggle]')");
  }],
  ["a page can't make the plugin open anything else", async () => {
    const [budget] = await app.chat(ids.budget), before = (await app.tabs()).length;
    for (const url of ["https://example.com/", `${HELM}/app/?popout=section:agents&bare=1#new&ask=hi`, `${HELM}/api/rpc`]) {
      assert.equal(await page(app, budget.id, `new Promise((done) => { addEventListener("message", ({ data }) => { if (data?.helmOpened) done(data.ok); }); postMessage({ helmOpen: ${JSON.stringify(url)} }, location.origin); setTimeout(done, 1500, "no answer"); })`), false);
    }
    assert.equal((await app.tabs()).length, before);
  }],
  ["the New Tab gets Clips and the shortcut once there are any", async () => {
    await newTab(); shot("newtab-before"); const area = "1100:500:300:350", before = crop(area);
    const form = new FormData(); form.set("meta", JSON.stringify({ title: "Demo", durationMs: 1000 })); form.set("video", new Blob(["x"], { type: "video/webm" }), "video.webm");
    assert.equal((await fetch(`${HELM}/api/clips/upload`, { method: "POST", headers: { authorization: `Bearer ${ownerToken()}` }, body: form })).status, 201);
    const helm = helmApp(); await sleep(4200); await newTab(); await until("asked", () => helm.calls.length); await sleep(500); shot("newtab-after");
    assert.deepEqual(helm.calls[0], ["pointAsk.get", "scratch-key"]); assert.notEqual(crop(area), before);
    // Work, then All chats, under the search field.
    app.keys("click", 660, 534); await on("Work from the New Tab", /section:board/); await newTab(); app.keys("click", 836, 534); await on("All chats from the New Tab", /#history$/);
    assert.equal((await section("board")).length, 1); await newTab();
    const after = crop(area); helm.close(); await sleep(4200); await newTab(); await until("shortcut gone", () => crop(area) !== after);
  }],
]);
