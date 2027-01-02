import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppDoc,
  type ComponentId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
  hubCompanyIconPath,
  newStudioId,
} from "@helm/protocol";
import {
  appRepoPath,
  commitFilesFastImport,
  ensureHookedBareRepo,
  gitRun,
  readRefOidFast,
  verifyAppRepoReadBack,
} from "../apps-git";
import { renderDashboardHtml } from "../dashboard";
import { storeSafeImageBlob } from "../image-blobs";
import {
  cleanStaleGitRepoArtifacts,
  isPathHeldByLiveProcess,
  listGitLockFiles,
  listStrayInternalRefs,
} from "../repo-hygiene";
import { createHubServer, type HubServer } from "../server";
import {
  SETUP_MIGRATION_SETTING_KEY,
  setupRepoPath,
  verifySetupRepoReadBack,
} from "../setup-git";
import { call, createUser } from "./helpers";

const cleanupDirs: string[] = [];
const activeHubs: HubServer[] = [];
const childProcs: ReturnType<typeof Bun.spawn>[] = [];

const REAL_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeHub(dataDir?: string, log?: (msg: string) => void): HubServer {
  const dir = dataDir ?? makeTempDir("helm-hub-start-");
  const hub = createHubServer({
    dataDir: dir,
    adminKey: "hka_startup_recovery_admin_key_0001",
    log: log ?? (() => {}),
  });
  activeHubs.push(hub);
  return hub;
}

function makeSimpleAppDoc(name: string): AppDoc {
  const doc = createBlankApp({ name, description: `${name} overview` });
  const pg = doc.homePageId as PageId;
  const qid = newStudioId("query") as QueryId;
  const cid = newStudioId("component") as ComponentId;
  doc.connections = {
    orders: { name: "Orders", url: "https://orders.company.test/mcp", why: "Read orders" },
  };
  doc.queries[qid] = { kind: "list", pageId: pg, connection: "orders", resource: "orders" };
  doc.components[cid] = {
    type: "table",
    title: "Orders",
    query: qid,
    columns: [{ id: "col_id0001", label: "ID", field: "id" }],
    emptyText: "No rows yet.",
    errorText: "Could not load rows.",
  };
  doc.pages[pg]!.components.push(cid);
  return canonicalAppDoc(doc);
}

