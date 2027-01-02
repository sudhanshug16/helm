import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ulid } from "@helm/protocol";
import { chromiumArgs } from "../browser/cdp-transport";
import { resolveConfig } from "../config";
import { defaultCloudFolderPath } from "../files/cloud-folder-sync";
import { HelmDaemon } from "../server";
import { UpdateInstaller } from "../updates/installer";
import { ReleaseClient } from "../updates/release-client";

const DAEMON_SRC = resolve(import.meta.dir, "..");
const cleanupDirs: string[] = [];
const activeDaemons: HelmDaemon[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeFakeEnv(root: string): Record<string, string> {
  const fakeHome = join(root, "home");
  mkdirSync(fakeHome, { recursive: true });
  return {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    HELM_DATA_DIR: join(root, "data"),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
}

async function startTestDaemon(opts: { allowLoopbackNoAuth?: boolean; allowedOrigins?: string[] } = {}) {
  const root = makeTempDir("helm-sec3-local-");
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const env = makeFakeEnv(root);
  const daemon = new HelmDaemon({
    config: {
      dataDir,
      host: "127.0.0.1",
      port: 0,
      ...(opts.allowLoopbackNoAuth !== undefined ? { allowLoopbackNoAuth: opts.allowLoopbackNoAuth } : {}),
      ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
    },
    env,
  });
  await daemon.start();
  activeDaemons.push(daemon);
  const port = daemon.port;
  return { daemon, dataDir, baseUrl: `http://127.0.0.1:${port}`, port };
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkTsFiles(full, out);
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop().catch(() => {});
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Local web origin and token boundaries", () => {
  test("only helmd's exact served origin may talk without a token; other local pages and bare callers need a token", async () => {
    const { daemon, baseUrl, port } = await startTestDaemon();
    daemon.secrets.set("openai_api_key", "sk-proj-LOCALHOST-STEAL-TEST-123456");

    // 1. Unrelated local origins (different port, wrong scheme, tauri) get 403 CORS / WS and 401 RPC.
    for (const hostileOrigin of [
      "http://localhost:3000",
      `https://127.0.0.1:${port}`,
      "http://127.0.0.2:" + port,
      "tauri://localhost",
    ]) {
      const pre = await fetch(`${baseUrl}/api/rpc`, { method: "OPTIONS", headers: { Origin: hostileOrigin } });
      expect(pre.status).toBe(403);
      const rpc = await fetch(`${baseUrl}/api/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: hostileOrigin },
        body: JSON.stringify({ id: "1", method: "browser.pairing", params: {} }),
      });
      expect(rpc.status).toBe(401);
      const ws = await fetch(`${baseUrl}/ws/events`, {
        headers: { Origin: hostileOrigin, Upgrade: "websocket", Connection: "Upgrade" },
      });
      expect(ws.status).toBe(403);
    }

    // 2. Requests with neither Origin nor Sec-Fetch-Site: same-origin need a bearer token.
    const bareRpc = await fetch(`${baseUrl}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "2", method: "mesh.ticket.create", params: { kind: "computer" } }),
    });
    expect(bareRpc.status).toBe(401);
    const bareMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(bareMcp.status).toBe(401);
    const bareFiles = await fetch(`${baseUrl}/api/files/list`);
    expect(bareFiles.status).toBe(401);
    const bareWs = await fetch(`${baseUrl}/ws/events`, {
      headers: { Upgrade: "websocket", Connection: "Upgrade" },
    });
    expect(bareWs.status).toBe(401);

    // 3. Cross-host on the same port (e.g. Origin 127.0.0.1:<port> against Host helm.localhost:<port>) is rejected.
    const crossHost = await fetch(`${baseUrl}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Host: `helm.localhost:${port}`,
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ id: "3", method: "system.health", params: {} }),
    });
    expect(crossHost.status).toBe(401);

    // 4. Helmd's own exact served pages (127.0.0.1, localhost, helm.localhost with THIS exact port) work without a token.
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `helm.localhost:${port}`]) {
      const ownOrigin = `http://${host}`;
      const pre = await fetch(`${baseUrl}/api/rpc`, { method: "OPTIONS", headers: { Host: host, Origin: ownOrigin } });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe(ownOrigin);

      const rpc = await fetch(`${baseUrl}/api/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", Host: host, Origin: ownOrigin },
        body: JSON.stringify({ id: "own", method: "system.health", params: {} }),
      });
      expect(rpc.status).toBe(200);
      expect(((await rpc.json()) as { ok: boolean }).ok).toBe(true);

      // Same-origin GET with Sec-Fetch-Site: same-origin (no Origin header) sees owner health.
      const health = await fetch(`${baseUrl}/health`, {
        headers: { Host: host, "Sec-Fetch-Site": "same-origin" },
      });
      expect(health.status).toBe(200);
      expect(((await health.json()) as { activeRuns?: number }).activeRuns).toBeDefined();
    }

    // 5. CLI / Blood app / Ardia plugin / agent callers presenting credentials.json ownerToken succeed without Origin.
    const authed = await fetch(`${baseUrl}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${daemon.config.ownerToken}`,
      },
      body: JSON.stringify({ id: "auth", method: "system.health", params: {} }),
    });
    expect(authed.status).toBe(200);
    expect(((await authed.json()) as { ok: boolean }).ok).toBe(true);
  });
});

describe("Clips and file routes follow the same auth rule, and shared clip links work by their own secret", () => {
  test("clip pages, videos, and thumbnails reject unauthenticated callers, allow owner and same-origin, and allow a shared link only for that clip", async () => {
    const { daemon, dataDir, baseUrl, port } = await startTestDaemon();
    const seedClip = (id: string, title: string, shareSecret: string) => {
      const clipDir = join(dataDir, "clips", id);
      mkdirSync(clipDir, { recursive: true });
      writeFileSync(join(clipDir, "video.webm"), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]));
      writeFileSync(join(clipDir, "thumb.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(
        join(clipDir, "meta.json"),
        JSON.stringify({
          id,
          title,
          shareSecret,
          durationMs: 5000,
          mimeType: "video/webm",
          sizeBytes: 6,
          hasThumbnail: true,
          transcript: `${title} private transcript.`,
          actionItems: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
    };

    const clipA = `clp_${ulid()}`;
    const clipB = `clp_${ulid()}`;
    const secretA = "clip_secret_A_1234567890abcdef";
    const secretB = "clip_secret_B_fedcba0987654321";
    seedClip(clipA, "Board Prep", secretA);
    seedClip(clipB, "Private Retro", secretB);

    // 1. Bare & hostile-host unauthenticated requests get 401 on all 3 clip routes.
    const blockedHeaders: Record<string, string>[] = [
      {},
      { Host: "evil.example:4242" },
      { Origin: "http://localhost:3000" },
    ];
    for (const headers of blockedHeaders) {
      expect((await fetch(`${baseUrl}/clips/${clipA}`, { headers })).status).toBe(401);
      expect((await fetch(`${baseUrl}/clips/${clipA}/video`, { headers })).status).toBe(401);
      expect((await fetch(`${baseUrl}/clips/${clipA}/thumb`, { headers })).status).toBe(401);
    }

    // 2. Owner bearer token and same-origin browser subresource succeed.
    const auth = { Authorization: `Bearer ${daemon.config.ownerToken}` };
    expect((await fetch(`${baseUrl}/clips/${clipA}`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${baseUrl}/clips/${clipA}/video`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${baseUrl}/clips/${clipA}/thumb`, { headers: auth })).status).toBe(200);
    expect(
      (await fetch(`${baseUrl}/clips/${clipA}/video`, {
        headers: { Host: `127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" },
      })).status,
    ).toBe(200);

    // 3. Shared clip link works by clip A's own secret (watch page propagates ?share= to video & thumb).
    const sharedPage = await fetch(`${baseUrl}/clips/${clipA}?share=${secretA}`);
    expect(sharedPage.status).toBe(200);
    const html = await sharedPage.text();
    expect(html).toContain("Board Prep");
    expect(html).toContain(`/clips/${clipA}/video?share=${secretA}`);
    expect((await fetch(`${baseUrl}/clips/${clipA}/video?share=${secretA}`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/clips/${clipA}/thumb?share=${secretA}`)).status).toBe(200);

    // 4. Clip A's share secret cannot open clip B, wrong secret is rejected, and it cannot call RPCs.
    expect((await fetch(`${baseUrl}/clips/${clipB}?share=${secretA}`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/clips/${clipA}?share=wrong_secret_value`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/rpc?token=${secretA}`, { method: "POST", body: "{}" })).status).toBe(401);

    // 5. Attachment and workspace file routes follow the same auth rule.
    const saved = daemon.attachments.save({
      bytes: new Uint8Array([72, 101, 108, 109]),
      name: "note.txt",
      mimeType: "text/plain",
    });
    for (const headers of blockedHeaders) {
      expect((await fetch(`${baseUrl}/api/attachments/${saved.id}`, { headers })).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/files/list`, { headers })).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/files/content?path=note.txt`, { headers })).status).toBe(401);
    }
    expect((await fetch(`${baseUrl}/api/attachments/${saved.id}`, { headers: auth })).status).toBe(200);
    expect(
      (await fetch(`${baseUrl}/api/attachments/${saved.id}`, {
        headers: { Host: `127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" },
      })).status,
    ).toBe(200);
  });
});

