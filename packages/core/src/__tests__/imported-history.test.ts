import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { replicatedSnapshot, syncPair, testClock } from "./helpers";
import { commitImportedHistory } from "./imported-history";

const { clock } = testClock();
const seeded = () => {
  const core = new HelmCore({ seedDefaults: true, clock });
  commitImportedHistory(core);
  return core;
};

test("tasks imported from Helm v1 keep their keys, dates, links, labels, chat and history", async () => {
  const core = seeded();
  const { task, breadcrumbs } = core.getTask("T-1");
  expect(task).toMatchObject({ title: "Fix login redirect", description: "Loops after SSO", status: "shipped", createdBy: "Olive", ownerRoleId: core.getDefaultRoleId(),
    createdAt: "2025-11-01T10:00:00.000Z", shippedAt: "2025-11-03T10:00:00.000Z", labels: ["web", "assignee:owner@example.test"] });
  expect(task.pr).toMatchObject({ repo: "acme/web", number: 12, url: "https://github.com/acme/web/pull/12", ciStatus: "passed", codexClean: true });
  expect(core.getTaskMeta("T-1")).toMatchObject({ source: "helm_v1", sourceRef: "helm_v1:task:1", reporter: "Olive" });
  expect(breadcrumbs.map((b) => b.label).sort()).toEqual(["Imported from Helm v1 (T-1, status implemented)", "PR #12: Fix redirect", "working -> implemented"]);
  expect(breadcrumbs.find((b) => b.kind === "task_created")?.payload).toMatchObject({ v1Id: 1, slackUrl: "https://acme.example/archives/C1/p1" });
  expect(breadcrumbs.find((b) => b.kind === "status_changed")?.payload).toMatchObject({ from: "working", to: "shipped" });

  const messages = core.listTaskMessages("T-1");
  expect(messages.map((m) => [m.authorType, m.authorName, m.content, m.createdAt])).toEqual([
    ["owner", "Olive", "Please fix the redirect loop", "2025-11-01T10:00:00.000Z"],
    ["agent", "Olive's agent", "Fixed in PR #12", "2025-11-02T10:00:00.000Z"],
  ]);
  expect(messages[1]?.attachments).toMatchObject([{ kind: "image", url: "https://example.test/shot.png" }, { kind: "link", url: "https://example.test/a.txt" }, { kind: "file", name: "x.bin" }]);

  expect(core.getTask("T-6").task).toMatchObject({ status: "working", domain: "ops", labels: ["channel:support-team-issues", "in_review", "helm-v1:T-2"] });
  expect(core.getTaskMeta("T-6")).toMatchObject({ unreadCount: 1, needsAttention: true, reporter: "Mat" });
  expect(core.listTaskMessages("T-6")[0]).toMatchObject({ authorType: "team_member", authorName: "Mat" });
  expect(core.settings.get<string | null>("helm_v1.pref.theme", null)).toBe("dark");

  // What the app and the phone get: every row passes the method's own schema.
  const rpc = createRpcHandlers(core);
  for (const id of ["T-1", "T-6"]) expect(await dispatchRpc(rpc, { id: "1", method: "tasks.get", params: { id: core.getTask(id).task.id } })).toMatchObject({ ok: true });
  expect(await dispatchRpc(rpc, { id: "2", method: "tasks.list", params: { status: ["shipped", "working"] } })).toMatchObject({ ok: true, result: { items: [{}, {}] } });

  // They work like any other task, and new keys start after the highest one.
  core.moveTaskStatus("T-6", "ready");
  expect(core.getTask("T-6").task.status).toBe("ready");
  expect(core.createTask({ title: "New" }).key).toBe("T-7");
  core.close();
});

test("facts, memory blocks, documents and skills imported from Muse are kept, and what is still true becomes Matters", async () => {
  const core = seeded();
  expect(core.db.all("SELECT 1 FROM memory_facts")).toHaveLength(6);
  core.carryOverMemory();
  const rules = core.matters.list().items.filter((m) => m.title === "operating-rules").map((m) => core.matters.require(m.id));
  // A rule that a later version dropped is history, not a current fact.
  expect(rules.map((m) => m.summary).sort()).toEqual(["Rules", "rule:safety: Never deploy on Fridays"]);
  expect(rules.flatMap((m) => m.events.map((e) => e.body)).join()).not.toContain("sending money");
  expect((await core.matters.search({ query: "source of record for code review" })).map((m) => m.title)).toContain("code review");
  expect((await core.matters.search({ query: "Priya Head of Support" }))[0]).toMatchObject({ title: "Priya Shah", summary: "role: Head of Support" });
  expect(core.skills.getBySlug("deploys")).toMatchObject({ title: "Deploys", description: "How to deploy", builtin: false, body: expect.stringContaining("Always run migrations first") });
  const documents: [string, string][] = [];
  core.oldMemory.eachEpisode((e) => documents.push([e.occurred_at.slice(0, 10), JSON.parse(e.metadata_json).path]));
  expect(documents[0]).toEqual(["2025-10-05", "memory/2025-10-05.md"]);
  expect(documents.map(([, path]) => path).filter((path) => path === "AGENTS.md")).toHaveLength(2);
  core.close();
});

test("the next start makes Matters of imported facts and blocks once, and another pod gets everything", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-imported-"));
  try {
    const path = join(dir, "helm.db");
    const before = new HelmCore({ path, seedDefaults: true, clock });
    commitImportedHistory(before);
    before.close();

    const core = new HelmCore({ path, clock });
    const titles = ["Priya Shah", "Priya Shah", "code review", "daily:2025-10-05", "long-term-memory", "operating-rules", "operating-rules"];
    expect(core.matters.list().items.map((x) => x.title).sort()).toEqual(titles);
    const ops = core.oplog.count();
    core.carryOverMemory();
    expect(core.oplog.count()).toBe(ops);

    const other = new HelmCore({ clock });
    syncPair(core, other);
    expect(replicatedSnapshot(other)).toEqual(replicatedSnapshot(core));
    expect(other.listTaskMessages("T-1")).toHaveLength(2);
    expect(other.skills.getBySlug("deploys")).toBeDefined();
    core.close();
    other.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
