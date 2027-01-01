import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { DictationService } from "../dictation/service";
import { ClipsService } from "../clips/service";
import { limitBody } from "../util/body-limit";
import { silentLogger } from "../util/log";
import { readMultipart } from "../util/multipart";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const MB = 1024 * 1024;
let t: TestDaemon;
let uploads: string;
beforeAll(async () => {
  t = await startDaemon();
  uploads = join(t.daemon.clips.rootDir, ".uploads");
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-clips-"));
  dirs.push(dir);
  return dir;
}

const leftovers = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
const B = "----helm-test";
const part = (name: string, body: string | Uint8Array, type?: string) => Buffer.concat([
  Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="${name}"${type ? `; filename="${name}"\r\nContent-Type: ${type}` : ""}\r\n\r\n`),
  Buffer.from(body as Uint8Array), Buffer.from("\r\n"),
]);
const END = Buffer.from(`--${B}--\r\n`);
const clipBody = (video: Uint8Array) => Buffer.concat([part("meta", JSON.stringify({ title: "Long", durationMs: 1000 })), part("video", video, "video/webm"), END]);
const clipRequest = (body: ConstructorParameters<typeof Response>[0], headers: Record<string, string> = {}) =>
  new Request("http://pod/api/clips/upload", { method: "POST", body, headers: { "content-type": `multipart/form-data; boundary=${B}`, ...headers } });

function service(opts: Partial<ConstructorParameters<typeof ClipsService>[0]> = {}) {
  const dataDir = opts.dataDir ?? tempDir();
  return new ClipsService({ dictation: {} as DictationService, logger: silentLogger, dataDir, ...opts });
}

/** Send only a request's head, and return the status line that comes back. */
function headOnly(url: string, method: string, path: string, headers: string): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}\r\n\r\n`));
    socket.on("data", (d) => { resolve(d.toString().split("\r\n")[0]!); socket.destroy(); });
    socket.on("error", reject);
    socket.setTimeout(4000, () => { socket.destroy(); reject(new Error(`${path}: no answer before the body`)); });
  });
}

describe("multipart reader", () => {
  test("gives the same parts however the body is cut into chunks", async () => {
    // Data that keeps starting to look like the boundary.
    const tricky = Buffer.from(`\r\n--${B.slice(0, 6)}\r\n\r\n--${B.slice(0, -1)}X\r\n-\r`);
    const body = Buffer.concat([part("meta", "{}"), part("video", tricky, "video/webm;codecs=vp9"), part("audio", ""), END]);
    for (const size of [1, 2, 3, 7, 19, 64, body.length]) {
      const seen = new Map<string, { data: Buffer; type?: string }>();
      await readMultipart((async function* () {
        for (let i = 0; i < body.length; i += size) yield body.subarray(i, i + size);
      })(), `multipart/form-data; boundary="${B}"`, async (p, data) => {
        seen.set(p.name, { data: Buffer.concat([seen.get(p.name)?.data ?? Buffer.alloc(0), data]), type: p.contentType });
      });
      expect([...seen.keys()]).toEqual(["meta", "video", "audio"]);
      expect(seen.get("video")!.data.equals(tricky)).toBe(true);
      expect(seen.get("video")!.type).toBe("video/webm;codecs=vp9");
      expect(seen.get("audio")!.data).toHaveLength(0);
    }
  });

  test("refuses bodies that are cut short, not multipart, or all header", async () => {
    const read = (body: Buffer, type = `multipart/form-data; boundary=${B}`) => readMultipart((async function* () { yield body; })(), type, async () => {});
    await expect(read(clipBody(Buffer.alloc(50)).subarray(0, -10))).rejects.toThrow("before it was complete");
    await expect(read(Buffer.from("{}"), "application/json")).rejects.toThrow("multipart/form-data");
    await expect(read(Buffer.from(`--${B}\r\n${"x".repeat(20_000)}`))).rejects.toThrow("too long");
  });
});

