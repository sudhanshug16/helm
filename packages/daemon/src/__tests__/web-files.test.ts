import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "helm-web-"));
const root = join(dir, "web");
mkdirSync(join(root, "assets"), { recursive: true });
writeFileSync(join(root, "index.html"), "<title>Helm</title>");
writeFileSync(join(root, "assets", "a.js"), "1");
writeFileSync(join(root, "app-sandbox.html"), "x");
writeFileSync(join(dir, "secret"), "token");
symlinkSync(join(dir, "secret"), join(root, "link"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("helmd serves its built interface and nothing beside it", async () => {
  const daemon = await startDaemon({ config: { webDir: root } });
  try {
    const page = await fetch(`${daemon.url}/app/?popout=section:board&bare=1`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Helm");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect((await fetch(`${daemon.url}/app/assets/a.js`)).headers.get("cache-control")).toContain("immutable");
    for (const path of ["/api/health", "/api/files/list", "/api/desktop/status", "/nope"]) expect((await fetch(`${daemon.url}${path}`)).headers.get("x-frame-options")).toBe("DENY");
    // Code from an App never runs as Helm, even when this page is opened on its own.
    const sandbox = await fetch(`${daemon.url}/app/app-sandbox.html`);
    expect(sandbox.headers.get("content-security-policy")).toBe("sandbox allow-scripts; frame-ancestors 'self'");
    expect(sandbox.headers.get("connection-allowlist")).toBe("()");
    expect(sandbox.headers.has("x-frame-options")).toBe(false);
    for (const path of ["..%2fsecret", "%2e%2e%2fsecret", "link", "assets", "nope", "%00", "%E0%A4%A"]) {
      expect((await fetch(`${daemon.url}/app/${path}`)).status).toBe(404);
    }
  } finally { await daemon.stop(); }
});

test("the interface is off unless a folder is set", async () => {
  const daemon = await startDaemon();
  try {
    expect((await fetch(`${daemon.url}/app`)).status).toBe(404);
    expect((await fetch(`${daemon.url}/app/`)).status).toBe(404);
  } finally { await daemon.stop(); }
});

test("helm.localhost is this computer, and no other name is", async () => {
  const daemon = await startDaemon({ config: { webDir: root } });
  const { port } = new URL(daemon.url);
  const ask = async (host: string, origin?: string) => (await fetch(`${daemon.url}/api/rpc`, { method: "POST",
    headers: { "content-type": "application/json", host: `${host}:${port}`, ...(origin && { origin }) },
    body: JSON.stringify({ id: "1", method: "threads.list", params: {} }) })).status;
  try {
    expect(await ask("helm.localhost", `http://helm.localhost:${port}`)).toBe(200);
    expect(await ask("helm.localhost.evil.test")).toBe(401);
    expect(await ask("evil.localhost")).toBe(401);
    expect(await ask("helm.localhost", "http://evil.test")).not.toBe(200);
  } finally { await daemon.stop(); }
});
