import {
  cleanName,
  IssueReportInputSchema,
  ulid,
  type IssueAttachment,
  type IssueKind,
  type IssueReport,
  type IssueSeverity,
  type IssueStatus,
} from "@helm/protocol";
import type { z } from "zod";
import type { SqlParam } from "../db/database";
import { notFound } from "../util/errors";
import { bool, compact, opt, parseJson, placeholders, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface IssueReportRow {
  id: string;
  kind: string;
  severity: string;
  title: string;
  description: string;
  automation_id: string | null;
  run_id: string | null;
  mcp_server_id: string | null;
  mcp_tool: string | null;
  attachments_json: string;
  user_id: string | null;
  device_id: string | null;
  status: string;
  synced_to_hub: number;
  created_at: string;
  updated_at: string;
}

export interface IssueReportListQuery {
  status?: readonly IssueStatus[];
  kind?: IssueKind;
  automationId?: string;
  limit?: number;
}

export interface IssueReportCreateOptions {
  userId?: string;
  deviceId?: string;
}

/** Prefix of issue report ids (`iss_<ULID>`). */
export const ISSUE_ID_PREFIX = "iss";

const MAX_LIST_LIMIT = 500;

function rowToIssue(r: IssueReportRow): IssueReport {
  return compact({
    id: r.id,
    kind: r.kind as IssueKind,
    severity: r.severity as IssueSeverity,
    title: r.title,
    description: r.description,
    automationId: opt(r.automation_id),
    runId: opt(r.run_id),
    mcpServerId: opt(r.mcp_server_id),
    mcpTool: opt(r.mcp_tool),
    attachments: parseJson<IssueAttachment[]>(r.attachments_json, []),
    userId: opt(r.user_id),
    deviceId: opt(r.device_id),
    status: r.status as IssueStatus,
    syncedToHub: bool(r.synced_to_hub),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
}

/** Pod-local issue reports (`issue_reports`), queued for upload to Helm Hub. Not replicated. */
export class IssueReportsRepository {
  constructor(private readonly ctx: CoreContext) {}

  /** Validates `input` (applying schema defaults such as `attachments: []`). */
  create(input: z.input<typeof IssueReportInputSchema>, opts: IssueReportCreateOptions = {}): IssueReport {
    const issue = IssueReportInputSchema.parse(input);
    const now = nowOf(this.ctx);
    const id = `${ISSUE_ID_PREFIX}_${ulid(this.ctx.clock().getTime())}`;
    this.ctx.db.run(
      `INSERT INTO issue_reports
         (id, kind, severity, title, description, automation_id, run_id, mcp_server_id, mcp_tool, attachments_json,
          user_id, device_id, status, synced_to_hub, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)`,
      id,
      issue.kind,
      issue.severity,
      cleanName(issue.title, 200),
      issue.description,
      issue.automationId ?? null,
      issue.runId ?? null,
      issue.mcpServerId ?? null,
      issue.mcpTool ?? null,
      toJson(issue.attachments),
      opts.userId ?? null,
      opts.deviceId ?? null,
      now,
      now,
    );
    return this.require(id);
  }

  get(id: string): IssueReport | undefined {
    const row = this.ctx.db.get<IssueReportRow>("SELECT * FROM issue_reports WHERE id = ?", id);
    return row ? rowToIssue(row) : undefined;
  }

  require(id: string): IssueReport {
    const issue = this.get(id);
    if (!issue) throw notFound("issue report", id);
    return issue;
  }

  /** Newest first. */
  list(q: IssueReportListQuery = {}): IssueReport[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.status?.length) {
      where.push(`status IN (${placeholders(q.status.length)})`);
      params.push(...q.status);
    }
    if (q.kind) {
      where.push("kind = ?");
      params.push(q.kind);
    }
    if (q.automationId) {
      where.push("automation_id = ?");
      params.push(q.automationId);
    }
    const limit = Math.min(Math.max(1, q.limit ?? 100), MAX_LIST_LIMIT);
    const sql = `SELECT * FROM issue_reports ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                 ORDER BY created_at DESC, id DESC LIMIT ?`;
    return this.ctx.db.all<IssueReportRow>(sql, ...params, limit).map(rowToIssue);
  }

  updateStatus(id: string, status: IssueStatus): IssueReport {
    const res = this.ctx.db.run(
      "UPDATE issue_reports SET status = ?, updated_at = ? WHERE id = ?",
      status,
      nowOf(this.ctx),
      id,
    );
    if (res.changes === 0) throw notFound("issue report", id);
    return this.require(id);
  }

  /** Oldest first, so uploads preserve filing order. */
  listUnsynced(limit = 50): IssueReport[] {
    return this.ctx.db
      .all<IssueReportRow>(
        "SELECT * FROM issue_reports WHERE synced_to_hub = 0 ORDER BY created_at ASC, id ASC LIMIT ?",
        Math.min(Math.max(1, limit), MAX_LIST_LIMIT),
      )
      .map(rowToIssue);
  }

  /** Mark issues as uploaded to Helm Hub; returns the number updated. */
  markSynced(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    return this.ctx.db.run(
      `UPDATE issue_reports SET synced_to_hub = 1 WHERE synced_to_hub = 0 AND id IN (${placeholders(ids.length)})`,
      ...ids,
    ).changes;
  }
}
