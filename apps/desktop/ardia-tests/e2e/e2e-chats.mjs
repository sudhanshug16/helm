// Chats as tabs, live from helmd.
import assert from "node:assert/strict";
import { ardia, named, page, rpc, run, seed, sleep, suite, unread, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1"));
const ids = await seed({ op: "ids" });
let made;
await suite([
  ["the first start brings chats as sleeping tabs and Work as a bookmark", async () => {
    await until("chat tabs", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4);
    await until("Work", async () => (await app.tabs()).some((tab) => tab.pinned && tab.title === "Work"));
    assert.ok((await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).every((tab) => tab.page === "idle"));
  }],
  ["a chat without a tab appears when an agent writes in it", async () => {
    made = (await seed({ op: "chat", text: "Travel plans" })).id;
    await sleep(500); assert.equal((await app.chat(made)).length, 0);
    const began = Date.now(); await seed({ op: "say", id: made, text: "Two flights found." });
    await until("tab", async () => (await app.chat(made)).length === 1); return `after ${Date.now() - began} ms`;
  }],
  ["choosing it opens that chat, reads it, and gives the tab its title", async () => {
    const tab = (await app.chat(made))[0].id; await app.call("activate_tab", { tab });
    await until("read", async () => (await unread(made)) === 0, 10000);
    assert.match(await until("text", () => page(app, tab, "document.body.innerText")), /Two flights found/);
    assert.equal((await app.active()).title, "Travel plans");
  }],
  ["an open chat follows a new title", async () => {
    await seed({ op: "title", id: made, text: "Goa trip" });
    await until("title", async () => (await app.chat(made))[0].title === "Goa trip");
  }],
  ["a loaded chat in the background stays unread", async () => {
    await app.call("activate_tab", { tab: (await app.chat(ids.budget))[0].id });
    await until("budget read", async () => (await unread(ids.budget)) === 0, 10000);
    await seed({ op: "say", id: made, text: "Hotel booked." }); await sleep(1200);
    assert.equal(await unread(made), 1);
  }],
  ["Helm's page follows Ardia's Light / Dark setting, open or reloaded", async () => {
    const tab = (await app.active()).id, theme = () => page(app, tab, "document.documentElement.dataset.theme");
    const script = (await app.call("extensions.list")).find((item) => item.name === "Helm page scripts");
    assert.equal(script?.enabled, true);
    assert.equal(script.pinned, false);
    for (const appearance of ["dark", "light", "dark"]) {
      await app.call("settings.set", { values: { appearance } });
      await until(appearance, async () => (await theme()) === appearance, 4000);
      const canvas = await page(app, tab, "getComputedStyle(document.querySelector('[data-popout-shell]')).backgroundColor");
      assert.equal(canvas, appearance === "dark" ? "rgb(28, 32, 36)" : "rgb(246, 248, 250)");
    }
    await app.call("tabs.reload", { tab }); await sleep(500); await until("dark after a reload", async () => (await theme()) === "dark", 6000);
    await app.call("settings.set", { values: { appearance: "light" } }); await until("light", async () => (await theme()) === "light");
  }],
  ["a task's chat is named without the key Helm puts before it, asleep and loaded; the same words typed by a person stay", async () => {
    const { task } = await rpc("tasks.create", { title: "Move a booking" }), { thread } = await rpc("threads.create", { kind: "side_chat", title: "", taskId: task.id });
    assert.equal(thread.title, `${task.key}: Move a booking`); await seed({ op: "say", id: thread.id, text: "Done." });
    const tab = await until("its tab", async () => (await app.chat(thread.id))[0]); assert.equal(tab.title, "Move a booking");
    await app.call("activate_tab", { tab: tab.id }); await until("its page", () => page(app, tab.id, "!!document.querySelector('textarea')")); await sleep(500); assert.equal(await page(app, tab.id, "document.title"), "Move a booking"); assert.ok((await page(app, tab.id, "document.body.innerText")).includes(task.key));
    const { id } = await seed({ op: "chat", text: `${task.key}: a word about this` }); await seed({ op: "say", id, text: "Yes?" }); assert.equal((await until("the other tab", async () => (await app.chat(id))[0])).title, `${task.key}: a word about this`);
    for (const one of [tab, (await app.chat(id))[0]]) await app.call("close_tab", { tab: one.id });
  }],
  ["a sleeping chat renamed in Helm, for the picture", async () => { await seed({ op: "title", id: ids.release, text: "Deploy checklist" }); await sleep(400); app.shot(`${app.dir}/e-marks.png`); }],
  ["closing a chat's tab reads it and keeps it away until there is news", async () => {
    await app.call("close_tab", { tab: (await app.chat(made))[0].id });
    await until("read", async () => (await unread(made)) === 0);
    await seed({ op: "title", id: ids.hindi, text: "नई शुरुआत २" }); await sleep(700);
    assert.equal((await app.chat(made)).length, 0);
    await seed({ op: "say", id: made, text: "Visa needed?" });
    await until("back", async () => (await app.chat(made)).length === 1);
  }],
  ["New Chat opens one draft, and its first message turns the tab into that chat", async () => {
    await app.command("helm.newChat"); await until("draft", async () => (await app.active()).url.endsWith("#new"));
    await app.command("helm.newChat"); await sleep(400);
    assert.equal((await app.tabs()).filter((tab) => tab.url.endsWith("#new")).length, 1);
    const draft = (await app.active()).id;
    await until("composer", () => page(app, draft, "!!document.querySelector('textarea') && (document.querySelector('textarea').focus(), document.activeElement.tagName === 'TEXTAREA')"));
    await page(app, draft, ["Input.insertText", { text: "Plan the launch party" }], ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }], ["Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }]);
    const tab = await until("chat address", async () => { const now = await app.active(); return /#thread=/.test(now.url) && now; }, 10000);
    await sleep(800); assert.equal((await app.tabs()).filter((item) => item.url === tab.url).length, 1);
    return (await app.active()).title;
  }],
  ["archiving a chat closes its tab", async () => {
    await rpc("threads.archive", { threadId: made }); await until("gone", async () => (await app.chat(made)).length === 0);
  }],
  ["helmd going away and coming back", async () => {
    run("helmd-scratch", ["stop"]); await sleep(500); app.shot(`${app.dir}/e-offline.png`);
    run("helmd-scratch", ["start"], { KEEP: "1" });
    await sleep(300); const fresh = (await seed({ op: "chat", text: "After restart" })).id; await seed({ op: "say", id: fresh, text: "hi" });
    await until("reconnected", async () => (await app.chat(fresh)).length === 1, 12000);
  }],
]);
