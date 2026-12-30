import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, fstatSync, closeSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Sidecar, inspectPortHolder, isHelmdCommand, logTail, openLog, parseLsof, parseNetstat, parseSs, parseTasklist, probeLocalHealthState,
  type CommandRunner, type LocalHealthState, type PortHolder,
} from "../../electron/sidecar";

test("a scratch copy beside the installed Helm looks for its own helmd, never the one on 4242", () => {
  const main = readFileSync(join(import.meta.dir, "../../electron/main.ts"), "utf8");
  const read = (port?: string) => {
    const { HELM_LOCAL_PORT: _, ...env } = process.env;
    const code = `const m = await import(${JSON.stringify(join(import.meta.dir, "../../electron/sidecar.ts"))}); console.log(m.localUrl(), m.sidecarEnv(m.LOCAL_PORT, {}).HELM_PORT);`;
    return Bun.spawnSync([process.execPath, "-e", code], { env: { ...env, ...(port && { HELM_LOCAL_PORT: port }) } }).stdout.toString().trim();
  };
  expect(read("47242")).toBe("http://127.0.0.1:47242 47242");
  expect(read()).toBe("http://127.0.0.1:4242 4242");
  // Everything the app starts, opens or tells its hidden page comes from that port.
  expect(main).toContain('loadPage(win, "background.html", { helmd: localUrl() })');
  expect(main).toContain("const pageUrl = `http://helm.localhost:${LOCAL_PORT}`;");
  expect(main).not.toMatch(/\b4242\b/);
});

test("each of Helm's pages looks for the helmd it came from, never the one on 4242", () => {
  const store = JSON.stringify(join(import.meta.dir, "../store/useHelmStore.ts"));
  // In a process of its own, as the store reads the address when it loads. Nothing connects.
  const origin = (address: string, env: Record<string, string> = {}) => {
    const code = `const { href, origin, pathname, search, hash } = new URL(${JSON.stringify(address)});
      globalThis.window = { location: { href, origin, pathname, search, hash }, addEventListener() {} };
      const { useHelmStore } = await import(${store}); console.log(useHelmStore.getState().origin); process.exit();`;
    return Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, ...env } }).stdout.toString().trim();
  };
  const own = "http://127.0.0.1:47242";
  expect(origin(`${own}/app/?popout=section:agents&bare=1`)).toBe(own);
  expect(origin(`${own}/app/background.html`)).toBe(own);
  expect(origin(`file:///opt/Helm/dist/background.html?helmd=${encodeURIComponent(own)}`)).toBe(own);
  expect(origin("http://127.0.0.1:1420/?popout=section:agents&bare=1", { DEV: "1" })).toBe("http://127.0.0.1:4242");
});

const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-sidecar-test-"));
  temps.push(dir);
  return dir;
};
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Point `logPath()` (HELM_DATA_DIR/logs/helmd-desktop.log) at a temp dir for this test. */
function useDataDir(): string {
  const dir = tempDir();
  const previous = process.env.HELM_DATA_DIR;
  process.env.HELM_DATA_DIR = dir;
  cleanups.push(() => { if (previous === undefined) delete process.env.HELM_DATA_DIR; else process.env.HELM_DATA_DIR = previous; });
  return dir;
}

