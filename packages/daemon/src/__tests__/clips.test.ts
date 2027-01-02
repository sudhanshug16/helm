import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClipsService, summarizeTranscriptHeuristically } from "../clips/service";
import { cleanupDirs, OWNER_TOKEN, startDaemon } from "./helpers";

afterAll(cleanupDirs);

describe("Helm Clips (local-first Loom) daemon service & HTTP watch page", () => {
  test("uploads clip, streams video with HTTP 206 Range support, serves watch page, updates trim, summarizes, and exposes MCP tools", async () => {
    const { daemon, rpc, url: base } = await startDaemon();
    try {
      const fakeVideo = new Uint8Array(64).map((_, i) => i + 1);
      const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const fakeWav = new Uint8Array(60).fill(0);

      const form = new FormData();
      form.set("meta", JSON.stringify({
        title: "Slack Huddle Bug Walkthrough",
        durationMs: 42_000,
        width: 1280,
        height: 720,
        mimeType: "video/webm",
        hasCamera: true,
        sourceName: "Entire Screen",
      }));
      form.set("video", new Blob([fakeVideo], { type: "video/webm" }), "video.webm");
      form.set("audio", new Blob([fakeWav], { type: "audio/wav" }), "audio.wav");
      form.set("thumb", new Blob([fakePng], { type: "image/png" }), "thumb.png");

      const auth = { authorization: `Bearer ${OWNER_TOKEN}` };
      const uploadRes = await fetch(`${base}/api/clips/upload`, { method: "POST", headers: auth, body: form });
      expect(uploadRes.status).toBe(201);
      const { clip } = (await uploadRes.json()) as { clip: { id: string; title: string; watchPath: string; sharePath: string; videoPath: string; thumbPath: string; hasAudio: boolean; hasCamera: boolean } };
      expect(clip.id).toMatch(/^clp_/);
      expect(clip.title).toBe("Slack Huddle Bug Walkthrough");
      expect(clip.hasAudio).toBe(true);
      expect(clip.hasCamera).toBe(true);
      expect(clip.watchPath).toBe(`/clips/${clip.id}`);
      expect(clip.sharePath).toContain(`/clips/${clip.id}?share=`);

      const rangeRes = await fetch(`${base}${clip.videoPath}`, { headers: { ...auth, Range: "bytes=0-15" } });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 0-15/64");
      const slice = new Uint8Array(await rangeRes.arrayBuffer());
      expect(slice.byteLength).toBe(16);
      expect(slice[0]).toBe(1);
      expect(slice[15]).toBe(16);

      const thumbRes = await fetch(`${base}${clip.thumbPath}`, { headers: auth });
      expect(thumbRes.status).toBe(200);
      expect(thumbRes.headers.get("content-type")).toContain("image/png");

      const watchRes = await fetch(`${base}${clip.watchPath}`, { headers: auth });
      expect(watchRes.status).toBe(200);
      const html = await watchRes.text();
      expect(html).toContain("Slack Huddle Bug Walkthrough");
      expect(html).toContain('data-rate="1.5"');
      expect(html).toContain('data-rate="2"');

      // Shared clip link works by its own per-clip secret without the owner token.
      const sharedWatch = await fetch(`${base}${clip.sharePath}`);
      expect(sharedWatch.status).toBe(200);
      expect(await sharedWatch.text()).toContain("Slack Huddle Bug Walkthrough");

      const updated = await rpc("clips.update", {
        id: clip.id,
        trimStartMs: 2500,
        trimEndMs: 38000,
        transcript: "Hey team, Slack Huddles kept looping the permission prompt. We need to persist site decisions and check macOS status first. Let's ship Settings Permissions today.",
      });
      expect(updated.clip.trimStartMs).toBe(2500);
      expect(updated.clip.trimEndMs).toBe(38000);
      expect(updated.clip.transcriptStatus).toBe("ready");

      const summarized = await rpc("clips.summarize", { id: clip.id });
      expect(summarized.clip.summary).toContain("Slack Huddles");
      expect(summarized.clip.actionItems.length).toBeGreaterThan(0);

      const listed = await rpc("clips.list");
      expect(listed.clips).toHaveLength(1);
      expect(listed.clips[0].id).toBe(clip.id);

      const toolNames = daemon.tools.list().map((t) => t.name);
      expect(toolNames).toContain("helm_clips_list");
      expect(toolNames).toContain("helm_clips_get");
      expect(toolNames).toContain("helm_clips_transcribe");
      expect(toolNames).toContain("helm_clips_summarize");

      const deleted = await rpc("clips.delete", { id: clip.id });
      expect(deleted.deleted).toBe(true);
      expect((await rpc("clips.list")).clips).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });

  test("summarizeTranscriptHeuristically extracts title, summary, and action items", () => {
    const out = summarizeTranscriptHeuristically(
      "We saw an issue with the onboarding checkout flow. We need to fix the webhook retry timer before Friday. Let's also update the docs for support.",
      "Clip Dec 10",
    );
    expect(out.title).toContain("onboarding checkout flow");
    expect(out.summary.length).toBeGreaterThan(20);
    expect(out.actionItems).toHaveLength(2);
  });
});

test("what a stopped helmd was doing to a clip is over at the next start, so the page offers another try", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-clips-cut-")), dir = join(dataDir, "clips", "clp_01JAAAAAAAAAAAAAAAAAAAAAAA");
  mkdirSync(dir, { recursive: true });
  const now = "2026-12-11T10:00:00.000Z";
  writeFileSync(join(dir, "meta.json"), JSON.stringify({
    id: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA", title: "Demo", createdAt: now, updatedAt: now, durationMs: 1, mimeType: "video/webm", sizeBytes: 1, hasAudio: true, hasCamera: false, hasThumbnail: false,
    trimStartMs: 0, transcriptStatus: "transcribing", actionItems: [], chapters: [], hubShare: { status: "uploading", updatedAt: now },
  }));
  try {
    const clip = new ClipsService({ dataDir, dictation: {} as never, logger: {} as never }).list()[0]!;
    expect([clip.title, clip.transcriptStatus, clip.hubShare?.status, clip.transcriptError]).toEqual(["Demo", "error", "error", "Helm stopped before this was done."]);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
