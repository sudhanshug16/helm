import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppDoc,
  type ComponentId,
  HUB_COMPANY_ICON_PATH_RE,
  HUB_IMAGE_BLOB_PATH_RE,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
  newStudioId,
  summarizeAppCapabilities,
} from "@helm/protocol";
import { APPS_DASHBOARD_SCRIPT } from "../apps-dashboard";
import {
  appRepoPath,
  parseCommitMetadata,
  readRefOidFast,
  reconcileAppRepoUnlocked,
  shareAppLocked,
} from "../apps-git";
import { renderJoinPage } from "../join-page";
import { createHubServer, type HubServer } from "../server";
import { stripSetupItemSecrets, validateSetupDoc } from "../setup-git";
import { call, createUser } from "./helpers";

/**
 * Hub security invariants: audience & setup bookkeeping, capability analysis,
 * role-scoped invite previews, repo-bound commit seals, lock-scoped mutations,
 * install visibility, content-addressed raster images, and URL secret rules.
 */

const cleanupDirs: string[] = [];
const activeHubs: HubServer[] = [];

// Minimal valid 1x1 transparent PNG
const REAL_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeHub(): HubServer {
  const dir = makeTempDir("helm-hub-rules-");
  const h = createHubServer({
    dataDir: dir,
    adminKey: "hka_hub_rules_admin_key_0000000001",
    log: () => {},
  });
  activeHubs.push(h);
  return h;
}

async function listenHub(hub: HubServer): Promise<{ baseUrl: string; stop: () => void }> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: hub.fetch,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  hub.ctx.publicUrl = baseUrl;
  return { baseUrl, stop: () => server.stop(true) };
}

function gitAuthUrl(baseUrl: string, apiKey: string, path: string): string {
  const u = new URL(baseUrl);
  return `${u.protocol}//helm:${encodeURIComponent(apiKey)}@${u.host}${path}`;
}

