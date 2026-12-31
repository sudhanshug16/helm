// A new person: a fresh home, no Ardia, no helmd running. Then everything that can go wrong with helmd.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { ardia, cache, HELM, named, run, sleep, suite, until } from "./lib.mjs";
const slot = Number(process.env.SLOT ?? 0), app = ardia(process.env.NAME ?? named("d1")), PORT = 47242 + 10 * slot;
const runDir = `${cache}/run/app${slot || ""}`, config = `${app.dir}/data/config`, shots = process.env.SHOTS ?? app.dir;

const targets = async () => (await (await fetch(`http://127.0.0.1:${PORT + 6}/json`)).json()).filter((item) => item.type === "page");
async function inPage(file, expression) {
  const target = (await targets()).find((item) => item.url.includes(`/dist/${file}`)); if (!target) return undefined;
  const socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise((done, bad) => { socket.onopen = done; socket.onerror = bad; });
  const answer = await new Promise((done) => { socket.onmessage = (event) => done(JSON.parse(event.data)); socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } })); });
  socket.close(); return answer.result.result?.value;
}
const setup = () => inPage("setup.html", "helmSetup.get()");
const now = async () => (await setup())?.steps.find((step) => step.state === "now")?.id;
/** Clicks the one button the window offers, whatever its name. */
const press = async () => {
  const view = await setup(), label = (view.problem?.button ?? view.steps.find((step) => step.state === "now")?.button)?.label;
  return inPage("setup.html", `(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); b?.click(); return !!b; })()`);
};
const windowGone = async () => !(await targets()).some((item) => item.url.includes("setup.html"));
const healthy = async () => { try { return (await fetch(`${HELM}/health`, { signal: AbortSignal.timeout(500) })).ok; } catch { return false; } };
const opened = () => existsSync(`${runDir}/opened`) ? readFileSync(`${runDir}/opened`, "utf8").trim().split("\n") : [];
const start = (env = {}) => run("app-scratch", ["start", app.name], { OWN: "1", ...env });
const stop = () => run("app-scratch", ["stop"]);
const link = async () => (await fetch(`${HELM}/api/desktop/status`)).json();
const pids = () => execFileSync("bash", ["-c", `ss -ltnpH 'sport = :${PORT}' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u`], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);

await suite([
  ["a new computer: the engine starts by itself, and the window asks for Ardia", async () => {
    start({ NO_ARDIA: "1" });
    await until("window", async () => await now() === "ardia", 20000); assert.ok(await healthy());
    await sleep(700); app.shot(`${shots}/setup-1-ardia.png`);
    assert.deepEqual((await targets()).map((item) => item.url.replace(/.*\/dist\//, "").replace(/\?.*/, "")).sort(), ["background.html", "search.html", "setup.html"]);
    assert.ok(!existsSync(`${config}/helm.json`));
  }],
  ["Ardia arrives: Helm adds itself and asks to be turned on", async () => {
    renameSync(`${runDir}/ardia-gone`, `${runDir}/ardia`);
    await until("added", async () => await now() === "enable"); await sleep(500); app.shot(`${shots}/setup-2-enable.png`);
    const address = JSON.parse(readFileSync(`${config}/helm.json`, "utf8"));
    assert.equal(address.url, HELM.replace("127.0.0.1", "helm.localhost")); assert.ok(address.key.length >= 43);
    assert.equal(statSync(`${config}/helm.json`).mode & 0o777, 0o600); assert.ok(existsSync(`${config}/plugins/helm/plugin.json`));
    assert.ok(await press()); await until("Ardia brought forward", () => opened().includes("open"));
  }],
  ["turned on in Ardia: the window closes and Ardia opens on Helm", async () => {
    run("ardia-scratch", ["start", app.name], { BARE: "1" });
    await until("window closed", windowGone, 25000);
    await until("Ardia on Helm", async () => (await app.active())?.url.endsWith("#new")); await until("Ardia in front", () => opened().at(-1) === "open");
    await sleep(1500); app.shot(`${shots}/setup-3-done.png`);
  }],
  ["opened again, Helm brings Ardia and shows no window", async () => {
    const count = opened().length; run("app-scratch", ["again"]); await until("Ardia", () => opened().length > count); assert.ok(await windowGone());
  }],
  ["a crashed engine comes back by itself, and Ardia's plugin with it", async () => {
    const before = pids(); assert.equal(before.length, 1); process.kill(before[0], "SIGKILL");
    await until("a new one", async () => { const next = pids(); return next.length === 1 && next[0] !== before[0] && await healthy(); }, 20000);
    await until("link", async () => (await link()).connected, 20000); assert.ok(await windowGone());
  }],
  ["started at login, or after an update, nothing comes to the front", async () => {
    stop(); const count = opened().length; start({ QUIET: "1" }); await until("link", async () => (await link()).connected, 20000); await sleep(1500);
    assert.equal(opened().length, count); assert.ok(await windowGone());
  }],
  ["another program on the port: said in plain words, and solved by itself once it quits", async () => {
    stop(); await until("port free", async () => !(await healthy()));
    const other = createServer((_, answer) => answer.end("hello")); await new Promise((done) => other.listen(PORT, "127.0.0.1", done));
    start(); await until("problem", async () => (await setup())?.problem?.text.includes(`using port ${PORT}`), 20000);
    await sleep(500); app.shot(`${shots}/setup-4-port.png`);
    other.closeAllConnections(); await new Promise((done) => other.close(done));
    await until("engine", healthy, 20000); await until("window closed", windowGone, 40000);
  }],
  ["an engine that ends at once: said, and tried again on request", async () => {
    stop(); writeFileSync(`${runDir}/broken`, ""); start();
    await until("problem", async () => (await setup())?.problem?.button.action.type === "tryAgain", 20000); await sleep(400); app.shot(`${shots}/setup-5-broken.png`);
    rmSync(`${runDir}/broken`); assert.ok(await press()); await until("window closed", windowGone, 40000); assert.ok(await healthy());
  }],
  ["taken out of Ardia, Helm comes back only when asked", async () => {
    stop(); mkdirSync(`${app.dir}/out`, { recursive: true }); rmSync(`${config}/plugins/helm`, { recursive: true }); start();
    await until("window", async () => await now() === "add", 20000); assert.ok(!existsSync(`${config}/plugins/helm`)); await sleep(400); app.shot(`${shots}/setup-6-removed.png`);
    assert.ok(await press()); await until("back", () => existsSync(`${config}/plugins/helm/plugin.json`));
  }],
], true);
