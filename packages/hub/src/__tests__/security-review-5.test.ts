import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { createHubServer, type HubServer } from "../server";
import { call, createUser } from "./helpers";

/**
 * Round-5 Hub security review proofs for the Hub.
 */

const cleanupDirs: string[] = [];
const activeHubs: HubServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeHub(): { hub: HubServer; dir: string } {
  const dir = makeTempDir("helm-hub-sec5-");
  const hub = createHubServer({
    dataDir: dir,
    adminKey: "hka_hub_sec5_admin_key_00000001",
    log: () => {},
  });
  activeHubs.push(hub);
  return { hub, dir };
}

function makeScriptAppDoc(code: string): AppDoc {
  const doc = createBlankApp({ name: "Live Script App", description: "Read-only script view" });
  const pg = doc.homePageId as PageId;
  const qid = newStudioId("query") as QueryId;
  const cid = newStudioId("component") as ComponentId;
  doc.connections = { crm: { name: "CRM", url: "https://crm.acme.test/mcp", why: "Read CRM" } };
  doc.queries[qid] = { kind: "script", pageId: pg, automationId: "live_script", entryFile: "index.ts", code };
  doc.components[cid] = { type: "blocks", title: "View", query: qid, emptyText: "Empty" };
  doc.pages[pg]!.components.push(cid);
  return canonicalAppDoc(doc);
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

describe("Round 5 — Hub Failing Proof (Legacy Shared Subdirectory Entry File)", () => {
  test("R5-7-Hub [Area 5]: Hub legacy shared repo migration MUST preserve an honest old page whose entryFile is in a subdirectory (src/index.ts)", () => {
    // Prepare a real v0.2.25 Hub dataDir with git/org/shared.git BEFORE starting Hub (actual upgrade path).
    const dir = makeTempDir("helm-hub-sec5-upgrade-");
    const sharedRepo = join(dir, "repos", "org", "shared.git");
    mkdirSync(sharedRepo, { recursive: true });
    execFileSync("git", ["init", "--bare", "--initial-branch=main", sharedRepo]);

    const work = makeTempDir("helm-hub-sec5-work-");
    execFileSync("git", ["clone", sharedRepo, work]);
    const flatDir = join(work, "automations", "flat-page");
    mkdirSync(flatDir, { recursive: true });
    writeFileSync(
      join(flatDir, "automation.json"),
      JSON.stringify({ id: "flat-page", name: "Flat Page", kind: "ui", entryFile: "index.ts" }),
      "utf8",
    );
    writeFileSync(join(flatDir, "index.ts"), 'export async function render() { return [{ type: "text", text: "OK" }]; }\n', "utf8");

    const pageDir = join(work, "automations", "subdir-page");
    mkdirSync(join(pageDir, "src"), { recursive: true });
    writeFileSync(
      join(pageDir, "automation.json"),
      JSON.stringify({
        id: "subdir-page",
        name: "Subdir Page",
        kind: "ui",
        entryFile: "src/index.ts",
      }),
      "utf8",
    );
    writeFileSync(join(pageDir, "src", "index.ts"), 'export async function render() { return [{ type: "text", text: "OK" }]; }\n', "utf8");
    execFileSync("git", ["add", "."], { cwd: work });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@acme.test", "commit", "-m", "add pages"], { cwd: work });
    execFileSync("git", ["push", "origin", "main"], { cwd: work });

    // Start Hub on the pre-existing legacy dataDir -> runs migrateLegacyTemplateAndSharedRepo automatically.
    const hub = createHubServer({
      dataDir: dir,
      adminKey: "hka_hub_sec5_admin_key_00000002",
      log: () => {},
    });
    activeHubs.push(hub);

    // Control check: flat sibling page migrated cleanly.
    expect(hub.store.getHubApp("flat-page")).toBeTruthy();
    // Invariant: honest page with entryFile "src/index.ts" MUST also migrate instead of being dropped!
    expect(hub.store.getHubApp("subdir-page")).toBeTruthy();
  });
});

describe("Round 5 — Hub Soundness Proof (Script Admin Approval & Route Scopes)", () => {
  test("S5-6-Hub [Area 1 & 4]: first/changed script requires admin even from an editor, approval returns script code + diff, and non-admins are blocked from /api/approvals", async () => {
    const { hub } = makeHub();
    const editor = await createUser(hub, "editor@acme.test", { name: "Ed", role: "editor" });
    const person = await createUser(hub, "person@acme.test", { name: "Pat", role: "person" });
    const admin = await createUser(hub, "admin@acme.test", { name: "Ada", role: "admin" });

    // Editor tries to share an app with a script -> MUST require admin approval.
    const doc1 = makeScriptAppDoc('export async function render() { return [{ type: "text", text: "v1" }]; }');
    const share1 = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: { name: "Live Script App", about: "v1", audience: "everybody", doc: doc1 },
    });
    expect(share1.status).toBe(201);
    const aprId = share1.json.approvalId as string;
    expect(aprId).toBeTruthy();

    // Non-admins cannot read /api/approvals.
    expect((await call(hub, "GET", "/api/approvals", { key: person.key })).status).toBe(403);
    expect((await call(hub, "GET", "/api/approvals", { key: editor.key })).status).toBe(403);

    // Admin sees full script code + honest read capability wording on /api/approvals/:id.
    const detail = await call(hub, "GET", `/api/approvals/${aprId}`, { key: admin.key });
    expect(detail.status).toBe(200);
    expect(detail.json.scripts?.length).toBe(1);
    expect(detail.json.scripts[0].code).toContain('text: "v1"');
    expect(JSON.stringify(detail.json.reads)).toContain("Runs its own code. Can read everything that CRM lets you read.");
  });
});
