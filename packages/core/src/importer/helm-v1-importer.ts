import { Database } from "bun:sqlite";
import {
  newId,
  TaskPRInfo,
  type AuthorType,
  type BreadcrumbKind,
  type CiStatus,
  type TaskDomain,
  type TaskStatus,
} from "@helm/protocol";
import type { HelmCore } from "../core";
import { toJson } from "../util/rows";

/* -------------------------------------------------------------------------- */
/* Helm v1 (Cloudflare D1) row shapes — see helm/db/schema.sql                */
/* -------------------------------------------------------------------------- */

export interface HelmV1TaskRow {
  id: number;
  display_id?: string | null;
  title: string;
  author?: string | null;
  channel?: string | null;
  slack_ts?: string | null;
  slack_url?: string | null;
  posted_at?: string | number | null;
  status?: string | null;
  detail?: string | null;
  pr_number?: number | null;
  pr_title?: string | null;
  pr_url?: string | null;
  ci_state?: string | null;
  codex_state?: string | null;
  awaiting_owner?: number | boolean | null;
  has_unread_reply?: number | boolean | null;
  last_read_at?: string | number | null;
  assignee_user_id?: number | null;
  claimed_at?: string | number | null;
  /** Some exports carry labels/tags (JSON array text, an array, or comma-separated). */
  labels?: string | string[] | null;
  created_at?: string | number | null;
  updated_at?: string | number | null;
}

export interface HelmV1MessageRow {
  id: number;
  task_id: number;
  role: string; // user | assistant | system
  body: string;
  attachments?: string | unknown[] | null;
  author_user_id?: number | null;
  author_label?: string | null;
  created_at?: string | number | null;
}

export interface HelmV1EventRow {
  id: number;
  task_id: number;
  kind: string;
  label?: string | null;
  detail?: string | null;
  actor_user_id?: number | null;
  created_at?: string | number | null;
}

export interface HelmV1UserRow {
  id: number;
  email: string;
  name?: string | null;
  role?: string | null; // owner | member
}

/** A JSON export of a Helm v1 database. Each table may also be a D1 `{ results: [...] }` envelope. */
export interface HelmV1Export {
  tasks: HelmV1TaskRow[];
  messages?: HelmV1MessageRow[];
  /** Task timeline (breadcrumbs). `breadcrumbs` is accepted as an alias. */
  events?: HelmV1EventRow[];
  breadcrumbs?: HelmV1EventRow[];
  users?: HelmV1UserRow[];
  preferences?: { key: string; value: string | null }[];
}

export interface HelmV1ImportReport {
  tasks: { imported: number; skipped: number; remappedKeys: { from: string; to: string }[] };
  messages: { imported: number; skipped: number; orphaned: number };
  breadcrumbs: { imported: number; skipped: number; orphaned: number };
  preferences: number;
  statuses: Partial<Record<TaskStatus, number>>;
  /** Highest task key after import (`T-N`). */
  maxKey?: string;
}

/**
 * v1 → v2 status mapping. `implemented` is the pre-migration-004 name for
 * `shipped`; `in_review` (PR open, gates pending) maps to `working`;
 * `ready_to_merge` maps to `ready`.
 */
export const HELM_V1_STATUS_MAP: Readonly<Record<string, TaskStatus>> = {
  backlog: "backlog",
  working: "working",
  needs_decision: "needs_decision",
  in_review: "working",
  ready_to_merge: "ready",
  implemented: "shipped",
  shipped: "shipped",
  archived: "archived",
  parked: "parked",
};

const CI_MAP: Record<string, CiStatus> = { passed: "passed", failed: "failed", pending: "pending", running: "running" };
const ref = {
  task: (id: number) => `helm_v1:task:${id}`,
  msg: (id: number) => `helm_v1:msg:${id}`,
  event: (id: number) => `helm_v1:event:${id}`,
  created: (id: number) => `helm_v1:task:${id}:created`,
  pr: (id: number) => `helm_v1:task:${id}:pr`,
};

function labelsOf(raw: HelmV1TaskRow["labels"]): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? (raw.trim().startsWith("[") ? safeParse(raw) : raw.split(",")) : [];
  return list.filter((l): l is string => typeof l === "string").map((l) => l.trim()).filter(Boolean).slice(0, 50);
}

