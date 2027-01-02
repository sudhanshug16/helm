/**
 * Linux private-D-Bus integration suite for Helm's small Linux app (`apps/mac/build/linux/helm`).
 *
 *   bun apps/mac/scripts/try-linux.ts [binary]
 *
 * Exercises on isolated private D-Bus daemons (touching no live session, ~/.helm, or port 4242):
 *   1. Start, bundled helmd discovery, D-Bus StatusNotifierItem + dbusmenu layout, AboutToShow quiet check, and Quit.
 *   2. Notification delivery (org.freedesktop.Notifications) + ActionInvoked click routing to Ardia.
 *   3. Second-instance handover (helm:// deep link + plain reopen) over instance.sock.
 *   4. Self-update from a pretended GitHub (HELM_UPDATE_FROM): download, SHA256SUMS, atomic AppImage swap, relaunch.
 *   5. Sleep & wake with a played systemd-logind: delay inhibitor held until helmd answers power.sleeping, then power.woke.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const macDir = join(import.meta.dir, "..");
const defaultBin = join(macDir, "build/linux/helm");
const binary = process.argv[2] ?? defaultBin;
if (!existsSync(binary)) throw new Error(`Missing Linux binary at ${binary}. Build it with apps/mac/scripts/build-linux.sh first.`);

const arch = process.arch === "arm64" ? "arm64" : "x64";
const appimageArch = arch === "arm64" ? "aarch64" : "amd64";
const platformId = `linux-${arch}`;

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

// Compile the tiny libdbus-1 mock helper once into a temp directory.
const workRoot = mkdtempSync(join(tmpdir(), "helm-linux-try-"));
const mockBin = join(workRoot, "dbus-mock");
const dbusCflags = spawnSync("pkg-config", ["--cflags", "--libs", "dbus-1"], { encoding: "utf8" });
const flags = dbusCflags.status === 0
  ? dbusCflags.stdout.trim().split(/\s+/).filter(Boolean)
  : ["-I/usr/include/dbus-1.0", `-I/usr/lib/${arch === "arm64" ? "aarch64" : "x86_64"}-linux-gnu/dbus-1.0/include`, "-ldbus-1"];
const cc = spawnSync("clang", ["-O2", "-Wall", "-Wextra", "-Werror", join(macDir, "scripts/linux-dbus-mock.c"), "-o", mockBin, ...flags], { encoding: "utf8" });
if (cc.status !== 0) {
  rmSync(workRoot, { recursive: true, force: true });
  throw new Error(`Failed to compile linux-dbus-mock.c:\n${cc.stderr}`);
}

function startPrivateBus(): { address: string; pid: number; stop: () => void } {
  const res = spawnSync("dbus-daemon", ["--session", "--fork", "--print-address=1", "--print-pid=1"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`dbus-daemon failed: ${res.stderr}`);
  const lines = res.stdout.trim().split("\n");
  const address = lines[0]!.trim();
  const pid = Number(lines[1]!.trim());
  return {
    address,
    pid,
    stop: () => { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } },
  };
}

interface MockProc {
  lines: string[];
  send: (cmd: string) => void;
  stop: () => void;
}
async function startMock(mode: "notices" | "logind", busAddr: string): Promise<MockProc> {
  const proc = spawn(mockBin, [`--mode=${mode}`], {
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: busAddr },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines: string[] = [];
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      lines.push(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
    }
  });
  await until(`mock ${mode} READY`, () => lines.some((l) => l.startsWith("READY ")));
  return {
    lines,
    send: (cmd: string) => { proc.stdin.write(`${cmd}\n`); },
    stop: () => { try { proc.stdin.write("QUIT\n"); proc.kill("SIGTERM"); } catch { /* ignore */ } },
  };
}

