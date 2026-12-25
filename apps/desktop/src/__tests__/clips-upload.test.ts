import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installMockElectron } from "./mock-electron";

installMockElectron();
// Imported after the shared `electron` mock is installed (static imports would load the real module first).
const { ClipsManager } = await import("../../electron/clips");

const MIME = "video/webm;codecs=vp9,opus";
const STILL_UPLOADING = "This clip is still uploading. Delete it after the upload finishes.";

interface Part { name: string; type: string; bytes: Buffer }
type Upload = Record<string, Part | string>;

/** Deterministic bytes that differ along the file, so a wrong slice or order shows up. */
const pattern = (size: number, seed: number) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8) + seed) & 0xff));

let dir: string;
let manager: InstanceType<typeof ClipsManager>;
let server: ReturnType<typeof Bun.serve>;
let origin: string;
let uploads: Upload[];
let respond: () => Response | Promise<Response>;

const ok = () => Response.json({ clip: { id: "clp_test" } }, { status: 201 });

/** Hold the server's answer: `arrived` resolves once the request is in, `release` lets it finish. */
function holdResponse(answer: () => Response = ok) {
  const arrived = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  respond = async () => { arrived.resolve(); await gate.promise; return answer(); };
  return { arrived: arrived.promise, release: () => gate.resolve() };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "helm-clips-upload-"));
  manager = new ClipsManager(dir, () => undefined);
  uploads = [];
  respond = ok;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = Buffer.from(await req.arrayBuffer());
      // Bun's form parser drops type parameters (`;codecs=…`), so read each part's type off the wire.
      const wireType = (name: string) => new RegExp(`name="${name}"; filename="[^"]*"\\r\\nContent-Type: ([^\\r]*)`, "i").exec(body.toString("latin1"))?.[1] ?? "";
      const form = await new Response(body, { headers: { "content-type": req.headers.get("content-type")! } }).formData();
      const upload: Upload = {};
      for (const [key, value] of form.entries() as Iterable<[string, string | File]>) {
        upload[key] = typeof value === "string" ? value : { name: value.name, type: wireType(key), bytes: Buffer.from(await value.arrayBuffer()) };
      }
      uploads.push(upload);
      return respond();
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  manager.dispose();
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const video = pattern(300_000, 7);
const pcm = pattern(64_000, 3);

function record(id: string) {
  manager.startSpool({ id, title: "Synthetic clip", mimeType: MIME, hasAudio: true });
  manager.appendChunk({ id, videoBase64: video.toString("base64"), audioPcmBase64: pcm.toString("base64"), durationMs: 2000 });
}
function saveSpool(id = "spool_test") {
  record(id);
  manager.finishSpool({ id, durationMs: 2000, width: 640, height: 360 });
  return id;
}
const upload = (id: string) => manager.uploadSpoolToPod({ id, origin });
const spoolPath = (id: string, file = "") => join(manager.spoolsDir, id, file);

