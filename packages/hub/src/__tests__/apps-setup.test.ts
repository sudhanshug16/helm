import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalAppDoc, createBlankApp } from "@helm/protocol";
import { commitFilesFastImport, ensureHookedBareRepo, getCommitSealKey, gitBaseEnv, readRefOidFast, verifyCommitSeal } from "../apps-git";
import { HubStore } from "../db";
import { createHubServer, type HubServer } from "../server";
import {
  SETUP_MIGRATION_SETTING_KEY,
  type SetupDoc,
  hashSetupDoc,
  setupRepoPath,
} from "../setup-git";
import { call, createUser } from "./helpers";

const reqJson = (hub: HubServer, method: string, path: string, init: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  call(hub, method, path, { key: init.token, body: init.body, headers: init.headers });

const dirs: string[] = [];
const hubs: HubServer[] = [];

function makeListeningHub(dataDir?: string): { hub: HubServer; dir: string; baseUrl: string } {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "helm-hub-setup-"));
  if (!dataDir) dirs.push(dir);
  const hub = createHubServer({ dataDir: dir, adminKey: "hka_test_setup_admin_key_1234567890", log: () => {} });
  hubs.push(hub);
  hub.listen(0, "127.0.0.1");
  return { hub, dir, baseUrl: hub.ctx.publicUrl };
}

afterEach(async () => {
  while (hubs.length > 0) await hubs.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function gitClient(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...gitBaseEnv(),
      GIT_AUTHOR_NAME: "Admin",
      GIT_AUTHOR_EMAIL: "admin@laundry.test",
      GIT_COMMITTER_NAME: "Admin",
      GIT_COMMITTER_EMAIL: "admin@laundry.test",
    },
  });
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

const authUrl = (baseUrl: string, key: string, repoPath: string): string =>
  `${baseUrl.replace("http://", `http://helm:${encodeURIComponent(key)}@`)}${repoPath}`;

function sampleSetupDoc(): SetupDoc {
  return {
    schemaVersion: 1,
    name: "Laundry Co Setup",
    description: "Everything staff need on day one.",
    items: [
      {
        kind: "site",
        id: "dispatch-chat",
        label: "Dispatch Chat",
        who: "everybody",
        must: true,
        locked: ["data.url"],
        data: { id: "dispatch-chat", name: "Dispatch Chat", url: "https://chat.laundry.test" },
      },
      {
        kind: "connection",
        id: "laundry-ops",
        label: "Laundry Ops",
        who: "everybody",
        must: true,
        locked: [],
        data: { id: "laundry-ops", name: "Laundry Ops", transport: "http", url: "https://ops.laundry.test/mcp", oauth: { enabled: true } },
      },
      {
        kind: "skill",
        id: "intake-checklist",
        label: "Intake checklist",
        who: "everybody",
        must: false,
        locked: [],
        data: { slug: "intake-checklist", content: "Check pockets and delicate tags." },
      },
      {
        kind: "fact",
        id: "pickup-window",
        label: "Pickup window",
        who: "everybody",
        must: false,
        locked: [],
        data: { content: "Morning pickups run 7am-10am." },
      },
      {
        kind: "first_step",
        id: "signin-ops",
        label: "Sign in to Laundry Ops",
        who: { role: "editor" },
        must: false,
        locked: [],
        data: { kind: "connection", target: "laundry-ops" },
      },
    ],
  };
}

