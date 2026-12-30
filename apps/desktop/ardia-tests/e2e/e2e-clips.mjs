// Clips, end to end, in the real app: the panel, the recording, the clip in Ardia, files, and what a crash or quit leaves.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { ardia, cache, HELM, named, page, rpc, run, sleep, suite, until } from "./lib.mjs";
const slot = Number(process.env.SLOT ?? 0), app = ardia(process.env.NAME ?? named("d1")), DEBUG = `http://127.0.0.1:${47248 + 10 * slot}`;
const home = `${cache}/run/app${slot || ""}/home`, shots = app.dir;
mkdirSync(shots, { recursive: true });
const targets = async () => (await (await fetch(`${DEBUG}/json`)).json()).filter((item) => item.type === "page");
async function shell(expression, match) {
  const target = (await targets()).find(match);
  if (!target) throw new Error("no such window");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, bad) => { socket.onopen = done; socket.onerror = bad; });
  const answer = await new Promise((done) => {
    socket.onmessage = (event) => done(JSON.parse(event.data));
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true, userGesture: true } }));
  });
  socket.close();
  if (answer.result.exceptionDetails) throw new Error(answer.result.exceptionDetails.exception?.description ?? "failed");
  return answer.result.result.value;
}
const isPanel = (item) => item.url.includes("/dist/recorder.html"), isPill = (item) => item.url.startsWith("data:text/html") && item.url.includes("btn-stop");
const isHidden = (item) => item.url.includes("/dist/background.html");
const panel = (expression) => shell(expression, isPanel), pill = (id) => shell(`document.getElementById("btn-${id}").click()`, isPill);
const panelOpen = async () => (await targets()).some(isPanel), time = () => shell('document.getElementById("timer").textContent', isPill);
const clips = async () => (await rpc("clips.list")).clips;
function spools() {
  const dir = execFileSync("find", [home, "-type", "d", "-path", "*clips/spools"], { encoding: "utf8" }).trim();
  return dir ? readdirSync(dir).filter((name) => name.startsWith("spool_")).map((name) => JSON.parse(readFileSync(`${dir}/${name}/meta.json`, "utf8"))) : [];
}
const active = () => spools().filter((spool) => spool.status === "recording");
const opened = () => { try { return readFileSync(`${cache}/run/app${slot || ""}/opened`, "utf8").trim().split("\n").length; } catch { return 0; } };

/** What is really in the file: seconds, picture, and how loud the made-up microphone's tone is. */
function inside(file) {
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:packet=pts_time", "-of", "json", file], { encoding: "utf8", maxBuffer: 1e8 }));
  const of = (kind) => probe.streams.find((stream) => stream.codec_type === kind), audio = of("audio");
  const times = probe.packets.map((packet) => Number(packet.pts_time)).filter(Number.isFinite);
  const volume = audio ? execFileSync("bash", ["-c", 'ffmpeg -hide_banner -i "$1" -af "bandpass=f=700:width_type=h:w=80,volumedetect" -f null - 2>&1', "_", file], { encoding: "utf8" }) : "";
  return { seconds: Math.max(...times) - Math.min(...times), video: of("video"), audio, loud: Number(/mean_volume: (-?[\d.]+)/.exec(volume)?.[1]) };
}
async function download(clip) {
  const file = `${cache}/tmp/${clip.id}.webm`, res = await fetch(`${HELM}/clips/${clip.id}/video`);
  assert.equal(res.status, 200);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}
