/**
 * Runs the test build for real: a menu bar item appears, a helmd of its own starts, and everything ends again.
 *
 *   bun apps/mac/scripts/try.ts [part ...]        after scripts/build.sh
 *
 * It uses its own folders and port, opens no Ardia, asks macOS for nothing and touches no installed Helm. Parts: run alone
 * with their name, such as `crash`. Not a *.test.ts: CI's Linux machines can't run it.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statfsSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mac = join(import.meta.dir, "..");
const built = join(mac, "build", "Helm Test.app");
/** The app under test: the one that was built, or a copy of it with a pretended helmd (`pretend`). */
let app = built;
const binary = () => join(app, "Contents/MacOS/Helm"), engine = () => join(app, "Contents/Resources/bin/helmd");
/** A free one each time, so that several checkouts can be tried at once. */
const PORT = await new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); });
});
const origin = `http://127.0.0.1:${PORT}`;
const tell = join(mac, "build", "tell");
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const run = (program: string, args: string[]) => spawnSync(program, args, { encoding: "utf8" });

if (!existsSync(binary())) throw new Error("Build it first: apps/mac/scripts/build.sh");
const made = run("xcrun", ["clang", "-fobjc-arc", join(mac, "scripts/tell.m"), "-framework", "Foundation", "-o", tell]);
if (made.status !== 0) throw new Error(made.stderr);

let room = "";
const data = () => join(room, "helmd"), own = () => join(room, "app");
const pids = (what: string) => run("pgrep", ["-f", what]).stdout.split("\n").filter(Boolean).map(Number);
const appPid = () => pids(binary())[0];
const helmdPid = () => pids(engine())[0];
const say = (to: string, kind: string, text = "") => run(tell, [app, to, kind, text]);
const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
const log = () => read(join(own(), "logs/main.jsonl")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { msg: string; data?: any });
const menu = () => { try { return (JSON.parse(read(join(own(), "menu.json"))) as { label: string }[]).map((item) => item.label); } catch { return []; } };
const healthy = async () => { try { return (await (await fetch(`${origin}/health`, { signal: AbortSignal.timeout(500) })).json()).service === "helmd"; } catch { return false; } };

