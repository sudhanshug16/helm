/**
 * `bun run electron:dev`: Vite dev server (HMR) on :1420 + Electron pointed at it.
 * Stops the dev server when Electron exits.
 */
import { resolve } from "node:path";

const DESKTOP_DIR = resolve(import.meta.dir, "..");
const URL = "http://127.0.0.1:1420";

const build = Bun.spawnSync([process.execPath, "run", "build:electron"], { cwd: DESKTOP_DIR, stdio: ["inherit", "inherit", "inherit"] });
if (build.exitCode !== 0) process.exit(build.exitCode || 1);

const vite = Bun.spawn([process.execPath, "x", "vite"], { cwd: DESKTOP_DIR, stdio: ["ignore", "inherit", "inherit"] });
let ready = false;
for (let i = 0; i < 150 && !ready; i++) {
  try { ready = (await fetch(URL)).ok; } catch { await Bun.sleep(100); }
}
if (!ready) {
  vite.kill();
  console.error(`Vite did not start on ${URL}`);
  process.exit(1);
}

const electron = Bun.spawn([process.execPath, "x", "electron", "."], {
  cwd: DESKTOP_DIR, env: { ...process.env, VITE_DEV_SERVER_URL: URL }, stdio: ["inherit", "inherit", "inherit"],
});
const stop = () => { electron.kill(); vite.kill(); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
const code = await electron.exited;
vite.kill();
process.exit(code);
