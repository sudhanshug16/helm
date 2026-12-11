import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClipRecord } from "@helm/protocol";
// A real Helm Hub, imported by path so the daemon keeps no package dependency on @helm/hub.
import { createHubServer } from "../../../hub/src/server";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  cleanupDirs();
});

async function uploadPodClip(t: TestDaemon, title: string): Promise<ClipRecord> {
  const form = new FormData();
  form.set("meta", JSON.stringify({ title, durationMs: 3000, width: 640, height: 360, mimeType: "video/webm" }));
  form.set("video", new Blob([new Uint8Array(32).map((_, i) => i)], { type: "video/webm" }), "video.webm");
  form.set("thumb", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" }), "thumb.png");
  const res = await fetch(`${t.url}/api/clips/upload`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return ClipRecord.parse(((await res.json()) as { clip: unknown }).clip);
}

describe("Clips → Helm Hub publishing (live pod ↔ hub)", () => {
  test("publishToHub uploads the pod clip, records the public Hub watch link, and re-publishing keeps it", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "helm-hub-clips-e2e-"));
    dirs.push(hubDir);
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {} });
    hub.listen(0);
    let t: TestDaemon | undefined;
    try {
      const created = await fetch(`${hub.ctx.publicUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ email: "rec@acme.test", name: "Rec" }),
      });
      const memberKey = ((await created.json()) as { apiKey: { key: string } }).apiKey.key;

      t = await startDaemon({ env: { HUB_KEY: memberKey } });
      const clip = await uploadPodClip(t, "Checkout bug");

      // Not connected → clean `unavailable`-style failure, pod clip untouched apart from an error marker.
      const offline = await t.rpcRaw("clips.publishToHub", { id: clip.id });
      expect(offline.body.ok).toBe(false);
      expect(offline.body.error.message).toContain("not connected");
      const afterOffline = (await t.rpc("clips.get", { id: clip.id })).clip as ClipRecord;
      expect(afterOffline.hubShare).toMatchObject({ status: "error", error: expect.stringContaining("not connected") });
      expect(afterOffline.sizeBytes).toBe(32);

      const status = await t.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true } });
      expect(status.connected).toBe(true);

      const published = ClipRecord.parse((await t.rpc("clips.publishToHub", { id: clip.id })).clip);
      expect(published.hubShare).toMatchObject({ status: "uploaded", hubUrl: hub.ctx.publicUrl });
      const watchUrl = published.hubShare?.watchUrl ?? "";
      expect(watchUrl.startsWith(`${hub.ctx.publicUrl}/c/`)).toBe(true);
      expect(published.hubShare?.error).toBeUndefined();

      // The Hub link really serves the pod's video bytes, publicly (no key).
      const page = await fetch(watchUrl);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Checkout bug");
      const video = new Uint8Array(await (await fetch(`${watchUrl}/video`)).arrayBuffer());
      expect(video.byteLength).toBe(32);
      expect(video[31]).toBe(31);
      expect((await fetch(`${watchUrl}/thumb`)).status).toBe(200);

      // Persisted on the pod clip.
      expect(((await t.rpc("clips.get", { id: clip.id })).clip as ClipRecord).hubShare?.watchUrl).toBe(watchUrl);

      // Idempotent re-publish: same Hub link, still one clip on the Hub.
      await t.rpc("clips.update", { id: clip.id, title: "Checkout bug (renamed)" });
      const again = ClipRecord.parse((await t.rpc("clips.publishToHub", { id: clip.id })).clip);
      expect(again.hubShare?.watchUrl).toBe(watchUrl);
      expect(hub.store.listClips({ limit: 10 })).toHaveLength(1);
      expect(hub.store.listClips({ limit: 10 })[0]?.title).toBe("Checkout bug (renamed)");
    } finally {
      await t?.stop();
      await hub.close();
    }
  });

  test("a Hub failure keeps the pod clip intact, records the error, and preserves an earlier Hub link", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "helm-hub-clips-fail-"));
    dirs.push(hubDir);
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {}, maxClipBytes: 1024 });
    hub.listen(0);
    let t: TestDaemon | undefined;
    try {
      const created = await fetch(`${hub.ctx.publicUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ email: "rec@acme.test" }),
      });
      const memberKey = ((await created.json()) as { apiKey: { key: string } }).apiKey.key;
      t = await startDaemon({ env: { HUB_KEY: memberKey } });
      await t.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true } });
      const clip = await uploadPodClip(t, "Small");
      const ok = ClipRecord.parse((await t.rpc("clips.publishToHub", { id: clip.id })).clip);
      const firstUrl = ok.hubShare?.watchUrl;
      expect(firstUrl).toBeTruthy();

      // Now the Hub refuses (clip bigger than its limit): error is recorded, old link stays, pod video untouched.
      hub.ctx.maxClipBytes = 8;
      const failed = await t.rpcRaw("clips.publishToHub", { id: clip.id });
      expect(failed.body.ok).toBe(false);
      expect(failed.body.error.message).toContain("413");
      const after = (await t.rpc("clips.get", { id: clip.id })).clip as ClipRecord;
      expect(after.hubShare).toMatchObject({ status: "error", watchUrl: firstUrl });
      expect(after.sizeBytes).toBe(32);
      const podVideo = await fetch(`${t.url}${after.videoPath}`);
      expect(new Uint8Array(await podVideo.arrayBuffer()).byteLength).toBe(32);
    } finally {
      await t?.stop();
      await hub.close();
    }
  });
});
