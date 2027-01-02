import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppDoc,
  type ComponentId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
  newStudioId,
} from "@helm/protocol";
import { issueApiKey } from "../auth";
import { HUB_MIGRATIONS, HubStore } from "../db";
import { createHubServer, type HubServer } from "../server";
import { call, createUser } from "./helpers";

const reqJson = (hub: HubServer, method: string, path: string, init: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  call(hub, method, path, { key: init.token, body: init.body, headers: init.headers });

const dirs: string[] = [];
const hubs: HubServer[] = [];

function makeHub(opts: { dataDir?: string } = {}): { hub: HubServer; dir: string } {
  const dir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "helm-hub-apps-"));
  if (!opts.dataDir) dirs.push(dir);
  const hub = createHubServer({ dataDir: dir, adminKey: "hka_test_apps_admin_key_1234567890", log: () => {} });
  hubs.push(hub);
  return { hub, dir };
}

afterEach(async () => {
  while (hubs.length > 0) await hubs.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Build a clean, schema-valid laundry orders app for tests. */
function makeLaundryAppDoc(opts: {
  name?: string;
  withScript?: boolean;
  withWrite?: boolean;
  withStdio?: boolean;
  withCode?: boolean;
} = {}): AppDoc {
  const doc = createBlankApp({ name: opts.name ?? "Laundry Orders", description: "Track daily laundry orders." });
  const pg = doc.homePageId as PageId;
  const page = doc.pages[pg]!;
  doc.connections = {
    laundry: {
      name: "Laundry Ops",
      url: opts.withStdio ? "stdio:laundry-cli" : "https://laundry.example.test/mcp",
      why: "Reads orders and updates statuses.",
    },
  };
  const qid = newStudioId("query") as QueryId;
  if (opts.withScript) {
    doc.queries[qid] = { kind: "script", pageId: pg, automationId: "laundry-digest" };
  } else {
    doc.queries[qid] = { kind: "list", pageId: pg, connection: "laundry", resource: "orders", pageSize: 25 };
  }
  const tbl = newStudioId("component") as ComponentId;
  doc.components[tbl] = {
    type: "table",
    title: "Orders",
    query: qid,
    columns: [
      { id: "col_ord01", field: "id", label: "Order" },
      { id: "col_ord02", field: "status", label: "Status" },
    ],
    emptyText: "No orders yet.",
  };
  page.components.push(tbl);

  if (opts.withWrite) {
    doc.connections.billing = {
      name: "Billing",
      url: "https://billing.example.test/mcp",
      why: "Issues refunds.",
    };
    const btn = newStudioId("component") as ComponentId;
    doc.components[btn] = {
      type: "widget",
      kind: "button",
      label: "Refund order",
      action: "tool",
      toolAction: {
        label: "Refund order",
        connection: "billing",
        tool: "refund_order",
        input: { reason: { const: "customer_request" } },
        confirm: { title: "Refund this order?" },
      },
    };
    page.components.push(btn);
  }

  if (opts.withCode) {
    const codeCid = newStudioId("component") as ComponentId;
    doc.components[codeCid] = {
      type: "code",
      title: "Driver Map",
      html: "<div id='map'>Drivers</div>",
      js: "console.log('ready');",
      css: "#map { padding: 8px; }",
      sources: { orders: qid },
      fallback: "Driver locations summary.",
    };
    page.components.push(codeCid);
  }

  return canonicalAppDoc(doc);
}

describe("Hub migration v19 -> v20", () => {
  test("preserves existing users, keys, clips, and foreign keys cleanly while widening roles", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-hub-mig20-"));
    dirs.push(dir);
    const dbPath = join(dir, "hub.db");

    // Build a v19 database manually.
    const raw = new Database(dbPath, { create: true });
    raw.exec("PRAGMA foreign_keys = ON");
    for (const m of HUB_MIGRATIONS.filter((x) => x.version <= 19)) {
      raw.transaction(() => {
        raw.exec(m.sql);
        raw.exec(`PRAGMA user_version = ${m.version}`);
      })();
    }
    const at = new Date().toISOString();
    raw
      .query(
        `INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at)
         VALUES ('usr_legacy1', 'legacy@laundry.test', 'Legacy User', 'member', 'usr_legacy1', ?, ?)`,
      )
      .run(at, at);
    raw
      .query(
        `INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, created_at)
         VALUES ('key_legacy1', 'usr_legacy1', 'Laptop', 'hk_legacy', 'hash_legacy_1', ?)`,
      )
      .run(at);
    raw.close();

    // Opening HubStore runs migration 20.
    const store = new HubStore(dbPath);
    try {
      const version = (store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      expect(version).toBe(HUB_MIGRATIONS.at(-1)!.version);
      const fkErrors = store.raw.query("PRAGMA foreign_key_check").all();
      expect(fkErrors).toEqual([]);

      // Existing user & key survived untouched (no CASCADE delete!).
      const legacy = store.getUser("usr_legacy1");
      expect(legacy).not.toBeNull();
      expect(legacy!.role).toBe("member");
      expect(legacy!.trustedAppAuthor).toBe(false);
      expect(store.getApiKey("key_legacy1")).not.toBeNull();

      // New roles person & editor work cleanly.
      const editor = store.createUser({
        email: "ed@laundry.test",
        name: "Editor",
        role: "editor",
        allowedProviders: [],
        monthlyTokenLimit: null,
      });
      const person = store.createUser({
        email: "pe@laundry.test",
        name: "Person",
        role: "person",
        allowedProviders: [],
        monthlyTokenLimit: null,
      });
      expect(editor.role).toBe("editor");
      expect(person.role).toBe("person");
    } finally {
      store.close();
    }
  });
});

describe("Roles, permissions matrix, and cloud container restrictions", () => {
  test("a person who is no editor is refused on every editor and admin route", async () => {
    const { hub } = makeHub();
    const admin = await createUser(hub, "admin@laundry.test", { name: "Boss", role: "admin" });
    const editor = await createUser(hub, "editor@laundry.test", { name: "Ops Lead", role: "editor" });
    const person = await createUser(hub, "person@laundry.test", { name: "Driver", role: "person" });

    // Seed one live app (by editor) and one waiting app (by person) and one setup release.
    const liveShare = await reqJson(hub, "POST", "/api/apps/share", {
      token: editor.key,
      body: { hubAppId: "orders-board", name: "Orders Board", about: "Live orders", audience: "everybody", doc: makeLaundryAppDoc() },
    });
    expect(liveShare.status).toBe(201);
    expect(liveShare.json.state).toBe("live");

    const waitShare = await reqJson(hub, "POST", "/api/apps/share", {
      token: person.key,
      body: { hubAppId: "driver-notes", name: "Driver Notes", about: "Personal notes", audience: "opt_in", doc: makeLaundryAppDoc({ name: "Driver Notes" }) },
    });
    expect(waitShare.status).toBe(201);
    expect(waitShare.json.state).toBe("waiting");
    const approvalId = waitShare.json.approvalId as string;

    const setupRel = await reqJson(hub, "POST", "/api/setup/give", {
      token: editor.key,
      body: { kind: "fact", id: "shift-hours", label: "Shift hours", data: { content: "Shifts start at 7am." } },
    });
    expect(setupRel.status).toBe(201);

    // Every restricted route attempted by `person` must return 403.
    const personBlocked: [string, string, unknown?][] = [
      ["POST", "/api/apps/orders-board/share", { name: "Hijack", audience: "everybody", doc: makeLaundryAppDoc() }],
      ["POST", "/api/apps/orders-board/withdraw", { reason: "nope" }],
      ["POST", "/api/apps/orders-board/recall", { reason: "nope" }],
      ["PUT", "/api/apps/orders-board/locks", { locks: ["pages"] }],
      ["POST", "/api/apps/orders-board/transfer", { newOwnerId: person.userId }],
      ["POST", "/api/apps/orders-board/takeover", {}],
      ["POST", "/api/apps/orders-board/rollback", { release: 1 }],
      ["GET", "/api/approvals"],
      ["GET", `/api/approvals/${approvalId}`],
      ["POST", `/api/approvals/${approvalId}/decide`, { approve: true, word: "self-approve" }],
      ["GET", "/api/setup/candidates"],
      ["PUT", "/api/setup", { items: [], confirmRemovals: true }],
      ["POST", "/api/setup/preview", { doc: { schemaVersion: 1, name: "X", description: "", items: [] } }],
      ["POST", "/api/setup/release", { doc: { schemaVersion: 1, name: "X", description: "", items: [] }, confirmRemovals: true }],
      ["POST", "/api/setup/give", { kind: "fact", id: "x", label: "X", data: { content: "x" } }],
      ["POST", "/api/setup/rollback", { release: 1 }],
      ["POST", "/api/admin/users", { email: "new@laundry.test", role: "admin" }],
      ["PATCH", `/api/admin/users/${person.userId}`, { role: "admin" }],
      ["GET", `/api/admin/users/${editor.userId}/apps`],
    ];
    for (const [method, path, body] of personBlocked) {
      const res = await reqJson(hub, method, path, { token: person.key, body });
      expect(res.status, `${method} ${path} should be 403 for person`).toBe(403);
    }

    // Editor CAN keep setup & apps, CANNOT approve, give roles, lock, recall, or transfer.
    const editorBlocked: [string, string, unknown?][] = [
      ["GET", "/api/approvals"],
      ["GET", `/api/approvals/${approvalId}`],
      ["POST", `/api/approvals/${approvalId}/decide`, { approve: true, word: "editor-try" }],
      ["POST", "/api/apps/orders-board/recall", { reason: "nope" }],
      ["PUT", "/api/apps/orders-board/locks", { locks: ["pages"] }],
      ["POST", "/api/apps/orders-board/transfer", { newOwnerId: editor.userId }],
      ["PATCH", `/api/admin/users/${person.userId}`, { role: "editor" }],
      ["POST", "/api/setup/give", { kind: "fact", id: "locked-one", label: "Locked", locked: ["data.content"], data: { content: "lock" } }],
    ];
    for (const [method, path, body] of editorBlocked) {
      const res = await reqJson(hub, method, path, { token: editor.key, body });
      expect(res.status, `${method} ${path} should be 403 for editor`).toBe(403);
    }

    // Audit log captured editor's live share and setup give.
    const audit = await reqJson(hub, "GET", "/api/admin/audit?limit=50", { token: admin.key });
    expect(audit.status).toBe(200);
    const actions = (audit.json.entries as { action: string }[]).map((e) => e.action);
    expect(actions.some((a) => a.includes("Released app Orders Board"))).toBe(true);
    expect(actions.some((a) => a.includes("Added fact:shift-hours to company setup"))).toBe(true);
  });

  test("a cloud container of an admin or editor can never approve, edit setup, or publish live", async () => {
    const { hub } = makeHub();
    const admin = await createUser(hub, "boss@laundry.test", { name: "Boss", role: "admin" });
    const editor = await createUser(hub, "lead@laundry.test", { name: "Lead", role: "editor" });
    const person = await createUser(hub, "staff@laundry.test", { name: "Staff", role: "person" });

    // Issue real `kind: "cloud"` keys for admin and editor.
    const adminCloud = issueApiKey(hub.store, admin.userId, "cloud-pod-us", "cloud");
    const editorCloud = issueApiKey(hub.store, editor.userId, "cloud-pod-us", "cloud");

    // Verify `/api/session` and `/api/me` report `appRole: "person"`, `isAdmin: false`, `isEditor: false`.
    const session = await reqJson(hub, "GET", "/api/session", { token: adminCloud.key });
    expect(session.status).toBe(200);
    expect(session.json).toMatchObject({ appRole: "person", isAdmin: false, isEditor: false });
    const me = await reqJson(hub, "GET", "/api/me", { token: adminCloud.key });
    expect(me.status).toBe(200);
    expect(me.json.appRole).toBe("person");

    // Staff submits an app for approval.
    const pending = await reqJson(hub, "POST", "/api/apps/share", {
      token: person.key,
      body: { hubAppId: "orientations", name: "Orientations", about: "Driver check-in", audience: "opt_in", doc: makeLaundryAppDoc({ name: "Orientations" }) },
    });
    expect(pending.status).toBe(201);
    expect(pending.json.state).toBe("waiting");
    const approvalId = pending.json.approvalId as string;

    // Admin's cloud container tries to list approvals, approve it, read the waiting app, or touch setup -> ALL 403!
    expect((await reqJson(hub, "GET", "/api/approvals", { token: adminCloud.key })).status).toBe(403);
    expect(
      (await reqJson(hub, "POST", `/api/approvals/${approvalId}/decide`, { token: adminCloud.key, body: { approve: true, word: "from cloud" } })).status,
    ).toBe(403);
    expect((await reqJson(hub, "GET", "/api/apps/orientations", { token: adminCloud.key })).status).toBe(403);
    expect(
      (await reqJson(hub, "POST", "/api/setup/give", { token: adminCloud.key, body: { kind: "fact", id: "f1", label: "F1", data: { content: "x" } } })).status,
    ).toBe(403);

    // Editor's cloud container trying to share goes to `waiting`, NOT `live`.
    const cloudShare = await reqJson(hub, "POST", "/api/apps/share", {
      token: editorCloud.key,
      body: { hubAppId: "cloud-made", name: "Cloud Made", about: "Made in cloud", audience: "opt_in", doc: makeLaundryAppDoc({ name: "Cloud Made" }) },
    });
    expect(cloudShare.status).toBe(201);
    expect(cloudShare.json.state).toBe("waiting");

    // Admin's OWN device can approve it.
    const approved = await reqJson(hub, "POST", `/api/approvals/${approvalId}/decide`, {
      token: admin.key,
      body: { approve: true, word: "Looks clean!" },
    });
    expect(approved.status).toBe(200);
    expect(approved.json).toMatchObject({ ok: true, state: "live", release: 1 });
  });
});

describe("Waiting, trusted-author risk gates, recall, and offboarding", () => {
  test("non-admins cannot read waiting or recalled apps; trusted author still needs approval for scripts/stdio/new writes", async () => {
    const { hub } = makeHub();
    const admin = await createUser(hub, "admin@laundry.test", { name: "Admin", role: "admin" });
    const editor = await createUser(hub, "editor@laundry.test", { name: "Editor", role: "editor" });
    const alice = await createUser(hub, "alice@laundry.test", { name: "Alice", role: "person" });
    const bob = await createUser(hub, "bob@laundry.test", { name: "Bob", role: "person" });

    // Alice shares an app -> waiting.
    const s1 = await reqJson(hub, "POST", "/api/apps/share", {
      token: alice.key,
      body: {
        hubAppId: "pickup-roster",
        name: "Pickup Roster",
        about: "Morning pickups",
        audience: "everybody",
        doc: makeLaundryAppDoc({ name: "Pickup Roster" }),
      },
    });
    expect(s1.status).toBe(201);
    expect(s1.json.state).toBe("waiting");
    const apr1 = s1.json.approvalId as string;

    // Bob and Editor cannot see or read the waiting app.
    for (const key of [bob.key, editor.key]) {
      const cat = await reqJson(hub, "GET", "/api/apps", { token: key });
      expect((cat.json.items as { hubAppId: string }[]).some((i) => i.hubAppId === "pickup-roster")).toBe(false);
      expect((await reqJson(hub, "GET", "/api/apps/pickup-roster", { token: key })).status).toBe(403);
      expect((await reqJson(hub, "GET", "/api/apps/pickup-roster/releases", { token: key })).status).toBe(403);
      expect((await reqJson(hub, "GET", "/api/apps/pickup-roster/releases/latest", { token: key })).status).toBe(403);
    }

    // Admin sees it in approvals with reads/writes/changes and approves with `trustAuthor: true`.
    const aprDetail = await reqJson(hub, "GET", `/api/approvals/${apr1}`, { token: admin.key });
    expect(aprDetail.status).toBe(200);
    expect((aprDetail.json.reads as string[]).length).toBeGreaterThan(0);

    const dec1 = await reqJson(hub, "POST", `/api/approvals/${apr1}/decide`, {
      token: admin.key,
      body: { approve: true, word: "Great!", trustAuthor: true },
    });
    expect(dec1.status).toBe(200);
    expect(dec1.json).toMatchObject({ ok: true, state: "live", release: 1 });

    // Bob installs release 1.
    const inst = await reqJson(hub, "POST", "/api/apps/pickup-roster/install", { token: bob.key });
    expect(inst.status).toBe(200);

    // Trusted Alice shares a safe UI update -> goes LIVE automatically!
    const safeDoc = makeLaundryAppDoc({ name: "Pickup Roster v2" });
    const s2 = await reqJson(hub, "POST", "/api/apps/pickup-roster/share", {
      token: alice.key,
      body: { name: "Pickup Roster v2", about: "Added column", audience: "everybody", words: "Renamed", doc: safeDoc },
    });
    expect(s2.status).toBe(201);
    expect(s2.json).toMatchObject({ state: "live", release: 2 });

    // Trusted Alice tries to add a `script` source -> MUST still wait for admin approval!
    const sScript = await reqJson(hub, "POST", "/api/apps/pickup-roster/share", {
      token: alice.key,
      body: { name: "Pickup Roster", about: "With script", audience: "everybody", doc: makeLaundryAppDoc({ withScript: true }) },
    });
    expect(sScript.status).toBe(201);
    expect(sScript.json.state).toBe("waiting");
    expect(String(sScript.json.reason)).toContain("script");

    // Trusted Alice tries to add a `stdio` command -> MUST still wait for admin approval!
    const sStdio = await reqJson(hub, "POST", "/api/apps/pickup-roster/share", {
      token: alice.key,
      body: { name: "Pickup Roster", about: "With stdio", audience: "everybody", doc: makeLaundryAppDoc({ withStdio: true }) },
    });
    expect(sStdio.status).toBe(201);
    expect(sStdio.json.state).toBe("waiting");
    expect(String(sStdio.json.reason)).toContain("stdio");

    // Trusted Alice tries to add a new write connection -> MUST still wait for admin approval!
    const sWrite = await reqJson(hub, "POST", "/api/apps/pickup-roster/share", {
      token: alice.key,
      body: { name: "Pickup Roster", about: "With billing write", audience: "everybody", doc: makeLaundryAppDoc({ withWrite: true }) },
    });
    expect(sWrite.status).toBe(201);
    expect(sWrite.json.state).toBe("waiting");
    expect(String(sWrite.json.reason)).toContain("write");

    // Admin recalls ("must go") the entire app.
    const rec = await reqJson(hub, "POST", "/api/apps/pickup-roster/recall", {
      token: admin.key,
      body: { reason: "Replaced by new dispatch tool." },
    });
    expect(rec.status).toBe(200);

    // Non-admins can no longer read the recalled app or its releases; Bob sees recall tombstone in catalogue.
    expect((await reqJson(hub, "GET", "/api/apps/pickup-roster", { token: bob.key })).status).toBe(403);
    expect((await reqJson(hub, "GET", "/api/apps/pickup-roster/releases/1", { token: bob.key })).status).toBe(403);
    expect((await reqJson(hub, "GET", "/api/apps/pickup-roster/releases/latest", { token: editor.key })).status).toBe(403);

    const bobCat = await reqJson(hub, "GET", "/api/apps", { token: bob.key });
    expect((bobCat.json.items as { hubAppId: string }[]).some((i) => i.hubAppId === "pickup-roster")).toBe(false);
    expect(bobCat.json.recalls).toEqual([
      expect.objectContaining({ hubAppId: "pickup-roster", reason: "Replaced by new dispatch tool." }),
    ]);

    // Admin can still read it for audit.
    expect((await reqJson(hub, "GET", "/api/apps/pickup-roster", { token: admin.key })).status).toBe(200);
  });

  test("offboarding stops the user at once while keeping shared catalogue apps for admin takeover", async () => {
    const { hub } = makeHub();
    const admin = await createUser(hub, "admin@laundry.test", { name: "Admin", role: "admin" });
    const leaver = await createUser(hub, "leaver@laundry.test", { name: "Leaver", role: "editor" });
    const successor = await createUser(hub, "next@laundry.test", { name: "Successor", role: "editor" });

    // Leaver shares an app.
    const shared = await reqJson(hub, "POST", "/api/apps/share", {
      token: leaver.key,
      body: { hubAppId: "wash-queue", name: "Wash Queue", about: "Active loads", audience: "everybody", doc: makeLaundryAppDoc({ name: "Wash Queue" }) },
    });
    expect(shared.status).toBe(201);

    // Admin disables Leaver -> their key stops immediately.
    expect((await reqJson(hub, "POST", `/api/admin/users/${leaver.userId}/disable`, { token: admin.key })).status).toBe(200);
    expect((await reqJson(hub, "GET", "/api/apps", { token: leaver.key })).status).toBe(401);

    // Admin sees Leaver's shared catalogue apps and transfers ownership to Successor.
    const owned = await reqJson(hub, "GET", `/api/admin/users/${leaver.userId}/apps`, { token: admin.key });
    expect(owned.status).toBe(200);
    expect((owned.json.apps as { id: string }[]).map((a) => a.id)).toEqual(["wash-queue"]);

    // Even if Leaver's account is fully deleted, the shared catalogue app stays intact!
    expect((await reqJson(hub, "DELETE", `/api/admin/users/${leaver.userId}`, { token: admin.key })).status).toBe(200);
    expect((await reqJson(hub, "GET", "/api/apps/wash-queue", { token: successor.key })).status).toBe(200);

    // Admin transfers ownership to Successor (via /transfer and /takeover).
    const transfer = await reqJson(hub, "POST", "/api/apps/wash-queue/transfer", {
      token: admin.key,
      body: { newOwnerId: successor.userId },
    });
    expect(transfer.status).toBe(200);
    expect(transfer.json.app).toMatchObject({ ownerId: successor.userId, ownerName: "Successor" });

    // Admin can also take over an app directly via /takeover (defaults to caller) and see ownedApps in /api/admin/people.
    const takeover = await reqJson(hub, "POST", "/api/apps/wash-queue/takeover", { token: admin.key });
    expect(takeover.status).toBe(200);
    expect(takeover.json.app).toMatchObject({ ownerId: admin.userId });

    // App rollback creates fast-forward release restoring release 1.
    await reqJson(hub, "POST", "/api/apps/wash-queue/share", {
      token: admin.key,
      body: { name: "Wash Queue v2", about: "v2", audience: "everybody", doc: makeLaundryAppDoc({ name: "Wash Queue v2" }) },
    });
    const rb = await reqJson(hub, "POST", "/api/apps/wash-queue/rollback", {
      token: admin.key,
      body: { release: 1 },
    });
    expect(rb.status).toBe(200);
    expect(rb.json).toMatchObject({ ok: true, release: 3, rolledBackTo: 1 });

    // /api/admin/people includes ownedApps & apps, and /api/setup/candidates + PUT /api/setup work cleanly.
    const peopleRes = await reqJson(hub, "GET", "/api/admin/people", { token: admin.key });
    expect(peopleRes.status).toBe(200);
    const adminRow = (peopleRes.json.people as { userId: string; ownedApps: { hubAppId: string }[] }[]).find((p) => p.userId === admin.userId);
    expect(adminRow?.ownedApps.some((a) => a.hubAppId === "wash-queue")).toBe(true);

    // "wash-queue" was shared with audience "everybody", so it is already in Company Setup automatically (one truth).
    const curSetup = await reqJson(hub, "GET", "/api/setup", { token: admin.key });
    expect(curSetup.status).toBe(200);
    expect((curSetup.json.items as { id: string }[]).some((i) => i.id === "wash-queue")).toBe(true);

    // An opt-in app appears in /api/setup/candidates and can be added via PUT /api/setup cleanly.
    const optInShared = await reqJson(hub, "POST", "/api/apps/share", {
      token: admin.key,
      body: { hubAppId: "driver-board", name: "Driver Board", about: "Optional board", audience: "opt_in", doc: makeLaundryAppDoc({ name: "Driver Board" }) },
    });
    expect(optInShared.status).toBe(201);

    const cands = await reqJson(hub, "GET", "/api/setup/candidates", { token: admin.key });
    expect(cands.status).toBe(200);
    expect((cands.json.items as { id: string }[]).some((i) => i.id === "driver-board")).toBe(true);
    expect((cands.json.items as { id: string }[]).some((i) => i.id === "wash-queue")).toBe(false);

    const putSetup = await reqJson(hub, "PUT", "/api/setup", {
      token: admin.key,
      body: {
        baseRelease: curSetup.json.release,
        items: [
          { kind: "app", id: "wash-queue", label: "Wash Queue", who: "everybody", must: false, locked: [], data: { hubAppId: "wash-queue" } },
          { kind: "app", id: "driver-board", label: "Driver Board", who: "everybody", must: false, locked: [], data: { hubAppId: "driver-board" } },
        ],
        words: "Add driver board to setup",
      },
    });
    expect(putSetup.status).toBe(200);
    expect(putSetup.json).toMatchObject({ ok: true, itemCount: 2 });
  });

  test("everybody rule (one truth), sync-installs active user count, and company profile", async () => {
    const { hub } = makeHub();
    const admin = await createUser(hub, "admin@freshfold.test", { name: "Dana Ops", role: "admin" });
    const sam = await createUser(hub, "sam@freshfold.test", { name: "Sam Rivera", role: "person" });
    const maya = await createUser(hub, "maya@freshfold.test", { name: "Maya Patel", role: "person" });

    // 1. Naming the company flows into /api/company, /api/session, /api/me, and /api/setup.
    const putCo = await reqJson(hub, "PUT", "/api/company", {
      token: admin.key,
      body: { name: "FreshFold Laundry", icon: "🧺" },
    });
    expect(putCo.status).toBe(200);
    expect(putCo.json).toEqual({ name: "FreshFold Laundry", icon: "🧺", configured: true });
    expect((await reqJson(hub, "GET", "/api/session", { token: admin.key })).json.company).toEqual({
      name: "FreshFold Laundry",
      icon: "🧺",
      configured: true,
    });
    expect((await reqJson(hub, "GET", "/api/me", { token: sam.key })).json).toMatchObject({
      companyName: "FreshFold Laundry",
      companyIcon: "🧺",
    });

    // 2. Sharing an app with "everybody" puts it in Company Setup automatically; "opt_in" does not.
    const shareAll = await reqJson(hub, "POST", "/api/apps/share", {
      token: admin.key,
      body: { hubAppId: "orders-desk", name: "Orders Desk", about: "All orders", audience: "everybody", doc: makeLaundryAppDoc({ name: "Orders Desk" }) },
    });
    expect(shareAll.status).toBe(201);
    const shareOpt = await reqJson(hub, "POST", "/api/apps/share", {
      token: admin.key,
      body: { hubAppId: "driver-extra", name: "Driver Extra", about: "Optional", audience: "opt_in", doc: makeLaundryAppDoc({ name: "Driver Extra" }) },
    });
    expect(shareOpt.status).toBe(201);

    const setup = await reqJson(hub, "GET", "/api/setup", { token: sam.key });
    expect(setup.status).toBe(200);
    expect(setup.json.companyName).toBe("FreshFold Laundry");
    expect((setup.json.items as { id: string }[]).map((i) => i.id)).toEqual(["orders-desk"]);

    // 3. Employee sharing an "everybody" app waits for approval; upon approval it joins Company Setup automatically.
    const mayaShare = await reqJson(hub, "POST", "/api/apps/share", {
      token: maya.key,
      body: { hubAppId: "late-rush", name: "Late Rush", about: "Rush view", audience: "everybody", doc: makeLaundryAppDoc({ name: "Late Rush" }) },
    });
    expect(mayaShare.status).toBe(201);
    expect(mayaShare.json.state).toBe("waiting");
    // Not in setup while waiting.
    expect(((await reqJson(hub, "GET", "/api/setup", { token: sam.key })).json.items as { id: string }[]).map((i) => i.id)).toEqual(["orders-desk"]);

    const approvals = await reqJson(hub, "GET", "/api/approvals", { token: admin.key });
    const aprId = (approvals.json.items as { id: string }[])[0]!.id;
    const decided = await reqJson(hub, "POST", `/api/approvals/${aprId}/decide`, {
      token: admin.key,
      body: { approve: true, word: "Looks great" },
    });
    expect(decided.status).toBe(200);
    const setupAfterApprove = await reqJson(hub, "GET", "/api/setup", { token: sam.key });
    expect((setupAfterApprove.json.items as { id: string }[]).map((i) => i.id).sort()).toEqual(["late-rush", "orders-desk"]);

    // 4. Computers report installed apps at sync -> Hub installCount is accurate and ETag invalidates.
    const cat0 = await reqJson(hub, "GET", "/api/apps", { token: admin.key });
    const etag0 = cat0.headers.get("etag")!;
    expect((cat0.json.items as { hubAppId: string; installCount: number }[]).find((a) => a.hubAppId === "orders-desk")?.installCount).toBe(0);

    expect(
      (await reqJson(hub, "POST", "/api/apps/sync-installs", {
        token: sam.key,
        body: { installed: [{ hubAppId: "orders-desk", release: 1 }] },
      })).status,
    ).toBe(200);
    expect(
      (await reqJson(hub, "POST", "/api/apps/sync-installs", {
        token: maya.key,
        body: { installed: [{ hubAppId: "orders-desk", release: 1 }] },
      })).status,
    ).toBe(200);

    const cat2 = await reqJson(hub, "GET", "/api/apps", { token: admin.key, headers: { "if-none-match": etag0 } });
    expect(cat2.status).toBe(200); // ETag invalidated when installs changed!
    expect((cat2.json.items as { hubAppId: string; installCount: number }[]).find((a) => a.hubAppId === "orders-desk")?.installCount).toBe(2);

    // When Sam uninstalls it and syncs again, count drops to 1.
    expect(
      (await reqJson(hub, "POST", "/api/apps/sync-installs", {
        token: sam.key,
        body: { installed: [] },
      })).status,
    ).toBe(200);
    const cat1 = await reqJson(hub, "GET", "/api/apps", { token: admin.key });
    expect((cat1.json.items as { hubAppId: string; installCount: number }[]).find((a) => a.hubAppId === "orders-desk")?.installCount).toBe(1);
  });
});

describe("20 people asking at once (HTTP + ETag, no git on their computers)", () => {
  test("serves 20 concurrent readers with ETag 304 caching and immediate invalidation on new release", async () => {
    const { hub } = makeHub();
    const editor = await createUser(hub, "editor@laundry.test", { name: "Editor", role: "editor" });

    // Create 20 people.
    const people = await Promise.all(
      Array.from({ length: 20 }, (_, i) => createUser(hub, `staff${i + 1}@laundry.test`, { name: `Staff ${i + 1}`, role: "person" })),
    );

    const rel1 = await reqJson(hub, "POST", "/api/apps/share", {
      token: editor.key,
      body: {
        hubAppId: "daily-dispatch",
        name: "Daily Dispatch",
        about: "Orders and drivers",
        audience: "everybody",
        words: "Initial release",
        doc: makeLaundryAppDoc({ name: "Daily Dispatch", withCode: true }),
      },
    });
    expect(rel1.status).toBe(201);

    // 1. All 20 people ask for catalogue + latest release + release 1 simultaneously (cold -> 200).
    const firstRound = await Promise.all(
      people.map(async (p) => {
        const [catRes, latestRes, pinnedRes] = await Promise.all([
          hub.fetch(new Request("http://hub.test/api/apps", { headers: { authorization: `Bearer ${p.key}` } })),
          hub.fetch(new Request("http://hub.test/api/apps/daily-dispatch/releases/latest", { headers: { authorization: `Bearer ${p.key}` } })),
          hub.fetch(new Request("http://hub.test/api/apps/daily-dispatch/releases/1", { headers: { authorization: `Bearer ${p.key}` } })),
        ]);
        return {
          catStatus: catRes.status,
          catEtag: catRes.headers.get("etag"),
          latestStatus: latestRes.status,
          latestEtag: latestRes.headers.get("etag"),
          latestBody: (await latestRes.json()) as { release: number; doc: AppDoc },
          pinnedStatus: pinnedRes.status,
          pinnedEtag: pinnedRes.headers.get("etag"),
          pinnedCache: pinnedRes.headers.get("cache-control"),
        };
      }),
    );

    for (const r of firstRound) {
      expect(r.catStatus).toBe(200);
      expect(r.catEtag).toBeTruthy();
      expect(r.latestStatus).toBe(200);
      expect(r.latestEtag).toBeTruthy();
      expect(r.latestBody.release).toBe(1);
      expect(r.pinnedStatus).toBe(200);
      expect(r.pinnedCache).toContain("immutable");
    }

    // 2. All 20 people re-ask simultaneously with `If-None-Match` -> all 20 get 304 Not Modified!
    const secondRound = await Promise.all(
      people.map(async (p, idx) => {
        const prev = firstRound[idx]!;
        const [catRes, latestRes, pinnedRes] = await Promise.all([
          hub.fetch(new Request("http://hub.test/api/apps", { headers: { authorization: `Bearer ${p.key}`, "if-none-match": prev.catEtag! } })),
          hub.fetch(
            new Request("http://hub.test/api/apps/daily-dispatch/releases/latest", {
              headers: { authorization: `Bearer ${p.key}`, "if-none-match": prev.latestEtag! },
            }),
          ),
          hub.fetch(
            new Request("http://hub.test/api/apps/daily-dispatch/releases/1", {
              headers: { authorization: `Bearer ${p.key}`, "if-none-match": prev.pinnedEtag! },
            }),
          ),
        ]);
        return { cat: catRes.status, latest: latestRes.status, pinned: pinnedRes.status };
      }),
    );

    for (const r of secondRound) {
      expect(r.cat).toBe(304);
      expect(r.latest).toBe(304);
      expect(r.pinned).toBe(304);
    }

    // 3. Editor publishes release 2 -> all 20 re-ask with old ETag -> get 200 with release 2 (while r1 stays 304!).
    const rel2 = await reqJson(hub, "POST", "/api/apps/daily-dispatch/share", {
      token: editor.key,
      body: {
        name: "Daily Dispatch v2",
        about: "Orders and drivers v2",
        audience: "everybody",
        words: "Added priority view",
        doc: makeLaundryAppDoc({ name: "Daily Dispatch v2", withCode: true }),
      },
    });
    expect(rel2.status).toBe(201);

    const thirdRound = await Promise.all(
      people.map(async (p, idx) => {
        const prev = firstRound[idx]!;
        const [latestRes, pinnedRes] = await Promise.all([
          hub.fetch(
            new Request("http://hub.test/api/apps/daily-dispatch/releases/latest", {
              headers: { authorization: `Bearer ${p.key}`, "if-none-match": prev.latestEtag! },
            }),
          ),
          hub.fetch(
            new Request("http://hub.test/api/apps/daily-dispatch/releases/1", {
              headers: { authorization: `Bearer ${p.key}`, "if-none-match": prev.pinnedEtag! },
            }),
          ),
        ]);
        return {
          latestStatus: latestRes.status,
          latestRelease: ((await latestRes.json()) as { release: number }).release,
          pinnedStatus: pinnedRes.status,
        };
      }),
    );

    for (const r of thirdRound) {
      expect(r.latestStatus).toBe(200);
      expect(r.latestRelease).toBe(2);
      expect(r.pinnedStatus).toBe(304);
    }
  });
});
