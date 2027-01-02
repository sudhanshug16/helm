import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
export const root = fileURLToPath(new URL("..", import.meta.url));
/** The scratch folder, as in tools/env.sh. */
export const cache = process.env.HELM_ARDIA_CACHE ?? `${process.env.XDG_CACHE_HOME || `${homedir()}/.cache`}/helm-ardia`;
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const slot = Number(process.env.SLOT ?? 0);
export const HELM = `http://127.0.0.1:${47242 + 10 * slot}`;
/** An instance name of this slot. */
export const named = (name) => slot ? `${name}s${slot}` : name;
export const run = (tool, args, env = {}) => execFileSync(`${root}tools/${tool}`, args, { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
/** Waits for it, and longer than it should take: a computer short of memory takes 7 seconds for one page. How fast it is, is measured elsewhere. */
export async function until(what, check, ms = 0) {
  const end = Date.now() + Math.max(ms, 20000); let last;
  for (;;) {
    try { last = await check(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`never happened: ${what} (${last instanceof Error ? last.message : JSON.stringify(last)})`);
    await sleep(80);
  }
}
export const seed = async (body) => (await fetch(`http://127.0.0.1:${47243 + 10 * slot}/`, { method: "POST", body: JSON.stringify(body) })).json();
export function ownerToken() {
  const helmdData = process.env.HELMD_DATA || (existsSync(`${cache}/helmd/data`) ? readFileSync(`${cache}/helmd/data`, "utf8").trim() : "");
  const credsPath = helmdData ? `${helmdData}/helm/credentials.json` : "";
  if (credsPath && existsSync(credsPath)) {
    const parsed = JSON.parse(readFileSync(credsPath, "utf8"));
    if (typeof parsed.ownerToken === "string") return parsed.ownerToken;
  }
  return process.env.HELM_TOKEN ?? "";
}
export async function rpc(method, params = {}) {
  const tok = ownerToken();
  const headers = { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) };
  const body = await (await fetch(`${HELM}/api/rpc`, { method: "POST", headers, body: JSON.stringify({ id: "t", method, params }) })).json();
  if (!body.ok) throw new Error(JSON.stringify(body.error));
  return body.result;
}
export const unread = async (threadId) => (await rpc("threads.get", { threadId })).thread.unreadCount;
export function ardia(name) {
  const dir = `${cache}/run/${name}`;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    let text = "";
    const socket = createConnection(`${dir}/data/ArdiaControl.sock`, () => socket.write(`${JSON.stringify({ id: 1, method, params })}\n`));
    socket.setTimeout(8000, () => socket.destroy(new Error(`${method} timed out`)));
    socket.on("error", reject).on("data", (part) => {
      text += part;
      if (!text.endsWith("\n")) return;
      socket.end(); const answer = JSON.parse(text);
      answer.error ? reject(new Error(answer.error.message)) : resolve(answer.result);
    });
  });
  const tabs = () => call("tabs.list");
  return {
    name, dir, call, tabs,
    active: async () => (await tabs()).find((tab) => tab.active),
    chat: async (id) => (await tabs()).filter((tab) => tab.url.endsWith(`#thread=${id}`)),
    command: (command) => call("run", { command }),
    input: (...actions) => call("input", { actions }),
    shot: (file) => run("ardia-scratch", ["shot", file, name]),
    keys: (...keys) => execFileSync("python3", ["-I", `${root}e2e/xkey.py`, `:${execFileSync("cat", [`${dir}/display`], { encoding: "utf8" }).trim()}`, ...keys.map(String)]),
  };
}
/** `journey`: each step needs the one before it, so the first failure ends it. */
export async function suite(tests, journey = false) {
  let failed = 0;
  for (const [name, test] of tests) {
    const began = Date.now();
    try { const note = await test(); console.log(`ok   ${name}${note ? ` — ${note}` : ""} (${Date.now() - began} ms)`); }
    catch (error) { failed++; console.log(`FAIL ${name}: ${error.message}`); if (journey) break; }
  }
  process.exitCode = failed ? 1 : 0;
}
/** Runs steps in the page of a tab: a string is evaluated, an array is one DevTools command. */
export async function page(app, tab, ...steps) {
  const socket = createConnection(`${app.dir}/data/ArdiaControl.sock`);
  let text = "", id = 0, value; const waiting = new Map();
  socket.on("data", (part) => { text += part; for (let end; (end = text.indexOf("\n")) >= 0; text = text.slice(end + 1)) { const answer = JSON.parse(text.slice(0, end)); waiting.get(answer.id)?.(answer); } });
  const ask = (method, params) => new Promise((done, bad) => { const mine = ++id; waiting.set(mine, (answer) => answer.error ? bad(new Error(answer.error.message)) : done(answer.result)); socket.write(`${JSON.stringify({ id: mine, method, params })}\n`); });
  try {
    const { session } = await ask("devtools.attach", { tab });
    for (const step of steps) {
      const [method, params] = typeof step === "string" ? ["Runtime.evaluate", { expression: step, returnByValue: true, awaitPromise: true }] : step;
      const answer = await ask("devtools.send", { session, method, params }); value = (answer.result ?? answer).result?.value;
    }
  } finally { socket.destroy(); }
  return value;
}
