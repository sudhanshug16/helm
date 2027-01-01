import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GENESIS_HASH,
  encodeHlc,
  messageParts,
  newId,
  type HelmStreamEvent,
  type MessageOrder,
  type OpLogEntry,
  type PodId,
  type ToolCall,
} from "@helm/protocol";
import { HelmCore, LATEST_SCHEMA_VERSION, MIGRATIONS, hashOpEntry } from "../index";
import { replicatedSnapshot, syncPair, testClock } from "./helpers";

describe("migration 22: message order and chat_uis", () => {
  test("upgrades a v19 (v0.2.25) database in place, keeping old messages readable with undefined order", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-m022-"));
    try {
      const dbPath = join(dir, "helm.db");
      const raw = new Database(dbPath);
      for (const m of MIGRATIONS.filter((x) => x.version <= 19)) raw.exec(m.sql);
      raw.exec("PRAGMA user_version = 19");

      const podOld = "pod_01OLD000000000000000000001" as PodId;
      const now = "2026-12-30T12:00:00.000Z";
      raw.run("INSERT INTO local_meta (key, value) VALUES ('pod_id', ?)", [podOld]);
      raw.run(
        "INSERT INTO threads (id, role_id, title, kind, status, created_at, updated_at) VALUES ('thr_01OLD000000000000000000001', 'agt_00000000000000000000000001', 'Old chat', 'side_chat', 'active', ?, ?)",
        [now, now],
      );
      raw.run(
        "INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, tool_calls_json, created_at) VALUES ('msg_01OLD000000000000000000001', 'thr_01OLD000000000000000000001', 'agent', 'agt_00000000000000000000000001', 'Helm', 'Legacy answer', ?, ?)",
        [JSON.stringify([{ id: "c1", tool: "read_file", input: { path: "a.ts" }, status: "succeeded" }]), now],
      );
      raw.close();

      const core = new HelmCore({ path: dbPath, clock: testClock("2027-01-01T00:00:00.000Z").clock });
      expect(core.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(22);
      const oldMsg = core.threads.getMessage("msg_01OLD000000000000000000001")!;
      expect(oldMsg.order).toBeUndefined();
      expect(oldMsg.content).toBe("Legacy answer");
      expect(messageParts(oldMsg)).toMatchObject([
        { kind: "tool", call: { id: "c1" } },
        { kind: "text", markdown: "Legacy answer" },
      ]);
      expect(core.chatUis.listByThread("thr_01OLD000000000000000000001")).toEqual([]);
      core.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists and syncs MessageOrder on both thread_messages and task_messages (and forks)", () => {
    const a = new HelmCore({ seedDefaults: true, clock: testClock("2027-01-01T01:00:00.000Z").clock });
    const b = new HelmCore({ seedDefaults: false, clock: testClock("2027-01-01T01:00:01.000Z").clock });
    try {
      const chat = a.createThread({ kind: "side_chat", title: "Ordered" });
      const call: ToolCall = { id: "c_1", tool: "bash", input: { command: "ls" }, status: "succeeded", output: "ok" };
      const order: MessageOrder = [{ text: 7 }, { tool: "c_1" }, { text: 6 }];

      const m = a.replyToThread(chat.id, {
        authorType: "agent",
        authorId: chat.roleId,
        authorName: "Helm",
        content: "Before\n\nAfter",
        toolCalls: [call],
        order,
      });
      expect(m.order).toEqual(order);

      // Plain owner message without order omits `order_json` from op payload
      const plain = a.replyToThread(chat.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Hi" });
      expect(plain.order).toBeUndefined();
      const plainOp = a.exportOpsSince({}).find((op) => op.entityId === plain.id);
      expect((plainOp?.payload as { fields: Record<string, unknown> }).fields).not.toHaveProperty("order_json");

      // Task thread message (`task_messages`) also stores order
      const task = a.createTask({ title: "Ordered task" });
      const tm = a.postTaskMessage(task.id, {
        authorType: "agent",
        authorId: chat.roleId,
        authorName: "Helm",
        content: "Before\n\nAfter",
        toolCalls: [call],
        order,
      });
      expect(tm.order).toEqual(order);

      // Fork copies order too
      const fork = a.branchThread(chat.id, m.id);
      const forkedMsgs = a.threads.transcript(fork.id);
      expect(forkedMsgs[0]!.order).toEqual(order);

      syncPair(a, b);
      expect(b.threads.getMessage(m.id)?.order).toEqual(order);
      expect(b.threads.getMessage(tm.id)?.order).toEqual(order);
      expect(b.threads.transcript(fork.id)[0]?.order).toEqual(order);
      expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    } finally {
      a.close();
      b.close();
    }
  });

  test("v22 pod accepts remote message ops from a v0.2.25 pod without order_json", () => {
    const v22 = new HelmCore({ seedDefaults: true, clock: testClock("2027-01-01T02:00:00.000Z").clock });
    try {
      const chat = v22.createThread({ kind: "side_chat", title: "Shared" });
      const peerPod = newId("pod");
      const msgId = newId("message");
      const hlc = encodeHlc({ wallMs: Date.parse("2027-01-01T02:00:05.000Z"), counter: 1, podId: peerPod });
      const unsigned: Omit<OpLogEntry, "hash"> = {
        seq: 1,
        podId: peerPod,
        hlc,
        opId: newId("op"),
        kind: "append",
        entityId: msgId,
        payload: {
          table: "thread_messages",
          fields: {
            id: msgId,
            thread_id: chat.id,
            author_type: "owner",
            author_id: "owner",
            author_name: "Owner",
            content: "Sent from v0.2.25",
            attachments_json: "[]",
            tool_calls_json: "[]",
            run_id: null,
            copied_from_message_id: null,
            created_at: "2027-01-01T02:00:05.000Z",
          },
        },
        prevHash: GENESIS_HASH,
      };
      const op: OpLogEntry = { ...unsigned, hash: hashOpEntry(unsigned) };
      const res = v22.applyRemoteOps([op]);
      expect(res.rejected).toEqual([]);
      expect(res.applied).toBe(1);
      const loaded = v22.threads.getMessage(msgId)!;
      expect(loaded.content).toBe("Sent from v0.2.25");
      expect(loaded.order).toBeUndefined();
      expect(loaded.podId).toBe(peerPod);
    } finally {
      v22.close();
    }
  });

  test("chat_uis stores immutable snapshots, syncs across pods (even out of order), and emits message.ui", () => {
    const a = new HelmCore({ seedDefaults: true, clock: testClock("2027-01-01T03:00:00.000Z").clock });
    const b = new HelmCore({ seedDefaults: false, clock: testClock("2027-01-01T03:00:01.000Z").clock });
    try {
      const localEvents: HelmStreamEvent[] = [];
      const remoteEvents: HelmStreamEvent[] = [];
      a.subscribe((e) => localEvents.push(e));
      b.subscribe((e, remote) => { if (remote) remoteEvents.push(e); });

      const chat = a.createThread({ kind: "side_chat", title: "UI chat" });
      const run = a.startRun({ agentId: chat.roleId, threadId: chat.id, status: "running" });
      const ui = a.createChatUi({
        threadId: chat.id,
        runId: run.id,
        toolCallId: "toolu_show_1",
        title: "Metrics",
        fallback: "Active users: 42",
        kind: "blocks",
        payload: { blocks: [{ type: "metrics", items: [{ label: "Active users", value: 42 }] }] },
      });
      expect(ui.id).toStartWith("ui_");
      expect(localEvents.some((e) => e.type === "message.ui" && e.ui.id === ui.id)).toBe(true);
      // Duplicate id is refused (immutable)
      expect(() =>
        a.createChatUi({
          id: ui.id,
          threadId: chat.id,
          title: "Changed",
          fallback: "Nope",
          kind: "html",
          payload: { html: "<p>x</p>" },
        }),
      ).toThrow();

      // Sync reversed (out of order: chat_uis arrives before threads)
      const ops = a.exportOpsSince({}).reverse();
      const applied = b.applyRemoteOps(ops);
      expect(applied.rejected).toEqual([]);
      expect(b.chatUis.get(ui.id)).toEqual(ui);
      expect(b.chatUis.listByThread(chat.id)).toEqual([ui]);
      expect(b.chatUis.listByRun(run.id)).toEqual([ui]);
      expect(b.chatUis.listByIds([ui.id])).toEqual([ui]);
      expect(remoteEvents.some((e) => e.type === "message.ui" && e.ui.id === ui.id)).toBe(true);
      expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    } finally {
      a.close();
      b.close();
    }
  });
});