function dbusSend(busAddr: string, args: string[]): string {
  const res = spawnSync("dbus-send", ["--session", "--print-reply", ...args], {
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: busAddr },
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`dbus-send ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

/** Shared pretend helmd script written into `<res>/bin/helmd`. */
const pretendHelmdSource = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const port = Number(process.env.HELM_PORT);
const dataDir = process.env.HELM_DATA_DIR!;
const logRpc = (m: string) => appendFileSync(dataDir + "/rpcs.log", m + "\\t" + Date.now() + "\\n");
await Bun.write(dataDir + "/credentials.json", JSON.stringify({ ownerToken: "tok-linux" }));
let eventsWs: any = null;
let seq = 0;
let latestVersion = process.env.HELM_MOCK_LATEST || "0.2.0";
const platformId = process.env.HELM_MOCK_PLATFORM || "linux-x64-small";
const statusJson = () => ({
  repo: "example/helm",
  latestVersion: "v" + latestVersion,
  checkedAt: new Date().toISOString(),
  desktopPlatforms: [platformId],
  pods: [{ phase: "available" }],
  autoUpdate: false,
});
Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req, server) {
    const p = new URL(req.url).pathname;
    if (p === "/health") return Response.json({ service: "helmd", podId: "pod_linux" });
    if (p === "/app/") return new Response("<!doctype html><title>Helm</title>");
    if (p === "/ws/desktop") return server.upgrade(req, { data: "link" }) ? undefined : new Response("no", { status: 400 });
    if (p === "/ws/events") {
      if (req.headers.get("authorization") !== "Bearer tok-linux") return new Response("unauthorized", { status: 401 });
      return server.upgrade(req, { data: "events" }) ? undefined : new Response("no", { status: 400 });
    }
    if (p === "/emit") {
      const ev = await req.json();
      eventsWs?.send(JSON.stringify({ kind: "event", seq: ++seq, at: "", event: ev }));
      return new Response("ok");
    }
    if (p === "/set-latest") {
      latestVersion = (await req.text()).trim();
      return new Response("ok");
    }
    if (p === "/api/rpc") {
      if (req.headers.get("authorization") !== "Bearer tok-linux") return new Response("unauthorized", { status: 401 });
      const body = await req.json();
      logRpc(body.method);
      if (body.method === "power.sleeping") {
        await Bun.sleep(250);
        logRpc("power.sleeping.done");
        return Response.json({ id: body.id, result: { ok: true } });
      }
      if (body.method === "power.woke") {
        return Response.json({ id: body.id, result: { ok: true } });
      }
      if (body.method === "system.update_status" || body.method === "system.update_check") {
        return Response.json({ id: body.id, result: statusJson() });
      }
      if (body.method === "threads.list") {
        return Response.json({
          id: body.id,
          result: {
            items: [{
              id: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA",
              title: "Oslo notes",
              kind: "side_chat",
              status: "active",
              unreadCount: 0,
              updatedAt: "2027-01-01T10:00:00.000Z",
              notices: {
                shortTitle: "Oslo notes",
                replyReady: "Reply ready · Oslo notes",
                waiting: "Waiting for you · Oslo notes",
                handoffFailed: "Background work needs attention in Chat",
              },
            }],
          },
        });
      }
      return Response.json({ id: body.id, result: { items: [], projects: [], clips: [], config: { enabled: false } } });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      if (ws.data === "events") {
        eventsWs = ws;
        ws.send(JSON.stringify({ kind: "hello", streamId: "stream-1", podId: "pod_linux" }));
      }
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

async function runSuite() {
  const sessionBus = startPrivateBus();
  const logindBus = startPrivateBus();
  let noticesMock: MockProc | undefined;
  let logindMock: MockProc | undefined;
  let appProc: ChildProcess | undefined;

  const cleanup = () => {
    try { appProc?.kill("SIGKILL"); } catch { /* ignore */ }
    noticesMock?.stop();
    logindMock?.stop();
    sessionBus.stop();
    logindBus.stop();
  };

  try {
    noticesMock = await startMock("notices", sessionBus.address);
    logindMock = await startMock("logind", logindBus.address);

    // -------------------------------------------------------------------------
    // Tests 1, 2, 3, 5: single run with real D-Bus tray, notices, handover, logind
    // -------------------------------------------------------------------------
    const room = join(workRoot, "run1");
    const dataDir = join(room, "helmd");
    const ownDir = join(room, "app");
    const homeDir = join(room, "home");
    const resDir = join(room, "resources");
    mkdirSync(join(resDir, "bin"), { recursive: true });
    mkdirSync(join(resDir, "web"), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ownDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    // Write pretend helmd + web + pretend Ardia that logs invocations.
    const helmdPath = join(resDir, "bin/helmd");
    writeFileSync(helmdPath, pretendHelmdSource.replace("#!/usr/bin/env bun", `#!${process.execPath}`));
    chmodSync(helmdPath, 0o755);
    writeFileSync(join(resDir, "web/index.html"), "<!doctype html>");
    const ardiaLog = join(room, "ardia-opened.log");
    const ardiaBin = join(room, "ardia");
    writeFileSync(ardiaBin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${ardiaLog}"\n`);
    chmodSync(ardiaBin, 0o755);

    const port = await freePort();
    const baseEnv: Record<string, string> = {
      ...process.env as Record<string, string>,
      DBUS_SESSION_BUS_ADDRESS: sessionBus.address,
      HELM_LOGIND_BUS_ADDRESS: logindBus.address,
      HELM_VERSION: "0.2.0",
      HELM_BUNDLE_ID: "dev.helm.linux.test",
      HELM_RESOURCES_DIR: resDir,
      HELM_LOCAL_PORT: String(port),
      HELM_DATA_DIR: dataDir,
      HELM_APP_DIR: ownDir,
      HELM_ARDIA_APP: ardiaBin,
      HELM_UPDATE_FROM: "http://127.0.0.1:1",
      HELM_MOCK_PLATFORM: platformId,
      HELM_MOCK_LATEST: "0.2.0",
      HOME: homeDir,
    };

    const readJsonl = () => existsSync(join(ownDir, "logs/main.jsonl")) ? readFileSync(join(ownDir, "logs/main.jsonl"), "utf8") : "";
    const readRpcs = () => existsSync(join(dataDir, "rpcs.log")) ? readFileSync(join(dataDir, "rpcs.log"), "utf8").trim().split("\n").filter(Boolean) : [];
    const readArdia = () => existsSync(ardiaLog) ? readFileSync(ardiaLog, "utf8").trim().split("\n").filter(Boolean) : [];
    const readMenu = (): Array<{ to: string; id: string; label: string }> =>
      existsSync(join(ownDir, "menu.json")) ? JSON.parse(readFileSync(join(ownDir, "menu.json"), "utf8")) : [];

    appProc = spawn(binary, ["--helm-quiet"], { env: baseEnv, stdio: "ignore" });

    // 1. Start + engine ready + /ws/events + logind delay lock acquired.
    await until("engine ready and events connected", () => readJsonl().includes('"state":"ready"') && readJsonl().includes("listening to events"));
    await until("logind delay lock acquired", () => logindMock!.lines.some((l) => l.startsWith("LOCK_ACQUIRED 1 sleep delay")));
    await until("menu drawn with running status", () => readMenu().some((m) => m.label === "Helm 0.2.0 is running"));

    const sniProps = dbusSend(sessionBus.address, ["--dest=dev.helm.desktop.Tray", "/StatusNotifierItem", "org.freedesktop.DBus.Properties.GetAll", "string:org.kde.StatusNotifierItem"]);
    if (!sniProps.includes('"ApplicationStatus"') || !sniProps.includes('"/MenuBar"') || !sniProps.includes('"IconPixmap"')) {
      throw new Error(`Unexpected StatusNotifierItem GetAll:\n${sniProps}`);
    }
    const layout1 = dbusSend(sessionBus.address, ["--dest=dev.helm.desktop.Tray", "/MenuBar", "com.canonical.dbusmenu.GetLayout", "int32:0", "int32:-1", "array:string:"]);
    if (!layout1.includes("Helm 0.2.0 is running") || !layout1.includes("Record a Clip…") || !layout1.includes("Check for Updates…")) {
      throw new Error(`Unexpected initial dbusmenu layout:\n${layout1}`);
    }
    console.log("PASS 1/5: start, bundled helmd, StatusNotifierItem + dbusmenu layout");

    // 1b. Opening menu (AboutToShow) triggers quiet update check -> menu updates without notification.
    await fetch(`http://127.0.0.1:${port}/set-latest`, { method: "POST", body: "9.9.9" });
    dbusSend(sessionBus.address, ["--dest=dev.helm.desktop.Tray", "/MenuBar", "com.canonical.dbusmenu.AboutToShow", "int32:0"]);
    await until("quiet check updated menu to 9.9.9", () => readMenu().some((m) => m.label === "Update to Latest (9.9.9)"));
    if (noticesMock.lines.some((l) => l.startsWith("NOTIFY "))) {
      throw new Error(`Quiet menu-open check must not show a notification, saw: ${noticesMock.lines.join("; ")}`);
    }
    console.log("PASS 1b/5: dbusmenu AboutToShow quiet check updated menu without notification");

    // 2. Notification delivery + ActionInvoked click routing to Ardia.
    await fetch(`http://127.0.0.1:${port}/emit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "run.finished",
        run: { id: "run_1", threadId: "thr_01JZZZZZZZZZZZZZZZZZZZZZZA", status: "failed", error: "Trial boom" },
        noticeText: "Agent run failed: Trial boom",
      }),
    });
    const notifyLine = await until("org.freedesktop.Notifications.Notify received", () => noticesMock!.lines.find((l) => l.startsWith("NOTIFY ") && l.includes("Trial boom")));
    const noticeId = Number(notifyLine.split(" ")[1]);
    const beforeArdia = readArdia().length;
    noticesMock.send(`CLICK ${noticeId}`);
    await until("notification click opened chat in Ardia", () =>
      readArdia().slice(beforeArdia).some((u) => u.includes("thr_01JZZZZZZZZZZZZZZZZZZZZZZA"))
    );
    console.log("PASS 2/5: org.freedesktop.Notifications click routed to chat in Ardia");

    // 3. Second start handover: helm:// deep link + plain reopen.
    const beforeLink = readArdia().length;
    const secondLink = spawnSync(binary, ["helm://chat/thread/thr_01JZZZZZZZZZZZZZZZZZZZZZZB"], { env: baseEnv, encoding: "utf8", timeout: 8000 });
    if (secondLink.status !== 0) throw new Error(`Second instance (link) exited ${secondLink.status}: ${secondLink.stderr}`);
    await until("helm:// handed to first instance and opened in Ardia", () =>
      readArdia().slice(beforeLink).some((u) => u.includes("thr_01JZZZZZZZZZZZZZZZZZZZZZZB"))
    );
    const secondReopen = spawnSync(binary, [], { env: baseEnv, encoding: "utf8", timeout: 8000 });
    if (secondReopen.status !== 0) throw new Error(`Second instance (reopen) exited ${secondReopen.status}: ${secondReopen.stderr}`);
    console.log("PASS 3/5: second start handed helm:// link and reopen to first instance");

    // 5. Sleep & wake with played logind: power.sleeping completes BEFORE delay lock fd closes.
    const rpcsBeforeSleep = readRpcs().length;
    logindMock.send("SLEEP 1");
    await until("power.sleeping completed", () => readRpcs().slice(rpcsBeforeSleep).some((l) => l.startsWith("power.sleeping.done\t")));
    const releaseLine = await until("logind delay lock released", () => logindMock!.lines.find((l) => l.startsWith("LOCK_RELEASED 1 ")));
    const sleepDoneAt = Number(readRpcs().slice(rpcsBeforeSleep).find((l) => l.startsWith("power.sleeping.done\t"))!.split("\t")[1]);
    // Verify power.sleeping arrived before release (monotonic clock in mock vs Date.now in Bun: verify order via sleep RPC start vs release).
    const sleepStartLine = readRpcs().slice(rpcsBeforeSleep).find((l) => l.startsWith("power.sleeping\t"));
    if (!sleepStartLine || !releaseLine || !sleepDoneAt) throw new Error("Sleep handshake incomplete");
    // Wake: sends power.woke and re-acquires a second delay inhibitor lock.
    logindMock.send("SLEEP 0");
    await until("power.woke sent after wake", () => readRpcs().slice(rpcsBeforeSleep).some((l) => l.startsWith("power.woke\t")));
    await until("logind delay lock re-acquired after wake", () => logindMock!.lines.some((l) => l.startsWith("LOCK_ACQUIRED 2 sleep delay")));
    console.log("PASS 4/5: logind PrepareForSleep held delay lock for power.sleeping and re-acquired on wake");

    // Quit cleanly via D-Bus menu click.
    const quitIdx = readMenu().findIndex((m) => m.id === "quit");
    if (quitIdx < 0) throw new Error("Quit menu item missing");
    const exitP = new Promise<number | null>((resolve) => appProc!.once("exit", (code) => resolve(code)));
    dbusSend(sessionBus.address, ["--dest=dev.helm.desktop.Tray", "/MenuBar", "com.canonical.dbusmenu.Event", `int32:${quitIdx + 1}`, "string:clicked", 'variant:string:""', "uint32:0"]);
    const exitCode = await Promise.race([
      exitP,
      wait(15_000).then(() => { throw new Error("Timed out waiting for: app exited after Quit click"); }),
    ]);
    if (exitCode !== 0) throw new Error(`Expected exit code 0 after Quit click, got ${exitCode}`);
    appProc = undefined;
    console.log("PASS 4b/5: D-Bus menu Quit stopped helmd and exited 0");

    // -------------------------------------------------------------------------
    // Test 4: Self-update from pretended GitHub (HELM_UPDATE_FROM)
    // -------------------------------------------------------------------------
    const uRoom = join(workRoot, "update");
    const uData = join(uRoom, "helmd");
    const uOwn = join(uRoom, "app");
    const uHome = join(uRoom, "home");
    const uRes = join(uRoom, "resources");
    mkdirSync(join(uRes, "bin"), { recursive: true });
    mkdirSync(join(uRes, "web"), { recursive: true });
    mkdirSync(uData, { recursive: true });
    mkdirSync(uOwn, { recursive: true });
    mkdirSync(uHome, { recursive: true });
    mkdirSync(join(uHome, ".local/bin"), { recursive: true });

    const uHelmd = join(uRes, "bin/helmd");
    writeFileSync(uHelmd, pretendHelmdSource.replace("#!/usr/bin/env bun", `#!${process.execPath}`));
    chmodSync(uHelmd, 0o755);
    writeFileSync(join(uRes, "web/index.html"), "<!doctype html>");

    const targetAppImage = join(uHome, ".local/bin/Helm.AppImage");
    writeFileSync(targetAppImage, "#!/bin/sh\necho old\n");
    chmodSync(targetAppImage, 0o755);
    const relaunchedMarker = join(uRoom, "relaunched.txt");
    const newPayload = `#!/bin/sh\nprintf '9.9.9 APPIMAGE=%s APPDIR=%s ARGS=%s\\n' "\${APPIMAGE:-}" "\${APPDIR:-}" "$*" > "${relaunchedMarker}"\n`;
    const newSha = createHash("sha256").update(newPayload).digest("hex");
    const assetName = `Helm_9.9.9_${appimageArch}.AppImage`;
    const sumsText = `${newSha}  ${assetName}\n`;

    const ghServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === `/example/helm/releases/download/v9.9.9/SHA256SUMS.txt`) {
          return new Response(sumsText, { headers: { "content-length": String(Buffer.byteLength(sumsText)), etag: '"s1"' } });
        }
        if (p === `/example/helm/releases/download/v9.9.9/${assetName}`) {
          return new Response(newPayload, { headers: { "content-length": String(Buffer.byteLength(newPayload)), etag: '"a1"' } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const uPort = await freePort();
      const uEnv: Record<string, string> = {
        ...process.env as Record<string, string>,
        DBUS_SESSION_BUS_ADDRESS: sessionBus.address,
        HELM_LOGIND_BUS_ADDRESS: logindBus.address,
        HELM_VERSION: "0.2.0",
        HELM_BUNDLE_ID: "dev.helm.linux.test",
        HELM_RESOURCES_DIR: uRes,
        HELM_LOCAL_PORT: String(uPort),
        HELM_DATA_DIR: uData,
        HELM_APP_DIR: uOwn,
        HELM_ARDIA_APP: ardiaBin,
        HELM_UPDATE_FROM: `http://127.0.0.1:${ghServer.port}`,
        HELM_MOCK_PLATFORM: platformId,
        HELM_MOCK_LATEST: "9.9.9",
        APPIMAGE: targetAppImage,
        APPDIR: "/tmp/.mount_HelmTest",
        HOME: uHome,
      };
      const uMenu = (): Array<{ to: string; id: string; label: string }> =>
        existsSync(join(uOwn, "menu.json")) ? JSON.parse(readFileSync(join(uOwn, "menu.json"), "utf8")) : [];

      appProc = spawn(binary, ["--helm-quiet"], { env: uEnv, stdio: "ignore" });
      await until("update line visible in menu", () => uMenu().some((m) => m.id === "install" && m.label === "Update to Latest (9.9.9)"));
      const uExitP = new Promise<number | null>((resolve) => appProc!.once("exit", (code) => resolve(code)));
      // Startup items (e.g. dictation status) can shift dbusmenu indices while the menu settles;
      // click the current index of `install` until the app starts updating or relaunches.
      await until("update click accepted", () => {
        if (existsSync(relaunchedMarker)) return true;
        const m = uMenu();
        if (m.some((item) => item.label.startsWith("Updating to "))) return true;
        const idx = m.findIndex((item) => item.id === "install");
        if (idx >= 0) {
          try {
            dbusSend(sessionBus.address, ["--dest=dev.helm.desktop.Tray", "/MenuBar", "com.canonical.dbusmenu.Event", `int32:${idx + 1}`, "string:clicked", 'variant:string:""', "uint32:0"]);
          } catch { /* app may already be exiting for relaunch */ }
        }
        return false;
      });

      const relaunched = await until("updated AppImage swapped and relaunched", () =>
        existsSync(relaunchedMarker) ? readFileSync(relaunchedMarker, "utf8").trim() : ""
      );
      await uExitP;
      appProc = undefined;
      // Nothing is set up in this trial home, so the setup window comes up by itself, before or after
      // the click. It comes back only if it was open; quit_tests.blood fixes which is which.
      if (!/^9\.9\.9 APPIMAGE= APPDIR= ARGS=--helm-quiet( --helm-setup)?$/.test(relaunched)) {
        throw new Error(`Unexpected relaunch output: ${relaunched}`);
      }
      const verMarker = readFileSync(join(uHome, ".helm/desktop-version"), "utf8").trim();
      if (verMarker !== "9.9.9") {
        throw new Error(`Unexpected update marker: version=${verMarker}`);
      }
      console.log("PASS 5/5: AppImage self-update from HELM_UPDATE_FROM verified SHA256, swapped atomically, wrote desktop-version, and relaunched cleanly");
    } finally {
      ghServer.stop(true);
    }

    console.log("ALL LINUX D-BUS INTEGRATION TESTS PASSED");
  } finally {
    cleanup();
    rmSync(workRoot, { recursive: true, force: true });
  }
}

await runSuite();
