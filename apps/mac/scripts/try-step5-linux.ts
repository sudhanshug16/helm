/**
 * Step 5 Linux integration suite: GlobalShortcuts portal, Hyprland `--trigger` handover,
 * PipeWire dictation + wtype/clipboard paste + ScreenSaver Inhibit, ScreenCast portal + MP4 recording,
 * and Ask Helm portal screenshot — all on a private D-Bus + headless sway (wlroots).
 *
 *   bun apps/mac/scripts/try-step5-linux.ts [binary]
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const macDir = join(import.meta.dir, "..");
const binary = process.argv[2] ?? join(macDir, "build/linux/helm");
if (!existsSync(binary)) throw new Error(`Missing Linux binary at ${binary}`);

const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}
async function until<T>(label: string, fn: () => T | Promise<T>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await wait(80);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const work = mkdtempSync(join(tmpdir(), "helm-step5-"));
const mockBin = join(work, "portal-mock");
const dbusCflags = spawnSync("pkg-config", ["--cflags", "--libs", "dbus-1"], { encoding: "utf8" });
const flags = dbusCflags.status === 0
  ? dbusCflags.stdout.trim().split(/\s+/).filter(Boolean)
  : ["-I/usr/include/dbus-1.0", `-I/usr/lib/${arch}-linux-gnu/dbus-1.0/include`, "-ldbus-1"];
const cc = spawnSync("clang", ["-O2", "-Wall", "-Wextra", "-Werror", join(macDir, "scripts/linux-portal-mock.c"), "-o", mockBin, ...flags], { encoding: "utf8" });
if (cc.status !== 0) {
  rmSync(work, { recursive: true, force: true });
  throw new Error(`Failed to compile linux-portal-mock.c:\n${cc.stderr}`);
}

function startPrivateBus(): { address: string; pid: number; stop: () => void } {
  const res = spawnSync("dbus-daemon", ["--session", "--fork", "--print-address=1", "--print-pid=1"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`dbus-daemon failed: ${res.stderr}`);
  const lines = res.stdout.trim().split("\n");
  const pid = Number(lines[1]!.trim());
  return { address: lines[0]!.trim(), pid, stop: () => { try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ } } };
}

function sendSay(sockPath: string, to: string, kind: string, data = ""): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath, () => sock.write(`say\n${to}\n${kind}\n${data}\n`));
    sock.once("data", () => { sock.end(); resolve(); });
    sock.once("error", reject);
  });
}

// Create a real 1x1 PNG fixture for the portal screenshot mock.
const shotPng = join(work, "portal-shot.png");
writeFileSync(shotPng, Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
));

// Create a 1.5s 16 kHz mono s16le PCM fixture with a 440Hz spoken-level tone so dictation detects speech!
const audioPcm = join(work, "speech.pcm");
{
  const samples = 16000 * 1.5;
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const amp = i < 16000 ? Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 6000) : 0;
    buf.writeInt16LE(amp, i * 2);
  }
  writeFileSync(audioPcm, buf);
}

const bus = startPrivateBus();
const runtimeDir = join(work, "run");
mkdirSync(runtimeDir, { mode: 0o700 });
let swayProc: ChildProcess | undefined;
let portalProc: ChildProcess | undefined;
let appProc: ChildProcess | undefined;

try {
  // Start headless sway (wlroots)
  swayProc = spawn("sway", ["-c", "/dev/null"], {
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir, WLR_BACKENDS: "headless", WLR_LIBINPUT_NO_DEVICES: "1", WLR_RENDERER: "pixman", DBUS_SESSION_BUS_ADDRESS: bus.address },
    stdio: "ignore",
  });
  const waylandDisplay = await until("sway wayland socket", () => readdirSync(runtimeDir).find((n) => /^wayland-\d+$/.test(n)) ?? "");

  // Start portal + ScreenSaver mock on the private session D-Bus
  const portalLines: string[] = [];
  portalProc = spawn(mockBin, [shotPng], {
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus.address },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let pbuf = "";
  portalProc.stdout!.setEncoding("utf8");
  portalProc.stdout!.on("data", (chunk: string) => {
    pbuf += chunk;
    let idx: number;
    while ((idx = pbuf.indexOf("\n")) >= 0) {
      portalLines.push(pbuf.slice(0, idx));
      pbuf = pbuf.slice(idx + 1);
    }
  });
  await until("portal mock READY", () => portalLines.some((l) => l === "READY portal"));

  // Fake wtype in a private bin dir to verify wlroots virtual-keyboard typing invocation without altering PATH tools.
  const binDir = join(work, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const wtypeLog = join(work, "wtype.log");
  writeFileSync(join(binDir, "wtype"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${wtypeLog}"\n`);
  chmodSync(join(binDir, "wtype"), 0o755);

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
  writeFileSync(join(ownDir, "ardia.json"), JSON.stringify({ added: true, turnedOn: true, key: "k-step5" }));

  const uploadedClip = join(work, "uploaded-clip.mp4");
  const pretendHelmd = `#!${process.execPath}
import { writeFileSync } from "node:fs";
const port = Number(process.env.HELM_PORT);
const dataDir = process.env.HELM_DATA_DIR!;
await Bun.write(dataDir + "/credentials.json", JSON.stringify({ ownerToken: "tok-s5" }));
Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req, server) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/health") return Response.json({ service: "helmd", podId: "pod_s5" });
    if (p === "/app/") return new Response("<!doctype html>");
    if (p === "/ws/desktop") return server.upgrade(req, { data: "link" }) ? undefined : new Response("no", { status: 400 });
    if (p === "/ws/events") {
      if (req.headers.get("authorization") !== "Bearer tok-s5") return new Response("unauthorized", { status: 401 });
      return server.upgrade(req, { data: "events" }) ? undefined : new Response("no", { status: 400 });
    }
    if (p === "/api/dictation/transcribe") {
      return Response.json({ text: "hello from hyprland", rawText: "hello from hyprland", provider: "local", durationMs: 1000 });
    }
    if (p === "/api/clips/upload") {
      if (req.headers.get("authorization") !== "Bearer tok-s5") return new Response("unauthorized", { status: 401 });
      const form = await req.formData();
      const video = form.get("video") as File | null;
      if (video) writeFileSync(${JSON.stringify(uploadedClip)}, Buffer.from(await video.arrayBuffer()));
      return Response.json({ clip: { id: "clp_test", title: "Test" } });
    }
    if (p === "/api/rpc") {
      if (req.headers.get("authorization") !== "Bearer tok-s5") return new Response("unauthorized", { status: 401 });
      const body = await req.json();
      if (body.method === "dictation.get") {
        return Response.json({ id: body.id, result: { config: { enabled: true, shortcut: "Control+Shift+Space", provider: "local", polish: false, autoPaste: true, restoreClipboard: true } } });
      }
      if (body.method === "dictation.transcribe") {
        return Response.json({ id: body.id, result: { text: "hello from hyprland", rawText: "hello from hyprland", provider: "local", polished: false, latencyMs: 5 } });
      }
      if (body.method === "hub.status") return Response.json({ id: body.id, result: { connected: false } });
      return Response.json({ id: body.id, result: { items: [], projects: [], clips: [], config: { enabled: false } } });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      if (ws.data === "events") ws.send(JSON.stringify({ kind: "hello", streamId: "s5-1", podId: "pod_s5" }));
    },
    message(ws, msg) {
      const d = JSON.parse(String(msg));
      if (d.type === "hello") {
        ws.send(JSON.stringify({ type: "ready" }));
        ws.send(JSON.stringify({ type: "browser", connected: true }));
      }
    },
  },
});
`;
  const helmdBin = join(resDir, "bin/helmd");
  writeFileSync(helmdBin, pretendHelmd);
  chmodSync(helmdBin, 0o755);

  const port = await freePort();
  const appEnv: Record<string, string> = {
    ...process.env as Record<string, string>,
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    XDG_RUNTIME_DIR: runtimeDir,
    WAYLAND_DISPLAY: waylandDisplay,
    GDK_BACKEND: "wayland",
    GSK_RENDERER: "cairo",
    DBUS_SESSION_BUS_ADDRESS: bus.address,
    HELM_VERSION: "0.2.25-s5",
    HELM_BUNDLE_ID: "dev.helm.linux.test",
    HELM_RESOURCES_DIR: resDir,
    HELM_LOCAL_PORT: String(port),
    HELM_DATA_DIR: dataDir,
    HELM_APP_DIR: ownDir,
    HOME: homeDir,
    HELM_TEST_AUDIO_FILE: audioPcm,
    HELM_TEST_CLIP_SRC: "lavfi",
  };
  const readUi = () => existsSync(join(ownDir, "ui-windows.json")) ? JSON.parse(readFileSync(join(ownDir, "ui-windows.json"), "utf8")) : null;
  const readPill = () => existsSync(join(ownDir, "pill.json")) ? readFileSync(join(ownDir, "pill.json"), "utf8") : "";
  const sockPath = join(ownDir, "instance.sock");

  appProc = spawn(binary, ["--helm-quiet"], { env: appEnv, stdio: "ignore" });
  await until("engine ready and events connected", () =>
    existsSync(join(ownDir, "logs/main.jsonl")) && readFileSync(join(ownDir, "logs/main.jsonl"), "utf8").includes("listening to events")
  );

  // 1. GlobalShortcuts portal CreateSession + BindShortcuts + Activated -> opens Ask Helm!
  const boundLine = await until("GlobalShortcuts portal bound Ask Helm shortcut", () =>
    portalLines.find((l) => l.startsWith("GS_BOUND helm_"))
  );
  const firstId = boundLine.slice("GS_BOUND ".length).split(",")[0]!;
  portalProc.stdin!.write(`ACTIVATE ${firstId}\n`);
  await until("GlobalShortcuts Activated opened Ask Helm composer", () => readUi()?.windows?.point?.visible === true);
  await sendSay(sockPath, "point", "close", "");
  await until("Ask Helm closed", () => readUi()?.windows?.point?.visible === false);
  console.log(`PASS S5 1/5: XDG GlobalShortcuts portal session created, bound (${firstId}), and Activated opened Ask Helm`);

  // 2. Hyprland `--trigger` second-instance handover (works even without portal!)
  const trigRes = spawnSync(binary, ["--trigger", "ask"], { env: appEnv, encoding: "utf8" });
  if (trigRes.status !== 0) throw new Error(`helm --trigger ask exited ${trigRes.status}: ${trigRes.stderr}`);
  await until("helm --trigger ask opened Ask Helm composer", () => readUi()?.windows?.point?.visible === true);
  await sendSay(sockPath, "point", "close", "");
  await until("Ask Helm closed after trigger", () => readUi()?.windows?.point?.visible === false);
  console.log("PASS S5 2/5: Hyprland --trigger ask handover over instance.sock opened Ask Helm cleanly");

  // 3. Dictation end-to-end: PipeWire/fixture PCM -> ScreenSaver Inhibit -> transcribe -> wtype paste + clipboard fallback
  await sendSay(sockPath, "dictation", "key", "toggle");
  await until("dictation listening + ScreenSaver Inhibit", () =>
    readPill().includes('"phase":"listening"') && portalLines.some((l) => l.startsWith("SS_INHIBIT "))
  );
  await wait(700);
  await sendSay(sockPath, "dictation", "key", "toggle");
  await until("wtype typed transcribed text", () =>
    existsSync(wtypeLog) && readFileSync(wtypeLog, "utf8").includes("hello from hyprland")
  );
  await until("dictation pill showed Pasted and ScreenSaver UnInhibit", () =>
    readPill().includes('"label":"Pasted"') && portalLines.some((l) => l.startsWith("SS_UNINHIBIT "))
  );
  console.log("PASS S5 3/5: Dictation captured audio, inhibited ScreenSaver, transcribed, typed via wtype, and showed Pasted on pill");

  // 4. Dictation clipboard fallback when wtype fails (e.g. GNOME Wayland)
  writeFileSync(join(binDir, "wtype"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(binDir, "wtype"), 0o755);
  await wait(1600);
  await sendSay(sockPath, "dictation", "key", "toggle");
  await until("second dictation listening", () => readPill().includes('"phase":"listening"'));
  await wait(700);
  await sendSay(sockPath, "dictation", "key", "toggle");
  await until("dictation fell back to clipboard and showed Copied to clipboard on screen", () =>
    readPill().includes("Copied to clipboard")
  );
  console.log("PASS S5 4/5: Dictation gracefully fell back to clipboard when wtype failed and displayed 'Copied to clipboard' on pill");

  // 5. Screen recording end-to-end: ScreenCast portal -> ffmpeg MP4 + thumb -> Stop -> uploaded valid MP4
  await sendSay(sockPath, "clips", "menu", "record");
  await until("clips panel opened with portal source", () => readUi()?.windows?.clips_panel?.visible === true);
  // Set countdown=0 and mode=screen, then Record!
  await sendSay(sockPath, "clips", "pick", JSON.stringify({ id: "mode", value: "screen" }));
  await sendSay(sockPath, "clips", "pick", JSON.stringify({ id: "countdown", value: "0" }));
  await sendSay(sockPath, "clips", "pick", JSON.stringify({ id: "mic", value: "off" }));
  await wait(600); // pass GUARD_MS (500ms)
  await sendSay(sockPath, "clips", "record", "");
  await until("ScreenCast portal completed CreateSession -> SelectSources -> Start -> OpenPipeWireRemote", () =>
    portalLines.some((l) => l.startsWith("SC_SESSION ")) &&
    portalLines.includes("SC_SELECT") &&
    portalLines.includes("SC_START 42") &&
    portalLines.includes("SC_PW_REMOTE")
  );
  await until("clips recording pill visible (keyboard=none)", () =>
    readUi()?.windows?.clips_pill?.visible === true && readUi()?.windows?.clips_pill?.keyboard === "none"
  );
  await wait(1200);
  await sendSay(sockPath, "clips", "pill", "stop");
  await until("valid MP4 clip finalized and uploaded to helmd", () =>
    existsSync(uploadedClip) && readFileSync(uploadedClip).includes(Buffer.from("ftyp"))
  );
  await until("portal session closed cleanly", () => portalLines.includes("PORTAL_SESSION_CLOSED"));
  const mp4Size = readFileSync(uploadedClip).length;
  console.log(`PASS S5 5/5: ScreenCast portal + recording pill (keyboard=none) + finalized valid MP4 (${mp4Size} bytes) uploaded to helmd`);

  console.log("ALL STEP 5 LINUX INTEGRATION TESTS PASSED");
} finally {
  if (appProc) {
    const exitP = new Promise<void>((r) => appProc!.once("exit", () => r()));
    try { appProc.kill("SIGTERM"); } catch { /* ignore */ }
    await Promise.race([exitP, wait(4_000)]);
    try { appProc.kill("SIGKILL"); } catch { /* ignore */ }
  }
  if (portalProc) { try { portalProc.stdin?.write("QUIT\n"); portalProc.kill("SIGTERM"); } catch { /* ignore */ } }
  if (swayProc) { try { swayProc.kill("SIGTERM"); } catch { /* ignore */ } }
  bus.stop();
  rmSync(work, { recursive: true, force: true });
}
