import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppDoc,
  type AppId,
  type AppOrigin,
  applyStudioEdit,
  canonicalJson,
  createBlankApp,
  deterministicId,
  hashAppDoc,
  newId,
  sha256Hex,
  staticCheckApp,
  type StudioEdit,
  type ThreadId,
} from "@helm/protocol";
import { HelmCore } from "../core";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "../db/schema";
import { APP_INLINE_DOC_BYTES, baseVersionId } from "../repositories/apps";
import { migrateLegacyStudioData } from "../repositories/studio-migrate";
import { syncPair, testClock } from "./helpers";

const openCores: HelmCore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const c of openCores.splice(0)) c.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function mkTempDir(prefix = "helm-apps-store-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function editDoc(doc: AppDoc, ops: StudioEdit["ops"]): AppDoc {
  const res = applyStudioEdit(doc, { baseRevision: doc.revision, ops });
  if (!res.ok) throw new Error(`editDoc failed: ${res.message}`);
  return res.doc;
}

function makeSampleApp(id: AppId, name = "Orders"): AppDoc {
  const blank = createBlankApp({ id, name });
  return editDoc(blank, [
    {
      op: "addComponent",
      pageId: blank.homePageId,
      componentId: "cmp_title1",
      component: {
        type: "widget",
        kind: "markdown",
        label: "Header",
        text: `# ${name}`,
      },
    },
    {
      op: "upsertQuery",
      queryId: "qry_orders",
      query: {
        pageId: blank.homePageId,
        kind: "list",
        connection: "erp",
        resource: "sales_order",
        fields: ["number", "status", "owner", "priority"],
        pageSize: 50,
      },
    },
    {
      op: "addComponent",
      pageId: blank.homePageId,
      componentId: "cmp_list1",
      component: {
        type: "table",
        title: "Open orders",
        query: "qry_orders",
        columns: [
          { id: "col_num1", field: "number", label: "Order #" },
          { id: "col_status", field: "status", label: "Status" },
        ],
      },
    },
  ]);
}

function makeBigApp(id: AppId, tag: string): AppDoc {
  const blank = createBlankApp({ id, name: `Big App ${tag}` });
  const chunk = `${tag} — Orders summary paragraph. `.repeat(100).slice(0, 3500);
  const ops: StudioEdit["ops"] = [];
  for (let i = 1; i <= 6; i++) {
    ops.push({
      op: "addComponent",
      pageId: blank.homePageId,
      componentId: `cmp_blk0${i}`,
      component: {
        type: "widget",
        kind: "markdown",
        label: `Section ${i}`,
        text: `# Section ${i}\n${chunk}`,
      },
    });
  }
  const doc = editDoc(blank, ops);
  expect(Buffer.byteLength(JSON.stringify(doc), "utf8")).toBeGreaterThan(APP_INLINE_DOC_BYTES);
  return doc;
}