/** Seed a Hub data dir with legacy `master_template` + `org/shared.git` containing 3 UI apps + 1 headless automation. */
function seedLegacyHubData(dataDir: string): { adminKey: string; appIds: string[] } {
  const adminKey = "hka_startup_recovery_admin_key_0001";
  const hub = createHubServer({ dataDir, adminKey, log: () => {} });
  try {
    hub.store.setSetting("master_template", {
      version: "1.0.0",
      name: "Acme Legacy Setup",
      description: "Legacy company defaults",
      webApps: [{ id: "ops-portal", name: "Ops Portal", url: "https://ops.company.test" }],
      mcpServers: [{ id: "orders-mcp", name: "Orders MCP", transport: "http", url: "https://orders.company.test/mcp" }],
      recommendedHarnesses: [],
      memory: {
        facts: [{ id: "fact-1", content: "Always verify changes before shipping." }],
        workingBlocks: [{ id: "guide-ops", title: "guide:ops", content: "Daily operations runbook." }],
      },
      habits: [{ id: "habit-1", text: "Review open tickets each morning." }],
      dictation: { dictionaryWords: ["BrightFold"], snippets: [] },
      onboardingSteps: [{ id: "step-1", kind: "web_app", title: "Sign in to Ops Portal", description: "Open Ops Portal." }],
      pinnedSharedAutomations: ["ops-board", "dispatch-screen", "nightly-cleanup"],
    });

    // Clear the migration flag (createHubServer ran on an empty DB with no legacy data, so flag wasn't set anyway).
    hub.store.deleteSetting(SETUP_MIGRATION_SETTING_KEY);

    // Seed `<reposDir>/org/shared.git` with 3 shared UI apps and 1 headless automation.
    const sharedRepo = join(hub.ctx.reposDir, "org", "shared.git");
    ensureHookedBareRepo(sharedRepo);
    const sharedFiles = new Map<string, string>([
      [
        "ops-board/automation.json",
        JSON.stringify({
          id: "ops-board",
          name: "Ops Board",
          description: "Daily operations board",
          kind: "ui",
          uiMode: "sandbox",
          entryFile: "index.ts",
          uiEntryFile: "ui.html",
        }),
      ],
      ["ops-board/index.ts", "export default async function run() { return { ok: true }; }\n"],
      ["ops-board/ui.html", "<!doctype html><html><body><h1>Ops Board</h1></body></html>\n"],
      [
        "dispatch-screen/automation.json",
        JSON.stringify({
          id: "dispatch-screen",
          name: "Dispatch Screen",
          description: "Driver dispatch screen",
          kind: "ui",
          uiMode: "structured",
          entryFile: "index.ts",
        }),
      ],
      ["dispatch-screen/index.ts", "export default async function run() { return { drivers: [] }; }\n"],
      [
        "billing-check/automation.json",
        JSON.stringify({
          id: "billing-check",
          name: "Billing Check",
          description: "Invoice status checker",
          kind: "ui",
          uiMode: "sandbox",
          entryFile: "index.ts",
          uiEntryFile: "ui.html",
        }),
      ],
      ["billing-check/index.ts", "export default async function run() { return { invoices: [] }; }\n"],
      ["billing-check/ui.html", "<!doctype html><html><body><h1>Billing Check</h1></body></html>\n"],
      [
        "nightly-cleanup/automation.json",
        JSON.stringify({
          id: "nightly-cleanup",
          name: "Nightly Cleanup",
          description: "Shared headless cleanup job",
          kind: "headless",
          entryFile: "index.ts",
        }),
      ],
      ["nightly-cleanup/index.ts", "export default async function run() { return { cleaned: 0 }; }\n"],
    ]);

    commitFilesFastImport(sharedRepo, {
      ref: "refs/heads/main",
      files: sharedFiles,
      authorName: "Legacy Admin",
      authorEmail: "admin@company.test",
      message: "Seed legacy org/shared.git",
    });

    // Store a real company icon blob too
    const storedIcon = storeSafeImageBlob(hub.ctx, REAL_PNG_DATA_URI);
    expect(storedIcon).not.toBeNull();
    hub.store.setSetting("company_profile", { name: "Acme Co", icon: hubCompanyIconPath(storedIcon!.hash), updatedAt: new Date().toISOString() });
  } finally {
    void hub.close();
  }
  return { adminKey, appIds: ["ops-board", "dispatch-screen", "billing-check"] };
}

