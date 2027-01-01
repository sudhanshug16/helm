import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { flakyServer } from "../../../protocol/src/__tests__/flaky-server";
import { UpdateInstaller } from "./installer";
import { CHECKSUM_NAME, daemonAsset, desktopAsset, desktopCommandAssets, parseSha256Sums, platformKey, ReleaseClient } from "./release-client";

const REPO = "sudhanshug16/helm";
const tag = "v0.1.4";
const assetNames = [
  CHECKSUM_NAME, "helmd-0.1.4-linux-x64.tar.gz", "helmd-0.1.4-darwin-arm64.tar.gz", "helmd-0.1.4-windows-x64.zip",
  "Helm_0.1.4_aarch64.dmg", "Helm_0.1.4_amd64.AppImage", "Helm_0.1.4_amd64.deb", "Helm_0.1.4_x64-setup.exe",
];
const returnedAssets = assetNames.map((name, i) => ({
  name, id: i + 1, browser_download_url: `https://github.com/${REPO}/releases/download/${tag}/${name}`,
}));
const response = () => Response.json({ tag_name: tag, draft: false, prerelease: false, assets: returnedAssets });
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const temp: string[] = [];

afterEach(async () => { await Promise.all(temp.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const path = await mkdtemp(join(tmpdir(), "helm-updates-test-"));
  temp.push(path);
  return path;
}

test("selects the exact versioned assets published by the release workflow", async () => {
  const client = new ReleaseClient("0.1.0", { fetch: async () => response() });
  const release = await client.release(REPO);
  expect(daemonAsset(release, "linux-x64")?.name).toBe(assetNames[1]!);
  expect(daemonAsset(release, "darwin-arm64")?.name).toBe(assetNames[2]!);
  expect(daemonAsset(release, "win32-x64")?.name).toBe(assetNames[3]!);
  expect(daemonAsset(release, "linux-arm64")).toBeUndefined();
  expect(desktopAsset(release, platformKey("macos", "aarch64"), "app")?.name).toBe(assetNames[4]!);
  expect(desktopAsset(release, platformKey("linux", "x86_64"), "appimage")?.name).toBe(assetNames[5]!);
  // Older releases also carry an installer for Windows. There is no Windows app any more.
  expect(desktopAsset(release, platformKey("windows", "x86_64"), "windows")).toBeUndefined();
  expect(desktopCommandAssets(release).map((asset) => asset.platform)).not.toContain("win32-x64");
  expect(desktopCommandAssets(release).map((asset) => asset.name)).not.toContain(assetNames[6]!);
});

test("the small Mac app and the other one never get each other's file, also when one of them is missing", () => {
  const names = ["Helm-Small_1.0.0_aarch64.dmg", "Helm_1.0.0_aarch64.dmg"];
  const made = (...some: string[]) => ({ repo: REPO, version: "1.0.0", tag: "v1.0.0", url: "", stable: true, assets: new Map(some.map((name) => [name, { name, url: name }])) });
  const pick = (release: ReturnType<typeof made>) => (["app", "small"] as const).map((kind) => desktopAsset(release, "darwin-arm64", kind)?.name);
  expect(pick(made(...names))).toEqual(["Helm_1.0.0_aarch64.dmg", "Helm-Small_1.0.0_aarch64.dmg"]);
  expect(pick(made(names[1]!))).toEqual(["Helm_1.0.0_aarch64.dmg", undefined]);
  expect(pick(made(names[0]!))).toEqual([undefined, "Helm-Small_1.0.0_aarch64.dmg"]);
  expect(desktopCommandAssets(made(...names)).map(({ platform, name }) => [platform, name])).toEqual([["darwin-arm64", names[1]!], ["darwin-arm64-small", names[0]!]]);
});

test("uses ETag, supports target tags, and only sends bearer authentication to the API", async () => {
  const seen: { url: string; headers: Headers }[] = [];
  const client = new ReleaseClient("0.1.0", { token: "token", fetch: async (url, init) => {
    const request = { url: String(url), headers: new Headers(init?.headers) };
    seen.push(request);
    if (request.url.endsWith("/assets/1")) {
      return new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/checksums" } });
    }
    if (request.url.startsWith("https://release-assets.")) return new Response(`${digest("abc")}  file\n`);
    if (request.headers.get("if-none-match")) return new Response(null, { status: 304 });
    const result = response();
    result.headers.set("etag", '"release-v0.1.4"');
    return result;
  } });
  const release = await client.release(REPO);
  expect(await client.release(REPO)).toBe(release);
  expect((await client.release(REPO, tag)).tag).toBe(tag);
  expect((await client.checksums(release)).get("file")).toBe(digest("abc"));
  expect(seen[0]!.headers.get("user-agent")).toBe("helmd/0.1.0");
  expect(seen[1]!.headers.get("if-none-match")).toBe('"release-v0.1.4"');
  expect(seen[2]!.url).toEndWith("/releases/tags/v0.1.4");
  expect(seen[3]!.headers.get("authorization")).toBe("Bearer token");
  expect(seen[4]!.headers.has("authorization")).toBe(false);
});

test("checks a streamed asset and rejects missing, duplicate, and tampered checksums", async () => {
  const path = await fixture();
  const body = "compiled helmd";
  let downloads = 0;
  let payload = body;
  const client = new ReleaseClient("0.1.0", { fetch: async (url) => {
    if (String(url).endsWith("/latest")) return response();
    downloads++;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(payload.slice(0, 3)));
        controller.enqueue(Buffer.from(payload.slice(3)));
        controller.close();
      },
    }), { headers: { "content-length": String(payload.length) } });
  } });
  const release = await client.release(REPO);
  const asset = daemonAsset(release, "linux-x64")!;
  const sumText = `${digest(body).toUpperCase()} *${asset.name}\r\n`;
  const sums = parseSha256Sums(sumText);
  expect(() => parseSha256Sums(sumText.repeat(2))).toThrow("Duplicate SHA-256");
  await expect(client.downloadVerified(release, asset, new Map(), join(path, "missing"))).rejects.toThrow("Missing SHA-256");
  expect(downloads).toBe(0);
  const progress: (number | undefined)[] = [];
  await client.downloadVerified(release, asset, sums, join(path, "valid"), (percent) => progress.push(percent));
  expect(await readFile(join(path, "valid"), "utf8")).toBe(body);
  expect(progress[0]).toBe(0);
  expect(progress.at(-1)).toBe(100);
  payload = "tampered helmd";
  await expect(client.downloadVerified(release, asset, sums, join(path, "tampered"))).rejects.toThrow("checksum mismatch");
});

