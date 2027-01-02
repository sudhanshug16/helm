import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
} from "@helm/protocol";
import { HubAppsClient } from "../../../daemon/src/apps/hub-apps-client";
import { computeCommitSeal, verifyCommitSeal } from "../apps-git";
import { issueApiKey } from "../auth";
import { createHubServer, type HubServer } from "../server";
import { hashSetupDoc } from "../setup-git";
import { call, createUser } from "./helpers";

/**
 * Hub security proofs for:
 * - Picture access control (authenticated approval pictures with `private, no-store`,
 *   separate public company icon path for `/join`).
 * - Idempotency payload matching (`409 Conflict` when a `requestId` is reused with different content).
 * - Role-scoped non-interference (every count, size, date, hash, ETag, words, and error is
 *   computed strictly from what the asking role may see).
 */

const cleanupDirs: string[] = [];
const activeHubs: HubServer[] = [];

const REAL_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const REAL_PNG_DATA_URI_2 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeHub(): HubServer {
  const dir = makeTempDir("helm-hub-sec-");
  const hub = createHubServer({
    dataDir: dir,
    adminKey: "hka_hub_sec_admin_key_0000000001",
    log: () => {},
  });
  activeHubs.push(hub);
  return hub;
}

function makeSimpleAppDoc(name = "Payroll Review", description = "Internal overview"): AppDoc {
  const doc = createBlankApp({ name, description });
  const pg = doc.homePageId as PageId;
  const qid = newStudioId("query") as QueryId;
  const cid = newStudioId("component") as ComponentId;
  doc.connections = {
    orders: { name: "Payroll", url: "https://payroll.company.test/mcp", why: "Read payroll" },
  };
  doc.queries[qid] = { kind: "list", pageId: pg, connection: "orders", resource: "records" };
  doc.components[cid] = {
    type: "table",
    title: "Records",
    query: qid,
    columns: [{ id: "col_id0001", label: "ID", field: "id" }],
    emptyText: "No rows yet.",
    errorText: "Couldn't load rows.",
  };
  doc.pages[pg]!.components.push(cid);
  return canonicalAppDoc(doc);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

afterEach(() => {
  while (activeHubs.length) {
    try {
      activeHubs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (cleanupDirs.length) {
    try {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Picture access control and public company icon separation", () => {
  test("approval screenshots require an authorized signed-in viewer, use private no-store, and stay separate from the public company icon", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@company.test", { name: "Alice", role: "person" });
    const bob = await createUser(hub, "bob@company.test", { name: "Bob", role: "person" });
    const editor = await createUser(hub, "ed@company.test", { name: "Ed", role: "editor" });
    const admin = await createUser(hub, "admin@company.test", { name: "Dana", role: "admin" });
    const adminCloud = issueApiKey(hub.store, admin.userId, "Cloud pod", "cloud");

    // Alice shares an app for approval with an attached screenshot
    const appDoc = makeSimpleAppDoc("Payroll Review");
    const shareRes = await call(hub, "POST", "/api/apps/share", {
      key: alice.key,
      body: {
        name: "Payroll Review",
        about: "Internal payroll dashboard",
        audience: "everybody",
        doc: appDoc,
        screenshots: [REAL_PNG_DATA_URI],
      },
    });
    expect(shareRes.status).toBe(201);
    const approvalId = shareRes.json.approvalId as string;
    const hubAppId = shareRes.json.hubAppId as string;

    const approvalsRes = await call(hub, "GET", "/api/approvals", { key: hub.adminKey });
    expect(approvalsRes.status).toBe(200);
    const screenshotPath = approvalsRes.json.items?.[0]?.screenshots?.[0] as string | undefined;
    expect(screenshotPath).toMatch(HUB_IMAGE_BLOB_PATH_RE);
    const screenshotHash = screenshotPath!.slice("/api/images/".length);

    // 1. Unauthenticated caller gets 401 and never Cache-Control: public
    const unauthRes = await hub.fetch(new Request(`http://hub.local${screenshotPath}`));
    expect(unauthRes.status).toBe(401);
    expect((unauthRes.headers.get("cache-control") ?? "").toLowerCase()).not.toContain("public");
    expect((unauthRes.headers.get("cache-control") ?? "").toLowerCase()).toContain("no-store");

    // 2. While waiting: unrelated person, editor, and admin cloud pod cannot read it (404, private no-store)
    for (const key of [bob.key, editor.key, adminCloud.key]) {
      const denied = await hub.fetch(
        new Request(`http://hub.local${screenshotPath}`, { headers: { authorization: `Bearer ${key}` } }),
      );
      expect(denied.status).toBe(404);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
    }

    // 3. While waiting: author (Alice) and admin can read it with private, no-store
    for (const key of [alice.key, admin.key, hub.adminKey]) {
      const ok = await hub.fetch(
        new Request(`http://hub.local${screenshotPath}`, { headers: { authorization: `Bearer ${key}` } }),
      );
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("image/png");
      expect(ok.headers.get("cache-control")).toBe("private, no-store");
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
      expect(ok.headers.get("content-security-policy")).toContain("sandbox");
    }

    // 4. Approval screenshot hash is NEVER served from the public company-icon route
    const leakViaCompanyIcon = await hub.fetch(new Request(`http://hub.local/api/public/company-icon/${screenshotHash}`));
    expect(leakViaCompanyIcon.status).toBe(404);

    // 5. Daemon HubAppsClient hydrates authenticated screenshots into safe data URIs for Desktop/Mobile
    const client = new HubAppsClient(
      { getActiveConnection: () => ({ url: "http://hub.local", apiKey: admin.key }) },
      {
        fetch: ((input: string | URL | Request, init?: RequestInit) =>
          hub.fetch(input instanceof Request ? new Request(input, init) : new Request(String(input), init))) as typeof fetch,
      },
    );
    const hydratedApprovals = await client.listApprovals();
    expect(hydratedApprovals.length).toBe(1);
    expect(hydratedApprovals[0]!.screenshots.length).toBe(1);
    expect(hydratedApprovals[0]!.screenshots[0]!.startsWith("data:image/png;base64,")).toBe(true);

    // 6. Once approved & live: signed-in Bob can view it (still private, no-store); unauthenticated still 401
    const approveRes = await call(hub, "POST", `/api/approvals/${approvalId}/decide`, {
      key: admin.key,
      body: { approve: true, word: "Looks good" },
    });
    expect(approveRes.status).toBe(200);
    const bobAfterLive = await hub.fetch(
      new Request(`http://hub.local${screenshotPath}`, { headers: { authorization: `Bearer ${bob.key}` } }),
    );
    expect(bobAfterLive.status).toBe(200);
    expect(bobAfterLive.headers.get("cache-control")).toBe("private, no-store");
    const unauthAfterLive = await hub.fetch(new Request(`http://hub.local${screenshotPath}`));
    expect(unauthAfterLive.status).toBe(401);

    // 7. Once recalled: non-admins (including author) lose access (404), while admin retains audit view
    const recallRes = await call(hub, "POST", `/api/apps/${hubAppId}/recall`, {
      key: admin.key,
      body: { reason: "Security hold" },
    });
    expect(recallRes.status).toBe(200);
    for (const key of [bob.key, alice.key]) {
      const afterRecall = await hub.fetch(
        new Request(`http://hub.local${screenshotPath}`, { headers: { authorization: `Bearer ${key}` } }),
      );
      expect(afterRecall.status).toBe(404);
    }
    const adminAfterRecall = await hub.fetch(
      new Request(`http://hub.local${screenshotPath}`, { headers: { authorization: `Bearer ${admin.key}` } }),
    );
    expect(adminAfterRecall.status).toBe(200);

    // 8. Company icon gets its own public address for /join; changing icon stops serving the old one publicly
    const setIcon1 = await call(hub, "PUT", "/api/company", {
      key: admin.key,
      body: { name: "Acme", icon: REAL_PNG_DATA_URI_2 },
    });
    expect(setIcon1.status).toBe(200);
    const iconPath1 = String(setIcon1.json.icon);
    expect(iconPath1).toMatch(HUB_COMPANY_ICON_PATH_RE);

    const joinHtml = await (await hub.fetch(new Request("http://hub.local/join"))).text();
    expect(joinHtml).toContain(iconPath1);

    const pubIcon1 = await hub.fetch(new Request(`http://hub.local${iconPath1}`));
    expect(pubIcon1.status).toBe(200);
    expect(pubIcon1.headers.get("content-type")).toBe("image/png");

    // Replacing company icon with an emoji stops serving the old PNG publicly
    const setIconEmoji = await call(hub, "PUT", "/api/company", {
      key: admin.key,
      body: { name: "Acme", icon: "🏢" },
    });
    expect(setIconEmoji.status).toBe(200);
    const staleIcon1 = await hub.fetch(new Request(`http://hub.local${iconPath1}`));
    expect(staleIcon1.status).toBe(404);
  });
});

describe("Idempotency rejects reused requestId with different content (409 Conflict)", () => {
  test("every idempotent Hub endpoint replays identical requests and returns 409 when content differs", async () => {
    const hub = makeHub();
    const admin = await createUser(hub, "admin@idem.test", { name: "Admin", role: "admin" });
    const person = await createUser(hub, "person@idem.test", { name: "Person", role: "person" });

    // 1. POST /api/setup/release
    const setupBodyA = {
      requestId: "req_setup_rel_1",
      doc: {
        schemaVersion: 1,
        name: "Company Setup",
        description: "",
        items: [{ kind: "dictation_word", id: "w1", label: "alpha", who: "everybody", must: false, locked: [], data: { word: "alpha" } }],
      },
    };
    const sr1 = await call(hub, "POST", "/api/setup/release", { key: admin.key, body: setupBodyA });
    expect(sr1.status).toBe(201);
    const sr1Replay = await call(hub, "POST", "/api/setup/release", { key: admin.key, body: setupBodyA });
    expect(sr1Replay.status).toBe(201);
    expect(sr1Replay.json.release).toBe(1);
    const sr1Conflict = await call(hub, "POST", "/api/setup/release", {
      key: admin.key,
      body: {
        requestId: "req_setup_rel_1",
        doc: {
          schemaVersion: 1,
          name: "Company Setup",
          description: "",
          items: [{ kind: "dictation_word", id: "w2", label: "beta", who: "everybody", must: false, locked: [], data: { word: "beta" } }],
        },
      },
    });
    expect(sr1Conflict.status).toBe(409);

    // 2. PUT /api/setup
    const putBody = {
      requestId: "req_setup_put_1",
      baseRelease: 1,
      items: [
        { kind: "dictation_word", id: "w1", label: "alpha", who: "everybody", must: false, locked: [], data: { word: "alpha" } },
        { kind: "dictation_word", id: "w3", label: "gamma", who: "everybody", must: false, locked: [], data: { word: "gamma" } },
      ],
    };
    const sp1 = await call(hub, "PUT", "/api/setup", { key: admin.key, body: putBody });
    expect(sp1.status).toBe(200);
    const sp1Replay = await call(hub, "PUT", "/api/setup", { key: admin.key, body: putBody });
    expect(sp1Replay.status).toBe(200);
    expect(sp1Replay.json.release).toBe(2);
    const sp1Conflict = await call(hub, "PUT", "/api/setup", {
      key: admin.key,
      body: { ...putBody, words: "different words" },
    });
    expect(sp1Conflict.status).toBe(409);

    // 3. POST /api/setup/rollback
    const rb1 = await call(hub, "POST", "/api/setup/rollback", {
      key: admin.key,
      body: { requestId: "req_setup_rb_1", release: 1 },
    });
    expect(rb1.status).toBe(200);
    const rb1Replay = await call(hub, "POST", "/api/setup/rollback", {
      key: admin.key,
      body: { requestId: "req_setup_rb_1", release: 1 },
    });
    expect(rb1Replay.status).toBe(200);
    expect(rb1Replay.json.release).toBe(3);
    const rb1Conflict = await call(hub, "POST", "/api/setup/rollback", {
      key: admin.key,
      body: { requestId: "req_setup_rb_1", release: 2 },
    });
    expect(rb1Conflict.status).toBe(409);

    // 4. POST /api/setup/give
    const giveBody = {
      requestId: "req_setup_give_1",
      kind: "dictation_word",
      id: "w4",
      label: "delta",
      who: "everybody",
      data: { word: "delta" },
    };
    const gv1 = await call(hub, "POST", "/api/setup/give", { key: admin.key, body: giveBody });
    expect(gv1.status).toBe(201);
    const gv1Replay = await call(hub, "POST", "/api/setup/give", { key: admin.key, body: giveBody });
    expect(gv1Replay.status).toBe(201);
    expect(gv1Replay.json.release).toBe(gv1.json.release);
    const gv1Conflict = await call(hub, "POST", "/api/setup/give", {
      key: admin.key,
      body: { ...giveBody, data: { word: "epsilon" } },
    });
    expect(gv1Conflict.status).toBe(409);

    // 5. POST /api/apps/share
    const doc1 = makeSimpleAppDoc("Orders Desk", "v1");
    const shareBody = {
      requestId: "req_app_share_1",
      hubAppId: "orders-desk",
      name: "Orders Desk",
      about: "v1",
      audience: "opt_in",
      doc: doc1,
    };
    const sh1 = await call(hub, "POST", "/api/apps/share", { key: admin.key, body: shareBody });
    expect(sh1.status).toBe(201);
    const sh1Replay = await call(hub, "POST", "/api/apps/share", { key: admin.key, body: shareBody });
    expect(sh1Replay.status).toBe(201);
    expect(sh1Replay.json.release).toBe(1);
    const sh1Conflict = await call(hub, "POST", "/api/apps/share", {
      key: admin.key,
      body: { ...shareBody, about: "different about" },
    });
    expect(sh1Conflict.status).toBe(409);

    // Publish v2 so rollback and install have two releases
    const sh2 = await call(hub, "POST", "/api/apps/orders-desk/share", {
      key: admin.key,
      body: { name: "Orders Desk", about: "v2", audience: "opt_in", doc: makeSimpleAppDoc("Orders Desk", "v2") },
    });
    expect(sh2.status).toBe(201);

    // 6. POST /api/apps/:id/rollback (shares app.share scope)
    const appRb1 = await call(hub, "POST", "/api/apps/orders-desk/rollback", {
      key: admin.key,
      body: { requestId: "req_app_rb_1", release: 1 },
    });
    expect(appRb1.status).toBe(200);
    const appRb1Conflict = await call(hub, "POST", "/api/apps/orders-desk/rollback", {
      key: admin.key,
      body: { requestId: "req_app_rb_1", release: 2 },
    });
    expect(appRb1Conflict.status).toBe(409);

    // 7. POST /api/approvals/:id/decide
    const waitShare = await call(hub, "POST", "/api/apps/share", {
      key: person.key,
      body: { hubAppId: "pending-tool", name: "Pending Tool", about: "test", audience: "opt_in", doc: makeSimpleAppDoc("Pending Tool") },
    });
    expect(waitShare.status).toBe(201);
    const aprId = waitShare.json.approvalId as string;

    const dec1 = await call(hub, "POST", `/api/approvals/${aprId}/decide`, {
      key: admin.key,
      body: { requestId: "req_decide_1", approve: true, word: "Approved" },
    });
    expect(dec1.status).toBe(200);
    const dec1Replay = await call(hub, "POST", `/api/approvals/${aprId}/decide`, {
      key: admin.key,
      body: { requestId: "req_decide_1", approve: true, word: "Approved" },
    });
    expect(dec1Replay.status).toBe(200);
    const dec1Conflict = await call(hub, "POST", `/api/approvals/${aprId}/decide`, {
      key: admin.key,
      body: { requestId: "req_decide_1", approve: false, word: "Rejected" },
    });
    expect(dec1Conflict.status).toBe(409);

    // 8. POST /api/apps/:id/install
    const inst1 = await call(hub, "POST", "/api/apps/orders-desk/install", {
      key: person.key,
      body: { requestId: "req_inst_1", release: 1 },
    });
    expect(inst1.status).toBe(200);
    const inst1Replay = await call(hub, "POST", "/api/apps/orders-desk/install", {
      key: person.key,
      body: { requestId: "req_inst_1", release: 1 },
    });
    expect(inst1Replay.status).toBe(200);
    const inst1Conflict = await call(hub, "POST", "/api/apps/orders-desk/install", {
      key: person.key,
      body: { requestId: "req_inst_1", release: 2 },
    });
    expect(inst1Conflict.status).toBe(409);
  });
});

describe("Role-scoped metadata non-interference across Company Setup and Apps", () => {
  test("hidden admin-only and editor-only setup releases never leak item names, counts, dates, hashes, or release numbers", async () => {
    const hub = makeHub();
    const admin = await createUser(hub, "admin@vis.test", { name: "Admin", role: "admin" });
    const editor = await createUser(hub, "editor@vis.test", { name: "Editor", role: "editor" });
    const person = await createUser(hub, "person@vis.test", { name: "Person", role: "person" });

    // Release 1 (DB): purely admin-only
    const r1 = await call(hub, "POST", "/api/setup/release", {
      key: admin.key,
      body: {
        words: "Added Executive Payroll Vault",
        doc: {
          schemaVersion: 1,
          name: "Company Setup",
          description: "",
          items: [
            {
              kind: "connection",
              id: "exec-payroll-vault",
              label: "Executive Payroll Vault",
              who: { role: "admin" },
              must: true,
              locked: ["url"],
              data: { name: "Executive Payroll Vault", transport: "http", url: "https://payroll-admin.internal/mcp" },
            },
          ],
        },
      },
    });
    expect(r1.status).toBe(201);

    // Neither editor nor person sees release 1 at all (count 0, no date, no words, 404 on /releases/1)
    for (const u of [editor, person]) {
      const cur = await call(hub, "GET", "/api/setup", { key: u.key });
      expect(cur.status).toBe(200);
      expect(cur.json.release).toBe(0);
      expect(cur.json.latestRelease).toBe(0);
      expect(cur.json.at).toBeNull();
      expect(cur.json.hash).toBeNull();
      expect(cur.json.words).toBe("");
      expect(JSON.stringify(cur.json)).not.toContain("Executive Payroll Vault");

      const list = await call(hub, "GET", "/api/setup/releases", { key: u.key });
      expect(list.status).toBe(200);
      expect(list.json.latestRelease).toBe(0);
      expect(list.json.releases).toEqual([]);

      const rel1 = await call(hub, "GET", "/api/setup/releases/1", { key: u.key });
      expect(rel1.status).toBe(404);
    }

    // Release 2 (DB): mixed (everybody + editor + admin-only)
    const r2 = await call(hub, "POST", "/api/setup/release", {
      key: admin.key,
      body: {
        baseRelease: 1,
        words: "Updated Executive Payroll Vault, Editor Playbook, and Company Handbook",
        doc: {
          schemaVersion: 1,
          name: "Company Setup",
          description: "",
          items: [
            {
              kind: "connection",
              id: "exec-payroll-vault",
              label: "Executive Payroll Vault",
              who: { role: "admin" },
              must: true,
              locked: ["url"],
              data: { name: "Executive Payroll Vault", transport: "http", url: "https://payroll-admin.internal/mcp" },
            },
            {
              kind: "fact",
              id: "editor-playbook",
              label: "Editor Playbook",
              who: { role: "editor" },
              must: false,
              locked: [],
              data: { title: "Editor Playbook", body: "Editorial guidelines." },
            },
            {
              kind: "fact",
              id: "company-handbook",
              label: "Company Handbook",
              who: "everybody",
              must: false,
              locked: [],
              data: { title: "Handbook", body: "Welcome." },
            },
          ],
        },
      },
    });
    expect(r2.status).toBe(201);

    // Person sees projected release 1 with itemCount 1 and sanitized words (neither hidden label present)
    const pRel1 = await call(hub, "GET", "/api/setup/releases/1", { key: person.key });
    expect(pRel1.status).toBe(200);
    expect(pRel1.json.release).toBe(1);
    expect(pRel1.json.itemCount).toBe(1);
    expect(pRel1.json.commit).toBeNull();
    expect(pRel1.json.hash).toBe(hashSetupDoc(pRel1.json.doc));
    expect(JSON.stringify(pRel1.json)).not.toContain("Executive Payroll Vault");
    expect(JSON.stringify(pRel1.json)).not.toContain("Editor Playbook");

    // Editor sees projected release 1 with itemCount 2 and sanitized words (no admin label)
    const eRel1 = await call(hub, "GET", "/api/setup/releases/1", { key: editor.key });
    expect(eRel1.status).toBe(200);
    expect(eRel1.json.release).toBe(1);
    expect(eRel1.json.itemCount).toBe(2);
    expect(eRel1.json.commit).toBeNull();
    expect(eRel1.json.hash).toBe(hashSetupDoc(eRel1.json.doc));
    expect(JSON.stringify(eRel1.json)).not.toContain("Executive Payroll Vault");

    // Admin sees full DB release 2 with itemCount 3
    const aRel2 = await call(hub, "GET", "/api/setup/releases/2", { key: admin.key });
    expect(aRel2.status).toBe(200);
    expect(aRel2.json.itemCount).toBe(3);

    // Editor updating without baseRelease sees projected currentRelease=1 (NOT DB release 2)
    const eConflict = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: { items: (eRel1.json.doc as { items: unknown[] }).items },
    });
    expect(eConflict.status).toBe(409);
    expect(eConflict.json.currentRelease).toBe(1);
    expect(String(eConflict.json.error)).toContain("Release 1");

    // Editor rolling back to projected release 1 works and preserves hidden admin-only item
    const eEdit = await call(hub, "PUT", "/api/setup", {
      key: editor.key,
      body: {
        baseRelease: 1,
        words: "Add FAQ",
        items: [
          ...(eRel1.json.doc as { items: unknown[] }).items,
          { kind: "fact", id: "faq", label: "FAQ", who: "everybody", must: false, locked: [], data: { body: "Answers." } },
        ],
      },
    });
    expect(eEdit.status).toBe(200);
    expect(eEdit.json.release).toBe(2);
    expect(eEdit.json.itemCount).toBe(3);

    const eRb = await call(hub, "POST", "/api/setup/rollback", {
      key: editor.key,
      body: { release: 1 },
    });
    expect(eRb.status).toBe(200);
    expect(eRb.json.release).toBe(3);
    expect(eRb.json.itemCount).toBe(2);

    // Admin's hidden item stayed intact across editor edit and rollback
    const aCur = await call(hub, "GET", "/api/setup", { key: admin.key });
    expect((aCur.json.items as { id: string }[]).some((i) => i.id === "exec-payroll-vault")).toBe(true);
  });

  test(
    "randomized non-interference across roles: counts, sizes, dates, hashes, ETags, words, and errors depend only on what the asking role may see",
    async () => {
    const rng = mulberry32(20270102);

    type VisibleAction =
      | { kind: "put_everybody"; id: string; label: string; text: string }
      | { kind: "put_editor"; id: string; label: string; text: string }
      | { kind: "remove_visible"; target: "everybody" | "editor" }
      | { kind: "share_live_app"; appId: string; name: string };

    type HiddenAction =
      | { kind: "admin_only_release"; id: string; canary: string }
      | { kind: "admin_only_edit_in_place"; canary: string }
      | { kind: "admin_in_setup_app"; canary: string }
      | { kind: "other_person_waiting_app"; appId: string; canary: string };

    const snapshotView = async (hub: HubServer, key: string, isEd: boolean, maxProbeRel: number) => {
      const setupRes = await hub.fetch(
        new Request("http://hub.local/api/setup", { headers: { authorization: `Bearer ${key}` } }),
      );
      const setupJson = (await setupRes.json()) as Record<string, unknown>;
      const setupEtag = setupRes.headers.get("etag");

      const relsRes = await hub.fetch(
        new Request("http://hub.local/api/setup/releases?limit=100", { headers: { authorization: `Bearer ${key}` } }),
      );
      const relsJson = (await relsRes.json()) as { latestRelease: number; releases: Record<string, unknown>[] };
      const relsEtag = relsRes.headers.get("etag");

      const perRelease: Record<number, { status: number; etag: string | null; itemCount?: unknown; hash?: unknown; items?: unknown; words?: unknown; hasAt?: boolean }> = {};
      for (let n = 1; n <= maxProbeRel; n++) {
        const r = await hub.fetch(
          new Request(`http://hub.local/api/setup/releases/${n}`, { headers: { authorization: `Bearer ${key}` } }),
        );
        const j = (await r.json()) as Record<string, unknown>;
        perRelease[n] =
          r.status === 200
            ? {
                status: 200,
                etag: r.headers.get("etag"),
                itemCount: j.itemCount,
                hash: j.hash,
                items: j.items,
                words: j.words,
                hasAt: typeof j.at === "string" && j.at.length > 0,
              }
            : { status: r.status, etag: null };
      }

      const appsRes = await hub.fetch(
        new Request("http://hub.local/api/apps", { headers: { authorization: `Bearer ${key}` } }),
      );
      const appsJson = (await appsRes.json()) as { items: Record<string, unknown>[] };
      const appsNormalized = appsJson.items.map((a) => ({
        hubAppId: a.hubAppId,
        name: a.name,
        state: a.state,
        release: a.release,
        inSetup: a.inSetup,
      }));

      let editorProbes: unknown = null;
      if (isEd) {
        const cand = await call(hub, "GET", "/api/setup/candidates", { key });
        const badBase = await call(hub, "PUT", "/api/setup", {
          key,
          body: { baseRelease: 99, items: [] },
        });
        const badRb = await call(hub, "POST", "/api/setup/rollback", {
          key,
          body: { release: 99 },
        });
        editorProbes = {
          candidates: (cand.json.items as { id: string }[]).map((c) => c.id).sort(),
          badBaseStatus: badBase.status,
          badBaseError: badBase.json.error,
          badRbStatus: badRb.status,
          badRbError: badRb.json.error,
        };
      }

      return {
        setupStatus: setupRes.status,
        setupEtag,
        release: setupJson.release,
        latestRelease: setupJson.latestRelease,
        hash: setupJson.hash,
        commit: setupJson.commit,
        words: setupJson.words,
        hasAt: typeof setupJson.at === "string" && setupJson.at.length > 0,
        items: setupJson.items,
        doc: setupJson.doc,
        relsStatus: relsRes.status,
        relsEtag,
        relsLatest: relsJson.latestRelease,
        relsCount: relsJson.releases.length,
        relsSummary: relsJson.releases.map((r) => ({
          number: r.number,
          itemCount: r.itemCount,
          hash: r.hash,
          words: r.words,
          commitSha: r.commitSha,
          rolledBackFrom: r.rolledBackFrom,
        })),
        perRelease,
        apps: appsNormalized,
        editorProbes,
        rawAllText: JSON.stringify({ setupJson, relsJson, perRelease, appsJson, editorProbes }),
      };
    };

    for (let trial = 0; trial < 8; trial++) {
      const control = makeHub();
      const augmented = makeHub();

      const cAdmin = await createUser(control, "admin@ni.test", { name: "Admin", role: "admin" });
      const cEditor = await createUser(control, "editor@ni.test", { name: "Editor", role: "editor" });
      const cPerson = await createUser(control, "person@ni.test", { name: "Person", role: "person" });
      await createUser(control, "other@ni.test", { name: "Other", role: "person" });

      const aAdmin = await createUser(augmented, "admin@ni.test", { name: "Admin", role: "admin" });
      const aEditor = await createUser(augmented, "editor@ni.test", { name: "Editor", role: "editor" });
      const aPerson = await createUser(augmented, "person@ni.test", { name: "Person", role: "person" });
      const aOther = await createUser(augmented, "other@ni.test", { name: "Other", role: "person" });

      const canaries: string[] = [];
      let liveAppIds: string[] = [];
      let adminItemCounter = 0;

      const applyVisible = async (hub: HubServer, adminKey: string, action: VisibleAction, stepIdx: number) => {
        if (action.kind === "share_live_app") {
          const res = await call(hub, "POST", "/api/apps/share", {
            key: adminKey,
            body: {
              hubAppId: action.appId,
              name: action.name,
              about: `desc ${stepIdx}`,
              audience: "opt_in",
              doc: makeSimpleAppDoc(action.name, `v${stepIdx}`),
            },
          });
          expect(res.status).toBe(201);
          return;
        }
        const cur = await call(hub, "GET", "/api/setup", { key: adminKey });
        const curRel = cur.json.release as number;
        const items = [...((cur.json.doc as { items: Record<string, unknown>[] }).items ?? [])];
        if (action.kind === "put_everybody" || action.kind === "put_editor") {
          const who = action.kind === "put_everybody" ? "everybody" : { role: "editor" };
          const filtered = items.filter((i) => !(i.kind === "fact" && i.id === action.id));
          filtered.push({
            kind: "fact",
            id: action.id,
            label: action.label,
            who,
            must: false,
            locked: [],
            data: { body: action.text },
          });
          const res = await call(hub, "PUT", "/api/setup", {
            key: adminKey,
            body: { ...(curRel > 0 ? { baseRelease: curRel } : {}), items: filtered, confirmRemovals: true },
          });
          expect(res.status).toBe(200);
        } else if (action.kind === "remove_visible") {
          const idx = items.findIndex((i) =>
            action.target === "everybody"
              ? i.who === "everybody"
              : typeof i.who === "object" && i.who !== null && (i.who as { role?: string }).role === "editor",
          );
          if (idx >= 0) {
            items.splice(idx, 1);
            const res = await call(hub, "PUT", "/api/setup", {
              key: adminKey,
              body: { ...(curRel > 0 ? { baseRelease: curRel } : {}), items, confirmRemovals: true },
            });
            expect(res.status).toBe(200);
          }
        }
      };

      const applyHidden = async (action: HiddenAction) => {
        if (action.kind === "other_person_waiting_app") {
          const res = await call(augmented, "POST", "/api/apps/share", {
            key: aOther.key,
            body: {
              hubAppId: action.appId,
              name: action.canary,
              about: action.canary,
              audience: "opt_in",
              doc: makeSimpleAppDoc(action.canary),
            },
          });
          expect(res.status).toBe(201);
          return;
        }
        const cur = await call(augmented, "GET", "/api/setup", { key: aAdmin.key });
        const curRel = cur.json.release as number;
        const items = [...((cur.json.doc as { items: Record<string, unknown>[] }).items ?? [])];
        if (action.kind === "admin_only_release") {
          items.push({
            kind: "fact",
            id: action.id,
            label: action.canary,
            who: { role: "admin" },
            must: false,
            locked: [],
            data: { body: action.canary },
          });
          const res = await call(augmented, "PUT", "/api/setup", {
            key: aAdmin.key,
            body: { ...(curRel > 0 ? { baseRelease: curRel } : {}), words: `Secret ${action.canary}`, items, confirmRemovals: true },
          });
          expect(res.status).toBe(200);
        } else if (action.kind === "admin_in_setup_app" && liveAppIds.length > 0) {
          const appId = liveAppIds[0]!;
          const filtered = items.filter((i) => !(i.kind === "app" && i.id === appId));
          filtered.push({
            kind: "app",
            id: appId,
            label: action.canary,
            who: { role: "admin" },
            must: false,
            locked: [],
            data: { hubAppId: appId },
          });
          const res = await call(augmented, "PUT", "/api/setup", {
            key: aAdmin.key,
            body: { ...(curRel > 0 ? { baseRelease: curRel } : {}), words: `Admin app ${action.canary}`, items: filtered, confirmRemovals: true },
          });
          expect(res.status).toBe(200);
        } else if (action.kind === "admin_only_edit_in_place") {
          const adminIdx = items.findIndex((i) => typeof i.who === "object" && i.who !== null && (i.who as { role?: string }).role === "admin");
          if (adminIdx >= 0) {
            items[adminIdx] = { ...items[adminIdx]!, label: action.canary, data: { body: action.canary } };
            const res = await call(augmented, "PUT", "/api/setup", {
              key: aAdmin.key,
              body: { ...(curRel > 0 ? { baseRelease: curRel } : {}), words: `Edit ${action.canary}`, items, confirmRemovals: true },
            });
            expect(res.status).toBe(200);
          }
        }
      };

      const steps = 5 + Math.floor(rng() * 3);
      for (let s = 0; s < steps; s++) {
        // Possibly inject 1-2 hidden actions BEFORE the visible action in Augmented Hub only
        const hiddenBurst = Math.floor(rng() * 3);
        for (let h = 0; h < hiddenBurst; h++) {
          adminItemCounter++;
          const canary = `CANARY_SECRET_${trial}_${s}_${adminItemCounter}`;
          canaries.push(canary);
          const pick = rng();
          if (pick < 0.45) {
            await applyHidden({ kind: "admin_only_release", id: `adm-${adminItemCounter}`, canary });
          } else if (pick < 0.7) {
            await applyHidden({ kind: "admin_only_edit_in_place", canary });
          } else if (pick < 0.85 && liveAppIds.length > 0) {
            await applyHidden({ kind: "admin_in_setup_app", canary });
          } else {
            await applyHidden({ kind: "other_person_waiting_app", appId: `wait-${trial}-${adminItemCounter}`, canary });
          }
        }

        // Apply the exact same visible action to BOTH Control Hub and Augmented Hub
        const vPick = rng();
        let visAction: VisibleAction;
        if (vPick < 0.4) {
          const idx = Math.floor(rng() * 3) + 1;
          visAction = { kind: "put_everybody", id: `pub-${idx}`, label: `Public Item ${idx}`, text: `v${s}` };
        } else if (vPick < 0.7) {
          const idx = Math.floor(rng() * 2) + 1;
          visAction = { kind: "put_editor", id: `ed-${idx}`, label: `Editor Item ${idx}`, text: `e${s}` };
        } else if (vPick < 0.85) {
          visAction = { kind: "remove_visible", target: rng() < 0.5 ? "everybody" : "editor" };
        } else {
          const appId = `app-${trial}-${s}`;
          liveAppIds.push(appId);
          visAction = { kind: "share_live_app", appId, name: `Live App ${s}` };
        }

        await applyVisible(control, cAdmin.key, visAction, s);
        await applyVisible(augmented, aAdmin.key, visAction, s);

        // Verify timestamp/ETag stability for person & editor across an additional hidden-only burst
        const beforeHiddenPerson = await snapshotView(augmented, aPerson.key, false, 12);
        const beforeHiddenEditor = await snapshotView(augmented, aEditor.key, true, 12);
        adminItemCounter++;
        const burstCanary = `CANARY_BURST_${trial}_${s}_${adminItemCounter}`;
        canaries.push(burstCanary);
        await applyHidden({ kind: "admin_only_release", id: `adm-burst-${adminItemCounter}`, canary: burstCanary });
        const afterHiddenPerson = await snapshotView(augmented, aPerson.key, false, 12);
        const afterHiddenEditor = await snapshotView(augmented, aEditor.key, true, 12);
        expect(afterHiddenPerson).toEqual(beforeHiddenPerson);
        expect(afterHiddenEditor).toEqual(beforeHiddenEditor);
      }

      const maxProbe = 14;
      const ctrlPerson = await snapshotView(control, cPerson.key, false, maxProbe);
      const augPerson = await snapshotView(augmented, aPerson.key, false, maxProbe);
      const ctrlEditor = await snapshotView(control, cEditor.key, true, maxProbe);
      const augEditor = await snapshotView(augmented, aEditor.key, true, maxProbe);

      // Exact non-interference: Control and Augmented produce identical projections for both person and editor
      const { rawAllText: augPersonRaw, ...augPersonClean } = augPerson;
      const { rawAllText: _ctrlPersonRaw, ...ctrlPersonClean } = ctrlPerson;
      const { rawAllText: augEditorRaw, ...augEditorClean } = augEditor;
      const { rawAllText: _ctrlEditorRaw, ...ctrlEditorClean } = ctrlEditor;
      expect(augPersonClean).toEqual(ctrlPersonClean);
      expect(augEditorClean).toEqual(ctrlEditorClean);

      // Zero hidden canary labels ever appear in person or editor responses
      for (const canary of canaries) {
        expect(augPersonRaw).not.toContain(canary);
        expect(augEditorRaw).not.toContain(canary);
      }
    }
  },
  60_000,
  );
});

describe("Verified Hub security invariants", () => {
  test("repo-scoped commit seals block cross-repo transplant, local-only fields are rejected, and waiting apps stay hidden from non-owners", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@inv.test", { name: "Alice", role: "person" });
    const bob = await createUser(hub, "bob@inv.test", { name: "Bob", role: "person" });

    // 1. Commit seal bound to repo scope cannot be transplanted across app repos or setup repo
    const sealKey = "test_seal_key_0123456789abcdef0123456789";
    const seal = computeCommitSeal(sealKey, { kind: "app", appId: "app-a" }, "a".repeat(40), [], ["Helm-Release: 1"]);
    const msgBody = `Release 1\n\nHelm-Release: 1\nHelm-Seal: ${seal}\n`;
    expect(verifyCommitSeal(sealKey, { kind: "app", appId: "app-a" }, "a".repeat(40), [], msgBody)).toBe(true);
    expect(verifyCommitSeal(sealKey, { kind: "app", appId: "app-b" }, "a".repeat(40), [], msgBody)).toBe(false);
    expect(verifyCommitSeal(sealKey, { kind: "setup" }, "a".repeat(40), [], msgBody)).toBe(false);

    // 2. Local-only app fields (keptFrom, recordedAnswer) are rejected on /api/apps/share
    const doc = makeSimpleAppDoc("LocalFieldCheck");
    const badShare = await call(hub, "POST", "/api/apps/share", {
      key: alice.key,
      body: {
        name: "LocalFieldCheck",
        about: "test",
        audience: "opt_in",
        doc: { ...doc, keptFrom: { threadId: "thr_private_chat_1" } },
      },
    });
    expect(badShare.status).toBe(400);

    // 3. Waiting app shared by Alice is hidden from Bob (403) while visible to Alice
    const goodShare = await call(hub, "POST", "/api/apps/share", {
      key: alice.key,
      body: {
        name: "Waiting App",
        about: "Pending approval",
        audience: "opt_in",
        doc,
      },
    });
    expect(goodShare.status).toBe(201);
    const hubAppId = goodShare.json.hubAppId as string;
    const bobGet = await call(hub, "GET", `/api/apps/${hubAppId}`, { key: bob.key });
    expect(bobGet.status).toBe(403);
    const aliceGet = await call(hub, "GET", `/api/apps/${hubAppId}`, { key: alice.key });
    expect(aliceGet.status).toBe(200);
  });
});
