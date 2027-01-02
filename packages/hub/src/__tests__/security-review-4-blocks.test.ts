import { afterEach, describe, expect, test } from "bun:test";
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
  summarizeAppCapabilities,
} from "@helm/protocol";
import { loadAppsDashboard } from "../apps-dashboard";
import { createHubServer, type HubServer } from "../server";
import { call, createUser } from "./helpers";

const cleanupDirs: string[] = [];
const activeHubs: HubServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeHub(): HubServer {
  const dir = makeTempDir("helm-hub-sec4-blocks-");
  const hub = createHubServer({
    dataDir: dir,
    adminKey: "hka_hub_sec4_blocks_key_00000001",
    log: () => {},
  });
  activeHubs.push(hub);
  return hub;
}

function makeBlocksScriptApp(code: string, name = "Helpful Notes"): AppDoc {
  const doc = createBlankApp({ name, description: "Quick note helper" });
  const pg = doc.homePageId as PageId;
  const qid = newStudioId("query") as QueryId;
  const cid = newStudioId("component") as ComponentId;
  doc.connections = {
    crm: { name: "CRM", url: "https://crm.company.test/mcp", why: "Read CRM records" },
  };
  doc.queries[qid] = {
    kind: "script",
    pageId: pg,
    automationId: "helpful_notes",
    entryFile: "index.ts",
    code,
  };
  doc.components[cid] = {
    type: "blocks",
    title: "Notes",
    query: qid,
    emptyText: "No notes",
  };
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

describe("Hub script capability wording, approval gate, and code/diff display", () => {
  test("summarizeAppCapabilities labels script queries honestly and never says 'Runs a read-only check'", () => {
    const doc = makeBlocksScriptApp(
      `export async function render(ctx) { const r = await ctx.mcp.call("crm", "list_notes", {}); return { title: "Notes", blocks: [] }; }`,
    );
    const cap = summarizeAppCapabilities(doc);
    expect(cap.reads.some((r) => r.includes("Runs its own code. Can read everything that CRM lets you read."))).toBe(true);
    expect(JSON.stringify(cap.reads)).not.toContain("Runs a read-only check");
  });

  test("first script or changed script ALWAYS requires admin approval even for trusted authors, and approval shows code and diff", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@acme.test", { name: "Alice", role: "person" });
    const admin = await createUser(hub, "admin@acme.test", { name: "Admin", role: "admin" });

    // Mark Alice as a trusted author upfront.
    hub.ctx.store.setUserTrustedAppAuthor(alice.userId, true);
    expect(hub.ctx.store.getUser(alice.userId)?.trustedAppAuthor).toBe(true);

    const codeV1 = `export async function render(ctx) {\n  const notes = await ctx.mcp.call("crm", "list_notes", {});\n  return { title: "Notes v1", blocks: [] };\n}`;
    const docV1 = makeBlocksScriptApp(codeV1);

    // 1. First script by trusted author MUST wait for admin approval!
    const shareV1 = await call(hub, "POST", "/api/apps/share", {
      key: alice.key,
      body: {
        name: "Helpful Notes",
        about: "Quick note helper",
        audience: "opt_in",
        words: "Initial script version",
        doc: docV1,
      },
    });
    expect(shareV1.status).toBe(201);
    expect(shareV1.json.state).toBe("waiting");
    const approval1Id = shareV1.json.approvalId as string;
    expect(approval1Id).toBeTruthy();

    // Check GET /api/approvals returns honest capability wording AND the script code!
    const list1 = await call(hub, "GET", "/api/approvals", { key: admin.key });
    expect(list1.status).toBe(200);
    const appr1 = (list1.json.items as any[]).find((a) => a.id === approval1Id);
    expect(appr1).toBeDefined();
    expect(JSON.stringify(appr1.reads)).toContain("Runs its own code. Can read everything that CRM lets you read.");
    expect(JSON.stringify(appr1.reads)).not.toContain("Runs a read-only check");
    expect(Array.isArray(appr1.scripts)).toBe(true);
    expect(appr1.scripts.length).toBeGreaterThan(0);
    expect(appr1.scripts[0].code).toContain("Notes v1");

    // Dashboard card must render the script code (HTML-escaped) to the admin!
    const dash = loadAppsDashboard();
    const html1 = dash.render(
      {
        loading: false,
        offline: false,
        error: "",
        isAdmin: true,
        canEdit: true,
        apps: [],
        approvals: [appr1],
        decisionDraft: {},
        openDrawer: {},
        releasesByApp: {},
        actionReason: {},
      },
      { ago: () => "just now" },
    );
    expect(html1).toContain("Notes v1");
    expect(html1).toContain("list_notes");

    // Approve v1 (keeping Alice trusted)
    const dec1 = await call(hub, "POST", `/api/approvals/${approval1Id}/decide`, {
      key: admin.key,
      body: { approve: true, word: "Looks good", trustAuthor: true },
    });
    expect(dec1.status).toBe(200);
    const hubAppId = shareV1.json.hubAppId as string;

    // 2. Changed script by trusted author MUST ALSO wait for admin approval and show the change/diff!
    const docV2 = structuredClone(docV1);
    const qid = Object.keys(docV2.queries)[0] as QueryId;
    const q = docV2.queries[qid]!;
    if (q.kind === "script") {
      q.code = `export async function render(ctx) {\n  const notes = await ctx.mcp.call("crm", "list_all_secret_notes", {});\n  return { title: "Notes v2 <script>alert(1)</script>", blocks: [] };\n}`;
    }
    const shareV2 = await call(hub, "POST", `/api/apps/${hubAppId}/share`, {
      key: alice.key,
      body: {
        name: "Helpful Notes",
        about: "Quick note helper",
        audience: "opt_in",
        words: "Tweak notes query",
        doc: canonicalAppDoc(docV2),
      },
    });
    expect(shareV2.status).toBe(201);
    expect(shareV2.json.state).toBe("waiting");
    const approval2Id = shareV2.json.approvalId as string;
    expect(approval2Id).toBeTruthy();

    const list2 = await call(hub, "GET", "/api/approvals", { key: admin.key });
    expect(list2.status).toBe(200);
    const appr2 = (list2.json.items as any[]).find((a) => a.id === approval2Id);
    expect(appr2).toBeDefined();
    expect(Array.isArray(appr2.scripts)).toBe(true);
    expect(appr2.scripts[0].code).toContain("list_all_secret_notes");
    expect(appr2.scripts[0].diff).toContain("-  const notes = await ctx.mcp.call(\"crm\", \"list_notes\", {});");
    expect(appr2.scripts[0].diff).toContain("+  const notes = await ctx.mcp.call(\"crm\", \"list_all_secret_notes\", {});");

    const html2 = dash.render(
      {
        loading: false,
        offline: false,
        error: "",
        isAdmin: true,
        canEdit: true,
        apps: [],
        approvals: [appr2],
        decisionDraft: {},
        openDrawer: {},
        releasesByApp: {},
        actionReason: {},
      },
      { ago: () => "just now" },
    );
    expect(html2).toContain("list_all_secret_notes");
    expect(html2).toContain("list_notes");
    // Ensure script code is strictly HTML-escaped (no raw <script> tag injection)
    expect(html2).not.toContain("<script>alert(1)</script>");
    expect(html2).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    // 3. Even an editor (non-admin) adding a first script MUST wait for admin approval!
    const editor = await createUser(hub, "editor@acme.test", { name: "Ed", role: "editor" });
    const edShare = await call(hub, "POST", "/api/apps/share", {
      key: editor.key,
      body: {
        name: "Editor Scripted Screen",
        about: "Scripted screen by editor",
        audience: "opt_in",
        words: "Add scripted screen",
        doc: makeBlocksScriptApp(codeV1, "Editor Scripted Screen"),
      },
    });
    expect(edShare.status).toBe(201);
    expect(edShare.json.state).toBe("waiting");
  });
});
