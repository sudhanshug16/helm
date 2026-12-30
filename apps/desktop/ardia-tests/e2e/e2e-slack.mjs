// Connect Slack as a person does it, and the ways it must not start.
import assert from "node:assert/strict";
import { ardia, HELM, named, page, rpc, sleep, suite, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), BUTTON = "[data-helm-slack-connect]";
const connected = async () => (await rpc("slack.session.status")).connected;
const slackTabs = async () => (await app.tabs()).filter((tab) => /slack\.com/.test(tab.url));
await until("Ardia", app.tabs, 15000); await app.command("helm.look"); await sleep(1200);
/** Everything the page is told, so that a value reaching it would be seen. */
const HEAR = "window.__heard ??= (addEventListener('message', (e) => window.__heard.push(e.data)), [])";
const heard = async (id) => (await page(app, id, "JSON.stringify(window.__heard)")) ?? "";
const answers = async (id) => JSON.parse(await heard(id)).filter((item) => item?.helmSlack).map((item) => item.helmSlack);

/** Once the real page is there, not the empty one before it. */
const listen = async (tab, origin) => { await until("page", () => page(app, tab, `location.origin === ${JSON.stringify(origin)} && document.readyState === "complete"`)); await page(app, tab, `void (${HEAR})`); };
let settings;
const open = async (url) => { const { tab } = await app.call("new_tab", { url }); await app.call("activate_tab", { tab }); await listen(tab, new URL(url).origin); return tab; };
/** A real mouse click in the middle of an element. With Helm's look the page starts at 302,90. */
async function click(tab, selector) {
  const place = await until(selector, () => page(app, tab, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`));
  await sleep(700); // a click counts only once the page has been in front for a moment
  const press = () => app.keys("click", Math.round(302 + place[0]), Math.round(90 + place[1]));
  press();
  // Without the keyboard, the page asks for one more. A person does that.
  await sleep(400); if (tab === settings && /once more/.test(JSON.stringify((await answers(tab)).at(-1) ?? ""))) { await page(app, tab, "window.__heard.pop()"); await sleep(400); press(); }
}

await suite([
  ["nothing but a click starts it: no message, no scripted click", async () => {
    settings = await open(`${HELM}/app/?popout=section:settings&bare=1#tab=integrations`);
    await until("the button", () => page(app, settings, `!!document.querySelector(${JSON.stringify(BUTTON)})`));
    await page(app, settings, `postMessage("helm-slack-connect", location.origin); postMessage({ helmSlackConnect: true }, location.origin); document.querySelector(${JSON.stringify(BUTTON)}).click(); document.querySelector(${JSON.stringify(BUTTON)}).dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
    await sleep(1500); assert.deepEqual(await answers(settings), []); assert.deepEqual(await slackTabs(), []);
    // The page's own wait for an answer ends with a reload.
    await page(app, settings, "window.__old = true"); await app.call("tabs.reload", { tab: settings }); await until("a new page", async () => !(await page(app, settings, "window.__old"))); await listen(settings, HELM);
  }],
  ["a real click on the same button in another of Helm's pages does nothing", async () => {
    const chat = await open(`${HELM}/app/?popout=section:agents&bare=1#new`); await sleep(500);
    await page(app, chat, `document.body.insertAdjacentHTML("beforeend", '<button data-helm-slack-connect style="position:fixed;left:300px;top:200px;width:120px;height:60px;z-index:99999">x</button>'); document.querySelector("[data-helm-slack-connect]").addEventListener("click", (e) => { window.__clicked = e.isTrusted; })`);
    await click(chat, BUTTON); await until("the click arrived", () => page(app, chat, "window.__clicked === true")); await sleep(1200);
    assert.deepEqual(await answers(chat), []); assert.deepEqual(await slackTabs(), []); await app.call("close_tab", { tab: chat });
  }],
  ["a click right after the page comes on screen asks for one more", async () => {
    const place = await page(app, settings, `(() => { const box = document.querySelector(${JSON.stringify(BUTTON)}).getBoundingClientRect(); return [box.x + box.width / 2, box.y + box.height / 2]; })()`);
    const { tab } = await app.call("new_tab", { url: "ardia://newtab" }); await app.call("activate_tab", { tab }); await sleep(500); const before = (await answers(settings)).length;
    await app.call("activate_tab", { tab: settings }); app.keys("click", Math.round(302 + place[0]), Math.round(90 + place[1]));
    await until("the answer", async () => (await answers(settings)).length > before); assert.match(JSON.stringify((await answers(settings)).at(-1)), /once more/); assert.deepEqual(await slackTabs(), []);
    await app.call("close_tab", { tab }); await page(app, settings, "window.__heard = []");
  }],
  ["no Slack tab: the click opens Slack and says to sign in", async () => {
    await app.call("activate_tab", { tab: settings }); await sleep(400); await click(settings, BUTTON);
    await until("Slack's tab", async () => (await slackTabs()).length === 1); assert.equal((await app.active()).id, (await slackTabs())[0].id); await until("answer", async () => (await answers(settings)).length === 1);
    assert.deepEqual(await answers(settings), [{ needSignin: true }]); assert.equal(await connected(), false);
    assert.match(await page(app, settings, "document.body.innerText"), /Sign in there, then come back/);
  }],
  ["signed in: one click connects, and the page hears the workspace's name and no value", async () => {
    await open("https://bank.example/");
    const [slack] = await slackTabs(); await app.call("activate_tab", { tab: slack.id }); await app.call("navigate", { tab: slack.id, url: "https://app.slack.com/sign-in" });
    await until("signed in", async () => (await slackTabs())[0].title === "Signed in");
    await app.call("activate_tab", { tab: settings }); await sleep(400); await click(settings, BUTTON);
    await until("connected", connected).catch(async (error) => { throw new Error(`${error.message}; the page heard ${JSON.stringify((await answers(settings)).at(-1))}`); });
    const now = await rpc("slack.session.status"); assert.deepEqual([now.source, now.cookiePresent, now.workspaces.map((item) => item.name)], ["browser", true, ["Acme"]]);
    await until("the page says so", async () => /Connected to Acme/.test(await page(app, settings, "document.body.innerText")));
    assert.deepEqual((await answers(settings)).at(-1), { workspaces: [{ teamId: "T0ACME", name: "Acme", domain: "acme" }] });
    assert.doesNotMatch(await heard(settings) + await page(app, settings, "document.documentElement.outerHTML + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)"), /xox[cd]-/);
    app.shot(`${app.dir}/slack.png`);
  }],
  ["Disconnect takes it away at once, and Connect brings it back", async () => {
    await page(app, settings, `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Disconnect").click()`);
    await until("gone", async () => !(await connected())); await until("Connect", async () => page(app, settings, `document.querySelector(${JSON.stringify(BUTTON)})?.textContent.trim() === "Connect Slack"`));
    await click(settings, BUTTON); await until("back", connected);
  }],
], true);
