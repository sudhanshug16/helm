import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { importHelmV1FromJson } from "../importer/helm-v1-importer";
import { importMuseBundle, importMuseBundleFromDir, isSecretFileName, parseMarkdown } from "../importer/muse-importer";
import { HelmCore } from "../core";
import { replicatedSnapshot, syncPair } from "./helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TASKS = {
  users: [{ id: 1, email: "owner@example.test", name: "Olive", role: "owner" }],
  tasks: [
    { id: 1, display_id: "T-1", title: "Ship the onboarding flow", status: "shipped", channel: "board", author: "Olive",
      pr_url: "https://github.com/acme/app/pull/7", pr_number: 7, labels: '["onboarding","web"]', assignee_user_id: 1,
      created_at: "2026-03-01 10:00:00", updated_at: "2026-03-04 10:00:00" },
    { id: 2, display_id: "T-2", title: "Answer refund ticket", status: "working", channel: "support",
      created_at: "2026-03-02 09:00:00", updated_at: "2026-03-02 09:30:00" },
  ],
  messages: [
    { id: 10, task_id: 1, role: "user", body: "Please ship onboarding", created_at: "2026-03-01 10:01:00" },
    { id: 11, task_id: 1, role: "assistant", body: "PR is up", attachments: '[{"url":"https://example.test/s.png","type":"image/png"}]', created_at: "2026-03-01 11:00:00" },
    { id: 12, task_id: 2, role: "user", body: "Customer wants a refund", created_at: "2026-03-02 09:01:00" },
  ],
};
const EVENTS = [
  { id: 100, task_id: 1, kind: "status", label: "working -> in_review", created_at: "2026-03-02 10:00:00" },
  { id: 101, task_id: 1, kind: "status", label: "in_review -> shipped", created_at: "2026-03-04 10:00:00" },
  { id: 102, task_id: 2, kind: "comment", label: "Asked finance", created_at: "2026-03-02 09:20:00" },
];

const MEMORY_MD = `# Long-term memory

## Systems
- Linear is the source of record for engineering tasks
- Source of record for customer refunds: Stripe dashboard
- Deploy target: Fly.io

## Lessons
- The staging DB resets every Sunday night
`;

const AGENTS_MD = `# Operating rules

## Safety
- Never push to main without a green CI run
- Always ask the owner before sending money

## Style
- Keep PR descriptions short
`;

const SKILL_MD = `---
name: release-notes
description: How to write weekly release notes
role: builder
---
# Release notes

## Steps
- Collect merged PRs from the last 7 days
- Group by product area
- Never mention unreleased features
`;

const PERSON_MD = `# Priya Shah

- Role: Head of Support
- Timezone: Asia/Kolkata
- Prefers async updates over calls
- Works closely with [[Marco]]
`;

const DAILY_MD = `# 2026-03-05

- Talked to [[Priya Shah]] about refunds
- Decided: refunds above $500 need owner approval
`;

function writeTree(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function exportDir(extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "muse-export-"));
  dirs.push(root);
  writeTree(root, {
    "tasks.json": JSON.stringify(TASKS),
    "events.json": JSON.stringify(EVENTS),
    "MEMORY.md": MEMORY_MD,
    "AGENTS.md": AGENTS_MD,
    "USER.md": "# Owner\n\n- Name: Olive\n- Prefers concise answers\n",
    "owner-queue.md": "# Owner queue\n\n## Waiting\n- Approve Q2 budget\n",
    "custom-skills/release-notes/SKILL.md": SKILL_MD,
    "memory/people/priya-shah.md": PERSON_MD,
    "memory/2026-03-05.md": DAILY_MD,
    "README.txt": "not imported",
    // Secrets: refused by name, never read.
    ".env": "OPENAI_API_KEY=sk-live-should-never-be-read",
    "slack-token.txt": "xoxb-should-never-be-read",
    "credentials.json": '{"password":"hunter2"}',
    "certs/server.pem": "-----BEGIN PRIVATE KEY-----",
    "config/api_key.txt": "abc",
    "memory/people/secret-santa.md": "# Secret santa\n- should be skipped by name",
    ...extra,
  });
  return root;
}