const appUp = () => until("app", async () => (await targets()).some(isHidden), 15000).then(() => sleep(2500));
async function openPanel() {
  app.keys("ctrl", "shift", "2");
  await until("panel", panelOpen);
  await until("something to record", () => panel("!!document.querySelector('[data-source]') || !document.querySelector('[role=radio][aria-checked=true]')?.textContent.startsWith('Screen')"));
  // On screen, and past the moment in which a press doesn't count.
  await until("on screen", () => panel("document.visibilityState === 'visible'")); await sleep(1100);
}
/** Chooses in the panel by the words a person reads. */
const choose = (label, value) => panel(`(() => {
  const row = [...document.querySelectorAll("label")].find((l) => l.textContent.startsWith(${JSON.stringify(label)})), c = row.querySelector("select, input");
  if (c.type === "checkbox") { if (c.checked !== ${JSON.stringify(value)}) c.click(); return; }
  c.value = ${JSON.stringify(value)}; c.dispatchEvent(new Event("change", { bubbles: true }));
})()`);
const mode = (name) => panel(`[...document.querySelectorAll('[role=radio]')].find((b) => b.textContent.trim() === ${JSON.stringify(name)}).click()`);
const more = () => panel(`(() => { const b = document.querySelector("[aria-expanded]"); if (b.getAttribute("aria-expanded") === "false") b.click(); })()`).then(() => sleep(100));
const recording = () => until("recording", () => active().length === 1, 8000);
async function record() {
  await sleep(100); await panel("document.querySelector('[data-record]').click()"); await sleep(400);
  const problem = await panel("document.querySelector('[role=alert]')?.textContent ?? ''").catch(() => "");
  if (problem) throw new Error(problem);
}
let first, clipsTab;
/** Ardia sometimes needs a restart to see a plugin that was just added (e2e-app.mjs has more on that). */
async function pluginIn() {
  const there = async () => (await rpc("browser.status")).chrome.sessions.some((item) => item.browser === "helm-ardia");
  await until("added by the app", () => existsSync(`${app.dir}/data/config/plugins/helm/plugin.json`), 15000);
  try { await until("plugin", there, 4000); } catch {
    run("ardia-scratch", ["stop", app.name], { KEEPX: "1" }); run("ardia-scratch", ["start", app.name], { BARE: "1" });
    await until("plugin after a restart", there, 20000);
  }
}