function script(body: string): string {
  const path = join(tempDir(), "helmd");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A TCP server that accepts connections and never answers (a hung helmd). */
async function hangingServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => { sockets.add(socket); socket.on("error", () => {}); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }) };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("probeLocalHealthState", () => {
  test("ECONNREFUSED → stopped", async () => {
    const port = await freePort();
    expect(await probeLocalHealthState(port, 300)).toBe("stopped");
  });

  test("a TCP server that never answers → unresponsive", async () => {
    const hung = await hangingServer();
    try {
      const started = Date.now();
      expect(await probeLocalHealthState(hung.port, 250)).toBe("unresponsive");
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await hung.close();
    }
  });

  test("a non-helmd HTTP 200 → other_service; a non-HTTP reply → other_service", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ service: "nginx" }) });
    try {
      expect(await probeLocalHealthState(server.port!, 500)).toBe("other_service");
    } finally {
      server.stop(true);
    }
    const garbage = createServer((socket) => { socket.on("error", () => {}); socket.end("SSH-2.0-OpenSSH_9.6\r\n"); setTimeout(() => socket.destroy(), 50); });
    await new Promise<void>((resolve) => garbage.listen(0, "127.0.0.1", resolve));
    try {
      expect(await probeLocalHealthState((garbage.address() as { port: number }).port, 500)).toBe("other_service");
    } finally {
      await new Promise<void>((resolve) => garbage.close(() => resolve()));
    }
  });

  test("helmd HTTP 200 → healthy", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true, service: "helmd", podId: "pod_1" }) });
    try {
      expect(await probeLocalHealthState(server.port!, 500)).toBe("healthy");
    } finally {
      server.stop(true);
    }
  });
});

describe("inspectPortHolder", () => {
  const runner = (outputs: Record<string, string | undefined>): CommandRunner & { calls: string[] } => {
    const calls: string[] = [];
    const run: CommandRunner = async (command) => { calls.push(command); return outputs[command]; };
    return Object.assign(run, { calls });
  };

  test("parsers", () => {
    expect(parseLsof("p1234\ncnode\nf12\n")).toEqual({ pid: 1234, command: "node" });
    expect(parseLsof("p77\n")).toEqual({ pid: 77 });
    expect(parseLsof("")).toBeUndefined();
    expect(parseSs('LISTEN 0 512 127.0.0.1:4242 0.0.0.0:* users:(("helmd",pid=999,fd=9))', 4242)).toEqual({ pid: 999, command: "helmd" });
    expect(parseSs('LISTEN 0 512 127.0.0.1:42420 0.0.0.0:* users:(("x",pid=1,fd=9))', 4242)).toBeUndefined();
    expect(parseNetstat("  TCP    127.0.0.1:4242    0.0.0.0:0    LISTENING    5150\r\n  TCP 0.0.0.0:80 0.0.0.0:0 LISTENING 4\r\n", 4242)).toBe(5150);
    expect(parseNetstat("  TCP    127.0.0.1:42420    0.0.0.0:0    LISTENING    5150", 4242)).toBeUndefined();
    expect(parseTasklist('"helmd.exe","5150","Console","1","40,000 K"')).toBe("helmd.exe");
    expect(isHelmdCommand("/Applications/Helm.app/Contents/Resources/bin/helmd")).toBe(true);
    expect(isHelmdCommand("C:\\Program Files\\Helm\\resources\\bin\\helmd.exe")).toBe(true);
    expect(isHelmdCommand("node")).toBe(false);
    expect(isHelmdCommand("helmd-proxy")).toBe(false);
    expect(isHelmdCommand(undefined)).toBe(false);
  });

  test("macOS/Linux: lsof identifies helmd", async () => {
    const run = runner({ lsof: "p4321\nchelmd\n" });
    expect(await inspectPortHolder(4242, run, "darwin")).toEqual({ pid: 4321, command: "helmd", isHelmd: true });
  });

  test("a non-helmd holder is reported as such (ps resolves the full name)", async () => {
    expect(await inspectPortHolder(4242, runner({ lsof: "p88\ncnode\n", ps: "node\n" }), "linux")).toEqual({ pid: 88, command: "node", isHelmd: false });
    // lsof truncated the name; ps has the real executable.
    expect(await inspectPortHolder(4242, runner({ lsof: "p89\ncHelm Hel\n", ps: "/opt/Helm/bin/helmd\n" }), "darwin"))
      .toEqual({ pid: 89, command: "/opt/Helm/bin/helmd", isHelmd: true });
  });

  test("Linux falls back to ss when lsof is missing", async () => {
    const run = runner({ ss: 'LISTEN 0 512 127.0.0.1:4242 0.0.0.0:* users:(("helmd",pid=999,fd=9))' });
    expect(await inspectPortHolder(4242, run, "linux")).toEqual({ pid: 999, command: "helmd", isHelmd: true });
    expect(run.calls).toEqual(["lsof", "ss"]);
  });

  test("Windows: netstat + tasklist", async () => {
    const run = runner({ netstat: "  TCP    127.0.0.1:4242    0.0.0.0:0    LISTENING    5150", tasklist: '"helmd.exe","5150","Console","1","40,000 K"' });
    expect(await inspectPortHolder(4242, run, "win32")).toEqual({ pid: 5150, command: "helmd.exe", isHelmd: true });
  });

  test("missing tools or a throwing runner → undefined, never throws", async () => {
    expect(await inspectPortHolder(4242, runner({}), "linux")).toBeUndefined();
    expect(await inspectPortHolder(4242, runner({}), "win32")).toBeUndefined();
    expect(await inspectPortHolder(4242, async () => { throw new Error("boom"); }, "darwin")).toBeUndefined();
  });

  test("the default runner survives a missing binary", async () => {
    expect(await inspectPortHolder(await freePort())).toBeUndefined();
  });
});

