// Helm's real agent tools, driving tabs in the real Ardia through the plugin.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ardia, HELM, named, page, rpc, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), PAGES = `http://127.0.0.1:${process.env.PAGES_PORT ?? 4391}`;
const role = (await rpc("agents.list", {})).roles[0].slug;
const tool = async (name, args) => rpc("tools.call", { name, arguments: args, asRole: role });
const ok = async (name, args) => { const answer = await tool(name, args); assert.equal(answer.status, "ok", JSON.stringify(answer).slice(0, 400)); return answer.output; };
const act = async (tabId, action) => { const done = await ok("helm_browser_action", { mode: "user-chrome", tabId, action }); assert.equal(done.ok, true, `${action.kind}: ${done.error}`); return done; };
/** The refusal a step got, or a failure when it was allowed. */
const refused = async (tabId, action) => { const answer = await tool("helm_browser_action", { mode: "user-chrome", tabId, action }); assert.ok(answer.status !== "ok" || answer.output.ok === false, `allowed: ${JSON.stringify(answer).slice(0, 200)}`); return answer.output?.error ?? answer.error; };
const size = (base64) => { const b = Buffer.from(base64, "base64"); for (let i = 2; i < b.length;) { const kind = b[i + 1]; if (kind >= 0xc0 && kind <= 0xc3) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; i += 2 + b.readUInt16BE(i + 2); } };
const refOf = (snapshot, name) => { const ref = new RegExp(`${name}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snapshot)?.[1]; assert.ok(ref, `no ${name} in ${snapshot}`); return ref; };
const read = async (tabId) => (await act(tabId, { kind: "snapshot_aria" })).ariaSnapshot;
const shared = async () => (await rpc("browser.tabs", { refresh: true })).tabs;
let tab, before;
await suite([
  ["the plugin joins as the owner's browser and shares nothing by itself", async () => {
    await until("joined", async () => (await rpc("browser.status")).chrome.sessions.some((item) => item.browser === "helm-ardia"), 15000);
    assert.deepEqual(await shared(), []); before = (await app.active()).id;
  }],
  ["an agent opens a tab in the background and reads it", async () => {
    tab = (await ok("helm_browser_open", { mode: "user-chrome", url: `${PAGES}/form.html` })).tab.tabId;
    assert.equal((await app.active()).id, before);
    const seen = await until("page", async () => { const text = await read(tab); return text.includes("Order") && text; }); assert.match(seen, /button "Count"/); await sleep(300); app.shot(`${app.dir}/g-agent.png`);
  }],
  ["click, type, choose and press work without the tab in front", async () => {
    let seen = await read(tab); await act(tab, { kind: "click", ref: refOf(seen, "Count") }); await act(tab, { kind: "click", ref: refOf(seen, "Count") });
    await act(tab, { kind: "type", ref: refOf(seen, "Name"), text: "नमस्ते Helm" }); await act(tab, { kind: "select", ref: refOf(seen, "Size"), value: "Large" });
    seen = await read(tab); assert.match(seen, /pressed 2/); assert.match(seen, /\[value="Large"\]/);
    const { id } = await until("the tab's title", async () => (await app.tabs()).find((item) => item.title === "Form")); 
    assert.equal(await page(app, id, "document.querySelector('#name').value"), "नमस्ते Helm"); assert.equal((await app.active()).id, before);
  }],
  ["a dialog is reported, blocks other steps, and is answered", async () => {
    const seen = await read(tab); const asked = await act(tab, { kind: "click", ref: refOf(seen, "Send") }); assert.equal(asked.dialog?.message, "Send it?");
    assert.match(await refused(tab, { kind: "snapshot_aria" }), /dialog is open/i);
    await act(tab, { kind: "dialog", accept: true }); await until("answered", async () => /sent/.test(await read(tab)));
  }],
  ["screenshots arrive, even of a page too heavy for one message", async () => {
const light = (await act(tab, { kind: "screenshot" })).screenshot; assert.equal(light.mimeType, "image/jpeg"); const [width] = size(light.base64); assert.ok(width > 1000, `${width} wide`);
    const { id } = await until("the tab's title", async () => (await app.tabs()).find((item) => item.title === "Form")); await page(app, id, "document.body.style.height = '3000px'");
    const [, tall] = size((await act(tab, { kind: "screenshot", fullPage: true })).screenshot.base64); assert.ok(tall > 2500, `${tall} tall`); assert.ok(await page(app, id, "innerHeight") < 1000);
    await act(tab, { kind: "navigate", url: `${PAGES}/noise.html` }); await until("noise", async () => (await app.tabs()).some((item) => item.title === "Noise")); await sleep(300);
    const heavy = (await act(tab, { kind: "screenshot" })).screenshot.base64; assert.ok(heavy.length <= 480000); return `${width} px wide; heavy page ${Math.round(heavy.length / 1000)} KB at ${size(heavy)}`;
  }],
  ["back, forward and reload", async () => {
    await act(tab, { kind: "go_back" }); await until("back", async () => /Order/.test(await read(tab))); await act(tab, { kind: "go_forward" }); await until("forward", async () => (await app.tabs()).some((item) => item.title === "Noise"));
    await act(tab, { kind: "reload" }); await act(tab, { kind: "navigate", url: `${PAGES}/form.html` });
  }],
  ["password fields are left to the person", async () => {
    await act(tab, { kind: "navigate", url: `${PAGES}/login.html` }); const seen = await until("login", async () => { const text = await read(tab); return /Sign in/.test(text) && text; });
    for (const action of [{ kind: "type", ref: refOf(seen, "Password"), text: "x" }, { kind: "screenshot" }]) assert.match(await refused(tab, action), /human takeover/);
  }],
  ["Helm's own pages are out of reach: opening, going there, and being sent there", async () => {
    // Settings is where Slack is connected and the app is controlled, and an agent's click counts as a real one there.
    const own = `${HELM}/app/?popout=section:settings&bare=1#tab=integrations`, names = ["127.0.0.1", "localhost", "helm.localhost"].map((name) => own.replace("127.0.0.1", name));
    const redirect = createServer((request, answer) => { answer.writeHead(302, { location: names[Number(request.url.slice(1))] }).end(); }); await new Promise((done) => redirect.listen(0, "127.0.0.1", done));
    const onHelm = () => until("on Settings", async () => (await app.tabs()).find((item) => item.url.includes("section:settings"))?.id);
    const steps = [{ kind: "snapshot_aria" }, { kind: "screenshot" }, { kind: "click", ref: "e1" }, { kind: "press", key: "Enter" }, { kind: "type", ref: "e1", text: "x" }];
    try {
      for (const [index, url] of names.entries()) {
        assert.match(JSON.stringify(await tool("helm_browser_open", { mode: "user-chrome", url })), /own pages/);
        assert.match(await refused(tab, { kind: "navigate", url }), /own pages/);
        // A tab the agent holds is moved there: by the page's own script, and by the server's answer.
        for (const way of [`${PAGES}/jump.html#${encodeURIComponent(url)}`, `http://127.0.0.1:${redirect.address().port}/${index}`]) {
          await tool("helm_browser_action", { mode: "user-chrome", tabId: tab, action: { kind: "navigate", url: way } }); const id = await onHelm();
          for (const step of steps) { const why = await refused(tab, step); assert.match(why, /own pages/, `${JSON.stringify(step)} at ${url}: ${why}`); }
          await app.call("navigate", { tab: id, url: `${PAGES}/form.html` }); await until("back", async () => /Order/.test(await read(tab).catch(() => "")));
        }
      }
      assert.ok(!(await app.tabs()).some((item) => /slack\.com/.test(item.url)));
    } finally { redirect.close(); }
    return `${names.length} names, 2 ways, ${steps.length} steps each`;
  }],
  ["secret fields in web components and frames count, also when reached through their host", async () => {
    await ok("helm_browser_close", { mode: "user-chrome", tabId: tab }); tab = (await ok("helm_browser_open", { mode: "user-chrome", url: `${PAGES}/shadow.html` })).tab.tabId; const seen = await until("shadow", async () => { const text = await read(tab); return /Card/.test(text) && text; });
    assert.match(await refused(tab, { kind: "screenshot" }), /human takeover/); assert.match(await refused(tab, { kind: "press", ref: refOf(seen, "Wrapped"), key: "a" }), /human takeover/);
    await act(tab, { kind: "navigate", url: `${PAGES}/frame.html` }); await until("frame", async () => /Framed/.test(await read(tab))); await until("frame loaded", async () => /human takeover/.test(await refused(tab, { kind: "screenshot" }).catch(() => "")));
  }],
  ["helmd's answers can't be shown inside another page", async () => {
    const id = (await app.tabs()).find((item) => item.title === "Frame").id; const shown = await page(app, id, `new Promise((done) => { const f = document.createElement("iframe"); f.src = ${JSON.stringify(`${HELM}/api/health`)}; f.onload = () => { let d = null; try { d = f.contentDocument; } catch {} done(d === null ? "blocked" : "blank"); }; document.body.append(f); setTimeout(() => done("no load"), 2000); })`);
    const head = await fetch(`${HELM}/api/health`); assert.equal(head.headers.get("x-frame-options"), "DENY"); return shown;
  }],
  ["helmd follows a shared tab, but not to pages agents may not see", async () => {
    const id = (await app.tabs()).find((item) => item.title === "Frame").id; const cached = async () => (await ok("helm_browser_tabs", {})); const list = async () => JSON.stringify(await cached());
    await app.call("navigate", { tab: id, url: `${PAGES}/form.html` }); await until("told", async () => /form\.html/.test(await list()) && /"Form"/.test(await list()));
    await app.call("navigate", { tab: id, url: `${HELM}/app/?popout=section:board&bare=1` }); await until("hidden", async () => !/form\.html|section:board/.test(await list()));
  }],
  ["a dialog waits for a slow answer, past the time an unused session is kept", async () => {
    await ok("helm_browser_close", { mode: "user-chrome", tabId: tab }); tab = (await ok("helm_browser_open", { mode: "user-chrome", url: `${PAGES}/form.html` })).tab.tabId; const seen = await until("form", async () => { const text = await read(tab); return /Send/.test(text) && text; });
    assert.equal((await act(tab, { kind: "click", ref: refOf(seen, "Send") })).dialog?.message, "Send it?"); await sleep(32000);
    await act(tab, { kind: "dialog", accept: true }); await until("answered", async () => /sent/.test(await read(tab)));
  }],
  ["an agent closes its own tab", async () => {
    await ok("helm_browser_close", { mode: "user-chrome", tabId: tab }); await until("gone", async () => (await shared()).length === 0); assert.deepEqual(await shared(), []);
  }],
  ["the person hands over a tab; an agent can use it but not close it; taking it back ends that", async () => {
    await app.call("new_tab", { url: `${PAGES}/form.html` }); await until("front", async () => (await app.active()).title === "Form");
    await app.command("helm.handOver"); const mine = await until("shared", async () => (await shared())[0]); assert.match(await read(mine.tabId), /Order/);
    assert.match(JSON.stringify(await tool("helm_browser_close", { mode: "user-chrome", tabId: mine.tabId })), /agents opened/);
    await app.command("helm.handOver"); await until("back", async () => (await shared()).length === 0);
    await refused(mine.tabId, { kind: "snapshot_aria" });
  }],
  ["asking for help brings the tab forward and pauses it until the person is done", async () => {
    const other = (await ok("helm_browser_open", { mode: "user-chrome", url: `${PAGES}/login.html` })).tab.tabId; await until("open", async () => (await app.tabs()).some((item) => item.title === "Login")); await read(other);
    await ok("helm_browser_takeover", { tabId: other, reason: "Please sign in" }); await until("front", async () => (await app.active()).title === "Login"); await sleep(400); app.shot(`${app.dir}/g-help.png`);
    assert.match(await refused(other, { kind: "snapshot_aria" }), /[Tt]akeover/);
    await app.command("helm.handOver"); await until("going on", async () => /Sign in/.test(await read(other)));
    await ok("helm_browser_takeover", { tabId: other, reason: "Again" }); await until("asked again", async () => (await app.active()).title === "Login"); const elsewhere = (await app.tabs()).find((item) => item.title === "Form").id; await app.call("activate_tab", { tab: elsewhere });
    await app.command("helm.handOver"); await until("led back instead of handing over", async () => (await app.active()).title === "Login"); assert.equal((await shared()).length, 1);
    await app.command("helm.stopAgents"); await until("stopped", async () => (await shared()).length === 0);
  }],
], true);
