// New Chat before helmd answers: nothing typed there is lost, and a message sent there goes out once, when helmd is back.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { ardia, HELM, named, page, root, rpc, run, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), web = process.env.WEB;
await until("Ardia", app.tabs, 15000);

const NEW = `${HELM}/app/?popout=section:agents&bare=1#new`;
const FIELD = "document.querySelector('[data-draft-chat] textarea')";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
/** helmd is stopped, but its address still hands out the page's files, as if it had stopped right after. Everything else gets no answer. */
async function away() {
  run("helmd-scratch", ["stop"]);
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, HELM).pathname;
    if (!path.startsWith("/app/")) return void req.socket.destroy();
    const name = normalize(path.slice("/app/".length) || "index.html");
    const body = name.startsWith("..") ? undefined : await readFile(join(web, name)).catch(() => undefined);
    res.writeHead(body ? 200 : 404, { "content-type": TYPES[extname(name)] ?? "application/octet-stream", "cache-control": "no-cache" }); res.end(body);
  });
  await until("the port", () => new Promise((done, fail) => { server.once("error", fail); server.listen(Number(new URL(HELM).port), "127.0.0.1", () => { server.off("error", fail); done(true); }); }));
  return () => new Promise((done) => { server.close(done); server.closeAllConnections(); });
}
/** The same data again. Doesn't block, so the keyboard can go on meanwhile. */
const back = () => new Promise((done, fail) => spawn(`${root}tools/helmd-scratch`, ["start"], { env: { ...process.env, KEEP: "1" }, stdio: "ignore" })
  .on("error", fail).on("exit", (code) => code ? fail(new Error(`helmd-scratch start: ${code}`)) : done()));
const type = (text) => app.keys("type", text);
const open = async (url) => { const { tab } = await app.call("new_tab", { url }); await app.call("activate_tab", { tab }); return tab; };
/** A New Chat page with helmd away, its field with the keyboard. */
const early = async () => { const tab = await open(NEW); await sleep(900); await until("its field", () => page(app, tab, `document.activeElement === ${FIELD} && !!${FIELD}`)); return tab; };
const line = (tab, words) => until(words, () => page(app, tab, `(document.querySelector("[data-new-chat-line]")?.textContent ?? "").includes(${JSON.stringify(words)})`));
const takeBack = (tab) => page(app, tab, `[...document.querySelectorAll("[data-new-chat-line] button")].find((item) => item.textContent === "Take back").click()`);
const live = (tab) => until("live", () => page(app, tab, `!!document.querySelector("[data-model-switcher]")`), 30000);
const chats = async (title) => (await rpc("threads.list", { limit: 200 })).items.filter((item) => item.kind === "side_chat" && item.title.startsWith(title));
/** Exactly one chat with one message of the person's. Looked at twice: a second one could come late. */
const once = async (words) => {
  await until(`the chat "${words}"`, async () => (await chats(words)).length, 30000);
  for (const pause of [0, 1500]) {
    await sleep(pause); const found = await chats(words); assert.equal(found.length, 1);
    const mine = (await rpc("threads.messages", { threadId: found[0].id, limit: 50 })).items.filter((item) => item.authorType === "owner");
    assert.deepEqual(mine.map((item) => item.content), [words]); if (pause) return mine[0];
  }
};
const at = (tab, match) => until(String(match), async () => { const now = await app.active(); return now.id === tab && match.test(now.url); }, 30000);

// Ardia's first web page after it starts can take many seconds by itself. That isn't what is looked at here.
const first = await open(NEW); await until("the first page", () => page(app, first, `!!document.querySelector("[data-model-switcher]")`), 40000); await app.call("close_tab", { tab: first });

await suite([
  ["sent while Helm isn't running: the page waits, then the chat opens with one message", async () => {
    const stop = await away(), tab = await early(); type("plan the harvest"); app.keys("Return"); await line(tab, "Waiting for Helm");
    await sleep(700); app.shot(`${app.dir}/newchat-waiting.png`); await stop(); await back(); await at(tab, /#thread=/); await once("plan the harvest"); await app.call("close_tab", { tab });
  }],
  ["with a file added early: it goes up first, then Enter sends both", async () => {
    const stop = await away(), tab = await early();
    await page(app, tab, `(() => { const data = new DataTransfer(); data.items.add(new File(["three sacks"], "notes.txt", { type: "text/plain" })); ${FIELD}.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); })()`);
    await until("the file", () => page(app, tab, "/notes\\.txt/.test(document.body.innerText)")); type("read the notes"); await stop(); await back();
    await until("ready to send", () => page(app, tab, `!!document.querySelector('[data-draft-chat] button[type=submit][data-ready]')`), 30000); app.keys("Return"); await at(tab, /#thread=/);
    const message = await once("read the notes"); assert.deepEqual(message.attachments.map((item) => item.name), ["notes.txt"]);
    assert.equal(await (await fetch(`${HELM}${message.attachments[0].url}`)).text(), "three sacks"); await app.call("close_tab", { tab });
  }],
  ["taken back, or the page reloaded: the words are in the field and not sent", async () => {
    const stop = await away(), tab = await early(); type("never mind"); app.keys("Return"); await line(tab, "Waiting for Helm");
    await page(app, tab, `[...document.querySelectorAll("[data-new-chat-line] button")].find((item) => item.textContent === "Take back").click()`);
    const there = (more = "true") => until("the words", () => page(app, tab, `${FIELD}?.value === "never mind" && !${FIELD}.disabled && ${more}`), 10000);
    await there(`document.activeElement === ${FIELD}`); app.keys("Return"); await line(tab, "Waiting for Helm"); await page(app, tab, "setTimeout(() => location.reload())"); await sleep(1200); await there();
    await stop(); await back(); await until("live", () => page(app, tab, `!!document.querySelector("[data-model-switcher]")`), 30000); await sleep(1000); assert.equal((await chats("never mind")).length, 0); await app.call("close_tab", { tab });
  }],
  ["typing while the page goes live loses no letter and no focus, and the field stays where it is", async () => {
    const stop = await away(), tab = await early(), place = `JSON.stringify(${FIELD}.getBoundingClientRect())`, before = await page(app, tab, `window.early = ${FIELD}, ${place}`);
    await stop(); const started = back(); let typed = "";
    for (let after = 0, tries = 0; after < 3; tries++) {
      assert.ok(tries < 150, "it goes live"); const word = String(tries % 10); type(word); typed += word; await sleep(60);
      if (await page(app, tab, `!!document.querySelector("[data-model-switcher]")`)) after++;
    }
    await started; await until("every letter", () => page(app, tab, `${FIELD}.value === ${JSON.stringify(typed)}`)); assert.equal(await page(app, tab, `document.activeElement === window.early && window.early === ${FIELD}`), true);
    // It grows by a line when the words fill one.
    if (typed.length < 60) assert.equal(await page(app, tab, place), before); await app.call("close_tab", { tab }); return `${typed.length} letters`;
  }],
]);
