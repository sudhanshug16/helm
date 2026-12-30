import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helmAgentTemplate, newId, type PodId } from "@helm/protocol";
import { HelmCore, LATEST_SCHEMA_VERSION, MIGRATIONS } from "../index";
import { testClock } from "./helpers";

describe("message origin pod tracking & pod name replication", () => {
  test("stamps podId on thread_messages and task_messages locally and across mesh sync without adding pod_id to op payloads", () => {
    const podA = newId("pod");
    const podB = newId("pod");
    const a = new HelmCore({ path: ":memory:", podId: podA, clock: testClock("2026-12-28T03:00:00.000Z").clock });
    const b = new HelmCore({ path: ":memory:", podId: podB, clock: testClock("2026-12-28T03:00:01.000Z").clock });
    a.upsertRole({ role: helmAgentTemplate() });
    b.upsertRole({ role: helmAgentTemplate() });

    const side = a.createThread({ kind: "side_chat", title: "Pod labels" });
    const ownerMsg = a.sendToThread(side.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "from A", wake: false }).message;
    const agentMsg = a.replyToThread(side.id, { authorType: "agent", authorId: side.roleId, authorName: "Helm", content: "reply on A" });

    const task = a.createTask({ title: "Task on A" });
    const taskMsg = a.postTaskMessage(task.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "task note from A" });

    expect(ownerMsg.podId).toBe(podA);
    expect(agentMsg.podId).toBe(podA);
    expect(taskMsg.podId).toBe(podA);

    // Backward compatibility: op payloads must NOT carry `pod_id`, so peers still on v17 accept them cleanly.
    const opsFromA = a.exportOpsSince({});
    const msgOps = opsFromA.filter((op) => {
      const payload = op.payload as { table?: string; fields?: Record<string, unknown> };
      return payload.table === "thread_messages" || payload.table === "task_messages";
    });
    expect(msgOps.length).toBeGreaterThanOrEqual(3);
    for (const op of msgOps) {
      expect((op.payload as { fields?: Record<string, unknown> }).fields).not.toHaveProperty("pod_id");
    }

    // Replicate to Pod B: projected rows inherit Pod A's id from the op HLC.
    const res = b.applyRemoteOps(opsFromA);
    expect(res.rejected).toEqual([]);
    expect(b.threads.getMessage(ownerMsg.id)?.podId).toBe(podA);
    expect(b.threads.getMessage(agentMsg.id)?.podId).toBe(podA);
    expect(b.threads.getMessage(taskMsg.id)?.podId).toBe(podA);
    expect(b.listTaskMessages(task.id)[0]?.podId).toBe(podA);

    // A follow-up written on Pod B carries Pod B's id on both pods.
    const followUp = b.sendToThread(side.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "from B", wake: false }).message;
    expect(followUp.podId).toBe(podB);
    expect(a.applyRemoteOps(b.exportOpsSince(a.getSyncCursor())).rejected).toEqual([]);
    expect(a.threads.getMessage(followUp.id)?.podId).toBe(podB);
  });

  test("v18 migration backfills pod_id on existing thread_messages and task_messages from op_log and agent_runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-m018-"));
    try {
      const dbPath = join(dir, "helm.db");
      const raw = new Database(dbPath);
      for (const m of MIGRATIONS.filter((x) => x.version <= 17)) {
        raw.exec(m.sql);
      }
      raw.exec("PRAGMA user_version = 17");

      const podMac = "pod_01MAC000000000000000000001" as PodId;
      const podCloud = "pod_01CLOUD000000000000000002" as PodId;
      const now = "2026-12-27T12:00:00.000Z";
      raw.run("INSERT INTO local_meta (key, value) VALUES ('pod_id', ?)", [podMac]);
      raw.run(
        "INSERT INTO threads (id, role_id, title, kind, status, created_at, updated_at) VALUES ('thr_01A', 'agt_00000000000000000000000001', 'Legacy', 'side_chat', 'active', ?, ?)",
        [now, now],
      );
      raw.run(
        "INSERT INTO tasks (id, key_num, title, domain, priority, status, created_by, created_at, updated_at) VALUES ('tsk_01A', 1, 'Legacy Task', 'hybrid', 'normal', 'todo', 'owner', ?, ?)",
        [now, now],
      );
      raw.run(
        "INSERT INTO threads (id, role_id, task_id, title, kind, status, created_at, updated_at) VALUES ('thr_01T', 'agt_00000000000000000000000001', 'tsk_01A', 'T-1: Legacy Task', 'task_thread', 'active', ?, ?)",
        [now, now],
      );
      raw.run(
        "INSERT INTO agent_runs (id, agent_id, thread_id, pod_id, status, model, created_at) VALUES ('run_01CLOUD', 'agt_00000000000000000000000001', 'thr_01A', ?, 'completed', 'gemini-4-neon', ?)",
        [podCloud, now],
      );
      // Owner message with an op_log entry from podMac.
      raw.run(
        "INSERT INTO op_log (pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash, created_at) VALUES (?, 1, ?, 'op_01', 'append', 'msg_01OWNER', '{}', '0', 'h1', ?)",
        [podMac, `0001798372800.0001.${podMac}`, now],
      );
      raw.run(
        "INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, created_at) VALUES ('msg_01OWNER', 'thr_01A', 'owner', 'owner', 'Owner', 'hello', ?)",
        [now],
      );
      // Agent message with no op_log entry, falling back to agent_runs.pod_id (podCloud).
      raw.run(
        "INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, run_id, created_at) VALUES ('msg_01AGENT', 'thr_01A', 'agent', 'agt_00000000000000000000000001', 'Helm', 'world', 'run_01CLOUD', ?)",
        [now],
      );
      // Task message with an op_log entry from podCloud.
      raw.run(
        "INSERT INTO op_log (pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash, created_at) VALUES (?, 1, ?, 'op_02', 'append', 'msg_01TASK', '{}', '0', 'h2', ?)",
        [podCloud, `0001798372801.0001.${podCloud}`, now],
      );
      raw.run(
        "INSERT INTO task_messages (id, task_id, thread_id, author_type, author_id, author_name, content, created_at) VALUES ('msg_01TASK', 'tsk_01A', 'thr_01T', 'owner', 'owner', 'Owner', 'task msg', ?)",
        [now],
      );
      raw.close();

      const core = new HelmCore({ path: dbPath, clock: testClock("2026-12-28T03:00:00.000Z").clock });
      expect(core.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(core.threads.getMessage("msg_01OWNER")?.podId).toBe(podMac);
      expect(core.threads.getMessage("msg_01AGENT")?.podId).toBe(podCloud);
      expect(core.threads.getMessage("msg_01TASK")?.podId).toBe(podCloud);
      core.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registerPod replicates self pod display name via settings so Hub-synced peers know remote machine names", () => {
    const podA = newId("pod");
    const podB = newId("pod");
    const a = new HelmCore({ path: ":memory:", podId: podA, clock: testClock("2026-12-28T03:00:00.000Z").clock });
    const b = new HelmCore({ path: ":memory:", podId: podB, clock: testClock("2026-12-28T03:00:01.000Z").clock });
    a.upsertRole({ role: helmAgentTemplate() });
    b.upsertRole({ role: helmAgentTemplate() });
    const caps = { os: "macos" as const, arch: "arm64" as const, browsers: [], hasAndroidControl: false, hasT3: false, labels: [] };

    a.registerPod({ id: podA, name: "sudhanshu-mba.local", baseUrl: "http://127.0.0.1:4242", capabilities: caps });
    const opsAfterFirst = a.oplog.count();
    // Repeated heartbeat registrations with the same name must not emit duplicate settings ops.
    a.registerPod({ id: podA, name: "sudhanshu-mba.local", baseUrl: "http://127.0.0.1:4242", capabilities: caps });
    expect(a.oplog.count()).toBe(opsAfterFirst);

    // Pod B syncs ops without ever directly registering Pod A in its local `pods` table.
    expect(b.applyRemoteOps(a.exportOpsSince({})).rejected).toEqual([]);
    expect(b.podName(podA)).toBe("sudhanshu-mba.local");
    expect(b.listPods().podNames[podA]).toBe("sudhanshu-mba.local");
  });

  test("a pod that left before names were synced keeps the name stored with its shared tabs", () => {
    const podOld = newId("pod");
    const core = new HelmCore({ path: ":memory:" });
    core.settings.set(`mesh.tabs.${podOld}`, { podId: podOld, podName: "old-laptop", tabs: [] });
    expect(core.podName(podOld)).toBe("old-laptop");
    expect(core.listPods().podNames[podOld]).toBe("old-laptop");
    core.settings.set(`mesh.pod.${podOld}`, { name: "renamed-laptop" });
    expect(core.podName(podOld)).toBe("renamed-laptop");
    expect(core.listPods().podNames[podOld]).toBe("renamed-laptop");
    core.close();
  });
});
