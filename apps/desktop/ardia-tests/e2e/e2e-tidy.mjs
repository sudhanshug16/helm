// Ardia closes tabs nobody used for a while, if the person wants that. A chat with news must not be marked read by it.
import assert from "node:assert/strict";
import { ardia, named, rpc, seed, sleep, suite, unread, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), ids = await seed({ op: "ids" });
await until("chats", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4, 20000); await sleep(1000);
const chats = async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).map((tab) => tab.url.split("#thread=")[1]);
await suite([
  ["a chat with something new survives the clean-up unread, one that was read goes", async () => {
    // Every chat of the seed is running, waiting or unread; the login one gets read.
    await rpc("threads.markRead", { threadId: ids.login }); await until("read", async () => await unread(ids.login) === 0);
    await seed({ op: "say", id: ids.budget, text: "Something new." }); await until("unread", async () => await unread(ids.budget) > 0);
    const count = await unread(ids.budget), [was] = await app.chat(ids.budget);
    await app.call("settings.set", { values: { cleanUpInactiveTabsAfterMinutes: 0.03 } });
    await until("its tab was closed", async () => !(await app.tabs()).some((tab) => tab.id === was.id), 12000);
    await app.call("settings.set", { values: { cleanUpInactiveTabsAfterMinutes: null } });
    await until("its tab came back", async () => (await app.chat(ids.budget)).length === 1); await sleep(800);
    assert.ok(await unread(ids.budget) >= count, "still unread"); assert.equal((await app.chat(ids.login)).length, 0);
  }],
  ["with a private window in front it comes back where it was, and never in there", async () => {
    const windows = () => app.call("tabs.list").then((tabs) => new Set(tabs.map((tab) => tab.window))), [was] = await app.chat(ids.budget);
    app.keys("ctrl", "shift", "n"); await sleep(2500); app.shot(`${app.dir}/private.png`);
    await app.call("settings.set", { values: { cleanUpInactiveTabsAfterMinutes: 0.03 } });
    await until("its tab was closed", async () => !(await app.tabs()).some((tab) => tab.id === was.id), 12000);
    await app.call("settings.set", { values: { cleanUpInactiveTabsAfterMinutes: null } });
    await until("its tab came back", async () => (await app.chat(ids.budget)).length === 1); await sleep(2500);
    const back = await app.chat(ids.budget); assert.equal(back.length, 1); assert.equal(back[0].window, was.window); return `${(await windows()).size} window(s) seen`;
  }],
  ["closing it by hand still means done", async () => {
    const [tab] = await app.chat(ids.budget); await app.call("close_tab", { tab: tab.id }); await until("read", async () => await unread(ids.budget) === 0); await sleep(1200); assert.ok(!(await chats()).includes(ids.budget));
  }],
]);