async function gitClient(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: cwd,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@company.test",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@company.test",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function makeSimpleAppDoc(name = "Company Orders", connUrl = "https://orders.company.test/mcp"): AppDoc {
  const doc = createBlankApp({ name, description: "Orders overview" });
  const pg = doc.homePageId as PageId;
  const qid = newStudioId("query") as QueryId;
  const cid = newStudioId("component") as ComponentId;
  doc.connections = {
    orders: { name: "Orders", url: connUrl, why: "Read orders" },
  };
  doc.queries[qid] = { kind: "list", pageId: pg, connection: "orders", resource: "orders" };
  doc.components[cid] = {
    type: "table",
    title: "Orders",
    query: qid,
    columns: [{ id: "col_id0001", label: "ID", field: "id" }],
    emptyText: "No orders yet.",
    errorText: "Couldn't load orders.",
  };
  doc.pages[pg]!.components.push(cid);
  return canonicalAppDoc(doc);
}

afterEach(() => {
  while (activeHubs.length > 0) {
    try {
      activeHubs.pop()!.close();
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

describe("Hub audience, setup bookkeeping, and capability rules", () => {
  test("a trusted person changing an app audience to everybody always waits for admin approval and never edits Company Setup", async () => {
    const hub = makeHub();
    const person = await createUser(hub, "trusted-person@company.test", { name: "Pat Person", role: "person" });

    const v1 = await call(hub, "POST", "/api/apps/share", {
      key: person.key,
      body: {
        hubAppId: "pat-app",
        name: "Pat App",
        about: "Team helper",
        audience: "opt_in",
        doc: makeSimpleAppDoc("Pat App"),
      },
    });
    expect(v1.status).toBe(201);
    expect(v1.json.state).toBe("waiting");

    const approve = await call(hub, "POST", `/api/approvals/${v1.json.approvalId}/decide`, {
      key: hub.adminKey,
      body: { approve: true, word: "OK", trustAuthor: true },
    });
    expect(approve.status).toBe(200);

    const setupBefore = await call(hub, "GET", "/api/setup", { key: hub.adminKey });
    expect(setupBefore.json.release).toBe(0);

    const v2 = await call(hub, "POST", "/api/apps/share", {
      key: person.key,
      body: {
        hubAppId: "pat-app",
        name: "Pat App",
        about: "Now for everybody",
        audience: "everybody",
        doc: makeSimpleAppDoc("Pat App"),
      },
    });
    expect(v2.status).toBe(201);

    const setupAfter = await call(hub, "GET", "/api/setup", { key: hub.adminKey });
    const appInSetup = (setupAfter.json.doc.items as { kind: string; id: string }[]).some(
      (i) => i.kind === "app" && i.id === "pat-app",
    );
    expect({ state: v2.json.state, setupRelease: setupAfter.json.release, appInSetup }).toEqual({
      state: "waiting",
      setupRelease: 0,
      appInSetup: false,
    });
  });

  test("Hub setup bookkeeping removes an editor-withdrawn everybody app while preserving hidden admin-only and locked items", async () => {
    const hub = makeHub();
    const editor = await createUser(hub, "ed@company.test", { name: "Ed Editor", role: "editor" });

    const r1 = await call(hub, "PUT", "/api/setup", {
      key: hub.adminKey,
      body: {
        items: [
          {
            kind: "fact",
            id: "admin-runbook",
            label: "Admin Runbook",
            who: { role: "admin" },
            must: true,
            locked: ["data.text"],
            data: { text: "Internal admin-only instructions." },
          },
        ],
      },
    });
    expect(r1.status).toBe(200);

    const share = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: {
        hubAppId: "everybody-ops",
        name: "Everybody Ops",
        about: "Ops app",
        audience: "everybody",
        doc: makeSimpleAppDoc("Everybody Ops"),
      },
    });
    expect(share.status).toBe(201);
    const setupWithApp = await call(hub, "GET", "/api/setup", { key: hub.adminKey });
    expect((setupWithApp.json.doc.items as { id: string }[]).some((i) => i.id === "everybody-ops")).toBe(true);

    const withdraw = await call(hub, "POST", "/api/apps/everybody-ops/withdraw", {
      key: editor.key,
      body: { reason: "Broken" },
    });
    expect(withdraw.status).toBe(200);

    const setupAfterWithdraw = await call(hub, "GET", "/api/setup", { key: hub.adminKey });
    const itemsAfter = setupAfterWithdraw.json.doc.items as { kind: string; id: string; must: boolean; locked: string[] }[];
    expect(itemsAfter.some((i) => i.kind === "app" && i.id === "everybody-ops")).toBe(false);
    const adminItem = itemsAfter.find((i) => i.id === "admin-runbook");
    expect(adminItem).toBeDefined();
    expect(adminItem!.must).toBe(true);
    expect(adminItem!.locked).toEqual(["data.text"]);
  });

  test("if Hub setup bookkeeping fails during an app share, the whole request fails and rolls back app git and SQLite", async () => {
    const hub = makeHub();
    const editor = await createUser(hub, "ed-tx@company.test", { name: "Ed Tx", role: "editor" });
    const editorRecord = hub.ctx.store.getUser(editor.userId)!;

    await expect(
      shareAppLocked(hub.ctx, {
        hubAppId: "atomic-app",
        name: "Atomic App",
        about: "Must roll back on setup failure",
        icon: "",
        audience: "everybody",
        words: "v1",
        doc: makeSimpleAppDoc("Atomic App"),
        principal: { kind: "user", user: editorRecord, keyId: "k1", cloud: false },
        authorUser: editorRecord,
        bookkeepSetup: async () => {
          throw new Error("Simulated setup storage failure");
        },
      }),
    ).rejects.toThrow("Simulated setup storage failure");

    expect(hub.ctx.store.getHubApp("atomic-app")).toBeNull();
    expect(readRefOidFast(appRepoPath(hub.ctx, "atomic-app"), "refs/heads/main")).toBeNull();
  });

  test("recordComments with omitted allowAdd counts as a write in shared capabilities and requires admin approval", async () => {
    const hub = makeHub();
    const person = await createUser(hub, "trusted-cmt@company.test", { name: "Cam Person", role: "person" });

    const v1Doc = makeSimpleAppDoc("Tickets");
    const v1 = await call(hub, "POST", "/api/apps/share", {
      key: person.key,
      body: { hubAppId: "tickets-cmt", name: "Tickets", about: "Read-only tickets", audience: "opt_in", doc: v1Doc },
    });
    expect(v1.status).toBe(201);
    await call(hub, "POST", `/api/approvals/${v1.json.approvalId}/decide`, {
      key: hub.adminKey,
      body: { approve: true, trustAuthor: true },
    });

    const v2Doc = structuredClone(v1Doc);
    const cmtId = newStudioId("component") as ComponentId;
    v2Doc.components[cmtId] = {
      type: "recordComments",
      label: "Notes",
      connection: "orders",
      resource: "orders",
      recordId: { const: "101" },
    };
    v2Doc.pages[v2Doc.homePageId]!.components.push(cmtId);
    const canonicalV2 = canonicalAppDoc(v2Doc);

    const caps = summarizeAppCapabilities(canonicalV2);
    expect(caps.writes.length).toBeGreaterThan(0);
    expect(caps.writeKeys.some((k) => k.includes("record_comment_add"))).toBe(true);

    const v2 = await call(hub, "POST", "/api/apps/share", {
      key: person.key,
      body: { hubAppId: "tickets-cmt", name: "Tickets", about: "With comments", audience: "opt_in", doc: canonicalV2 },
    });
    expect(v2.status).toBe(201);
    expect(v2.json.state).toBe("waiting");

    const appr = await call(hub, "GET", `/api/approvals/${v2.json.approvalId}`, { key: hub.adminKey });
    expect(appr.status).toBe(200);
    expect((appr.json.writes as string[]).length).toBeGreaterThan(0);
  });

  test("invite previews show only the setup commands that match the invited person's role", async () => {
    const hub = makeHub();
    const adminSetup = await call(hub, "PUT", "/api/setup", {
      key: hub.adminKey,
      body: {
        items: [
          {
            kind: "connection",
            id: "admin-prod-db",
            label: "Admin Prod Bastion",
            who: { role: "admin" },
            must: false,
            locked: [],
            data: {
              id: "admin-prod-db",
              name: "Admin Prod Bastion",
              transport: "stdio",
              command: "/opt/internal/prod-bastion-mcp",
              args: ["--cluster", "prod-us-east-secret"],
            },
          },
          {
            kind: "connection",
            id: "shared-helper",
            label: "Shared Helper",
            who: "everybody",
            must: false,
            locked: [],
            data: {
              id: "shared-helper",
              name: "Shared Helper",
              transport: "stdio",
              command: "npx",
              args: ["@company/helper"],
            },
          },
        ],
      },
    });
    expect(adminSetup.status).toBe(200);

    const personInviteRes = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "newbie@company.test", name: "New Hire", role: "person" },
    });
    expect(personInviteRes.status).toBe(201);
    const personToken = ((personInviteRes.json.invite as { url: string }).url.split("#")[1])!;

    const personInviteRead = await call(hub, "POST", "/api/invites/read", {
      body: { token: personToken },
    });
    expect(personInviteRead.status).toBe(200);
    const personCommands = personInviteRead.json.commands as { name: string; command: string }[];
    expect(personCommands.some((cmd) => cmd.command.includes("prod-bastion-mcp") || cmd.name.includes("Admin Prod Bastion"))).toBe(false);
    expect(personCommands.some((cmd) => cmd.name === "Shared Helper")).toBe(true);

    const adminInviteRes = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "new-admin@company.test", name: "New Admin", role: "admin" },
    });
    expect(adminInviteRes.status).toBe(201);
    const adminToken = ((adminInviteRes.json.invite as { url: string }).url.split("#")[1])!;
    const adminInviteRead = await call(hub, "POST", "/api/invites/read", {
      body: { token: adminToken },
    });
    expect(adminInviteRead.status).toBe(200);
    const adminCommands = adminInviteRead.json.commands as { name: string; command: string }[];
    expect(adminCommands.some((cmd) => cmd.name === "Admin Prod Bastion")).toBe(true);
  });
});