describe("Migration 23 & repositories", () => {
  test("upgrades cleanly from schema v21 to v23 and supports CRUD on all four tables", () => {
    const dir = mkTempDir();
    const dbPath = join(dir, "helm.db");

    // Seed an older v21 database using migrations <= 21.
    const raw = new Database(dbPath);
    for (const m of MIGRATIONS) {
      if (m.version > 21) break;
      raw.exec(m.sql);
      raw.exec(`PRAGMA user_version = ${m.version}`);
    }
    raw.close();

    const core = new HelmCore({ path: dbPath });
    openCores.push(core);
    expect(core.db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(LATEST_SCHEMA_VERSION);

    // Apps CRUD
    const appId = "app_ORDERS01" as AppId;
    const doc = makeSampleApp(appId);
    const created = core.apps.create({ doc, words: "Created Orders" });
    expect(created.app.id).toBe(appId);
    expect(created.app.name).toBe("Orders");
    expect(created.app.headVersionId).toBe(created.version.id);
    expect(core.apps.getDoc(appId)?.name).toBe("Orders");
    expect(core.apps.list().map((a) => a.id)).toEqual([appId]);

    // Slot bindings & news banner
    core.apps.setSlotBinding(appId, "erp", "con_erp_main");
    core.apps.setNews(appId, { release: 2, words: "Added Priority column", at: "2026-12-20T10:00:00.000Z" });
    const updated = core.apps.require(appId);
    expect(updated.slotBindings).toEqual({ erp: "con_erp_main" });
    expect(updated.news?.release).toBe(2);

    // Conflict answers CRUD
    const ans = core.conflictAnswers.put({
      itemKind: "app",
      itemId: appId,
      field: "component:cmp_title1:text",
      theirsHash: "abc123",
      answer: "mine",
    });
    expect(core.conflictAnswers.get("app", appId, "component:cmp_title1:text", "abc123")).toMatchObject({
      answer: "mine",
      theirsHash: "abc123",
    });
    expect(core.conflictAnswers.list({ itemKind: "app", itemId: appId })).toHaveLength(1);
    expect(ans.at).toBeTruthy();

    // Company setup items CRUD
    const item = core.setupItems.upsert({
      kind: "skill",
      itemId: "skl_triage",
      base: { name: "Triage", body: "Sort incoming tickets" },
      release: 3,
      state: "on",
    });
    expect(item.id).toBe("skill:skl_triage");
    expect(core.setupItems.get("skill", "skl_triage")?.release).toBe(3);
    core.setupItems.markRemovedUpstream("skill", "skl_triage", 4);
    expect(core.setupItems.get("skill", "skl_triage")?.state).toBe("removed_upstream");

    // Soft-delete app
    expect(core.apps.delete(appId)).toBe(true);
    expect(core.apps.get(appId)).toBeUndefined();
    expect(core.apps.get(appId, { includeDeleted: true })?.deletedAt).toBeTruthy();
  });

  test("stores large documents (>16 KB) compressed inline in doc_json so they sync without separate blob files, and rejects oversized docs in plain words", () => {
    const dir = mkTempDir();
    const core = new HelmCore({ path: join(dir, "helm.db") });
    openCores.push(core);

    const appId = "app_BIGDOC01" as AppId;
    const doc = makeBigApp(appId, "v1");

    const { version } = core.apps.create({ doc });
    const rawRow = core.db.get<{ doc_hash: string; doc_json: string | null }>(
      "SELECT doc_hash, doc_json FROM app_versions WHERE id = ?",
      version.id,
    );
    expect(rawRow?.doc_json?.startsWith("gz+b64:")).toBe(true);
    expect(Buffer.byteLength(rawRow!.doc_json!, "utf8")).toBeLessThan(Buffer.byteLength(JSON.stringify(doc), "utf8"));
    expect(existsSync(join(dir, "app-blobs"))).toBe(false);

    // Transparently reads back the full doc.
    const loaded = core.apps.getDoc(appId);
    expect(loaded?.components.cmp_blk06).toMatchObject({ label: "Section 6" });

    // Syncing op_log to a second computer transfers the full large doc cleanly.
    const podB = new HelmCore({ podId: newId("pod") });
    openCores.push(podB);
    syncPair(core, podB);
    expect(podB.apps.getDoc(appId)?.components.cmp_blk06).toMatchObject({ label: "Section 6" });

    // Hard limit rejects oversized apps in plain words.
    const hugeAppId = "app_HUGEDOC1" as AppId;
    const blank = createBlankApp({ id: hugeAppId, name: "Huge App" });
    const hugeOps: StudioEdit["ops"] = [];
    for (let i = 1; i <= 6; i++) {
      hugeOps.push({
        op: "addComponent",
        pageId: blank.homePageId,
        componentId: `cmp_huge0${i}`,
        component: { type: "code", title: `Code ${i}`, html: "x".repeat(190_000), fallback: "big" },
      });
    }
    const hugeDoc = editDoc(blank, hugeOps);
    expect(() => core.apps.create({ doc: hugeDoc })).toThrow(/too large to save and sync/i);
  });
});

describe("Undo, goBack, and pruning", () => {
  test("undo and goBack commit forward versions without destroying history", () => {
    const time = testClock("2026-12-20T09:00:00.000Z");
    const core = new HelmCore({ clock: time.clock });
    openCores.push(core);

    const appId = "app_HIST01" as AppId;
    const v1Doc = makeSampleApp(appId, "Orders v1");
    const v1 = core.apps.create({ doc: v1Doc, words: "Initial" });

    time.advance(10_000);
    const v2Doc = editDoc(v1.doc, [{ op: "setApp", name: "Orders v2" }]);
    const v2 = core.apps.commitVersion({ appId, doc: v2Doc, by: "me", words: "Renamed to v2" });

    time.advance(10_000);
    const v3Doc = editDoc(v2.doc, [{ op: "setApp", name: "Orders v3" }]);
    const v3 = core.apps.commitVersion({ appId, doc: v3Doc, by: "me", words: "Renamed to v3" });

    // Undo v3 -> forward version with v2 content
    time.advance(10_000);
    const undone = core.apps.undo(appId);
    expect(undone.doc.name).toBe("Orders v2");
    expect(undone.version.parentId).toBe(v3.version.id);
    expect(core.apps.getDoc(appId)?.name).toBe("Orders v2");

    // Go back directly to v1 -> forward version with v1 content
    time.advance(10_000);
    const restored = core.apps.goBack(appId, v1.version.id);
    expect(restored.doc.name).toBe("Orders v1");
    expect(restored.version.parentId).toBe(undone.version.id);
    expect(core.apps.listVersions(appId)).toHaveLength(5);
  });

  test("pruneVersions keeps newest N plus always keeps base snapshots, head, and published", () => {
    const dir = mkTempDir();
    const time = testClock("2026-12-20T09:00:00.000Z");
    const core = new HelmCore({ path: join(dir, "helm.db"), clock: time.clock });
    openCores.push(core);

    const appId = "app_PRUNE01" as AppId;
    const baseDoc = makeBigApp(appId, "Company Base");
    const origin: AppOrigin = { hubAppId: "hub_orders", release: 1, baseHash: hashAppDoc(baseDoc) };

    const first = core.apps.create({ doc: baseDoc, origin, publish: true, words: "Installed" });
    const baseVer = core.apps.putBaseSnapshot(appId, origin, baseDoc, "Company release 1");

    // Create 12 versions with >16 KB docs.
    let prevDoc = first.doc;
    for (let i = 1; i <= 12; i++) {
      time.advance(1_000);
      prevDoc = editDoc(prevDoc, [{ op: "setApp", name: `Big App rev ${i}` }]);
      core.apps.commitVersion({ appId, doc: prevDoc, by: "me", words: `Edit ${i}`, skipPrune: true });
    }

    // Prune keeping only newest 5 non-base versions.
    const { pruned } = core.apps.pruneVersions(appId, 5);
    expect(pruned).toBe(7); // 13 total non-base -> keep 5 newest + published (first) = 6 kept, 7 pruned

    // Base snapshot, published version, and head must all survive.
    expect(core.apps.getVersion(baseVer.id)).toBeDefined();
    expect(core.apps.getVersion(first.version.id)).toBeDefined();
    expect(core.apps.getDoc(appId)?.name).toBe("Big App rev 12");
  });
});

describe("Two-tip sync merging", () => {
  test("two pods editing offline converge deterministically without losing either edit", () => {
    const time = testClock("2026-12-20T09:00:00.000Z");
    const podA = new HelmCore({ podId: newId("pod"), clock: time.clock });
    const podB = new HelmCore({ podId: newId("pod"), clock: time.clock });
    openCores.push(podA, podB);

    const appId = "app_SYNC01" as AppId;
    const initial = makeSampleApp(appId, "Orders");
    podA.apps.create({ doc: initial, words: "Created Orders" });
    syncPair(podA, podB);

    // Offline divergence: Pod A adds a badge widget, Pod B renames the app and adds a column.
    time.advance(5_000);
    const curA = podA.apps.getDoc(appId)!;
    const docA = editDoc(curA, [
      {
        op: "addComponent",
        pageId: curA.homePageId,
        componentId: "cmp_badge1",
        component: { type: "widget", kind: "badge", label: "State", text: "Active", tone: "success" },
      },
    ]);
    podA.apps.commitVersion({ appId, doc: docA, by: "me", words: "Added Active badge" });

    time.advance(5_000);
    const curB = podB.apps.getDoc(appId)!;
    const docB = editDoc(curB, [
      { op: "setApp", name: "Orders Tracker" },
      {
        op: "updateComponent",
        componentId: "cmp_list1",
        component: {
          type: "table",
          title: "Open orders",
          query: "qry_orders",
          columns: [
            { id: "col_num1", field: "number", label: "Order #" },
            { id: "col_status", field: "status", label: "Status" },
            { id: "col_owner", field: "owner", label: "Owner" },
          ],
        },
      },
    ]);
    podB.apps.commitVersion({ appId, doc: docB, by: "me", words: "Renamed app & added Owner column" });

    // Sync both ways (twice to propagate the newly created merge version).
    syncPair(podA, podB);
    syncPair(podA, podB);

    const finalA = podA.apps.getDoc(appId)!;
    const finalB = podB.apps.getDoc(appId)!;
    expect(hashAppDoc(finalA)).toBe(hashAppDoc(finalB));
    expect(podA.apps.require(appId).headVersionId).toBe(podB.apps.require(appId).headVersionId);
    expect(podA.apps.activeTips(appId)).toHaveLength(1);
    expect(finalA.name).toBe("Orders Tracker");
    expect(finalA.components.cmp_badge1).toBeDefined();
    expect(finalA.components.cmp_list1?.type === "table" && finalA.components.cmp_list1.columns.map((c) => c.field)).toEqual([
      "number",
      "status",
      "owner",
    ]);
    expect(staticCheckApp(finalA).ok).toBe(true);
  });

  test("aligns older origin to newer company release when two pods diverge across an update", () => {
    const time = testClock("2026-12-20T09:00:00.000Z");
    const podA = new HelmCore({ podId: newId("pod"), clock: time.clock });
    const podB = new HelmCore({ podId: newId("pod"), clock: time.clock });
    openCores.push(podA, podB);

    const appId = "app_ORIG01" as AppId;
    const rel1Doc = makeSampleApp(appId, "Orders");
    const origin1: AppOrigin = { hubAppId: "hub_orders", release: 1, baseHash: hashAppDoc(rel1Doc) };
    podA.apps.create({ doc: rel1Doc, origin: origin1, words: "Installed release 1" });
    podA.apps.putBaseSnapshot(appId, origin1, rel1Doc);
    syncPair(podA, podB);

    // Company publishes release 2 (adds a Priority column); Pod A takes the update while offline from Pod B.
    const rel2Doc = editDoc(rel1Doc, [
      {
        op: "updateComponent",
        componentId: "cmp_list1",
        component: {
          type: "table",
          title: "Open orders",
          query: "qry_orders",
          columns: [
            { id: "col_num1", field: "number", label: "Order #" },
            { id: "col_status", field: "status", label: "Status" },
            { id: "col_prio1", field: "priority", label: "Priority" },
          ],
        },
      },
    ]);
    const origin2: AppOrigin = { hubAppId: "hub_orders", release: 2, baseHash: hashAppDoc(rel2Doc) };
    time.advance(5_000);
    podA.apps.putBaseSnapshot(appId, origin2, rel2Doc);
    podA.apps.commitVersion({ appId, doc: rel2Doc, by: "company", origin: origin2, words: "Updated to release 2" });

    // Meanwhile Pod B edits the heading while still on release 1.
    time.advance(5_000);
    const docB = editDoc(podB.apps.getDoc(appId)!, [
      {
        op: "updateComponent",
        componentId: "cmp_title1",
        component: { type: "widget", kind: "markdown", label: "Header", text: "# Team Orders" },
      },
    ]);
    podB.apps.commitVersion({ appId, doc: docB, by: "me", words: "Customized title" });

    // Sync -> older origin (rel 1) aligns to rel 2, keeping both Priority column and Team Orders heading.
    syncPair(podA, podB);
    syncPair(podA, podB);

    expect(podA.apps.require(appId).origin?.release).toBe(2);
    expect(podB.apps.require(appId).origin?.release).toBe(2);
    const finalA = podA.apps.getDoc(appId)!;
    const finalB = podB.apps.getDoc(appId)!;
    expect(hashAppDoc(finalA)).toBe(hashAppDoc(finalB));
    expect(finalA.components.cmp_title1).toMatchObject({ text: "# Team Orders" });
    expect(finalA.components.cmp_list1?.type === "table" && finalA.components.cmp_list1.columns.map((c) => c.field)).toContain("priority");
    expect(staticCheckApp(finalA).ok).toBe(true);
    expect(podA.apps.getVersion(baseVersionId(appId, "hub_orders", 2))).toBeDefined();
  });

  test("reconcileTips respects synced remembered conflict answers", () => {
    const time = testClock("2026-12-20T09:00:00.000Z");
    const podA = new HelmCore({ podId: newId("pod"), clock: time.clock });
    const podB = new HelmCore({ podId: newId("pod"), clock: time.clock });
    openCores.push(podA, podB);

    const appId = "app_ANS01" as AppId;
    podA.apps.create({ doc: makeSampleApp(appId, "Orders"), words: "Created" });
    syncPair(podA, podB);

    // Both pods rename the app differently while offline -> conflict on `name`.
    time.advance(1_000);
    podA.apps.commitVersion({ appId, doc: editDoc(podA.apps.getDoc(appId)!, [{ op: "setApp", name: "Orders A" }]), by: "me", words: "Rename A" });
    time.advance(1_000);
    podB.apps.commitVersion({ appId, doc: editDoc(podB.apps.getDoc(appId)!, [{ op: "setApp", name: "Orders B" }]), by: "me", words: "Rename B" });

    // Record a remembered answer for `name` before syncing.
    const tipAId = podA.apps.require(appId).headVersionId!;
    const tipBId = podB.apps.require(appId).headVersionId!;
    // In reconcileTips, tips are sorted by id: smaller id is `mine`, larger is `theirs`.
    const theirsName = tipAId <= tipBId ? "Orders B" : "Orders A";
    const expectedWinner = tipAId <= tipBId ? "Orders A" : "Orders B";
    podA.conflictAnswers.put({
      itemKind: "app",
      itemId: appId,
      field: "name",
      theirsHash: sha256Hex(canonicalJson(theirsName)),
      answer: "mine",
    });

    syncPair(podA, podB);
    syncPair(podA, podB);

    expect(podA.apps.require(appId).conflicts).toEqual([]);
    expect(podB.apps.require(appId).conflicts).toEqual([]);
    expect(podA.apps.getDoc(appId)?.name).toBe(expectedWinner);
    expect(podB.apps.getDoc(appId)?.name).toBe(expectedWinner);
  });
});

describe("One-time Studio data migration", () => {
  test("imports legacy studio/ folder + revisions + studio.mesh.* settings and keeps old files in studio-before-apps/", () => {
    const dir = mkTempDir("helm-studio-mig-");
    const appId = "app_LEGACY01" as AppId;
    const meshOnlyId = "app_MESHONLY" as AppId;

    // Build a made-up legacy `<dataDir>/studio/apps/<appId>/` folder with old `type: "text"` & `type: "link"` components.
    const appDir = join(dir, "studio", "apps", appId);
    const revDir = join(appDir, "revisions");
    mkdirSync(revDir, { recursive: true });

    const rev1 = {
      schemaVersion: 1,
      id: appId,
      name: "Legacy Board",
      description: "Old studio app",
      revision: 1,
      homePageId: "pg_home",
      pages: { pg_home: { name: "Home", components: ["cmp_txt1", "cmp_lnk1"] } },
      components: {
        cmp_txt1: { type: "text", text: "Welcome!" },
        cmp_lnk1: { type: "link", label: "Open docs", link: { kind: "site", siteId: "docs" } },
      },
      queries: {},
      definitions: {},
    };
    const rev2 = {
      ...rev1,
      name: "Legacy Board v2",
      revision: 2,
      pages: { pg_home: { name: "Home", components: ["cmp_txt1", "cmp_lnk1", "cmp_img1"] } },
      components: {
        ...rev1.components,
        cmp_img1: { type: "widget", kind: "image", label: "Logo", src: "https://example.com/pic.png" },
      },
    };
    writeFileSync(join(revDir, "1.json"), JSON.stringify(rev1, null, 2));
    writeFileSync(join(revDir, "2.json"), JSON.stringify(rev2, null, 2));
    writeFileSync(
      join(appDir, "record.json"),
      JSON.stringify(
        {
          version: 1,
          id: appId,
          createdAt: "2026-10-01T10:00:00.000Z",
          updatedAt: "2026-10-02T12:00:00.000Z",
          draft: rev2,
          published: rev1,
          publishedAt: "2026-10-01T11:00:00.000Z",
          history: [
            { revision: 1, kind: "create", at: "2026-10-01T10:00:00.000Z", summary: "Created Legacy Board" },
            { revision: 2, kind: "save", at: "2026-10-02T12:00:00.000Z", summary: "Added logo" },
          ],
          turns: [
            { id: "turn_1", at: "2026-10-02T12:00:00.000Z", prompt: "Add logo", reply: "Done", revisionAfter: 2 },
          ],
        },
        null,
        2,
      ),
    );

    const core = new HelmCore({ path: join(dir, "helm.db") });
    openCores.push(core);

    // Also plant a mesh-only legacy app in SQLite settings (`studio.mesh.<id>`).
    core.settings.set(`studio.mesh.${meshOnlyId}`, {
      kind: "app",
      appId: meshOnlyId,
      updatedAt: "2026-10-03T08:00:00.000Z",
      summary: { id: meshOnlyId, name: "Mesh Synced", createdAt: "2026-10-03T08:00:00.000Z", publishedAt: null },
      draft: {
        schemaVersion: 1,
        id: meshOnlyId,
        name: "Mesh Synced",
        revision: 1,
        homePageId: "pg_home",
        pages: { pg_home: { name: "Home", components: [] } },
        components: {},
        queries: {},
        definitions: {},
      },
      published: null,
    });

    const res = migrateLegacyStudioData(core, dir);
    expect(res.alreadyDone).toBe(false);
    expect(res.errors).toEqual([]);
    expect(res.migratedAppIds).toEqual([appId, meshOnlyId]);

    // Old files stay intact under studio-before-apps/ (original studio/ moved there, nothing deleted).
    expect(existsSync(join(dir, "studio"))).toBe(false);
    expect(existsSync(join(dir, "studio-before-apps", "apps", appId, "record.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "studio-before-apps", "apps", appId, "record.json"), "utf8")).id).toBe(appId);

    // Converted doc passes static check with legacy doubles converted losslessly.
    const doc = core.apps.getDoc(appId)!;
    expect(doc.name).toBe("Legacy Board v2");
    expect(doc.components.cmp_txt1).toMatchObject({ type: "widget", kind: "markdown", text: "Welcome!" });
    expect(doc.components.cmp_lnk1).toMatchObject({ type: "widget", kind: "button", label: "Open docs" });
    expect(doc.components.cmp_img1).toMatchObject({ type: "media", kind: "photo", src: "https://example.com/pic.png", label: "Logo" });
    expect(staticCheckApp(doc).ok).toBe(true);

    // Published version & history preserved.
    expect(core.apps.getPublishedDoc(appId)?.name).toBe("Legacy Board");
    const versions = core.apps.listVersions(appId);
    expect(versions).toHaveLength(2);
    expect(versions.map((v) => v.words)).toEqual(["Added logo", "Created Legacy Board"]);

    // Legacy Ask turns migrated into the app page's canonical chat thread.
    const pageThreadId = deterministicId("thread", `app:${appId}:page:pg_home`) as ThreadId;
    const transcript = core.threads.transcript(pageThreadId);
    expect(transcript.map((m) => m.content)).toEqual(["Add logo", "Done"]);

    // Mesh-only app also imported.
    expect(core.apps.getDoc(meshOnlyId)?.name).toBe("Mesh Synced");

    // Idempotent second run.
    const second = migrateLegacyStudioData(core, dir);
    expect(second.alreadyDone).toBe(true);
    expect(core.apps.list()).toHaveLength(2);
  });
});