function rowsOf<T>(v: unknown): T[] {
  if (Array.isArray(v)) {
    // wrangler `d1 execute --json` returns [{ results: [...] }]
    if (v.length === 1 && v[0] && typeof v[0] === "object" && Array.isArray((v[0] as { results?: unknown }).results)) {
      return (v[0] as { results: T[] }).results;
    }
    return v as T[];
  }
  if (v && typeof v === "object" && Array.isArray((v as { results?: unknown }).results)) return (v as { results: T[] }).results;
  return [];
}

function isoOr(value: string | number | null | undefined, fallback: string): string {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return fallback;
    const ms = value > 1e11 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
  }
  const trimmed = value.trim();
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    const d = new Date(num > 1e11 ? num : num * 1000);
    return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
  }
  // D1 `datetime('now')` style "YYYY-MM-DD HH:MM:SS" is UTC.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(trimmed) ? `${trimmed.replace(" ", "T")}Z` : trimmed;
  const t = Date.parse(normalized);
  return Number.isNaN(t) ? fallback : new Date(t).toISOString();
}

function keyNumOf(row: HelmV1TaskRow): number {
  const m = /^T-([1-9]\d*)$/.exec(row.display_id ?? "");
  return m ? Number(m[1]) : row.id;
}

function prFromRow(row: HelmV1TaskRow): TaskPRInfo | undefined {
  const url = row.pr_url ?? "";
  const m = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(url);
  if (!m) return undefined;
  const parsed = TaskPRInfo.safeParse({
    repo: `${m[1]}/${m[2]}`,
    number: row.pr_number ?? Number(m[3]),
    url,
    // v1 never stored the head SHA; this placeholder keeps the PR "not ready" until re-synced.
    headSha: "unknown",
    ciStatus: CI_MAP[row.ci_state ?? ""] ?? "none",
    codexClean: row.codex_state === "clean",
  });
  return parsed.success ? parsed.data : undefined;
}

function breadcrumbKindOf(kind: string): BreadcrumbKind {
  switch (kind) {
    case "status":
      return "status_changed";
    case "claimed":
    case "unclaimed":
      return "assigned";
    case "created":
      return "task_created";
    case "comment":
      return "comment";
    default:
      return "note";
  }
}

/**
 * Import a Helm v1 export into `core`. Idempotent: every imported row carries
 * a `helm_v1:*` source ref, so re-running skips what is already present and
 * only adds new tasks / messages / events. Task keys `T-N` are preserved
 * (remapped only on collision with an unrelated task), timestamps are kept,
 * and statuses are mapped with `HELM_V1_STATUS_MAP`.
 */