describe("Sidecar: blocked port", () => {
  const HUNG: PortHolder = { pid: 1234, command: "helmd", isHelmd: true };

  test("ensure() on an unresponsive port never spawns a duplicate helmd", async () => {
    useDataDir();
    const marker = join(tempDir(), "spawned");
    const binary = script(`touch "${marker}"\nexec sleep 30`);
    const sidecar = new Sidecar({ port: 4242, findBinary: () => binary, probeState: async () => "unresponsive", inspectPort: async () => HUNG, startTimeoutMs: 300 });
    const status = await sidecar.ensure();
    expect(status).toMatchObject({ running: false, managed: false, unresponsive: true, blockingPid: 1234, blockingCommand: "helmd", bundled: true });
    expect(status.otherService).toBeUndefined();
    expect(status.error).toBe("An unresponsive helmd process (PID 1234) is holding port 4242.");
    await Bun.sleep(100);
    expect(existsSync(marker)).toBe(false);
    expect(await sidecar.ensure()).toMatchObject({ unresponsive: true, blockingPid: 1234 });
  });

  test("ensure() next to another service reports the process and does not spawn", async () => {
    let looked = 0;
    const sidecar = new Sidecar({
      port: 4242, findBinary: () => { looked++; return "/nowhere/helmd"; }, probeState: async () => "other_service",
      inspectPort: async () => ({ pid: 55, command: "node", isHelmd: false }),
    });
    const status = await sidecar.ensure();
    expect(status).toMatchObject({ running: false, otherService: true, blockingPid: 55, blockingCommand: "node", error: "Another process (node, PID 55) is using port 4242." });
    expect(status.unresponsive).toBeUndefined();
    expect(looked).toBeGreaterThan(0); // only looked up for `bundled`, never started (a spawn of /nowhere would report an error)
  });

  test("an unidentifiable holder still blocks the spawn with a clear message", async () => {
    const sidecar = new Sidecar({ port: 4242, findBinary: () => "/nowhere/helmd", probeState: async () => "unresponsive", inspectPort: async () => undefined });
    expect(await sidecar.ensure()).toMatchObject({ unresponsive: true, error: "A process is holding port 4242 but not answering /health." });
  });
});

