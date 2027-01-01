import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppDoc,
  type ComponentId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
  hashAppDoc,
  newStudioId,
  prettyCanonicalJson,
} from "@helm/protocol";
import {
  appRepoPath,
  buildAppCommitMessage,
  commitFilesFastImport,
  ensureHookedBareRepo,
  getCommitSealKey,
  gitBaseEnv,
  readRefOidFast,
  serializeAppRepoFiles,
} from "../apps-git";
import { issueApiKey } from "../auth";
import { createHubServer, type HubServer } from "../server";
import { call, createUser } from "./helpers";

const reqJson = (hub: HubServer, method: string, path: string, init: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  call(hub, method, path, { key: init.token, body: init.body, headers: init.headers });

const dirs: string[] = [];
const hubs: HubServer[] = [];

function makeListeningHub(dataDir?: string): { hub: HubServer; dir: string; baseUrl: string } {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "helm-hub-appgit-"));
  if (!dataDir) dirs.push(dir);
  const hub = createHubServer({ dataDir: dir, adminKey: "hka_test_git_admin_key_1234567890", log: () => {} });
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
      GIT_AUTHOR_NAME: "Test Editor",
      GIT_AUTHOR_EMAIL: "editor@laundry.test",
      GIT_COMMITTER_NAME: "Test Editor",
      GIT_COMMITTER_EMAIL: "editor@laundry.test",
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

function makeCodeAppDoc(name = "Driver Map", js = "window.helmApp && console.log('v1');"): { doc: AppDoc; codeCid: ComponentId } {
  const doc = createBlankApp({ name, description: "Live drivers map." });
  const pg = doc.homePageId as PageId;
  doc.connections = {
    laundry: { name: "Laundry Ops", url: "https://laundry.example.test/mcp", why: "Reads driver routes." },
  };
  const qid = newStudioId("query") as QueryId;
  doc.queries[qid] = { kind: "list", pageId: pg, connection: "laundry", resource: "drivers" };
  const codeCid = newStudioId("component") as ComponentId;
  doc.components[codeCid] = {
    type: "code",
    title: "Drivers Map",
    html: "<div id='map'></div>",
    js,
    css: "#map { height: 200px; }",
    sources: { drivers: qid },
    fallback: "Driver locations list.",
  };
  doc.pages[pg]!.components.push(codeCid);
  return { doc: canonicalAppDoc(doc), codeCid };
}