describe("clip uploads", () => {
  // The padding part is ignored by the pod, so the body is large without needing the disk space.
  for (const framing of ["declared", "chunked"] as const) {
    test(`accepts a ${framing} upload over Bun's 128 MB default`, async () => {
      const video = Buffer.from("the video");
      const piece = Buffer.alloc(MB, 7);
      const pieces = 130;
      const open = part("padding", "").subarray(0, -2);
      const rest = Buffer.concat([Buffer.from("\r\n"), clipBody(video)]);
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(`${t.url}/api/clips/upload`, {
          method: "POST",
          headers: { "content-type": `multipart/form-data; boundary=${B}`, ...(framing === "declared" && { "content-length": open.length + pieces * MB + rest.length }) },
        }, (res) => { res.resume(); resolve(res.statusCode!); });
        req.on("error", reject);
        void (async () => {
          req.write(open);
          for (let i = 0; i < pieces; i++) if (!req.write(piece)) await new Promise((r) => req.once("drain", r));
          req.end(rest);
        })();
      });
      expect(status).toBe(201);
      const clip = t.daemon.clips.list()[0]!;
      expect(clip).toMatchObject({ title: "Long", sizeBytes: video.length, hasAudio: false });
      expect(readFileSync(t.daemon.clips.videoFilePath(clip.id).path).equals(video)).toBe(true);
      expect(leftovers(uploads)).toEqual([]);
    }, 30_000);
  }

  test("a connection dropped halfway leaves no clip and no file", async () => {
    const before = t.daemon.clips.list().length;
    const { hostname, port } = new URL(t.url);
    const socket = connect(Number(port), hostname);
    socket.on("error", () => {});
    socket.write(`POST /api/clips/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: multipart/form-data; boundary=${B}\r\nContent-Length: ${5 * MB}\r\n\r\n`);
    socket.write(clipBody(Buffer.alloc(MB)).subarray(0, -40));
    await until(() => leftovers(uploads).length === 1);
    socket.destroy();
    await until(() => leftovers(uploads).length === 0);
    expect(t.daemon.clips.list()).toHaveLength(before);
  });

  test("an upload that goes silent is given up, a slow one is not", async () => {
    const body = clipBody(Buffer.alloc(100, 1));
    const slow = (pieces: number) => new ReadableStream<Uint8Array>({
      async start(c) {
        for (let i = 0; i < pieces; i++) {
          await Bun.sleep(100);
          c.enqueue(body.subarray(Math.floor(i * body.length / pieces), Math.floor((i + 1) * body.length / pieces)));
        }
        c.close();
      },
    });
    const clips = service({ uploadStallMs: 1000 });
    // 1.5 s in total, longer than the limit, but never silent for that long.
    expect((await clips.receiveUpload(clipRequest(slow(15)))).sizeBytes).toBe(100);
    const silent = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(body.subarray(0, 60)) });
    await expect(clips.receiveUpload(clipRequest(silent))).rejects.toMatchObject({ status: 408 });
    expect(leftovers(join(clips.rootDir, ".uploads"))).toEqual([]);
    expect(clips.list()).toHaveLength(1);
  });

  test("refuses clips over the maximum, declared or not, and says so", async () => {
    const clips = service({ maxUploadBytes: 2 * MB });
    const body = clipBody(Buffer.alloc(3 * MB));
    const declared = clipRequest("", { "content-length": String(3 * MB) });
    await expect(clips.receiveUpload(declared)).rejects.toMatchObject({ status: 413, message: "This clip is too large (3 MB): a pod accepts up to 2 MB." });
    await expect(clips.receiveUpload(clipRequest(new Blob([body]).stream()))).rejects.toMatchObject({ status: 413 });
    expect(leftovers(join(clips.rootDir, ".uploads"))).toEqual([]);
    expect(clips.list()).toEqual([]);
  });

  test("keeps space free for the pod, before and during an upload", async () => {
    const full = service({ freeBytes: () => 300 * MB });
    await expect(full.receiveUpload(clipRequest("", { "content-length": String(50 * MB) }))).rejects.toMatchObject({ status: 507, message: expect.stringContaining("300 MB free") });

    let free = 1000 * MB;
    const filling = service({ freeBytes: () => (free -= 700 * MB) });
    await expect(filling.receiveUpload(clipRequest(new Blob([clipBody(Buffer.alloc(33 * MB))]).stream()))).rejects.toMatchObject({ status: 507 });
    expect(leftovers(join(filling.rootDir, ".uploads"))).toEqual([]);
  });

  test("removes what a crash left behind at the next start, and keeps finished clips", async () => {
    const dataDir = tempDir();
    const clip = await service({ dataDir }).receiveUpload(clipRequest(clipBody(Buffer.from("done"))));
    const stale = join(dataDir, "clips", ".uploads", "stale");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "video"), "half");
    const restarted = service({ dataDir });
    expect(existsSync(stale)).toBe(false);
    expect(restarted.list().map((c) => c.id)).toEqual([clip.id]);
  });

  test("bad uploads leave nothing behind", async () => {
    const clips = service();
    await expect(clips.receiveUpload(clipRequest(Buffer.concat([part("meta", "{}"), END])))).rejects.toMatchObject({ status: 400 });
    await expect(clips.receiveUpload(clipRequest(Buffer.concat([part("meta", "not json"), part("video", "v", "video/webm"), END])))).rejects.toThrow();
    expect(leftovers(join(clips.rootDir, ".uploads"))).toEqual([]);
    expect(clips.list()).toEqual([]);
  });
});

