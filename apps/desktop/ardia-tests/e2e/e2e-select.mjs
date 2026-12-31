// Selecting text in a long, busy chat, and Cite: with a real mouse, while everything around it goes on.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { ardia, named, page, rpc, run, seed, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), pictures = process.env.PICTURES;
const plugin = () => until("the plugin", () => app.command("helm.look").then(() => true, () => false));
const searches = async () => (await app.call("settings.get")).showSelectionSearch, restart = async (between = () => {}) => { run("ardia-scratch", ["stop", app.name]); /* It counts being stopped like this as a crash, and after two starts no plugin. */ rmSync(`${app.dir}/data/PluginsV3/crash-guard.json`, { force: true }); rmSync(`${app.dir}/data/PluginsV3/safe-mode.json`, { force: true }); between(); run("ardia-scratch", ["start", app.name]); await until("Ardia", app.tabs); };
await until("chats", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4);
let id, tab, runId, dx, dy; const js = (code) => page(app, tab, code), shot = (name) => pictures && app.shot(`${pictures}/${name}.png`);
const LIST = "document.querySelector('[data-thread-transcript]')", STREAM = "msg_01KDTT0000000000000000BVSY";
const selected = () => js("String(getSelection())"), clear = () => js("getSelection().removeAllRanges(); 0");
/** Where a paragraph of a finished answer is on the screen: the last whole one, or the last in what `within` finds. */
const paragraph = (within = "[data-message-role=agent]") => until("a paragraph in sight", async () => {
  const found = JSON.parse(await js(`(() => { const box = ${LIST}.getBoundingClientRect(); const p = [...document.querySelectorAll(${JSON.stringify(`${within} .markdown p`)})].filter((e) => { const r = e.getBoundingClientRect(); return r.height > 30 && r.top > box.top + 30 && r.bottom < box.bottom - 30; }).at(-1); if (!p) { ${LIST}.scrollTop -= 200; return "null"; } const r = p.getBoundingClientRect(); return JSON.stringify({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, text: p.innerText }); })()`));
  return found && { text: found.text, left: Math.round(found.left + dx), right: Math.round(found.right + dx), top: Math.round(found.top + dy), bottom: Math.round(found.bottom + dy) };
});
const drag = async (p) => { app.keys("move", p.left + 1, p.top + 8); app.keys("swift", p.left + 1, p.top + 8, p.right - 4, p.bottom - 6); };
const cite = () => until("Cite", async () => { const at = JSON.parse(await js("(() => { const b = document.querySelector('[data-quote-popover] button'); if (!b) return 'null'; const r = b.getBoundingClientRect(); return JSON.stringify([r.left + r.width / 2, r.top + r.height / 2]); })()")); return at && [Math.round(at[0] + dx), Math.round(at[1] + dy)]; }, 5000);
const quotes = () => js("document.querySelectorAll('[data-composer-quote]').length");
const word = (text) => seed({ op: "event", event: { type: "message.delta", threadId: id, runId, messageId: STREAM, delta: text } });