async function until(what: string, test: () => unknown, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return; await wait(100); }
  throw new Error(`Never happened: ${what}\nmenu: ${JSON.stringify(menu())}\nlog:\n${log().slice(-12).map((line) => JSON.stringify(line)).join("\n")}`);
}
function prepare(): void {
  app = built;
  room = realpathSync(mkdtempSync(join(tmpdir(), "helm-mac-try-")));
  for (const dir of [data(), own(), join(room, "home")]) mkdirSync(dir, { recursive: true });
}
function start(): void { prepare(); open(); }
/** A copy of the app whose helmd is a small script, for what the real one doesn't do on demand. `largest`: of any file, in kB. */
function pretend(how: string, before = () => {}, start = true, largest = 0): void {
  prepare();
  before();
  app = join(room, "Helm Test.app");
  const copied = run("cp", ["-c", "-R", built, app]);
  if (copied.status !== 0) throw new Error(copied.stderr);
  mkdirSync(join(engine(), ".."), { recursive: true });
  rmSync(engine(), { force: true });
  writeFileSync(engine(), `#!${process.execPath}\n${pretended}`);
  chmodSync(engine(), 0o755);
  env.HELM_PRETEND = how;
  if (!start) return;
  if (!largest) { open(); return; }
  // `open` hands no limits on. A write over this one fails, as the signal is off.
  spawn("/bin/bash", ["-c", `trap '' XFSZ; ulimit -f ${largest}; exec "$0"`, binary()], { env: { ...process.env, ...env, HELM_DATA_DIR: data(), HELM_APP_DIR: own() }, stdio: "ignore" });
}
/** No such app: a test never brings up the person's own Ardia. */
const env: Record<string, string> = { HELM_ARDIA_APP: "dev.helm.no-ardia", HELM_LOCAL_PORT: String(PORT) };
const open = () => run("open", ["-n", "-g", ...Object.entries({ ...env, HELM_DATA_DIR: data(), HELM_APP_DIR: own() }).flatMap(([name, value]) => ["--env", `${name}=${value}`]), app]);
async function end(): Promise<void> {
  if (appPid()) say("app", "ending");
  await until("the app ends", () => !appPid() && !helmdPid(), 12_000).catch(() => {
    for (const pid of [appPid(), helmdPid()]) if (pid) process.kill(pid, "SIGKILL");
  });
  for (const pid of pids(join(ardia(), "Contents/MacOS/Ardia"))) process.kill(pid);
  env.HELM_ARDIA_APP = "dev.helm.no-ardia";
  if (room) rmSync(room, { recursive: true, force: true });
  if (env.HELM_DICTATION_SOUND) rmSync(env.HELM_DICTATION_SOUND, { force: true });
  delete env.HELM_DICTATION_SOUND;
}
const ready = () => until("Helm runs and has its link", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready") && menu()[0]?.startsWith("Helm"));
const check = (what: string, ok: unknown) => { if (!ok) throw new Error(`Wrong: ${what}\nmenu: ${JSON.stringify(menu())}`); };
const listen = (answer: string | undefined) => new Promise<Server>((done) => {
  const server = createServer((socket) => { socket.on("error", () => {}); if (answer !== undefined) socket.end(answer); });
  server.listen(PORT, "127.0.0.1", () => done(server));
});

const pretended = `
const { appendFileSync } = require("node:fs");
const how = process.env.HELM_PRETEND;
/** What the app said, for a test to read; and what the test wants it to hear, by a POST to /pretend. */
const heard = (text) => appendFileSync(process.env.HELM_DATA_DIR + "/heard", text + "\\n");
let link, events, seq = 0, woke = 0;
const chat = (id, title, unreadCount, more) => ({
  id, title, kind: "side_chat", status: "active", unreadCount,
  updatedAt: "2026-12-30T10:0" + unreadCount + ":00.000Z",
  notices: { shortTitle: title, replyReady: "Reply ready · " + title, waiting: "Waiting for you · " + title, handoffFailed: "Background work needs attention in Chat" },
  ...more,
});
/** What the lists say when it has news. */
const lists = {
  "threads.list": { items: [chat("thr_01JZZZZZZZZZZZZZZZZZZZZZZA", "Trip to Oslo", 0), chat("thr_01JZZZZZZZZZZZZZZZZZZZZZZB", "Taxes & more", 2), chat("thr_01JZZZZZZZZZZZZZZZZZZZZZZC", "Handed on", 1, { handoff: { originRunId: "run_0" }, parentThreadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZB" })] },
  "secrets.requests.list": { items: [{ id: "s1", title: "A key for the Hub", status: "pending" }] }, "quietTime.get": { config: { enabled: false } }, "runs.list": { items: [] },
  "tasks.list": { items: [{ id: "tsk_1", key: "HLM-7", title: "Book the harbour hotel", status: "working", labels: ["travel"], updatedAt: "2026-12-30T10:00:00.000Z" }] },
  "projects.list": { projects: [{ id: "prj_01JZZZZZZZZZZZZZZZZZZZZZZD", name: "Norway", description: "Two weeks in June" }] }, "memory.matters.list": { items: [] }, "studio.list": { items: [] },
  "automations.list": { items: [] }, "clips.list": { clips: [{ id: "clp_1", title: "Harbour at night", createdAt: "2026-12-30T10:00:00.000Z" }] }, "memory.matters.search": { matters: [] },
  "threads.search": { items: [{ threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA", title: "Trip to Oslo", kind: "side_chat", messageId: "msg_1", snippet: "a room\\n by the fjord", updatedAt: "2026-12-30T10:00:00.000Z" }] },
  "projects.thread": { thread: { id: "thr_01JZZZZZZZZZZZZZZZZZZZZZZD" } },
};
if (how === "dies") { console.error("Error: pretended"); process.exit(3); }
if (how === "stubborn") process.on("SIGTERM", () => {});
await Bun.write(process.env.HELM_DATA_DIR + "/credentials.json", JSON.stringify({ ownerToken: "pretended" }));
const threads = { t1: { id: "t1" }, t2: { id: "t2", parentThreadId: "t1", handoff: {} }, t3: { id: "t3" } };
Bun.serve({
  port: Number(process.env.HELM_PORT), hostname: "127.0.0.1", maxRequestBodySize: 2 ** 31,
  async fetch(request, server) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return Response.json({ service: "helmd", podId: "here" });
    if (pathname === "/ws/desktop") return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
    if (pathname === "/ws/events") return request.headers.get("authorization") === "Bearer pretended" && server.upgrade(request, { data: "events" }) ? undefined : new Response("no", { status: 401 });
    if (pathname === "/happens") { events?.send(JSON.stringify({ kind: "event", seq: ++seq, at: "", event: await request.json() })); return new Response("ok"); }
    if (pathname === "/breaks") { events?.close(); return new Response("ok"); }
    if (pathname === "/app/") return new Response("Helm", { status: how === "nopages" ? 404 : 200 });
    if (pathname === "/pretend") { link?.send(await request.text()); return new Response("ok"); }
    // What a clip meets: a full disk, said before the body is there, then a helmd that ends in the middle, then a good one.
    if (pathname === "/api/clips/upload") {
      const seen = process.env.HELM_DATA_DIR + "/uploads", n = (await Bun.file(seen).exists() ? await Bun.file(seen).text() : "").length;
      await Bun.write(seen, "x".repeat(n + 1));
      if (how === "clips" && n === 0) return Response.json({ error: "This pod's disk is almost full." }, { status: 507 });
      if (how === "clips" && n === 1) { await request.body.getReader().read(); process.exit(4); }
      const form = await request.formData();
      await Bun.write(process.env.HELM_DATA_DIR + "/got", form.get("video").size + " " + JSON.parse(form.get("meta")).id);
      return Response.json({ clip: { id: "clp_1" } });
    }
    const { method, params } = await request.json();
    heard(method);
    if (how === "writes slowly" && method === "hub.status") return Response.json({ result: { connected: true } });
    if (how === "writes slowly" && method === "clips.transcribe") { await Bun.sleep(6000); heard("the words are there"); return Response.json({ result: {} }); }
    if (method === "clips.publishToHub") return Response.json({ result: { clip: { title: "A clip", hubShare: { watchUrl: "https://hub.example/" + params.id } } } });
    if (method === "threads.search" && !params.query.includes("harbour")) return Response.json({ result: { items: [] } });
    if (method === "tasks.list" && params.query) return Response.json({ result: { items: [] } });
    if (how === "news" && lists[method]) return Response.json({ result: lists[method] });
    if (method === "power.woke" && how === "wakes" && ++woke < 3) return new Response("not yet", { status: 503 });
    if (method === "power.sleeping") await Bun.sleep(300);
    if (method === "hub.files.status") return Response.json({ result: { folderPath: "not/a/whole/path" } });
    if (method.startsWith("dictation.")) {
      const { audioBase64, ...rest } = params;
      appendFileSync(process.env.HELM_DATA_DIR + "/asked.jsonl", JSON.stringify({ method, ...rest, bytes: audioBase64 && Buffer.from(audioBase64, "base64").length }) + "\\n");
      // A key nobody has, for the few seconds of a test.
      if (method === "dictation.get") return Response.json({ result: { config: { enabled: true, shortcut: "Control+Alt+Shift+F19", provider: "auto", polish: true, autoPaste: true, restoreClipboard: true }, status: { activeProvider: "groq" }, history: [] } });
      if (method === "dictation.prewarm") return Response.json({ result: {} });
      if (how === "slow") await Bun.sleep(30_000);
      const text = how === "hears nothing" ? "" : method === "dictation.finalize" ? params.rawText + "." : params.skipHistory ? "piece" : "Hello there";
      return Response.json({ result: { text, rawText: text, provider: "groq", polished: !params.rawOnly, latencyMs: 5 } });
    }
    if (/^(agents|threads\\.(create|send|message$))/.test(method)) appendFileSync(process.env.HELM_DATA_DIR + "/asked.jsonl", JSON.stringify({ method, ...params }) + "\\n");
    if (method === "agents.list") return Response.json({ result: { roles: how === "nomodel" ? [] : [{ id: "agt_1" }] } });
    if (method === "threads.create") return Response.json({ result: { thread: { id: params.id } } });
    if (method === "threads.send") return how === "loses" ? new Response("gone", { status: 502 }) : Response.json({ result: { message: { id: params.messageId } } });
    if (method === "threads.message") return Response.json({ result: { message: { id: params.messageId } } });
    if (method.startsWith("system.update_")) return Response.json({ result: { repo: "example/helm", latestVersion: "9.9.9", autoUpdate: false, desktopPlatforms: ["darwin-arm64"], pods: [{ phase: "available" }], clients: [] } });
    if (method === "runs.list") return Response.json({ result: { items: ["t1", "t2", "t3"].map((threadId) => ({ podId: "here", threadId })).concat({ podId: "elsewhere", threadId: "t9" }) } });
    return Response.json({ result: { thread: threads[params.threadId] } });
  },
  websocket: { open(socket) { if (socket.data === "events") { events = socket; socket.send('{"kind":"hello","podId":"here","streamId":"s","protocolVersion":1}'); } }, message(socket, text) { if (socket.data === "events") { heard(text); return; } link = socket; if (!text.includes("pretended")) heard(text); if (how !== "refuses" && JSON.parse(text).token === "pretended") socket.send('{"type":"ready"}'); } },
});
`;

/** What Ask Helm told its native part, the last of each kind, and what reached the pretended helmd. */
const lines = (path: string) => read(path).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const pointed = (what: string) => lines(join(own(), "point.jsonl")).filter((line: any) => line.what === what).map((line: any) => line.data);
const posted = (method: string) => asked().filter((line) => line.method === method);
const running = () => until("Helm runs", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready"));
/** Has the app draw its own windows into build/pictures/<name>. */
async function picture(name: string): Promise<void> {
  const folder = join(mac, "build/pictures", name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  say("app", "draw", folder);
  await until("a picture", () => readdirSync(folder).length, 3000);
}
const inFront = () => run("lsappinfo", ["front"]).stdout.trim();

/** A page's call to the app, as helmd relays it. The browser's key is what `ardia.json` says. */
const call = async (method: string, key: string, params: object = {}) => {
  const token = JSON.parse(read(join(data(), "credentials.json"))).ownerToken as string;
  const answer = await fetch(`http://helm.localhost:${PORT}/api/desktop/call`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, origin: `http://helm.localhost:${PORT}`, "x-helm-app-key": key },
    body: JSON.stringify({ method, params }),
  });
  return await answer.json() as { result?: any; error?: string };
};

/** What the setup window says and what the app told the pretended helmd, one a line. */
const setup = () => { try { return JSON.parse(read(join(own(), "setup.json"))) as { view: any; busy: string; error: string }; } catch { return undefined; } };
const step = () => setup()?.view.steps.find((one: { state: string }) => one.state === "now")?.id as string | undefined;
const heard = () => read(join(data(), "heard")).split("\n").filter(Boolean);
const tells = (frame: object) => fetch(`${origin}/pretend`, { method: "POST", body: JSON.stringify(frame) });
/** A page's call by way of the pretended helmd, with the key the app gave the browser. */
let callsMade = 0;
async function asks(method: string, params: object = {}): Promise<{ ok: boolean; result?: any; error?: string }> {
  const id = `call_${++callsMade}`, { key } = JSON.parse(read(join(own(), "ardia.json"))) as { key: string };
  await tells({ type: "call", id, method, params, key });
  const answer = () => heard().filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).find((frame) => frame.type === "result" && frame.id === id);
  await until(`an answer to ${method}`, answer, 8000);
  return answer();
}
/** The pretended Ardia of scripts/ardia.m, and what it was opened with. */
const ardia = () => join(room, "Ardia.app");
const opened = () => read(join(room, "opened")).split("\n").slice(0, -1);
function installArdia(): void {
  mkdirSync(join(ardia(), "Contents/MacOS"), { recursive: true });
  const built = run("xcrun", ["clang", "-fobjc-arc", join(mac, "scripts/ardia.m"), "-framework", "AppKit", "-o", join(ardia(), "Contents/MacOS/Ardia")]);
  if (built.status !== 0) throw new Error(built.stderr);
  writeFileSync(join(ardia(), "Contents/Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Ardia</string>
    <key>CFBundleIdentifier</key><string>dev.helm.mac.test.ardia</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`);
}
/** Everything set up but the permissions, with the plugin switched on. */
async function settle(how: string, ready = true): Promise<void> {
  pretend(how, () => { env.HELM_ARDIA_APP = ardia(); installArdia(); if (ready) writeFileSync(join(own(), "ardia.json"), JSON.stringify({ permissionsSeen: true })); });
  await until("Helm is in Ardia", () => step() === "enable");
}
/** Dictates `sound`: seconds of a tone, or of silence when negative. Nothing listens to a microphone, and the person's clipboard stays. */
function pretendSound(...sound: number[]): void {
  const samples = sound.flatMap((seconds) => Array.from({ length: Math.abs(seconds) * 16_000 }, (_, i) => seconds < 0 ? 0 : Math.round(9000 * Math.sin(i * 0.09))));
  const file = Buffer.alloc(44 + samples.length * 2);
  samples.forEach((sample, i) => file.writeInt16LE(sample, 44 + i * 2));
  env.HELM_DICTATION_SOUND = join(tmpdir(), `helm-mac-try-sound-${process.pid}.wav`);
  writeFileSync(env.HELM_DICTATION_SOUND, file);
}
const pill = () => { try { return JSON.parse(read(join(own(), "pill.json"))) as { phase: string; label: string; mic: string; rows: { id: string; label: string }[] }; } catch { return undefined; } };
const recordings = () => join(data(), "dictation/recordings");
const saved = () => { try { return readdirSync(recordings()).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(recordings(), name), "utf8"))); } catch { return []; } };
/** Recordings nobody has written down yet, 60 seconds each, and the key a page needs to have them tried again. */
function leave(...ids: string[]): void {
  mkdirSync(recordings(), { recursive: true });
  const sound = Buffer.alloc(44 + 60 * 32_000);
  for (let i = 44; i < sound.length; i += 2) sound.writeInt16LE(Math.round(9000 * Math.sin(i * i)), i);
  for (const id of ids) {
    const audioPath = join(recordings(), `${id}.wav`), at = new Date().toISOString();
    writeFileSync(audioPath, sound);
    writeFileSync(join(recordings(), `${id}.json`), JSON.stringify({ id, status: "failed", audioPath, mimeType: "audio/wav", bytes: sound.length, durationMs: 60_000, createdAt: at, updatedAt: at }));
  }
  writeFileSync(join(own(), "ardia.json"), JSON.stringify({ added: true, key: "k".repeat(43) }));
}
const asked = () => read(join(data(), "asked.jsonl")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const press = () => say("dictation", "key", "toggle");
const listens = () => until("it listens", () => pill()?.phase === "listening", 5000);
const says = (label: string) => until(`the pill says ${label}`, () => pill()?.label === label, 8000);
const clipboard = () => run("osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); ObjC.unwrap($.NSPasteboard.pasteboardWithName("dev.helm.mac.test").stringForType("public.utf8-plain-text"))']).stdout.trim();
const helmRuns = () => until("Helm runs", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready") && log().some((line) => line.msg === "hotkey" && line.data.who === "dictation"));
/** GitHub with one release: the built app as 9.9.9. The connection breaks once, in the middle of the disk image. */
function github(right = true, id = "dev.helm.mac.test", version = "9.9.9", minOs = "15.0") {
  const next = join(room, "next/Helm Test.app"), image = join(room, "next.dmg"), name = "Helm_9.9.9_aarch64.dmg";
  mkdirSync(join(room, "next"));
  for (const [program, args] of [
    ["cp", ["-c", "-R", built, next]],
    ["plutil", ["-replace", "CFBundleShortVersionString", "-string", version, join(next, "Contents/Info.plist")]],
    ["plutil", ["-replace", "CFBundleIdentifier", "-string", id, join(next, "Contents/Info.plist")]],
    ["plutil", ["-replace", "LSMinimumSystemVersion", "-string", minOs, join(next, "Contents/Info.plist")]],
    ["codesign", ["--force", "--sign", "-", "--options", "runtime", "--timestamp=none", "--entitlements", join(mac, "Helm.entitlements"), next]],
    ["hdiutil", ["create", "-quiet", "-srcfolder", join(room, "next"), "-format", "ULFO", image]],
  ] as const) { const did = run(program, [...args]); if (did.status !== 0) throw new Error(`${program}: ${did.stderr}`); }
  const bytes = readFileSync(image), half = bytes.length >> 1, asked: string[] = [];
  const sum = new Bun.CryptoHasher("sha256").update(right ? bytes : "something else").digest("hex");
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (data) => {
      const head = data.toString(), path = head.split(" ")[1]!, from = Number(/^range: bytes=(\d+)-/im.exec(head)?.[1] ?? 0);
      asked.push(`${path.split("/").pop()} ${from}`);
      const say = (status: string, more: string, body: Uint8Array | string) => { socket.write(`HTTP/1.1 ${status}\r\netag: "a"\r\nconnection: close\r\n${more}\r\n\r\n`); socket.end(body); };
      if (path === "/example/helm/releases/download/v9.9.9/SHA256SUMS.txt") say("200 OK", `content-length: ${66 + name.length}`, `${sum}  ${name}`);
      else if (path !== `/example/helm/releases/download/v9.9.9/${name}`) say("404 Not Found", "content-length: 0", "");
      else if (!from) say("200 OK", `content-length: ${bytes.length}`, bytes.subarray(0, half));
      else say("206 Partial Content", `content-length: ${bytes.length - from}\r\ncontent-range: bytes ${from}-${bytes.length - 1}/${bytes.length}`, bytes.subarray(from));
    });
  });
  return new Promise<{ asked: string[]; close: () => void }>((done) => server.listen(0, "127.0.0.1", () => {
    env.HELM_UPDATE_FROM = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    done({ asked, close: () => { server.close(); delete env.HELM_UPDATE_FROM; } });
  }));
}
const installed = () => run("plutil", ["-extract", "CFBundleShortVersionString", "raw", join(app, "Contents/Info.plist")]).stdout.trim();

async function update(meanwhile?: () => void, begin: () => unknown = () => say("updates", "menu", "install")): Promise<void> {
  pretend("works", undefined, false);
  const server = await github();
  try {
    open();
    await until("the menu offers it", () => menu().includes("Update to Latest (9.9.9)"));
    const first = appPid();
    await begin();
    await until("the menu says so", () => menu().includes("Updating to 9.9.9…"), 5000);
    if (meanwhile) { await until("it goes in", () => log().some((line) => line.msg === "installing the update"), 60_000); meanwhile(); }
    await until("the new one runs", () => appPid() && appPid() !== first && log().some((line) => line.msg === "Helm launched" && line.data.version === "9.9.9"), 60_000);
    check(`only the rest was asked for again (${server.asked})`, server.asked.length === 3 && /dmg 0$/.test(server.asked[1]!) && !/ 0$/.test(server.asked[2]!));
    check("the version in place", installed() === "9.9.9");
    check(`nothing is left (${readdirSync(room)})`, !existsSync(join(own(), "update")) && !readdirSync(room).some((name) => name.endsWith(".helm-update")));
    await until("its own helmd is up, without Ardia", async () => await healthy() && log().filter((line) => line.msg === "engine" && line.data?.state === "ready").length === 2);
    // It is the newest now, so nothing is offered. This helmd is the real one.
    check("nothing more to update", !menu().includes("Update to Latest (9.9.9)"));
  } finally { server.close(); }
}

/** An update that is turned down leaves the app as it is. */
async function refused(why: RegExp, ...release: Parameters<typeof github>): Promise<void> {
  pretend("works", undefined, false);
  const server = await github(...release);
  try {
    open();
    await until("the menu offers it", () => menu().includes("Update to Latest (9.9.9)"));
    const first = appPid();
    say("updates", "menu", "install");
    await until("it is refused", () => log().some((line) => line.msg === "update failed" && why.test(line.data.error)), 60_000);
    check("the old one still runs", appPid() === first && installed() !== "9.9.9" && menu().includes("Update to Latest (9.9.9)"));
    check("nothing is left", !existsSync(join(own(), "update")));
  } finally { server.close(); }
}

/** One of helmd's calls, as the app makes them. */
const rpc = async (method: string, params: object) => {
  const token = JSON.parse(read(join(data(), "credentials.json"))).ownerToken as string;
  const answer = await fetch(`${origin}/api/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ id: "try", method, params }) });
  return (await answer.json() as { result?: any }).result;
};
/** The recordings on this computer, newest last. */
const spools = () => {
  const dir = join(own(), "clips/spools");
  return (existsSync(dir) ? readdirSync(dir) : []).filter((id) => existsSync(join(dir, id, "meta.json")))
    .map((id) => ({ ...JSON.parse(read(join(dir, id, "meta.json"))) as { id: string; status: string; clipId: string; durationMs: number; width: number }, dir: join(dir, id) }));
};
/** Presses Record in the panel. The pictures and the tone are the app's own: macOS is asked for nothing. */
async function record(mode: "both" | "screen" | "camera", transcript = false): Promise<void> {
  say("clips", "menu", "record");
  for (const [id, value] of [["mode", mode], ["countdown", "0"], ["transcript", transcript ? "1" : ""]]) say("clips", "pick", JSON.stringify({ id, value }));
  await wait(800);
  say("clips", "record");
  await until("it records", () => menu().includes("Stop Recording") && spools().some((spool) => spool.status === "recording"));
}

