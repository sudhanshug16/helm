import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../core";
import { importHelmV1FromJson, importHelmV1FromSqlite, type HelmV1Export } from "../importer/helm-v1-importer";

/** Mirrors helm v1 `db/schema.sql` (after migrations 002–004). */
const V1_SCHEMA = `
CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, name TEXT DEFAULT '',
  avatar_url TEXT DEFAULT '', role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, display_id TEXT UNIQUE, title TEXT NOT NULL, author TEXT DEFAULT '',
  channel TEXT NOT NULL DEFAULT 'board', slack_ts TEXT UNIQUE, slack_url TEXT DEFAULT '', posted_at TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog', detail TEXT DEFAULT '', pr_number INTEGER, pr_title TEXT DEFAULT '', pr_url TEXT DEFAULT '',
  ci_state TEXT NOT NULL DEFAULT 'unknown', codex_state TEXT NOT NULL DEFAULT 'unknown', awaiting_owner INTEGER NOT NULL DEFAULT 0,
  run_requested INTEGER NOT NULL DEFAULT 0, run_requested_at TEXT, recheck_requested INTEGER NOT NULL DEFAULT 0,
  recheck_requested_at TEXT, has_unread_reply INTEGER NOT NULL DEFAULT 0, last_read_at TEXT,
  assignee_user_id INTEGER REFERENCES users(id), claimed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id), role TEXT NOT NULL,
  body TEXT NOT NULL, attachments TEXT NOT NULL DEFAULT '[]', author_user_id INTEGER REFERENCES users(id),
  author_label TEXT DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL,
  label TEXT DEFAULT '', actor_user_id INTEGER REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT);
`;

const FIXTURE: HelmV1Export = {
  users: [
    { id: 1, email: "owner@example.test", name: "Olive", role: "owner" },
    { id: 2, email: "mate@example.test", name: "Mat", role: "member" },
  ],
  tasks: [
    { id: 1, display_id: "T-1", title: "Fix login redirect", author: "Olive", channel: "board", status: "implemented", detail: "Loops after SSO",
      pr_number: 12, pr_title: "Fix redirect", pr_url: "https://github.com/acme/web/pull/12", ci_state: "passed", codex_state: "clean",
      awaiting_owner: 0, has_unread_reply: 0, created_at: "2025-11-01T10:00:00.000Z", updated_at: "2025-11-03T10:00:00.000Z" },
    { id: 2, display_id: "T-2", title: "Customer cannot export CSV", author: "Mat", channel: "support-team-issues", status: "in_review",
      awaiting_owner: 1, has_unread_reply: 1, created_at: "2025-11-02 09:00:00", updated_at: "2025-11-04 09:00:00" },
    { id: 5, display_id: "T-5", title: "Old idea", status: "archived", created_at: "2025-10-01T00:00:00.000Z", updated_at: "2025-10-02T00:00:00.000Z" },
    { id: 6, display_id: "T-6", title: "Ready one", status: "ready_to_merge", created_at: "2025-11-05T00:00:00.000Z", updated_at: "2025-11-05T00:00:00.000Z" },
  ],
  messages: [
    { id: 1, task_id: 1, role: "user", body: "Please fix the redirect loop", attachments: "[]", author_user_id: 1, author_label: "Olive", created_at: "2025-11-01T10:00:00.000Z" },
    { id: 2, task_id: 1, role: "assistant", body: "Fixed in PR #12", attachments: '[{"name":"shot.png","url":"https://example.test/shot.png","type":"image/png"}]', author_label: "Olive's agent", created_at: "2025-11-02T10:00:00.000Z" },
    { id: 3, task_id: 2, role: "user", body: "Repro attached", author_user_id: 2, created_at: "2025-11-02T09:05:00.000Z" },
    { id: 4, task_id: 99, role: "user", body: "orphan", created_at: "2025-11-02T09:05:00.000Z" },
  ],
  events: [
    { id: 1, task_id: 1, kind: "status", label: "working -> implemented", actor_user_id: 1, created_at: "2025-11-03T10:00:00.000Z" },
    { id: 2, task_id: 2, kind: "claimed", label: "Mat claimed this task", actor_user_id: 2, created_at: "2025-11-02T09:01:00.000Z" },
  ],
  preferences: [{ key: "theme", value: "dark" }],
};

const tmpFiles: string[] = [];
afterAll(() => {
  for (const f of tmpFiles) for (const s of ["", "-wal", "-shm"]) try { unlinkSync(f + s); } catch {}
});

