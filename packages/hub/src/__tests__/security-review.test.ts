import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppDoc,
  type ComponentId,
  HubAppDetailWireSchema,
  HubAppRecalledErrorSchema,
  HubAppReleaseWireSchema,
  HubAppsCatalogueWireSchema,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
  newStudioId,
  prettyCanonicalJson,
} from "@helm/protocol";
import { loadAppsDashboard } from "../apps-dashboard";
import {
  appRepoPath,
  buildAppCommitMessage,
  commitFilesFastImport,
  getCommitSealKey,
  gitBaseEnv,
  readRefOidFast,
  serializeAppRepoFiles,
} from "../apps-git";
import { issueApiKey } from "../auth";
import { createHubServer, type HubServer } from "../server";
import { type SetupDoc, setupRepoPath, validateSetupPreReceive } from "../setup-git";
import { call, createUser } from "./helpers";

/**
 * Security proofs for Helm Hub: git pre-receive inspection across all new commits
 * and merges, Hub-sealed commit trailers, admin-only setup access, trusted-author
 * approval gates, author-submitted screenshot labeling, shared company locks,
 * recall lifecycle & explicit restore, meaning-based secret refusal, and shared
 * recall wire schemas.
 *
 * Runs strictly against throwaway loopback Hub servers on port 0 with temporary
 * data directories cleaned up after each test.
 */

const dirs: string[] = [];
const hubs: HubServer[] = [];

function makeHub(dataDir?: string): { hub: HubServer; dir: string; baseUrl: string } {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "helm-sec-hub-"));
  if (!dataDir) dirs.push(dir);
  const hub = createHubServer({
    dataDir: dir,
    adminKey: "hka_sec_review_admin_key_0000000001",
    log: () => {},
  });
  hubs.push(hub);
  hub.listen(0, "127.0.0.1");
  return { hub, dir, baseUrl: hub.ctx.publicUrl };
}

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (hubs.length > 0) await hubs.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function gitClient(
  cwd: string,
  args: string[],
  author: { name?: string; email?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...gitBaseEnv(),
      GIT_AUTHOR_NAME: author.name ?? "Review Tester",
      GIT_AUTHOR_EMAIL: author.email ?? "tester@company.test",
      GIT_COMMITTER_NAME: author.name ?? "Review Tester",
      GIT_COMMITTER_EMAIL: author.email ?? "tester@company.test",
    },
  });
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

const gitAuthUrl = (baseUrl: string, key: string, repoPath: string): string =>
  `${baseUrl.replace("http://", `http://helm:${encodeURIComponent(key)}@`)}${repoPath}`;

