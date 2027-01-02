/**
 * Headless Wayland (wlroots/sway) GTK4 + gtk4-layer-shell UI integration suite.
 *
 *   bun apps/mac/scripts/try-wayland-linux.ts [binary]
 *
 * Runs a real headless wlroots compositor (`sway` with WLR_BACKENDS=headless, matching Hyprland's
 * wlroots + wlr-layer-shell stack) and private D-Bus daemon, then verifies:
 *   1. GTK4 connects to Wayland and gtk4-layer-shell activates without LD_PRELOAD (`layerShell: true`).
 *   2. Setup window opens as a real Wayland window (`swaymsg -t get_tree` sees "Helm Setup").
 *   3. Quick Search overlay opens on layer-shell OVERLAY with keyboard=exclusive, filters on typing, closes cleanly.
 *   4. Ask Helm composer + full-screen pointing overlay open on layer-shell OVERLAY and close cleanly.
 *   5. Dictation pill opens on layer-shell OVERLAY with keyboard=none (never steals focus).
 *   6. Clips recorder panel opens as a real Wayland window ("Record a Clip") and closes cleanly.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const macDir = join(import.meta.dir, "..");
const binary = process.argv[2] ?? join(macDir, "build/linux/helm");
if (!existsSync(binary)) throw new Error(`Missing Linux binary at ${binary}`);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}
async function until<T>(label: string, fn: () => T | Promise<T>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await wait(80);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function sendSay(sockPath: string, to: string, kind: string, data = ""): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath, () => {
      sock.write(`say\n${to}\n${kind}\n${data}\n`);
    });
    sock.once("data", () => { sock.end(); resolve(); });
    sock.once("error", reject);
  });
}

function startPrivateBus(): { address: string; pid: number; stop: () => void } {
  const res = spawnSync("dbus-daemon", ["--session", "--fork", "--print-address=1", "--print-pid=1"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`dbus-daemon failed: ${res.stderr}`);
  const lines = res.stdout.trim().split("\n");
  const pid = Number(lines[1]!.trim());
  return { address: lines[0]!.trim(), pid, stop: () => { try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ } } };
}

const work = mkdtempSync(join(tmpdir(), "helm-wayland-try-"));
const runtimeDir = join(work, "run");
mkdirSync(runtimeDir, { mode: 0o700 });

const bus = startPrivateBus();
let swayProc: ChildProcess | undefined;
let appProc: ChildProcess | undefined;

try {
  // 1. Start headless wlroots compositor (sway)
  swayProc = spawn("sway", ["-c", "/dev/null"], {
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: runtimeDir,
      WLR_BACKENDS: "headless",
      WLR_LIBINPUT_NO_DEVICES: "1",
      WLR_RENDERER: "pixman",
      DBUS_SESSION_BUS_ADDRESS: bus.address,
    },
    stdio: "ignore",
  });

  const waylandDisplay = await until("headless sway wayland socket", () => {
    const f = readdirSync(runtimeDir).find((n) => /^wayland-\d+$/.test(n));
    return f ?? "";
  });
  const swaySock = await until("sway IPC socket", () => {
    const f = readdirSync(runtimeDir).find((n) => n.startsWith("sway-ipc.") && n.endsWith(".sock"));
    return f ? join(runtimeDir, f) : "";
  });
  const swayTree = () => spawnSync("swaymsg", ["-s", swaySock, "-t", "get_tree"], { encoding: "utf8" }).stdout;

  // 2. Prepare pretend helmd that supports /ws/desktop RPC forwarding for search.open
  const resDir = join(work, "resources");
  const dataDir = join(work, "data");
  const ownDir = join(work, "own");
  const homeDir = join(work, "home");
  mkdirSync(join(resDir, "bin"), { recursive: true });
  mkdirSync(join(resDir, "web"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ownDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(resDir, "web/index.html"), "<!doctype html>");
  writeFileSync(join(ownDir, "ardia.json"), JSON.stringify({ added: true, turnedOn: true, key: "test-key-wl" }));

  const pretendHelmd = `#!${process.execPath}
const port = Number(process.env.HELM_PORT);
const dataDir = process.env.HELM_DATA_DIR!;
await Bun.write(dataDir + "/credentials.json", JSON.stringify({ ownerToken: "tok-wl" }));
let desktopWs: any = null;
const callResults = new Map<string, any>();
Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req, server) {
    const p = new URL(req.url).pathname;
    if (p === "/health") return Response.json({ service: "helmd", podId: "pod_wl" });
    if (p === "/app/") return new Response("<!doctype html>");
    if (p === "/ws/desktop") return server.upgrade(req, { data: "link" }) ? undefined : new Response("no", { status: 400 });
    if (p === "/ws/events") {
      if (req.headers.get("authorization") !== "Bearer tok-wl") return new Response("unauthorized", { status: 401 });
      return server.upgrade(req, { data: "events" }) ? undefined : new Response("no", { status: 400 });
    }
    if (p === "/call") {
      if (!desktopWs) return new Response("not ready", { status: 503 });
      const body = await req.text();
      desktopWs.send(body);
      return new Response("ok");
    }
    if (p.startsWith("/result/")) {
      const id = p.slice("/result/".length);
      return callResults.has(id) ? Response.json(callResults.get(id)) : new Response("pending", { status: 404 });
    }
    if (p === "/api/rpc") {
      if (req.headers.get("authorization") !== "Bearer tok-wl") return new Response("unauthorized", { status: 401 });
      const body = await req.json();
      if (body.method === "dictation.get") return Response.json({ id: body.id, result: { config: { enabled: true, shortcut: "Control+Shift+Space", autoPaste: true, restoreClipboard: true } } });
      return Response.json({ id: body.id, result: { items: [], projects: [], clips: [], config: { enabled: false } } });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      if (ws.data === "events") ws.send(JSON.stringify({ kind: "hello", streamId: "wl-1", podId: "pod_wl" }));
    },
    close(ws) {
      if (desktopWs === ws) desktopWs = null;
    },
    message(ws, msg) {
      const d = JSON.parse(String(msg));
      if (d.type === "hello") {
        ws.send(JSON.stringify({ type: "ready" }));
        ws.send(JSON.stringify({ type: "browser", connected: true }));
        desktopWs = ws;
      } else if (d.type === "result" && typeof d.id === "string") {
        callResults.set(d.id, d);
      }
    },
  },
});
`;
  const helmdBin = join(resDir, "bin/helmd");
  writeFileSync(helmdBin, pretendHelmd);
  chmodSync(helmdBin, 0o755);

  const port = await freePort();
  const readUi = () => {
    const p = join(ownDir, "ui-windows.json");
    if (!existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
  };

  appProc = spawn(binary, ["--helm-quiet"], {
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: runtimeDir,
      WAYLAND_DISPLAY: waylandDisplay,
      GDK_BACKEND: "wayland",
      GSK_RENDERER: "cairo",
      DBUS_SESSION_BUS_ADDRESS: bus.address,
      HELM_VERSION: "0.2.25-wl",
      HELM_BUNDLE_ID: "dev.helm.linux.test",
      HELM_RESOURCES_DIR: resDir,
      HELM_LOCAL_PORT: String(port),
      HELM_DATA_DIR: dataDir,
      HELM_APP_DIR: ownDir,
      HOME: homeDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  appProc.stderr?.on("data", (d) => { stderr += String(d); });

  const sockPath = join(ownDir, "instance.sock");
  const ui0 = await until("GTK4 initialized on Wayland with gtk4-layer-shell", () => {
    const u = readUi();
    return u && u.uiReady ? u : null;
  });
  if (!ui0.layerShell) throw new Error(`Expected gtk4-layer-shell supported on wlroots/sway, got: ${JSON.stringify(ui0)}\nstderr:\n${stderr}`);
  await until("engine ready and /ws/desktop connected", () =>
    existsSync(join(ownDir, "logs/main.jsonl")) && readFileSync(join(ownDir, "logs/main.jsonl"), "utf8").includes("listening to events")
  );
  await until("instance.sock ready", () => existsSync(sockPath));
  console.log("PASS WL 1/6: GTK4 initialized on headless wlroots/sway with gtk4-layer-shell=true (no LD_PRELOAD)");

  // 3. Setup window
  await sendSay(sockPath, "setup", "show", "");
  await until("setup window visible", () => readUi()?.windows?.setup?.visible === true);
  await until("sway sees Helm Setup window", () => swayTree().includes("Helm Setup"));
  await sendSay(sockPath, "setup", "closed", "");
  console.log("PASS WL 2/6: Setup window mapped on Wayland and visible in sway compositor tree");

  // 4. Quick Search overlay via /ws/desktop search.open call (retry if a slow runner hits search's 1.4s late guard)
  let searchCallNum = 0;
  await until("/ws/desktop search.open accepted", async () => {
    const id = `s${++searchCallNum}`;
    const r = await fetch(`http://127.0.0.1:${port}/call`, {
      method: "POST",
      body: JSON.stringify({
        type: "call",
        id,
        key: "test-key-wl",
        method: "search.open",
        params: { sent: Date.now(), dark: true, tabs: [{ id: "1", title: "Hyprland Wiki", url: "https://wiki.hypr.land" }] },
      }),
    });
    if (!r.ok) return false;
    const res = await until(`result for ${id}`, async () => {
      const rr = await fetch(`http://127.0.0.1:${port}/result/${id}`);
      return rr.ok ? rr.json() : null;
    }, 3_000).catch(() => null);
    return Boolean(res?.ok && res?.result?.open === true);
  }, 20_000);
  const searchState = await until("search overlay visible on layer-shell", () => {
    const s = readUi()?.windows?.search;
    return s?.visible ? s : null;
  });
  if (!searchState.layerShell || searchState.keyboard !== "exclusive") {
    throw new Error(`Expected search on layer-shell exclusive, got: ${JSON.stringify(searchState)}`);
  }
  await sendSay(sockPath, "search", "typed", "Hyprland");
  await until("search filtered rows", () => existsSync(join(ownDir, "search.json")) && readFileSync(join(ownDir, "search.json"), "utf8").includes("Hyprland Wiki"));
  await sendSay(sockPath, "search", "close", "");
  await until("search closed", () => readUi()?.windows?.search?.visible === false);
  console.log("PASS WL 3/6: Quick Search overlay mapped on layer-shell OVERLAY (keyboard=exclusive), filtered, and closed");

  // 5. Ask Helm composer + full-screen pointing overlay
  await sendSay(sockPath, "point", "start", "");
  const pointState = await until("Ask Helm composer visible on layer-shell", () => {
    const p = readUi()?.windows?.point;
    return p?.visible ? p : null;
  });
  if (!pointState.layerShell || pointState.keyboard !== "exclusive") {
    throw new Error(`Expected Ask Helm on layer-shell exclusive, got: ${JSON.stringify(pointState)}`);
  }
  await sendSay(sockPath, "point", "point", "");
  const markState = await until("Ask Helm pointing overlay visible", () => {
    const m = readUi()?.windows?.point_mark;
    return m?.visible ? m : null;
  });
  if (!markState.layerShell) throw new Error(`Expected pointing overlay on layer-shell, got: ${JSON.stringify(markState)}`);
  await sendSay(sockPath, "point", "cancel", "");
  await until("Ask Helm pointing overlay hidden", () => readUi()?.windows?.point_mark?.visible === false);
  await sendSay(sockPath, "point", "close", "");
  await until("Ask Helm closed", () => readUi()?.windows?.point?.visible === false);
  console.log("PASS WL 4/6: Ask Helm composer and full-screen pointing overlay mapped on layer-shell OVERLAY and closed");

  // 6. Dictation pill (keyboard=none — never steals focus!)
  await sendSay(sockPath, "dictation", "key", "toggle");
  const pillState = await until("dictation pill visible without stealing focus", () => {
    const p = readUi()?.windows?.dictation_pill;
    return p?.visible ? p : null;
  });
  if (!pillState.layerShell || pillState.keyboard !== "none") {
    throw new Error(`Expected dictation pill on layer-shell keyboard=none, got: ${JSON.stringify(pillState)}`);
  }
  console.log("PASS WL 5/6: Dictation pill mapped on layer-shell OVERLAY with keyboard=none (no focus stealing)");

  // 7. Clips recorder panel
  await sendSay(sockPath, "clips", "menu", "record");
  await until("clips recorder panel visible", () => readUi()?.windows?.clips_panel?.visible === true);
  await until("sway sees Record a Clip window", () => swayTree().includes("Record a Clip"));
  await sendSay(sockPath, "clips", "closed", "");
  await until("clips recorder panel closed", () => readUi()?.windows?.clips_panel?.visible === false);
  console.log("PASS WL 6/6: Clips recorder panel mapped on Wayland and closed cleanly");

  console.log("ALL HEADLESS WAYLAND (SWAY/WLROOTS) GTK4 UI TESTS PASSED");
} catch (err) {
  const mainLog = join(work, "own/logs/main.jsonl");
  const uiFile = join(work, "own/ui-windows.json");
  console.error("try-wayland-linux diagnostics:");
  if (existsSync(uiFile)) console.error("ui-windows.json:", readFileSync(uiFile, "utf8").trim());
  if (existsSync(mainLog)) console.error("main.jsonl:\n" + readFileSync(mainLog, "utf8").trim());
  if (stderr.trim()) console.error("stderr:\n" + stderr.trim());
  throw err;
} finally {
  if (appProc) {
    const exitP = new Promise<void>((r) => appProc!.once("exit", () => r()));
    try { appProc.kill("SIGTERM"); } catch { /* ignore */ }
    await Promise.race([exitP, wait(4_000)]);
    try { appProc.kill("SIGKILL"); } catch { /* ignore */ }
  }
  if (swayProc) {
    try { swayProc.kill("SIGTERM"); } catch { /* ignore */ }
  }
  bus.stop();
  rmSync(work, { recursive: true, force: true });
}
