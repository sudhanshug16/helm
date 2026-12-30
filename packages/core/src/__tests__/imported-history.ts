import { newId, skillIdForSlug } from "@helm/protocol";
import type { HelmCore } from "../core";

/** Rows as the importers that Helm once had (Helm v1 boards, Muse exports) stored them. Nothing writes these any more. */
export function commitImportedHistory(core: HelmCore): void {
  const role = core.getDefaultRoleId() ?? null;
  const day = (n: number) => `2025-11-0${n}T10:00:00.000Z`;

  const task = (v1Id: number, keyNum: number, row: Record<string, unknown>) => {
    const id = newId("task");
    core.oplog.commit("tasks", id, "upsert", {
      id, key_num: keyNum, description: "", domain: "engineering", priority: "normal", project_id: null, source: "helm_v1",
      source_ref: `helm_v1:task:${v1Id}`, origin_json: null, reporter: "", created_by: "helm_v1", assigned_role_id: role, assignee_role_ids_json: "[]",
      thread_id: null, parent_task_id: null, labels_json: "[]", pr_json: null, due_at: null, unread_count: 0, needs_attention: 0,
      created_at: day(1), updated_at: day(3), shipped_at: null, archived_at: null, ...row,
    });
    return id;
  };
  const crumb = (taskId: string, sourceRef: string, kind: string, label: string, payload: Record<string, unknown>, at: string) => {
    const id = newId("breadcrumb");
    core.oplog.commit("task_breadcrumbs", id, "append", {
      id, task_id: taskId, kind, label, actor_id: "helm_v1", payload_json: JSON.stringify(payload), source_ref: sourceRef, created_at: at,
    });
  };
  const message = (taskId: string, v1Id: number, author: [type: string, id: string, name: string], content: string, attachments: unknown[], at: string) => {
    const id = newId("message");
    core.oplog.commit("task_messages", id, "append", {
      id, task_id: taskId, thread_id: core.threads.ensureTaskThread(taskId).id, kind: "message", author_type: author[0], author_id: author[1], author_name: author[2],
      content, attachments_json: JSON.stringify(attachments), run_id: null, source_ref: `helm_v1:msg:${v1Id}`, created_at: at,
    });
  };

  const shipped = task(1, 1, {
    title: "Fix login redirect", description: "Loops after SSO", status: "shipped", reporter: "Olive", created_by: "Olive", shipped_at: day(3),
    labels_json: '["web","assignee:owner@example.test"]',
    pr_json: JSON.stringify({ repo: "acme/web", number: 12, url: "https://github.com/acme/web/pull/12", headSha: "unknown", ciStatus: "passed", codexClean: true,
      hasUxChanges: false, screenshotsAttached: false, deployStatus: "none" }),
  });
  crumb(shipped, "helm_v1:task:1:created", "task_created", "Imported from Helm v1 (T-1, status implemented)",
    { v1Id: 1, channel: "board", slackUrl: "https://acme.example/archives/C1/p1", slackTs: "1.1" }, day(1));
  crumb(shipped, "helm_v1:task:1:pr", "pr_opened", "PR #12: Fix redirect", { url: "https://github.com/acme/web/pull/12", ciState: "passed", codexState: "clean" }, day(3));
  crumb(shipped, "helm_v1:event:1", "status_changed", "working -> implemented", { v1Kind: "status", from: "working", to: "shipped" }, day(3));
  message(shipped, 1, ["owner", "owner@example.test", "Olive"], "Please fix the redirect loop", [], day(1));
  message(shipped, 2, ["agent", "helm_v1:agent", "Olive's agent"], "Fixed in PR #12", [
    { id: "v1-att-0", kind: "image", name: "shot.png", url: "https://example.test/shot.png", mimeType: "image/png" },
    { id: "v1-att-1", kind: "link", name: "https://example.test/a.txt", url: "https://example.test/a.txt" },
    { id: "v1-att-2", kind: "file", name: "x.bin" },
  ], day(2));

  // Its v1 key was taken here, so it got another one and a label that says which it had.
  const support = task(2, 6, {
    title: "Customer cannot export CSV", status: "working", domain: "ops", reporter: "Mat", created_by: "Mat", unread_count: 1, needs_attention: 1,
    labels_json: '["channel:support-team-issues","in_review","helm-v1:T-2"]',
  });
  message(support, 3, ["team_member", "mate@example.test", "Mat"], "Repro attached", [], day(2));
  core.settings.set("helm_v1.pref.theme", "dark");

  const fact = (entity: string, predicate: string, object: string, type: string, validUntil: string | null = null) => {
    const id = newId("memory");
    core.oplog.commit("memory_facts", id, "upsert", {
      id, entity, predicate, object, fact_type: type, scope_role_id: null, scope_project_id: null, confidence: 1, provenance_json: "[]",
      valid_from: day(4), valid_until: validUntil, ingested_at: day(4), superseded_by: null,
    });
    return id;
  };
  const document = (path: string, kind: string, title: string, version: number, content: string, factIds: string[], at: string) => {
    const id = newId("memory");
    core.oplog.commit("memory_episodes", id, "append", {
      id, kind, role_id: null, task_id: null, project_id: null, thread_id: null, actor: "muse", content,
      metadata_json: JSON.stringify({ source: "muse", sourceKey: `muse:${path}`, path, contentHash: "0".repeat(64), docKind: kind, title, version, factIds,
        provenance: factIds.map((factId) => ({ factId, section: `${path}#safety`, line: 4 })) }),
      occurred_at: at, created_at: day(4),
    });
  };
  const block = (label: string, content: string) => {
    const id = newId("block");
    core.oplog.commit("working_memory_blocks", id, "upsert", {
      id, scope: "global", scope_id: "global", label, content, version: 1, updated_by: "muse_import", updated_at: day(4),
    });
  };

  const rule = fact("operating-rules", "rule:safety", "Never deploy on Fridays", "rule");
  const dropped = fact("operating-rules", "rule:safety", "Always ask before sending money", "rule", day(5));
  document("AGENTS.md", "core_doc", "Rules", 1, "# Rules\n\n## Safety\n- Never deploy on Fridays\n- Always ask before sending money\n", [rule, dropped], day(4));
  document("AGENTS.md", "core_doc", "Rules", 2, "# Rules\n\n## Safety\n- Never deploy on Fridays\n", [rule], day(5));
  block("operating-rules", "# Rules\n\n## Safety\n- Never deploy on Fridays");
  document("MEMORY.md", "core_doc", "Memory", 1, "# Memory\n- GitHub is the source of record for code review\n- The staging DB resets every Sunday\n",
    [fact("code review", "source_of_record", "GitHub", "source_of_record")], day(4));
  block("long-term-memory", "# Memory\n- GitHub is the source of record for code review\n- The staging DB resets every Sunday");
  document("memory/people/priya.md", "person_note", "Priya Shah", 1, "# Priya Shah\n- Role: Head of Support\n",
    [fact("Priya Shah", "is_a", "person", "entity"), fact("Priya Shah", "role", "Head of Support", "entity")], day(4));
  document("memory/2025-10-05.md", "daily_note", "2025-10-05", 1, "# 2025-10-05\n- Talked to [[Priya Shah]] about refunds\n",
    [fact("daily:2025-10-05", "mentions", "Priya Shah", "entity")], "2025-10-05T00:00:00.000Z");

  const skill = skillIdForSlug("deploys");
  core.oplog.commit("skills", skill, "upsert", {
    id: skill, slug: "deploys", title: "Deploys", description: "How to deploy", body: "---\nname: deploys\n---\n# Deploys\n- Always run migrations first",
    builtin: 0, scope_tools_json: null, default_effort: null, archived_at: null, created_at: day(4), updated_at: day(4),
  });
}