export function importHelmV1FromJson(core: HelmCore, data: HelmV1Export | Record<string, unknown>): HelmV1ImportReport {
  const d = data as Record<string, unknown>;
  const tasks = rowsOf<HelmV1TaskRow>(d.tasks);
  const messages = rowsOf<HelmV1MessageRow>(d.messages);
  const events = rowsOf<HelmV1EventRow>(d.events ?? d.breadcrumbs);
  const users = new Map(rowsOf<HelmV1UserRow>(d.users).map((u) => [u.id, u]));
  const preferences = rowsOf<{ key: string; value: string | null }>(d.preferences);

  const report: HelmV1ImportReport = {
    tasks: { imported: 0, skipped: 0, remappedKeys: [] },
    messages: { imported: 0, skipped: 0, orphaned: 0 },
    breadcrumbs: { imported: 0, skipped: 0, orphaned: 0 },
    preferences: 0,
    statuses: {},
  };
  const builder = core.roles.getBySlug("builder");
  const support = core.roles.getBySlug("support");
  const fallbackNow = core.clock().toISOString();

  core.db.tx(() => {
    const taskIdMap = new Map<number, string>();

    for (const row of [...tasks].sort((a, b) => keyNumOf(a) - keyNumOf(b))) {
      const existing = core.tasks.findBySourceRef(ref.task(row.id));
      if (existing) {
        taskIdMap.set(row.id, existing.id);
        report.tasks.skipped++;
        continue;
      }
      const v1Status = (row.status ?? "backlog").toLowerCase();
      const status = HELM_V1_STATUS_MAP[v1Status] ?? "backlog";
      const createdAt = isoOr(row.created_at ?? row.posted_at, fallbackNow);
      const updatedAt = isoOr(row.updated_at, createdAt);
      const channel = row.channel ?? "board";
      const isSupport = /support/i.test(channel);
      const domain: TaskDomain = isSupport ? "ops" : "engineering";
      const assignee = row.assignee_user_id != null ? users.get(row.assignee_user_id) : undefined;
      const labels = [
        ...new Set([
          ...labelsOf(row.labels),
          ...(channel && channel !== "board" ? [`channel:${channel}`] : []),
          ...(v1Status === "in_review" ? ["in_review"] : []),
          ...(assignee ? [`assignee:${assignee.email}`] : []),
        ]),
      ];
      let keyNum: number | undefined = keyNumOf(row);
      if (core.tasks.getByKey(`T-${keyNum}`)) {
        labels.push(`helm-v1:T-${keyNum}`);
        report.tasks.remappedKeys.push({ from: `T-${keyNum}`, to: "" });
        keyNum = undefined;
      }
      const task = core.tasks.insertRaw({
        keyNum,
        title: (row.title || `Helm v1 task ${row.id}`).slice(0, 300),
        description: row.detail ?? "",
        status,
        domain,
        priority: "normal",
        ownerRoleId: (isSupport ? support : builder)?.id,
        labels,
        pr: prFromRow(row),
        createdBy: row.author || "helm_v1",
        source: "helm_v1",
        sourceRef: ref.task(row.id),
        reporter: row.author ?? "",
        unreadCount: row.has_unread_reply ? 1 : 0,
        needsAttention: !!row.awaiting_owner,
        createdAt,
        updatedAt,
        shippedAt: status === "shipped" ? updatedAt : undefined,
        archivedAt: status === "archived" ? updatedAt : undefined,
      });
      const remap = report.tasks.remappedKeys.find((r) => r.to === "");
      if (remap) remap.to = task.key;
      taskIdMap.set(row.id, task.id);
      report.tasks.imported++;
      report.statuses[status] = (report.statuses[status] ?? 0) + 1;

      core.tasks.addBreadcrumb({
        taskId: task.id,
        kind: "task_created",
        label: `Imported from Helm v1 (${row.display_id ?? `#${row.id}`}, status ${v1Status})`,
        actorId: "helm_v1",
        payload: compactPayload({ v1Id: row.id, channel, slackUrl: row.slack_url, slackTs: row.slack_ts }),
        createdAt,
        sourceRef: ref.created(row.id),
      });
      if (row.pr_url || row.pr_number) {
        core.tasks.addBreadcrumb({
          taskId: task.id,
          kind: "pr_opened",
          label: `PR${row.pr_number ? ` #${row.pr_number}` : ""}${row.pr_title ? `: ${row.pr_title}` : ""}`,
          actorId: "helm_v1",
          payload: compactPayload({ url: row.pr_url, ciState: row.ci_state, codexState: row.codex_state }),
          createdAt: updatedAt,
          sourceRef: ref.pr(row.id),
        });
      }
    }

    // Resolve tasks imported by an earlier run (messages / events may be new).
    const taskIdFor = (v1TaskId: number): string | undefined => {
      if (!taskIdMap.has(v1TaskId)) {
        const t = core.tasks.findBySourceRef(ref.task(v1TaskId));
        if (t) taskIdMap.set(v1TaskId, t.id);
      }
      return taskIdMap.get(v1TaskId);
    };

    for (const m of [...messages].sort((a, b) => a.id - b.id)) {
      const taskId = taskIdFor(m.task_id);
      if (!taskId) {
        report.messages.orphaned++;
        continue;
      }
      if (core.db.get("SELECT 1 FROM task_messages WHERE source_ref = ?", ref.msg(m.id))) {
        report.messages.skipped++;
        continue;
      }
      const user = m.author_user_id != null ? users.get(m.author_user_id) : undefined;
      const authorType: AuthorType =
        m.role === "assistant" ? "agent" : m.role === "system" ? "system" : user && user.role !== "owner" ? "team_member" : "owner";
      const thread = core.threads.ensureTaskThread(taskId);
      const id = newId("message");
      core.oplog.commit("task_messages", id, "append", {
        id,
        task_id: taskId,
        thread_id: thread.id,
        kind: "message",
        author_type: authorType,
        author_id: user?.email ?? (m.role === "assistant" ? "helm_v1:agent" : m.role === "system" ? "system" : "helm_v1:user"),
        author_name: m.author_label || user?.name || (m.role === "assistant" ? "Agent" : m.role === "system" ? "System" : ""),
        content: m.body ?? "",
        attachments_json: toJson(normalizeAttachments(m.attachments)),
        run_id: null,
        source_ref: ref.msg(m.id),
        created_at: isoOr(m.created_at, fallbackNow),
      });
      report.messages.imported++;
    }

    for (const e of [...events].sort((a, b) => a.id - b.id)) {
      const taskId = taskIdFor(e.task_id);
      if (!taskId) {
        report.breadcrumbs.orphaned++;
        continue;
      }
      if (core.db.get("SELECT 1 FROM task_breadcrumbs WHERE source_ref = ?", ref.event(e.id))) {
        report.breadcrumbs.skipped++;
        continue;
      }
      const kind = breadcrumbKindOf(e.kind);
      const user = e.actor_user_id != null ? users.get(e.actor_user_id) : undefined;
      const payload: Record<string, unknown> = { v1Kind: e.kind };
      const labelText = (e.label || e.detail || "").trim();
      const transition = /^(\w+)\s*->\s*(\w+)$/.exec(labelText);
      if (kind === "status_changed" && transition) {
        payload.from = HELM_V1_STATUS_MAP[transition[1] as string] ?? transition[1];
        payload.to = HELM_V1_STATUS_MAP[transition[2] as string] ?? transition[2];
      }
      core.tasks.addBreadcrumb({
        taskId,
        kind,
        label: labelText || e.kind,
        actorId: user?.email ?? "helm_v1",
        payload,
        createdAt: isoOr(e.created_at, fallbackNow),
        sourceRef: ref.event(e.id),
      });
      report.breadcrumbs.imported++;
    }

    for (const p of preferences) {
      if (!p.key) continue;
      core.settings.set(`helm_v1.pref.${p.key}`, p.value);
      report.preferences++;
    }
  });

  const max = core.db.get<{ m: number | null }>("SELECT MAX(key_num) AS m FROM tasks")?.m;
  if (max) report.maxKey = `T-${max}`;
  return report;
}