const recordAndSave = [
  ["the Record button on the Clips page opens the app's panel, and records nothing", async () => {
    // The app opens a new chat once it is set up, which would put this page behind it.
    await pluginIn(); await appUp();
    await app.command("helm.clips");
    clipsTab = await until("tab", async () => (await app.tabs()).find((tab) => tab.url.includes("section:clips")), 10000);
    await until("button", () => page(app, clipsTab.id, "!!document.querySelector('[data-record-clip]')"), 10000);
    await page(app, clipsTab.id, "document.querySelector('[data-record-clip]').click()");
    await until("panel", panelOpen);
    await until("drawn", () => panel("!!document.querySelector('[data-record]:not(:disabled)')"));
    await sleep(1500); app.shot(`${shots}/panel.png`);
    assert.deepEqual([spools().length, (await clips()).length, (await targets()).some(isPill)], [0, 0, false]);
  }],
  ["no page can record, or name a file", async () => {
    const ask = (method, params = {}) => page(app, clipsTab.id, `(async () => {
      const key = await new Promise((done) => { addEventListener("message", (e) => e.data?.helmAppKey && done(e.data.helmAppKey)); postMessage("helm-app-key?", location.origin); });
      return (await fetch("/api/desktop/call", { method: "POST", headers: { "x-helm-app-key": key }, body: ${JSON.stringify(JSON.stringify({ method, params }))} })).status;
    })()`);
    for (const method of ["clips.start", "clips.finish", "clips.devices", "recorder.start"]) assert.equal(await ask(method), 400, method);
    assert.equal(await ask("recorder.open", { start: true }), 400);
    assert.equal(await ask("clips.export", { id: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA", format: "mp4", path: "/x" }), 400);
    assert.equal(spools().length, 0);
  }],
  ["screen, camera and voice: countdown, pause, stop, and the clip opens in Ardia", async () => {
    await mode("Screen and camera"); await more(); await choose("Countdown", "3"); await choose("Transcript", false);
    const count = opened();
    await record();
    await until("countdown", async () => (await targets()).some(isPill));
    assert.equal(active().length, 0, "nothing is kept while it counts");
    await sleep(600); app.shot(`${shots}/countdown.png`);
    await recording(); await until("panel gone", async () => !(await panelOpen()));
    await sleep(2500); app.shot(`${shots}/recording.png`);
    await pill("pause"); await sleep(300);
    const at = await time(); await sleep(2500);
    assert.equal(await time(), at, "the time stands still"); app.shot(`${shots}/paused.png`);
    await pill("pause"); await sleep(2500); await pill("stop");
    first = await until("clip", async () => (await clips())[0], 10000);
    await until("open in Ardia", async () => (await app.active()).url.includes(first.id), 10000);
    assert.ok(opened() > count, "Ardia came forward");
    clipsTab = await app.active();
    await until("the clip's page", () => page(app, clipsTab.id, `document.querySelector('[data-clip-detail]')?.dataset.clipDetail === ${JSON.stringify(first.id)}`), 8000);
    await sleep(800); app.shot(`${shots}/clip.png`);
    return `${first.durationMs} ms`;
  }],
  ["the clip is as long as it was recorded, with picture, sound and thumbnail", async () => {
    assert.ok(first.durationMs > 4300 && first.durationMs < 6800, `says ${first.durationMs}`);
    const { seconds, video, audio, loud } = inside(await download(first));
    assert.ok(Math.abs(seconds - first.durationMs / 1000) < 0.7, `file ${seconds} s, clip ${first.durationMs} ms`);
    assert.ok(video.width >= 1000 && audio, JSON.stringify([video, audio]));
    assert.ok(loud > -45, `tone ${loud} dB`);
    assert.ok(first.hasThumbnail && first.hasCamera && first.hasAudio);
    assert.equal((await fetch(`${HELM}/clips/${first.id}/thumb`)).status, 200);
    const played = await page(app, clipsTab.id, `(async () => { const v = document.querySelector("video"); v.muted = true; await v.play(); await new Promise((d) => setTimeout(d, 1200)); v.pause(); return [v.currentTime, v.videoWidth, v.error?.code ?? 0]; })()`);
    assert.ok(played[0] > 0.6 && played[1] > 0 && !played[2], JSON.stringify(played));
    return `${seconds.toFixed(2)} s, ${video.codec_name}+${audio.codec_name}, tone ${loud} dB`;
  }],
  ["trimmed in Ardia and saved as MP4 and WebM, each as long as the trim", async () => {
    await rpc("clips.update", { id: first.id, trimStartMs: 1000, trimEndMs: 3000 });
    await page(app, clipsTab.id, "location.reload()"); await sleep(500);
    await until("page", () => page(app, clipsTab.id, "!!document.querySelector('[data-clip-detail]')"), 10000);
    await sleep(400);
    const notes = [];
    for (const format of ["MP4", "WebM"]) {
      const find = () => execFileSync("find", [home, "-name", `*.${format.toLowerCase()}`, "-not", "-path", "*spools*"], { encoding: "utf8" }).trim().split("\n").filter(Boolean)[0];
      await page(app, clipsTab.id, `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "${format}").click()`);
      await sleep(1800); app.shot(`${shots}/save-${format}.png`); app.keys("Return");
      const file = await until(`${format} file`, find, 15000);
      const got = await until("written", () => { const now = inside(file); return now.seconds > 1.7 && now; }, 15000);
      assert.ok(Math.abs(got.seconds - 2) < 0.25, `${format}: ${got.seconds} s`);
      assert.ok(got.audio && got.loud > -45);
      // The file manager that shows the file would take the keyboard from the next dialog.
      await sleep(700); try { execFileSync("pkill", ["-g", readFileSync(`${cache}/run/app${slot || ""}/pid`, "utf8").trim(), "nautilus"]); } catch { /* not there */ }
      notes.push(`${format} ${got.seconds.toFixed(2)} s ${got.video.codec_name}`);
    }
    return notes.join(", ");
  }],
  ["one window, without microphone or camera, stopped with the hotkey", async () => {
    await openPanel(); await mode("Screen"); await more(); await choose("Countdown", "0"); await choose("Microphone", "off");
    const names = await panel("[...document.querySelectorAll('[data-source]')].map((b) => b.textContent)");
    assert.ok(!names.some((name) => /Record a Clip|HELM_CLIP/.test(name)), `Helm's own windows are offered: ${names}`);
    const name = await panel("(() => { const w = document.querySelector('[data-source^=window]'); w?.click(); return w?.textContent ?? ''; })()"); assert.ok(name, String(names));
    await record(); await recording(); await sleep(2500); app.keys("ctrl", "shift", "2");
    const clip = await until("second clip", async () => (await clips()).find((item) => item.id !== first.id), 10000);
    assert.ok(!clip.hasAudio && !clip.hasCamera);
    const got = inside(await download(clip));
    assert.ok(!got.audio && got.seconds > 1.5 && got.seconds < 4, JSON.stringify(got));
    return `${name}, ${got.seconds.toFixed(2)} s`;
  }],
  ["Restart starts over, Discard leaves nothing", async () => {
    const before = (await clips()).length;
    await openPanel(); await mode("Camera"); await choose("Microphone", ""); await record(); await recording();
    const one = active()[0].id;
    await sleep(500); await pill("restart");
    await until("a new one", () => active().length === 1 && active()[0].id !== one, 8000);
    await sleep(700); app.shot(`${shots}/camera.png`); await pill("cancel");
    await until("gone", () => active().length === 0); await sleep(500);
    assert.equal((await clips()).length, before);
  }],
];
const keepAndRecover = [
  ["the app is killed while it records: the clip is there after the next start", async () => {
    await pluginIn(); await appUp();
    const before = new Set((await clips()).map((item) => item.id));
    await openPanel(); await more(); await choose("Countdown", "0"); await choose("Transcript", false); await record(); await recording(); await sleep(5300);
    run("app-scratch", ["crash", app.name]); assert.equal(active().length, 1);
    run("app-scratch", ["start", app.name]);
    const clip = await until("recovered", async () => (await clips()).find((item) => !before.has(item.id)), 25000);
    const got = inside(await download(clip));
    assert.ok(clip.durationMs >= 3500 && clip.durationMs < 6800, `says ${clip.durationMs}`);
    assert.ok(got.seconds > 3 && got.loud > -45, JSON.stringify(got));
    await sleep(1500); assert.equal((await clips()).length, before.size + 1, "sent once");
    return `${got.seconds.toFixed(1)} s of about 5.3 s kept`;
  }],
  ["the page that records crashes: the controls go away and the clip is saved", async () => {
    const before = (await clips()).length;
    await openPanel(); await record(); await recording(); await sleep(4500);
    const socket = new WebSocket((await targets()).find(isHidden).webSocketDebuggerUrl);
    await new Promise((done) => { socket.onopen = done; });
    socket.send(JSON.stringify({ id: 1, method: "Page.crash" }));
    await until("clip", async () => (await clips()).length === before + 1, 20000); socket.close();
  }],
  ["quitting while it records saves the clip first", async () => {
    const before = (await clips()).length;
    await appUp(); await openPanel(); await record(); await recording(); await sleep(1500);
    run("app-scratch", ["quit", app.name]);
    const after = await clips(), clip = after[0];
    assert.deepEqual([after.length, active().length], [before + 1, 0]);
    assert.ok(clip.durationMs > 1000 && clip.durationMs < 3500, String(clip.durationMs));
    return `${clip.durationMs} ms`;
  }],
  ["helmd is down when it stops: kept here, and in Clips once helmd runs", async () => {
    const before = (await clips()).length;
    run("app-scratch", ["start", app.name]); await appUp();
    await openPanel(); await record(); await recording(); await sleep(1000);
    run("helmd-scratch", ["stop"]); await sleep(1000); await pill("stop");
    await until("kept", () => spools().some((spool) => spool.status === "error"), 10000);
    run("helmd-scratch", ["start"], { KEEP: "1" });
    await until("sent", async () => (await clips()).length === before + 1, 45000);
    assert.ok(!spools().some((spool) => spool.status === "error"));
  }],
];
await suite(process.env.PART === "recover" ? keepAndRecover : recordAndSave, true);