/** An installed daemon and a release server that breaks the connection in the middle of the archive. */
async function interrupted(changed?: (bytes: Uint8Array) => Uint8Array) {
  const path = await fixture();
  const daemon = join(path, "helmd-installed");
  const archive = join(path, "helmd.tar.gz");
  await Promise.all([writeFile(daemon, "previous binary"), writeFile(join(path, "helmd"), "updated binary")]);
  expect(spawnSync("tar", ["-czf", archive, "-C", path, "helmd"]).status).toBe(0);
  const bytes = await readFile(archive);
  const middle = Math.floor(bytes.length * 0.9);
  const server = flakyServer(bytes, [{ upTo: middle, then: "cut" }]);
  if (changed) server.afterFirst = { file: changed(bytes) };
  const client = new ReleaseClient("0.1.0", { limits: { silenceMs: 60_000, maxMs: 60_000, retryMs: 0 }, fetch: async (url, init) => {
    if (String(url).endsWith("/latest")) return response();
    const range = new Headers(init?.headers).get("range");
    return server.request(range ? { range } : {}, init!.signal!);
  } });
  const installer = new UpdateInstaller(client, { platform: "linux", arch: "x64", home: path, execPath: daemon });
  const release = await client.release(REPO);
  const asset = daemonAsset(release, installer.platform)!;
  const progress: (number | undefined)[] = [];
  return {
    middle, server, progress, installed: () => readFile(daemon, "utf8"),
    install: () => installer.installDaemon(release, asset, new Map([[asset.name, digest(bytes)]]), (_phase, _detail, percent) => { progress.push(percent); }),
  };
}

test("a pod update cut at 90% continues and installs the verified archive", async () => {
  const { server, middle, progress, install, installed } = await interrupted();
  await install();
  expect(await installed()).toBe("updated binary");
  expect(server.ranges).toEqual([undefined, `bytes=${middle}-`]);
  const shown = progress.filter((percent) => percent !== undefined);
  expect(shown).toEqual([...shown].sort((a, b) => a - b));
  expect(shown.at(-1)).toBe(100);
});

