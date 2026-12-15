import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonSystemMethods } from "@helm/protocol";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  cleanupDirs();
});

test("importer.muse_bundle imports a pod-local export directory idempotently and syncs to a joining pod", async () => {
  const a = await startDaemon({ config: { podName: "jalebi" } });
  const b = await startDaemon({ config: { podName: "laptop" } });
  started.push(a, b);
  const root = mkdtempSync(join(tmpdir(), "muse-handoff-"));
  dirs.push(root);
  mkdirSync(join(root, "custom-skills", "deploys"), { recursive: true });
  mkdirSync(join(root, "memory", "people"), { recursive: true });
  writeFileSync(join(root, "tasks.json"), JSON.stringify({ tasks: [{ id: 1, display_id: "T-1", title: "Imported task", status: "working" }],
    messages: [{ id: 1, task_id: 1, role: "user", body: "hello" }], events: [{ id: 1, task_id: 1, kind: "comment", label: "noted" }] }));
  writeFileSync(join(root, "MEMORY.md"), "# Memory\n- GitHub is the source of record for code review\n");
  writeFileSync(join(root, "AGENTS.md"), "# Rules\n- Never deploy on Fridays\n");
  writeFileSync(join(root, "custom-skills", "deploys", "SKILL.md"), "---\nrole: builder\n---\n# Deploys\n- Always run migrations first\n");
  writeFileSync(join(root, "memory", "people", "sam.md"), "# Sam\n- Role: Designer\n");
  writeFileSync(join(root, ".env"), "SECRET=1");

  const summary = DaemonSystemMethods["importer.muse_bundle"].output.parse(await a.rpc("importer.muse_bundle", { dirPath: root }));
  expect(summary).toMatchObject({ tasksImported: 1, messagesImported: 1, breadcrumbsImported: 1, episodesImported: 3, workingBlocksUpdated: 2, skillsUpserted: 1, skippedSecretFiles: [".env"] });
  // custom-skills/*/SKILL.md lands as a first-class skill, readable through skills.get.
  expect((await a.rpc("skills.get", { slug: "deploys" })).skill).toMatchObject({ title: "Deploys", builtin: false });
  expect(summary.factsImported).toBeGreaterThanOrEqual(4);

  const again = DaemonSystemMethods["importer.muse_bundle"].output.parse(await a.rpc("importer.muse_bundle", { dirPath: root }));
  expect(again).toMatchObject({ tasksImported: 0, tasksSkipped: 1, episodesImported: 0, factsImported: 0, workingBlocksUpdated: 0, documentsUnchanged: 4 });

  // The same import over HTTP, as a structured bundle.
  const res = await fetch(`${a.url}/api/import/muse-bundle`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}` },
    body: JSON.stringify({ files: [{ path: "TOOLS.md", content: "# Tools\n- Use gh for GitHub\n" }] }),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, summary: { episodesImported: 1, workingBlocksUpdated: 1 } });
  const missing = await fetch(`${a.url}/api/import/muse-bundle`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}` },
    body: JSON.stringify({ dirPath: join(root, "nope") }),
  });
  expect(missing.status).toBe(404);

  // Imported history replicates to a newly paired pod.
  await b.rpc("mesh.add_peer", { url: a.url });
  const blocks = (await b.rpc("memory.blocks.list", {})).blocks as { label: string }[];
  expect(blocks.map((x) => x.label)).toEqual(expect.arrayContaining(["operating-rules", "long-term-memory", "tools"]));
  expect((await b.rpc("skills.get", { slug: "deploys" })).skill.body).toContain("Always run migrations first");
  const tasks = (await b.rpc("tasks.list", {})).items as { key: string; title: string }[];
  expect(tasks).toContainEqual(expect.objectContaining({ key: "T-1", title: "Imported task" }));
  const hits = (await b.rpc("memory.search", { query: "Fridays deploy" })).hits as { fact: { object: string } }[];
  expect(hits.some((h) => h.fact.object === "Never deploy on Fridays")).toBe(true);
});
