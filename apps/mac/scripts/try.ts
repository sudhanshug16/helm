/**
 * Runs the test build for real: a menu bar item appears, a helmd of its own starts, and everything ends again.
 *
 *   bun apps/mac/scripts/try.ts [part ...]        after scripts/build.sh
 *
 * It uses its own folders and port, opens no Ardia, asks macOS for nothing and touches no installed Helm. Parts: run alone
 * with their name, such as `crash`. Not a *.test.ts: CI's Linux machines can't run it.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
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
function pretend(how: string, prepared = false, largest = 0): void {
  if (!prepared) prepare();
  app = join(room, "Helm Test.app");
  const copied = run("cp", ["-c", "-R", built, app]);
  if (copied.status !== 0) throw new Error(copied.stderr);
  rmSync(engine());
  writeFileSync(engine(), `#!${process.execPath}\n${pretended}`);
  chmodSync(engine(), 0o755);
  env.HELM_PRETEND = how;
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
  if (room) rmSync(room, { recursive: true, force: true });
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
  port: Number(process.env.HELM_PORT), hostname: "127.0.0.1", maxRequestBodySize: 2 ** 31,
  async fetch(request, server) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return Response.json({ service: "helmd", podId: "here" });
    if (pathname === "/ws/desktop") return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
    if (pathname === "/app/") return new Response("Helm", { status: how === "nopages" ? 404 : 200 });
    // What a clip meets: a full disk, said before the body is there, then a helmd that ends in the middle, then a good one.
    if (pathname === "/api/clips/upload") {
      const seen = process.env.HELM_DATA_DIR + "/uploads", n = (await Bun.file(seen).exists() ? await Bun.file(seen).text() : "").length;
      await Bun.write(seen, "x".repeat(n + 1));
      if (n === 0) return Response.json({ error: "This pod's disk is almost full." }, { status: 507 });
      if (n === 1) { await request.body.getReader().read(); process.exit(4); }
      const form = await request.formData();
      await Bun.write(process.env.HELM_DATA_DIR + "/got", form.get("video").size + " " + JSON.parse(form.get("meta")).id);
      return Response.json({ clip: { id: "clp_1" } });
    }
    const { method, params } = await request.json();
    if (method === "runs.list") return Response.json({ result: { items: ["t1", "t2", "t3"].map((threadId) => ({ podId: "here", threadId })).concat({ podId: "elsewhere", threadId: "t9" }) } });
    return Response.json({ result: { thread: threads[params.threadId] } });
  },
  websocket: { message(socket, text) { if (how !== "refuses" && JSON.parse(text).token === "pretended") socket.send('{"type":"ready"}'); } },
});
`;

/** A page's call to the app, as helmd relays it. The browser's key is what `ardia.json` says. */
const call = async (method: string, key: string) => {
  const token = JSON.parse(read(join(data(), "credentials.json"))).ownerToken as string;
  const answer = await fetch(`http://helm.localhost:${PORT}/api/desktop/call`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, origin: `http://helm.localhost:${PORT}`, "x-helm-app-key": key },
    body: JSON.stringify({ method, params: {} }),
  });
  return await answer.json() as { result?: any; error?: string };
};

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
async function record(mode: "both" | "screen" | "camera"): Promise<void> {
  say("clips", "menu", "record");
  for (const [id, value] of [["mode", mode], ["countdown", "0"], ["transcript", ""]]) say("clips", "pick", JSON.stringify({ id, value }));
  await wait(800);
  say("clips", "record");
  await until("it records", () => menu().includes("Stop Recording") && spools().some((spool) => spool.status === "recording"));
}

const parts: Record<string, () => Promise<void>> = {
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
    prepare();
    const dir = join(own(), "clips/spools/spool_old"), id = "clp_01JAAAAAAAAAAAAAAAAAAAAAAA", size = 300 * 1024 * 1024;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ id: "spool_old", title: "Old", createdAt: "2026-12-30T10:00:00Z", durationMs: 9000, mimeType: "video/webm;codecs=vp9,opus", bytes: size, status: "saved", hasCamera: false, hasAudio: false, videoPath: "/x", clipId: id }));
    writeFileSync(join(dir, "raw.webm"), "");
    truncateSync(join(dir, "raw.webm"), size); // Takes no disk space.
    pretend("clips", true);
    await until("the refusal", () => log().some((line) => line.msg === "a recording was not sent" && /Pod upload failed \(507\): This pod's disk is almost full/.test(line.data.error)));
    await until("the menu counts it", () => menu().includes("Show Recording Not in Clips Yet"));
    check("it is still here", existsSync(join(dir, "raw.webm")) && spools()[0]!.status === "error");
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
    prepare();
    pretend("clips", true, 50);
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
    check("the menu", JSON.stringify(menu().slice(1)) === JSON.stringify(["", "Record a Clip…", "Open Ardia", "Set Up…", "", "Quit Helm"]));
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
