/**
 * Runs the test build for real: a menu bar item appears, a helmd of its own starts, and everything ends again.
 *
 *   bun apps/mac/scripts/try.ts [part ...]        after scripts/build.sh
 *
 * It uses its own folders and port, opens no Ardia, asks macOS for nothing and touches no installed Helm. Parts: run alone
 * with their name, such as `crash`. Not a *.test.ts: CI's Linux machines can't run it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
/** A copy of the app whose helmd is a small script, for what the real one doesn't do on demand. */
function pretend(how: string): void {
  prepare();
  app = join(room, "Helm Test.app");
  const copied = run("cp", ["-c", "-R", built, app]);
  if (copied.status !== 0) throw new Error(copied.stderr);
  rmSync(engine());
  writeFileSync(engine(), `#!${process.execPath}\n${pretended}`);
  chmodSync(engine(), 0o755);
  env.HELM_PRETEND = how;
  open();
}
/** No such app: a test never brings up the person's own Ardia. */
const env: Record<string, string> = { HELM_ARDIA_APP: "dev.helm.no-ardia", HELM_LOCAL_PORT: String(PORT) };
const open = () => run("open", ["-n", "-g", ...Object.entries({ ...env, HELM_DATA_DIR: data(), HELM_APP_DIR: own() }).flatMap(([name, value]) => ["--env", `${name}=${value}`]), app]);
async function end(): Promise<void> {
  if (appPid()) say("app", "ending");
  await until("the app ends", () => !appPid() && !helmdPid(), 12_000).catch(() => {
    for (const pid of [appPid(), helmdPid()]) if (pid) process.kill(pid, "SIGKILL");
  });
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
const how = process.env.HELM_PRETEND;
if (how === "dies") { console.error("Error: pretended"); process.exit(3); }
if (how === "stubborn") process.on("SIGTERM", () => {});
await Bun.write(process.env.HELM_DATA_DIR + "/credentials.json", JSON.stringify({ ownerToken: "pretended" }));
const threads = { t1: { id: "t1" }, t2: { id: "t2", parentThreadId: "t1", handoff: {} }, t3: { id: "t3" } };
Bun.serve({
  port: Number(process.env.HELM_PORT), hostname: "127.0.0.1",
  async fetch(request, server) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return Response.json({ service: "helmd", podId: "here" });
    if (pathname === "/ws/desktop") return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
    if (pathname === "/app/") return new Response("Helm", { status: how === "nopages" ? 404 : 200 });
    const { method, params } = await request.json();
    if (method.startsWith("dictation.")) {
      const { audioBase64, ...rest } = params;
      require("node:fs").appendFileSync(process.env.HELM_DATA_DIR + "/asked.jsonl", JSON.stringify({ method, ...rest, bytes: audioBase64 && Buffer.from(audioBase64, "base64").length }) + "\\n");
      // A key nobody has, for the few seconds of a test.
      if (method === "dictation.get") return Response.json({ result: { config: { enabled: true, shortcut: "Control+Alt+Shift+F19", provider: "auto", polish: true, autoPaste: true, restoreClipboard: true }, status: { activeProvider: "groq" }, history: [] } });
      if (method === "dictation.prewarm") return Response.json({ result: {} });
      const text = how === "hears nothing" ? "" : method === "dictation.finalize" ? params.rawText + "." : params.skipHistory ? "piece" : "Hello there";
      return Response.json({ result: { text, rawText: text, provider: "groq", polished: !params.rawOnly, latencyMs: 5 } });
    }
    if (method === "runs.list") return Response.json({ result: { items: ["t1", "t2", "t3"].map((threadId) => ({ podId: "here", threadId })).concat({ podId: "elsewhere", threadId: "t9" }) } });
    return Response.json({ result: { thread: threads[params.threadId] } });
  },
  websocket: { message(socket, text) { if (how !== "refuses" && JSON.parse(text).token === "pretended") socket.send('{"type":"ready"}'); } },
});
`;

/** A page's call to the app, as helmd relays it. The browser's key is what `ardia.json` says. */
const call = async (method: string, key: string, params: object = {}) => {
  const token = JSON.parse(read(join(data(), "credentials.json"))).ownerToken as string;
  const answer = await fetch(`http://helm.localhost:${PORT}/api/desktop/call`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, origin: `http://helm.localhost:${PORT}`, "x-helm-app-key": key },
    body: JSON.stringify({ method, params }),
  });
  return await answer.json() as { result?: any; error?: string };
};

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
const asked = () => read(join(data(), "asked.jsonl")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const press = () => say("dictation", "key", "toggle");
const listens = () => until("it listens", () => pill()?.phase === "listening", 5000);
const says = (label: string) => until(`the pill says ${label}`, () => pill()?.label === label, 8000);
const clipboard = () => run("osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); ObjC.unwrap($.NSPasteboard.pasteboardWithName("dev.helm.mac.test").stringForType("public.utf8-plain-text"))']).stdout.trim();
const helmRuns = () => until("Helm runs", () => log().some((line) => line.msg === "engine" && line.data?.state === "ready") && log().some((line) => line.msg === "hotkey"));

const parts: Record<string, () => Promise<void>> = {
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
  /** From the key to the clipboard. Pasting takes Accessibility, so it says that it only copied. */
  async dictate() {
    pretendSound(20); pretend("dictates"); await helmRuns();
    check("the key works", log().some((line) => line.msg === "hotkey" && line.data.state === "on"));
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
    check("microphones", (await get("microphone.get")).result.devices.length === 3);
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
  /** Opening it twice leaves one. */
  async twice() {
    start(); await ready();
    open(); await wait(2500);
    check("one app", pids(binary()).length === 1);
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