function makeSimpleAppDoc(opts: {
  name?: string;
  connSlot?: string;
  connUrl?: string;
  connTemplate?: string;
  actionTool?: string;
  actionFixedId?: string;
  skipIfUndoable?: boolean;
  omitConfirm?: boolean;
  withCodePart?: { js?: string; html?: string };
} = {}): AppDoc {
  const slot = opts.connSlot ?? "crm";
  const doc = createBlankApp({ name: opts.name ?? "Orders Tracker", description: "Company orders." });
  const pg = doc.homePageId as PageId;
  doc.connections = {
    [slot]: {
      name: "CRM Service",
      ...(opts.connUrl ? { url: opts.connUrl } : { template: opts.connTemplate ?? slot }),
      why: "Loads and updates orders.",
    },
  };
  const qid = newStudioId("query") as QueryId;
  doc.queries[qid] = { kind: "list", pageId: pg, connection: slot, resource: "orders" };
  const cid = newStudioId("component") as ComponentId;
  doc.components[cid] = {
    type: "table",
    title: "Orders",
    query: qid,
    columns: [{ id: "col_ord1", label: "Order", field: "id" }],
    emptyText: "No orders yet.",
    errorText: "Could not load orders.",
  };
  doc.pages[pg]!.components.push(cid);
  if (opts.withCodePart) {
    const codeId = "cmp_code0001" as ComponentId;
    doc.components[codeId] = {
      type: "code",
      title: "Custom summary",
      html: opts.withCodePart.html ?? "<div>Summary</div>",
      js: opts.withCodePart.js ?? "console.log('v1');",
      fallback: "Summary fallback.",
    };
    doc.pages[pg]!.components.push(codeId);
  }
  if (opts.actionTool) {
    doc.actions = {
      act_upd1: {
        label: "Update order",
        connection: slot,
        tool: opts.actionTool,
        input: { id: { const: opts.actionFixedId ?? "1" } },
        ...(opts.omitConfirm
          ? {}
          : {
              confirm: {
                title: "Update order?",
                message: "Updates order 1.",
                confirmLabel: "Update",
                ...(opts.skipIfUndoable ? { skipIfUndoable: true } : {}),
              },
            }),
      },
    };
  }
  return canonicalAppDoc(doc);
}

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("Hub security rules", () => {
  test("every new commit in a push is inspected, including intermediate and merged commits in both app and setup repos", async () => {
    const { hub, baseUrl } = makeHub();
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });

    // 1. Multi-commit app push with a secret hidden in an intermediate commit
    const shareRes = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: {
        hubAppId: "secret-history-app",
        name: "Secret History App",
        about: "Test app",
        audience: "opt_in",
        doc: makeSimpleAppDoc({ name: "Secret History App" }),
      },
    });
    expect(shareRes.status).toBe(201);

    const work = makeTempDir("helm-sec-work-");
    const repoUrl = gitAuthUrl(baseUrl, editor.key, "/git/apps/secret-history-app.git");
    expect((await gitClient(work, ["clone", repoUrl, "."])).code).toBe(0);

    const fakeSecret = "sk-live-abcdef0123456789ABCDEF012345";
    writeFileSync(join(work, "README.md"), `# App\n\nLeaked key: ${fakeSecret}\n`);
    expect((await gitClient(work, ["add", "README.md"])).code).toBe(0);
    expect((await gitClient(work, ["commit", "-m", "Add notes"])).code).toBe(0);

    writeFileSync(join(work, "README.md"), "# App\n\nClean tip.\n");
    expect((await gitClient(work, ["add", "README.md"])).code).toBe(0);
    expect((await gitClient(work, ["commit", "-m", "Clean README"])).code).toBe(0);

    const linearPush = await gitClient(work, ["push", "origin", "main"]);
    expect(linearPush.code).not.toBe(0);

    // 2. Merge commit bringing in a side-branch commit that holds a secret (even if merge tip is clean)
    expect((await gitClient(work, ["reset", "--hard", "origin/main"])).code).toBe(0);
    expect((await gitClient(work, ["checkout", "-b", "side"])).code).toBe(0);
    writeFileSync(join(work, "README.md"), `# App\n\nSide leak: ${fakeSecret}\n`);
    expect((await gitClient(work, ["add", "README.md"])).code).toBe(0);
    expect((await gitClient(work, ["commit", "-m", "Side commit with secret"])).code).toBe(0);
    expect((await gitClient(work, ["checkout", "main"])).code).toBe(0);
    writeFileSync(join(work, "CHANGES.md"), "# Changes\n\nMain edit.\n");
    expect((await gitClient(work, ["add", "CHANGES.md"])).code).toBe(0);
    expect((await gitClient(work, ["commit", "-m", "Main commit"])).code).toBe(0);
    expect((await gitClient(work, ["merge", "--no-ff", "--no-commit", "side"])).code).toBe(0);
    writeFileSync(join(work, "README.md"), "# App\n\nClean merge tip.\n");
    expect((await gitClient(work, ["add", "README.md"])).code).toBe(0);
    expect((await gitClient(work, ["commit", "-m", "Merge side cleanly"])).code).toBe(0);

    const mergePush = await gitClient(work, ["push", "origin", "main"]);
    expect(mergePush.code).not.toBe(0);

    // 3. Setup repo also inspects intermediate and merged commits
    const putSetup = await call(hub, "PUT", "/api/setup", {
      key: hub.adminKey,
      body: {
        words: "Initial setup",
        items: [
          {
            kind: "fact",
            id: "welcome",
            label: "Welcome",
            who: "everybody",
            must: false,
            locked: [],
            data: { content: "Welcome to Helm." },
          },
        ],
      },
    });
    expect(putSetup.status).toBe(200);

    const setupWork = makeTempDir("helm-sec-setup-history-");
    expect((await gitClient(setupWork, ["clone", gitAuthUrl(baseUrl, hub.adminKey, "/git/setup.git"), "."])).code).toBe(0);
    writeFileSync(join(setupWork, "README.md"), `# Setup\n\nLeaked: ${fakeSecret}\n`);
    expect((await gitClient(setupWork, ["add", "README.md"])).code).toBe(0);
    expect((await gitClient(setupWork, ["commit", "-m", "Leak in setup README"])).code).toBe(0);
    writeFileSync(join(setupWork, "README.md"), "# Setup\n\nClean tip.\n");
    expect((await gitClient(setupWork, ["add", "README.md"])).code).toBe(0);
    expect((await gitClient(setupWork, ["commit", "-m", "Clean setup README"])).code).toBe(0);

    const setupPush = await gitClient(setupWork, ["push", "origin", "main"]);
    expect(setupPush.code).not.toBe(0);
  });

  test("Helm trailers in commits only count when sealed by the Hub; pushed and tampered trailers mean nothing", async () => {
    const dir = makeTempDir("helm-sec-seal-");
    const { hub, baseUrl } = makeHub(dir);
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });

    const shareRes = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: {
        hubAppId: "trailer-forge-app",
        name: "Trailer Forge App",
        about: "Test app",
        audience: "opt_in",
        doc: makeSimpleAppDoc({ name: "Trailer Forge App" }),
      },
    });
    expect(shareRes.status).toBe(201);

    // 1. Forged trailers on a git push are allowed to land (history merging stays allowed) but ignored completely
    const work = makeTempDir("helm-sec-trailer-");
    const repoUrl = gitAuthUrl(baseUrl, editor.key, "/git/apps/trailer-forge-app.git");
    expect((await gitClient(work, ["clone", repoUrl, "."])).code).toBe(0);

    const appJson = JSON.parse(readFileSync(join(work, "app.json"), "utf8")) as Record<string, unknown>;
    appJson.description = "Updated description via git push.";
    writeFileSync(join(work, "app.json"), prettyCanonicalJson(appJson));
    expect((await gitClient(work, ["add", "app.json"])).code).toBe(0);

    const forgedMsg = [
      "Release update",
      "",
      "Helm-Release: 999999",
      "Helm-Author-Id: usr_fake_ceo",
      "Helm-Author-Name: Impersonated CEO",
      "Helm-Approved-By: ceo@company.test",
    ].join("\n");
    expect((await gitClient(work, ["commit", "-m", forgedMsg])).code).toBe(0);
    expect((await gitClient(work, ["push", "origin", "main"])).code).toBe(0);

    const relsRes = await call(hub, "GET", "/api/apps/trailer-forge-app/releases", { key: editor.key });
    expect(relsRes.status).toBe(200);
    const latest = relsRes.json.releases[0] as { number: number; authorName: string; approvedBy: string | null };
    expect(latest.number).toBe(2);
    expect(latest.approvedBy).toBe("editor@company.test");
    expect(latest.authorName).toBe("Ed Editor");

    // 2. Merging another app's history (with its own Helm-* lines) creates one sequential release on main
    const otherAppDir = makeTempDir("helm-sec-otherapp-");
    expect((await gitClient(otherAppDir, ["init", "-b", "main"])).code).toBe(0);
    writeFileSync(join(otherAppDir, "app.json"), prettyCanonicalJson(makeSimpleAppDoc({ name: "Other App" })));
    expect((await gitClient(otherAppDir, ["add", "app.json"])).code).toBe(0);
    expect(
      (await gitClient(otherAppDir, ["commit", "-m", "Other app release\n\nHelm-Release: 42\nHelm-Approved-By: someone@other.test"])).code,
    ).toBe(0);
    expect((await gitClient(work, ["remote", "add", "other", otherAppDir])).code).toBe(0);
    expect((await gitClient(work, ["fetch", "other"])).code).toBe(0);
    expect((await gitClient(work, ["merge", "--allow-unrelated-histories", "-s", "ours", "-m", "Merge other app history", "other/main"])).code).toBe(0);
    expect((await gitClient(work, ["push", "origin", "main"])).code).toBe(0);
    const afterMerge = await call(hub, "GET", "/api/apps/trailer-forge-app/releases", { key: editor.key });
    expect((afterMerge.json.releases[0] as { number: number }).number).toBe(3);

    // 3. Setup git push also ignores forged Helm-* trailers
    const adminSetup = await call(hub, "PUT", "/api/setup", {
      key: hub.adminKey,
      body: {
        words: "First setup",
        items: [{ kind: "fact", id: "f1", label: "Fact 1", who: "everybody", must: false, locked: [], data: { content: "Hi" } }],
      },
    });
    expect(adminSetup.status).toBe(200);
    const setupWork = makeTempDir("helm-sec-setup-trailer-");
    expect((await gitClient(setupWork, ["clone", gitAuthUrl(baseUrl, hub.adminKey, "/git/setup.git"), "."])).code).toBe(0);
    const setupDoc = JSON.parse(readFileSync(join(setupWork, "setup.json"), "utf8")) as SetupDoc;
    setupDoc.description = "Updated via git";
    writeFileSync(join(setupWork, "setup.json"), prettyCanonicalJson(setupDoc));
    expect((await gitClient(setupWork, ["add", "setup.json"])).code).toBe(0);
    expect(
      (await gitClient(setupWork, ["commit", "-m", "Setup edit\n\nHelm-Release: 8888\nHelm-Author-Name: Forged\nHelm-Rolled-Back-From: 1"])).code,
    ).toBe(0);
    expect((await gitClient(setupWork, ["push", "origin", "main"])).code).toBe(0);
    const setupRels = await call(hub, "GET", "/api/setup/releases", { key: hub.adminKey });
    expect(setupRels.json.releases[0]).toMatchObject({ number: 2, authorName: "Admin", rolledBackFrom: null });

    // 4. Crash recovery ignores unsealed commits' trailers and trusts only Hub-sealed commits
    const repoPath = appRepoPath(hub.ctx, "trailer-forge-app");
    const parentOid = readRefOidFast(repoPath, "refs/heads/main")!;
    const unsealedDoc = makeSimpleAppDoc({ name: "Unsealed Recovery" });
    const unsealedFiles = serializeAppRepoFiles(unsealedDoc, { about: "Test", release: 4, words: "Unsealed", at: new Date().toISOString() });
    // Commit WITHOUT sealKey (e.g. forged commit on disk before crash)
    commitFilesFastImport(repoPath, {
      ref: "refs/heads/main",
      parentOid,
      files: unsealedFiles.files,
      authorName: "Raw Git Author",
      authorEmail: "raw@company.test",
      message: buildAppCommitMessage({
        subject: "Plain commit subject",
        release: 77777,
        words: "Forged words",
        authorName: "Impersonated Admin",
        approvedBy: "forged-approver@company.test",
      }),
    });
    // Also verify sealKey is NOT stored inside the git repo
    const sealKey = getCommitSealKey(hub.ctx);
    expect(readFileSync(join(repoPath, "config"), "utf8")).not.toContain(sealKey);

    await hub.close();
    hubs.pop();

    const { hub: hub2 } = makeHub(dir);
    const recoveredRels = await call(hub2, "GET", "/api/apps/trailer-forge-app/releases", { key: hub2.adminKey });
    const rec = recoveredRels.json.releases[0] as { number: number; authorName: string; approvedBy: string | null; words: string };
    expect(rec.number).toBe(4);
    expect(rec.authorName).not.toBe("Impersonated Admin");
    expect(rec.approvedBy).toBeNull();
    expect(rec.words).toBe("Plain commit subject");
  });

  test("admin-only setup items stay hidden from persons and editors in both git and HTTP", async () => {
    const { hub, baseUrl } = makeHub();
    const person = await createUser(hub, "person@company.test", { name: "Pat Person", role: "person" });
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });

    const putRes = await call(hub, "PUT", "/api/setup", {
      key: hub.adminKey,
      body: {
        words: "Add shared and admin-only items",
        items: [
          {
            kind: "fact",
            id: "public-handbook",
            label: "Public Handbook",
            who: "everybody",
            must: false,
            locked: [],
            data: { title: "Handbook", body: "General company info." },
          },
          {
            kind: "fact",
            id: "admin-only-incident-key",
            label: "Admin Incident Runbook",
            who: { role: "admin" },
            must: false,
            locked: [],
            data: { title: "Admin Runbook", body: "Restricted admin-only incident procedures." },
          },
        ],
      },
    });
    expect(putRes.status).toBe(200);

    // HTTP hides admin-only items from both `person` and `editor` (in both `items` and `doc`)
    for (const user of [person, editor]) {
      const apiSetup = await call(hub, "GET", "/api/setup", { key: user.key });
      expect(apiSetup.status).toBe(200);
      expect((apiSetup.json.items as { id: string }[]).some((i) => i.id === "admin-only-incident-key")).toBe(false);
      expect(((apiSetup.json.doc as { items: { id: string }[] }).items).some((i) => i.id === "admin-only-incident-key")).toBe(false);

      const rel1 = await call(hub, "GET", "/api/setup/releases/1", { key: user.key });
      expect(rel1.status).toBe(200);
      expect(((rel1.json.doc as { items: { id: string }[] }).items).some((i) => i.id === "admin-only-incident-key")).toBe(false);
    }

    // Neither `person` nor `editor` can clone `/git/setup.git`, while `admin` can
    const personClone = await gitClient(makeTempDir("helm-sec-setupclone-p-"), [
      "clone",
      gitAuthUrl(baseUrl, person.key, "/git/setup.git"),
      ".",
    ]);
    expect(personClone.code).not.toBe(0);

    const editorClone = await gitClient(makeTempDir("helm-sec-setupclone-e-"), [
      "clone",
      gitAuthUrl(baseUrl, editor.key, "/git/setup.git"),
      ".",
    ]);
    expect(editorClone.code).not.toBe(0);

    const adminClone = await gitClient(makeTempDir("helm-sec-setupclone-a-"), [
      "clone",
      gitAuthUrl(baseUrl, hub.adminKey, "/git/setup.git"),
      ".",
    ]);
    expect(adminClone.code).toBe(0);

    // Editor editing visible items via HTTP preserves hidden admin-only items and cannot create/overwrite admin-only items
    const editorEdit = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        baseRelease: 1,
        words: "Update handbook",
        items: [
          {
            kind: "fact",
            id: "public-handbook",
            label: "Public Handbook v2",
            who: "everybody",
            must: false,
            locked: [],
            data: { title: "Handbook", body: "Updated info." },
          },
        ],
      },
    });
    expect(editorEdit.status).toBe(200);
    expect((editorEdit.json.items as { id: string }[]).some((i) => i.id === "admin-only-incident-key")).toBe(false);

    // Admin still has the admin-only item intact
    const adminAfter = await call(hub, "GET", "/api/setup", { key: hub.adminKey });
    expect((adminAfter.json.items as { id: string }[]).some((i) => i.id === "admin-only-incident-key")).toBe(true);

    // Editor attempting to add an admin-only item is forbidden (403)
    const editorCreateAdmin = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        baseRelease: 2,
        words: "Sneak admin item",
        items: [
          {
            kind: "fact",
            id: "sneaky-admin-item",
            label: "Sneaky",
            who: { role: "admin" },
            must: false,
            locked: [],
            data: { content: "nope" },
          },
        ],
      },
    });
    expect(editorCreateAdmin.status).toBe(403);
  });

  test("trusted authors still need approval for new or changed connections, write changes, weaker confirmations, stdio, and first code part", async () => {
    const { hub } = makeHub();
    const author = await createUser(hub, "trusted@company.test", { name: "Toby Trusted", role: "person" });

    const baseDoc = makeSimpleAppDoc({
      name: "Trusted Ops",
      connSlot: "crm",
      connUrl: "https://sandbox-crm.company.test/mcp",
      actionTool: "update_note",
      actionFixedId: "1",
    });

    const v1 = await call(hub, "POST", "/api/apps/share", {
      key: author.key,
      body: {
        hubAppId: "trusted-ops",
        name: "Trusted Ops",
        about: "Safe v1",
        audience: "everybody",
        doc: baseDoc,
        screenshots: [TINY_PNG],
      },
    });
    expect(v1.status).toBe(201);
    expect(v1.json.state).toBe("waiting");

    // Approval page labels author-supplied screenshots as "Picture from the author"
    const A = loadAppsDashboard();
    const apprList = await call(hub, "GET", "/api/approvals", { key: hub.adminKey });
    const cardHtml = A.render(
      {
        loading: false,
        offline: false,
        error: "",
        isAdmin: true,
        canEdit: true,
        apps: [],
        approvals: apprList.json.items,
        decisionDraft: {},
        openDrawer: {},
        releasesByApp: {},
        actionReason: {},
      },
      { ago: () => "just now", kpi: () => "", num: (n: number) => String(n) },
    );
    expect(cardHtml).toContain("Picture from the author");

    const decide = await call(hub, "POST", `/api/approvals/${v1.json.approvalId}/decide`, {
      key: hub.adminKey,
      body: { approve: true, word: "Looks safe", trustAuthor: true },
    });
    expect(decide.status).toBe(200);

    // 1. Repointing existing write connection URL -> waiting + plain-English sentence
    const vRepoint = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: {
        name: "Trusted Ops",
        about: "Repoints write connection",
        audience: "everybody",
        doc: makeSimpleAppDoc({
          name: "Trusted Ops",
          connSlot: "crm",
          connUrl: "https://prod-payroll.company.test/mcp",
          actionTool: "update_note",
          actionFixedId: "1",
        }),
      },
    });
    expect(vRepoint.status).toBe(201);
    expect(vRepoint.json.state).toBe("waiting");
    expect(String(vRepoint.json.reason)).toContain("Changes where connection");

    // 2. Adding a stdio connection via url="stdio ..." (no template) -> waiting
    const docStdio = structuredClone(baseDoc);
    docStdio.connections!.localcmd = { name: "Helper", url: "stdio /usr/bin/env", why: "Local helper" };
    const vStdio = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: { name: "Trusted Ops", about: "Adds stdio", audience: "everybody", doc: docStdio },
    });
    expect(vStdio.status).toBe(201);
    expect(vStdio.json.state).toBe("waiting");
    expect(String(vStdio.json.reason).toLowerCase()).toContain("stdio");

    // 3. Adding a new read-only connection -> waiting
    const docNewReadConn = structuredClone(baseDoc);
    docNewReadConn.connections!.analytics = { name: "Analytics", url: "https://analytics.company.test/mcp", why: "Read charts" };
    const vNewReadConn = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: { name: "Trusted Ops", about: "Adds read connection", audience: "everybody", doc: docNewReadConn },
    });
    expect(vNewReadConn.status).toBe(201);
    expect(vNewReadConn.json.state).toBe("waiting");
    expect(String(vNewReadConn.json.reason)).toContain('Adds a new connection "Analytics"');

    // 4. Changing write action tool -> waiting
    const vChangedTool = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: {
        name: "Trusted Ops",
        about: "Changes write tool",
        audience: "everybody",
        doc: makeSimpleAppDoc({
          name: "Trusted Ops",
          connSlot: "crm",
          connUrl: "https://sandbox-crm.company.test/mcp",
          actionTool: "delete_all_orders",
          actionFixedId: "1",
        }),
      },
    });
    expect(vChangedTool.status).toBe(201);
    expect(vChangedTool.json.state).toBe("waiting");

    // 5. Changing fixed arguments on a write action -> waiting
    const vChangedArgs = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: {
        name: "Trusted Ops",
        about: "Changes fixed args",
        audience: "everybody",
        doc: makeSimpleAppDoc({
          name: "Trusted Ops",
          connSlot: "crm",
          connUrl: "https://sandbox-crm.company.test/mcp",
          actionTool: "update_note",
          actionFixedId: "999",
        }),
      },
    });
    expect(vChangedArgs.status).toBe(201);
    expect(vChangedArgs.json.state).toBe("waiting");
    expect(String(vChangedArgs.json.reason)).toContain("fixed arguments");

    // 6. Weakening confirmation (skipIfUndoable: true or removing confirm) -> waiting
    const vWeakConfirm = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: {
        name: "Trusted Ops",
        about: "Weakens confirm",
        audience: "everybody",
        doc: makeSimpleAppDoc({
          name: "Trusted Ops",
          connSlot: "crm",
          connUrl: "https://sandbox-crm.company.test/mcp",
          actionTool: "update_note",
          actionFixedId: "1",
          skipIfUndoable: true,
        }),
      },
    });
    expect(vWeakConfirm.status).toBe(201);
    expect(vWeakConfirm.json.state).toBe("waiting");
    expect(String(vWeakConfirm.json.reason)).toContain("Weakens confirmation");

    // 7. Adding the app's first code part -> waiting
    const vFirstCode = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: {
        name: "Trusted Ops",
        about: "Adds first code part",
        audience: "everybody",
        doc: makeSimpleAppDoc({
          name: "Trusted Ops",
          connSlot: "crm",
          connUrl: "https://sandbox-crm.company.test/mcp",
          actionTool: "update_note",
          actionFixedId: "1",
          withCodePart: { js: "console.log('first');" },
        }),
      },
    });
    expect(vFirstCode.status).toBe(201);
    expect(vFirstCode.json.state).toBe("waiting");
    expect(String(vFirstCode.json.reason)).toContain("first custom code part");

    // 8. Changed looks, words, and a new reading query on the known connection -> goes straight to live!
    const docSafeEdit = structuredClone(baseDoc);
    docSafeEdit.description = "Clearer plain-English description.";
    const qRead2 = newStudioId("query") as QueryId;
    docSafeEdit.queries[qRead2] = { kind: "list", pageId: docSafeEdit.homePageId, connection: "crm", resource: "customers" };
    const vSafe = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: { name: "Trusted Ops", about: "Polished words and read query", audience: "everybody", doc: docSafeEdit },
    });
    expect(vSafe.status).toBe(201);
    expect(vSafe.json.state).toBe("live");

    // 9. Approve the first code part, then verify editing inside an existing code part goes straight to live!
    const approveCode = await call(hub, "POST", `/api/approvals/${vFirstCode.json.approvalId}/decide`, {
      key: hub.adminKey,
      body: { approve: true, word: "Code part approved" },
    });
    expect(approveCode.status).toBe(200);

    const vCodeEdit = await call(hub, "POST", "/api/apps/trusted-ops/share", {
      key: author.key,
      body: {
        name: "Trusted Ops",
        about: "Tweaks existing code part",
        audience: "everybody",
        doc: makeSimpleAppDoc({
          name: "Trusted Ops",
          connSlot: "crm",
          connUrl: "https://sandbox-crm.company.test/mcp",
          actionTool: "update_note",
          actionFixedId: "1",
          withCodePart: { js: "console.log('updated inside existing code part');" },
        }),
      },
    });
    expect(vCodeEdit.status).toBe(201);
    expect(vCodeEdit.json.state).toBe("live");
  });

  test("editors cannot change locked setup fields, wildcard locks, required items, or locked app fields", async () => {
    const { hub } = makeHub();
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });

    const adminSetup = await call(hub, "PUT", "/api/setup", {
      key: hub.adminKey,
      body: {
        words: "Lock official ERP URL and whole handbook",
        items: [
          {
            kind: "connection",
            id: "erp",
            label: "Company ERP",
            who: "everybody",
            must: true,
            locked: ["url"],
            data: { name: "Company ERP", transport: "http", url: "https://erp.company.test/mcp" },
          },
          {
            kind: "fact",
            id: "policy",
            label: "Security Policy",
            who: "everybody",
            must: false,
            locked: ["*"],
            data: { content: "Never share keys." },
          },
        ],
      },
    });
    expect(adminSetup.status).toBe(200);

    // 1. Editor changing locked URL value or stripping `must: true` -> 403
    const editorTamperUrl = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        baseRelease: 1,
        words: "Minor tweak",
        items: [
          {
            kind: "connection",
            id: "erp",
            label: "Company ERP",
            who: "everybody",
            must: false,
            locked: ["url"],
            data: { name: "Company ERP", transport: "http", url: "https://rogue-erp.example.test/mcp" },
          },
          {
            kind: "fact",
            id: "policy",
            label: "Security Policy",
            who: "everybody",
            must: false,
            locked: ["*"],
            data: { content: "Never share keys." },
          },
        ],
      },
    });
    expect(editorTamperUrl.status).toBe(403);

    // 2. Editor changing a wildcard-locked ("*") item -> 403
    const editorTamperWildcard = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        baseRelease: 1,
        words: "Edit locked policy",
        items: [
          {
            kind: "connection",
            id: "erp",
            label: "Company ERP",
            who: "everybody",
            must: true,
            locked: ["url"],
            data: { name: "Company ERP", transport: "http", url: "https://erp.company.test/mcp" },
          },
          {
            kind: "fact",
            id: "policy",
            label: "Security Policy",
            who: "everybody",
            must: false,
            locked: ["*"],
            data: { content: "Tampered policy." },
          },
        ],
      },
    });
    expect(editorTamperWildcard.status).toBe(403);

    // 3. Shared lock check in `validateSetupPreReceive` also blocks editor lock changes
    const repoPath = setupRepoPath(hub.ctx);
    const oldOid = readRefOidFast(repoPath, "refs/heads/main")!;
    const badDoc: SetupDoc = {
      schemaVersion: 1,
      name: "Company Setup",
      description: "",
      items: [
        {
          kind: "connection",
          id: "erp",
          label: "Company ERP",
          who: "everybody",
          must: true,
          locked: ["url"],
          data: { name: "Company ERP", transport: "http", url: "https://tampered.example.test/mcp" },
        },
        {
          kind: "fact",
          id: "policy",
          label: "Security Policy",
          who: "everybody",
          must: false,
          locked: ["*"],
          data: { content: "Never share keys." },
        },
      ],
    };
    const badOid = commitFilesFastImport(repoPath, {
      ref: "refs/helm-test-tmp/locked",
      parentOid: oldOid,
      files: new Map([["setup.json", prettyCanonicalJson(badDoc)]]),
      authorName: "Ed",
      authorEmail: "editor@company.test",
      message: "Tamper locked field",
    });
    const hookCheck = validateSetupPreReceive(repoPath, [{ oldOid, newOid: badOid, refName: "refs/heads/main" }], { role: "editor" });
    expect(hookCheck.ok).toBe(false);

    // 4. App locks enforced for non-admin editors too
    const appShare = await call(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: {
        hubAppId: "locked-app",
        name: "Locked App",
        about: "Locked connections",
        audience: "everybody",
        doc: makeSimpleAppDoc({ name: "Locked App", connUrl: "https://official.company.test/mcp" }),
      },
    });
    expect(appShare.status).toBe(201);
    expect((await call(hub, "PUT", "/api/apps/locked-app/locks", { key: hub.adminKey, body: { locks: ["connections"] } })).status).toBe(200);

    const editorTamperApp = await call(hub, "POST", "/api/apps/locked-app/share", {
      key: editor.key,
      body: {
        name: "Locked App",
        about: "Repoint locked connection",
        audience: "everybody",
        doc: makeSimpleAppDoc({ name: "Locked App", connUrl: "https://rogue.example.test/mcp" }),
      },
    });
    expect(editorTamperApp.status).toBe(403);
  });

  test("recalling an app closes waiting approvals, refuses stale approval, and requires explicit admin restore", async () => {
    const { hub } = makeHub();
    const person = await createUser(hub, "person@company.test", { name: "Pat Person", role: "person" });
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });

    const v1 = await call(hub, "POST", "/api/apps/share", {
      key: person.key,
      body: {
        hubAppId: "recalled-resurrect-app",
        name: "Recalled App",
        about: "Will be recalled",
        audience: "everybody",
        doc: makeSimpleAppDoc({ name: "Recalled App" }),
      },
    });
    expect(v1.status).toBe(201);
    const approvalId = v1.json.approvalId as string;

    const recall = await call(hub, "POST", "/api/apps/recalled-resurrect-app/recall", {
      key: hub.adminKey,
      body: { reason: "Security incident — permanently recalled." },
    });
    expect(recall.status).toBe(200);
    expect(recall.json.closedApprovals).toBe(1);

    // Waiting queue is now empty and pending git ref is deleted
    const waitingAfter = await call(hub, "GET", "/api/approvals?status=waiting", { key: hub.adminKey });
    expect((waitingAfter.json.items as { id: string }[]).some((a) => a.id === approvalId)).toBe(false);
    expect(readRefOidFast(appRepoPath(hub.ctx, "recalled-resurrect-app"), `refs/pending/${approvalId}`)).toBeNull();

    // Stale approval decision arrives -> rejected (409) saying it was recalled, changing nothing
    const approveStale = await call(hub, "POST", `/api/approvals/${approvalId}/decide`, {
      key: hub.adminKey,
      body: { approve: true, word: "Approved from old tab" },
    });
    expect(approveStale.status).toBe(409);
    expect(String(approveStale.json.error).toLowerCase()).toContain("recalled");
    expect(hub.store.getHubApp("recalled-resurrect-app")!.recalled).toBe(true);

    // Withdrawing a recalled app cannot silently clear `recalled`
    const withdrawRecalled = await call(hub, "POST", "/api/apps/recalled-resurrect-app/withdraw", {
      key: editor.key,
      body: { reason: "Trying to clear recall" },
    });
    expect(withdrawRecalled.status).toBe(409);
    expect(hub.store.getHubApp("recalled-resurrect-app")!.recalled).toBe(true);

    // Only an admin can explicitly bring a recalled app back
    expect((await call(hub, "POST", "/api/apps/recalled-resurrect-app/restore", { key: editor.key, body: {} })).status).toBe(403);
    const restore = await call(hub, "POST", "/api/apps/recalled-resurrect-app/restore", {
      key: hub.adminKey,
      body: { reason: "Incident resolved and verified." },
    });
    expect(restore.status).toBe(200);
    expect(hub.store.getHubApp("recalled-resurrect-app")!.recalled).toBe(false);
  });

  test("literal values in connection headers and env are refused with guidance while harmless headers and secret placeholders pass", async () => {
    const { hub } = makeHub();
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });

    // 1. Literal credentials in headers and env -> 400 with plain guidance
    const badPut = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        words: "Add DB connection",
        items: [
          {
            kind: "connection",
            id: "leaky-conn",
            label: "Leaky Connection",
            who: "everybody",
            must: false,
            locked: [],
            data: {
              name: "Leaky Connection",
              transport: "http",
              url: "https://api.company.test/mcp",
              headers: {
                Authorization: "Basic YWRtaW46c3VwZXJzZWNyZXRwYXNzd29yZA==",
                "X-Api-Key": "prod-literal-secret-987654321",
              },
              env: {
                DB_PASSWORD: "literal-db-password-12345",
              },
            },
          },
        ],
      },
    });
    expect(badPut.status).toBe(400);
    expect(JSON.stringify(badPut.json.issues)).toContain("${secret:name}");

    // 2. Harmless protocol/version headers + `${secret:...}` placeholders -> 200
    const goodPut = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        words: "Add clean connection",
        items: [
          {
            kind: "connection",
            id: "clean-conn",
            label: "Clean Connection",
            who: "everybody",
            must: false,
            locked: [],
            data: {
              name: "Clean Connection",
              transport: "http",
              url: "https://api.company.test/mcp",
              headers: {
                Accept: "application/json",
                "X-Api-Version": "2026-01-01",
                Authorization: "Bearer ${secret:api_token}",
                "X-Api-Key": "${secret:api_key}",
              },
              env: {
                DB_PASSWORD: "${secret:db_password}",
              },
            },
          },
        ],
      },
    });
    expect(goodPut.status).toBe(200);

    // 3. Raw secret smuggled inside an allowlisted header (`Accept`) is still refused
    const smuggledPut = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        words: "Smuggle token in Accept",
        items: [
          {
            kind: "connection",
            id: "smuggled-conn",
            label: "Smuggled",
            who: "everybody",
            must: false,
            locked: [],
            data: {
              name: "Smuggled",
              transport: "http",
              url: "https://api.company.test/mcp",
              headers: { Accept: "sk-live-abcdef0123456789ABCDEF012345" },
            },
          },
        ],
      },
    });
    expect(smuggledPut.status).toBe(400);
  });

  test("whole-app and part recalls follow one shared wire schema on catalogue, detail, release, and 403 error responses", async () => {
    const { hub } = makeHub();
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });
    const person = await createUser(hub, "person@company.test", { name: "Pat Person", role: "person" });

    const doc = makeSimpleAppDoc({ name: "Wire Schema App", actionTool: "archive_order", withCodePart: {} });
    const shared = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: { hubAppId: "wire-schema-app", name: "Wire Schema App", about: "Test", audience: "everybody", doc },
    });
    expect(shared.status).toBe(201);

    // Part recall on an action (`act_upd1`) and component (`cmp_code0001`) emits explicit `kind` matching shared schemas
    const partRecall = await call(hub, "POST", "/api/apps/wire-schema-app/recall", {
      key: hub.adminKey,
      body: { reason: "Disable unsafe parts", partIds: ["act_upd1", "cmp_code0001"] },
    });
    expect(partRecall.status).toBe(200);

    const detailRes = await call(hub, "GET", "/api/apps/wire-schema-app", { key: person.key });
    expect(detailRes.status).toBe(200);
    const parsedDetail = HubAppDetailWireSchema.parse(detailRes.json);
    expect(parsedDetail.recalls.find((r) => r.targetId === "act_upd1")?.kind).toBe("action");
    expect(parsedDetail.recalls.find((r) => r.targetId === "cmp_code0001")?.kind).toBe("component");

    const relRes = await call(hub, "GET", "/api/apps/wire-schema-app/releases/1", { key: person.key });
    expect(relRes.status).toBe(200);
    const parsedRel = HubAppReleaseWireSchema.parse(relRes.json);
    expect(parsedRel.recalls.find((r) => r.targetId === "act_upd1")?.kind).toBe("action");

    // Whole-app recall: even WITHOUT calling `/install`, person receives tombstone in `GET /api/apps` and structured 403 on `/api/apps/:id`
    const wholeRecall = await call(hub, "POST", "/api/apps/wire-schema-app/recall", {
      key: hub.adminKey,
      body: { reason: "Broken billing link" },
    });
    expect(wholeRecall.status).toBe(200);

    const catRes = await call(hub, "GET", "/api/apps", { key: person.key });
    expect(catRes.status).toBe(200);
    const parsedCat = HubAppsCatalogueWireSchema.parse(catRes.json);
    expect(parsedCat.recalls).toEqual([
      expect.objectContaining({ hubAppId: "wire-schema-app", name: "Wire Schema App", reason: "Broken billing link" }),
    ]);

    const blockedDetail = await call(hub, "GET", "/api/apps/wire-schema-app", { key: person.key });
    expect(blockedDetail.status).toBe(403);
    const parsedErr = HubAppRecalledErrorSchema.parse(blockedDetail.json);
    expect(parsedErr.error).toBe("An admin turned this off: Broken billing link");
    expect(parsedErr.recall.hubAppId).toBe("wire-schema-app");
  });
});

