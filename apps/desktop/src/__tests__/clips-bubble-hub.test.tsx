import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClipRecord } from "@helm/protocol";
import {
  CLIP_HUB_UPLOAD_PREF_KEY,
  isHubConnected,
  publishClipToHub,
  readClipHubUploadPref,
  resolveClipHubUpload,
  saveClipHubUploadPref,
} from "../lib/clip-hub";
import type { CallSystemFn } from "../lib/helm-client";
import { ClipHubShareBar } from "../views/ClipsView";

const NOW = "2026-12-30T10:00:00.000Z";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

function clipRecord(patch: Partial<ClipRecord> = {}): ClipRecord {
  return {
    id: "clp_01JCLIPTEST000000000000001" as ClipRecord["id"],
    title: "Demo clip",
    createdAt: NOW,
    durationMs: 12_000,
    mimeType: "video/mp4",
    bytes: 1024,
    hasCamera: false,
    hasAudio: true,
    hasThumbnail: false,
    ...patch,
  } as ClipRecord;
}

describe("Clips: default upload to Helm Hub", () => {
  test("defaults ON when Hub is connected, respects explicit opt-out/in, and is OFF when Hub is disconnected", () => {
    expect(resolveClipHubUpload({ hubConnected: true, pref: undefined })).toBe(true);
    expect(resolveClipHubUpload({ hubConnected: true, pref: "on" })).toBe(true);
    expect(resolveClipHubUpload({ hubConnected: true, pref: "off" })).toBe(false);
    expect(resolveClipHubUpload({ hubConnected: false, pref: undefined })).toBe(false);
    expect(resolveClipHubUpload({ hubConnected: false, pref: "on" })).toBe(false);
    expect(isHubConnected({ connected: true })).toBe(true);
    expect(isHubConnected({ connected: false })).toBe(false);
    expect(isHubConnected(null)).toBe(false);
  });

  test("only an explicit toggle is persisted; garbage values read as unset", () => {
    const storage = memoryStorage();
    expect(readClipHubUploadPref(storage)).toBeUndefined();
    saveClipHubUploadPref(false, storage);
    expect(storage.data.get(CLIP_HUB_UPLOAD_PREF_KEY)).toBe("off");
    expect(readClipHubUploadPref(storage)).toBe("off");
    saveClipHubUploadPref(true, storage);
    expect(readClipHubUploadPref(storage)).toBe("on");
    expect(readClipHubUploadPref(memoryStorage({ [CLIP_HUB_UPLOAD_PREF_KEY]: "maybe" }))).toBeUndefined();
    const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(readClipHubUploadPref(throwing)).toBeUndefined();
    expect(() => saveClipHubUploadPref(true, throwing)).not.toThrow();
  });

  test("publish uploads via the pod, returns the Hub link, and copies it", async () => {
    const uploaded = clipRecord({ hubShare: { status: "uploaded", watchUrl: "https://hub.acme.dev/c/tok123", hubClipId: "hcl_1", updatedAt: NOW } });
    const calls: { method: string; params: unknown }[] = [];
    const callSystem = (async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { clip: uploaded };
    }) as unknown as CallSystemFn;
    const notes: string[] = [];
    const copied: string[] = [];
    const res = await publishClipToHub(clipRecord(), { callSystem, notify: (m) => notes.push(m), copy: async (t) => { copied.push(t); } });
    expect(calls).toEqual([{ method: "clips.publishToHub", params: { id: uploaded.id } }]);
    expect(res).toMatchObject({ ok: true, clip: { hubShare: { watchUrl: "https://hub.acme.dev/c/tok123" } } });
    expect(copied).toEqual(["https://hub.acme.dev/c/tok123"]);
    expect(notes[0]).toContain("link copied");
  });

  test("a Hub failure never throws, keeps the pod clip, and surfaces the error state for Retry", async () => {
    const errored = clipRecord({ hubShare: { status: "error", error: "hub POST /api/clips failed (413)", updatedAt: NOW } });
    const callSystem = (async (method: string) => {
      if (method === "clips.publishToHub") throw new Error("hub POST /api/clips failed (413)");
      if (method === "clips.get") return { clip: errored };
      throw new Error(`unexpected ${method}`);
    }) as unknown as CallSystemFn;
    const notes: string[] = [];
    const copied: string[] = [];
    const res = await publishClipToHub(clipRecord(), { callSystem, notify: (m) => notes.push(m), copy: async (t) => { copied.push(t); } });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("413");
    expect(res.clip?.hubShare?.status).toBe("error");
    expect(res.clip?.id).toBe(errored.id);
    expect(copied).toEqual([]);
    expect(notes[0]).toContain("still saved on your pod");
  });

  test("clipboard failure still reports a successful upload", async () => {
    const uploaded = clipRecord({ hubShare: { status: "uploaded", watchUrl: "https://hub.acme.dev/c/x", updatedAt: NOW } });
    const callSystem = (async () => ({ clip: uploaded })) as unknown as CallSystemFn;
    const notes: string[] = [];
    const res = await publishClipToHub(clipRecord(), { callSystem, notify: (m) => notes.push(m), copy: async () => { throw new Error("no focus"); } });
    expect(res.ok).toBe(true);
    expect(notes[0]).toBe(`Uploaded "${uploaded.title}" to Hub`);
  });

  test("finished clip shows Hub link + copy when uploaded, Retry on failure, Upload when connected, nothing when Hub is off", () => {
    const uploaded = renderToStaticMarkup(
      <ClipHubShareBar clip={clipRecord({ hubShare: { status: "uploaded", watchUrl: "https://hub.acme.dev/c/tok", updatedAt: NOW } })} hubConnected onUpdated={() => {}} />,
    );
    expect(uploaded).toContain("Uploaded to Hub");
    expect(uploaded).toContain("https://hub.acme.dev/c/tok");
    expect(uploaded).toContain("Copy Hub link");
    expect(uploaded).toContain('data-clip-hub-share="uploaded"');

    const failed = renderToStaticMarkup(
      <ClipHubShareBar clip={clipRecord({ hubShare: { status: "error", error: "boom", updatedAt: NOW } })} hubConnected onUpdated={() => {}} />,
    );
    expect(failed).toContain("Hub upload failed");
    expect(failed).toContain("safe on your pod");
    expect(failed).toContain("Retry");

    const notYet = renderToStaticMarkup(<ClipHubShareBar clip={clipRecord()} hubConnected onUpdated={() => {}} />);
    expect(notYet).toContain("Upload to Hub");

    expect(renderToStaticMarkup(<ClipHubShareBar clip={clipRecord()} hubConnected={false} onUpdated={() => {}} />)).toBe("");
  });
});