describe("Per-app Git repository: round-trip, code/ files, refusal words, and access control", () => {
  test("clone, edit code/*.js + app.json, push -> Hub tags r2, indexes SQLite, and serves assembled AppDoc", async () => {
    const { hub, baseUrl } = makeListeningHub();
    const editor = await createUser(hub, "editor@laundry.test", { name: "Editor", role: "editor" });
    const person = await createUser(hub, "person@laundry.test", { name: "Person", role: "person" });
    const editorCloud = issueApiKey(hub.store, editor.userId, "cloud-pod-us", "cloud");

    const { doc, codeCid } = makeCodeAppDoc();
    const s1 = await reqJson(hub, "POST", "/api/apps/share", {
      token: editor.key,
      body: { hubAppId: "driver-map", name: "Driver Map", about: "Live map", audience: "everybody", words: "First share", doc },
    });
    expect(s1.status).toBe(201);

    const work = mkdtempSync(join(tmpdir(), "helm-git-work-"));
    dirs.push(work);
    const repoUrl = authUrl(baseUrl, editor.key, "/git/apps/driver-map.git");
    const clone = await gitClient(work, ["clone", repoUrl, "repo"]);
    expect(clone.code, clone.stderr).toBe(0);

    const repoDir = join(work, "repo");
    // Verify expected layout: app.json (pretty, stable order), code/<cid>.{html,js,css}, README.md, CHANGES.md.
    expect(readFileSync(join(repoDir, `code/${codeCid}.js`), "utf8").trim()).toBe("window.helmApp && console.log('v1');");
    expect(readFileSync(join(repoDir, "README.md"), "utf8")).toContain("# Driver Map");
    expect(readFileSync(join(repoDir, "CHANGES.md"), "utf8")).toContain("Release 1");

    // Edit code/<cid>.js and commit.
    writeFileSync(join(repoDir, `code/${codeCid}.js`), "window.helmApp && console.log('v2-from-git');\n");
    expect((await gitClient(repoDir, ["add", "."])).code).toBe(0);
    expect((await gitClient(repoDir, ["commit", "-m", "Update map script from git"])).code).toBe(0);

    // Person and editor's cloud container CANNOT push -> 403!
    const personPush = await gitClient(repoDir, ["push", authUrl(baseUrl, person.key, "/git/apps/driver-map.git"), "main"]);
    expect(personPush.code).not.toBe(0);
    const cloudPush = await gitClient(repoDir, ["push", authUrl(baseUrl, editorCloud.key, "/git/apps/driver-map.git"), "main"]);
    expect(cloudPush.code).not.toBe(0);

    // Editor CAN push -> Hub tags r2 and indexes assembled AppDoc!
    const push = await gitClient(repoDir, ["push", "origin", "main"]);
    expect(push.code, push.stderr).toBe(0);

    const r2 = await reqJson(hub, "GET", "/api/apps/driver-map/releases/2", { token: person.key });
    expect(r2.status).toBe(200);
    const r2Doc = r2.json.doc as AppDoc;
    expect((r2Doc.components[codeCid] as { js?: string }).js).toBe("window.helmApp && console.log('v2-from-git');");
    expect(readRefOidFast(appRepoPath(hub.ctx, "driver-map"), "refs/tags/r2")).toBe(r2.json.commit);
  });

  test("a push that is refused puts its plain-English words directly in git's own answer and never moves refs", async () => {
    const { hub, baseUrl } = makeListeningHub();
    const editor = await createUser(hub, "editor@laundry.test", { name: "Editor", role: "editor" });
    const { doc } = makeCodeAppDoc("Orders");
    await reqJson(hub, "POST", "/api/apps/share", {
      token: editor.key,
      body: { hubAppId: "orders-check", name: "Orders", about: "Orders", audience: "everybody", doc },
    });

    const beforeOid = readRefOidFast(appRepoPath(hub.ctx, "orders-check"), "refs/heads/main");
    const work = mkdtempSync(join(tmpdir(), "helm-git-refuse-"));
    dirs.push(work);
    expect((await gitClient(work, ["clone", authUrl(baseUrl, editor.key, "/git/apps/orders-check.git"), "repo"])).code).toBe(0);
    const repoDir = join(work, "repo");

    // Break app.json with a dangling query ref / invalid schema.
    const broken = JSON.parse(readFileSync(join(repoDir, "app.json"), "utf8")) as Record<string, unknown>;
    broken.homePageId = "pg_nonexistent1234";
    writeFileSync(join(repoDir, "app.json"), JSON.stringify(broken, null, 2));
    expect((await gitClient(repoDir, ["add", "app.json"])).code).toBe(0);
    expect((await gitClient(repoDir, ["commit", "-m", "Break homePageId"])).code).toBe(0);

    const push = await gitClient(repoDir, ["push", "origin", "main"]);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain("Helm Hub refused this push");
    expect(push.stderr.toLowerCase()).toMatch(/home|page|does not exist/);

    // Ref and DB did not move.
    expect(readRefOidFast(appRepoPath(hub.ctx, "orders-check"), "refs/heads/main")).toBe(beforeOid);
    expect(hub.store.getHubApp("orders-check")!.release).toBe(1);
  });

  test("refuses poisoned & huge repos: symlinks, secrets, thousands of files, huge file, rewritten history, and tag tampering", async () => {
    const { hub, baseUrl } = makeListeningHub();
    const editor = await createUser(hub, "editor@laundry.test", { name: "Editor", role: "editor" });
    const { doc, codeCid } = makeCodeAppDoc("Poison Target");
    await reqJson(hub, "POST", "/api/apps/share", {
      token: editor.key,
      body: { hubAppId: "poison-target", name: "Poison Target", about: "Safe", audience: "everybody", doc },
    });
    const repoUrl = authUrl(baseUrl, editor.key, "/git/apps/poison-target.git");
    const baseMain = readRefOidFast(appRepoPath(hub.ctx, "poison-target"), "refs/heads/main")!;

    const freshClone = async (label: string) => {
      const work = mkdtempSync(join(tmpdir(), `helm-poison-${label}-`));
      dirs.push(work);
      expect((await gitClient(work, ["clone", repoUrl, "repo"])).code).toBe(0);
      return join(work, "repo");
    };

    // 1. Symlink attack
    {
      const repoDir = await freshClone("symlink");
      symlinkSync("/etc/passwd", join(repoDir, "README.md.link"));
      expect((await gitClient(repoDir, ["add", "README.md.link"])).code).toBe(0);
      expect((await gitClient(repoDir, ["commit", "-m", "Add symlink"])).code).toBe(0);
      const push = await gitClient(repoDir, ["push", "origin", "main"]);
      expect(push.code).not.toBe(0);
      expect(push.stderr).toContain("Symlinks are not allowed");
    }

    // 2. Embedded secret in code/*.js
    {
      const repoDir = await freshClone("secret");
      const fakeSecret = ["sk", "live", "ABCDEFGHIJKLMNOPQRSTUVWX"].join("_");
      writeFileSync(join(repoDir, `code/${codeCid}.js`), `const k = "sk-live-1234567890abcdefghij"; // ${fakeSecret}\n`);
      expect((await gitClient(repoDir, ["add", "."])).code).toBe(0);
      expect((await gitClient(repoDir, ["commit", "-m", "Leak key"])).code).toBe(0);
      const push = await gitClient(repoDir, ["push", "origin", "main"]);
      expect(push.code).not.toBe(0);
      expect(push.stderr).toContain("Remove embedded");
    }

    // 3. Thousands of files (1,200 files)
    {
      const repoDir = await freshClone("many");
      for (let i = 0; i < 1200; i++) {
        writeFileSync(join(repoDir, `junk_${i}.txt`), "x");
      }
      expect((await gitClient(repoDir, ["add", "."])).code).toBe(0);
      expect((await gitClient(repoDir, ["commit", "-m", "Spam 1200 files"])).code).toBe(0);
      const push = await gitClient(repoDir, ["push", "origin", "main"]);
      expect(push.code).not.toBe(0);
      expect(push.stderr).toContain("too many files");
    }

    // 4. Huge file (> 1 MiB)
    {
      const repoDir = await freshClone("huge");
      writeFileSync(join(repoDir, "README.md"), "a".repeat(1_200_000));
      expect((await gitClient(repoDir, ["add", "README.md"])).code).toBe(0);
      expect((await gitClient(repoDir, ["commit", "-m", "Huge readme"])).code).toBe(0);
      const push = await gitClient(repoDir, ["push", "origin", "main"]);
      expect(push.code).not.toBe(0);
      expect(push.stderr).toContain("too large");
    }

    // 5. Rewritten history (amend + force push)
    {
      const repoDir = await freshClone("rewrite");
      writeFileSync(join(repoDir, "README.md"), "# Rewritten\n");
      expect((await gitClient(repoDir, ["add", "README.md"])).code).toBe(0);
      expect((await gitClient(repoDir, ["commit", "--amend", "-m", "Rewritten root"])).code).toBe(0);
      const push = await gitClient(repoDir, ["push", "--force", "origin", "main"]);
      expect(push.code).not.toBe(0);
      expect(push.stderr).toContain("History cannot be rewritten");
    }

    // 6. Tag tampering (pushing protected tag r99)
    {
      const repoDir = await freshClone("tag");
      expect((await gitClient(repoDir, ["tag", "r99"])).code).toBe(0);
      const push = await gitClient(repoDir, ["push", "origin", "r99"]);
      expect(push.code).not.toBe(0);
      expect(push.stderr).toContain("Release tags are managed by Helm Hub");
    }

    // Main ref and SQLite release remained untouched across all 6 attacks!
    expect(readRefOidFast(appRepoPath(hub.ctx, "poison-target"), "refs/heads/main")).toBe(baseMain);
    expect(hub.store.getHubApp("poison-target")!.release).toBe(1);
  });

  test("non-admin cannot git clone a waiting or recalled app repo", async () => {
    const { hub, baseUrl } = makeListeningHub();
    const admin = await createUser(hub, "admin@laundry.test", { name: "Admin", role: "admin" });
    const person = await createUser(hub, "person@laundry.test", { name: "Person", role: "person" });
    const other = await createUser(hub, "other@laundry.test", { name: "Other", role: "person" });

    const { doc } = makeCodeAppDoc("Secret Draft");
    const waiting = await reqJson(hub, "POST", "/api/apps/share", {
      token: person.key,
      body: { hubAppId: "secret-draft", name: "Secret Draft", about: "Waiting", audience: "opt_in", doc },
    });
    expect(waiting.status).toBe(201);
    expect(waiting.json.state).toBe("waiting");

    const work = mkdtempSync(join(tmpdir(), "helm-git-wait-"));
    dirs.push(work);
    // Other person cannot git clone the waiting repo.
    const failWait = await gitClient(work, ["clone", authUrl(baseUrl, other.key, "/git/apps/secret-draft.git"), "w1"]);
    expect(failWait.code).not.toBe(0);

    // Approve, verify clone works, then recall and verify clone is blocked again!
    await reqJson(hub, "POST", `/api/approvals/${waiting.json.approvalId}/decide`, {
      token: admin.key,
      body: { approve: true, word: "ok" },
    });
    const okClone = await gitClient(work, ["clone", authUrl(baseUrl, other.key, "/git/apps/secret-draft.git"), "w2"]);
    expect(okClone.code, okClone.stderr).toBe(0);

    await reqJson(hub, "POST", "/api/apps/secret-draft/recall", {
      token: admin.key,
      body: { reason: "Must go." },
    });
    const failRecall = await gitClient(work, ["clone", authUrl(baseUrl, other.key, "/git/apps/secret-draft.git"), "w3"]);
    expect(failRecall.code).not.toBe(0);
  });
});