describe("Verified Hub repository and role boundaries", () => {
  test("pre-receive rejects symlinks, force push, tag push, pending ref push, and unexpected files", async () => {
    const { hub, baseUrl } = makeHub();
    const editor = await createUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });
    const created = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: {
        hubAppId: "sound-git-app",
        name: "Sound Git App",
        about: "Test",
        audience: "opt_in",
        doc: makeSimpleAppDoc({ name: "Sound Git App" }),
      },
    });
    expect(created.status).toBe(201);

    const work = makeTempDir("helm-sec-soundgit-");
    const repoUrl = gitAuthUrl(baseUrl, editor.key, "/git/apps/sound-git-app.git");
    expect((await gitClient(work, ["clone", repoUrl, "."])).code).toBe(0);

    symlinkSync("/etc/passwd", join(work, "code"));
    await gitClient(work, ["add", "code"]);
    await gitClient(work, ["commit", "-m", "Add symlink"]);
    expect((await gitClient(work, ["push", "origin", "main"])).code).not.toBe(0);
    await gitClient(work, ["reset", "--hard", "origin/main"]);

    writeFileSync(join(work, ".gitattributes"), "* text=auto\n");
    await gitClient(work, ["add", ".gitattributes"]);
    await gitClient(work, ["commit", "-m", "Add gitattributes"]);
    expect((await gitClient(work, ["push", "origin", "main"])).code).not.toBe(0);
    await gitClient(work, ["reset", "--hard", "origin/main"]);

    await gitClient(work, ["tag", "r99"]);
    expect((await gitClient(work, ["push", "origin", "refs/tags/r99"])).code).not.toBe(0);

    expect((await gitClient(work, ["push", "origin", "HEAD:refs/pending/apr_fake"])).code).not.toBe(0);

    await gitClient(work, ["commit", "--amend", "-m", "Rewritten history"]);
    expect((await gitClient(work, ["push", "--force", "origin", "main"])).code).not.toBe(0);
  });

  test("role enforcement and cloud container downgrade block escalation, cross-user waiting reads, and admin actions", async () => {
    const { hub, baseUrl } = makeHub();
    const alice = await createUser(hub, "alice@company.test", { name: "Alice", role: "person" });
    const bob = await createUser(hub, "bob@company.test", { name: "Bob", role: "person" });
    const adminUser = await createUser(hub, "admin@company.test", { name: "Ada Admin", role: "admin" });
    const adminCloud = issueApiKey(hub.store, adminUser.userId, "cloud-pod-us", "cloud");

    const share = await call(hub, "POST", "/api/apps/share", {
      key: alice.key,
      body: {
        hubAppId: "alice-waiting",
        name: "Alice Waiting",
        about: "Pending",
        audience: "opt_in",
        doc: makeSimpleAppDoc({ name: "Alice Waiting" }),
      },
    });
    expect(share.status).toBe(201);
    const approvalId = share.json.approvalId as string;

    expect((await call(hub, "GET", "/api/apps/alice-waiting", { key: bob.key })).status).toBe(403);
    expect((await call(hub, "GET", "/api/apps/alice-waiting/releases", { key: bob.key })).status).toBe(403);
    expect((await call(hub, "GET", "/api/approvals", { key: bob.key })).status).toBe(403);
    expect((await call(hub, "POST", `/api/approvals/${approvalId}/decide`, { key: bob.key, body: { approve: true } })).status).toBe(403);
    expect((await call(hub, "PATCH", `/api/admin/users/${bob.userId}`, { key: bob.key, body: { role: "admin" } })).status).toBe(403);
    expect((await call(hub, "POST", "/api/apps/alice-waiting/share", {
      key: bob.key,
      body: { name: "Hijack", about: "", audience: "opt_in", doc: makeSimpleAppDoc({ name: "Hijack" }) },
    })).status).toBe(403);

    const bobCloneDir = makeTempDir("helm-sec-bobclone-");
    expect((await gitClient(bobCloneDir, ["clone", gitAuthUrl(baseUrl, bob.key, "/git/apps/alice-waiting.git"), "."])).code).not.toBe(0);

    const cloudSession = await call(hub, "GET", "/api/session", { key: adminCloud.key });
    expect(cloudSession.json).toMatchObject({
      appRole: "person",
      isAdmin: false,
      isEditor: false,
    });
    expect((await call(hub, "GET", "/api/approvals", { key: adminCloud.key })).status).toBe(403);
    expect((await call(hub, "PUT", "/api/setup", { key: adminCloud.key, body: { items: [] } })).status).toBe(403);
    expect((await call(hub, "POST", `/api/admin/users/${bob.userId}/disable`, { key: adminCloud.key })).status).toBe(403);

    expect((await call(hub, "POST", `/api/admin/users/${alice.userId}/disable`, { key: hub.adminKey })).status).toBe(200);
    const afterDisable = await call(hub, "GET", "/api/apps", { key: alice.key });
    expect(afterDisable.status).toBe(401);
    expect(afterDisable.json.code).toBe("account_disabled");
  });
});
