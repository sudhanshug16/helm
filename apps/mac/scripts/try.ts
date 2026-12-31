/**
 * Runs the test build for real: a menu bar item appears, a helmd of its own starts, and everything ends again.
 *
 *   bun apps/mac/scripts/try.ts [part ...]        after scripts/build.sh
 *
 * It uses its own folders and port, opens no Ardia, asks macOS for nothing and touches no installed Helm. Parts: run alone
 * with their name, such as `crash`. Not a *.test.ts: CI's Linux machines can't run it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
function pretend(how: string, before = () => {}): void {
  prepare();
  before();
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
  for (const pid of pids(join(ardia(), "Contents/MacOS/Ardia"))) process.kill(pid);
  env.HELM_ARDIA_APP = "dev.helm.no-ardia";
  if (room) rmSync(room, { recursive: true, force: true });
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
let link, woke = 0;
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
    if (pathname === "/pretend") { link?.send(await request.text()); return new Response("ok"); }
    const { method, params } = await request.json();
    heard(method);
    if (method === "power.woke" && how === "wakes" && ++woke < 3) return new Response("not yet", { status: 503 });
    if (method === "power.sleeping") await Bun.sleep(300);
    if (method === "hub.files.status") return Response.json({ result: { folderPath: "not/a/whole/path" } });
    if (method === "runs.list") return Response.json({ result: { items: ["t1", "t2", "t3"].map((threadId) => ({ podId: "here", threadId })).concat({ podId: "elsewhere", threadId: "t9" }) } });
    return Response.json({ result: { thread: threads[params.threadId] } });
  },
  websocket: { message(socket, text) { link = socket; if (!text.includes("pretended")) heard(text); if (how !== "refuses" && JSON.parse(text).token === "pretended") socket.send('{"type":"ready"}'); } },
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

/** What the setup window says and what the app told the pretended helmd, one a line. */
const setup = () => { try { return JSON.parse(read(join(own(), "setup.json"))) as { view: any; busy: string; error: string }; } catch { return undefined; } };
const step = () => setup()?.view.steps.find((one: { state: string }) => one.state === "now")?.id as string | undefined;
const heard = () => read(join(data(), "heard")).split("\n").filter(Boolean);
const tells = (frame: object) => fetch(`${origin}/pretend`, { method: "POST", body: JSON.stringify(frame) });
/** A page's call by way of the pretended helmd, with the key the app gave the browser. */
let asked = 0;
async function asks(method: string, params: object = {}): Promise<{ ok: boolean; result?: any; error?: string }> {
  const id = `call_${++asked}`, { key } = JSON.parse(read(join(own(), "ardia.json"))) as { key: string };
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

const parts: Record<string, () => Promise<void>> = {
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
    say("notices", "clicked", JSON.stringify({ chat: "thr_noticed" }));
    await until("the chat of a notification", () => heard().some((line) => line.includes("show_chat") && line.includes("thr_noticed")), 3000);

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