test("a release that changes during the download is never installed", async () => {
  // Same length and tag: only the checksum can tell.
  const same = await interrupted((bytes) => new Uint8Array(bytes.length));
  await expect(same.install()).rejects.toThrow("checksum mismatch");
  expect(await same.installed()).toBe("previous binary");
  const longer = await interrupted((bytes) => new Uint8Array(bytes.length + 500));
  await expect(longer.install()).rejects.toThrow("changed during the download");
  expect(await longer.installed()).toBe("previous binary");
});

test("rejects a mismatched download URL and releases with no checksum file", async () => {
  const insecure = { ...returnedAssets[0]!, browser_download_url: "https://github.example/checksums" };
  const bad = new ReleaseClient("0.1.0", { fetch: async () => Response.json({ tag_name: tag, assets: [insecure] }) });
  await expect(bad.release(REPO)).rejects.toThrow("Unexpected GitHub download URL");
  const empty = new ReleaseClient("0.1.0", { fetch: async () => Response.json({ tag_name: tag, assets: [] }) });
  await expect(empty.checksums(await empty.release(REPO))).rejects.toThrow(CHECKSUM_NAME);
});

test("never touches Bun, and only atomically replaces the daemon with a verified archive member", async () => {
  const path = await fixture();
  const bun = join(path, "bun");
  const daemon = join(path, "helmd-installed");
  const staged = join(path, "helmd");
  const archive = join(path, "helmd.tar.gz");
  await Promise.all([writeFile(bun, "Bun"), writeFile(daemon, "previous binary"), writeFile(staged, "updated binary")]);
  expect(spawnSync("tar", ["-czf", archive, "-C", path, "helmd"]).status).toBe(0);
  const bytes = await readFile(archive);
  const client = new ReleaseClient("0.1.0", { fetch: async (url) => String(url).endsWith("/latest") ? response() : new Response(bytes) });
  const source = new UpdateInstaller(client, { platform: "linux", arch: "x64", home: path, execPath: bun });
  expect(() => source.daemonTarget()).toThrow("Running helmd from source");
  const installer = new UpdateInstaller(client, { platform: "linux", arch: "x64", home: path, execPath: daemon });
  const release = await client.release(REPO);
  const asset = daemonAsset(release, installer.platform)!;
  await expect(installer.installDaemon(release, asset, new Map([[asset.name, "0".repeat(64)]]), () => {})).rejects.toThrow("checksum mismatch");
  expect(await readFile(daemon, "utf8")).toBe("previous binary");
  const restart = await installer.installDaemon(release, asset, new Map([[asset.name, digest(bytes)]]), () => {});
  expect(restart).toBeFunction();
  expect(await readFile(daemon, "utf8")).toBe("updated binary");
  expect(await readFile(bun, "utf8")).toBe("Bun");
});

test("falls back to GitHub web redirect + SHA256SUMS.txt when the API is rate-limited (HTTP 403)", async () => {
  const sumsText = assetNames
    .filter((name) => name !== CHECKSUM_NAME)
    .map((name) => `${digest(name)}  ${name}`)
    .join("\n");
  const client = new ReleaseClient("0.1.0", {
    fetch: async (url) => {
      const s = String(url);
      if (s.startsWith("https://api.github.com/")) return new Response("API rate limit exceeded", { status: 403 });
      if (s === `https://github.com/${REPO}/releases/latest`) {
        return new Response(null, { status: 302, headers: { location: `https://github.com/${REPO}/releases/tag/${tag}` } });
      }
      if (s === `https://github.com/${REPO}/releases/download/${tag}/${CHECKSUM_NAME}`) {
        return new Response(sumsText);
      }
      return new Response("not found", { status: 404 });
    },
  });
  const release = await client.release(REPO);
  expect(release.tag).toBe(tag);
  expect(release.version).toBe("0.1.4");
  expect(daemonAsset(release, "linux-x64")?.url).toBe(`https://github.com/${REPO}/releases/download/${tag}/helmd-0.1.4-linux-x64.tar.gz`);
  expect(desktopAsset(release, "darwin-arm64", "app")?.name).toBe("Helm_0.1.4_aarch64.dmg");
  expect(release.assets.get(CHECKSUM_NAME)?.url).toBe(`https://github.com/${REPO}/releases/download/${tag}/${CHECKSUM_NAME}`);
});