describe("Hub commit seals, repository locks, install visibility, images, and URL secrets", () => {
  test("Hub commit seals bind repository identity so a sealed commit cannot verify in a different repository", async () => {
    const hub = makeHub();
    const person = await createUser(hub, "author-a@company.test", { name: "Alex Author", role: "person" });

    const shareA = await call(hub, "POST", "/api/apps/share", {
      key: person.key,
      body: { hubAppId: "app-source", name: "Source App", about: "A", audience: "opt_in", doc: makeSimpleAppDoc("Source App") },
    });
    expect(shareA.status).toBe(201);
    const approveA = await call(hub, "POST", `/api/approvals/${shareA.json.approvalId}/decide`, {
      key: hub.adminKey,
      body: { approve: true, word: "Approved for App A" },
    });
    expect(approveA.status).toBe(200);

    const repoA = appRepoPath(hub.ctx, "app-source");
    const repoB = appRepoPath(hub.ctx, "app-moved-target");
    const headA = readRefOidFast(repoA, "refs/heads/main")!;
    expect(headA).toBeTruthy();

    cpSync(repoA, repoB, { recursive: true });

    const { indexedReleases } = reconcileAppRepoUnlocked(hub.ctx, "app-moved-target");
    expect(indexedReleases.length).toBe(1);
    const sealKey = hub.ctx.store.getSetting<string>("hub_commit_seal_key_v1")!.value;
    const metaA = parseCommitMetadata(repoA, headA, sealKey);
    const metaB = parseCommitMetadata(repoB, headA, sealKey);
    const metaAsSetup = parseCommitMetadata(repoA, headA, sealKey, { kind: "setup" });

    expect(metaA.sealed).toBe(true);
    expect(metaAsSetup.sealed).toBe(false);
    expect({ sealed: metaB.sealed, approvedBy: indexedReleases[0]!.approvedBy }).toEqual({
      sealed: false,
      approvedBy: null,
    });
  });

  test("git pushes re-check recall status and admin locks inside the per-repo lock", async () => {
    const hub = makeHub();
    const { baseUrl, stop } = await listenHub(hub);
    try {
      const editor = await createUser(hub, "racer@company.test", { name: "Ed Racer", role: "editor" });
      const share = await call(hub, "POST", "/api/apps/share", {
        key: editor.key,
        body: { hubAppId: "race-app", name: "Race App", about: "v1", audience: "opt_in", doc: makeSimpleAppDoc("Race App") },
      });
      expect(share.status).toBe(201);

      const work = makeTempDir("helm-hub-race-");
      expect((await gitClient(work, ["clone", gitAuthUrl(baseUrl, editor.key, "/git/apps/race-app.git"), "."])).code).toBe(0);
      writeFileSync(join(work, "README.md"), "# Race App\n\nUpdated while recall is in flight.\n");
      expect((await gitClient(work, ["add", "README.md"])).code).toBe(0);
      expect((await gitClient(work, ["commit", "-m", "Push while recall in flight"])).code).toBe(0);

      let releaseBlocker!: () => void;
      const blocker = new Promise<void>((r) => {
        releaseBlocker = r;
      });
      hub.ctx.repoLocks ??= new Map();
      hub.ctx.repoLocks.set("app:race-app", blocker);

      const pushPromise = gitClient(work, ["push", "origin", "main"]);
      await Bun.sleep(250);
      hub.ctx.store.updateHubAppState("race-app", "withdrawn", { recalled: true, reason: "Recalled mid-push" });
      releaseBlocker();

      const pushRes = await pushPromise;
      const appAfter = hub.ctx.store.getHubApp("race-app")!;
      expect({ pushExitZero: pushRes.code === 0, releaseAfter: appAfter.release }).toEqual({
        pushExitZero: false,
        releaseAfter: 1,
      });

      // Also verify an in-flight push sees newly added admin locks read inside the repo lock.
      const restore = await call(hub, "POST", "/api/apps/race-app/restore", { key: hub.adminKey, body: {} });
      expect(restore.status).toBe(200);
      const lockWork = makeTempDir("helm-hub-lock-race-");
      expect((await gitClient(lockWork, ["clone", gitAuthUrl(baseUrl, editor.key, "/git/apps/race-app.git"), "."])).code).toBe(0);
      const appJsonPath = join(lockWork, "app.json");
      const editedDoc = JSON.parse(await Bun.file(appJsonPath).text()) as AppDoc;
      editedDoc.connections!.orders!.url = "https://other.company.test/mcp";
      writeFileSync(appJsonPath, `${JSON.stringify(editedDoc, null, 2)}\n`);
      expect((await gitClient(lockWork, ["add", "app.json"])).code).toBe(0);
      expect((await gitClient(lockWork, ["commit", "-m", "Change locked connection"])).code).toBe(0);

      let releaseLockBlocker!: () => void;
      const lockBlocker = new Promise<void>((r) => {
        releaseLockBlocker = r;
      });
      hub.ctx.repoLocks.set("app:race-app", lockBlocker);

      const lockPushPromise = gitClient(lockWork, ["push", "origin", "main"]);
      await Bun.sleep(250);
      hub.ctx.store.updateHubAppLocks("race-app", ["connections.orders.url"]);
      releaseLockBlocker();

      const lockPushRes = await lockPushPromise;
      expect(lockPushRes.code).not.toBe(0);
      expect(hub.ctx.store.getHubApp("race-app")!.release).toBe(1);
    } finally {
      stop();
    }
  });

  test("install reporting ignores hidden apps and answers unknown and waiting apps alike", async () => {
    const hub = makeHub();
    const author = await createUser(hub, "alice-wait@company.test", { name: "Alice", role: "person" });
    const snoop = await createUser(hub, "bob-snoop@company.test", { name: "Bob", role: "person" });

    const waiting = await call(hub, "POST", "/api/apps/share", {
      key: author.key,
      body: {
        hubAppId: "secret-payroll-draft",
        name: "Secret Q4 Layoff Planner",
        about: "Confidential draft",
        audience: "opt_in",
        doc: makeSimpleAppDoc("Secret Q4 Layoff Planner"),
      },
    });
    expect(waiting.status).toBe(201);
    expect(waiting.json.state).toBe("waiting");

    // Direct install probe: waiting app and nonexistent app must return identical 404 responses.
    const installMissing = await call(hub, "POST", "/api/apps/does-not-exist-app/install", { key: snoop.key });
    const installWaiting = await call(hub, "POST", "/api/apps/secret-payroll-draft/install", { key: snoop.key });
    expect(installWaiting.status).toBe(installMissing.status);
    expect(installWaiting.status).toBe(404);
    expect(installWaiting.json).toEqual(installMissing.json);

    const probe = await call(hub, "POST", "/api/apps/sync-installs", {
      key: snoop.key,
      body: { installed: [{ hubAppId: "secret-payroll-draft", release: 1 }] },
    });
    expect(probe.status).toBe(200);

    await call(hub, "POST", `/api/approvals/${waiting.json.approvalId}/decide`, {
      key: hub.adminKey,
      body: { approve: false, word: "Rejected: HR confidential" },
    });

    // Never-released rejected/recalled app also answers identically to unknown on install.
    const installNeverReleased = await call(hub, "POST", "/api/apps/secret-payroll-draft/install", { key: snoop.key });
    expect(installNeverReleased.status).toBe(404);
    expect(installNeverReleased.json).toEqual(installMissing.json);

    const leak = await call(hub, "GET", "/api/apps/secret-payroll-draft", { key: snoop.key });
    expect({
      probeCount: probe.json.count,
      leakedName: (leak.json.recall as { name?: string } | undefined)?.name ?? null,
    }).toEqual({
      probeCount: 0,
      leakedName: null,
    });
  });

  test("approval screenshots and company icons allow only real PNG/JPEG/WebP stored as content-addressed /api/images blobs", async () => {
    const hub = makeHub();
    const author = await createUser(hub, "svg-author@company.test", { name: "Sam", role: "person" });

    const svgPayload = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64")}`;
    const forgedPngPayload = `data:image/png;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64")}`;

    const badShare = await call(hub, "POST", "/api/apps/share", {
      key: author.key,
      body: {
        hubAppId: "svg-shot-app",
        name: "SVG Shot App",
        about: "Attached SVG + tracking URL",
        audience: "opt_in",
        doc: makeSimpleAppDoc("SVG Shot App"),
        screenshots: [svgPayload, forgedPngPayload, "/api/admin/users", "https://evil.example.test/pixel.png"],
      },
    });
    expect(badShare.status).toBe(201);

    const badAppr = await call(hub, "GET", `/api/approvals/${badShare.json.approvalId}`, { key: hub.adminKey });
    expect(badAppr.status).toBe(200);
    const storedBadShots = badAppr.json.screenshots as string[];

    // Valid real PNG is stored as a SHA-256 content-addressed blob at `/api/images/<64-hex>`
    const goodShare = await call(hub, "POST", "/api/apps/share", {
      key: author.key,
      body: {
        hubAppId: "real-shot-app",
        name: "Real Shot App",
        about: "Real PNG screenshot",
        audience: "opt_in",
        doc: makeSimpleAppDoc("Real Shot App"),
        screenshots: [REAL_PNG_DATA_URI, svgPayload],
      },
    });
    expect(goodShare.status).toBe(201);
    const goodAppr = await call(hub, "GET", `/api/approvals/${goodShare.json.approvalId}`, { key: hub.adminKey });
    const storedGoodShots = goodAppr.json.screenshots as string[];
    expect(storedGoodShots.length).toBe(1);
    expect(HUB_IMAGE_BLOB_PATH_RE.test(storedGoodShots[0]!)).toBe(true);

    // Unauthenticated fetch of approval screenshot is rejected (401) and never cached public
    const unauthBlobRes = await hub.fetch(new Request(`http://hub.local${storedGoodShots[0]}`));
    expect(unauthBlobRes.status).toBe(401);
    expect((unauthBlobRes.headers.get("cache-control") ?? "").toLowerCase()).toContain("no-store");

    // Authenticated admin fetch of the stored image blob succeeds with safe private headers
    const blobRes = await hub.fetch(
      new Request(`http://hub.local${storedGoodShots[0]}`, {
        headers: { authorization: `Bearer ${hub.adminKey}` },
      }),
    );
    expect(blobRes.status).toBe(200);
    expect(blobRes.headers.get("content-type")).toBe("image/png");
    expect(blobRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(blobRes.headers.get("content-security-policy")).toContain("sandbox");
    expect(blobRes.headers.get("cache-control")).toBe("private, no-store");

    // Unknown or non-hex blob paths return 404 when authenticated
    const missingBlob = await hub.fetch(
      new Request(`http://hub.local/api/images/${"0".repeat(64)}`, {
        headers: { authorization: `Bearer ${hub.adminKey}` },
      }),
    );
    expect(missingBlob.status).toBe(404);
    const badPathBlob = await hub.fetch(
      new Request("http://hub.local/api/images/not-a-sha256", {
        headers: { authorization: `Bearer ${hub.adminKey}` },
      }),
    );
    expect(badPathBlob.status).toBe(404);

    // Company icon stores real PNG as `/api/public/company-icon/<hash>` and rejects forged PNG magic bytes
    const forgedIcon = await call(hub, "PUT", "/api/company", {
      key: hub.adminKey,
      body: { name: "Acme", icon: forgedPngPayload },
    });
    expect(forgedIcon.status).toBe(400);

    const goodIcon = await call(hub, "PUT", "/api/company", {
      key: hub.adminKey,
      body: { name: "Acme", icon: REAL_PNG_DATA_URI },
    });
    expect(goodIcon.status).toBe(200);
    expect(HUB_COMPANY_ICON_PATH_RE.test(String(goodIcon.json.icon))).toBe(true);
    const pubIconRes = await hub.fetch(new Request(`http://hub.local${String(goodIcon.json.icon)}`));
    expect(pubIconRes.status).toBe(200);
    expect(pubIconRes.headers.get("content-type")).toBe("image/png");

    const fn = new Function(`${APPS_DASHBOARD_SCRIPT}; return HelmApps.safeImgSrc;`) as () => (s: string) => string;
    const safeImgSrc = fn();
    expect({
      storedShotsCount: storedBadShots.length,
      dashboardAllowsSvg: Boolean(safeImgSrc(svgPayload)),
      dashboardAllowsForgedPng: Boolean(safeImgSrc(forgedPngPayload)),
      dashboardAllowsApiPath: Boolean(safeImgSrc("/api/admin/users")),
      dashboardAllowsBlobPath: safeImgSrc(storedGoodShots[0]!) === storedGoodShots[0],
    }).toEqual({
      storedShotsCount: 0,
      dashboardAllowsSvg: false,
      dashboardAllowsForgedPng: false,
      dashboardAllowsApiPath: false,
      dashboardAllowsBlobPath: true,
    });
  });

  test("addresses with user info, fragments, or non-allowlisted query params are refused or stripped with plain guidance while harmless params pass", async () => {
    const hub = makeHub();
    const editor = await createUser(hub, "url-tok@company.test", { name: "Uma", role: "editor" });

    const docWithUrlToken = makeSimpleAppDoc(
      "Leaky Tool",
      "https://api.vendor.test/mcp?key=VENDOR_KEY_999888#access_token=FRAG_TOKEN_777666",
    );
    const shareRes = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: {
        hubAppId: "leaky-url-app",
        name: "Leaky Tool",
        about: "Tool with URL fragment token",
        audience: "opt_in",
        doc: docWithUrlToken,
      },
    });
    expect(shareRes.status).toBe(400);
    expect(JSON.stringify(shareRes.json)).toContain("sign in on your own computer");

    // Harmless allowlisted query params pass cleanly
    const docWithHarmlessQuery = makeSimpleAppDoc("Clean Tool", "https://api.vendor.test/mcp?v=2&region=us");
    const cleanShareRes = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: {
        hubAppId: "clean-url-app",
        name: "Clean Tool",
        about: "Harmless query params",
        audience: "opt_in",
        doc: docWithHarmlessQuery,
      },
    });
    expect(cleanShareRes.status).toBe(201);

    const setupDoc = {
      schemaVersion: 1,
      name: "Company Setup",
      description: "",
      items: [
        {
          kind: "connection" as const,
          id: "vendor-mcp",
          label: "Vendor MCP",
          who: "everybody" as const,
          must: false,
          locked: [],
          data: {
            id: "vendor-mcp",
            name: "Vendor MCP",
            transport: "http",
            url: "https://api.vendor.test/mcp?v=2&key=VENDOR_KEY_999888#access_token=FRAG_TOKEN_777666",
          },
        },
      ],
    };
    const setupValid = validateSetupDoc(setupDoc);
    const stripped = stripSetupItemSecrets(setupDoc.items[0]!);
    const strippedUrl = String(stripped.item.data.url ?? "");

    expect({
      setupValidOk: setupValid.ok,
      strippedStillHasKey: strippedUrl.includes("VENDOR_KEY_999888"),
      strippedStillHasFrag: strippedUrl.includes("FRAG_TOKEN_777666"),
      strippedKeptHarmlessParam: strippedUrl.includes("v=2"),
    }).toEqual({
      setupValidOk: false,
      strippedStillHasKey: false,
      strippedStillHasFrag: false,
      strippedKeptHarmlessParam: true,
    });
  });
});

