import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { SyncManager } from "../mesh/sync-manager";
import { cleanupDirs, MESH_TOKEN, startDaemon, until } from "./helpers";

/** With a full disk every write to the database fails. helmd, and the agents that run in it, go on. */

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  cleanupDirs();
});

/** The error of a real database that may not grow. */
function diskFull(): Error {
  const db = new Database(":memory:");
  db.run("create table t (x)");
  db.run("pragma max_page_count = 3");
  try {
    for (;;) db.run("insert into t values (randomblob(4000))");
  } catch (e) {
    return e as Error;
  }
}

test("the mesh tick goes on while the disk is full, and says so once", async () => {
  const t = await startDaemon();
  cleanups.push(() => t.stop());
  const said: string[] = [];
  const log = (message: string) => said.push(message);
  const mesh = new SyncManager({
    core: t.daemon.core, selfUrl: () => "http://127.0.0.1:1", podName: "x", version: "test", meshToken: () => MESH_TOKEN, peers: [], tailscale: false, port: 0, intervalMs: 2,
    browserCapabilities: () => [], logger: { debug() {}, info: log, warn: log, error: log },
  });
  mesh.start();
  cleanups.push(() => mesh.stop());
  const { core } = t.daemon;
  const registerPod = core.registerPod;
  let failed = 0;
  core.registerPod = () => { failed++; throw diskFull(); };
  await until(() => failed > 5);
  core.registerPod = registerPod;
  await until(() => said.length > 1);
  expect(said).toEqual(["mesh tick failed", "mesh tick works again"]);
});

/** Runs `code` in a process with helmd's handlers, after which it says that it is still there. */
async function outlives(code: string) {
  const proc = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    import { installDaemonErrorReporting } from ${JSON.stringify(join(import.meta.dir, "../observability.ts"))};
    installDaemonErrorReporting({ env: {} });
    const db = new Database(":memory:");
    db.run("create table t (x)");
    db.run("pragma max_page_count = 3");
    const write = () => { for (;;) db.run("insert into t values (randomblob(4000))"); };
    ${code}
    setTimeout(() => { console.log("still there"); process.exit(0); }, 50);
  `], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout: stdout.trim(), stderr, exitCode };
}

test("a full disk doesn't end helmd, wherever the write was, and is said once; any other error does", async () => {
  const full = await outlives(`
    setInterval(write, 5);
    void (async () => write())();
    const { EventEmitter } = await import("node:events");
    const lines = new EventEmitter().on("line", write);
    queueMicrotask(() => lines.emit("line"));
  `);
  expect(full).toMatchObject({ stdout: "still there", exitCode: 0 });
  expect(full.stderr.match(/the disk is full/g)).toHaveLength(1);
  const other = await outlives(`setTimeout(() => { throw new Error("a fault of ours"); }, 1);`);
  expect(other).toMatchObject({ stdout: "", exitCode: 1 });
  expect(other.stderr).toContain("a fault of ours");
});