describe("every other route keeps a body limit", () => {
  test("a large declared body is refused on every route, before it is sent", async () => {
    const app = (t.daemon as unknown as { app: Hono }).app;
    const routes = [...new Map(app.routes
      .filter((r) => ["POST", "PUT", "PATCH", "DELETE", "ALL"].includes(r.method) && !r.path.includes("*"))
      .map((r) => [r.path, r.method === "ALL" ? "POST" : r.method])).entries()];
    expect(routes.map(([path]) => path)).toEqual(expect.arrayContaining(["/api/rpc", "/mcp", "/api/webhooks/slack", "/api/webhooks/github", "/api/mesh/ops", "/api/attachments/upload"]));
    for (const [path, method] of routes) {
      if (path === "/api/clips/upload" || path === "/api/files/content") continue; // streamed to disk
      expect([path, await headOnly(t.url, method, path.replace(/:\w+/g, "x"), `Content-Length: ${129 * MB}`)]).toEqual([path, "HTTP/1.1 413 Payload Too Large"]);
    }
    expect(await headOnly(t.url, "POST", "/api/webhooks/slack", `Content-Length: ${33 * MB}`)).toContain("413");
    // Cloud folder files: up to 2 GB, and from nobody but the owner.
    expect(await headOnly(t.url, "PUT", "/api/files/content?path=a.bin", `Content-Length: ${2049 * MB}`)).toContain("413");
    expect(await headOnly(t.url, "PUT", "/api/files/content?path=a.bin", `Origin: https://evil.example\r\nContent-Length: ${1500 * MB}`)).toContain("401");
  });

  test("an unauthenticated caller cannot start a clip upload", async () => {
    // A page from another origin is not the owner, even on this machine.
    const status = await headOnly(t.url, "POST", "/api/clips/upload", `Origin: https://evil.example\r\nContent-Type: multipart/form-data; boundary=${B}\r\nContent-Length: ${1500 * MB}`);
    expect(status).toContain("401");
    expect(leftovers(uploads)).toEqual([]);
  });

  test("a webhook body without a declared length stops being read at the limit", async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= 200 * MB) return c.close();
        sent += MB;
        c.enqueue(new Uint8Array(MB));
      },
    });
    const res = await fetch(`${t.url}/api/webhooks/unknown`, { method: "POST", body, duplex: "half" } as RequestInit).catch(() => undefined);
    if (res) expect(res.status).toBe(413);
    expect(sent).toBeLessThan(100 * MB);
  }, 20_000);

  test("undeclared bodies: under the limit arrive whole, over it get 413 however the route answers", async () => {
    const app = new Hono();
    app.use("*", limitBody(() => 1000));
    app.onError((_error, c) => c.text("failed", 500));
    app.post("/echo", async (c) => c.json({ body: await c.req.text(), header: c.req.header("x-a") }));
    app.post("/swallows", async (c) => c.text(await c.req.text().catch(() => "swallowed")));
    const send = (path: string, size: number) => app.request(path, { method: "POST", headers: { "x-a": "1" }, body: new Blob(["x".repeat(size)]).stream(), duplex: "half" } as RequestInit);
    const ok = await send("/echo", 1000);
    expect(await ok.json()).toEqual({ body: "x".repeat(1000), header: "1" });
    for (const path of ["/echo", "/swallows"]) expect((await send(path, 1001)).status).toBe(413);
  });
});