describe("Sidecar.forceRestart", () => {
  test("kills a verified hung helmd and starts a fresh one", async () => {
    if (process.platform === "win32") return;
    useDataDir();
    const hung = spawn("sleep", ["30"], { stdio: "ignore" });
    const hungPid = hung.pid!;
    cleanups.push(() => { try { hung.kill("SIGKILL"); } catch { /* gone */ } });
    const marker = join(tempDir(), "fresh");
    const binary = script(`touch "${marker}"\nexec sleep 30`);
    const probeState = async (): Promise<LocalHealthState> => alive(hungPid) ? "unresponsive" : existsSync(marker) ? "healthy" : "stopped";
    const signals: string[] = [];
    const sidecar = new Sidecar({
      port: 4242, findBinary: () => binary, probeState, startTimeoutMs: 3000, stopGraceMs: 1000,
      inspectPort: async () => alive(hungPid) ? { pid: hungPid, command: "helmd", isHelmd: true } : undefined,
      kill: (pid, signal) => { signals.push(`${pid}:${signal}`); process.kill(pid, signal); },
    });
    cleanups.push(() => sidecar.shutdownManaged());

    expect(await sidecar.ensure()).toMatchObject({ unresponsive: true, blockingPid: hungPid });
    expect(existsSync(marker)).toBe(false);

    const restarted = await sidecar.forceRestart();
    expect(signals[0]).toBe(`${hungPid}:SIGTERM`);
    expect(alive(hungPid)).toBe(false);
    expect(restarted).toMatchObject({ running: true, managed: true, binaryPath: binary });
    expect(restarted.unresponsive).toBeUndefined();
    expect(restarted.pid).toBeNumber();
    expect(restarted.pid).not.toBe(hungPid);
    expect(existsSync(marker)).toBe(true);
  });

  test("escalates to SIGKILL when SIGTERM is ignored", async () => {
    if (process.platform === "win32") return;
    useDataDir();
    const stubborn = spawn("sh", ["-c", "trap '' TERM; while true; do sleep 0.05; done"], { stdio: "ignore" });
    const pid = stubborn.pid!;
    cleanups.push(() => { try { stubborn.kill("SIGKILL"); } catch { /* gone */ } });
    await Bun.sleep(100); // let the trap install
    const marker = join(tempDir(), "fresh");
    const binary = script(`touch "${marker}"\nexec sleep 30`);
    const signals: string[] = [];
    const sidecar = new Sidecar({
      port: 4242, findBinary: () => binary, startTimeoutMs: 3000, stopGraceMs: 300,
      probeState: async () => alive(pid) ? "unresponsive" : existsSync(marker) ? "healthy" : "stopped",
      inspectPort: async () => alive(pid) ? { pid, command: "helmd", isHelmd: true } : undefined,
      kill: (target, signal) => { signals.push(signal); process.kill(target, signal); },
    });
    cleanups.push(() => sidecar.shutdownManaged());
    expect(await sidecar.forceRestart()).toMatchObject({ running: true, managed: true });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("refuses to kill a non-helmd process holding the port", async () => {
    const kills: string[] = [];
    let spawnLookups = 0;
    const sidecar = new Sidecar({
      port: 4242, findBinary: () => { spawnLookups++; return "/nowhere/helmd"; }, probeState: async () => "unresponsive",
      inspectPort: async () => ({ pid: 4040, command: "node", isHelmd: false }),
      kill: (pid, signal) => { kills.push(`${pid}:${signal}`); },
    });
    const status = await sidecar.forceRestart();
    expect(kills).toEqual([]);
    expect(status).toMatchObject({ running: false, blockingPid: 4040, blockingCommand: "node" });
    expect(status.error).toContain("node (PID 4040)");
    expect(status.error).toContain("not helmd");
    expect(spawnLookups).toBeGreaterThan(0);
  });

  test("refuses when the holder cannot be identified", async () => {
    const kills: string[] = [];
    const sidecar = new Sidecar({
      port: 4242, findBinary: () => "/nowhere/helmd", probeState: async () => "unresponsive", inspectPort: async () => undefined,
      kill: (pid, signal) => { kills.push(`${pid}:${signal}`); },
    });
    const status = await sidecar.forceRestart();
    expect(kills).toEqual([]);
    expect(status).toMatchObject({ running: false, unresponsive: true });
    expect(status.error).toContain("could not identify");
  });

  test("restarts our own hung managed child even when the OS tools are unavailable", async () => {
    if (process.platform === "win32") return;
    useDataDir();
    const runs = tempDir();
    const binary = script(`n=$(ls "${runs}" | wc -l | tr -d ' ')\ntouch "${runs}/run-$n"\nexec sleep 30`);
    let firstPid: number | undefined;
    const sidecar = new Sidecar({
      port: 4242, findBinary: () => binary, startTimeoutMs: 1500, stopGraceMs: 500,
      probeState: async () => existsSync(join(runs, "run-1")) ? "healthy"
        : existsSync(join(runs, "run-0")) && (firstPid === undefined || alive(firstPid)) ? "unresponsive" : "stopped",
      inspectPort: async () => undefined,
    });
    cleanups.push(() => sidecar.shutdownManaged());
    // First boot binds the port but never answers: reported as unresponsive, blamed on our own child.
    const first = await sidecar.ensure();
    expect(first).toMatchObject({ running: false, unresponsive: true, blockingCommand: "helmd" });
    firstPid = first.blockingPid;
    expect(firstPid).toBeNumber();
    expect(first.error).toBe(`An unresponsive helmd process (PID ${firstPid}) is holding port 4242.`);

    const restarted = await sidecar.forceRestart();
    expect(alive(firstPid!)).toBe(false);
    expect(restarted).toMatchObject({ running: true, managed: true });
    expect(restarted.pid).not.toBe(firstPid);
  });
});

describe("logTail: only the failed spawn's output", () => {
  test("bytes before the offset are excluded, the tail cap still applies", () => {
    const path = join(tempDir(), "helmd.log");
    writeFileSync(path, "OLD days-old line\n".repeat(50));
    const offset = Bun.file(path).size;
    appendFileSync(path, "listen EADDRINUSE 127.0.0.1:4242\n");
    expect(logTail(path, offset)).toBe("listen EADDRINUSE 127.0.0.1:4242");
    expect(logTail(path)).toContain("OLD days-old line");
    expect(logTail(path, Bun.file(path).size)).toBeUndefined();
    appendFileSync(path, "x".repeat(5000));
    expect(logTail(path, offset)!.length).toBe(2048);
    // Log truncated by someone else since: everything left is new.
    writeFileSync(path, "fresh\n");
    expect(logTail(path, offset)).toBe("fresh");
  });

  test("openLog truncation past 5 MB starts the run at offset 0", () => {
    const path = join(tempDir(), "logs", "helmd.log");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "OLD\n".repeat(1_500_000)); // 6 MB
    const fd = openLog(path);
    const offset = fstatSync(fd).size;
    closeSync(fd);
    expect(offset).toBe(0);
    appendFileSync(path, "new failure\n");
    expect(logTail(path, offset)).toBe("new failure");
  });

  test("a failed spawn reports only its own output, never earlier runs", async () => {
    if (process.platform === "win32") return;
    const dir = useDataDir();
    const log = join(dir, "logs", "helmd-desktop.log");
    mkdirSync(join(log, ".."), { recursive: true });
    writeFileSync(log, '{"lvl":"error","msg":"OLD-RUN stale failure from days ago"}\n'.repeat(10));
    const binary = script("echo 'NEW-RUN listen EADDRINUSE' >&2\nexit 1");
    const sidecar = new Sidecar({ port: 4242, findBinary: () => binary, probeState: async () => "stopped", startTimeoutMs: 3000 });
    const status = await sidecar.ensure();
    expect(status.running).toBe(false);
    expect(status.error).toContain("helmd exited (exit status: 1)");
    expect(status.error).toContain("NEW-RUN listen EADDRINUSE");
    expect(status.error).not.toContain("OLD-RUN");
  });

  test("a failed spawn after openLog truncated a huge log reports only its own output", async () => {
    if (process.platform === "win32") return;
    const dir = useDataDir();
    const log = join(dir, "logs", "helmd-desktop.log");
    mkdirSync(join(log, ".."), { recursive: true });
    writeFileSync(log, "OLD-RUN\n".repeat(700_000)); // ~5.6 MB
    const binary = script("echo 'NEW-RUN boom' >&2\nexit 2");
    const sidecar = new Sidecar({ port: 4242, findBinary: () => binary, probeState: async () => "stopped", startTimeoutMs: 3000 });
    const status = await sidecar.ensure();
    expect(status.error).toBe("helmd exited (exit status: 2).\nNEW-RUN boom");
  });
});