describe("Hub idempotency, invite escaping, and issue isolation", () => {
  test("Hub idempotency records are strictly scoped by actorKey", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice-idem@company.test", { name: "Alice", role: "person" });
    const bob = await createUser(hub, "bob-idem@company.test", { name: "Bob", role: "person" });

    const guessedReqId = "req_shared_predictable_001";
    const aliceShare = await call(hub, "POST", "/api/apps/share", {
      key: alice.key,
      body: {
        hubAppId: "alice-private-draft",
        requestId: guessedReqId,
        name: "Alice Private Draft",
        about: "Confidential",
        audience: "opt_in",
        doc: makeSimpleAppDoc("Alice Private Draft"),
      },
    });
    expect(aliceShare.status).toBe(201);
    expect(aliceShare.json.hubAppId).toBe("alice-private-draft");

    const bobShare = await call(hub, "POST", "/api/apps/share", {
      key: bob.key,
      body: {
        hubAppId: "bob-other-app",
        requestId: guessedReqId,
        name: "Bob Other App",
        about: "Mine",
        audience: "opt_in",
        doc: makeSimpleAppDoc("Bob Other App"),
      },
    });
    expect(bobShare.status).toBe(201);
    expect(bobShare.json.hubAppId).toBe("bob-other-app");
    expect(bobShare.json.approvalId).not.toBe(aliceShare.json.approvalId);
  });

  test("Company name and picture reject SVG or HTML icons and escape script tags on /join", async () => {
    const hub = makeHub();
    const svgIcon = `data:image/svg+xml;base64,${Buffer.from("<svg onload=alert(1)/>").toString("base64")}`;
    const badSvg = await call(hub, "PUT", "/api/company", {
      key: hub.adminKey,
      body: { name: "Acme", icon: svgIcon },
    });
    expect(badSvg.status).toBe(400);

    const htmlIcon = `data:text/html;base64,${Buffer.from("<script>alert(1)</script>").toString("base64")}`;
    const badHtml = await call(hub, "PUT", "/api/company", {
      key: hub.adminKey,
      body: { name: "Acme", icon: htmlIcon },
    });
    expect(badHtml.status).toBe(400);

    const xssName = `Acme <script>alert(1)</script>"'`;
    const okName = await call(hub, "PUT", "/api/company", {
      key: hub.adminKey,
      body: { name: xssName },
    });
    expect(okName.status).toBe(200);

    const joinHtml = renderJoinPage(xssName, "mac", "");
    expect(joinHtml).not.toContain("<script>alert(1)</script>");
    expect(joinHtml).toContain("&#60;script&#62;alert(1)&#60;/script&#62;");
  });

  test("Hub issues and telemetry runs prevent cross-user reads and updates", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice-iss@company.test", { name: "Alice", role: "person" });
    const bob = await createUser(hub, "bob-iss@company.test", { name: "Bob", role: "person" });

    const postIssue = await call(hub, "POST", "/api/issues", {
      key: alice.key,
      body: { kind: "automation_bug", severity: "medium", title: "Alice private bug", description: "Contains Alice data" },
    });
    expect(postIssue.status).toBe(201);

    const bobIssues = await call(hub, "GET", "/api/issues", { key: bob.key });
    expect(bobIssues.status).toBe(200);
    expect((bobIssues.json.issues as unknown[]).length).toBe(0);

    const bobPatch = await call(hub, "PATCH", `/api/issues/${postIssue.json.issue.id}`, {
      key: bob.key,
      body: { status: "resolved" },
    });
    expect(bobPatch.status).toBe(404);
  });
});