const countRows = (core: HelmCore, sql: string, ...params: string[]) => core.db.get<{ n: number }>(sql, ...params)?.n ?? 0;

describe("secret file filter", () => {
  test("refuses obvious secret files by name only", () => {
    for (const name of [".env", ".env.local", "prod.env", "slack-token.txt", "GITHUB_TOKEN", "client_secret.json", "credentials.json",
      "server.pem", "api_key.txt", "apikey", "privkey.pem", "keys.json", "id_rsa", "id_ed25519.pub", ".npmrc", "passwords.md"]) {
      expect(isSecretFileName(name)).toBe(true);
    }
    for (const name of ["MEMORY.md", "AGENTS.md", "SKILL.md", "keyboard-shortcuts.md", "monkey.md", "turkey-trip.md", "tasks.json", "2026-03-05.md"]) {
      expect(isSecretFileName(name)).toBe(false);
    }
  });
});

describe("markdown parsing", () => {
  test("headings, frontmatter, bullets, links; code fences ignored", () => {
    const doc = parseMarkdown(`---\nname: x\nrole: builder\n---\n# Title\n## A\n- one **bold**\n\`\`\`\n- not a bullet\n\`\`\`\n### B\n1. two [[Link|alias]]\n`);
    expect(doc.title).toBe("Title");
    expect(doc.frontmatter).toEqual({ name: "x", role: "builder" });
    expect(doc.bullets.map((b) => [b.section, b.text])).toEqual([[["A"], "one bold"], [["A", "B"], "two alias"]]);
    expect(doc.links).toEqual(["Link"]);
  });
});