describe("Helm v1 importer", () => {
  test("JSON import preserves keys, maps statuses, keeps timestamps, and is idempotent", () => {
    const core = new HelmCore({ seedDefaults: true });
    const report = importHelmV1FromJson(core, FIXTURE);
    expect(report.tasks).toEqual({ imported: 4, skipped: 0, remappedKeys: [] });
    expect(report.messages).toEqual({ imported: 3, skipped: 0, orphaned: 1 });
    expect(report.breadcrumbs).toEqual({ imported: 2, skipped: 0, orphaned: 0 });
    expect(report.statuses).toEqual({ shipped: 1, working: 1, archived: 1, ready: 1 });
    expect(report.maxKey).toBe("T-6");

    const t1 = core.getTask("T-1").task;
    expect(t1).toMatchObject({ title: "Fix login redirect", status: "shipped", createdAt: "2025-11-01T10:00:00.000Z", shippedAt: "2025-11-03T10:00:00.000Z" });
    expect(t1.pr).toMatchObject({ repo: "acme/web", number: 12, ciStatus: "passed", codexClean: true });
    const t2 = core.getTask("T-2").task;
    expect(t2).toMatchObject({ status: "working", domain: "ops", createdAt: "2025-11-02T09:00:00.000Z" });
    expect(t2.labels).toEqual(["channel:support-team-issues", "in_review"]);
    expect(t2.ownerRoleId).toBe(core.getRole("helm")?.id);
    expect(core.getTaskMeta("T-2")).toMatchObject({ source: "helm_v1", unreadCount: 1, needsAttention: true, reporter: "Mat" });
    expect(core.getTask("T-6").task.status).toBe("ready");

    const msgs = core.listTaskMessages("T-1");
    expect(msgs.map((m) => [m.authorType, m.authorName, m.createdAt])).toEqual([
      ["owner", "Olive", "2025-11-01T10:00:00.000Z"],
      ["agent", "Olive's agent", "2025-11-02T10:00:00.000Z"],
    ]);
    expect(msgs[1]?.attachments[0]).toMatchObject({ kind: "image", url: "https://example.test/shot.png" });
    expect(core.listTaskMessages("T-2")[0]?.authorType).toBe("team_member");

    const crumbs = core.getTask("T-1").breadcrumbs;
    expect(crumbs.find((b) => b.kind === "status_changed")?.payload).toMatchObject({ from: "working", to: "shipped" });
    expect(core.settings.get<string | null>("helm_v1.pref.theme", null)).toBe("dark");

    // Re-run: nothing duplicates.
    const ops = core.oplog.count();
    const again = importHelmV1FromJson(core, FIXTURE);
    expect(again.tasks).toMatchObject({ imported: 0, skipped: 4 });
    expect(again.messages).toMatchObject({ imported: 0, skipped: 3 });
    expect(again.breadcrumbs).toMatchObject({ imported: 0, skipped: 2 });
    expect(core.listTasks({ status: ["backlog", "working", "needs_decision", "parked", "ready", "shipped", "archived"] }).items).toHaveLength(4);
    expect(core.oplog.count()).toBe(ops + 1); // only the (idempotent) preference upsert

    // Incremental: a new message for an already-imported task is picked up.
    const more = importHelmV1FromJson(core, { ...FIXTURE, messages: [...(FIXTURE.messages ?? []), { id: 10, task_id: 2, role: "assistant", body: "Following up", created_at: "2025-11-05T00:00:00.000Z" }] });
    expect(more.messages.imported).toBe(1);

    // New tasks continue after the highest preserved key.
    expect(core.createTask({ title: "Post-import" }).key).toBe("T-7");
    core.close();
  });

  test("key collisions with unrelated tasks are remapped, not overwritten", () => {
    const core = new HelmCore();
    core.createTask({ title: "Native T-1" });
    const report = importHelmV1FromJson(core, { tasks: [FIXTURE.tasks[0] as HelmV1Export["tasks"][number]] });
    expect(report.tasks.remappedKeys).toEqual([{ from: "T-1", to: "T-2" }]);
    expect(core.getTask("T-1").task.title).toBe("Native T-1");
    expect(core.getTask("T-2").task.labels).toContain("helm-v1:T-1");
    core.close();
  });

  test("imports a real Helm v1 SQLite (D1) file read-only, including wrangler JSON envelopes", () => {
    const path = join(tmpdir(), `helm-v1-${crypto.randomUUID()}.sqlite`);
    tmpFiles.push(path);
    const v1 = new Database(path, { create: true });
    v1.exec("PRAGMA synchronous = OFF"); // a throwaway fixture: do not wait for the disk after every statement
    v1.exec(V1_SCHEMA);
    const now = "2025-11-01T00:00:00.000Z";
    for (const u of FIXTURE.users ?? []) {
      v1.query("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(u.id, u.email, u.name ?? "", u.role ?? "member", now, now);
    }
    for (const t of FIXTURE.tasks) {
      v1.query(
        `INSERT INTO tasks (id, display_id, title, author, channel, status, detail, pr_number, pr_title, pr_url, ci_state, codex_state,
           awaiting_owner, has_unread_reply, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(t.id, t.display_id ?? null, t.title, t.author ?? "", t.channel ?? "board", t.status ?? "backlog", t.detail ?? "",
        t.pr_number ?? null, t.pr_title ?? "", t.pr_url ?? "", t.ci_state ?? "unknown", t.codex_state ?? "unknown",
        Number(t.awaiting_owner ?? 0), Number(t.has_unread_reply ?? 0), t.created_at ?? now, t.updated_at ?? now);
    }
    for (const m of (FIXTURE.messages ?? []).filter((x) => x.task_id !== 99)) {
      v1.query("INSERT INTO messages (id, task_id, role, body, attachments, author_user_id, author_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(m.id, m.task_id, m.role, m.body, typeof m.attachments === "string" ? m.attachments : "[]", m.author_user_id ?? null, m.author_label ?? "", m.created_at ?? now);
    }
    for (const e of FIXTURE.events ?? []) {
      v1.query("INSERT INTO events (id, task_id, kind, label, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(e.id, e.task_id, e.kind, e.label ?? "", e.actor_user_id ?? null, e.created_at ?? now);
    }
    v1.close();

    const core = new HelmCore({ seedDefaults: true });
    const report = importHelmV1FromSqlite(core, path);
    expect(report.tasks.imported).toBe(4);
    expect(report.messages.imported).toBe(3);
    expect(core.getTask("T-1").task.status).toBe("shipped");
    expect(importHelmV1FromSqlite(core, path).tasks.skipped).toBe(4);

    // `wrangler d1 execute --json` shape: [{ results: [...] }]
    const enveloped = new HelmCore({ seedDefaults: true });
    const r = importHelmV1FromJson(enveloped, { tasks: [{ results: FIXTURE.tasks }], messages: { results: FIXTURE.messages } });
    expect(r.tasks.imported).toBe(4);
    expect(r.messages.imported).toBe(3);
    core.close();
    enveloped.close();
  });
});
