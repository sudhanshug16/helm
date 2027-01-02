import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore, LATEST_SCHEMA_VERSION, MIGRATIONS, migrateLegacyStudioData } from "@helm/core";
import { deterministicId, type AppId, type PodId, type RpcResponse, type ThreadId } from "@helm/protocol";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";

/**
 * Rules for upgrading old Studio apps, Ask turns, and scripted UI pages into Apps:
 * - Runs automatically at start before anything is shown.
 * - Moves each app whole in one transaction; repeatable after a crash at any point.
 * - Writes the finished marker only when every record is in and read back equal.
 * - Keeps the old folder beside (`studio-before-apps/`), never deletes it.
 * - Old Ask turns and personal scripted UI pages are reachable right after the move.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function rpc(daemon: HelmDaemon, method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> {
  return await handleRpc(daemon, { id: "req_1", method, params }, { signal: new AbortController().signal });
}

function makeLegacyStudioDoc(appId: string, name: string, revision: number, extraHeading: string) {
  return {
    schemaVersion: 1,
    id: appId,
    name,
    description: "Legacy Studio app from v0.2.25",
    revision,
    homePageId: "pg_home001",
    pages: {
      pg_home001: {
        name: "Orders",
        components: ["cmp_txt001"],
      },
    },
    queries: {},
    components: {
      cmp_txt001: {
        type: "widget",
        kind: "markdown",
        label: extraHeading,
        text: `Revision ${revision} content`,
      },
    },
  };
}

/** Authentic v0.2.25 (Core migration 19) dataDir with Studio apps, Ask turns, and workspace scripted UI page. */
function seedCoreV0225(dir: string) {
  const dbPath = join(dir, "helm.sqlite");
  const raw = new Database(dbPath);
  for (const m of MIGRATIONS.filter((x) => x.version <= 19)) raw.exec(m.sql);
  raw.exec("PRAGMA user_version = 19");

  const podId = "pod_01V02250000000000000000001" as PodId;
  const now = "2026-12-20T10:00:00.000Z";
  raw.run("INSERT INTO local_meta (key, value) VALUES ('pod_id', ?)", [podId]);

  raw.run(
    "INSERT INTO threads (id, role_id, title, kind, status, created_at, updated_at) VALUES ('thr_01V0225CHAT0000000000001', 'agt_00000000000000000000000001', 'Pre-upgrade Chat', 'side_chat', 'active', ?, ?)",
    [now, now],
  );
  raw.run(
    "INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, created_at) VALUES ('msg_01V0225MSG00000000000001', 'thr_01V0225CHAT0000000000001', 'agent', 'agt_00000000000000000000000001', 'Helm', 'Important old message from v0.2.25', ?)",
    [now],
  );
  raw.run(
    "INSERT INTO tasks (id, key_num, title, description, status, domain, priority, created_by, created_at, updated_at) VALUES ('tsk_01V0225TASK0000000000001', 1, 'Pre-upgrade Task', 'Keep me safe', 'todo', 'ops', 'medium', 'owner', ?, ?)",
    [now, now],
  );

  // Old Studio app #1 on disk with 3 revisions + Ask turns using `at` timestamp
  const diskAppId = "app_01V0225STUDIOAPP00000001" as AppId;
  const diskAppDir = join(dir, "studio", "apps", diskAppId);
  const revDir = join(diskAppDir, "revisions");
  mkdirSync(revDir, { recursive: true });
  const rev0 = makeLegacyStudioDoc(diskAppId, "Legacy Laundry Studio", 0, "V0 Draft");
  const rev1 = makeLegacyStudioDoc(diskAppId, "Legacy Laundry Studio", 1, "V1 Published");
  const rev2 = makeLegacyStudioDoc(diskAppId, "Legacy Laundry Studio", 2, "V2 Latest Unsaved-Publish Draft");
  writeFileSync(join(revDir, "0.json"), JSON.stringify(rev0));
  writeFileSync(join(revDir, "1.json"), JSON.stringify(rev1));
  writeFileSync(join(revDir, "2.json"), JSON.stringify(rev2));
  writeFileSync(
    join(diskAppDir, "record.json"),
    JSON.stringify({
      version: 1,
      id: diskAppId,
      createdAt: "2026-12-18T10:00:00.000Z",
      updatedAt: "2026-12-20T09:00:00.000Z",
      draft: rev2,
      published: rev1,
      publishedAt: "2026-12-19T10:00:00.000Z",
      history: [
        { revision: 0, kind: "create", at: "2026-12-18T10:00:00.000Z", summary: "Created studio app" },
        { revision: 1, kind: "save", at: "2026-12-19T09:00:00.000Z", summary: "Added orders list" },
        { revision: 2, kind: "save", at: "2026-12-20T09:00:00.000Z", summary: "Latest draft edits" },
      ],
      turns: [
        { id: "turn_1", at: "2026-12-19T08:55:00.000Z", prompt: "Add orders list", summary: "Added orders list widget." },
      ],
    }),
  );

  // Old Studio app #2 in SQLite `studio.mesh.<appId>` setting
  const meshAppId = "app_01V0225MESHSTUDIO0000002" as AppId;
  const meshDraft = makeLegacyStudioDoc(meshAppId, "Synced Studio App", 1, "Mesh App Heading");
  raw.run(
    "INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)",
    [
      `studio.mesh.${meshAppId}`,
      JSON.stringify({
        kind: "app",
        appId: meshAppId,
        draft: meshDraft,
        published: meshDraft,
        summary: { createdAt: now, publishedAt: now },
        updatedAt: now,
      }),
      now,
    ],
  );

  // Old scripted UI page + headless automation in `<dataDir>/workspace/automations/personal/<id>/`
  const scriptedDir = join(dir, "workspace", "automations", "personal", "daily-board");
  mkdirSync(scriptedDir, { recursive: true });
  writeFileSync(
    join(scriptedDir, "automation.json"),
    JSON.stringify({
      id: "daily-board",
      name: "Daily Scripted Board",
      description: "Old scripted UI page from v0.2.25",
      kind: "ui",
      uiMode: "structured",
      entryFile: "index.ts",
      createdAt: now,
      updatedAt: now,
    }),
  );
  writeFileSync(
    join(scriptedDir, "index.ts"),
    'export async function render() { return { blocks: [{ type: "metrics", items: [{ label: "Open", value: "7" }] }] }; }\n',
  );

  const headlessDir = join(dir, "workspace", "automations", "personal", "nightly-sync");
  mkdirSync(headlessDir, { recursive: true });
  writeFileSync(
    join(headlessDir, "automation.json"),
    JSON.stringify({
      id: "nightly-sync",
      name: "Nightly Headless Sync",
      description: "Old headless automation from v0.2.25",
      kind: "headless",
      entryFile: "index.ts",
      createdAt: now,
      updatedAt: now,
    }),
  );
  writeFileSync(join(headlessDir, "index.ts"), "export async function run() { return { ok: true }; }\n");

  raw.close();
  return { dbPath, diskAppId, meshAppId };
}