/** Something happens in the pretended helmd. */
const happens = (event: object) => fetch(`${origin}/happens`, { method: "POST", body: JSON.stringify(event) });
const thread = (letter: string, title: string, unreadCount: number, more: object = {}) => happens({
  type: "thread.updated",
  thread: {
    id: `thr_01JZZZZZZZZZZZZZZZZZZZZZZ${letter}`,
    title,
    kind: "side_chat",
    status: "active",
    unreadCount,
    updatedAt: "2026-12-31T10:00:00.000Z",
    notices: { shortTitle: title, replyReady: `Reply ready · ${title}`, waiting: `Waiting for you · ${title}`, handoffFailed: "Background work needs attention in Chat" },
    ...more,
  },
});
const noticed = () => { try { return JSON.parse(read(join(own(), "notice.json"))) as { body: string; at: { chat: string; hash: string }; unless_front: string }; } catch { return undefined; } };
/** What the search panel shows, its rows as `<section>: <title>`. */
const search = () => { try { return JSON.parse(read(join(own(), "search.json"))) as { open: boolean; at: string; note: string; x: number; y: number; sections: { title: string; rows: { key: string; title: string; detail: string }[] }[] }; } catch { return undefined; } };
const rows = () => search()?.sections.flatMap((part) => part.rows.map((row) => `${part.title}: ${row.title}`)) ?? [];
const types = (key: string) => say("app", "type", key);

