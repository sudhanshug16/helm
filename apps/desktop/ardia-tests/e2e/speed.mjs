// How long a chat takes to show, measured inside the page: SEED_HEAVY=1 tools/helmd-scratch start first, from ardia-tests.
// SLOTS=4,5 takes turns between the pages of two helmds, so both see the same load on the computer.
import { createConnection } from "node:net";
import { ardia, named, sleep, until } from "./lib.mjs";
const app = ardia(process.env.NAME ?? named("d1")), slots = (process.env.SLOTS ?? process.env.SLOT ?? "0").split(",").map(Number);
const hosts = await Promise.all(slots.map(async (slot) => ({ slot, url: `http://127.0.0.1:${47242 + 10 * slot}`, ids: await (await fetch(`http://127.0.0.1:${47243 + 10 * slot}/`, { method: "POST", body: '{"op":"ids"}' })).json() })));
// Looks when the page changes, and notes the time of the next frame: when a person sees it.
const WATCH = `(() => { const seen = window.__seen = {}; const note = (key) => { if (!(key in seen)) { seen[key] = 0; requestAnimationFrame(() => setTimeout(() => { seen[key] = Math.round(performance.now()); })); } };
  const look = () => { const root = document.getElementById("root"); if (!root) return; if (root.textContent) note("painted"); if (document.querySelector("[data-composer]")) note("composer");
  if (/(all for part 159|cookie was dropped|draft budget)/.test(root.textContent)) { note("messages"); eye.disconnect(); } }; const eye = new MutationObserver(look); eye.observe(document, { childList: true, subtree: true, characterData: true }); })()`;
const socket = createConnection(`${app.dir}/data/ArdiaControl.sock`); let text = "", id = 0; const waiting = new Map();
socket.on("data", (part) => { text += part; for (let end; (end = text.indexOf("\n")) >= 0; text = text.slice(end + 1)) { const answer = JSON.parse(text.slice(0, end)); waiting.get(answer.id)?.(answer); } });
const ask = (method, params) => new Promise((done) => { const mine = ++id; waiting.set(mine, done); socket.write(`${JSON.stringify({ id: mine, method, params })}\n`); });
const { tab } = await app.call("new_tab", { url: "about:blank" }); await sleep(500);
const { session } = (await ask("devtools.attach", { tab })).result; const cdp = async (method, params = {}) => { const { result, error } = await ask("devtools.send", { session, method, params }); if (error) throw new Error(error.message); return result.result ?? result; };
await cdp("Page.enable"); await cdp("Page.addScriptToEvaluateOnNewDocument", { source: WATCH });
for (const name of (process.env.CHATS ?? "budget,long").split(",")) {
  const rows = hosts.map(() => []);
  for (let run = 0; run < Number(process.env.RUNS ?? 5); run++) for (const [index, { url, ids }] of hosts.entries()) {
    await cdp("Page.navigate", { url: "about:blank" }); await sleep(150); await cdp("Page.navigate", { url: `${url}/app/?popout=section:agents&bare=1#thread=${ids[name]}` });
    rows[index].push(JSON.parse(await until("messages", async () => { const { result } = await cdp("Runtime.evaluate", { expression: "window.__seen?.messages ? JSON.stringify(window.__seen) : ''", returnByValue: true }); return result.value; }, 16000)));
  }
  for (const [index, { slot }] of hosts.entries()) {
    const middle = (key) => rows[index].map((row) => row[key]).sort((a, b) => a - b)[rows[index].length >> 1];
    console.log(`slot ${slot} ${name.padEnd(7)} first paint ${middle("painted")} ms, composer ${middle("composer")} ms, messages ${middle("messages")} ms`);
  }
}
socket.destroy(); await app.call("close_tab", { tab });
