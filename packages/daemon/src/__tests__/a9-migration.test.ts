import { describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { createBlankApp, deterministicId, type AppId, type ThreadId } from "@helm/protocol";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
import { commitFilesFastImport, ensureHookedBareRepo } from "../../../hub/src/apps-git";
import { AppsService, readAppsMigrationReport } from "../apps";
import { AutomationStore } from "../automations/store";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("A9: one-time migration of Studio, scripted pages, automations, and Hub Master Template", () => {
  test("migrates Studio apps (with history & turns), scripted pages (into script-backed apps), and headless automations; names unconverted items and stays readable", async () => {
    const dir = tmpDir("helm-a9-pod-");
    const core = new HelmCore({ path: join(dir, "core.db"), podId: "pod_a9_mig" });
    core.ensureDefaultMainAgent();

    try {
      // 1. Seed made-up legacy Studio app with 3 revisions + Ask turns, plus 1 corrupt Studio record
      const studioAppId = "app_legacy001" as AppId;
      const rev0 = createBlankApp({ id: studioAppId, name: "Orders Legacy", description: "Old v0" });
      const rev1 = { ...rev0, name: "Orders Legacy v1", revision: 1 };
      const rev2 = { ...rev0, name: "Orders Legacy v2", revision: 2 };
      const studioAppDir = join(dir, "studio", "apps", studioAppId);
      mkdirSync(join(studioAppDir, "revisions"), { recursive: true });
      writeFileSync(join(studioAppDir, "revisions", "0.json"), JSON.stringify(rev0));
      writeFileSync(join(studioAppDir, "revisions", "1.json"), JSON.stringify(rev1));
      writeFileSync(
        join(studioAppDir, "record.json"),
        JSON.stringify({
          version: 1,
          id: studioAppId,
          createdAt: "2026-01-01T10:00:00.000Z",
          updatedAt: "2026-01-03T10:00:00.000Z",
          draft: rev2,
          published: rev1,
          publishedAt: "2026-01-02T10:00:00.000Z",
          history: [
            { revision: 0, kind: "create", at: "2026-01-01T10:00:00.000Z", summary: "Initial orders app" },
            { revision: 1, kind: "save", at: "2026-01-02T10:00:00.000Z", summary: "Added status column" },
            { revision: 2, kind: "save", at: "2026-01-03T10:00:00.000Z", summary: "Renamed to v2" },
          ],
          turns: [
            {
              id: "trn_1",
              prompt: "Add a customer column",
              status: "applied",
              summary: "Added customer column to the orders table.",
              anchor: { kind: "page", pageId: rev0.homePageId },
            },
          ],
        }),
      );

      // Corrupt Studio record — cannot convert, must stay readable & be named
      const corruptStudioDir = join(dir, "studio", "apps", "app_corrupt99");
      mkdirSync(corruptStudioDir, { recursive: true });
      writeFileSync(join(corruptStudioDir, "record.json"), "{ this is not valid json !!!");

      // 2. Seed made-up legacy scripted UI pages (sandbox + structured + unconvertible missing entry)
      const sandboxAutoDir = join(dir, "automations", "personal", "route-board");
      mkdirSync(sandboxAutoDir, { recursive: true });
      writeFileSync(
        join(sandboxAutoDir, "automation.json"),
        JSON.stringify({
          id: "route-board",
          name: "Route Board",
          description: "Live driver route board",
          kind: "ui",
          uiMode: "sandbox",
          entryFile: "index.ts",
          uiEntryFile: "ui.html",
        }),
      );
      writeFileSync(
        join(sandboxAutoDir, "index.ts"),
        `export default async function () { return { rows: [{ id: "r1", driver: "Sam", stops: 6 }] }; }\n`,
      );
      writeFileSync(join(sandboxAutoDir, "ui.html"), `<div id="board">Driver Board</div>`);

      const structuredAutoDir = join(dir, "automations", "shared", "daily-counts");
      mkdirSync(structuredAutoDir, { recursive: true });
      writeFileSync(
        join(structuredAutoDir, "automation.json"),
        JSON.stringify({
          id: "daily-counts",
          name: "Daily Counts",
          description: "Wash & fold daily totals",
          kind: "ui",
          uiMode: "structured",
          entryFile: "index.ts",
        }),
      );
      writeFileSync(
        join(structuredAutoDir, "index.ts"),
        `export default async function () { return { rows: [{ id: "c1", title: "Ready", value: 14 }] }; }\n`,
      );

      // Unconvertible scripted page: missing entry file
      const brokenAutoDir = join(dir, "automations", "personal", "broken-screen");
      mkdirSync(brokenAutoDir, { recursive: true });
      writeFileSync(
        join(brokenAutoDir, "automation.json"),
        JSON.stringify({
          id: "broken-screen",
          name: "Broken Legacy Screen",
          kind: "ui",
          entryFile: "missing.ts",
        }),
      );

      // 3. Seed made-up headless automations (1 personal, 1 shared)
      const personalHeadless = join(dir, "automations", "personal", "nightly-summary");
      mkdirSync(personalHeadless, { recursive: true });
      writeFileSync(
        join(personalHeadless, "automation.json"),
        JSON.stringify({ id: "nightly-summary", name: "Nightly Summary", kind: "headless", entryFile: "index.ts" }),
      );
      writeFileSync(join(personalHeadless, "index.ts"), `export default async () => ({ ok: true });\n`);

      const sharedHeadless = join(dir, "automations", "shared", "weekly-digest");
      mkdirSync(sharedHeadless, { recursive: true });
      writeFileSync(
        join(sharedHeadless, "automation.json"),
        JSON.stringify({ id: "weekly-digest", name: "Weekly Digest", kind: "headless", entryFile: "index.ts" }),
      );
      writeFileSync(join(sharedHeadless, "index.ts"), `export default async () => ({ ok: true });\n`);

      // Boot AppsService (triggers one-time A9 migration automatically)
      const automationStore = new AutomationStore({ dataDir: dir });
      const apps = new AppsService(core, {
        dataDir: dir,
        runtime: { dataDir: dir, automationStore },
      });

      const report = apps.migration;
      expect(report).not.toBeNull();
      expect(report!.studioApps).toBe(1);
      expect(report!.studioRevisions).toBe(3);
      expect(report!.studioTurns).toBe(1);
      expect(report!.scriptedPages).toBe(2);
      expect(report!.headlessAutomations).toBe(2);
      expect(report!.preservedSharedAutomations).toBe(1);

      // Studio app + full revision history + converted Ask turns in real thread
      const migratedStudio = apps.store.get(studioAppId);
      expect(migratedStudio.doc.name).toBe("Orders Legacy v2");
      const history = apps.store.history(studioAppId);
      expect(history.length).toBe(3);
      const pageThreadId = deterministicId("thread", `app:${studioAppId}:page:${rev0.homePageId}`) as ThreadId;
      const msgs = core.threads.transcript(pageThreadId);
      expect(msgs.map((m) => m.content)).toContain("Add a customer column");
      expect(msgs.map((m) => m.content)).toContain("Added customer column to the orders table.");

      // Old studio directory preserved intact in studio-before-apps
      expect(existsSync(join(dir, "studio-before-apps", "apps", "app_corrupt99", "record.json"))).toBe(true);
      expect(readFileSync(join(dir, "studio-before-apps", "apps", "app_corrupt99", "record.json"), "utf8")).toContain("not valid json");

      // Scripted UI pages turned into Apps whose source is a `script`
      const allApps = apps.store.list();
      const routeBoard = allApps.find((a) => a.name === "Route Board");
      const dailyCounts = allApps.find((a) => a.name === "Daily Counts");
      expect(routeBoard).toBeDefined();
      expect(dailyCounts).toBeDefined();

      const routeDoc = apps.store.get(routeBoard!.id).doc;
      expect(Object.values(routeDoc.queries)[0]).toMatchObject({ kind: "script", automationId: "route-board" });
      expect(Object.values(routeDoc.components)[0]?.type).toBe("code");

      const dailyDoc = apps.store.get(dailyCounts!.id).doc;
      expect(Object.values(dailyDoc.queries)[0]).toMatchObject({ kind: "script", automationId: "daily-counts" });
      expect(Object.values(dailyDoc.components)[0]?.type).toBe("blocks");

      // Shared headless automation preserved in personal/
      expect(existsSync(join(dir, "automations", "personal", "weekly-digest", "automation.json"))).toBe(true);

      // Unconverted items named cleanly to the person & stay readable on disk
      expect(report!.unconverted.length).toBe(2);
      expect(report!.unconverted.some((u) => u.id === "app_corrupt99" && u.kind === "studio_app")).toBe(true);
      expect(report!.unconverted.some((u) => u.id === "broken-screen" && u.name === "Broken Legacy Screen" && u.kind === "scripted_page")).toBe(true);
      expect(existsSync(join(brokenAutoDir, "automation.json"))).toBe(true);

      // Idempotent on restart: second AppsService boot reads saved report and never duplicates
      const apps2 = new AppsService(core, { dataDir: dir, runtime: { dataDir: dir, automationStore } });
      expect(apps2.store.list().length).toBe(allApps.length);
      expect(readAppsMigrationReport(core)?.scriptedPages).toBe(2);
    } finally {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Hub migrates legacy master_template + org/shared.git once, counts moved items, and names corrupt manifests", async () => {
    const dir = tmpDir("helm-a9-hub-");
    try {
      // Seed a bare Hub DB + legacy org/shared.git BEFORE starting Hub
      const { HubStore } = await import("../../../hub/src/db");
      const store = new HubStore(join(dir, "hub.db"));
      store.setSetting("master_template", {
        version: "1",
        name: "Sunrise Laundry Setup",
        description: "Migrated setup",
        webApps: [{ id: "site-pos", name: "POS", url: "https://pos.laundry.test" }],
        mcpServers: [{ id: "laundry", name: "Laundry", transport: "http", url: "https://mcp.laundry.test" }],
        recommendedHarnesses: [],
        memory: {
          facts: [{ id: "fact-1", content: "Express orders go out before noon." }],
          workingBlocks: [{ id: "guide-1", title: "guide:intake", content: "Check pockets first." }],
        },
        habits: [],
        dictation: { dictionaryWords: ["Dryclean"], snippets: [] },
        onboardingSteps: [{ id: "step-1", kind: "mcp", title: "Sign in to Laundry", description: "Connect your account" }],
        pinnedSharedAutomations: ["orders-screen"],
      });
      store.close();

      const orgRepo = join(dir, "repos", "org", "shared.git");
      ensureHookedBareRepo(orgRepo);
      commitFilesFastImport(orgRepo, {
        ref: "refs/heads/main",
        files: new Map(
          Object.entries({
            "orders-screen/automation.json": JSON.stringify({
              id: "orders-screen",
              name: "Orders Screen",
              description: "Old shared UI",
              kind: "ui",
              uiMode: "sandbox",
              entryFile: "index.ts",
              uiEntryFile: "ui.html",
            }),
            "orders-screen/index.ts": `export default async () => ({ rows: [] });`,
            "orders-screen/ui.html": `<div>Orders</div>`,
            "nightly-job/automation.json": JSON.stringify({
              id: "nightly-job",
              name: "Nightly Job",
              kind: "headless",
              entryFile: "index.ts",
            }),
            "nightly-job/index.ts": `export default async () => ({ ok: true });`,
            "bad-manifest/automation.json": "{ broken json",
          }),
        ),
        authorName: "Admin",
        authorEmail: "admin@laundry.test",
        message: "Seed old org/shared.git",
      });

      const hub = createHubServer({ dataDir: dir, publicUrl: "http://127.0.0.1" });
      try {
        const migMeta = hub.ctx.store.getSetting<{
          templateItems: number;
          sharedApps: string[];
          sharedAutomations: string[];
          unconverted: { id: string; name: string; reason: string }[];
        }>("apps_legacy_migrated_v1")?.value;

        expect(migMeta).toBeDefined();
        expect(migMeta!.templateItems).toBeGreaterThanOrEqual(6);
        expect(migMeta!.sharedApps).toEqual(["orders-screen"]);
        expect(migMeta!.sharedAutomations).toEqual(["nightly-job"]);
        expect(migMeta!.unconverted).toHaveLength(1);
        expect(migMeta!.unconverted[0]!.id).toBe("bad-manifest");
        expect(hub.ctx.store.getHubApp("orders-screen")).toBeDefined();
        expect(hub.ctx.store.getLatestHubSetupReleaseMeta()?.number).toBe(1);
      } finally {
        hub.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