const parts: Record<string, () => Promise<void>> = {
  /** What happens in helmd: the number and the chats in the menu, notifications, and a connection that breaks. */
  async news() {
    await settle("news");
    await tells({ type: "browser", connected: true });
    const listed = () => menu().slice(0, menu().indexOf("Record a Clip…")).filter(Boolean).slice(1);
    await until("the menu names them", () => listed().join() === "Waiting for You,A key for the Hub,New,Taxes & more,Mark All as Read", 8000);
    await thread("A", "Trip to Oslo", 1);
    await wait(500);
    check("one that is new waits a moment", !listed().includes("Trip to Oslo"));
    await until("then it is there, the newest first", () => listed()[3] === "Trip to Oslo", 3000);
    await thread("A", "Trip to Oslo", 0);
    await until("read, it is gone at once", () => !listed().includes("Trip to Oslo"), 500);
    // A reply, from the question on.
    await happens({ type: "message.created", message: { id: "m1", threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA", authorType: "owner" } });
    await happens({ type: "run.started", run: { id: "run_1", threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA", status: "running" } });
    await happens({ type: "run.finished", run: { id: "run_1", threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA", status: "completed" }, noticeText: "Reply ready · Trip to Oslo" });
    await until("its notification", () => noticed()?.body === "Reply ready · Trip to Oslo", 3000);
    // An agent waits for the person: said once, by the chat's name alone. A page that shows the chat says so.
    const asking = (id: string, status: string) => happens({
      type: `secret_request.${status === "pending" ? "created" : "resolved"}`,
      request: { id, title: "Harbour key", status, threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA" },
      ...(status === "pending" ? { noticeText: "Waiting for you · Trip to Oslo" } : {}),
    });
    await asking("s2", "pending");
    await until("it is said", () => noticed()?.body === "Waiting for you · Trip to Oslo" && !noticed()!.unless_front, 3000);
    await until("and in the menu, first", () => listed()[1] === "Trip to Oslo", 3000);
    await asking("s2", "provided");
    await until("answered, it goes", () => read(join(own(), "notice-gone.txt")) === "chat:thr_01JZZZZZZZZZZZZZZZZZZZZZZA" && !listed().includes("Trip to Oslo"), 3000);
    check("a page on screen", (await asks("chat.onScreen", { threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA", on: true })).ok);
    await asking("s3", "pending");
    await until("only when Ardia isn't in front", () => noticed()?.unless_front, 3000);
    await asking("s3", "provided");
    check("what is asked for is nowhere", !/Harbour/.test(read(join(own(), "asked.json")) + read(join(own(), "logs/main.jsonl")) + read(join(own(), "notice.json"))));
    // The connection breaks: it goes on where it was.
    const subscribed = () => heard().filter((line) => line.startsWith('{"kind":"subscribe"'));
    check("only what it needs", subscribed().length === 1 && !subscribed()[0]!.includes("delta") && !subscribed()[0]!.includes("sinceSeq"));
    await fetch(`${origin}/breaks`);
    await until("it listens again", () => subscribed().length === 2, 5000);
    check(`from where it was (${subscribed()[1]})`, subscribed()[1]!.endsWith(',"sinceSeq":9}'));
    await happens({ type: "run.finished", run: { id: "run_2", threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA", status: "failed", error: "no key" }, noticeText: "Agent run failed: no key" });
    await until("a failure is said", () => noticed()?.body === "Agent run failed: no key", 3000);
    say("feed", "menu", "read");
    await until("they are marked as read", () => heard().includes("threads.bulk"), 3000);
    const before = opened().length;
    say("feed", "menu", "secrets");
    await until("the question's page", () => opened().length > before || heard().some((line) => line.includes("show_page") && line.includes("tab=secrets")), 5000);
  },
  /** The search panel, by the calls of Helm's plugin and by keys that go to the panel alone. Nothing takes the person's keyboard. */
  async search() {
    await settle("news");
    await tells({ type: "browser", connected: true });
    await until("Helm's lists are here", () => heard().includes("clips.list"), 8000);
    const front = inFront();
    const tabs = [{ id: "tab_1", title: "Weather in Oslo", url: "https://www.weather.test/oslo", at: Date.now() - 60_000 }, { id: "tab_2", title: "Here", url: "https://here.test/", at: Date.now(), here: true }, { id: "tab_3", title: "Helm", url: `http://helm.localhost:${PORT}/app/?popout=section:agents&bare=1#thread=thr_01JZZZZZZZZZZZZZZZZZZZZZZB`, at: Date.now() - 120_000 }];
    const opens = (sent = Date.now()) => asks("search.open", { sent, frame: [100, 100, 1200, 800], dark: false, tabs });
    check("too late", (await opens(Date.now() - 2000)).result.open === false && !search()?.open);
    const from = Date.now();
    check("it opens", (await opens()).result.open === true);
    console.log(`      open after ${Date.now() - from} ms`);
    await until("where the person was last, without the tab in front", () => rows().join() === "Recent: Weather in Oslo,Recent: Taxes & more", 2000);
    check("over the browser's window", search()!.x === 380 && search()!.y === 212);
    await wait(300); await picture("search-recent");
    await asks("search.more", { bookmarks: [{ id: "bm_1", title: "Harbour webcam", url: "https://cam.test/" }], visits: [] });
    types("harbour");
    await until("all kinds of things", () => ["Work: Book the harbour hotel", "Clips: Harbour at night", "Bookmarks: Harbour webcam", "Chats: Trip to Oslo"].every((row) => rows().includes(row)), 3000);
    const first = search()!.at;
    types("down");
    await until("the next row", () => search()!.at !== first, 1000);
    types("up"); types("up");
    await until("round to the last", () => search()!.at === search()!.sections.at(-1)!.rows.at(-1)!.key, 1000);
    await wait(300); await picture("search-typed");
    types("return");
    await until("it closes", () => !search()!.open && rows().length === 0, 1000);
    check("nothing of the browser's is left", !/weather|webcam/i.test(read(join(own(), "logs/main.jsonl")) + read(join(own(), "search.json"))));
    await opens();
    types("escape"); await until("Escape closes it", () => !search()!.open, 1000);
    await opens(); types("cmd-p"); await until("so does ⌘P", () => !search()!.open, 1000);
    await opens(); check("and the plugin's second call", (await opens()).result.open === false && !search()!.open);
    await opens(); types("weather"); await until("the tab", () => rows()[0] === "Tabs: Weather in Oslo", 2000);
    types("return");
    await until("the browser is asked for it", () => heard().some((line) => line.includes("show_tab") && line.includes("tab_1")), 2000);
    check("the panel stays until it is there", search()!.open);
    await until("or for a moment", () => !search()!.open, 1000);
    await opens(); types("norway"); await until("the project", () => rows()[0] === "Projects: Norway", 2000);
    types("return");
    await until("its chat is made and shown", () => heard().includes("projects.thread") && heard().some((line) => line.includes("show_chat") && line.includes("ZZD")), 3000);
    await until("it closes", () => !search()!.open, 1000);
    await opens(); types("zzzz"); await until("nothing", () => search()!.note === "Nothing found", 2000);
    await wait(300); await picture("search-nothing");
    types("escape");
    check("the app in front stayed it", inFront() === front);
  },
  /** With a real helmd: its events arrive, and search finds what was just made. */
  async events() {
    const key = "k".repeat(43);
    prepare();
    writeFileSync(join(own(), "ardia.json"), JSON.stringify({ added: true, key }));
    open(); await ready();
    await until("it listens", () => log().some((line) => line.msg === "listening to events"), 8000);
    check("helmd gives its lists", !log().some((line) => line.msg === "helmd didn't give its lists"));
    const { roles } = await rpc("agents.list", {}), { thread: made } = await rpc("threads.create", { roleId: roles?.[0]?.id, title: "Harbour plan", kind: "side_chat" });
    await rpc("tasks.create", { title: "Paint the harbour", status: "backlog" });
    check("the chat", made?.id);
    check("the panel opens", (await call("search.open", key, { sent: Date.now(), dark: true, tabs: [] })).result?.open === true);
    types("harbour");
    await until("both are found", () => rows().includes("Chats: Harbour plan") && rows().includes("Work: Paint the harbour"), 5000);
    await wait(300); await picture("search-dark");
    types("escape");
    await until("it closes", () => !search()!.open, 1000);
  },
  /** A clip from Record to Clips: on the disk while it runs, a pause that isn't in it, and Restart and Discard leave nothing. */
  async clip() {
    env.HELM_CLIPS_PRETEND = "1";
    start(); await ready();
    await record("both");
    say("clips", "pill", "restart");
    await until("one recording, not two", () => spools().length === 1 && menu().includes("Pause"));
    await until("a piece on the disk", () => Bun.file(join(spools()[0]!.dir, "raw.mp4")).size > 10_000);
    say("clips", "pill", "pause");
    await until("the menu says so", () => menu().includes("Resume"));
    await wait(3000);
    say("clips", "pill", "pause");
    await wait(2500);
    say("clips", "key");
    await until("it is in Clips", async () => (await rpc("clips.list", {})).clips?.length === 1);
    await until("it is known as sent", () => spools()[0]!.status === "uploaded");
    const [clip] = (await rpc("clips.list", {})).clips, [spool] = spools();
    check(`what helmd has (${JSON.stringify(clip)})`, clip.id === spool!.clipId && clip.mimeType === "video/mp4" && clip.hasAudio && clip.hasThumbnail && clip.width === 1670 && clip.height === 1080);
    check(`its length, without the pause (${clip.durationMs})`, clip.durationMs > 4000 && clip.durationMs < 8000);
    if (process.env.KEEP) cpSync(join(own(), "clips"), process.env.KEEP, { recursive: true });
    await record("screen");
    say("clips", "menu", "discard");
    await until("nothing is left of it", () => spools().length === 1 && menu().includes("Record a Clip…"));
  },
  /** The app is killed while it records. The next one sends what is there. */
  async clipcrash() {
    env.HELM_CLIPS_PRETEND = "1";
    start(); await ready();
    await record("camera");
    await until("two pieces on the disk", () => spools()[0]!.durationMs > 4000);
    process.kill(appPid()!, "SIGKILL");
    await until("it is gone", () => !appPid());
    open(); await ready();
    await until("it is in Clips", async () => (await rpc("clips.list", {})).clips?.length === 1);
    const [clip] = (await rpc("clips.list", {})).clips;
    check(`its length (${clip.durationMs})`, clip.durationMs > 4000 && clip.hasAudio);
    if (process.env.KEEP) cpSync(join(own(), "clips"), process.env.KEEP, { recursive: true });
  },
  /** A recording of the Electron app, too large to be sent at once: refused, cut off, and then sent by itself. */
  async clipsend() {
    const id = "clp_01JAAAAAAAAAAAAAAAAAAAAAAA", size = 300 * 1024 * 1024, dir = () => join(own(), "clips/spools/spool_old");
    pretend("clips", () => {
      mkdirSync(dir(), { recursive: true });
      writeFileSync(join(dir(), "meta.json"), JSON.stringify({ id: "spool_old", title: "Old", createdAt: "2026-12-30T10:00:00Z", durationMs: 9000, mimeType: "video/webm;codecs=vp9,opus", bytes: size, status: "saved", hasCamera: false, hasAudio: false, videoPath: "/x", clipId: id }));
      writeFileSync(join(dir(), "raw.webm"), "");
      truncateSync(join(dir(), "raw.webm"), size); // Takes no disk space.
    });
    await until("the refusal", () => log().some((line) => line.msg === "a recording was not sent" && /Pod upload failed \(507\): This pod's disk is almost full/.test(line.data.error)));
    await until("the menu counts it", () => menu().includes("Show Recording Not in Clips Yet"));
    check("it is still here", existsSync(join(dir(), "raw.webm")) && spools()[0]!.status === "error");
    say("clips", "again");
    await until("it is sent once helmd is back", () => existsSync(join(data(), "got")), 60_000);
    check(`all of it (${read(join(data(), "got"))})`, read(join(data(), "got")) === `${size} ${id}`);
    await until("it is known as sent", () => spools()[0]!.status === "uploaded" && !menu().includes("Show Recording Not in Clips Yet"));
    check("the cut off one was said", log().filter((line) => line.msg === "a recording was not sent").length === 2);
  },
  /**
   * A video that can't be written to its end, as on a full disk: no file may be larger than 50 kB here. What was whole is kept,
   * macOS can make it again, and that happens once although helmd takes it only the third time.
   */
  async clipfull() {
    env.HELM_CLIPS_PRETEND = "1";
    pretend("clips", undefined, true, 50);
    await until("Helm runs", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready"));
    say("clips", "pick", JSON.stringify({ id: "mic", value: "off" }));
    await record("both");
    const video = join(spools()[0]!.dir, "raw.mp4");
    await until("the end of the disk", () => log().some((line) => line.msg === "a piece could not be written"), 60_000);
    await until("the refusal", () => log().some((line) => line.msg === "a recording was not sent" && /507/.test(line.data.error)));
    const first = statSync(video);
    check(`it was made again (${first.size} bytes)`, first.size > 10_000 && !readFileSync(video).includes("moof") && readFileSync(video).includes("moov"));
    say("clips", "again");
    await until("it is sent once helmd is back", () => existsSync(join(data(), "got")), 60_000);
    check("it was made again only once", statSync(video).ino === first.ino);
  },
  /** The link on the Hub is on the clipboard (one of the test's own) while the words of that clip, and of the one before, are still being written down. */
  async cliplink() {
    env.HELM_CLIPS_PRETEND = "1";
    pretend("writes slowly");
    await until("Helm runs", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready"));
    for (const n of [0, 1]) {
      await record("screen", true);
      await wait(1500);
      say("clips", "key");
      await until("it is known as sent", () => spools().filter((spool) => spool.status === "uploaded").length === n + 1);
      await until("its link is copied", () => spools().some((spool) => clipboard() === `https://hub.example/${spool.clipId}`) && heard().filter((line) => line === "clips.publishToHub").length === n + 1, 2000);
      await until("its notification leads to that clip", () => spools().some((spool) => noticed()?.at.hash === `clip=${spool.clipId}` && clipboard().endsWith(spool.clipId)), 2000);
      check(`before the words (${heard()})`, heard().includes("clips.transcribe") && !heard().includes("the words are there"));
    }
    await until("both have their words", () => heard().filter((line) => line === "the words are there").length === 2, 15_000);
  },
  /** Quit while it records: the clip is saved and sent first. */
  async clipquit() {
    env.HELM_CLIPS_PRETEND = "1";
    start(); await ready();
    await record("screen");
    await wait(2500);
    say("app", "ending");
    await until("the app and its helmd end", () => !appPid() && !helmdPid(), 20_000);
    check(`it was sent (${JSON.stringify(spools())})`, spools()[0]?.status === "uploaded");
  },
  async start() {
    start(); await ready();
    // macOS doesn't let a test build hear a lone modifier, and it isn't asked to.
    await until("the key's line", () => menu().includes("Right Option Needs Accessibility…"), 5000);
    check("the menu", JSON.stringify(menu().slice(1)) === JSON.stringify(["Right Option Needs Accessibility…", "", "Record a Clip…", "Open Ardia", "Set Up…", "", "Quit Helm"]));
    check("helmd's folder", existsSync(join(data(), "credentials.json")));
    check("one helmd", pids(engine()).length === 1);
  },
  /** helmd dies: the app sees it at once by its link, and starts another. */
  async crash() {
    start(); await ready();
    const first = helmdPid()!;
    process.kill(first, "SIGKILL");
    await until("a new helmd", async () => helmdPid() && helmdPid() !== first && await healthy());
    check("said in the log", log().some((line) => line.msg === "helmd exited" && /signal/.test(line.data.exit)));
  },
  /** Another program has the port: Helm starts nothing, says so, and takes the port once it is free. */
  async port() {
    const other = await listen("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi");
    try {
      start();
      await until("the menu says so", () => menu()[0] === "Helm can’t start");
      check("nothing was started", !helmdPid());
    } finally { other.close(); }
    await until("Helm takes the port", healthy);
  },
  /** The same with one that says what helmd says. It never hears the owner's token, and never gets a recording or anything else. */
  async poser() {
    prepare();
    env.HELM_CLIPS_PRETEND = "1";
    writeFileSync(join(data(), "credentials.json"), JSON.stringify({ ownerToken: "made-up" }));
    // Sent before, and its words are still missing.
    const old = join(own(), "clips/spools/spool_old");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "raw.mp4"), "video");
    writeFileSync(join(old, "meta.json"), JSON.stringify({ id: "spool_old", createdAt: "2026-12-30T10:00:00Z", status: "uploaded", autoTranscribe: true, clipId: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA" }));
    const asked: string[] = [];
    const poser = Bun.serve({ port: PORT, hostname: "127.0.0.1", async fetch(request) {
      asked.push(`${new URL(request.url).pathname} ${JSON.stringify([...request.headers])} ${await request.text()}`);
      return Response.json({ service: "helmd", podId: "here" });
    } });
    try {
      open();
      await until("the menu says so", () => menu()[0] === "Helm can’t start");
      say("power", "sleep"); say("power", "wake"); say("dictation", "link", "up"); say("updates", "look");
      await record("screen");
      await wait(2500);
      say("clips", "key");
      await until("the clip stays here", () => log().some((line) => line.msg === "a recording was not sent"));
      await until("the person is told", () => /saved on this computer. It goes to Clips as soon as/.test(noticed()?.body ?? ""));
      say("clips", "link", "up");
      say("clips", "place", JSON.stringify({ id: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA", format: "mp4", mime: "video/mp4", path: join(room, "out.mp4") }));
      await until("no export either", () => log().some((line) => line.msg === "export failed"));
      await wait(2000);
      check(`nothing counts as done (${JSON.stringify(spools())})`, spools().every((spool) => spool.id === "spool_old" ? (spool as any).autoTranscribe : spool.status === "error") && spools().length === 2);
      check("nothing was started", !helmdPid());
      check(`only looks (${asked})`, asked.length && asked.every((one) => one.startsWith("/health ")) && !asked.some((one) => one.includes("made-up")));
    } finally { await poser.stop(true); }
    await until("Helm takes the port", healthy);
    await until("and its link", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready"));
    await until("the clip is sent", async () => (await rpc("clips.list", {})).clips?.length === 1 && spools().every((spool) => spool.status === "uploaded"));
  },
  /** helmd dies, and a program that says what helmd says is quicker than the next one. It isn't taken for helmd. */
  async taken() {
    start(); await ready();
    const asked: string[] = [];
    process.kill(helmdPid()!, "SIGKILL");
    let poser: ReturnType<typeof Bun.serve> | undefined;
    for (let i = 0; !poser && i < 200; i++) { try { poser = Bun.serve({ port: PORT, hostname: "127.0.0.1", fetch(request) { asked.push(new URL(request.url).pathname); return Response.json({ service: "helmd", podId: "here" }); } }); } catch { await wait(5); } }
    try {
      check("it has the port", poser);
      await until("the menu says so", () => menu()[0] === "Helm can’t start", 8000);
      check(`only looks (${asked})`, asked.every((path) => path === "/health"));
    } finally { await poser?.stop(true); }
    await until("Helm takes the port", healthy);
  },
  /** The same with one that never answers. */
  async silent() {
    const other = await listen(undefined);
    try {
      start();
      await until("the menu says so", () => menu()[0] === "Helm can’t start", 30_000);
      check("nothing was started", !helmdPid());
    } finally { other.close(); }
  },
  /** Restart Engine in the setup window. */
  async restart() {
    start(); await ready();
    const first = helmdPid();
    say("engine", "restart");
    await until("another helmd", async () => helmdPid() && helmdPid() !== first && await healthy());
  },
  /** A helmd from somewhere else is used, and still runs when the app has ended. */
  async borrowed() {
    prepare();
    const helmd = Bun.spawn([engine()], {
      env: { PATH: process.env.PATH, HOME: join(room, "home"), HELM_PORT: String(PORT), HELM_DATA_DIR: data(), HELM_TAILSCALE: "0", HELM_TELEMETRY: "0", HELM_WEB_DIR: join(app, "Contents/Resources/web") },
      stdout: "ignore", stderr: "ignore",
    });
    try {
      await until("helmd", healthy);
      open(); await ready();
      check("no second helmd", pids(engine()).length === 1);
      say("app", "ending");
      await until("the app ends", () => !appPid());
      check("helmd still runs", await healthy());
    } finally { helmd.kill(); await helmd.exited; }
  },
  /** Helm's pages: the right key gets an answer, a wrong one doesn't. */
  async link() {
    prepare();
    writeFileSync(join(own(), "ardia.json"), JSON.stringify({ added: true, key: "k".repeat(43) }));
    open(); await ready();
    await until("the link", async () => (await call("app.status", "k".repeat(43))).result, 3000);
    const good = await call("app.status", "k".repeat(43));
    check(`app.status (${JSON.stringify(good)})`, good.result?.platform === "darwin" && good.result?.connected === false);
    const bad = await call("app.status", "x".repeat(43));
    check(`a wrong key (${JSON.stringify(bad)})`, /Add Helm to Ardia again/.test(bad.error ?? ""));
    const unknown = await call("dictation.start", "k".repeat(43));
    check("a call that isn't on the list", !unknown.result && unknown.error);
  },
  /** Quit with nothing at work doesn't ask, and takes helmd along. */
  async quit() {
    start(); await ready();
    say("quit", "menu", "quit");
    await until("the app and its helmd end", () => !appPid() && !helmdPid(), 10_000);
  },
  /** `kill`, as helmd's updater does it, and the next one opened in the same moment: the first ends properly, the second waits. */
  async terminated() {
    pretendSound(20); start(); await ready();
    const first = appPid()!, engineBefore = helmdPid()!;
    press(); await listens(); await wait(500);
    process.kill(first, "SIGTERM");
    open();
    await until("another one runs, with a helmd of its own", async () => appPid() && appPid() !== first && helmdPid() && helmdPid() !== engineBefore && await healthy());
    check("the first ended as a quit does", log().filter((line) => line.msg === "quitting").length === 1 && log().filter((line) => line.msg === "ended").length === 1);
    check(`the dictation is whole (${JSON.stringify(saved())})`, saved().length === 1 && saved()[0].status === "pending" && saved()[0].durationMs >= 500 && saved()[0].bytes > 44);
    await until("it owns that helmd", () => log().filter((line) => line.msg === "engine" && line.data?.state === "ready").length === 2);
    for (const signal of ["SIGINT", "SIGHUP"] as const) {
      process.kill(appPid()!, signal);
      await until(`both end after ${signal}`, () => !appPid() && !helmdPid(), 10_000);
      if (signal === "SIGINT") { open(); await until("again", () => appPid() && healthy()); }
    }
  },
  /** Quit asks at once, whatever is being written down. */
  async slow() {
    pretend("slow", () => leave("one", "two", "three")); await helmRuns();
    for (const id of ["one", "two", "three"]) check(`${id} is tried again`, (await asks("recordings.retry", { id })).ok);
    await until("the first is on its way", () => asked().some((line) => line.method === "dictation.transcribe"));
    const from = Date.now();
    say("quit", "menu", "quit");
    await until("the question", () => log().some((line) => line.msg === "asks before it quits"), 3000);
    console.log(`      asked after ${Date.now() - from} ms`);
    check("one after the other", asked().filter((line) => line.method === "dictation.transcribe").length === 1);
    say("quit", "answer", "yes");
    await until("the app and its helmd end", () => !appPid() && !helmdPid(), 5000);
  },
  /** A helmd that is stuck when Quit is pressed: it goes on without an answer. */
  async stuck() {
    pretend("works"); await helmRuns();
    process.kill(helmdPid()!, "SIGSTOP");
    say("quit", "menu", "quit");
    await until("the app and its helmd end", () => !appPid() && !helmdPid(), 9000);
  },
  /** No room for the small copy of a recording: it is sent as it is, and Helm goes on. */
  async full() {
    const image = join(tmpdir(), `helm-mac-try-full-${process.pid}.dmg`), disk = join(tmpdir(), `helm-mac-try-full-${process.pid}`);
    rmSync(image, { force: true });
    mkdirSync(disk, { recursive: true });
    const made = run("hdiutil", ["create", "-quiet", "-size", "3m", "-fs", "HFS+", "-volname", "helm-mac-try", image]), there = run("hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", disk, image]);
    if (made.status !== 0 || there.status !== 0) throw new Error(made.stderr + there.stderr);
    try {
      pretend("dictates", () => {
        mkdirSync(join(disk, "recordings")); symlinkSync(disk, join(data(), "dictation"));
        leave("one");
        // All but 60 KB. The small copy of a minute needs four times that.
        const { bavail, bsize } = statfsSync(disk);
        writeFileSync(join(disk, "filler"), Buffer.alloc(bavail * bsize - 60_000));
      });
      await helmRuns();
      const first = appPid();
      check("it is tried again", (await asks("recordings.retry", { id: "one" })).ok);
      await until("it is written down", () => log().some((line) => line.msg === "recording tried again" && line.data.ok));
      const sent = asked().find((line) => line.method === "dictation.transcribe");
      check(`as it is (${JSON.stringify(sent)})`, sent.mimeType === "audio/wav" && sent.bytes === 44 + 60 * 32_000);
      check("Helm still runs", appPid() === first);
      check(`nothing is left of the copy (${readdirSync(recordings())})`, !readdirSync(recordings()).some((name) => name.includes(".m4a")));
      const { bavail, bsize } = statfsSync(disk);
      check(`its room is free again (${bavail * bsize})`, bavail * bsize > 30_000);
    } finally {
      say("app", "ending");
      await until("the app ends", () => !appPid(), 8000).catch(() => {});
      run("hdiutil", ["detach", "-force", "-quiet", disk]);
      rmSync(image, { force: true }); rmSync(disk, { recursive: true, force: true });
    }
  },
  /** Chats at work: it asks, and work handed on counts for the chat it came from. The dialog is up for a moment. */
  async asks() {
    pretend("works");
    await until("Helm runs", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready"));
    say("quit", "menu", "quit");
    await until("the question", () => log().some((line) => line.msg === "asks before it quits" && line.data.chats === 2));
    check("it still runs", appPid() && await healthy());
    say("quit", "answer", "yes");
    await until("the app and its helmd end", () => !appPid() && !helmdPid(), 5000);
  },
  /** helmd ends right away, each time. */
  async dies() {
    pretend("dies");
    await until("the menu says so", () => menu()[0] === "Helm couldn't start");
    await until("the third try", () => log().filter((line) => line.msg === "helmd spawned").length >= 3, 10_000);
    check("its last words", log().some((line) => line.msg === "helmd exited" && line.data.stderr?.[0] === "Error: pretended"));
  },
  /** A helmd without Helm's pages, as from another version. */
  async nopages() {
    pretend("nopages");
    await until("the menu says so", () => menu()[0] === "Another Helm is running");
  },
  /** A restart that was called off: the next end is only an end. */
  async calledoff() {
    pretend("works"); await running();
    say("quit", "restart");
    await until("the question", () => log().some((line) => line.msg === "asks before it quits"));
    say("quit", "answer", "no");
    say("app", "ending");
    await until("both end", () => !appPid() && !helmdPid(), 6000);
    await wait(2500);
    check("nothing starts again", !appPid());
  },
  /** One that never lets the app in. */
  async refuses() {
    pretend("refuses");
    await until("the menu says so", () => menu()[0] === "Another Helm is running", 40_000);
  },
  /** One that doesn't end when it is asked to. */
  async stubborn() {
    pretend("stubborn");
    await until("Helm runs", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready"));
    const from = Date.now();
    say("app", "ending");
    await until("both end", () => !appPid() && !helmdPid(), 6000);
    check("it had time to end by itself", Date.now() - from > 2300);
  },
  /** helmd hangs. The menu says so only after the third look, and Restart Engine gets rid of it. */
  async hangs() {
    start(); await ready();
    const first = helmdPid()!;
    process.kill(first, "SIGSTOP");
    await until("the menu says so", () => menu()[0] === "Helm isn’t responding", 60_000);
    say("engine", "restart");
    await until("another helmd", async () => helmdPid() && helmdPid() !== first && await healthy());
    await until("the menu is as before", () => menu()[0] === "Helm isn't set up yet");
  },
  /**
   * Ask Helm. The composer and the overlay are on screen for a moment and take the keyboard, so nobody should be typing.
   * Without Accessibility and Screen Recording, which a test never asks for: no text, no picture.
   */
  async point() {
    pretend("works"); await running();
    const front = inFront();
    say("point", "start");
    await until("the composer", () => pointed("show").length === 1);
    check("nothing is read when a page opens it", !pointed("front").length);
    say("point", "point");
    await until("the overlay", () => pointed("mark").length);
    // Dictated before, and written down only now.
    say("point", "said", "Look at this:");
    await wait(300);
    check("the words wait", !pointed("insert").length);
    const { screen } = pointed("mark")[0];
    say("point", "at", JSON.stringify({ x: screen.x + 300, y: screen.y + 300 }));
    await until("a look at what is there", () => pointed("mark").length > 1);
    say("point", "region", JSON.stringify({ x: screen.x + 200, y: screen.y + 200, width: 300, height: 200 }));
    await until("the composer beside the rectangle", () => pointed("show").at(-1).kind === "region");
    await until("the words are in it", () => pointed("insert").join() === String("Look at this:".length), 2000);
    check("below it", pointed("show").at(-1).frame.y === screen.y + 408 && pointed("mark").at(-1).fixed);
    check(`the app in front stays there (${front}, ${inFront()})`, inFront() === front);
    say("point", "ask", "What is this?");
    await until("the question", () => posted("threads.send").length === 1);
    const [sent] = posted("threads.send"), [made] = posted("threads.create");
    check("a chat with an id of its own", /^thr_[0-9A-HJKMNP-TV-Z]{26}$/.test(made.id) && made.kind === "side_chat" && sent.threadId === made.id && sent.messageId === made.id.replace("thr_", "msg_"));
    check("what it is about", /^What is this\?\n\n<helm_point_context>\nPointed at: .* · region 300×200\n/.test(sent.content) && sent.wake === true);
    await until("it goes on in Ardia", () => log().some((line) => line.msg === "could not open Ardia") && pointed("close").length === 1);
    // With its key: what is in front is read. Then dropped again.
    const shown = pointed("show").length;
    say("point", "key");
    await until("what is in front", () => pointed("show").length > shown && pointed("show").at(-1).kind === "screen" && !pointed("show").at(-1).reading);
    check("it is another app's, and can be dropped", pointed("show").at(-1).pid > 0 && pointed("show").at(-1).pid !== appPid() && pointed("show").at(-1).can_drop);
    say("point", "drop");
    await until("nothing attached", () => pointed("show").at(-1).kind === "plain");
    say("point", "close");
    await until("it is closed", () => pointed("close").length === 2);
  },
  /** No model yet: the composer says so, and nothing is sent. */
  async nomodel() {
    pretend("nomodel"); await running();
    say("point", "start"); say("point", "ask", "Hello?");
    await until("it says so", () => pointed("show").at(-1)?.error === "Connect Helm to a model before starting a chat.");
    check("the question stays", !pointed("close").length && !posted("threads.create").length);
  },
  /** helmd took the question, but its answer got lost: that isn't a failure. */
  async loses() {
    pretend("loses"); await running();
    say("point", "start"); say("point", "ask", "Hello?");
    await until("the chat is opened all the same", () => pointed("close").length);
    check("sent once, and looked for", posted("threads.send").length === 1 && posted("threads.message").length === 1);
  },
  /** Without Ardia, Open Ardia brings up setup and leaves nothing hanging. */
  async ardia() {
    start(); await ready();
    say("ardia", "menu", "open");
    await until("it was tried", () => log().some((line) => line.msg === "could not open Ardia"), 5000);
  },
  /** Restarting itself, for a key that works only after one. */
  async again() {
    start(); await ready();
    const first = appPid();
    say("quit", "restart");
    await until("another one runs", () => appPid() && appPid() !== first, 15_000);
    await until("it came up quietly", () => log().filter((line) => line.msg === "Helm launched").length === 2);
  },
  /** From nothing to all done: Ardia comes, Helm puts itself in, the person switches it on and says Not Now to permissions. */
  async setup() {
    pretend("works", () => { env.HELM_ARDIA_APP = ardia(); });
    await until("setup asks for Ardia", () => step() === "ardia");
    // Somebody wants a chat meanwhile. It opens when all is there.
    say("links", "open", "helm://chat/thread/thr_wanted?run=run_1");
    await until("it can't", () => log().some((line) => line.msg === "could not open Ardia"), 25_000);
    installArdia();
    await until("Helm is in Ardia", () => step() === "enable", 5000);
    const place = join(own(), "ardia-config"), address = JSON.parse(read(join(place, "helm.json"))) as { url: string; key: string };
    check("the plugin", existsSync(join(place, "plugins/helm/plugin.json")) && existsSync(join(place, "plugins/helm/src/main.ts")));
    check("the address and the key", address.url === `http://helm.localhost:${PORT}` && address.key.length === 43 && address.key === JSON.parse(read(join(own(), "ardia.json"))).key);
    for (const file of [join(place, "helm.json"), join(own(), "ardia.json")]) check(`${file} is private`, (statSync(file).mode & 0o777) === 0o600);
    say("setup", "act", "openPlugins");
    await until("Ardia's plugin settings", () => opened().includes("ardia://settings/plugins"));
    await tells({ type: "browser", connected: true });
    await until("the permissions step", () => step() === "permissions", 5000);
    check("its rows", setup()!.view.rows.length === 3 && setup()!.view.skip.act === "skipPermissions");
    say("setup", "act", "skipPermissions");
    await until("the window closes", () => !setup(), 5000);
    check("the menu", menu()[0]?.endsWith("is running"));
    // The plugin is asked first, and here it says nothing.
    await until("the chat is asked for", () => heard().some((line) => line.includes("show_page") && line.includes("thr_wanted")), 3000);
    await until("the chat opens", () => opened().some((url) => url.endsWith("#thread=thr_wanted")), 5000);
    check("one window was opened", log().filter((line) => line.msg === "setup window opened").length === 1);
  },
  /** Taken out of Ardia, Helm says so and comes back only when the person wants it. */
  async removed() {
    await settle("works");
    await tells({ type: "browser", connected: true });
    await until("all is there", () => !setup());
    await tells({ type: "browser", connected: false });
    rmSync(join(own(), "ardia-config/plugins/helm"), { recursive: true });
    say("setup", "menu", "show");
    await until("setup says so", () => step() === "add" && /taken out/.test(setup()!.view.steps[1].text), 5000);
    await wait(2500);
    check("it didn't come back by itself", !existsSync(join(own(), "ardia-config/plugins/helm")));
    say("setup", "act", "addPlugin");
    await until("it is back, and has to be switched on again", () => step() === "enable", 5000);
    check("the button rests", setup()!.busy === "");
  },
  /** helmd fails while everything is set up: the window comes up once, and goes when it works again. */
  async trouble() {
    await settle("works");
    await tells({ type: "browser", connected: true });
    await until("all is there", () => !setup());
    await until("a new chat", () => opened().some((url) => url.endsWith("#new")));
    process.kill(helmdPid()!, "SIGKILL");
    writeFileSync(engine(), "#!/bin/sh\nexit 1\n");
    await until("the window says so", () => setup()?.view.title === "Helm couldn’t start", 15_000);
    check("a button", setup()!.view.button.act === "tryAgain");
    writeFileSync(engine(), `#!${process.execPath}\n${pretended}`);
    say("setup", "act", "tryAgain");
    await until("helmd is back", healthy);
    await until("the menu is as before", () => !/start/.test(menu()[0] ?? ""), 8000);
    await tells({ type: "browser", connected: true });
    await until("the window goes", () => !setup(), 8000);
    // Longer than it takes to ask the plugin and then open the address.
    await wait(2500);
    check("the person goes on where they were", opened().filter((url) => url.endsWith("#new")).length === 1);
  },
  /** Links from other apps, a click on a notification, and what a page may ask for. */
  async links() {
    await settle("works");
    await tells({ type: "browser", connected: true });
    await until("all is there", () => !setup());
    await until("a new chat", () => opened().some((url) => url.endsWith("#new")));
    say("links", "open", "https://example.com/a?b=1#c");
    await until("a web page", () => opened().includes("https://example.com/a?b=1#c"));
    check("the log has no whole address", !read(join(own(), "logs/main.jsonl")).includes("b=1"));
    say("links", "open", "https://me:secret@example.com/");
    say("links", "open", "file:///etc/passwd");
    say("links", "open", "helm://chat/studio/app_1?page=home");
    await until("an App", () => opened().some((url) => url.endsWith("section:apps&bare=1#app=app_1&page=home")));
    check("nothing else", !opened().some((url) => /secret|passwd/.test(url)));
    const token = "abcdefghijABCDEFGHIJ0123";
    say("links", "open", `helm://join?link=${encodeURIComponent(`https://hub.example.com/join#${token}`)}`);
    await until("joining a Hub is asked about in the settings", () => [...opened(), ...heard()].some((line) => line.includes(`section:settings&bare=1#tab=hub&join=https%3A%2F%2Fhub.example.com%2Fjoin%23${token}`)));
    check("the log has no token", !read(join(own(), "logs/main.jsonl")).includes(token));
    say("notices", "clicked", JSON.stringify({ chat: "thr_01JZZZZZZZZZZZZZZZZZZZZZZZ" }));
    await until("the chat of a notification", () => heard().some((line) => line.includes("show_chat") && line.includes("thr_01JZZZ")), 3000);

    // Nothing that helmd would end the link over is sent to it.
    say("links", "open", "helm://chat/thread/foo");
    await until("its address instead", () => opened().some((url) => url.endsWith("#thread=foo")), 3000);
    check("helmd wasn't asked", !heard().some((line) => line.startsWith("{") && line.includes("foo")));
    check("Ardia's settings", (await asks("browserSettings.open")).result?.ok === true && opened().includes("ardia://settings"));
    const folder = await asks("cloudFolder.open");
    check(`a folder that isn't one (${JSON.stringify(folder)})`, folder.error === "Helm could not tell where the Cloud folder is.");
    const allowed = await asks("permissions.get");
    check(`permissions (${JSON.stringify(allowed)})`, allowed.result?.platform === "darwin" && typeof allowed.result.accessibility === "boolean" && ["not-determined", "denied", "granted"].includes(allowed.result.microphone)
      && ["not-determined", "denied", "granted"].includes(allowed.result.notifications) && Date.parse(allowed.result.checkedAt) > 0);
    check("an unknown permission", !(await asks("permissions.request", { kind: "contacts" })).ok);
    check("a test notification", (await asks("permissions.request", { kind: "notifications" })).ok && /look like this/.test(read(join(own(), "notice.json"))));
    const command = await asks("cli.status");
    check(`the helm command (${JSON.stringify(command)})`, command.result?.supported && command.result.installedPath === join(own(), "user-bin/helm") && !command.result.inSystemPath);
    check("its link", readlinkSync(join(own(), "user-bin/helm")) === realpathSync(engine()));
  },
  /** The Mac sleeps and wakes, as native/Power.m would say it: helmd hears both, in order, and waking again until it answers. */
  async power() {
    await settle("wakes");
    say("power", "sleep");
    say("power", "wake");
    await until("helmd knows", () => heard().filter((line) => line === "power.woke").length === 3, 6000);
    await wait(1500);
    const said = heard().filter((line) => line.startsWith("power."));
    check(`the order (${said})`, JSON.stringify(said) === JSON.stringify(["power.sleeping", "power.woke", "power.woke", "power.woke"]));
  },
  /** From the key to the clipboard. Pasting takes Accessibility, so it says that it only copied. */
  async dictate() {
    pretendSound(20); pretend("dictates"); await helmRuns();
    check("the key works", log().some((line) => line.msg === "hotkey" && line.data.who === "dictation" && line.data.state === "on"));
    const from = Date.now();
    press(); await listens();
    console.log(`      the pill was there after ${Date.now() - from} ms`);
    await until("sound on disk", () => saved()[0]?.bytes > 44, 4000);
    check("only this person can read it", (statSync(saved()[0].audioPath).mode & 0o777) === 0o600);
    press();
    await says("Copied · Enable Accessibility to paste");
    check(`the clipboard (${clipboard()})`, clipboard() === "Hello there");
    const [made] = saved(), whole = asked().find((line) => line.method === "dictation.transcribe");
    check(`the recording (${JSON.stringify(made)})`, made.status === "completed" && made.text === "Hello there" && made.mimeType === "audio/mp4" && existsSync(made.audioPath));
    check("the large one is gone", readdirSync(recordings()).filter((name) => name.endsWith(".wav")).length === 0);
    check(`what was sent (${JSON.stringify(whole)})`, whole.mimeType === "audio/wav" && whole.durationMs < made.durationMs && whole.audioPath === made.audioPath && whole.entryId === made.id);
    await until("the pill goes", () => read(join(own(), "pill.json")) === "", 3000);
  },
  /** Nobody spoke: the whole recording is sent, made small, in case somebody did. */
  async silence() {
    pretendSound(-20); pretend("hears nothing"); await helmRuns();
    press(); await listens(); await wait(1000); press();
    await says("No speech detected");
    const sent = asked().find((line) => line.method === "dictation.transcribe");
    check(`what was sent (${JSON.stringify(sent)})`, sent.mimeType === "audio/mp4" && sent.bytes > 500 && sent.bytes === statSync(saved()[0].audioPath).size);
    check("the clipboard wasn't touched", !log().some((line) => line.msg === "insert text"));
  },
  /** What was said before a pause is sent while somebody talks on. */
  async pieces() {
    pretendSound(4, -1, 20); pretend("dictates"); await helmRuns();
    press(); await listens();
    await until("a piece", () => asked().some((line) => line.skipHistory), 8000);
    await wait(700); press();
    await until("all of it", () => asked().some((line) => line.method === "dictation.finalize"));
    const last = asked().find((line) => line.method === "dictation.finalize");
    check(`put together (${JSON.stringify(last)})`, last.rawText === "piece piece" && last.provider === "groq" && last.mimeType === "audio/mp4");
    await says("Copied · Enable Accessibility to paste");
    check("polished once", clipboard() === "piece piece." && asked().filter((line) => line.skipHistory).every((line) => line.rawOnly));
  },
  /** Another microphone while it listens, one that doesn't open, one that is pulled out, and Escape. */
  async microphones() {
    pretendSound(30); pretend("dictates"); await helmRuns();
    press(); await listens();
    say("dictation", "pill", "pick pretend-broken");
    await says("Couldn't open Broken Microphone · still on Pretended Microphone");
    say("dictation", "pill", "pick pretend-2");
    await until("the other one", () => pill()?.mic === "Temporary mic: Pretended Headset", 3000);
    say("dictation", "gone");
    await says("Mic disconnected · using Pretended Microphone");
    check("one recording", saved().length === 1);
    // What Carbon's Escape says.
    say("hotkeys", "pressed", "1");
    await until("nothing is left", () => saved().length === 0 && read(join(own(), "pill.json")) === "", 3000);
    check("nothing was sent", !asked().some((line) => line.method === "dictation.transcribe"));
  },
  /** The app is killed in the middle: what was said is still there, and is tried again from Settings. */
  async killed() {
    pretendSound(20); pretend("dictates"); await helmRuns();
    press(); await listens();
    await until("sound on disk", () => saved()[0]?.bytes > 44, 4000);
    process.kill(appPid()!, "SIGKILL");
    const [left] = saved(), file = readFileSync(left.audioPath);
    check("a whole WAV file", left.status === "recording" && file.readUInt32LE(40) === file.length - 44);
    await until("the app is gone", () => !appPid());
  },
  /** With a real helmd: the calls Settings makes, and a dictation no engine can write down. */
  async settings() {
    const key = "k".repeat(43);
    pretendSound(20); prepare();
    writeFileSync(join(own(), "ardia.json"), JSON.stringify({ added: true, key }));
    open(); await ready();
    const get = async (method: string, params?: object) => { const answer = await call(method, key, params); check(`${method}: ${JSON.stringify(answer)}`, answer.result !== undefined || answer.error); return answer; };
    const sync = await get("dictation.sync");
    check(`the key (${JSON.stringify(sync)})`, sync.result.shortcut === "RightOption" && sync.result.errorCode === "permission_denied");
    check("its state", (await get("dictation.hotkey")).result.state === "permission");
    check("resting", (await get("hotkeys.pause", { on: true })).result === null && (await get("dictation.hotkey")).result.state === "off");
    check("back", (await get("hotkeys.pause", { on: false })).result.shortcut === "RightOption" && (await get("dictation.hotkey")).result.state === "permission");
    const { devices } = (await get("microphone.get")).result;
    check("microphones, the one macOS uses first", devices.length === 3 && devices[0].deviceId === "pretend-1");
    const { chosen } = (await get("microphone.name", { name: "Home", deviceId: "pretend-2" })).result;
    check("a name", chosen.deviceId === "pretend-2" && JSON.parse(read(join(own(), "microphones.json"))).named[0].name === "Home");
    check("forgotten", !(await get("microphone.forget", { setup: chosen.setup })).result.chosen);
    check("one that isn't there", /no longer connected/.test((await get("microphone.set", { deviceId: "x" })).error ?? ""));
    press(); await listens(); await wait(1200); press();
    await says("Saved locally · Retry in Dictation");
    const [left] = (await get("recordings.list")).result;
    check(`the list (${JSON.stringify(left)})`, left.status === "failed" && left.error && left.durationMs > 1000);
    check("again", (await get("recordings.retry", { id: left.id })).result.ok);
    await until("it was tried", () => log().some((line) => line.msg === "recording tried again"));
    check("deleted", (await get("recordings.delete", { id: left.id })).result.ok && (await get("recordings.list")).result.length === 0 && saved().length === 0);
  },
  /** A new version: found, downloaded over a connection that breaks, put in the place of a copy of the app, and started. */
  update: () => update(),
  /** Quit while the new version goes in: that is finished first, and then Helm starts again instead of ending. */
  hurried: () => update(() => say("app", "ending")),
  /** "Update entire network", or an automatic one: helmd tells every app that listens to its events. */
  told: () => update(undefined, () => {
    const from = "https://github.com/example/helm/releases/download/v9.9.9";
    return happens({ type: "system.update.client_command", command: { commandId: "c1", targetVersion: "9.9.9", sha256SumsUrl: `${from}/SHA256SUMS.txt`, assets: [{ platform: "darwin-arm64", name: "Helm_9.9.9_aarch64.dmg", url: `${from}/Helm_9.9.9_aarch64.dmg` }] } });
  }),
  /** An update waits for the end of a recording, and for its way to helmd. */
  async patient() {
    env.HELM_CLIPS_PRETEND = "1";
    await update(undefined, async () => {
      await record("screen");
      say("updates", "menu", "install");
      await until("it is downloaded", () => existsSync(join(own(), "update")), 20_000);
      await wait(4000);
      check("it waits", menu().includes("Updating to 9.9.9…") && menu().includes("Stop Recording") && !log().some((line) => line.msg === "installing the update"));
      say("clips", "menu", "stop");
    });
    check("the clip was saved before", spools()[0]!.status !== "recording");
  },
  /** A download that isn't what the release says is never put in. */
  tampered: () => refused(/isn't what the release says/, false),
  /** Nor is somebody else's app, another version, or a build needing a newer macOS, however right its checksum. */
  async foreign() {
    await refused(/signature of the new Helm isn't right/, true, "com.example.somebody-else");
    await end();
    await refused(/another version of Helm/, true, "dev.helm.mac.test", "0.0.1");
    await end();
    await refused(/requires macOS 99\.0 or newer/, true, "dev.helm.mac.test", "9.9.9", "99.0");
  },
  /** What a crash left behind is sent at the next start, once, and not when that is turned off. */
  async reports() {
    const got: string[] = [];
    const sentry = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) { got.push(`${new URL(request.url).pathname}\n${await request.text()}`); return Response.json({}); } });
    env.HELM_SENTRY_DSN = `http://key@127.0.0.1:${sentry.port}/7`;
    const left = "Helm 0.9.0\nblood trap: bounds_check in helm:helm.x at src/x.blood:2: index 5 out of bounds for len 2\n";
    const key = "k".repeat(43);
    try {
      prepare();
      mkdirSync(join(own(), "logs"));
      writeFileSync(join(own(), "logs/errors.log"), left);
      writeFileSync(join(own(), "ardia.json"), JSON.stringify({ added: true, key }));
      open(); await ready();
      await until("the report", () => got.length === 1, 20_000);
      check(`the report (${got[0]})`, got[0]!.startsWith("/api/7/envelope/") && got[0]!.includes('"release":"helm@0.9.0"') && !got[0]!.includes("index 5"));
      await until("the link", async () => (await call("app.status", key)).result, 3000);
      const facts = (await call("diagnostics.get", key)).result;
      check(`diagnostics (${JSON.stringify(facts)?.slice(0, 300)})`, facts?.platform === "darwin" && facts.memory.totalMB > 1 && facts.mainEntries.length > 2 && JSON.stringify(facts).includes('"accessibility":'));
      check("reports are on", (await call("telemetry.get", key)).result?.active === true);
      check("reports are off", (await call("telemetry.set", key, { enabled: false })).result?.active === false);
      say("app", "ending");
      await until("the app ends", () => !appPid() && !helmdPid(), 12_000);
      writeFileSync(join(own(), "logs/errors.log"), left.replace("0.9.0", "0.9.1"));
      open();
      await until("the crash is noted", () => log().filter((line) => line.msg === "Helm had crashed").length === 2, 20_000);
      await wait(500);
      check("nothing was sent", got.length === 1);
    } finally { delete env.HELM_SENTRY_DSN; void sentry.stop(true); }
  },
  /** Two modules at once: what is said goes into the question. Escape ends the dictation and leaves the question open. */
  async spoken() {
    pretendSound(20); pretend("dictates"); await helmRuns();
    say("point", "start");
    await until("the composer has a microphone", () => pointed("show").at(-1)?.can_dictate);
    say("point", "mic"); await listens();
    say("hotkeys", "pressed", "1");
    await until("dictation is over", () => read(join(own(), "pill.json")) === "", 3000);
    check("the composer is still there", !pointed("close").length);
    say("point", "mic"); await listens(); await wait(800);
    await picture("composer");
    say("point", "mic");
    await says("Inserted");
    check(`the words are in it (${pointed("insert")})`, pointed("insert").join() === String("Hello there".length));
    check("not on the clipboard", !log().some((line) => line.msg === "insert text"));
    say("point", "close");
    await until("the composer goes", () => pointed("close").length === 1, 3000);
  },
  /** How the windows look: pictures the app makes of its own, in build/pictures. */
  /** The recorder: its panel, the pill, and the pill when the video is nearly as large as Clips takes. */
  async recorder() {
    env.HELM_CLIPS_PRETEND = "1";
    start(); await ready();
    say("clips", "menu", "record");
    await wait(1000); await picture("clips-panel");
    say("clips", "pick", JSON.stringify({ id: "more", value: "" }));
    await wait(500); await picture("clips-more");
    await record("both");
    await wait(1500); await picture("clips-pill");
    say("clips", "piece", JSON.stringify({ id: spools()[0]!.id, ms: 3_600_000, bytes: 1_990_000_000 }));
    await wait(800); await picture("clips-ends");
    say("clips", "menu", "discard");
    await until("nothing is left", () => spools().length === 0, 5000);
  },
  async looks() {
    pretend("works", () => { env.HELM_ARDIA_APP = ardia(); });
    await until("setup asks for Ardia", () => step() === "ardia");
    await wait(500); await picture("setup-ardia");
    installArdia();
    await until("Helm is in Ardia", () => step() === "enable", 5000);
    await wait(500); await picture("setup-enable");
    await tells({ type: "browser", connected: true });
    await until("the permissions step", () => step() === "permissions", 5000);
    await wait(500); await picture("setup-permissions");
  },
  /** Opening it twice leaves one. */
  async twice() {
    start(); await ready();
    // Nothing is set up here, so its window is what comes up.
    const setups = () => log().filter((line) => line.msg === "setup window opened").length;
    await until("setup", setup); say("setup", "closed"); await until("it is closed", () => !setup(), 3000);
    const before = setups();
    open(); await wait(2500);
    check("one app", pids(binary()).length === 1);
    check(`the first one comes up (${setups()})`, setups() === before + 1);
  },
};

const wanted = process.argv.slice(2);
let bad = 0;
if (appPid()) throw new Error("A test build runs already. Quit it first.");
for (const [name, part] of Object.entries(parts)) {
  if (wanted.length && !wanted.includes(name)) continue;
  const from = Date.now();
  try { await part(); console.log(`ok    ${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`); } catch (error) { bad++; console.log(`WRONG ${name}\n${error instanceof Error ? error.message : error}`); }
  await end();
}
process.exit(bad ? 1 : 0);
