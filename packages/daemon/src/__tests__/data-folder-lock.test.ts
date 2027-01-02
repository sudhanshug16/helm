import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { resolveConfig } from "../config";
import { HelmDaemon } from "../server";
import { DataFolderInUseError, lockDataFolder } from "../util/data-folder-lock";

const dirs: string[] = [];
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-one-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const daemon = (dataDir: string) =>
  new HelmDaemon({ config: { dataDir, port: 0, host: "127.0.0.1", tailscale: false, logLevel: "silent" }, env: { HOME: dataDir }, folderWaitMs: 50 });

test("a second helmd does not touch the data of a running one", async () => {
  const dir = folder();
  const first = daemon(dir);
  const version = first.core.db.schemaVersion;
  const before = new Database(join(dir, "helm.db"));
  before.exec("PRAGMA user_version = 3"); // Would be migrated by whoever opens it.
  expect(() => daemon(dir)).toThrow(DataFolderInUseError);
  expect(before.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
  before.exec(`PRAGMA user_version = ${version}`);
  before.close();
  await first.stop();
  await daemon(dir).stop();
});

test("the folder is free again when its helmd was killed", async () => {
  const dir = folder();
  const lock = join(import.meta.dir, "../util/data-folder-lock.ts");
  const child = Bun.spawn([process.execPath, "-e", `
    const { lockDataFolder } = await import(${JSON.stringify(lock)});
    lockDataFolder(${JSON.stringify(dir)}); console.log("held"); setInterval(() => {}, 1000);
  `], { stdout: "pipe", stderr: "inherit" });
  const out = child.stdout.getReader();
  expect(new TextDecoder().decode((await out.read()).value)).toContain("held");
  expect(() => lockDataFolder(dir, 0)).toThrow(DataFolderInUseError);
  child.kill("SIGKILL");
  await child.exited;
  lockDataFolder(dir, 1_000).release();
});

test("a helmd that takes over waits for the one before it", async () => {
  const dir = folder();
  const old = lockDataFolder(dir);
  const script = `
    const { lockDataFolder } = await import(${JSON.stringify(join(import.meta.dir, "../util/data-folder-lock.ts"))});
    console.log("waits"); lockDataFolder(${JSON.stringify(dir)}, 10_000).release(); console.log("took over");
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  const out = child.stdout.getReader();
  expect(new TextDecoder().decode((await out.read()).value)).toContain("waits");
  old.release();
  expect(await child.exited).toBe(0);
});

test("a test without its own folder fails instead of opening the real one", () => {
  expect(() => resolveConfig({}, {})).toThrow("its own data folder");
});