await suite([
  ["Ardia's own Search over selected text goes with a look that was on before, once, and comes back with the person's settings", async () => {
    await plugin(); await until("off", async () => await searches() === false);
    // As an earlier version of the plugin left it.
    await app.call("settings.set", { values: { showSelectionSearch: true } }); await sleep(1500);
    const file = `${app.dir}/data/PluginStorage/helm/kv.json`, look = (all) => { const value = all.look ?? all.values.look; return typeof value === "string" ? JSON.parse(value) : value; };
    await restart(() => { const all = JSON.parse(readFileSync(file, "utf8")), was = look(all); delete was.settings.showSelectionSearch; const place = all.look !== undefined ? all : all.values; place.look = typeof place.look === "string" ? JSON.stringify(was) : was; writeFileSync(file, JSON.stringify(all)); });
    await until("off by itself", async () => await searches() === false); await until("kept", () => look(JSON.parse(readFileSync(file, "utf8"))).settings.showSelectionSearch === true);
    await app.call("settings.set", { values: { showSelectionSearch: true } }); await sleep(1500); await restart(); await until("the plugin again", async () => (await app.call("commands")).some?.((item) => item.id === "helm.look" || /helm\.look/.test(JSON.stringify(item))) ?? /helm\.look/.test(JSON.stringify(await app.call("commands")))); await sleep(2500); assert.equal(await searches(), true, "the person turned it on again");
    await app.call("settings.set", { values: { showSelectionSearch: false } }); await app.command("helm.lookBack"); await until("as it was", async () => await searches() === true); await plugin(); await until("off", async () => await searches() === false);
  }],
  ["a long chat with a task and three jobs in it", async () => {
    ({ id, runId } = await seed({ op: "busy" })); tab = (await until("its tab", async () => (await app.chat(id))[0])).id; await app.call("activate_tab", { tab });
    await until("its messages", () => js("document.querySelectorAll('[data-message-role]').length > 20")); const at = new Date().toISOString();
    await js("window.__at = null; addEventListener('mousemove', (e) => { window.__at = [e.clientX, e.clientY]; }); 0");
    [dx, dy] = await until("the mouse", async () => { app.keys("move", 700, 400); await sleep(150); const seen = JSON.parse(await js("JSON.stringify(window.__at)")); return seen && [700 - seen[0], 400 - seen[1]]; });
    for (const job of [1, 2, 3]) await seed({ op: "event", event: { type: "t3.watch.updated", watch: { id: `w${job}`, serverName: "t3", t3ThreadId: `job-${job}`, t3RunId: `run-${job}`, title: `Job ${job}`, helmThreadId: id, status: "watching", t3Status: "running", createdAt: at, updatedAt: at } } });
  }],
  ["Cite shows after a drag, a double and a triple click, and a press on it lands there", async () => {
    for (const [name, select, least] of [["drag", drag, 60], ["double-click", async (p) => { app.keys("click", p.left + 60, p.top + 8); app.keys("click", p.left + 60, p.top + 8); }, 2], ["triple-click", async (p) => { for (let i = 0; i < 3; i++) app.keys("click", p.left + 60, p.top + 8); }, 60]]) {
      await clear(); const p = await paragraph(), before = await quotes(); await select(p); const button = await cite(); assert.ok((await selected()).trim().length >= least, `${name}: ${await selected()}`);
      await sleep(900); shot(`cite-${name}`); app.keys("click", ...button); await until(`${name}: a quote`, async () => await quotes() === before + 1);
    }
  }],
  ["an answer that streams in doesn't move the text under a drag, nor what is selected", async () => {
    await clear(); await js(`${LIST}.scrollTop = ${LIST}.scrollHeight; 0`); await word("The first words of the answer. "); await sleep(300); await js(`${LIST}.scrollTop = ${LIST}.scrollHeight; 0`); await sleep(200);
    const p = await paragraph(); let on = true; const more = (async () => { for (let i = 0; on; i++) { await word(`word${i}${i % 12 === 11 ? ".\n\n" : " "}`); await sleep(40); } })();
    app.keys("move", p.left + 1, p.top + 8); app.keys("hold", p.left + 1, p.top + 8, p.right - 4, p.bottom - 6); const top = await js(`${LIST}.scrollTop`); await sleep(1500); app.keys("drop");
    const text = await selected(); assert.ok(p.text.startsWith(text.trim().slice(0, 40)) && text.length <= p.text.length + 2, `selected: ${text}`); assert.equal(await js(`${LIST}.scrollTop`), top); await cite(); shot("while-it-streams");
    await sleep(1500); assert.equal(await selected(), text); assert.equal(await js(`${LIST}.scrollTop`), top); await cite();
    // Nothing selected: it follows the answer again.
    await clear(); await until("at the newest words", () => js(`${LIST}.scrollHeight - ${LIST}.scrollTop - ${LIST}.clientHeight < 60`)); on = false; await more;
  }],
  ["what is selected in an answer stays selected when the answer ends", async () => {
    const content = await js("[...document.querySelectorAll('[data-streaming] .markdown p')].map((p) => p.innerText).join('\\n\\n')"), p = await paragraph("[data-streaming]"); await drag(p); await sleep(700); const text = await selected(); assert.ok(text.length > 40, text);
    await seed({ op: "event", event: { type: "message.created", message: { id: STREAM, threadId: id, authorType: "agent", authorId: (await rpc("agents.list", {})).defaultRoleId, authorName: "Helm", content, attachments: [], toolCalls: [], runId, createdAt: new Date().toISOString() } } });
    await until("the answer ended", () => js("!document.querySelector('[data-streaming] .markdown')")); await sleep(300); assert.equal(await selected(), text); await cite(); shot("after-it-ended");
  }],
]);