describe("Company Setup: releases, accidental wipe guard, rollback, secret stripping, and git push", () => {
  test("admin removes everything by accident (blocked without confirm & blocked on git push) and rolls back cleanly", async () => {
    const { hub, baseUrl } = makeListeningHub();
    const admin = await createUser(hub, "admin@laundry.test", { name: "Admin", role: "admin" });
    const editor = await createUser(hub, "editor@laundry.test", { name: "Editor", role: "editor" });
    const person = await createUser(hub, "driver@laundry.test", { name: "Driver", role: "person" });

    // Release r1 with 5 items (4 for everybody, 1 for editor role only).
    const r1Doc = sampleSetupDoc();
    const rel1 = await reqJson(hub, "POST", "/api/setup/release", {
      token: admin.key,
      body: { doc: r1Doc, words: "Initial company setup" },
    });
    expect(rel1.status).toBe(201);
    expect(rel1.json).toMatchObject({ ok: true, release: 1, itemCount: 5 });

    // Person sees only the 4 `everybody` items (not the `editor`-scoped item); ETag returns 304 on repeat.
    const p1 = await hub.fetch(new Request("http://hub.test/api/setup", { headers: { authorization: `Bearer ${person.key}` } }));
    expect(p1.status).toBe(200);
    const p1Etag = p1.headers.get("etag")!;
    const p1Body = (await p1.json()) as { release: number; items: { id: string }[] };
    expect(p1Body.release).toBe(1);
    expect(p1Body.items.length).toBe(4);
    expect(p1Body.items.some((i) => i.id === "signin-ops")).toBe(false);

    const p1Cached = await hub.fetch(
      new Request("http://hub.test/api/setup", { headers: { authorization: `Bearer ${person.key}`, "if-none-match": p1Etag } }),
    );
    expect(p1Cached.status).toBe(304);

    // Editor sees all 5 items.
    const edSetup = await reqJson(hub, "GET", "/api/setup", { token: editor.key });
    expect((edSetup.json.items as unknown[]).length).toBe(5);

    // 1. Accidental wipe via HTTP without `confirmRemovals: true` -> refused with 409 and exact count!
    const emptyDoc: SetupDoc = { schemaVersion: 1, name: "Laundry Co Setup", description: "", items: [] };
    const refusedHttp = await reqJson(hub, "POST", "/api/setup/release", {
      token: admin.key,
      body: { doc: emptyDoc, baseRelease: 1, words: "Oops wiped" },
    });
    expect(refusedHttp.status).toBe(409);
    expect(refusedHttp.json.requiresConfirmation).toBe(true);
    expect((refusedHttp.json.diff as { removedCount: number }).removedCount).toBe(5);

    // 2. Accidental bulk wipe via `git push /git/setup.git` -> refused by pre-receive hook with plain words!
    const work = mkdtempSync(join(tmpdir(), "helm-setup-git-"));
    dirs.push(work);
    expect((await gitClient(work, ["clone", authUrl(baseUrl, admin.key, "/git/setup.git"), "repo"])).code).toBe(0);
    const repoDir = join(work, "repo");
    writeFileSync(join(repoDir, "setup.json"), JSON.stringify(emptyDoc, null, 2));
    expect((await gitClient(repoDir, ["add", "setup.json"])).code).toBe(0);
    expect((await gitClient(repoDir, ["commit", "-m", "Accidentally empty setup"])).code).toBe(0);
    const badPush = await gitClient(repoDir, ["push", "origin", "main"]);
    expect(badPush.code).not.toBe(0);
    expect(badPush.stderr).toContain("accidental wipe");

    // 3. Editor cannot clone `/git/setup.git` (admin-only) and cannot remove locks via HTTP!
    const edWork = mkdtempSync(join(tmpdir(), "helm-setup-ed-"));
    dirs.push(edWork);
    expect((await gitClient(edWork, ["clone", authUrl(baseUrl, editor.key, "/git/setup.git"), "repo"])).code).not.toBe(0);
    const unlockedDoc = structuredClone(r1Doc);
    unlockedDoc.items.find((i) => i.id === "dispatch-chat")!.locked = [];
    const edLockHttp = await reqJson(hub, "PUT", "/api/setup", {
      token: editor.key,
      body: { doc: unlockedDoc, baseRelease: 1, words: "Editor removes lock" },
    });
    expect(edLockHttp.status).toBe(403);
    expect(String(edLockHttp.json.error)).toContain("Only admins");

    // 4. Admin confirms accidental wipe via HTTP -> lands as r2 (0 items).
    const wiped = await reqJson(hub, "POST", "/api/setup/release", {
      token: admin.key,
      body: { doc: emptyDoc, baseRelease: 1, words: "Removed everything", confirmRemovals: true },
    });
    expect(wiped.status).toBe(201);
    expect(wiped.json).toMatchObject({ ok: true, release: 2, itemCount: 0 });

    // 5. Admin goes back with one-click rollback to r1 -> lands as fast-forward r3 with all 5 items restored!
    const rolled = await reqJson(hub, "POST", "/api/setup/rollback", {
      token: admin.key,
      body: { release: 1 },
    });
    expect(rolled.status).toBe(200);
    expect(rolled.json).toMatchObject({
      ok: true,
      release: 3,
      rolledBackTo: 1,
      itemCount: 5,
      hash: hashSetupDoc(r1Doc),
    });
    expect(readRefOidFast(setupRepoPath(hub.ctx), "refs/tags/r3")).toBe(rolled.json.commit);

    // Release history lists 3, 2, 1 with rolledBackFrom recorded on 3.
    const hist = await reqJson(hub, "GET", "/api/setup/releases", { token: admin.key });
    expect(hist.status).toBe(200);
    const rels = hist.json.releases as { number: number; rolledBackFrom: number | null }[];
    expect(rels.map((r) => r.number)).toEqual([3, 2, 1]);
    expect(rels[0]!.rolledBackFrom).toBe(1);
  });

  test('"Give this to everybody" strips all literal secrets/tokens while preserving OAuth and ${secret:key} prompts', async () => {
    const { hub } = makeListeningHub();
    const admin = await createUser(hub, "admin@laundry.test", { name: "Admin", role: "admin" });

    const given = await reqJson(hub, "POST", "/api/setup/give", {
      token: admin.key,
      body: {
        kind: "connection",
        id: "stripe-ops",
        label: "Stripe Ops",
        data: {
          id: "stripe-ops",
          transport: "http",
          url: "https://admin:supersecret@api.stripe.test/mcp?api_key=leak123",
          apiKey: "sk-live-1234567890abcdefghij",
          headers: {
            Authorization: "Bearer ${secret:stripe_token}",
            "X-Leaked": "Bearer rawsecrettokenvalue1234567890abcdef",
          },
          oauth: { enabled: true, scopes: ["read"] },
          requiredSecrets: [{ key: "stripe_token", label: "Stripe token", target: "header", name: "Authorization", prefix: "Bearer " }],
        },
      },
    });
    expect(given.status).toBe(201);
    const stripped = given.json.strippedSecrets as string[];
    expect(stripped.length).toBeGreaterThanOrEqual(3);

    const saved = (given.json.item as { data: Record<string, unknown> }).data;
    expect(saved.apiKey).toBeUndefined();
    expect(String(saved.url)).not.toContain("supersecret");
    expect(String(saved.url)).not.toContain("leak123");
    expect((saved.headers as Record<string, string>).Authorization).toBe("Bearer ${secret:stripe_token}");
    expect((saved.headers as Record<string, string>)["X-Leaked"]).toBeUndefined();
    expect(saved.oauth).toEqual({ enabled: true, scopes: ["read"] });
  });

  test("Hub killed between /git/setup.git commit and SQLite write recovers on restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-setup-crash-"));
    dirs.push(dir);
    const { hub: hub1 } = makeListeningHub(dir);

    const doc = sampleSetupDoc();
    const repoPath = setupRepoPath(hub1.ctx);
    ensureHookedBareRepo(repoPath);
    const files = new Map<string, string>([
      ["setup.json", `${JSON.stringify(doc, null, 2)}\n`],
      ["README.md", "# Setup\n"],
      ["CHANGES.md", "# Changes\n"],
    ]);
    const commitSha = commitFilesFastImport(repoPath, {
      ref: "refs/heads/main",
      files,
      authorName: "Admin",
      authorEmail: "admin@laundry.test",
      message: "Setup release 1: Pre-crash setup\n\nHelm-Release: 1\nHelm-Words: Pre-crash setup\n",
    });

    expect(hub1.store.getLatestHubSetupReleaseMeta()).toBeNull();
    await hub1.close();
    hubs.pop();

    const { hub: hub2 } = makeListeningHub(dir);
    const recovered = hub2.store.getLatestHubSetupReleaseMeta();
    expect(recovered).not.toBeNull();
    expect(recovered!.number).toBe(1);
    expect(recovered!.commitSha).toBe(commitSha);
    expect(recovered!.itemCount).toBe(5);
    expect(readRefOidFast(setupRepoPath(hub2.ctx), "refs/tags/r1")).toBe(commitSha);
  });
});