describe("Muse bundle import", () => {
  test("imports tasks, breadcrumbs, core docs, skills and memory notes into all tiers — idempotently", () => {
    const core = new HelmCore({ seedDefaults: true });
    const root = exportDir();
    const first = importMuseBundleFromDir(core, root);

    expect(first).toMatchObject({ tasksImported: 2, tasksSkipped: 0, messagesImported: 3, breadcrumbsImported: 3, workingBlocksUpdated: 4, skillsUpserted: 1, documentsUnchanged: 0 });
    expect(first.warnings).toEqual([]);
    expect(first.skippedSecretFiles.sort()).toEqual([".env", "certs/server.pem", "config/api_key.txt", "credentials.json", "memory/people/secret-santa.md", "slack-token.txt"]);
    // 7 markdown documents → 6 lossless episodes (the SKILL.md becomes a skill, not memory).
    expect(first.episodesImported).toBe(6);
    expect(first.factsImported).toBeGreaterThan(15);

    // Tasks + messages + breadcrumbs (v1 events) with labels, PR and attachments.
    const t1 = core.tasks.getByKey("T-1")!;
    expect(t1).toMatchObject({ status: "shipped", createdBy: "Olive" });
    expect(core.db.get("SELECT source, reporter, source_ref FROM tasks WHERE id = ?", t1.id)).toEqual({ source: "helm_v1", reporter: "Olive", source_ref: "helm_v1:task:1" });
    expect(t1.labels).toEqual(expect.arrayContaining(["onboarding", "web", "assignee:owner@example.test"]));
    expect(t1.pr?.number).toBe(7);
    expect(core.tasks.listMessages(t1.id).find((m) => m.content === "PR is up")?.attachments[0]).toMatchObject({ kind: "image" });
    const crumbs = core.db.all<{ kind: string; label: string }>("SELECT kind, label FROM task_breadcrumbs WHERE task_id = ? ORDER BY created_at", t1.id);
    expect(crumbs.map((c) => c.label)).toEqual(expect.arrayContaining(["working -> in_review", "in_review -> shipped"]));

    // Tier 1: lossless episodes, FTS-searchable right away.
    const memoryEpisode = core.db.get<{ content: string; kind: string }>("SELECT content, kind FROM memory_episodes WHERE json_extract(metadata_json, '$.path') = 'MEMORY.md'");
    expect(memoryEpisode).toEqual({ content: MEMORY_MD, kind: "core_doc" });
    const fts = core.db.all<{ id: string }>("SELECT rowid AS id FROM memory_episodes_fts WHERE memory_episodes_fts MATCH 'staging'");
    expect(fts.length).toBe(1);

    // Tier 3: working blocks.
    const global = core.memory.listWorkingBlocks({ scope: "global" }).blocks;
    expect(global.find((b) => b.label === "operating-rules")?.content).toContain("Never push to main");
    expect(global.find((b) => b.label === "long-term-memory")?.content).toContain("Linear is the source of record");
    expect(global.map((b) => b.label)).toEqual(expect.arrayContaining(["user-profile", "owner-queue"]));
    // SKILL.md → a first-class skill (no guide:* block, no guide facts).
    const skill = core.skills.getBySlug("release-notes")!;
    expect(skill).toMatchObject({ slug: "release-notes", builtin: false });
    expect(skill.body).toContain("Group by product area");
    expect(skill.body).toContain("Never mention unreleased features");
    expect(core.db.get("SELECT 1 AS x FROM working_memory_blocks WHERE label LIKE 'guide:%'")).toBeUndefined();

    // Tier 2: rules, source_of_record declarations, entity facts with section provenance.
    expect(core.memory.getSourceOfRecord("engineering tasks")?.object).toBe("Linear");
    expect(core.memory.getSourceOfRecord("customer refunds")?.object).toBe("Stripe dashboard");
    const rules = core.memory.getCurrentFacts({ entity: "operating-rules", predicate: "rule:safety" });
    expect(rules.map((f) => f.object).sort()).toEqual(["Always ask the owner before sending money", "Never push to main without a green CI run"]);
    expect(rules.every((f) => f.factType === "rule")).toBe(true);
    expect(core.memory.getCurrentFacts({ entity: "long-term-memory", predicate: "systems.deploy-target" })[0]?.object).toBe("Fly.io");
    expect(core.db.get("SELECT 1 AS x FROM memory_facts WHERE entity LIKE 'guide:%'")).toBeUndefined();
    expect(core.memory.getCurrentFacts({ entity: "Priya Shah", predicate: "role" })[0]?.object).toBe("Head of Support");
    expect(core.memory.getCurrentFacts({ entity: "Priya Shah", predicate: "is_a" })[0]?.object).toBe("person");
    expect(core.memory.getCurrentFacts({ entity: "Priya Shah", predicate: "mentions" })[0]?.object).toBe("Marco");
    expect(core.memory.getCurrentFacts({ entity: "daily:2026-03-05", predicate: "mentions" })[0]?.object).toBe("Priya Shah");
    // Provenance: every fact the doc produced is tagged with its file + section + line.
    const meta = JSON.parse(core.db.get<{ m: string }>("SELECT metadata_json AS m FROM memory_episodes WHERE json_extract(metadata_json, '$.path') = 'AGENTS.md'")!.m);
    expect(meta.provenance).toContainEqual({ factId: rules[0]!.id, section: "AGENTS.md#safety", line: expect.any(Number) });
    // Daily notes are dated by their filename.
    expect(core.db.get<{ at: string }>("SELECT occurred_at AS at FROM memory_episodes WHERE kind = 'daily_note'")?.at).toBe("2026-03-05T00:00:00.000Z");

    // Re-running changes nothing.
    const ops = core.oplog.count();
    const second = importMuseBundleFromDir(core, root);
    expect(second).toMatchObject({ tasksImported: 0, tasksSkipped: 2, messagesImported: 0, breadcrumbsImported: 0, episodesImported: 0,
      factsImported: 0, workingBlocksUpdated: 0, skillsUpserted: 0, documentsUnchanged: 7, factsRetracted: 0 });
    expect(core.oplog.count()).toBe(ops);
    expect(countRows(core, "SELECT COUNT(*) AS n FROM memory_episodes WHERE json_extract(metadata_json, '$.source') = 'muse'")).toBe(6);

    // A changed SKILL.md updates the skill in place.
    writeFileSync(join(root, "custom-skills/release-notes/SKILL.md"), SKILL_MD.replace("Group by product area", "Group by customer impact"));
    expect(importMuseBundleFromDir(core, root)).toMatchObject({ skillsUpserted: 1, episodesImported: 0 });
    expect(core.skills.getBySlug("release-notes")?.body).toContain("Group by customer impact");
    expect(core.skills.list().filter((sk) => sk.slug === "release-notes")).toHaveLength(1);
  });

  test("a changed guide becomes a new version: block updated, dropped rules retracted, history kept", async () => {
    const core = new HelmCore();
    const root = exportDir();
    importMuseBundleFromDir(core, root);
    const before = core.memory.getCurrentFacts({ entity: "operating-rules", predicate: "rule:safety" });
    const dropped = before.find((f) => f.object.startsWith("Always ask"))!;

    writeFileSync(join(root, "AGENTS.md"), AGENTS_MD.replace("- Always ask the owner before sending money\n", "- Never share customer data outside the company\n"));
    const r = importMuseBundleFromDir(core, root);
    expect(r).toMatchObject({ episodesImported: 1, workingBlocksUpdated: 1, factsImported: 1, factsRetracted: 1, documentsUnchanged: 6 });

    const now = core.memory.getCurrentFacts({ entity: "operating-rules", predicate: "rule:safety" }).map((f) => f.object).sort();
    expect(now).toEqual(["Never push to main without a green CI run", "Never share customer data outside the company"]);
    expect(core.memory.getFact(dropped.id)?.validUntil).toBeString();
    const block = core.memory.getWorkingBlock({ scope: "global", scopeId: "global", label: "operating-rules" })!;
    expect(block.version).toBe(1);
    expect(block.content).toContain("Never share customer data");
    const versions = core.db.all<{ v: number }>("SELECT json_extract(metadata_json, '$.version') AS v FROM memory_episodes WHERE json_extract(metadata_json, '$.path') = 'AGENTS.md' ORDER BY v");
    expect(versions.map((x) => x.v)).toEqual([1, 2]);
    expect((await core.memory.searchEpisodes("customer data")).length).toBeGreaterThan(0);
  });

  test("structured JSON bundle with a .sqlite board; imported work replicates to a new pod", () => {
    const core = new HelmCore({ seedDefaults: true });
    const root = mkdtempSync(join(tmpdir(), "muse-sqlite-"));
    dirs.push(root);
    const db = new Database(join(root, "board.sqlite"));
    db.run("CREATE TABLE tasks (id INTEGER PRIMARY KEY, display_id TEXT, title TEXT, status TEXT, channel TEXT, created_at TEXT, updated_at TEXT)");
    db.run("CREATE TABLE events (id INTEGER PRIMARY KEY, task_id INTEGER, kind TEXT, label TEXT, created_at TEXT)");
    db.run("INSERT INTO tasks VALUES (5, 'T-5', 'From sqlite', 'backlog', 'board', '2026-01-01 00:00:00', '2026-01-01 00:00:00')");
    db.run("INSERT INTO events VALUES (1, 5, 'comment', 'first note', '2026-01-01 00:05:00')");
    db.close();
    writeFileSync(join(root, "notes.db.bak"), "ignored");
    const fromDir = importMuseBundleFromDir(core, root);
    expect(fromDir).toMatchObject({ tasksImported: 1, breadcrumbsImported: 1 });

    const bundle = importMuseBundle(core, {
      tasks: { tasks: [{ id: 9, display_id: "T-9", title: "From JSON bundle", status: "working" }], breadcrumbs: [{ id: 2, task_id: 9, kind: "comment", label: "hi" }] },
      files: [
        { path: "AGENTS.md", content: AGENTS_MD },
        { path: "custom-skills/support-triage/SKILL.md", content: "# Support triage\n- Always tag the customer tier\n" },
        { path: "memory/people/marco.md", content: "# Marco\n- Team: Platform\n" },
        { path: "secrets/token.json", content: "{}" },
      ],
    });
    expect(bundle).toMatchObject({ tasksImported: 1, breadcrumbsImported: 1, episodesImported: 2, skillsUpserted: 1, skippedSecretFiles: ["secrets/token.json"] });
    // SKILL.md files become global skills (Helm is one agent; no role-scoped guides).
    expect(core.skills.getBySlug("support-triage")).toMatchObject({ title: "Support triage", builtin: false });

    // Everything went through the op log, so a fresh pod converges on it.
    const pod2 = new HelmCore({ seedDefaults: false });
    syncPair(core, pod2);
    expect(replicatedSnapshot(pod2)).toEqual(replicatedSnapshot(core));
    expect(pod2.memory.getCurrentFacts({ entity: "Marco", predicate: "team" })[0]?.object).toBe("Platform");
  });

  test("errors and odd inputs are reported, not fatal", () => {
    const core = new HelmCore();
    expect(() => importMuseBundleFromDir(core, "/definitely/not/here")).toThrow("No such directory");
    const root = exportDir({ "helm-v1.json": "{ not json", "other.sqlite": "garbage" });
    const r = importMuseBundleFromDir(core, root);
    expect(r.tasksImported).toBe(2);
    expect(r.warnings.some((w) => w.startsWith("helm-v1.json"))).toBe(true);
    expect(r.warnings.some((w) => w.startsWith("other.sqlite"))).toBe(true);
  });
});

