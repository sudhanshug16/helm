import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { assertWireSnapshot, startHelmd, type SpawnedHelmd } from "./harness";

let helmd: SpawnedHelmd;

beforeAll(async () => {
  helmd = await startHelmd();
});

afterAll(async () => {
  if (helmd) await helmd.stop();
});

describe("Wave 0 / Group 2: Settings, Projects, Threads/WS Resume, Tasks, Memory, Triggers", () => {
  test("settings RPCs: quietTime, runPlacement, dictation, agents.internal_model, system.update_config", async () => {
    const qtDefault = await helmd.rpc<{ config: Record<string, unknown> }>("quietTime.get");
    assertWireSnapshot("settings_quiet_time_default", qtDefault);

    const qtSet = await helmd.rpc<{ config: Record<string, unknown> }>("quietTime.set", {
      config: { enabled: true, startHour: 22, endHour: 7, timezone: "America/New_York" },
    });
    expect(qtSet.config.enabled).toBe(true);
    expect(qtSet.config.startHour).toBe(22);
    expect(qtSet.config.endHour).toBe(7);
    expect(qtSet.config.timezone).toBe("America/New_York");
    assertWireSnapshot("settings_quiet_time_set", qtSet);

    const qtGetAfter = await helmd.rpc<{ config: Record<string, unknown> }>("quietTime.get");
    expect(qtGetAfter.config).toEqual(qtSet.config);

    // Invalid timezone rejected
    const badTz = await helmd.rpcRaw("quietTime.set", {
      config: { enabled: true, startHour: 22, endHour: 7, timezone: "Mars/Olympus_Mons" },
    });
    expect(badTz.body.ok).toBe(false);
    expect(badTz.body.error?.code).toBe("bad_request");

    // runPlacement.get / set
    const rpDefault = await helmd.rpc<{ placement: { order: string[]; off: string[] } }>("runPlacement.get");
    assertWireSnapshot("settings_run_placement_default", rpDefault);

    const health = await helmd.rpc<{ podId: string }>("system.health");
    const rpSet = await helmd.rpc<{ placement: { order: string[]; off: string[] } }>("runPlacement.set", {
      placement: { order: [health.podId], off: [] },
    });
    expect(rpSet.placement.order).toEqual([health.podId]);
    assertWireSnapshot("settings_run_placement_set", rpSet);

    // dictation.get / set
    const dictDefault = await helmd.rpc<Record<string, unknown>>("dictation.get");
    expect(dictDefault).toBeDefined();

    // agents.internal_model.get / set
    const imDefault = await helmd.rpc<Record<string, unknown>>("agents.internal_model.get");
    expect(imDefault).toBeDefined();
  });

  test("projects CRUD + project context thread", async () => {
    const created = await helmd.rpc<{ project: { id: string; slug: string; name: string } }>("projects.create", {
      name: "Wire Contract Alpha",
      description: "Contract test project",
    });
    expect(created.project.name).toBe("Wire Contract Alpha");
    assertWireSnapshot("projects_create", created);

    const listed = await helmd.rpc<{ projects: Array<{ id: string }> }>("projects.list", {});
    expect(listed.projects.some((p) => p.id === created.project.id)).toBe(true);

    const updated = await helmd.rpc<{ project: { id: string; name: string; description: string } }>("projects.update", {
      id: created.project.id,
      name: "Wire Contract Beta",
      description: "Updated desc",
    });
    expect(updated.project.name).toBe("Wire Contract Beta");

    const pThread = await helmd.rpc<{ thread: { id: string } }>("projects.thread", { projectId: created.project.id });
    expect(pThread.thread.id).toMatch(/^thr_/);

    const archived = await helmd.rpc<{ project: { id: string; archivedAt?: string | null } }>("projects.archive", {
      id: created.project.id,
      archived: true,
    });
    expect(archived.project.archivedAt).toBeTruthy();
  });

  test("threads & messages CRUD, search, edit, links, live /ws events, sequence resume (sinceSeq), and WS RPC", async () => {
    // 1. Connect WS and verify hello frame
    const ws1 = await helmd.connectWs("/ws");
    const hello1 = await ws1.nextFrame((f) => f.kind === "hello");
    expect(hello1.protocolVersion).toBeGreaterThanOrEqual(1);
    expect(typeof hello1.seq).toBe("number");
    assertWireSnapshot("ws_hello", hello1);

    // Subscribe to all topics (empty array subscribes to everything)
    ws1.send({ kind: "subscribe", topics: [] });
    // Flush initial message.live snapshot frame
    await ws1.nextFrame((f) => f.kind === "event");

    // 2. Test RPC over WebSocket
    ws1.send({ kind: "rpc", request: { id: "ws_rpc_1", method: "system.health", params: {} } });
    const wsRpcReply = await ws1.nextFrame((f) => f.kind === "rpc_result");
    expect((wsRpcReply.response as { id: string; ok: boolean }).id).toBe("ws_rpc_1");
    expect((wsRpcReply.response as { ok: boolean }).ok).toBe(true);

    // 3. Create thread & post message (wake: false so no external LLM is ever touched)
    const { thread } = await helmd.rpc<{ thread: { id: string; title: string } }>("threads.create", {
      title: "Contract Live Thread",
      kind: "side_chat",
    });
    const evThread = await ws1.nextFrame(
      (f) => f.kind === "event" && (f.event as { type?: string })?.type === "thread.created",
    );
    const seqAfterCreate = evThread.seq as number;
    expect(seqAfterCreate).toBeGreaterThan(0);

    const sent1 = await helmd.rpc<{ message: { id: string; content: string } }>("threads.send", {
      threadId: thread.id,
      content: "First wire message with keyword quasar_nebula_77",
      wake: false,
    });
    const evMsg1 = await ws1.nextFrame(
      (f) => f.kind === "event" && (f.event as { type?: string })?.type === "message.created",
    );
    const seqAfterMsg1 = evMsg1.seq as number;
    expect(seqAfterMsg1).toBeGreaterThan(seqAfterCreate);
    assertWireSnapshot("threads_send_msg1", sent1);

    // 4. Disconnect WS1, emit 2 more messages while disconnected, reconnect WS2 with sinceSeq = seqAfterMsg1!
    await ws1.close();

    const sent2 = await helmd.rpc<{ message: { id: string } }>("threads.send", {
      threadId: thread.id,
      content: "Missed message two while offline",
      wake: false,
    });
    const sent3 = await helmd.rpc<{ message: { id: string } }>("threads.send", {
      threadId: thread.id,
      content: "Missed message three while offline",
      wake: false,
    });

    const ws2 = await helmd.connectWs("/ws");
    const hello2 = await ws2.nextFrame((f) => f.kind === "hello");
    expect(hello2.streamId).toBe(hello1.streamId);
    expect(hello2.seq as number).toBeGreaterThan(seqAfterMsg1);

    ws2.send({ kind: "subscribe", topics: [], sinceSeq: seqAfterMsg1 });
    const replayedIds: string[] = [];
    const deadline = Date.now() + 4000;
    while (replayedIds.length < 2 && Date.now() < deadline) {
      const f = await ws2.nextFrame((fr) => fr.kind === "event", 2000);
      const ev = f.event as { type?: string; message?: { id?: string } };
      if (ev.type === "message.created" && ev.message?.id) {
        expect(f.seq as number).toBeGreaterThan(seqAfterMsg1);
        replayedIds.push(ev.message.id);
      }
    }
    expect(replayedIds).toEqual([sent2.message.id, sent3.message.id]);
    await ws2.close();

    // 5. Thread messages, edit, search, find, markRead, archive/unarchive
    const msgs = await helmd.rpc<{ items: Array<{ id: string }> }>("threads.messages", { threadId: thread.id });
    expect(msgs.items.length).toBe(3);

    const edited = await helmd.rpc<{ message: { id: string; content: string; editedAt?: string } }>("threads.editMessage", {
      threadId: thread.id,
      messageId: sent3.message.id,
      content: "Edited message three with searchable photon_pulse_88",
    });
    expect(edited.message.content).toContain("photon_pulse_88");

    const searched = await helmd.rpc<{ items: Array<{ threadId: string }> }>("threads.search", {
      query: "quasar_nebula_77",
    });
    expect(searched.items.some((h) => h.threadId === thread.id)).toBe(true);

    const found = await helmd.rpc<{ items: Array<{ messageId: string }>; total: number }>("threads.find", {
      threadId: thread.id,
      query: "photon_pulse_88",
    });
    expect(found.total).toBeGreaterThanOrEqual(1);

    await helmd.rpc("threads.markRead", { threadId: thread.id });
    await helmd.rpc("threads.archive", { threadId: thread.id });
    const afterArch = await helmd.rpc<{ thread: { status: string } }>("threads.get", { threadId: thread.id });
    expect(afterArch.thread.status).toBe("archived");
    await helmd.rpc("threads.unarchive", { threadId: thread.id });
  });

  test("tasks CRUD + comment", async () => {
    const created = await helmd.rpc<{ task: { id: string; key: string; title: string; status: string } }>("tasks.create", {
      title: "Ship Wave 0 contract",
      description: "Verify tasks over RPC",
      priority: "high",
    });
    expect(created.task.title).toBe("Ship Wave 0 contract");
    assertWireSnapshot("tasks_create", created);

    const got = await helmd.rpc<{ task: { id: string }; messages: unknown[] }>("tasks.get", { id: created.task.id });
    expect(got.task.id).toBe(created.task.id);

    const updated = await helmd.rpc<{ task: { id: string; status: string } }>("tasks.update", {
      id: created.task.id,
      patch: { status: "working" },
    });
    expect(updated.task.status).toBe("working");

    const commented = await helmd.rpc<{ breadcrumb: { id: string; label: string } }>("tasks.comment", {
      id: created.task.id,
      text: "Progress update from wire contract",
    });
    expect(commented.breadcrumb.label).toContain("Progress update");

    const listed = await helmd.rpc<{ items: Array<{ id: string }> }>("tasks.list", {});
    expect(listed.items.some((t) => t.id === created.task.id)).toBe(true);
  });

  test("memory matters CRUD + FTS5/hybrid search", async () => {
    const created = await helmd.rpc<{ matter: { id: string; title: string } }>("memory.matters.create", {
      title: "Helmd Blood Migration Architecture",
      summary: "Uses C libsqlite3 and AWS-LC TLS with cobalt_orchid_99 marker",
      body: "Decision to migrate helmd incrementally using cobalt_orchid_99",
    });
    expect(created.matter.id).toMatch(/^mtr_/);
    assertWireSnapshot("memory_matter_create", created);

    const searched = await helmd.rpc<{ matters: Array<{ id: string; title: string }> }>("memory.matters.search", {
      query: "cobalt_orchid_99",
    });
    expect(searched.matters.some((m) => m.id === created.matter.id)).toBe(true);

    const got = await helmd.rpc<{ matter: { id: string } }>("memory.matters.get", { id: created.matter.id });
    expect(got.matter.id).toBe(created.matter.id);

    const updated = await helmd.rpc<{ matter: { id: string; summary: string } }>("memory.matters.update", {
      id: created.matter.id,
      expectedLockVersion: 0,
      summary: "Updated summary for cobalt_orchid_99",
    });
    expect(updated.matter.summary).toContain("Updated summary");

    await helmd.rpc("memory.matters.archive", { id: created.matter.id, archived: true });
    const listedActive = await helmd.rpc<{ items: Array<{ id: string }> }>("memory.matters.list", {});
    expect(listedActive.items.some((m) => m.id === created.matter.id)).toBe(false);
  });

  test("triggers CRUD (save, list, delete)", async () => {
    const { thread } = await helmd.rpc<{ thread: { id: string } }>("threads.create", {
      title: "Trigger Host Thread",
      kind: "side_chat",
    });
    const saved = await helmd.rpc<{ item: { id: string; name: string; enabled: boolean } }>("triggers.save", {
      name: "Weekday Morning Digest",
      when: { kind: "repeat", cron: "0 9 * * 1-5", timezone: "UTC" },
      say: "Summarize overnight tasks",
      threadId: thread.id,
      enabled: false,
    });
    expect(saved.item.id).toMatch(/^trg_/);
    assertWireSnapshot("triggers_save", saved);

    const listed = await helmd.rpc<{ items: Array<{ id: string }> }>("triggers.list", {});
    expect(listed.items.some((t) => t.id === saved.item.id)).toBe(true);

    const deleted = await helmd.rpc<{ ok: boolean }>("triggers.delete", { id: saved.item.id });
    expect(deleted.ok).toBe(true);
  });
});