describe("One-time migration of legacy master_template and org/shared.git", () => {
  test("migrates master_template + org/shared.git once into /git/setup.git and /git/apps/, never repeating on restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-hub-legacy-mig-"));
    dirs.push(dir);

    // 1. Seed legacy DB `master_template` + legacy `repos/org/shared.git` BEFORE Hub boots.
    const store = new HubStore(join(dir, "hub.db"));
    store.setSetting("master_template", {
      version: "2.0.0",
      name: "Laundry HQ Template",
      description: "Legacy template",
      webApps: [{ id: "ops-portal", name: "Ops Portal", url: "https://ops.laundry.test" }],
      mcpServers: [
        {
          id: "laundry-api",
          name: "Laundry API",
          transport: "http",
          url: "https://api.laundry.test/mcp",
          requiredSecrets: [{ key: "laundry_tok", label: "Token", target: "header", name: "Authorization", prefix: "Bearer " }],
        },
      ],
      recommendedHarnesses: [{ id: "gh", name: "GitHub CLI", command: "gh", installHint: "brew install gh", required: true }],
      memory: {
        facts: [{ id: "fact-1", content: "Always verify pickup bags." }],
        workingBlocks: [
          { id: "guide-intake", title: "guide:intake", content: "How to check in a laundry bag." },
          { id: "glossary", title: "Glossary", content: "Wash-and-fold terms." },
        ],
      },
      habits: [{ id: "hab-1", text: "Reply to customers warmly." }],
      dictation: {
        defaultProvider: "groq",
        proxyViaHub: true,
        dictionaryWords: ["Laundromat"],
        snippets: [{ trigger: "bag check", expansion: "Bags counted and tagged." }],
      },
      pinnedSharedAutomations: ["orders-screen", "nightly-cleanup"],
      onboardingSteps: [{ id: "step-1", title: "Sign in to Ops Portal", kind: "web_app", refId: "ops-portal" }],
    });
    store.close();

    // Populate legacy `org/shared.git` with 1 UI app (`orders-screen`) and 1 headless automation (`nightly-cleanup`).
    const orgGit = join(dir, "repos", "org", "shared.git");
    ensureHookedBareRepo(orgGit);
    const legacyFiles = new Map<string, string>([
      [
        "orders-screen/automation.json",
        JSON.stringify({
          id: "orders-screen",
          name: "Orders Screen",
          description: "Live laundry orders view",
          kind: "ui",
          uiMode: "sandbox",
          entryFile: "index.ts",
          uiEntryFile: "ui.html",
          mcpServers: ["laundry-api"],
        }),
      ],
      ["orders-screen/index.ts", "export async function render() { return { initialData: {} }; }\n"],
      ["orders-screen/ui.html", "<div>Orders Screen</div>\n"],
      [
        "nightly-cleanup/automation.json",
        JSON.stringify({
          id: "nightly-cleanup",
          name: "Nightly Cleanup",
          description: "Closes stale tickets",
          kind: "headless",
          entryFile: "index.ts",
        }),
      ],
      ["nightly-cleanup/index.ts", "export async function run() { return { ok: true }; }\n"],
    ]);
    commitFilesFastImport(orgGit, {
      ref: "refs/heads/main",
      files: legacyFiles,
      authorName: "Legacy Admin",
      authorEmail: "admin@laundry.test",
      message: "Seed legacy org/shared.git",
    });

    // 2. Boot Hub -> one-time migration runs automatically!
    const { hub: hub1 } = makeListeningHub(dir);
    expect(hub1.store.getSetting(SETUP_MIGRATION_SETTING_KEY)).toBeDefined();

    // Check migrated UI app in `/git/apps/orders-screen.git` & catalogue!
    const migratedApp = hub1.store.getHubApp("orders-screen");
    expect(migratedApp).not.toBeNull();
    expect(migratedApp!.state).toBe("live");
    expect(migratedApp!.release).toBe(1);
    expect(migratedApp!.audience).toBe("everybody");

    // Check migrated setup release 1 in `/git/setup.git`!
    const setupRes = await reqJson(hub1, "GET", "/api/setup", { token: hub1.adminKey });
    expect(setupRes.status).toBe(200);
    expect(setupRes.json.release).toBe(1);
    const items = setupRes.json.items as { kind: string; id: string }[];
    const kinds = new Set(items.map((i) => i.kind));
    expect(kinds.has("site")).toBe(true);
    expect(kinds.has("connection")).toBe(true);
    expect(kinds.has("harness")).toBe(true);
    expect(kinds.has("fact")).toBe(true);
    expect(kinds.has("skill")).toBe(true);
    expect(kinds.has("habit")).toBe(true);
    expect(kinds.has("dictation_config")).toBe(true);
    expect(kinds.has("dictation_word")).toBe(true);
    expect(kinds.has("dictation_snippet")).toBe(true);
    expect(kinds.has("first_step")).toBe(true);
    expect(kinds.has("app")).toBe(true);
    expect(kinds.has("automation")).toBe(true);
    expect(items.some((i) => i.kind === "app" && i.id === "orders-screen")).toBe(true);
    expect(items.some((i) => i.kind === "automation" && i.id === "nightly-cleanup")).toBe(true);

    // 3. Restart Hub -> migration does NOT run a second time (still release 1)!
    await hub1.close();
    hubs.pop();
    const { hub: hub2 } = makeListeningHub(dir);
    expect(hub2.store.listHubSetupReleases().length).toBe(1);
    expect(hub2.store.getHubApp("orders-screen")!.release).toBe(1);
    // Keep unused import check satisfied
    expect(join(hub2.ctx.reposDir, "org", "shared.git")).toBe(orgGit);
  });
});

