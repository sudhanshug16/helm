import { afterAll, describe, expect, test } from "bun:test";
import { getLocalMeta, HelmCore } from "@helm/core";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oldBlock, oldEpisode, oldFact } from "../../../core/src/__tests__/old-memory";
import { EPISODES_FILE, OldMemoryKeeper } from "../memory/old-memory";
import { silentLogger } from "../util/log";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "helm-keeper-"));
const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
  rmSync(root, { recursive: true, force: true });
});

function dataDir(name: string): { dir: string; file: string } {
  const dir = join(root, name);
  mkdirSync(dir);
  return { dir, file: join(dir, EPISODES_FILE) };
}
/** One start of Helm on this data. */
function start(core: HelmCore, dir: string): string[] {
  const keeper = new OldMemoryKeeper({ core, dataDir: dir, logger: silentLogger });
  keeper.stop();
  return keeper.problems;
}

describe("episodes file", () => {
  test("holds every episode completely, by date, for the owner only", () => {
    const { dir, file } = dataDir("all");
    const core = new HelmCore();
    const project = core.createProject({ name: "Ops" });
    const task = core.createTask({ title: "Ship it", projectId: project.id });
    const tricky = "# Living guide\r\n<!-- episode mem_x -->\n## 2020-01-01\n\n- नमस्ते 🎉\n";
    const ids = [
      oldEpisode(core, "second", { occurred_at: "2026-02-02T10:30:00.000Z", actor: "muse\n## no heading", task_id: task.id, project_id: project.id }),
      oldEpisode(core, tricky, { occurred_at: "2026-01-01T09:00:00.000Z", kind: "core_doc", metadata_json: '{"title":"MEMORY.md"}' }),
      oldEpisode(core, "", { occurred_at: "some day", metadata_json: "{broken" }),
      oldEpisode(core, `${"long ".repeat(400_000)}end`, { occurred_at: "2026-02-02T11:00:00.000Z" }),
    ];
    expect(start(core, dir)).toEqual([]);
    const text = readFileSync(file, "utf8");
    for (const id of ids) expect(text.split(`\n<!-- episode ${id} -->\n`)).toHaveLength(2);
    expect(text.match(/^## .*$/gm)).toEqual(["## 2026-01-01", "## 2026-02-02", "## Unknown date"]);
    expect(text).toContain("### 09:00 · core_doc\n");
    expect(text).toContain("### 10:30 · note · muse ## no heading\n\n");
    expect(text).toContain(`- Project: Ops (${project.id})\n- Task: T-1 Ship it (${task.id})\n`);
    expect(text).toContain('- Details: {"title":"MEMORY.md"}\n');
    expect(text).toContain("- Details: {broken\n");
    expect(text).toContain("> # Living guide\n> <!-- episode mem_x -->\n> ## 2020-01-01\n>\n> - नमस्ते 🎉\n>\n");
    expect(text).toContain(`${"long ".repeat(400_000)}end\n`);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([EPISODES_FILE]);
    expect(core.db.all("SELECT 1 FROM memory_episodes")).toHaveLength(4);
    core.close();
  });

  test("later starts leave it alone, add only new episodes, and never drop what it has", () => {
    const { dir, file } = dataDir("later");
    const core = new HelmCore();
    expect(start(core, dir)).toEqual([]);
    expect(existsSync(file)).toBe(false);
    const first = oldEpisode(core, "first");
    start(core, dir);
    writeFileSync(file, `${readFileSync(file, "utf8")}\nMy own line\n`);
    const before = readFileSync(file, "utf8");
    const written = statSync(file).mtimeMs;
    start(core, dir);
    expect(statSync(file).mtimeMs).toBe(written);

    const late = oldEpisode(core, "late");
    start(core, dir);
    const after = readFileSync(file, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length)).toContain(late);
    expect(after.slice(before.length)).not.toContain(first);

    // A database with fewer rows, as from an older backup.
    const fewer = new HelmCore();
    oldEpisode(fewer, "only one");
    start(fewer, dir);
    expect(readFileSync(file, "utf8").startsWith(after)).toBe(true);
    const all = readFileSync(file, "utf8");
    const empty = new HelmCore();
    start(empty, dir);
    expect(readFileSync(file, "utf8")).toBe(all);

    // Deleted by the owner or lost: everything is still in the database.
    rmSync(file);
    start(core, dir);
    expect(readFileSync(file, "utf8")).toContain("> first\n");
    for (const c of [core, fewer, empty]) c.close();
  });

  test("a failure leaves the file as it was, is reported, and the next start writes it", () => {
    const { dir, file } = dataDir("failing");
    const core = new HelmCore();
    oldEpisode(core, "first");
    start(core, dir);
    const before = readFileSync(file, "utf8");
    oldEpisode(core, "late");
    mkdirSync(`${file}.tmp`);
    writeFileSync(join(`${file}.tmp`, "x"), "");
    const [problem] = start(core, dir);
    expect(problem).toStartWith(`${EPISODES_FILE}: `);
    expect(readFileSync(file, "utf8")).toBe(before);
    rmSync(`${file}.tmp`, { recursive: true });
    // What a start that was stopped in the middle leaves behind.
    writeFileSync(`${file}.tmp`, "half");
    if (process.platform !== "win32") chmodSync(`${file}.tmp`, 0o644);
    expect(start(core, dir)).toEqual([]);
    expect(readFileSync(file, "utf8")).toStartWith(before);
    expect(readFileSync(file, "utf8")).toContain("> late\n");
    expect(readdirSync(dir)).toEqual([EPISODES_FILE]);
    expect(getLocalMeta(core, "old_memory_episodes_written")).toBeString();
    core.close();
  });
});

describe("in the daemon", () => {
  test("what an older Helm on another computer still sends is copied after the sync, and shown", async () => {
    const d = await startDaemon({ config: { dbPath: join(dataDir("sync").dir, "helm.db") }, oldMemorySettleMs: 20 });
    started.push(d);
    const older = new HelmCore();
    oldFact(older, "acme", "plan", "enterprise");
    oldBlock(older, "Glossary", "ACV = annual contract value");
    oldEpisode(older, "A day at Acme");
    d.daemon.core.pullFrom(older);
    const listed = async () => ((await d.rpc("memory.matters.list", {})).items as { title: string; summary: string }[]).map((m) => `${m.title}: ${m.summary}`).sort();
    await until(async () => (await listed()).length === 2);
    expect(await listed()).toEqual(["Glossary: ACV = annual contract value", "acme: plan: enterprise"]);
    expect(readFileSync(join(d.daemon.config.dataDir, EPISODES_FILE), "utf8")).toContain("> A day at Acme\n");
    older.close();
  });

  test("agents see and find what was copied", async () => {
    const d = await startDaemon();
    started.push(d);
    const { core, runtime } = d.daemon;
    oldFact(core, "acme", "plan", "enterprise");
    oldBlock(core, "owner-prefs", "Prefers tabs over spaces");
    core.carryOverMemory();
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const { volatile } = runtime.systemPrompt(role, core.ensureRoleMainThread(role.id));
    expect(volatile).toMatch(/- \[mtr_\w+\] acme: plan: enterprise/);
    expect(volatile).toMatch(/- \[mtr_\w+\] owner-prefs: Prefers tabs over spaces/);
  });

  test("a copy that failed is an issue in the health check, and Helm runs", async () => {
    const core = new HelmCore({ seedDefaults: true });
    oldFact(core, "acme", "plan", "enterprise");
    core.db.exec("CREATE TRIGGER broken BEFORE INSERT ON matter_events BEGIN SELECT RAISE(ABORT, 'broken on purpose'); END");
    core.carryOverMemory();
    const d = await startDaemon({ core });
    started.push(d);
    const issues = async () => ((await d.rpc("system.diagnostics", {})).issues as { kind: string; message: string; cause?: string }[]).filter((i) => i.kind === "memory_copy_failed");
    expect(await issues()).toEqual([expect.objectContaining({ message: expect.stringContaining("Nothing is lost"), cause: expect.any(String) })]);
    core.db.exec("DROP TRIGGER broken");
    core.carryOverMemory();
    expect(await issues()).toEqual([]);
  });

  test("the calls of the old memory are gone, with a plain answer", async () => {
    const d = await startDaemon();
    started.push(d);
    for (const method of ["memory.search", "memory.facts.list", "memory.blocks.list", "memory.blocks.update", "memory.episodes.list"]) {
      expect((await d.rpcRaw(method, {})).body).toMatchObject({ ok: false, error: { code: "not_found", message: `unknown method ${method}` } });
    }
  });
});