describe("Single home directory helper and Chrome keychain flags", () => {
  test("resolveConfig, defaultCloudFolderPath, and UpdateInstaller respect env.HOME instead of real os.homedir()", () => {
    const root = makeTempDir("helm-sec3-home-");
    const fakeHome = join(root, "isolated-home");
    mkdirSync(fakeHome, { recursive: true });
    expect(fakeHome).not.toBe(homedir());

    const cfg = resolveConfig(
      { ownerToken: "tok_o", chromeToken: "tok_c", meshToken: "tok_m" },
      { HOME: fakeHome },
    );
    const cloudDir = defaultCloudFolderPath({ HOME: fakeHome });
    const installer = new UpdateInstaller(new ReleaseClient("0.0.1"), {
      env: { HOME: fakeHome },
    });
    const installerHome = (installer as unknown as { home: string }).home;

    expect(cfg.dataDir.startsWith(fakeHome)).toBe(true);
    expect(cloudDir.startsWith(fakeHome)).toBe(true);
    expect(installerHome).toBe(fakeHome);
  });

  test("only util/home-dir.ts calls homedir() inside packages/daemon/src", () => {
    const files = walkTsFiles(DAEMON_SRC);
    const offenders: string[] = [];
    for (const file of files) {
      const rel = file.slice(DAEMON_SRC.length + 1).replaceAll("\\", "/");
      if (rel === "util/home-dir.ts") continue;
      const src = readFileSync(file, "utf8");
      if (/\bhomedir\b/.test(src)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  test("Chrome for pictures and tests uses mock keychain flags while the agent browser keeps real logins readable", () => {
    const agentBrowserArgs = chromiumArgs("/tmp/agent-profile", true);
    expect(agentBrowserArgs).not.toContain("--use-mock-keychain");
    expect(agentBrowserArgs).not.toContain("--password-store=basic");

    const pictureArgs = chromiumArgs("/tmp/look-profile", true, { mockKeychain: true });
    expect(pictureArgs).toContain("--use-mock-keychain");
    expect(pictureArgs).toContain("--password-store=basic");

    const lookSrc = readFileSync(join(DAEMON_SRC, "apps/look.ts"), "utf8");
    expect(lookSrc).toContain("mockKeychain: true");
  });

  test("no test file hardcodes macOS-only temp path (use tmpdir() everywhere)", () => {
    const repoRoot = resolve(DAEMON_SRC, "../../..");
    const forbidden = ["", "private", "tmp"].join("/");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.test\.tsx?$/.test(entry.name)) {
          const src = readFileSync(full, "utf8");
          if (src.includes(forbidden)) {
            offenders.push(full.slice(repoRoot.length + 1).replaceAll("\\", "/"));
          }
        }
      }
    };
    walk(join(repoRoot, "packages"));
    walk(join(repoRoot, "apps"));
    expect(offenders).toEqual([]);
  });
});
