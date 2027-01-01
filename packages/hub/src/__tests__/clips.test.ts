import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClipSchema } from "@helm/protocol";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { createUser } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(opts: Partial<HubServerOptions> = {}): { hub: HubServer; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-clips-"));
  const hub = createHubServer({ dataDir: dir, publicUrl: "https://hub.test", env: {}, log: () => {}, ...opts });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { hub, dir };
}

async function req(hub: HubServer, method: string, path: string, init: { key?: string; body?: RequestInit["body"]; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  return hub.fetch(new Request(`http://hub.local${path}`, { method, headers, body: init.body }));
}

function clipForm(meta: Record<string, unknown>, video = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6]), thumb?: Uint8Array): FormData {
  const form = new FormData();
  form.set("meta", JSON.stringify(meta));
  form.set("video", new Blob([video], { type: "video/webm" }), "video.webm");
  if (thumb) form.set("thumb", new Blob([thumb], { type: "image/png" }), "thumb.png");
  return form;
}

describe("Hub clip sharing", () => {
  test("a user publishes a clip and gets a public, unguessable watch link that streams with Range", async () => {
    const { hub, dir } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const res = await req(hub, "POST", "/api/clips", {
      key: alice.key,
      body: clipForm({ podClipId: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA", title: "Bug repro", durationMs: 4200, width: 1280, height: 720 }, undefined, new Uint8Array([0x89, 0x50])),
    });
    expect(res.status).toBe(201);
    const { clip } = (await res.json()) as { clip: unknown };
    const parsed = HubClipSchema.parse(clip);
    expect(parsed.userId).toBe(alice.userId);
    expect(parsed.title).toBe("Bug repro");
    expect(parsed.sizeBytes).toBe(10);
    expect(parsed.watchUrl).toMatch(/^https:\/\/hub\.test\/c\/[A-Za-z0-9_-]{32}$/);
    expect(parsed.videoUrl).toBe(`${parsed.watchUrl}/video`);
    expect(parsed.thumbUrl).toBe(`${parsed.watchUrl}/thumb`);
    expect(existsSync(join(dir, "clips", parsed.id, "video.webm"))).toBe(true);

    const token = parsed.watchUrl.split("/c/")[1];
    const page = await req(hub, "GET", `/c/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).toContain("<title>Bug repro · Helm Clip</title>");
    expect(html).toContain(`src="${parsed.videoUrl}"`);

    const full = await req(hub, "GET", `/c/${token}/video`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/webm");
    expect(new Uint8Array(await full.arrayBuffer()).byteLength).toBe(10);

    const ranged = await req(hub, "GET", `/c/${token}/video`, { headers: { range: "bytes=2-5" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 2-5/10");
    expect([...new Uint8Array(await ranged.arrayBuffer())]).toEqual([0xdf, 0xa3, 1, 2]);

    const thumb = await req(hub, "GET", `/c/${token}/thumb`);
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("content-type")).toBe("image/png");

    expect((await req(hub, "GET", "/c/not-a-real-token-but-long-enough")).status).toBe(404);
  });

  test("re-publishing the same pod clip replaces media in place and keeps the same share link", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const meta = { podClipId: "clp_01JBBBBBBBBBBBBBBBBBBBBBBB", title: "v1", durationMs: 1000 };
    const first = (await (await req(hub, "POST", "/api/clips", { key: alice.key, body: clipForm(meta) })).json()) as { clip: { id: string; watchUrl: string } };
    const second = await req(hub, "POST", "/api/clips", { key: alice.key, body: clipForm({ ...meta, title: "v2" }, new Uint8Array([1, 2, 3])) });
    expect(second.status).toBe(200);
    const { clip } = (await second.json()) as { clip: { id: string; watchUrl: string; title: string; sizeBytes: number } };
    expect(clip.id).toBe(first.clip.id);
    expect(clip.watchUrl).toBe(first.clip.watchUrl);
    expect(clip.title).toBe("v2");
    expect(clip.sizeBytes).toBe(3);
    const list = (await (await req(hub, "GET", "/api/clips", { key: alice.key })).json()) as { clips: unknown[] };
    expect(list.clips).toHaveLength(1);
  });

  test("auth: anonymous and the user-less admin key cannot upload; other users cannot read or delete", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    expect((await req(hub, "POST", "/api/clips", { body: clipForm({ title: "x" }) })).status).toBe(401);
    expect((await req(hub, "POST", "/api/clips", { key: hub.adminKey, body: clipForm({ title: "x" }) })).status).toBe(403);

    const created = (await (await req(hub, "POST", "/api/clips", { key: alice.key, body: clipForm({ title: "private-ish" }) })).json()) as { clip: { id: string; watchUrl: string } };
    expect((await req(hub, "GET", `/api/clips/${created.clip.id}`, { key: bob.key })).status).toBe(404);
    expect((await req(hub, "DELETE", `/api/clips/${created.clip.id}`, { key: bob.key })).status).toBe(404);
    const bobList = (await (await req(hub, "GET", "/api/clips", { key: bob.key })).json()) as { clips: unknown[] };
    expect(bobList.clips).toHaveLength(0);
    // An admin has no more to see than anybody else, but can take down a clip whose public link they came across.
    const boss = await createUser(hub, "boss@example.com", { role: "admin" });
    expect(await (await req(hub, "GET", "/api/clips", { key: boss.key })).json()).toEqual({ clips: [] });
    expect(await (await req(hub, "GET", `/api/clips?userId=${alice.userId}`, { key: boss.key })).json()).toEqual({ clips: [] });
    for (const key of [boss.key, hub.adminKey]) {
      expect((await req(hub, "GET", `/api/clips/${created.clip.id}`, { key })).status).toBe(404);
      expect((await req(hub, "DELETE", `/api/clips/${created.clip.id}`, { key })).status).toBe(404);
    }
    const token = created.clip.watchUrl.split("/c/")[1];
    expect((await req(hub, "DELETE", `/api/clips/${token}`, { key: bob.key })).status).toBe(404);
    expect((await req(hub, "DELETE", `/api/clips/${token}`, { key: boss.key })).status).toBe(200);
    expect((await req(hub, "GET", `/c/${token}`)).status).toBe(404);
    expect(hub.store.listAudit(1)[0]).toMatchObject({ actor: "boss@example.com", action: "Deleted a shared clip", user: "alice@example.com", detail: "private-ish" });
  });

  test("validation: missing/empty video is rejected and oversize clips get 413", async () => {
    const { hub } = makeHub({ maxClipBytes: 8 });
    const alice = await createUser(hub, "alice@example.com");
    const noVideo = new FormData();
    noVideo.set("meta", JSON.stringify({ title: "x" }));
    expect((await req(hub, "POST", "/api/clips", { key: alice.key, body: noVideo })).status).toBe(400);
    expect((await req(hub, "POST", "/api/clips", { key: alice.key, body: clipForm({ title: "x" }, new Uint8Array(0)) })).status).toBe(400);
    expect((await req(hub, "POST", "/api/clips", { key: alice.key, body: clipForm({ title: "x" }) })).status).toBe(413);
    const badMeta = clipForm({});
    badMeta.set("meta", "{not json");
    expect((await req(hub, "POST", "/api/clips", { key: alice.key, body: badMeta })).status).toBe(400);
  });

  test("owner delete removes the row, the media, and kills the share link", async () => {
    const { hub, dir } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const { clip } = (await (await req(hub, "POST", "/api/clips", { key: alice.key, body: clipForm({ title: "bye" }) })).json()) as { clip: { id: string; watchUrl: string } };
    const del = await req(hub, "DELETE", `/api/clips/${clip.id}`, { key: alice.key });
    expect(del.status).toBe(200);
    expect(existsSync(join(dir, "clips", clip.id))).toBe(false);
    const token = clip.watchUrl.split("/c/")[1];
    expect((await req(hub, "GET", `/c/${token}`)).status).toBe(404);
    expect((await req(hub, "GET", `/c/${token}/video`)).status).toBe(404);
  });
});
