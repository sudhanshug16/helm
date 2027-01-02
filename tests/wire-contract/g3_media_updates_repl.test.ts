import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { assertWireSnapshot, startHelmd, startThrowawayHub, type SpawnedHelmd, type SpawnedHub } from "./harness";

let helmd: SpawnedHelmd;

beforeAll(async () => {
  helmd = await startHelmd();
});

afterAll(async () => {
  if (helmd) await helmd.stop();
});

describe("Wave 0 / Group 3: Files, Clips, Attachments, Updates, and Hub Replication", () => {
  test("files HTTP API: mkdir, put, list, get, path-traversal reject, delete", async () => {
    const mk = await helmd.http("POST", "/api/files/mkdir", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "notes/sub" }),
    });
    expect([200, 201]).toContain(mk.status);

    const payload = "hello wire contract files\nline 2\n";
    const put = await helmd.http("PUT", "/api/files/content?path=notes/sub/readme.txt", {
      headers: { "content-type": "text/plain" },
      body: payload,
    });
    expect([200, 201]).toContain(put.status);

    const list = await helmd.http("GET", "/api/files/list?path=notes/sub");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { entries: Array<{ name: string; kind: string }> };
    expect(listBody.entries.some((e) => e.name === "readme.txt")).toBe(true);

    const get = await helmd.http("GET", "/api/files/content?path=notes/sub/readme.txt");
    expect(get.status).toBe(200);
    expect(await get.text()).toBe(payload);

    // Path traversal MUST be rejected
    const trav = await helmd.http("GET", "/api/files/content?path=../../etc/passwd");
    expect(trav.status).toBe(400);

    const del = await helmd.http("DELETE", "/api/files/entry?path=notes/sub/readme.txt");
    expect(del.status).toBe(200);

    const afterDel = await helmd.http("GET", "/api/files/content?path=notes/sub/readme.txt");
    expect(afterDel.status).toBe(404);
  });

  test("clips HTTP + RPC API: upload, list, get, update, watch HTML, 206 Range video, delete", async () => {
    const fakeVideo = new Uint8Array(64);
    for (let i = 0; i < fakeVideo.length; i++) fakeVideo[i] = i + 1;
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

    const form = new FormData();
    form.set(
      "meta",
      JSON.stringify({
        title: "Contract Clip Demo",
        durationMs: 5_000,
        width: 1280,
        height: 720,
        mimeType: "video/webm",
        hasCamera: false,
        sourceName: "Screen 1",
      }),
    );
    form.set("video", new Blob([fakeVideo], { type: "video/webm" }), "video.webm");
    form.set("thumb", new Blob([fakePng], { type: "image/png" }), "thumb.png");

    const up = await helmd.http("POST", "/api/clips/upload", { body: form });
    expect(up.status).toBe(201);
    const { clip } = (await up.json()) as {
      clip: { id: string; title: string; watchPath: string; videoPath: string; thumbPath: string };
    };
    expect(clip.id).toMatch(/^clp_/);
    assertWireSnapshot("clips_upload", { clip });

    const rangeRes = await helmd.http("GET", clip.videoPath, { headers: { range: "bytes=0-15" } });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe("bytes 0-15/64");
    const slice = new Uint8Array(await rangeRes.arrayBuffer());
    expect(slice.byteLength).toBe(16);
    expect(slice[0]).toBe(1);
    expect(slice[15]).toBe(16);

    const watchHtml = await helmd.http("GET", clip.watchPath);
    expect(watchHtml.status).toBe(200);
    expect(watchHtml.headers.get("content-type")).toContain("text/html");

    const list = await helmd.rpc<{ clips: Array<{ id: string }> }>("clips.list", {});
    expect(list.clips.some((c) => c.id === clip.id)).toBe(true);

    const updated = await helmd.rpc<{ clip: { id: string; title: string } }>("clips.update", {
      id: clip.id,
      title: "Renamed Contract Clip",
    });
    expect(updated.clip.title).toBe("Renamed Contract Clip");

    const del = await helmd.rpc<{ deleted: boolean }>("clips.delete", { id: clip.id });
    expect(del.deleted).toBe(true);
  });

  test("attachments HTTP API: upload, fetch, 401 without key, 404 unknown", async () => {
    const bytes = new TextEncoder().encode("contract attachment bytes 12345");
    const form = new FormData();
    form.set("file", new Blob([bytes], { type: "text/plain" }), "sample.txt");

    const up = await helmd.http("POST", "/api/attachments/upload", { body: form });
    expect(up.status).toBe(201);
    const body = (await up.json()) as { attachment: { id: string; url: string; sizeBytes: number } };
    expect(body.attachment.id).toMatch(/^att_/);
    assertWireSnapshot("attachments_upload", body);

    const fetched = await helmd.http("GET", `/api/attachments/${body.attachment.id}`);
    expect(fetched.status).toBe(200);
    expect(await fetched.text()).toBe("contract attachment bytes 12345");

    const unauth = await helmd.http("GET", `/api/attachments/${body.attachment.id}`, { caller: "none" });
    expect(unauth.status).toBe(401);

    const missing = await helmd.http("GET", "/api/attachments/att_01DOESNOTEXIST000000000000");
    expect(missing.status).toBe(404);
  });

  test("updates status & config RPCs", async () => {
    const st = await helmd.rpc<{ repo: string; autoUpdate: boolean; pods: Array<{ podId: string }> }>("system.update_status", {});
    expect(st).toBeDefined();
    expect(typeof st.repo).toBe("string");
    expect(typeof st.autoUpdate).toBe("boolean");
    expect(Array.isArray(st.pods)).toBe(true);
    assertWireSnapshot("updates_status", st);

    const cfg = await helmd.rpc<{ autoUpdate: boolean; repo: string }>("system.update_config", {
      autoUpdate: false,
    });
    expect(cfg.autoUpdate).toBe(false);
    assertWireSnapshot("updates_config", cfg);
  });

  test("two helmds on one throwaway Hub replicate settings, projects, threads/messages, tasks, and matters", async () => {
    let hub: SpawnedHub | undefined;
    let podA: SpawnedHelmd | undefined;
    let podB: SpawnedHelmd | undefined;
    try {
      hub = await startThrowawayHub();
      podA = await startHelmd();
      podB = await startHelmd();

      // Join podA via admin invite, then invite podB as a second device of the same user
      const inviteLink = await hub.createInvite("contract@example.test", "Contract User");
      const joinA = await podA.rpc<{ connected: boolean }>("hub.join", { link: inviteLink });
      expect(joinA.connected).toBe(true);

      const devInvite = await podA.rpc<{ url: string }>("hub.devices.invite", {});
      const joinB = await podB.rpc<{ connected: boolean }>("hub.join", { link: devInvite.url });
      expect(joinB.connected).toBe(true);

      // Mutate replicated state on podA: setting, project, thread+message, task, matter
      await podA.rpc("quietTime.set", {
        config: { enabled: true, startHour: 23, endHour: 6, timezone: "UTC" },
      });
      const { project } = await podA.rpc<{ project: { id: string } }>("projects.create", {
        name: "Replicated Project",
      });
      const { thread } = await podA.rpc<{ thread: { id: string } }>("threads.create", {
        title: "Replicated Thread",
        kind: "side_chat",
      });
      await podA.rpc("threads.send", {
        threadId: thread.id,
        content: "Replicated message from podA to podB",
        wake: false,
      });
      const { task } = await podA.rpc<{ task: { id: string } }>("tasks.create", {
        title: "Replicated Task",
      });
      const { matter } = await podA.rpc<{ matter: { id: string } }>("memory.matters.create", {
        title: "Replicated Matter",
        summary: "Synced via Hub replication_emerald_42",
        body: "replication_emerald_42",
      });

      // Push from podA to Hub, pull from Hub into podB
      await podA.rpc("hub.syncNow", {});
      await podB.rpc("hub.syncNow", {});

      // Verify all 5 entity classes replicated to podB cleanly over RPC!
      const qtB = await podB.rpc<{ config: { enabled: boolean; startHour: number; endHour: number } }>("quietTime.get");
      expect(qtB.config.enabled).toBe(true);
      expect(qtB.config.startHour).toBe(23);
      expect(qtB.config.endHour).toBe(6);

      const prjB = await podB.rpc<{ projects: Array<{ id: string }> }>("projects.list", {});
      expect(prjB.projects.some((p) => p.id === project.id)).toBe(true);

      const msgsB = await podB.rpc<{ items: Array<{ content: string }> }>("threads.messages", { threadId: thread.id });
      expect(msgsB.items.some((m) => m.content.includes("Replicated message from podA"))).toBe(true);

      const tasksB = await podB.rpc<{ items: Array<{ id: string }> }>("tasks.list", {});
      expect(tasksB.items.some((t) => t.id === task.id)).toBe(true);

      const mattersB = await podB.rpc<{ matters: Array<{ id: string }> }>("memory.matters.search", {
        query: "replication_emerald_42",
      });
      expect(mattersB.matters.some((m) => m.id === matter.id)).toBe(true);
    } finally {
      await Promise.all([podA?.stop(), podB?.stop(), hub?.stop()]);
    }
  }, 30_000);
});