afterEach(async () => {
  while (childProcs.length > 0) {
    const p = childProcs.pop()!;
    try {
      p.kill("SIGKILL");
      await p.exited;
    } catch {
      // ignore
    }
  }
  while (activeHubs.length > 0) {
    try {
      await activeHubs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (cleanupDirs.length > 0) {
    try {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Hub startup crash recovery, repo hygiene, and degraded health reporting", () => {
  test("stale seal-staging refs, unheld git lock files, and temp files are cleared automatically on start and before writes", async () => {
    const dir = makeTempDir("helm-hub-stale-");
    const { appIds } = seedLegacyHubData(dir);

    // Simulate a prior SIGKILL mid-migration that left:
    // - an orphaned fixed `refs/helm-internal/seal-staging` ref (the exact crash wedge)
    // - an orphaned per-attempt `refs/helm-internal/seal-staging/99999-deadbeef` ref
    // - unheld `config.lock`, `HEAD.lock`, and `refs/heads/main.lock` files
    // - leftover `objects/pack/tmp_pack_crash`, `objects/incoming-crash/`, `image-blobs/*.tmp`, `sync-uploads/partial`
    const opsRepo = join(dir, "repos", "apps", "ops-board.git");
    ensureHookedBareRepo(opsRepo);
    const orphanCommit = commitFilesFastImport(opsRepo, {
      ref: "refs/helm-internal/seal-staging",
      files: new Map([["README.md", "leftover\n"]]),
      authorName: "Crash",
      authorEmail: "crash@company.test",
      message: "Leftover staging commit",
    });
    gitRun(opsRepo, ["update-ref", "refs/helm-internal/seal-staging-99999-deadbeef", orphanCommit]);
    writeFileSync(join(opsRepo, "config.lock"), "stale lock");
    writeFileSync(join(opsRepo, "HEAD.lock"), "stale head lock");
    mkdirSync(join(opsRepo, "refs", "heads"), { recursive: true });
    writeFileSync(join(opsRepo, "refs", "heads", "main.lock"), "stale main lock");
    mkdirSync(join(opsRepo, "objects", "pack"), { recursive: true });
    writeFileSync(join(opsRepo, "objects", "pack", "tmp_pack_crash"), "partial pack");
    mkdirSync(join(opsRepo, "objects", "incoming-crash"), { recursive: true });
    writeFileSync(join(opsRepo, "objects", "incoming-crash", "partial"), "partial");
    mkdirSync(join(dir, "image-blobs", "aa"), { recursive: true });
    writeFileSync(join(dir, "image-blobs", "aa", "deadbeef.tmp"), "partial blob");
    mkdirSync(join(dir, "sync-uploads"), { recursive: true });
    writeFileSync(join(dir, "sync-uploads", "partial-upload"), "partial");

    // Start Hub on this dirty data dir -> must recover cleanly, finish migration, and report healthy!
    const logs: string[] = [];
    const hub = makeHub(dir, (m) => logs.push(m));
    const health = await call(hub, "GET", "/healthz");
    expect(health.status).toBe(200);
    expect(health.json.ok).toBe(true);
    expect(hub.ctx.startupIssues).toEqual([]);

    // Every migrated app + Company Setup must read back equal with verified seals and zero stray refs/locks.
    const setupCheck = verifySetupRepoReadBack(hub.ctx, { requireSeal: true });
    expect(setupCheck.release).toBe(1);
    const setupRes = await call(hub, "GET", "/api/setup", { key: hub.adminKey });
    expect((setupRes.json.items as { id: string }[]).some((i) => i.id === "ops-portal")).toBe(true);
    expect((setupRes.json.items as { id: string }[]).some((i) => i.id === "nightly-cleanup")).toBe(true);
    for (const appId of appIds) {
      const check = verifyAppRepoReadBack(hub.ctx, appId, { requireSeal: true });
      expect(check.sealed).toBe(true);
      expect(listStrayInternalRefs(appRepoPath(hub.ctx, appId))).toEqual([]);
      expect(listGitLockFiles(appRepoPath(hub.ctx, appId))).toEqual([]);
    }
    // Structured UI page (`dispatch-screen`) must be migrated as a real live `blocks` page with inline script `code`, verified on read-back.
    const dispatchRes = await call(hub, "GET", "/api/apps/dispatch-screen/releases/1", { key: hub.adminKey });
    expect(dispatchRes.status).toBe(200);
    const dispatchDoc = dispatchRes.json.doc as AppDoc;
    expect(Object.values(dispatchDoc.components).some((c) => c.type === "blocks")).toBe(true);
    expect(Object.values(dispatchDoc.queries).some((q) => q.kind === "script" && typeof q.code === "string" && q.code.includes("drivers"))).toBe(true);
    expect(listStrayInternalRefs(setupRepoPath(hub.ctx))).toEqual([]);
    expect(listGitLockFiles(setupRepoPath(hub.ctx))).toEqual([]);
    expect(existsSync(join(dir, "image-blobs", "aa", "deadbeef.tmp"))).toBe(false);
    expect(existsSync(join(dir, "sync-uploads", "partial-upload"))).toBe(false);
  });

  test("an actively held git lock file is never deleted; startup fails cleanly with /healthz 503, log entry, and admin dashboard notice while other routes keep working", async () => {
    const dir = makeTempDir("helm-hub-held-lock-");
    const hub1 = makeHub(dir);
    const editor = await createUser(hub1, "ed@company.test", { name: "Ed", role: "editor" });
    const shared = await call(hub1, "POST", "/api/apps/share", {
      key: editor.key,
      body: { hubAppId: "locked-app", name: "Locked App", about: "v1", audience: "opt_in", doc: makeSimpleAppDoc("Locked App") },
    });
    expect(shared.status).toBe(201);
    await hub1.close();
    activeHubs.pop();

    // Hold a real open file descriptor to `refs/heads/main.lock` in a live child process.
    const lockPath = join(dir, "repos", "apps", "locked-app.git", "refs", "heads", "main.lock");
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const fs = require("node:fs"); const fd = fs.openSync(${JSON.stringify(lockPath)}, "w"); process.stdout.write("LOCKED\\n"); setInterval(() => {}, 60000);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    childProcs.push(holder);
    const reader = holder.stdout.getReader();
    const firstChunk = await reader.read();
    reader.releaseLock();
    expect(new TextDecoder().decode(firstChunk.value)).toContain("LOCKED");

    // Verify low-level check detects the live process and refuses to delete the lock.
    expect(isPathHeldByLiveProcess(lockPath)).toBe(true);
    expect(() => cleanStaleGitRepoArtifacts(join(dir, "repos", "apps", "locked-app.git"))).toThrow(/still held/i);
    expect(existsSync(lockPath)).toBe(true);

    // Start Hub while the lock is held -> must NOT swallow the failure!
    const logs: string[] = [];
    const hub2 = makeHub(dir, (m) => logs.push(m));
    expect(existsSync(lockPath)).toBe(true);
    expect(hub2.ctx.startupIssues.length).toBeGreaterThan(0);
    expect(logs.some((l) => l.includes("Hub startup check failed"))).toBe(true);

    // `/healthz` reports 503 with plain reason; other Hub functions keep working.
    const health = await call(hub2, "GET", "/healthz");
    expect(health.status).toBe(503);
    expect(health.json.ok).toBe(false);
    expect(health.json.status).toBe("degraded");
    expect(typeof health.json.reason).toBe("string");
    expect((health.json.reason as string).length).toBeGreaterThan(10);

    const session = await call(hub2, "GET", "/api/session", { key: hub2.adminKey });
    expect(session.status).toBe(200);
    // Computers check reachability via /api/me and /api/setup — both must keep returning 200 during a startup 503.
    const me = await call(hub2, "GET", "/api/me", { key: editor.key });
    expect(me.status).toBe(200);
    const setup = await call(hub2, "GET", "/api/setup", { key: editor.key });
    expect(setup.status).toBe(200);
    const overview = await call(hub2, "GET", "/api/admin/overview", { key: hub2.adminKey });
    expect(overview.status).toBe(200);
    expect((overview.json.startupIssues as unknown[]).length).toBeGreaterThan(0);

    // Container HEALTHCHECK must treat both 200 and 503 (running with startup notice) as alive so Docker does not restart the Hub.
    const dockerfile = readFileSync(join(import.meta.dir, "..", "..", "Dockerfile"), "utf8");
    expect(dockerfile).toContain('"$code" = "200"');
    expect(dockerfile).toContain('"$code" = "503"');

    // Dashboard HTML contains the startup issue banner rendering for admins.
    const dashHtml = renderDashboardHtml();
    expect(dashHtml).toContain("Startup check needs attention");

    await hub2.close();
    activeHubs.pop();

    // Release the live holder -> next start cleans the now-unheld lock and returns /healthz 200!
    holder.kill("SIGKILL");
    await holder.exited;
    childProcs.pop();
    expect(isPathHeldByLiveProcess(lockPath)).toBe(false);

    const hub3 = makeHub(dir);
    const healthAfter = await call(hub3, "GET", "/healthz");
    expect(healthAfter.status).toBe(200);
    expect(healthAfter.json.ok).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(hub3.ctx.startupIssues).toEqual([]);
  });

  test("interrupted migration without verified flag retries on the next start and completes read-back verification", async () => {
    const dir = makeTempDir("helm-hub-partial-mig-");
    const { appIds } = seedLegacyHubData(dir);

    // First clean start completes migration and sets verified: true.
    const hub1 = makeHub(dir);
    expect(hub1.ctx.startupIssues).toEqual([]);
    const flag = hub1.store.getSetting<{ verified?: boolean }>(SETUP_MIGRATION_SETTING_KEY)?.value;
    expect(flag?.verified).toBe(true);

    // Simulate an interrupted first start where ONLY 1 app (`ops-board`) was migrated,
    // `dispatch-screen` / `billing-check` / `setup.git` were not finished, and `verified` was not saved.
    hub1.store.deleteSetting(SETUP_MIGRATION_SETTING_KEY);
    hub1.store.raw.exec("DELETE FROM hub_setup_releases");
    hub1.store.raw.exec("DELETE FROM hub_release_docs WHERE app_id IN ('dispatch-screen', 'billing-check')");
    hub1.store.raw.exec("DELETE FROM hub_releases WHERE app_id IN ('dispatch-screen', 'billing-check')");
    hub1.store.raw.exec("DELETE FROM hub_apps WHERE id IN ('dispatch-screen', 'billing-check')");
    rmSync(setupRepoPath(hub1.ctx), { recursive: true, force: true });
    rmSync(appRepoPath(hub1.ctx, "dispatch-screen"), { recursive: true, force: true });
    rmSync(appRepoPath(hub1.ctx, "billing-check"), { recursive: true, force: true });
    await hub1.close();
    activeHubs.pop();

    // Next start must retry, finish the missing 2 apps + Company Setup, and verify read-back!
    const hub2 = makeHub(dir);
    const health = await call(hub2, "GET", "/healthz");
    expect(health.status).toBe(200);
    expect(hub2.ctx.startupIssues).toEqual([]);
    verifySetupRepoReadBack(hub2.ctx, { requireSeal: true });
    for (const appId of appIds) {
      verifyAppRepoReadBack(hub2.ctx, appId, { requireSeal: true });
    }
    expect(hub2.store.getSetting<{ verified?: boolean }>(SETUP_MIGRATION_SETTING_KEY)?.value?.verified).toBe(true);
  });

  test("approval committed to git right before a crash is reconciled cleanly into SQLite and removes its pending ref", async () => {
    const dir = makeTempDir("helm-hub-appr-crash-");
    const hub1 = makeHub(dir);
    const person = await createUser(hub1, "pat@company.test", { name: "Pat", role: "person" });

    // Share as person -> waiting approval + pending ref in git
    const share = await call(hub1, "POST", "/api/apps/share", {
      key: person.key,
      body: { hubAppId: "crash-appr", name: "Crash Appr", about: "v1", audience: "opt_in", doc: makeSimpleAppDoc("Crash Appr") },
    });
    expect(share.status).toBe(201);
    const approvalId = share.json.approvalId as string;
    const repoPath = appRepoPath(hub1.ctx, "crash-appr");
    const pendingOid = readRefOidFast(repoPath, `refs/pending/${approvalId}`)!;
    expect(pendingOid).toBeTruthy();

    // Approve normally, then simulate a crash between git commit and SQLite transaction by rolling SQLite back
    // and restoring the pending ref!
    const approve = await call(hub1, "POST", `/api/approvals/${approvalId}/decide`, {
      key: hub1.adminKey,
      body: { approve: true, word: "Approved" },
    });
    expect(approve.status).toBe(200);
    const mainOid = readRefOidFast(repoPath, "refs/heads/main")!;
    gitRun(repoPath, ["update-ref", `refs/pending/${approvalId}`, pendingOid]);
    hub1.store.raw.exec("DELETE FROM hub_release_docs WHERE app_id = 'crash-appr'");
    hub1.store.raw.exec("DELETE FROM hub_releases WHERE app_id = 'crash-appr'");
    hub1.store.raw.query("UPDATE hub_apps SET state = 'waiting', release = 0, latest_commit = NULL, latest_hash = NULL WHERE id = 'crash-appr'").run();
    hub1.store.raw.query("UPDATE hub_app_approvals SET status = 'waiting', decided_by = NULL, decided_at = NULL WHERE id = ?").run(approvalId);
    await hub1.close();
    activeHubs.pop();

    // Restart Hub -> reconciles git HEAD into SQLite, marks approval approved, and deletes pending ref!
    const hub2 = makeHub(dir);
    expect((await call(hub2, "GET", "/healthz")).status).toBe(200);
    expect(hub2.ctx.startupIssues).toEqual([]);
    const check = verifyAppRepoReadBack(hub2.ctx, "crash-appr", { requireSeal: true });
    expect(check.mainOid).toBe(mainOid);
    expect(hub2.store.getHubAppApproval(approvalId)?.status).toBe("approved");
    expect(readRefOidFast(repoPath, `refs/pending/${approvalId}`)).toBeNull();
  });

  test("a corrupt HEAD commit or missing image blob surfaces on /healthz 503 and /api/admin/overview instead of being swallowed", async () => {
    const dir = makeTempDir("helm-hub-corrupt-");
    const hub1 = makeHub(dir);
    const stored = storeSafeImageBlob(hub1.ctx, REAL_PNG_DATA_URI)!;
    hub1.store.setSetting("company_profile", { name: "Broken Blob Co", icon: hubCompanyIconPath(stored.hash), updatedAt: new Date().toISOString() });
    await hub1.close();
    activeHubs.pop();

    // Delete the stored image blob on disk to simulate storage corruption.
    rmSync(join(dir, "image-blobs", stored.hash.slice(0, 2), stored.hash), { force: true });

    const logs: string[] = [];
    const hub2 = makeHub(dir, (m) => logs.push(m));
    const health = await call(hub2, "GET", "/healthz");
    expect(health.status).toBe(503);
    expect(health.json.ok).toBe(false);
    expect(logs.some((l) => l.includes("apps_reconcile") && l.includes("image blob"))).toBe(true);

    const overview = await call(hub2, "GET", "/api/admin/overview", { key: hub2.adminKey });
    expect(overview.status).toBe(200);
    expect((overview.json.startupIssues as { step: string }[]).some((i) => i.step === "apps_reconcile")).toBe(true);
  });

  test("real SIGKILL subprocess rounds during first start recover cleanly on one undisturbed start", async () => {
    const baseDir = makeTempDir("helm-hub-sigkill-base-");
    const { adminKey, appIds } = seedLegacyHubData(baseDir);
    const cliPath = join(import.meta.dir, "..", "cli.ts");

    // Run 4 real SIGKILL rounds at staggered delays (25ms, 70ms, 130ms, 210ms)
    for (const [idx, delayMs] of [25, 70, 130, 210].entries()) {
      const roundDir = makeTempDir(`helm-hub-sigkill-r${idx}-`);
      const roundHome = makeTempDir(`helm-hub-sigkill-home-${idx}-`);
      const cp = Bun.spawnSync(["cp", "-R", `${baseDir}/.`, roundDir]);
      expect(cp.exitCode).toBe(0);

      // Pick a free port
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port!;
      probe.stop(true);

      const child = Bun.spawn(
        [process.execPath, cliPath, "--host", "127.0.0.1", "--port", String(port), "--data-dir", roundDir],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: {
            PATH: process.env.PATH ?? "/usr/sbin:/usr/bin:/bin",
            HOME: roundHome,
            HELM_DATA_DIR: join(roundHome, ".helm"),
            TMPDIR: roundHome,
            HELM_HUB_ADMIN_KEY: adminKey,
            HELM_TELEMETRY: "0",
          },
        },
      );
      childProcs.push(child);
      await Bun.sleep(delayMs);
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      await child.exited;
      childProcs.pop();

      // One undisturbed start must bring everything cleanly!
      const recovered = makeHub(roundDir);
      const health = await call(recovered, "GET", "/healthz");
      expect(health.status).toBe(200);
      expect(health.json.ok).toBe(true);
      expect(recovered.ctx.startupIssues).toEqual([]);
      verifySetupRepoReadBack(recovered.ctx, { requireSeal: true });
      for (const appId of appIds) {
        const check = verifyAppRepoReadBack(recovered.ctx, appId, { requireSeal: true });
        expect(check.sealed).toBe(true);
        expect(listStrayInternalRefs(appRepoPath(recovered.ctx, appId))).toEqual([]);
        expect(listGitLockFiles(appRepoPath(recovered.ctx, appId))).toEqual([]);
      }
      expect(listStrayInternalRefs(setupRepoPath(recovered.ctx))).toEqual([]);
      expect(listGitLockFiles(setupRepoPath(recovered.ctx))).toEqual([]);
      expect(recovered.store.getSetting<{ verified?: boolean }>(SETUP_MIGRATION_SETTING_KEY)?.value?.verified).toBe(true);
      await recovered.close();
      activeHubs.pop();
    }
  }, 30_000);
});
