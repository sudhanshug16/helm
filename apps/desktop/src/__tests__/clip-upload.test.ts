import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CLIP_UPLOAD_BYTES } from "@helm/protocol";
import type { ClipsManager } from "../../electron/clips";
import { installMockElectron } from "./mock-electron";

const dir = mkdtempSync(join(tmpdir(), "helm-clip-spools-"));
let clips: ClipsManager;
/** Where helmd is, for the next upload. */
let helmd = "";
beforeAll(async () => {
  installMockElectron();
  const { ClipsManager } = await import("../../electron/clips");
  clips = new ClipsManager(dir, { page: () => undefined, get origin() { return helmd; }, token: () => "owner-token", openPanel: () => {} });
});
afterAll(() => {
  clips.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function record(id: string, video: Uint8Array, pcm: Uint8Array): void {
  clips.startSpool({ id, title: id, mimeType: "video/webm", hasAudio: true });
  clips.appendChunk({ id, videoBase64: Buffer.from(video).toString("base64"), audioPcmBase64: Buffer.from(pcm).toString("base64") });
  clips.finishSpool({ id, durationMs: 1000 });
}

async function against(answer: (req: Request) => Response | Promise<Response>, run: (origin: string) => Promise<void>): Promise<void> {
  const pod = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  try {
    await run(`http://127.0.0.1:${pod.port}`);
  } finally {
    await pod.stop(true);
  }
}
const upload = (id: string, origin: string) => { helmd = origin; return clips.uploadSpool(id); };
const status = (id: string) => clips.listSpools().find((s) => s.id === id)?.status;

describe("uploading a recorded clip to the pod", () => {
  test("sends the exact video and a valid WAV, and marks the local copy uploaded only then", async () => {
    const video = Uint8Array.from({ length: 5000 }, (_, i) => i % 251);
    // More than one copy step of audio.
    const pcm = Uint8Array.from({ length: 1024 * 1024 + 10 }, (_, i) => i % 249);
    record("good", video, pcm);
    await against(async (req) => {
      expect(status("good")).toBe("saved");
      expect(req.headers.get("authorization")).toBe("Bearer owner-token");
      const form = await req.formData();
      expect(JSON.parse(String(form.get("meta")))).toMatchObject({ id: clips.listSpools().find((s) => s.id === "good")!.clipId, title: "good", durationMs: 1000, mimeType: "video/webm" });
      expect(Buffer.from(await (form.get("video") as Blob).arrayBuffer()).equals(Buffer.from(video))).toBe(true);
      const wav = Buffer.from(await (form.get("audio") as Blob).arrayBuffer());
      expect([wav.toString("latin1", 0, 4), wav.readUInt32LE(4), wav.readUInt32LE(24), wav.readUInt32LE(40)]).toEqual(["RIFF", 36 + pcm.length, 16000, pcm.length]);
      expect(wav.subarray(44).equals(Buffer.from(pcm))).toBe(true);
      return Response.json({ clip: { id: "clp_x" } }, { status: 201 });
    }, async (origin) => { await upload("good", origin); });
    expect(status("good")).toBe("uploaded");
  });

  test("what the small Mac app recorded and could not send goes from here after a change back, and what was discarded there doesn't", async () => {
    for (const [id, state] of [["small", "error"], ["thrown", "discarded"]] as const) {
      mkdirSync(join(clips.spoolsDir, id), { recursive: true });
      writeFileSync(join(clips.spoolsDir, id, "raw.mp4"), "an MP4");
      writeFileSync(join(clips.spoolsDir, id, "meta.json"), JSON.stringify({ id, title: "Small", createdAt: "2026-12-30T10:00:00Z", durationMs: 900, mimeType: "video/mp4", bytes: 6, status: state, hasCamera: false, clipId: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA" }));
    }
    expect([status("small"), status("thrown")]).toEqual(["error", undefined]);
    let got: unknown[] = [];
    await against(async (req) => {
      const form = await req.formData(), video = form.get("video") as File;
      got = [video.name, video.type, await video.text(), JSON.parse(String(form.get("meta"))).id];
      return Response.json({ clip: {} }, { status: 201 });
    }, async (origin) => { await upload("small", origin); });
    expect(got).toEqual(["video.mp4", "video/mp4", "an MP4", "clp_01JAAAAAAAAAAAAAAAAAAAAAAA"]);
    expect(status("small")).toBe("uploaded");
  });

  test("asked twice, as by a page that crashed in between, it is sent once, and always under the same id", async () => {
    record("twice", new Uint8Array(100), new Uint8Array(0));
    const ids: unknown[] = [];
    await against(async (req) => {
      ids.push(JSON.parse(String((await req.formData()).get("meta"))).id);
      await Bun.sleep(30);
      return ids.length === 1 ? new Response("", { status: 500 }) : Response.json({ clip: { id: ids[1] } }, { status: 201 });
    }, async (origin) => {
      const both = await Promise.allSettled([upload("twice", origin), upload("twice", origin)]);
      expect([both.map((one) => one.status), ids.length]).toEqual([["rejected", "rejected"], 1]);
      await upload("twice", origin);
    });
    expect(ids[0]).toMatch(/^clp_/);
    expect(ids[1]).toBe(ids[0]);
  });

  test("a refused upload explains itself and keeps the local copy", async () => {
    record("refused", new Uint8Array(100), new Uint8Array(0));
    // Bun's own answer, from a pod that does not stream uploads yet.
    await against(() => new Response("", { status: 413 }), async (origin) => {
      await expect(upload("refused", origin)).rejects.toThrow("Update the pod, then retry");
    });
    await against(() => Response.json({ error: "This pod's disk is almost full" }, { status: 507 }), async (origin) => {
      await expect(upload("refused", origin)).rejects.toThrow("Pod upload failed (507): This pod's disk is almost full");
    });
    expect(status("refused")).toBe("saved");
    expect(existsSync(join(clips.spoolsDir, "refused", "raw.webm"))).toBe(true);
  });

  test("a clip no pod can take is refused before anything is sent", async () => {
    record("huge", new Uint8Array(100), new Uint8Array(0));
    truncateSync(join(clips.spoolsDir, "huge", "raw.webm"), MAX_CLIP_UPLOAD_BYTES + 1); // sparse: takes no disk space
    let requests = 0;
    await against(() => { requests++; return new Response(); }, async (origin) => {
      await expect(upload("huge", origin)).rejects.toThrow("too large for a pod (2049 MB, the most is 2048 MB)");
    });
    expect(requests).toBe(0);
    expect(status("huge")).toBe("saved");
  });

  test("a refusal of a large clip is read before the clip is sent", async () => {
    record("large", new Uint8Array(100), new Uint8Array(0));
    truncateSync(join(clips.spoolsDir, "large", "raw.webm"), 300 * 1024 * 1024);
    let received = 0;
    const pod = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (d) => {
        if (!received) socket.write("HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        received += d.length;
      });
    });
    await new Promise<void>((resolve) => pod.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = pod.address() as AddressInfo;
      await expect(upload("large", `http://127.0.0.1:${port}`)).rejects.toThrow("this clip is 300 MB");
      expect(received).toBeLessThan(64 * 1024);
    } finally {
      pod.close();
    }
  });

  test("a connection lost midway fails the upload and keeps the local copy", async () => {
    record("cut", new Uint8Array(100), new Uint8Array(0));
    truncateSync(join(clips.spoolsDir, "cut", "raw.webm"), 20 * 1024 * 1024);
    const pod = createServer((socket) => { socket.on("error", () => {}); socket.once("data", () => socket.destroy()); });
    await new Promise<void>((resolve) => pod.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = pod.address() as AddressInfo;
      await expect(upload("cut", `http://127.0.0.1:${port}`)).rejects.toThrow();
      expect(status("cut")).toBe("saved");
    } finally {
      pod.close();
    }
  });
});
