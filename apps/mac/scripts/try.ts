/**
 * Runs the test build for real: a menu bar item appears, a helmd of its own starts, and everything ends again.
 *
 *   bun apps/mac/scripts/try.ts [part ...]        after scripts/build.sh
 *
 * It uses its own folders and port, opens no Ardia, asks macOS for nothing and touches no installed Helm. Parts: run alone
 * with their name, such as `crash`. Not a *.test.ts: CI's Linux machines can't run it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
function pretend(how: string, start = true): void {
  prepare();
  app = join(room, "Helm Test.app");
  const copied = run("cp", ["-c", "-R", built, app]);
  if (copied.status !== 0) throw new Error(copied.stderr);
  rmSync(engine());
  writeFileSync(engine(), `#!${process.execPath}\n${pretended}`);
  chmodSync(engine(), 0o755);
  env.HELM_PRETEND = how;
  if (start) open();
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
  port: Number(process.env.HELM_PORT), hostname: "127.0.0.1",
  async fetch(request, server) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return Response.json({ service: "helmd", podId: "here" });
    if (pathname === "/ws/desktop") return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
    if (pathname === "/app/") return new Response("Helm", { status: how === "nopages" ? 404 : 200 });
    const { method, params } = await request.json();
    if (method.startsWith("system.update_")) return Response.json({ result: { repo: "example/helm", latestVersion: "9.9.9", autoUpdate: false, desktopPlatforms: ["darwin-arm64"], pods: [{ phase: "available" }], clients: [] } });
    if (method === "runs.list") return Response.json({ result: { items: ["t1", "t2", "t3"].map((threadId) => ({ podId: "here", threadId })).concat({ podId: "elsewhere", threadId: "t9" }) } });
    return Response.json({ result: { thread: threads[params.threadId] } });
  },
  websocket: { message(socket, text) { if (how !== "refuses" && JSON.parse(text).token === "pretended") socket.send('{"type":"ready"}'); } },
});
`;

/** A page's call to the app, as helmd relays it. The browser's key is what `ardia.json` says. */
const call = async (method: string, key: string, params = {}) => {
  const token = JSON.parse(read(join(data(), "credentials.json"))).ownerToken as string;
  const answer = await fetch(`http://helm.localhost:${PORT}/api/desktop/call`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, origin: `http://helm.localhost:${PORT}`, "x-helm-app-key": key },
    body: JSON.stringify({ method, params }),
  });
  return await answer.json() as { result?: any; error?: string };
};

/** GitHub with one release: the built app as 9.9.9. The connection breaks once, in the middle of the disk image. */
function github(right = true) {
  const next = join(room, "next/Helm Test.app"), image = join(room, "next.dmg"), name = "Helm_9.9.9_aarch64.dmg";
  mkdirSync(join(room, "next"));
  for (const [program, args] of [
    ["cp", ["-c", "-R", built, next]],
    ["plutil", ["-replace", "CFBundleShortVersionString", "-string", "9.9.9", join(next, "Contents/Info.plist")]],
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

async function update(meanwhile?: () => void): Promise<void> {
  pretend("works", false);
  const server = await github();
  try {
    open();
    await until("the menu offers it", () => menu().includes("Update to 9.9.9"));
    const first = appPid();
    say("updates", "menu", "install");
    await until("the menu says so", () => menu().includes("Updating to 9.9.9…"), 5000);
    if (meanwhile) { await until("it goes in", () => log().some((line) => line.msg === "installing the update"), 60_000); meanwhile(); }
    await until("the new one runs", () => appPid() && appPid() !== first && log().some((line) => line.msg === "Helm launched" && line.data.version === "9.9.9"), 60_000);
    check(`only the rest was asked for again (${server.asked})`, server.asked.length === 3 && /dmg 0$/.test(server.asked[1]!) && !/ 0$/.test(server.asked[2]!));
    check("the version in place", installed() === "9.9.9");
    check(`nothing is left (${readdirSync(room)})`, !existsSync(join(own(), "update")) && !readdirSync(room).some((name) => name.endsWith(".helm-update")));
    await until("its own helmd is up, without Ardia", async () => await healthy() && log().filter((line) => line.msg === "engine" && line.data?.state === "ready").length === 2);
    // It is the newest now, so nothing is offered. This helmd is the real one.
    check("nothing more to update", !menu().includes("Update to 9.9.9"));
  } finally { server.close(); }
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
  /** A new version: found, downloaded over a connection that breaks, put in the place of a copy of the app, and started. */
  update: () => update(),
  /** Quit while the new version goes in: that is finished first, and then Helm starts again instead of ending. */
  hurried: () => update(() => say("app", "ending")),
  /** A download that isn't what the release says is never put in. */
  async tampered() {
    pretend("works", false);
    const server = await github(false);
    try {
      open();
      await until("the menu offers it", () => menu().includes("Update to 9.9.9"));
      const first = appPid();
      say("updates", "menu", "install");
      await until("it is refused", () => log().some((line) => line.msg === "update failed" && /isn't what the release says/.test(line.data.error)), 60_000);
      check("the old one still runs", appPid() === first && installed() !== "9.9.9" && menu().includes("Update to 9.9.9"));
      check("nothing is left", !existsSync(join(own(), "update")));
    } finally { server.close(); }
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
      check(`diagnostics (${JSON.stringify(facts)?.slice(0, 300)})`, facts?.platform === "darwin" && facts.memory.totalMB > 1 && facts.mainEntries.length > 2);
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