/** Read a Helm v1 SQLite / D1 export file (read-only) and import it. */
export function importHelmV1FromSqlite(core: HelmCore, path: string): HelmV1ImportReport {
  const src = new Database(path, { readonly: true });
  try {
    const tables = new Set(
      (src.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name),
    );
    const read = <T>(table: string, order = "id"): T[] =>
      tables.has(table) ? (src.query(`SELECT * FROM ${table} ORDER BY ${order}`).all() as T[]) : [];
    if (!tables.has("tasks")) throw new Error(`${path} has no tasks table — not a Helm v1 database`);
    return importHelmV1FromJson(core, {
      tasks: read<HelmV1TaskRow>("tasks"),
      messages: tables.has("messages") ? read<HelmV1MessageRow>("messages") : read<HelmV1MessageRow>("task_messages"),
      events: tables.has("events") ? read<HelmV1EventRow>("events") : read<HelmV1EventRow>("task_events"),
      users: read<HelmV1UserRow>("users"),
      preferences: tables.has("preferences")
        ? read<{ key: string; value: string | null }>("preferences", "key")
        : read<{ key: string; value: string | null }>("board_preferences", "key"),
    });
  } finally {
    src.close();
  }
}

function normalizeAttachments(raw: HelmV1MessageRow["attachments"]): unknown[] {
  const list = typeof raw === "string" ? safeParse(raw) : Array.isArray(raw) ? raw : [];
  return list
    .map((a, i) => {
      if (typeof a === "string") return { id: `v1-att-${i}`, kind: "link", name: a, url: a };
      if (a && typeof a === "object") {
        const o = a as Record<string, unknown>;
        const url = typeof o.url === "string" ? o.url : undefined;
        const name = typeof o.name === "string" ? o.name : (url ?? `attachment-${i}`);
        const mime = typeof o.type === "string" ? o.type : typeof o.mimeType === "string" ? o.mimeType : undefined;
        return {
          id: typeof o.id === "string" ? o.id : `v1-att-${i}`,
          kind: mime?.startsWith("image/") ? "image" : url ? "link" : "file",
          name,
          ...(url ? { url } : {}),
          ...(mime ? { mimeType: mime } : {}),
        };
      }
      return undefined;
    })
    .filter((a) => a !== undefined);
}

function safeParse(text: string): unknown[] {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function compactPayload(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));
}