describe("clip upload from disk", () => {
  test("sends the same names, types and bytes", async () => {
    const id = saveSpool();
    expect(await upload(id)).toEqual({ clip: { id: "clp_test" } });

    const [got] = uploads;
    const sentVideo = got!.video as Part;
    const sentAudio = got!.audio as Part;
    expect({ name: sentVideo.name, type: sentVideo.type }).toEqual({ name: "video.webm", type: MIME });
    expect(sentVideo.bytes.equals(video)).toBe(true);
    expect({ name: sentAudio.name, type: sentAudio.type }).toEqual({ name: "audio.wav", type: "audio/wav" });
    expect(sentAudio.bytes.subarray(0, 4).toString()).toBe("RIFF");
    expect(sentAudio.bytes.subarray(44).equals(pcm)).toBe(true);
    expect(JSON.parse(got!.meta as string)).toMatchObject({ title: "Synthetic clip", mimeType: MIME, durationMs: 2000 });
    expect(manager.listSpools()[0]).toMatchObject({ status: "uploaded", clipId: "clp_test" });
  });

  test("refuses to delete a clip while it uploads, then allows it", async () => {
    const id = saveSpool();
    const other = saveSpool("spool_other");
    const held = holdResponse();
    const running = upload(id);
    expect(() => manager.deleteSpool(id)).toThrow(STILL_UPLOADING); // from the first moment, before the request is out
    await held.arrived;
    expect(() => manager.deleteSpool(id)).toThrow(STILL_UPLOADING);
    expect(existsSync(spoolPath(id, "raw.webm"))).toBe(true);
    expect(manager.deleteSpool(other)).toBe(true); // only the uploading clip is held
    held.release();
    await running;
    expect(manager.deleteSpool(id)).toBe(true);
    expect(existsSync(spoolPath(id))).toBe(false);
  });

  test("keeps the hold until the last of two uploads of one clip ends", async () => {
    const id = saveSpool();
    const first = holdResponse();
    const a = upload(id);
    await first.arrived;
    const second = holdResponse();
    const b = upload(id);
    await second.arrived;
    first.release();
    await a;
    expect(() => manager.deleteSpool(id)).toThrow(STILL_UPLOADING);
    second.release();
    await b;
    expect(manager.deleteSpool(id)).toBe(true);
  });

  test("allows deletion after the server rejects the upload", async () => {
    const id = saveSpool();
    respond = () => new Response("disk full", { status: 500 });
    await expect(upload(id)).rejects.toThrow("Pod upload failed (500): disk full");
    expect(manager.deleteSpool(id)).toBe(true);
  });

  test("allows deletion after the connection drops mid-upload", async () => {
    const id = saveSpool();
    const held = holdResponse();
    const failed = upload(id).then(() => undefined, (error: unknown) => error);
    await held.arrived;
    expect(() => manager.deleteSpool(id)).toThrow(STILL_UPLOADING);
    await server.stop(true);
    expect(await failed).toBeInstanceOf(Error);
    held.release();
    expect(manager.deleteSpool(id)).toBe(true);
  });

  test("a retry reopens the file and sends it all again", async () => {
    const id = saveSpool();
    respond = () => new Response("try later", { status: 503 });
    await expect(upload(id)).rejects.toThrow("503");
    // Same bytes, new file: a handle kept from the first attempt would be stale.
    const path = spoolPath(id, "raw.webm");
    await Bun.write(`${path}.new`, video);
    renameSync(`${path}.new`, path);
    respond = ok;
    await upload(id);
    expect(uploads).toHaveLength(2);
    expect((uploads[1]!.video as Part).bytes.equals(video)).toBe(true);
    expect((uploads[1]!.audio as Part).bytes.subarray(44).equals(pcm)).toBe(true);
  });

  test("a missing file or clip fails as before and holds nothing", async () => {
    const id = saveSpool();
    rmSync(spoolPath(id, "raw.webm"));
    await expect(upload(id)).rejects.toThrow("Recorded video file is empty");
    expect(manager.deleteSpool(id)).toBe(true);
    await expect(upload(id)).rejects.toThrow(`Clip spool not found: ${id}`);
    expect(uploads).toHaveLength(0);
  });

  test("a clip still being recorded uploads what is on disk and keeps recording", async () => {
    const id = "spool_live";
    record(id);
    const held = holdResponse();
    const running = upload(id);
    manager.appendChunk({ id, videoBase64: video.toString("base64") }); // before the request reads the file
    await held.arrived;
    held.release();
    await running;
    expect((uploads[0]!.video as Part).bytes.equals(video)).toBe(true);
    manager.finishSpool({ id, durationMs: 4000 });
    await upload(id);
    expect((uploads[1]!.video as Part).bytes.equals(Buffer.concat([video, video]))).toBe(true);
  });

  test("finishing another recording does not prune a clip that is uploading", async () => {
    const id = saveSpool("spool_0");
    await upload(id);
    for (let i = 1; i <= 30; i++) manager.markSpool({ id: saveSpool(`spool_${i}`), status: "uploaded" });
    const oldest = manager.listSpools().at(-1)!.id;
    const held = holdResponse();
    const running = upload(oldest);
    await held.arrived;
    saveSpool("spool_new"); // over the limit of 30 uploaded clips: prunes the oldest
    expect(existsSync(spoolPath(oldest))).toBe(true);
    held.release();
    await running;
    saveSpool("spool_newer");
    expect(existsSync(spoolPath(oldest))).toBe(false);
  });
});