describe("Setup 3-way merge with hidden admin-only items, merged lock checks, and idempotency retention", () => {
  test("an editor with an old baseRelease never removes or reveals hidden admin-only items, and locks are checked on the merged result", async () => {
    const { hub } = makeListeningHub();
    const editor = await createUser(hub, "ed@brightfold.test", { name: "Ed Editor", role: "editor" });
    const editorKey = editor.key;

    // Release 1: Admin creates public-a (locked body), public-shared (editable), and admin-secret (admin-only).
    const r1 = await reqJson(hub, "PUT", "/api/setup", {
      token: hub.adminKey,
      body: {
        words: "Initial setup",
        items: [
          {
            kind: "skill",
            id: "public-a",
            label: "Public A",
            who: "everybody",
            must: false,
            locked: ["data.body"],
            data: { body: "Locked company policy" },
          },
          {
            kind: "skill",
            id: "public-shared",
            label: "Public Shared",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "Initial shared text" },
          },
          {
            kind: "skill",
            id: "admin-secret",
            label: "Admin Secret Runbook",
            who: { role: "admin" },
            must: false,
            locked: [],
            data: { body: "Top secret admin procedure v1" },
          },
        ],
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.json.release).toBe(1);

    // Editor reads setup at r1: admin-secret is hidden!
    const edViewR1 = await reqJson(hub, "GET", "/api/setup", { token: editorKey });
    expect(edViewR1.status).toBe(200);
    expect((edViewR1.json.items as { id: string }[]).some((i) => i.id === "admin-secret")).toBe(false);

    // Release 2: Admin updates admin-secret AND adds public-b (and updates public-shared).
    const r2 = await reqJson(hub, "PUT", "/api/setup", {
      token: hub.adminKey,
      body: {
        baseRelease: 1,
        words: "Admin update",
        items: [
          {
            kind: "skill",
            id: "public-a",
            label: "Public A",
            who: "everybody",
            must: false,
            locked: ["data.body"],
            data: { body: "Locked company policy" },
          },
          {
            kind: "skill",
            id: "public-shared",
            label: "Public Shared",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "Admin updated shared text" },
          },
          {
            kind: "skill",
            id: "public-b",
            label: "Public B",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "Added by admin in r2" },
          },
          {
            kind: "skill",
            id: "admin-secret",
            label: "Admin Secret Runbook",
            who: { role: "admin" },
            must: false,
            locked: [],
            data: { body: "Top secret admin procedure v2" },
          },
        ],
      },
    });
    expect(r2.status).toBe(200);
    expect(r2.json.release).toBe(2);

    // 1. Editor saves with old baseRelease=1 adding editor-c (without knowing about admin-secret or public-b):
    //    3-way merge succeeds, preserves admin-secret v2 untouched, keeps public-b, adds editor-c, and NEVER reveals admin-secret!
    const edMerge = await reqJson(hub, "PUT", "/api/setup", {
      token: editorKey,
      body: {
        baseRelease: 1,
        words: "Editor adds editor-c",
        items: [
          ...(edViewR1.json.items as unknown[]),
          {
            kind: "skill",
            id: "editor-c",
            label: "Editor C",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "Added by editor from r1" },
          },
        ],
      },
    });
    expect(edMerge.status).toBe(200);
    expect(edMerge.json.merged).toBe(true);
    expect(JSON.stringify(edMerge.json)).not.toContain("admin-secret");
    expect(JSON.stringify(edMerge.json)).not.toContain("Top secret admin procedure");
    expect((edMerge.json.items as { id: string }[]).some((i) => i.id === "public-b")).toBe(true);
    expect((edMerge.json.items as { id: string }[]).some((i) => i.id === "editor-c")).toBe(true);

    // Admin verifies admin-secret v2 survived completely intact!
    const adminCheck = await reqJson(hub, "GET", "/api/setup", { token: hub.adminKey });
    const secretItem = (adminCheck.json.items as { id: string; data: { body: string } }[]).find(
      (i) => i.id === "admin-secret",
    );
    expect(secretItem?.data.body).toBe("Top secret admin procedure v2");

    // 2. Editor with old baseRelease=1 clashes on public-shared -> 409 conflict NEVER reveals admin-secret!
    const edClash = await reqJson(hub, "PUT", "/api/setup", {
      token: editorKey,
      body: {
        baseRelease: 1,
        words: "Editor clashes on shared",
        items: [
          {
            kind: "skill",
            id: "public-a",
            label: "Public A",
            who: "everybody",
            must: false,
            locked: ["data.body"],
            data: { body: "Locked company policy" },
          },
          {
            kind: "skill",
            id: "public-shared",
            label: "Public Shared",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "Editor conflicting shared text" },
          },
        ],
      },
    });
    expect(edClash.status).toBe(409);
    expect(edClash.json.conflict).toBe(true);
    expect(JSON.stringify(edClash.json)).not.toContain("admin-secret");
    expect(JSON.stringify(edClash.json)).not.toContain("Top secret admin procedure");

    // 3. Editor with old baseRelease=1 tries to change locked field `data.body` on public-a -> rejected (403) on the merged result!
    const edLocked = await reqJson(hub, "PUT", "/api/setup", {
      token: editorKey,
      body: {
        baseRelease: 1,
        words: "Editor tries locked edit",
        items: [
          {
            kind: "skill",
            id: "public-a",
            label: "Public A",
            who: "everybody",
            must: false,
            locked: ["data.body"],
            data: { body: "Bypassed policy!" },
          },
          {
            kind: "skill",
            id: "public-shared",
            label: "Public Shared",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "Initial shared text" },
          },
        ],
      },
    });
    expect(edLocked.status).toBe(403);
  });

  test("hub_idempotency lives in migration 20 and prunes rows older than 30 days", async () => {
    const { hub } = makeListeningHub();
    const now = Date.now();
    const oldAt = new Date(now - 31 * 24 * 3_600_000).toISOString();
    const recentAt = new Date(now - 5 * 24 * 3_600_000).toISOString();

    hub.store.putIdempotencyRecord("app.share", "u1", "req_old", 201, '{"ok":true}', "hash_old", oldAt);
    hub.store.putIdempotencyRecord("app.share", "u1", "req_recent", 201, '{"ok":true}', "hash_recent", recentAt);

    const pruned = hub.store.pruneIdempotencyRecords(now);
    expect(pruned).toBe(1);
    expect(hub.store.getIdempotencyRecord("app.share", "u1", "req_old")).toBeNull();
    expect(hub.store.getIdempotencyRecord("app.share", "u1", "req_recent")).not.toBeNull();
  });

  test("automatic everybody-app setup releases are sealed, merge cleanly with concurrent baseRelease edits, and never resurrect recalled or waiting apps", async () => {
    const { hub } = makeListeningHub();
    const editor = await createUser(hub, "ed@every.test", { name: "Ed Editor", role: "editor" });
    const person = await createUser(hub, "pat@every.test", { name: "Pat Person", role: "person" });

    // Setup r1: one locked skill + one editable skill
    const r1 = await reqJson(hub, "PUT", "/api/setup", {
      token: hub.adminKey,
      body: {
        words: "Initial setup",
        items: [
          {
            kind: "skill",
            id: "locked-rule",
            label: "Locked Rule",
            who: "everybody",
            must: true,
            locked: ["data.body"],
            data: { body: "Never skip confirm." },
          },
          {
            kind: "skill",
            id: "notes-rule",
            label: "Notes Rule",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "v1 notes" },
          },
        ],
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.json.release).toBe(1);

    // 1. A non-editor shares an app for "everybody" -> WAITING for approval -> MUST NOT enter Company Setup!
    const waitingDoc = canonicalAppDoc(createBlankApp({ name: "Waiting App", description: "Needs approval" }));
    const shareWaiting = await reqJson(hub, "POST", "/api/apps/share", {
      token: person.key,
      body: { name: "Waiting App", about: "Needs approval", audience: "everybody", words: "v1", doc: waitingDoc },
    });
    expect(shareWaiting.status).toBe(201);
    expect(shareWaiting.json.state).toBe("waiting");
    const waitingHubId = shareWaiting.json.hubAppId as string;

    const setupAfterWaiting = await reqJson(hub, "GET", "/api/setup", { token: hub.adminKey });
    expect(setupAfterWaiting.json.release).toBe(1);
    expect((setupAfterWaiting.json.items as { id: string }[]).some((i) => i.id === waitingHubId)).toBe(false);

    // Attempting to manually add that waiting app into Company Setup MUST be refused (400)!
    const addWaiting = await reqJson(hub, "PUT", "/api/setup", {
      token: hub.adminKey,
      body: {
        baseRelease: 1,
        words: "Try adding waiting app",
        items: [
          ...(setupAfterWaiting.json.items as unknown[]),
          { kind: "app", id: waitingHubId, label: "Waiting App", who: "everybody", must: false, locked: [], data: { hubAppId: waitingHubId } },
        ],
      },
    });
    expect(addWaiting.status).toBe(400);

    // 2. Editor reads setup at r1 (baseRelease=1); meanwhile Admin shares a live app for "everybody" -> automatic setup r2!
    const liveDoc = canonicalAppDoc(createBlankApp({ name: "Orders Live", description: "Live for all" }));
    const shareLive = await reqJson(hub, "POST", "/api/apps/share", {
      token: hub.adminKey,
      body: { name: "Orders Live", about: "Live for all", audience: "everybody", words: "v1", doc: liveDoc },
    });
    expect(shareLive.status).toBe(201);
    expect(shareLive.json.state).toBe("live");
    const liveHubId = shareLive.json.hubAppId as string;

    const setupAfterLive = await reqJson(hub, "GET", "/api/setup", { token: hub.adminKey });
    expect(setupAfterLive.json.release).toBe(2);
    expect((setupAfterLive.json.items as { id: string }[]).some((i) => i.id === liveHubId)).toBe(true);

    // Verify automatic setup r2 commit in /git/setup.git is cryptographically SEALED by the Hub!
    const repoPath = setupRepoPath(hub.ctx);
    const headOid = readRefOidFast(repoPath, "refs/heads/main")!;
    const rawCommit = Bun.spawnSync(["git", "--git-dir", repoPath, "cat-file", "commit", headOid], { env: gitBaseEnv() });
    const commitText = new TextDecoder().decode(rawCommit.stdout);
    const sep = commitText.indexOf("\n\n");
    const headerLines = commitText.slice(0, sep).split("\n");
    const treeOid = headerLines.find((l) => l.startsWith("tree "))!.slice(5);
    const parentOids = headerLines.filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
    const body = commitText.slice(sep + 2);
    expect(verifyCommitSeal(getCommitSealKey(hub.ctx), { kind: "setup" }, treeOid, parentOids, body)).toBe(true);

    // 3. Editor saves their edit to notes-rule using old baseRelease=1 -> 3-way merges cleanly with automatic r2!
    const edMerge = await reqJson(hub, "PUT", "/api/setup", {
      token: editor.key,
      body: {
        baseRelease: 1,
        words: "Editor updates notes-rule from r1",
        items: [
          {
            kind: "skill",
            id: "locked-rule",
            label: "Locked Rule",
            who: "everybody",
            must: true,
            locked: ["data.body"],
            data: { body: "Never skip confirm." },
          },
          {
            kind: "skill",
            id: "notes-rule",
            label: "Notes Rule",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "v2 editor notes" },
          },
        ],
      },
    });
    expect(edMerge.status).toBe(200);
    expect(edMerge.json.merged).toBe(true);
    expect(edMerge.json.release).toBe(3);
    expect((edMerge.json.items as { id: string }[]).some((i) => i.id === liveHubId)).toBe(true);
    expect(
      (edMerge.json.items as { id: string; data: { body: string } }[]).find((i) => i.id === "notes-rule")?.data.body,
    ).toBe("v2 editor notes");

    // Editor still cannot tamper with locked-rule on top of the automatic release (403)!
    const edTamperLock = await reqJson(hub, "PUT", "/api/setup", {
      token: editor.key,
      body: {
        baseRelease: 1,
        words: "Editor tampers locked rule",
        items: [
          {
            kind: "skill",
            id: "locked-rule",
            label: "Locked Rule",
            who: "everybody",
            must: true,
            locked: ["data.body"],
            data: { body: "Bypassed!" },
          },
          {
            kind: "skill",
            id: "notes-rule",
            label: "Notes Rule",
            who: "everybody",
            must: false,
            locked: [],
            data: { body: "v1 notes" },
          },
        ],
      },
    });
    expect(edTamperLock.status).toBe(403);

    // 4. Admin recalls Orders Live -> automatically removed from Company Setup; re-adding it via Setup is REFUSED and never brings it back!
    const recallRes = await reqJson(hub, "POST", `/api/apps/${encodeURIComponent(liveHubId)}/recall`, {
      token: hub.adminKey,
      body: { reason: "Critical defect" },
    });
    expect(recallRes.status).toBe(200);

    const setupAfterRecall = await reqJson(hub, "GET", "/api/setup", { token: hub.adminKey });
    expect((setupAfterRecall.json.items as { id: string }[]).some((i) => i.id === liveHubId)).toBe(false);

    const reAddRecalled = await reqJson(hub, "PUT", "/api/setup", {
      token: hub.adminKey,
      body: {
        baseRelease: setupAfterRecall.json.release,
        words: "Try sneaking recalled app back via setup",
        items: [
          ...(setupAfterRecall.json.items as unknown[]),
          { kind: "app", id: liveHubId, label: "Orders Live", who: "everybody", must: false, locked: [], data: { hubAppId: liveHubId } },
        ],
      },
    });
    expect(reAddRecalled.status).toBe(400);
    expect(hub.store.getHubApp(liveHubId)!.recalled).toBe(true);
  });
});