describe("Concurrency & crash recovery", () => {
  test("a git push and a share from Helm at the exact same moment serialize cleanly with zero corruption", async () => {
    const { hub, baseUrl } = makeListeningHub();
    const editor = await createUser(hub, "editor@laundry.test", { name: "Editor", role: "editor" });
    const { doc, codeCid } = makeCodeAppDoc("Race App");

    await reqJson(hub, "POST", "/api/apps/share", {
      token: editor.key,
      body: { hubAppId: "race-app", name: "Race App", about: "v1", audience: "everybody", doc },
    });

    const work = mkdtempSync(join(tmpdir(), "helm-git-race-"));
    dirs.push(work);
    expect((await gitClient(work, ["clone", authUrl(baseUrl, editor.key, "/git/apps/race-app.git"), "repo"])).code).toBe(0);
    const repoDir = join(work, "repo");
    writeFileSync(join(repoDir, `code/${codeCid}.js`), "console.log('from-git-push');\n");
    expect((await gitClient(repoDir, ["add", "."])).code).toBe(0);
    expect((await gitClient(repoDir, ["commit", "-m", "Concurrent git push"])).code).toBe(0);

    // Prepare a Share from Helm at the exact same moment.
    const helmDoc = structuredClone(doc);
    (helmDoc.components[codeCid] as { js?: string }).js = "console.log('from-helm-share');";

    const [pushRes, shareRes] = await Promise.all([
      gitClient(repoDir, ["push", "origin", "main"]),
      reqJson(hub, "POST", "/api/apps/race-app/share", {
        token: editor.key,
        body: { name: "Race App", about: "from helm", audience: "everybody", words: "Helm share", doc: helmDoc },
      }),
    ]);

    // Share from Helm always commits cleanly on top of whatever HEAD holds when it enters the lock.
    expect(shareRes.status).toBe(201);

    const app = hub.store.getHubApp("race-app")!;
    const mainOid = readRefOidFast(appRepoPath(hub.ctx, "race-app"), "refs/heads/main");
    expect(app.latestCommit).toBe(mainOid);

    if (pushRes.code === 0) {
      // Git push went first (r2), then Helm Share landed on top (r3).
      expect(app.release).toBe(3);
      expect(hub.store.listHubAppReleases("race-app").map((r) => r.number)).toEqual([3, 2, 1]);
      expect(readRefOidFast(appRepoPath(hub.ctx, "race-app"), "refs/tags/r2")).toBeTruthy();
      expect(readRefOidFast(appRepoPath(hub.ctx, "race-app"), "refs/tags/r3")).toBe(mainOid);
    } else {
      // Helm Share went first (r2), so git push was cleanly rejected as non-fast-forward.
      expect(app.release).toBe(2);
      expect(hub.store.listHubAppReleases("race-app").map((r) => r.number)).toEqual([2, 1]);
      expect(readRefOidFast(appRepoPath(hub.ctx, "race-app"), "refs/tags/r2")).toBe(mainOid);
    }
  });

  test("Hub killed between git commit and SQLite DB write reconciles automatically on restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-hub-crash-"));
    dirs.push(dir);

    const { hub: hub1 } = makeListeningHub(dir);
    const editor = await createUser(hub1, "editor@laundry.test", { name: "Editor", role: "editor" });
    const { doc: doc1 } = makeCodeAppDoc("Crash Test v1");

    await reqJson(hub1, "POST", "/api/apps/share", {
      token: editor.key,
      body: { hubAppId: "crash-app", name: "Crash Test v1", about: "v1", audience: "everybody", doc: doc1 },
    });

    // Simulate Hub being killed AFTER writing r2 commit to git (even without tag r2!) and BEFORE updating SQLite!
    const repoPath = appRepoPath(hub1.ctx, "crash-app");
    const parentOid = readRefOidFast(repoPath, "refs/heads/main")!;
    const { doc: doc2 } = makeCodeAppDoc("Crash Test v2", "console.log('recovered-v2');");
    const serialized = serializeAppRepoFiles(doc2, {
      about: "Recovered after crash",
      release: 2,
      words: "Crash-recovered release",
      at: new Date().toISOString(),
    });
    const orphanCommit = commitFilesFastImport(repoPath, {
      ref: "refs/heads/main",
      parentOid,
      files: serialized.files,
      authorName: "Editor",
      authorEmail: "editor@laundry.test",
      message: buildAppCommitMessage({
        subject: "Release 2: Crash-recovered release",
        release: 2,
        words: "Crash-recovered release",
        authorId: editor.userId,
        authorName: "Editor",
        approvedBy: "editor@laundry.test",
        audience: "everybody",
        about: "Recovered after crash",
      }),
      sealKey: getCommitSealKey(hub1.ctx),
      // Intentionally omit `tag: "r2"` to simulate dying BEFORE even tagging!
    });

    // Also simulate a brand-new pending share committed to `refs/pending/apr_crash1` right before crash!
    const pendingRepo = appRepoPath(hub1.ctx, "crash-pending");
    ensureHookedBareRepo(pendingRepo);
    const { doc: pendingDoc } = makeCodeAppDoc("Crash Pending");
    const pendFiles = serializeAppRepoFiles(pendingDoc, {
      about: "Pending crash",
      release: 1,
      words: "Waiting after crash",
      at: new Date().toISOString(),
    });
    commitFilesFastImport(pendingRepo, {
      ref: "refs/pending/apr_crash1",
      files: pendFiles.files,
      authorName: "Staff",
      authorEmail: "staff@laundry.test",
      message: buildAppCommitMessage({
        subject: "Pending release 1",
        release: 1,
        words: "Waiting after crash",
        authorName: "Staff",
        about: "Pending crash",
        approvalId: "apr_crash1",
      }),
      sealKey: getCommitSealKey(hub1.ctx),
    });

    // Confirm SQLite does NOT know about r2 or `crash-pending` yet.
    expect(hub1.store.getHubApp("crash-app")!.release).toBe(1);
    expect(hub1.store.getHubApp("crash-pending")).toBeNull();

    // Stop hub1 and restart a brand-new hub2 on the same dataDir!
    await hub1.close();
    hubs.pop();

    const { hub: hub2 } = makeListeningHub(dir);

    // Reconciliation ran on startup: r2 is indexed, tagged `r2`, and served cleanly over HTTP!
    const recoveredApp = hub2.store.getHubApp("crash-app")!;
    expect(recoveredApp.release).toBe(2);
    expect(recoveredApp.latestCommit).toBe(orphanCommit);
    expect(recoveredApp.latestHash).toBe(hashAppDoc(doc2));
    expect(readRefOidFast(appRepoPath(hub2.ctx, "crash-app"), "refs/tags/r2")).toBe(orphanCommit);

    const fetched = await reqJson(hub2, "GET", "/api/apps/crash-app/releases/2", { token: hub2.adminKey });
    expect(fetched.status).toBe(200);
    expect(fetched.json.words).toBe("Crash-recovered release");
    expect((fetched.json.doc as AppDoc).name).toBe("Crash Test v2");

    // Pending submission was also recovered into `hub_app_approvals` as `waiting`!
    const recoveredApproval = hub2.store.getHubAppApproval("apr_crash1");
    expect(recoveredApproval).not.toBeNull();
    expect(recoveredApproval!.status).toBe("waiting");
    expect(hub2.store.getHubApp("crash-pending")!.state).toBe("waiting");

    // Sanity check `prettyCanonicalJson` import used in test
    expect(prettyCanonicalJson({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}\n');
  });
});