describe("Legacy upgrade and crash-safe migration rules", () => {
  test("upgrading from v0.2.25 migrates Studio apps, Ask turns, and workspace scripted UI pages at startup before anything is shown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-rule-upg-core-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { dbPath, diskAppId, meshAppId } = seedCoreV0225(dir);

    const daemon = new HelmDaemon({
      config: { port: 0, podName: "upgraded-core", dataDir: dir, dbPath, enablePlaywright: false, syncIntervalMs: 600_000 },
      env: { PATH: "/usr/bin:/bin" },
    });
    cleanups.push(() => daemon.stop().catch(() => {}));
    await daemon.start();

    expect(daemon.core.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);

    // Studio apps AND personal scripted UI page are all in apps.list right at startup!
    const listRes = await rpc(daemon, "apps.list", {});
    expect(listRes.ok).toBe(true);
    const items = (listRes as { ok: true; result: { items: { id: string; name: string }[] } }).result.items;
    expect(items.map((i) => i.name)).toContain("Legacy Laundry Studio");
    expect(items.map((i) => i.name)).toContain("Synced Studio App");
    expect(items.map((i) => i.name)).toContain("Daily Scripted Board");

    // Old Studio app has all 3 revisions and latest draft intact
    expect(daemon.core.apps.getDoc(diskAppId)?.revision).toBe(2);
    expect(daemon.core.apps.listVersions(diskAppId).length).toBe(3);
    expect(daemon.core.apps.getDoc(meshAppId)?.name).toBe("Synced Studio App");

    // Old Ask turns are immediately reachable in the app page's canonical chat thread
    const pageThreadId = deterministicId("thread", `app:${diskAppId}:page:pg_home001`) as ThreadId;
    const transcript = daemon.core.threads.transcript(pageThreadId);
    expect(transcript.map((m) => m.content)).toContain("Add orders list");
    expect(transcript.map((m) => m.content)).toContain("Added orders list widget.");

    // Old Studio folder is kept intact beside in studio-before-apps/ (never deleted)
    expect(existsSync(join(dir, "studio-before-apps", "apps", diskAppId, "record.json"))).toBe(true);
    expect(readFileSync(join(dir, "studio-before-apps", "apps", diskAppId, "record.json"), "utf8")).toContain("Legacy Laundry Studio");

    // Existing chat, task, and headless automation are untouched
    expect(daemon.core.threads.getMessage("msg_01V0225MSG00000000000001")?.content).toBe("Important old message from v0.2.25");
    expect(daemon.core.tasks.get("tsk_01V0225TASK0000000000001")?.title).toBe("Pre-upgrade Task");

    // Second boot is strictly idempotent with zero duplicates
    await daemon.stop();
    const daemon2 = new HelmDaemon({
      config: { port: 0, podName: "upgraded-core-2", dataDir: dir, dbPath, enablePlaywright: false, syncIntervalMs: 600_000 },
      env: { PATH: "/usr/bin:/bin" },
    });
    cleanups.push(() => daemon2.stop().catch(() => {}));
    await daemon2.start();
    const list2 = await rpc(daemon2, "apps.list", {});
    expect(list2.ok).toBe(true);
    expect((list2 as { ok: true; result: { items: unknown[] } }).result.items.length).toBe(items.length);
    expect(daemon2.core.apps.listVersions(diskAppId).length).toBe(3);
  });

  test("interrupted Studio migration recovers every revision and the latest draft instead of skipping the partial app", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-rule-upg-crash-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { dbPath, diskAppId } = seedCoreV0225(dir);

    // Simulate a leftover partial migration (only rev 0 written, no finished marker).
    const core1 = new HelmCore({ path: dbPath });
    const rev0 = makeLegacyStudioDoc(diskAppId, "Legacy Laundry Studio", 0, "V0 Draft");
    core1.apps.create({ doc: { ...rev0, schemaVersion: 1 } as any, words: "Created studio app", at: "2026-12-18T10:00:00.000Z" });
    core1.close();

    // Restarting must finish migrating rev 1, rev 2 (latest draft), and Ask turns cleanly!
    const core2 = new HelmCore({ path: dbPath });
    cleanups.push(() => core2.close());
    migrateLegacyStudioData(core2, dir);

    const headDoc = core2.apps.getDoc(diskAppId);
    expect(headDoc?.revision).toBe(2);
    expect((headDoc?.components as Record<string, { label?: string }> | undefined)?.cmp_txt001?.label).toBe(
      "V2 Latest Unsaved-Publish Draft",
    );
    expect(core2.apps.listVersions(diskAppId).length).toBe(3);
    const pageThreadId = deterministicId("thread", `app:${diskAppId}:page:pg_home001`) as ThreadId;
    expect(core2.threads.transcript(pageThreadId).map((m) => m.content)).toContain("Add orders list");
  });

  test("200 rounds of real kill -9 at random points during migration lose no data and keep old files intact", async () => {
    const rootTmp = mkdtempSync(join(tmpdir(), "helm-rule-k9-mig-200-"));
    cleanups.push(() => rmSync(rootTmp, { recursive: true, force: true }));

    // One tiny migration worker script invoked repeatedly and killed with SIGKILL at random points.
    const workerPath = join(rootTmp, "migrate-worker.ts");
    writeFileSync(
      workerPath,
      `
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import { migrateAllLegacyAppData } from ${JSON.stringify(join(import.meta.dir, "../apps/legacy-migrate.ts"))};

const dir = process.env.MIG_DIR!;
const core = new HelmCore({ path: join(dir, "helm.sqlite") });
migrateAllLegacyAppData({ core, dataDir: dir });
core.close();
`,
    );

    const ROUNDS = 200;
    let killedBeforeExit = 0;

    // Seed a reusable template directory once, then copy per round for speed.
    const templateDir = join(rootTmp, "template");
    mkdirSync(templateDir, { recursive: true });
    const { diskAppId, meshAppId } = seedCoreV0225(templateDir);
    const expectedPageThreadId = deterministicId("thread", `app:${diskAppId}:page:pg_home001`) as ThreadId;

    const { cpSync } = await import("node:fs");
    const { migrateAllLegacyAppData } = await import("../apps/legacy-migrate");

    // Run 200 rounds sequentially (1 child process at a time) with varied random SIGKILL delays
    // spanning 0..140ms so SIGKILL hits SQLite migration, per-app tx, folder rename, and completion.
    for (let round = 0; round < ROUNDS; round++) {
      const dir = join(rootTmp, `r_${round}`);
      cpSync(templateDir, dir, { recursive: true });

      const proc = Bun.spawn([process.execPath, "run", workerPath], {
        env: { ...process.env, MIG_DIR: dir },
        stdout: "ignore",
        stderr: "ignore",
      });
      const delayMs = Math.floor(((round * 37) % 140) * Math.random());
      if (delayMs > 0) await Bun.sleep(delayMs);
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        killedBeforeExit++;
      }
      await proc.exited;

      // Restart cleanly after the kill -9 and verify EVERY record is in, read back equal, and old folder exists.
      const core = new HelmCore({ path: join(dir, "helm.sqlite") });
      try {
        migrateAllLegacyAppData({ core, dataDir: dir });
        const allApps = core.apps.list();
        expect(allApps.length).toBe(3); // Legacy Laundry Studio + Synced Studio App + Daily Scripted Board
        const diskDoc = core.apps.getDoc(diskAppId);
        expect(diskDoc?.revision).toBe(2);
        expect((diskDoc?.components as Record<string, { label?: string }> | undefined)?.cmp_txt001?.label).toBe(
          "V2 Latest Unsaved-Publish Draft",
        );
        expect(core.apps.listVersions(diskAppId).length).toBe(3);
        expect(core.apps.getDoc(meshAppId)?.name).toBe("Synced Studio App");
        expect(allApps.some((a) => a.name === "Daily Scripted Board")).toBe(true);
        expect(core.threads.transcript(expectedPageThreadId).map((m) => m.content)).toContain("Add orders list");
        expect(existsSync(join(dir, "studio-before-apps", "apps", diskAppId, "record.json"))).toBe(true);
      } finally {
        core.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    expect(killedBeforeExit).toBeGreaterThan(0);
  }, 120_000);
});