describe("Helm v1 importer at scale", () => {
  test("500 tasks + 1,500 messages + 1,500 breadcrumbs import fast, once, through the op log", () => {
    const core = new HelmCore();
    const tasks = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, display_id: `T-${i + 1}`, title: `Task ${i + 1}`,
      status: ["working", "shipped", "backlog", "in_review"][i % 4]!, channel: i % 5 ? "board" : "support",
      created_at: "2026-01-01 10:00:00", pr_url: i % 3 ? null : `https://github.com/acme/app/pull/${i + 1}` }));
    const messages = Array.from({ length: 1500 }, (_, i) => ({ id: i + 1, task_id: (i % 500) + 1, role: i % 2 ? "assistant" : "user", body: `message ${i}` }));
    const breadcrumbs = Array.from({ length: 1500 }, (_, i) => ({ id: i + 1, task_id: (i % 500) + 1, kind: "status", label: "working -> shipped" }));
    const started = process.cpuUsage(); // CPU time: other work on the machine must not count
    const r = importHelmV1FromJson(core, { tasks, messages, breadcrumbs });
    const used = process.cpuUsage(started);
    expect(r.tasks.imported).toBe(500);
    expect(r.messages.imported).toBe(1500);
    expect(r.breadcrumbs.imported).toBe(1500);
    expect((used.user + used.system) / 1000).toBeLessThan(5000);
    const ops = core.oplog.count();
    expect(ops).toBeGreaterThan(3500);
    const again = importHelmV1FromJson(core, { tasks, messages, breadcrumbs });
    expect(again).toMatchObject({ tasks: { imported: 0, skipped: 500 }, messages: { imported: 0, skipped: 1500 }, breadcrumbs: { imported: 0, skipped: 1500 } });
    expect(core.oplog.count()).toBe(ops);
  }, 20_000); // the volume is the point, and it takes 1-2 s of CPU
});
