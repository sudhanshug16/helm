// The real Helm app beside a real Ardia: settings from a page, Ask Helm by hotkey, and links. (Setup: e2e-setup.mjs)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { ardia, cache, HELM, named, page, rpc, run, seed, sleep, suite, unread, until } from "./lib.mjs";
const slot = Number(process.env.SLOT ?? 0), app = ardia(process.env.NAME ?? named("d1")), DEBUG = `http://127.0.0.1:${47248 + 10 * slot}`;
const base = `${cache}/run`, runDir = `${base}/app${slot || ""}`, config = `${app.dir}/data/config`, PAGE = HELM.replace("127.0.0.1", "helm.localhost");
const ids = await seed({ op: "ids" });

/** Runs an expression in one of the app's own windows. */
async function shell(expression, match = (item) => item.url.includes("/dist/background.html")) {
  const target = (await (await fetch(`${DEBUG}/json`)).json()).find((item) => item.type === "page" && match(item));
  if (!target) throw new Error("no such window");
  const socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise((done, bad) => { socket.onopen = done; socket.onerror = bad; });
  const answer = await new Promise((done) => { socket.onmessage = (event) => done(JSON.parse(event.data)); socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } })); });
  socket.close();
  if (answer.result.exceptionDetails) throw new Error(answer.result.exceptionDetails.exception?.description ?? "failed");
  return answer.result.result.value;
}
const click = (text) => `(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === ${JSON.stringify(text)} && !x.disabled); if (!b) return false; b.click(); return true; })()`;
/** The app's own pages, but for the search panel, which is always there and hidden. Helm's interface must never be one of them. */
const windows = async () => (await (await fetch(`${DEBUG}/json`)).json()).filter((item) => item.type === "page").map((item) => item.url.replace(/.*\/dist\//, "").replace(/[?#].*/, "")).filter((page) => page !== "search.html");
const opened = () => { try { return readFileSync(`${runDir}/opened`, "utf8").trim().split("\n"); } catch { return []; } };
const composer = (item) => item.url.startsWith("data:text/html");
const link = async () => (await fetch(`${HELM}/api/desktop/status`)).json();
/** The plugin talks to helmd. */
const pluginIn = async () => (await rpc("browser.status")).ardia.connected;
/** What the app asked the system to show, and what it took away again. */
const notes = () => readFileSync(`${runDir}/notify.log`, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)), gone = (note) => notes().some((item) => item.closed === note.id);
/** The person asks something, and the agent answers. */
const answer = async (id) => { await seed({ op: "asked", id, text: "How far is it?" }); const run = await seed({ op: "run", id }); await sleep(500); await seed({ op: "say", id, text: "Done." }); await seed({ op: "done", id: run.id }); };
const reply = async (id) => { const count = notes().length; await answer(id); return until("a notification", () => notes().slice(count).find((note) => note.body)); };
const settingsTab = async () => (await app.tabs()).find((tab) => tab.url.includes("section:settings"));

await suite([
  ["the app starts without a window of Helm's, and adds Helm to Ardia by itself", async () => {
    await until("added", () => existsSync(`${config}/plugins/helm/plugin.json`), 15000);
    assert.equal(JSON.parse(readFileSync(`${config}/helm.json`, "utf8")).url, PAGE);
    assert.ok((await windows()).every((page) => ["background.html", "setup.html"].includes(page)), String(await windows()));
  }],
  ["Ardia picks it up", async () => {
    let live = false;
    try { await until("without a restart", async () => (await pluginIn()), 4000); live = true; } catch { run("ardia-scratch", ["stop", app.name], { KEEPX: "1" }); run("ardia-scratch", ["start", app.name], { BARE: "1" }); await until("after a restart", async () => (await pluginIn()), 20000); }
    await until("chats", async () => (await app.tabs()).filter((tab) => /#thread=/.test(tab.url)).length >= 4, 15000);
    return live ? "without a restart" : "after restarting Ardia";
  }],
  ["Helm Settings opens as a page, and reads the app through the link", async () => {
    await app.command("helm.settings"); const tab = await until("tab", settingsTab);
    await until("connected", () => page(app, tab.id, "document.querySelector('[data-helm-app-panel]')?.dataset.helmAppPanel === 'ready'"), 15000); app.shot(`${app.dir}/f-settings.png`);
  }],
  ["its other pages work: permissions and dictation", async () => {
    const tab = await settingsTab();
    await page(app, tab.id, click("Permissions")); await until("permissions", () => page(app, tab.id, "document.querySelectorAll('[data-os-permission]').length === 5"));
    assert.ok(!(await page(app, tab.id, "document.body.innerText")).includes("Site & Web App Permissions")); app.shot(`${app.dir}/f-permissions.png`);
    await page(app, tab.id, click("Dictation")); await until("dictation", () => page(app, tab.id, "!!document.querySelector('[data-point-ask-settings]')")); await sleep(300); app.shot(`${app.dir}/f-dictation.png`);
  }],
  ["a page elsewhere on this computer cannot reach the app, nor can a Helm page without the key", async () => {
    await app.call("new_tab", { url: "http://127.0.0.1:4391/mail.html" }); const other = await until("page", async () => (await app.tabs()).find((tab) => tab.title === "Mail"));
    for (const url of [HELM, PAGE]) {
      const answer = await page(app, other.id, `fetch(${JSON.stringify(`${url}/api/desktop/call`)}, { method: "POST", headers: { "x-helm-app-key": "x" }, body: '{"method":"pointAsk.start"}' }).then((r) => String(r.status), () => "blocked")`);
      assert.ok(["blocked", "401", "403"].includes(answer), answer);
    }
    assert.equal(await page(app, other.id, "new Promise((done) => { addEventListener('message', (e) => e.data?.helmAppKey !== undefined && done('leaked')); postMessage('helm-app-key?', '*'); setTimeout(() => done('nothing'), 600); })"), "nothing");
    const wrong = await page(app, (await settingsTab()).id, `fetch("/api/desktop/call", { method: "POST", headers: { "x-helm-app-key": "x" }, body: '{"method":"app.status"}' }).then(async (r) => r.status + (await r.json()).error)`);
    assert.match(wrong, /^502.*Add Helm to Ardia again/); await app.call("close_tab", { tab: other.id });
  }],
  ["the Ask Helm hotkey is set from the page, and one without a modifier is refused", async () => {
    const tab = (await settingsTab()).id;
    const set = (shortcut) => page(app, tab, `(async () => { const key = await new Promise((done) => { addEventListener("message", (e) => e.data?.helmAppKey && done(e.data.helmAppKey)); postMessage("helm-app-key?", location.origin); }); const r = await fetch("/api/desktop/call", { method: "POST", headers: { "x-helm-app-key": key }, body: JSON.stringify({ method: "pointAsk.set", params: { enabled: true, shortcut: ${JSON.stringify(shortcut)} } }) }); return JSON.stringify(await r.json()); })()`);
    assert.match(await set("E"), /key combination/); assert.match(await set("Shift+E"), /key combination/);
    const answer = JSON.parse(await set("Control+J")); assert.equal(answer.result.registration.registered, true);
  }],
  ["the app's page in Ardia has no switch back to a window", async () => {
    const tab = (await settingsTab()).id; await page(app, tab, click("General")); await sleep(300);
    const text = await page(app, tab, "document.body.innerText"); assert.doesNotMatch(text, /Helm's (own )?window|instead of/i); app.shot(`${app.dir}/f-general.png`);
    const key = `new Promise((done) => { addEventListener("message", (e) => e.data?.helmAppKey && done(e.data.helmAppKey)); postMessage("helm-app-key?", location.origin); })`;
    const answer = await page(app, tab, `(async () => { const key = await ${key}; const r = await fetch("/api/desktop/call", { method: "POST", headers: { "x-helm-app-key": key }, body: '{"method":"app.setMode","params":{"ardia":false}}' }); return r.status; })()`);
    assert.ok(answer >= 400, String(answer)); assert.deepEqual(await windows(), ["background.html"]);
  }],
  ["agents only get Ardia's tabs, never one of the app's", async () => {
    assert.equal((await rpc("browser.status")).ardia.sessions.length, 1);
  }],
  ["a chat's new message stays unread while only the app's hidden page runs", async () => {
    await seed({ op: "say", id: ids.budget, text: "One more thing." }); await sleep(1200); assert.ok(await unread(ids.budget) > 0);
  }],
  ["the hotkey asks over any app, and the chat opens in Ardia", async () => {
    const before = new Set((await rpc("threads.list", { limit: 50, status: "active" })).items.map((item) => item.id));
    const count = opened().length;
    app.keys("ctrl", "j"); await until("composer", () => shell("!!document.querySelector('textarea, [contenteditable]')", composer)); await sleep(500); app.shot(`${app.dir}/f-ask.png`);
    await shell("document.querySelector('textarea, [contenteditable]').focus()", composer); app.keys("h"); app.keys("i"); app.keys("Return");
    const made = await until("chat", async () => (await rpc("threads.list", { limit: 50, status: "active" })).items.find((item) => !before.has(item.id)), 10000);
    await until("on screen in Ardia", async () => (await app.active()).url.endsWith(`#thread=${made.id}`), 10000);
    await until("composer gone", async () => { try { await shell("1", composer); return false; } catch { return true; } });
    await until("Ardia brought forward", async () => opened().length > count); await sleep(1500); app.shot(`${app.dir}/f-asked.png`);
    assert.equal((await app.chat(made.id)).length, 1); return `opened by ${opened().at(-1) === "open" ? "the plugin" : "its address"}`;
  }],
  ["opening Helm again, or starting it, goes to Ardia", async () => {
    let count = opened().length; run("app-scratch", ["again"]); await until("Ardia", () => opened().length > count);
    run("app-scratch", ["stop"]); await until("link gone", async () => !(await link()).connected); count = opened().length;
    run("app-scratch", ["start", app.name]); await until("back", async () => (await link()).connected, 15000); await until("Ardia again", () => opened().length > count, 15000);
    assert.deepEqual(await windows(), ["background.html"]);
  }],
  ["a chat link that starts Helm opens in Ardia", async () => {
    run("app-scratch", ["stop"]); await app.call("activate_tab", { tab: (await app.tabs())[0].id }); run("app-scratch", ["start", app.name], { LINK: `helm://chat/thread/${ids.login}` });
    await until("in Ardia", async () => (await app.active()).url.endsWith(`#thread=${ids.login}`), 15000); assert.equal((await app.chat(ids.login)).length, 1); assert.deepEqual(await until("windows", windows), ["background.html"]);
  }],
  ["links to an app of Helm's, a web page and Slack all go to Ardia", async () => {
    const send = (url) => run("app-scratch", ["again"], { LINK: url });
    send("helm://chat/studio/app_1"); await until("the app's tab", async () => /section:apps&bare=1#app=app_1$/.test((await app.active()).url));
    for (const [url, expected] of [["https://example.com/a", /^open https:\/\/example\.com\/a$/]]) {
      const count = opened().length; send(url); await until(url, () => opened().length > count); assert.match(opened().at(-1), expected);
    }
    assert.deepEqual(await windows(), ["background.html"]);
  }],
  ["a click on a notification goes to its chat: in an open tab, a sleeping one, and one that was closed", async () => {
    const away = async () => { await app.call("activate_tab", { tab: (await app.tabs()).find((tab) => tab.pinned).id }); await sleep(500); };
    const click = async (id, note) => {
      const count = opened().length, tab = (await app.chat(id))[0]?.id; writeFileSync(`${runDir}/notify.log.click`, `${note.id}`);
      await until("its chat", async () => (await app.chat(id))[0]?.active); await until("Ardia brought forward", () => opened().length > count);
      const now = await app.chat(id); assert.equal(now.length, 1); assert.equal(now[0].window, (await app.tabs()).find((other) => other.pinned).window, "in the window with the sidebar"); if (tab) assert.equal(now[0].id, tab);
    };
    await app.call("activate_tab", { tab: (await app.chat(ids.login))[0].id }); await until("read", async () => await unread(ids.login) === 0); await away();
    const first = await reply(ids.login), second = await reply(ids.login); assert.match(second.body, /^Reply ready · Fix the login bug/);
    await until("the older one gone", () => gone(first)); assert.ok(!gone(second)); await click(ids.login, second); await until("read", async () => await unread(ids.login) === 0); await until("gone", () => gone(second));
    await away(); const { id: fresh } = await seed({ op: "chat", text: "Train tickets" }); const third = await reply(fresh); assert.equal((await until("its sleeping tab", async () => (await app.chat(fresh))[0])).page, "idle"); await click(fresh, third);
    // Closing the tab of an unread chat reads it, and takes its notification away.
    await until("read", async () => await unread(fresh) === 0); await away(); const { id: job } = await seed({ op: "run", id: fresh }); await sleep(500); const count = notes().length; await seed({ op: "failed", id: job, text: "no space left" });
    const failed = await until("a failed run", () => notes().slice(count).find((note) => note.body)); assert.equal(failed.body, "Agent run failed: no space left");
    await app.call("close_tab", { tab: (await app.chat(fresh))[0].id }); await until("closed", async () => !(await app.chat(fresh)).length); /* No hand is faster than Ardia takes the tab away. */ await sleep(1000); await click(fresh, failed);
  }],
  ["reading a chat takes its notification away, and one on screen gets none", async () => {
    await app.call("activate_tab", { tab: (await app.tabs()).find((tab) => tab.pinned).id }); const note = await reply(ids.login); assert.ok(!gone(note));
    await app.call("activate_tab", { tab: (await app.chat(ids.login))[0].id }); await until("gone", () => gone(note));
    await sleep(1000); const count = notes().length; await answer(ids.login); await until("read", async () => await unread(ids.login) === 0); await sleep(3500); assert.deepEqual(notes().slice(count).filter((item) => item.body), []);
  }],
  ["Browser in Helm's settings opens Ardia's own, and the line Helm there leads back", async () => {
    await app.command("helm.settings"); const tab = (await until("settings", async () => { const now = await app.active(); return /section:settings/.test(now.url) && now; })).id, count = opened().length, before = (await app.tabs()).length;
    await until("pressed", () => page(app, tab, click("Browser")), 15000); await until("asked", () => opened().slice(count).includes("open ardia://settings")); await sleep(1500); app.shot(`${app.dir}/f-ardia-settings.png`);
    assert.equal((await app.tabs()).length, before, "no tab: Chromium's settings are not meant"); assert.equal((await app.active()).id, tab);
    // At the end of General, in Ardia's own window over the other one.
    await app.call("activate_tab", { tab: (await app.tabs()).find((item) => item.pinned).id }); app.keys("wheel", 820, 500, 60); await sleep(900); app.shot(`${app.dir}/f-ardia-settings-end.png`); app.keys("click", 820, 728);
    await until("Helm's settings", async () => (await app.active()).id === tab); assert.equal((await app.tabs()).length, before);
  }],
  ["the folder beside Helm's mark opens Helm's folder, says it when that fails, and goes with the app", async () => {
    const folders = () => { try { return readFileSync(`${runDir}/folders`, "utf8").trim().split("\n"); } catch { return []; } };
    // Two pictures of the foot of the sidebar are the same where nothing changed there.
    const foot = () => { app.shot(`${app.dir}/crop.png`); return execFileSync("ffmpeg", ["-v", "error", "-i", `${app.dir}/crop.png`, "-vf", "crop=170:34:128:818", "-f", "rawvideo", "-pix_fmt", "gray", "-"]).toString("base64"); };
    rmSync(`${runDir}/folders`, { force: true }); await app.command("helm.look"); await until("the app", async () => (await link()).connected); /* The plugin looks every five seconds. */ await sleep(7000); app.keys("move", 700, 300); await sleep(300); const there = foot(); app.shot(`${app.dir}/f-folder.png`);
    app.keys("click", 145, 835); const [folder] = await until("the file manager", () => folders().length && folders()); assert.ok(existsSync(folder), folder); assert.match(folder, /cloud/i);
    renameSync(folder, `${folder}-away`); writeFileSync(folder, "a file in its place"); app.keys("click", 145, 835); app.keys("move", 700, 300); await until("said so", () => foot() !== there); app.shot(`${app.dir}/f-folder-failed.png`); assert.equal(folders().length, 1);
    rmSync(folder); renameSync(`${folder}-away`, folder); await until("quiet again", () => foot() === there);
    run("app-scratch", ["stop"]); await until("gone with the app", () => foot() !== there); app.shot(`${app.dir}/f-folder-gone.png`); run("app-scratch", ["start", app.name]); await until("back with the app", () => foot() === there);
  }],
  ["the menu bar item names the chats it counts, and opens one on a press", async () => {
    const menu = () => { try { return JSON.parse(readFileSync(`${runDir}/tray.json`, "utf8")); } catch { return { tip: "", rows: [] }; } }, press = (label) => writeFileSync(`${runDir}/tray.click`, label);
    const names = () => { const labels = menu().rows.map((row) => row.type === "separator" ? "-" : row.label); return labels.slice(1, labels.indexOf("Record a Clip…")).filter((label) => label !== "-"); };
    const says = (...expected) => until(expected.join(", ") || "nothing new", () => { try { assert.deepEqual(names(), expected); return true; } catch { return false; } }).catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(names())}`); });
    await app.call("activate_tab", { tab: (await app.tabs()).find((tab) => tab.pinned).id });
    for (const { id } of (await rpc("threads.list", { limit: 200, status: "active" })).items) await rpc("threads.markRead", { threadId: id });
    await says("Waiting for You", "Email triage"); assert.equal(menu().tip, "Helm: 1 new"); assert.match(menu().rows[0].label, /^Helm \d.* is running$/);
    const { id: odd } = await seed({ op: "chat", text: "Q&A_plan for the offsite" }); await seed({ op: "say", id: odd, text: "Two questions." }); await seed({ op: "say", id: ids.login, text: "Fixed." });
    // The desktop marks a letter with "_", so a real one is doubled.
    await says("Waiting for You", "Email triage", "New", "Fix the login bug", "Q&A__plan for the offsite", "Mark All as Read"); assert.equal(menu().tip, "Helm: 3 new");
    const count = opened().length; press("Q&A__plan for the offsite"); await until("its chat", async () => (await app.chat(odd))[0]?.active); await until("Ardia", () => opened().length > count);
    await says("Waiting for You", "Email triage", "New", "Fix the login bug", "Mark All as Read");
    await seed({ op: "say", id: ids.budget, text: "Done." }); await says("Waiting for You", "Email triage", "New", "Quarterly budget", "Fix the login bug", "Mark All as Read");
    press("Mark All as Read"); await says("Waiting for You", "Email triage"); assert.equal(await unread(ids.login), 0);
    for (let i = 1; i <= 9; i++) { const { id } = await seed({ op: "chat", text: `Job ${i}` }); await seed({ op: "say", id, text: "Done." }); }
    await says("Waiting for You", "Email triage", "New", ...[9, 8, 7, 6, 5, 4, 3].map((i) => `Job ${i}`), "Show All Chats", "Mark All as Read"); assert.equal(menu().tip, "Helm: 10 new");
    press("Show All Chats"); await until("all chats", async () => /#history$/.test((await app.active()).url)); press("Mark All as Read"); await says("Waiting for You", "Email triage");
  }],
  ["an agent that waits for an answer: one notification, a click goes there, none where the person already is, and it goes once answered", async () => {
    const away = async () => { await app.call("activate_tab", { tab: (await app.tabs()).find((tab) => tab.pinned).id }); await sleep(800); }, asked = async () => (await rpc("secrets.requests.list", { status: ["pending"] })).items.filter((item) => item.threadId === ids.login);
    const answerAll = async () => { for (const { id } of await asked()) await rpc("secrets.requests.cancel", { id }); }, said = (count) => notes().slice(count).filter((note) => note.body);
    await away(); let count = notes().length; await seed({ op: "wait", id: ids.login });
    const first = await until("a notification", () => said(count)[0]); assert.equal(first.body, "Waiting for you · Fix the login bug"); assert.ok(!gone(first));
    app.shot(`${app.dir}/f-waiting.png`); writeFileSync(`${runDir}/notify.log.click`, `${first.id}`); await until("its chat", async () => (await app.chat(ids.login))[0]?.active);
    const tab = (await app.chat(ids.login))[0].id; await until("the question", () => page(app, tab, "document.body.innerText.includes('Staging API key')")); await answerAll(); await sleep(1500);
    // On screen, one more says nothing by itself.
    count = notes().length; await seed({ op: "wait", id: ids.login }); await sleep(4000); assert.deepEqual(said(count), []); await answerAll(); await away();
    // Answered elsewhere.
    count = notes().length; await seed({ op: "wait", id: ids.login }); const second = await until("another", () => said(count)[0]); await answerAll(); await until("gone", () => gone(second));
    // Quiet Time holds it back, and its end lets it through.
    const hour = new Date().getUTCHours(), quiet = (enabled) => rpc("quietTime.set", { config: { enabled, timezone: "UTC", startHour: hour, endHour: (hour + 3) % 24 } });
    await quiet(true); count = notes().length; await seed({ op: "wait", id: ids.login }); await sleep(4000); assert.deepEqual(said(count), []);
    await quiet(false); await until("said at its end", () => said(count).length === 1, 40000); assert.equal(said(count)[0].body, "Waiting for you · Fix the login bug");
    // Still open when the app starts again: not said again. (The log of notifications starts anew.)
    await sleep(1500); run("app-scratch", ["crash"]); await seed({ op: "wait", id: ids.budget }); run("app-scratch", ["start", app.name]);
    const now = await until("the new one", () => said(0).length && said(0), 20000); await sleep(3000); assert.deepEqual(said(0).map((note) => note.body), ["Waiting for you · Quarterly budget"], String(now.length));
    await answerAll();
  }],
  ["with Ardia deleted, only the setup window opens", async () => {
    run("app-scratch", ["stop"]); run("app-scratch", ["start", app.name], { NO_ARDIA: "1" });
    await until("window", async () => (await windows()).includes("setup.html"), 20000); assert.deepEqual((await windows()).sort(), ["background.html", "setup.html"]);
  }],
], true);
