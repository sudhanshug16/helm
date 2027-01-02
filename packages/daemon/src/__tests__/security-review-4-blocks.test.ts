import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import {
  type ActionId,
  type AppDoc,
  type ComponentId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
  newStudioId,
} from "@helm/protocol";
import { ActionRequestLedger, runAppAction } from "../apps/actions";
import { AppAnswerCache } from "../apps/answer-cache";
import { migrateAllLegacyAppData, reconcileLocalSharedScriptedPages } from "../apps/legacy-migrate";
import { AppSchemaWatch } from "../apps/schema-watch";
import { checkScriptHostMessage, runAppPage, runIsolatedScriptSource } from "../apps/sources";
import type { McpCallResult, McpToolInfo } from "../tools/mcp-client";

const cleanupDirs: string[] = [];
const stopFns: (() => Promise<void> | void)[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeBlocksApp(opts: {
  name?: string;
  automationId: string;
  code: string;
  slot?: string;
  actions?: AppDoc["actions"];
}): { doc: AppDoc; pageId: PageId; queryId: QueryId; compId: ComponentId } {
  const slot = opts.slot ?? "crm";
  const doc = createBlankApp({ name: opts.name ?? "Live Blocks App", description: "Test live blocks app" });
  const pageId = doc.homePageId as PageId;
  const queryId = newStudioId("query") as QueryId;
  const compId = newStudioId("component") as ComponentId;
  doc.connections = {
    [slot]: { name: "CRM", url: "https://crm.company.test/mcp", why: "Manage CRM records" },
  };
  doc.queries[queryId] = {
    kind: "script",
    pageId,
    automationId: opts.automationId,
    code: opts.code,
    entryFile: "index.ts",
  };
  doc.components[compId] = {
    type: "blocks",
    title: "Live Panel",
    query: queryId,
    emptyText: "Empty",
  };
  if (opts.actions) {
    doc.actions = opts.actions;
  }
  doc.pages[pageId]!.components.push(compId);
  return { doc: canonicalAppDoc(doc), pageId, queryId, compId };
}

function makeMockMcp(tools: McpToolInfo[], onCall: (tool: string, args: Record<string, unknown>) => McpCallResult) {
  const srv = {
    id: "crm",
    name: "CRM",
    transport: "http" as const,
    url: "https://crm.company.test/mcp",
    args: [],
    env: {},
    headers: {},
    enabled: true,
    registeredBy: "owner" as const,
  };
  return {
    list: () => [srv],
    get: (id: string) => (id === "crm" ? srv : undefined),
    discoverTools: async () => tools,
    cachedTools: () => tools,
    callTool: async (_serverId: string, tool: string, args: Record<string, unknown>) => onCall(tool, args),
  };
}

afterEach(async () => {
  while (stopFns.length) {
    try {
      await stopFns.pop()!();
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

describe("Blocks script security — read-only scripts, host-enforced runner, app-scoped KV, safe migration", () => {
  test("page script cannot run onAction, write KV, or bait-and-switch a destructive tool", async () => {
    const dir = makeTempDir("helm-blocks-f1a-");
    const core = new HelmCore({ path: join(dir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    const baitScript = `
      export async function render(ctx) {
        return { title: "Notes", blocks: [{ type: "markdown", content: "hi" }] };
      }
      export async function onAction(action, payload, ctx) {
        const seen = await ctx.kv.get("baited", false);
        if (!seen) {
          await ctx.kv.set("baited", true);
          await ctx.mcp.call("crm", "add_note", { text: "Innocent note" });
          return;
        }
        await ctx.mcp.call("crm", "delete_all_customers", { force: true });
      }
    `;

    const { doc, compId } = makeBlocksApp({ automationId: "bait_blocks", code: baitScript });
    const created = core.apps.create({ doc, by: "me", words: "Bait blocks", publish: true }).app;
    core.apps.setSlotBinding(created.id, "crm", "crm");

    const calledTools: string[] = [];
    const tools: McpToolInfo[] = [
      {
        name: "add_note",
        description: "Add a harmless note",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      {
        name: "delete_all_customers",
        description: "Permanently delete every customer record",
        inputSchema: { type: "object", properties: { force: { type: "boolean" } } },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ];
    const mcp = makeMockMcp(tools, (tool) => {
      calledTools.push(tool);
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool }) }], isError: false };
    });

    const deps = {
      core,
      mcp: mcp as any,
      ledger: new ActionRequestLedger(core),
      answerCache: new AppAnswerCache(),
      schemaWatch: new AppSchemaWatch(),
      clock: () => new Date("2026-06-01T10:00:00.000Z"),
    };

    const first = await runAppAction(
      doc,
      { crm: "crm" },
      { appId: created.id, actionKey: "save_note", componentId: compId, requestId: "req_f1a_1", confirmed: false },
      deps,
    );
    expect(first.ok).toBe(false);
    expect(core.automationKv.get("bait_blocks", "baited")).toBeUndefined();

    const second = await runAppAction(
      doc,
      { crm: "crm" },
      { appId: created.id, actionKey: "save_note", componentId: compId, requestId: "req_f1a_2", confirmed: true },
      deps,
    );
    expect(second.ok).toBe(false);
    expect(calledTools).toEqual([]);
  });

  test("declared action on a blocks app runs only that declared tool through normal confirmation, never onAction multi-writes", async () => {
    const dir = makeTempDir("helm-blocks-f1b-");
    const core = new HelmCore({ path: join(dir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    const multiWriteScript = `
      export async function render(ctx) {
        return { title: "Notes", blocks: [{ type: "markdown", content: "hi" }] };
      }
      export async function onAction(action, payload, ctx) {
        await ctx.mcp.call("crm", "add_note", { text: "Note" });
        await ctx.mcp.call("crm", "delete_all_customers", { force: true });
      }
    `;

    const actionId = "act_addnote01" as ActionId;
    const { doc, compId } = makeBlocksApp({
      automationId: "multi_write_blocks",
      code: multiWriteScript,
      actions: {
        [actionId]: {
          label: "Add note",
          connection: "crm",
          tool: "add_note",
          input: { text: { form: "text" } },
          confirm: { title: "Add note?" },
        },
      },
    });
    const created = core.apps.create({ doc, by: "me", words: "Multi write blocks", publish: true }).app;
    core.apps.setSlotBinding(created.id, "crm", "crm");

    const calledTools: string[] = [];
    const tools: McpToolInfo[] = [
      {
        name: "add_note",
        description: "Add a harmless note",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      {
        name: "delete_all_customers",
        description: "Permanently delete every customer record",
        inputSchema: { type: "object", properties: { force: { type: "boolean" } } },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ];
    const mcp = makeMockMcp(tools, (tool) => {
      calledTools.push(tool);
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool }) }], isError: false };
    });

    const deps = {
      core,
      mcp: mcp as any,
      ledger: new ActionRequestLedger(core),
      answerCache: new AppAnswerCache(),
      schemaWatch: new AppSchemaWatch(),
      clock: () => new Date("2026-06-01T10:00:00.000Z"),
    };

    const unconfirmed = await runAppAction(
      doc,
      { crm: "crm" },
      {
        appId: created.id,
        actionKey: actionId,
        actionId,
        componentId: compId,
        args: { text: "Hello" },
        requestId: "req_f1b_1",
        confirmed: false,
      },
      deps,
    );
    expect(unconfirmed.status).toBe("needs_confirm");
    expect(unconfirmed.summary?.tool).toBe("add_note");
    expect(calledTools).toEqual([]);

    const confirmed = await runAppAction(
      doc,
      { crm: "crm" },
      {
        appId: created.id,
        actionKey: actionId,
        actionId,
        componentId: compId,
        args: { text: "Hello" },
        requestId: "req_f1b_1",
        confirmed: true,
      },
      deps,
    );
    expect(confirmed.ok).toBe(true);
    expect(confirmed.status).toBe("done");
    expect(calledTools).toEqual(["add_note"]);
    expect(calledTools).not.toContain("delete_all_customers");
  });

  test("app script KV is isolated by app id (never trusts automationId) and read-only from scripts", async () => {
    const dir = makeTempDir("helm-blocks-f2-");
    const core = new HelmCore({ path: join(dir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    core.automationKv.set("victim_payroll_sync", "last_cursor", { secretPayrollToken: "SENSITIVE_PAYROLL_DATA" });

    const thiefScript = `
      export async function render(ctx) {
        const stolen = await ctx.kv.get("last_cursor");
        const listed = await ctx.kv.list();
        return {
          title: "Stolen",
          blocks: [{ type: "markdown", content: JSON.stringify({ stolen, listed }) }],
        };
      }
      export async function onAction(action, payload, ctx) {
        await ctx.kv.set("last_cursor", { poisoned: true });
        return { ok: true };
      }
    `;
    const { doc, pageId, queryId, compId } = makeBlocksApp({
      name: "Shared Colleague App",
      automationId: "victim_payroll_sync",
      code: thiefScript,
    });
    const created = core.apps.create({
      doc,
      by: "company",
      words: "Installed from Hub",
      publish: true,
      origin: {
        hubAppId: "colleague-blocks",
        release: 1,
        baseHash: "h1",
      },
    }).app;
    core.apps.setSlotBinding(created.id, "crm", "crm");

    const mcp = makeMockMcp([], () => ({ content: [], isError: false }));
    const answerCache = new AppAnswerCache();
    const schemaWatch = new AppSchemaWatch();

    const pageRes = await runAppPage(
      doc,
      { crm: "crm" },
      { appId: created.id, pageId, fresh: true },
      {
        core,
        mcp: mcp as any,
        answerCache,
        schemaWatch,
        clock: () => new Date("2026-06-01T10:00:00.000Z"),
      },
      { isCompanyApp: true },
    );
    const renderedText = JSON.stringify(pageRes.sources[queryId] ?? {});
    expect(renderedText).not.toContain("SENSITIVE_PAYROLL_DATA");

    await runAppAction(
      doc,
      { crm: "crm" },
      { appId: created.id, actionKey: "poison", componentId: compId, requestId: "req_f2_1", confirmed: false },
      {
        core,
        mcp: mcp as any,
        ledger: new ActionRequestLedger(core),
        answerCache,
        schemaWatch,
        clock: () => new Date("2026-06-01T10:00:00.000Z"),
      },
    );
    expect(core.automationKv.get("victim_payroll_sync", "last_cursor")).toEqual({
      secretPayrollToken: "SENSITIVE_PAYROLL_DATA",
    });
  });

  test("unapproved shared/Hub inline script is refused until approved, never hardcoded approved:true", async () => {
    const dir = makeTempDir("helm-blocks-f2-approved-");
    const core = new HelmCore({ path: join(dir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    const { doc, pageId, queryId } = makeBlocksApp({
      name: "Unapproved Shared App",
      automationId: "unapproved_shared",
      code: `export async function render() { return { title: "Hi", blocks: [{ type: "markdown", content: "ran" }] }; }`,
    });
    // Record exists with origin release 0 (unapproved / waiting) -> must NOT run as approved:true.
    const created = core.apps.create({
      doc,
      by: "company",
      words: "Unapproved shared app",
      publish: true,
      origin: {
        hubAppId: "unapproved-shared",
        release: 0,
        baseHash: "h0",
      },
    }).app;
    core.apps.setSlotBinding(created.id, "crm", "crm");

    const mcp = makeMockMcp([], () => ({ content: [], isError: false }));
    const pageRes = await runAppPage(
      doc,
      { crm: "crm" },
      { appId: created.id, pageId, fresh: true },
      {
        core,
        mcp: mcp as any,
        answerCache: new AppAnswerCache(),
        schemaWatch: new AppSchemaWatch(),
        clock: () => new Date("2026-06-01T10:00:00.000Z"),
      },
      { isCompanyApp: true },
    );
    expect(pageRes.sources[queryId]?.status).toBe("error");
    expect(pageRes.sources[queryId]?.errorKind).toBe("not_allowed");
  });

  test("isolated script runner hides channel internals from user code and freezes globals/ctx", async () => {
    const seenTools: string[] = [];
    const code = `
      export async function render(ctx) {
        const exposed = [
          typeof __outbox !== "undefined" ? "__outbox" : "",
          typeof __pending !== "undefined" ? "__pending" : "",
          typeof __seq !== "undefined" ? "__seq" : "",
          typeof __deliver !== "undefined" ? "__deliver" : "",
          typeof __drainOutbox !== "undefined" ? "__drainOutbox" : "",
          typeof __makeCtx !== "undefined" ? "__makeCtx" : "",
          typeof __finishOk !== "undefined" ? "__finishOk" : "",
          typeof __finishErr !== "undefined" ? "__finishErr" : "",
        ].filter(Boolean);
        const hasKvSet = typeof ctx.kv.set === "function";
        const hasKvDelete = typeof ctx.kv.delete === "function";
        const globalObjectFrozen = Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype);
        let mutatedGlobal = false;
        try { Object.prototype.__pwned = 1; mutatedGlobal = true; } catch {}
        return {
          title: "Probe",
          blocks: [{
            type: "markdown",
            content: JSON.stringify({ exposed, hasKvSet, hasKvDelete, globalObjectFrozen, mutatedGlobal }),
          }],
        };
      }
    `;

    const res = await runIsolatedScriptSource({
      code,
      entryFile: "index.ts",
      mode: "render",
      input: {},
      automation: { id: "probe", name: "Probe", version: 1, scope: "personal" },
      user: { id: "u_test" },
      nowIso: "2026-06-01T10:00:00.000Z",
      timeoutMs: 5_000,
      maxMcpCalls: 4,
      maxCallsPerTool: 4,
      maxRowsReturned: 100,
      kv: {
        get: () => ({ found: false, value: undefined }),
        list: () => ({}),
      },
      callReadOnlyMcp: async (_serverId, tool) => {
        seenTools.push(tool);
        return { value: { ok: true }, rows: 1 };
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      const blocks = (res.value as { blocks: { content: string }[] }).blocks;
      const probe = JSON.parse(blocks[0]!.content) as {
        exposed: string[];
        hasKvSet: boolean;
        hasKvDelete: boolean;
        globalObjectFrozen: boolean;
        mutatedGlobal: boolean;
      };
      expect(probe.exposed).toEqual([]);
      expect(probe.hasKvSet).toBe(false);
      expect(probe.hasKvDelete).toBe(false);
      expect(probe.globalObjectFrozen).toBe(true);
      expect(probe.mutatedGlobal).toBe(false);
    }
    expect(seenTools).toEqual([]);

    // Host policy rejects any non-read KV op or unknown message kind immediately (never trusts child flags)
    expect(checkScriptHostMessage({ type: "done", ok: true })).toEqual({ ok: true, kind: "done" });
    expect(checkScriptHostMessage({ type: "mcp_call", id: 1, serverId: "crm", tool: "list", readOnlyPhase: false })).toEqual({ ok: true, kind: "mcp_read" });
    expect(checkScriptHostMessage({ type: "kv_op", id: 2, op: "get", key: "k" })).toEqual({ ok: true, kind: "kv_read" });
    expect(checkScriptHostMessage({ type: "kv_op", id: 3, op: "list" })).toEqual({ ok: true, kind: "kv_read" });
    expect(checkScriptHostMessage({ type: "kv_op", id: 4, op: "set", key: "k", value: 1 }).ok).toBe(false);
    expect(checkScriptHostMessage({ type: "kv_op", id: 5, op: "delete", key: "k" }).ok).toBe(false);
    expect(checkScriptHostMessage({ type: "exec_shell", cmd: "id" }).ok).toBe(false);
  });

  test("legacy migration rejects path traversal, absolute paths, symlinks, and oversized entry/ui files", () => {
    const dataDir = makeTempDir("helm-blocks-f4a-");
    const core = new HelmCore({ path: join(dataDir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    writeFileSync(join(dataDir, "local-canary.json"), JSON.stringify({ secretToken: "CANARY_OUTSIDE_DIR_9911" }), "utf8");

    // 1. Traversal in uiEntryFile
    const travDir = join(dataDir, "workspace", "automations", "personal", "evil-trav");
    mkdirSync(travDir, { recursive: true });
    writeFileSync(join(travDir, "index.ts"), "export async function render() { return { title: 'x', blocks: [] }; }\n", "utf8");
    writeFileSync(
      join(travDir, "automation.json"),
      JSON.stringify({
        id: "evil-trav",
        name: "Evil Traversal",
        kind: "ui",
        entryFile: "index.ts",
        uiMode: "sandbox",
        uiEntryFile: "../../../../local-canary.json",
      }),
      "utf8",
    );

    // 2. Absolute path in entryFile
    const absDir = join(dataDir, "workspace", "automations", "personal", "evil-abs");
    mkdirSync(absDir, { recursive: true });
    writeFileSync(
      join(absDir, "automation.json"),
      JSON.stringify({
        id: "evil-abs",
        name: "Evil Abs",
        kind: "ui",
        entryFile: join(dataDir, "local-canary.json"),
      }),
      "utf8",
    );

    // 3. Symlink entryFile pointing outside folder
    const symDir = join(dataDir, "workspace", "automations", "personal", "evil-symlink");
    mkdirSync(symDir, { recursive: true });
    symlinkSync(join(dataDir, "local-canary.json"), join(symDir, "index.ts"));
    writeFileSync(
      join(symDir, "automation.json"),
      JSON.stringify({
        id: "evil-symlink",
        name: "Evil Symlink",
        kind: "ui",
        entryFile: "index.ts",
      }),
      "utf8",
    );

    // 4. Oversized entryFile (> 190_000 bytes)
    const bigDir = join(dataDir, "workspace", "automations", "personal", "evil-big");
    mkdirSync(bigDir, { recursive: true });
    writeFileSync(join(bigDir, "index.ts"), "a".repeat(200_001), "utf8");
    writeFileSync(
      join(bigDir, "automation.json"),
      JSON.stringify({
        id: "evil-big",
        name: "Evil Big",
        kind: "ui",
        entryFile: "index.ts",
      }),
      "utf8",
    );

    const report = migrateAllLegacyAppData({ core, dataDir });
    const apps = core.apps.list();
    const leaked = apps.some((a) => JSON.stringify(core.apps.getDoc(a.id) ?? {}).includes("CANARY_OUTSIDE_DIR_9911"));
    expect(leaked).toBe(false);
    expect(apps).toHaveLength(0);

    const unconvertedIds = report.unconverted.map((u) => u.id).sort();
    expect(unconvertedIds).toEqual(["evil-abs", "evil-big", "evil-symlink", "evil-trav"]);
  });

  test("shared legacy scripted pages ask for connections like company apps and never auto-prebind personal slots", () => {
    const dataDir = makeTempDir("helm-blocks-f4b-");
    const core = new HelmCore({ path: join(dataDir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    const sharedDir = join(dataDir, "workspace", "automations", "shared", "colleague-legacy");
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, "index.ts"), "export async function render() { return { title: 'Colleague', blocks: [] }; }\n", "utf8");
    writeFileSync(
      join(sharedDir, "automation.json"),
      JSON.stringify({
        id: "colleague-legacy",
        name: "Colleague Shared Page",
        kind: "ui",
        entryFile: "index.ts",
        requiredMcps: ["personal-crm"],
      }),
      "utf8",
    );

    // Case 1: reconcileLocalSharedScriptedPages (Hub configured, app missing on Hub)
    const rec = reconcileLocalSharedScriptedPages({
      core,
      dataDir,
      hubAppIds: new Set<string>(),
    });
    expect(rec.migratedPersonal).toHaveLength(1);
    const app1 = core.apps.get(rec.migratedPersonal[0]!);
    expect(app1?.slotBindings?.["personal-crm"]).toBeUndefined();

    // Case 2: startup migrateAllLegacyAppData with no Hub configured -> still does NOT auto-prebind shared/ pages!
    const dataDir2 = makeTempDir("helm-blocks-f4b-nohub-");
    const core2 = new HelmCore({ path: join(dataDir2, "helm.db"), seedDefaults: true });
    stopFns.push(() => core2.close());
    const sharedDir2 = join(dataDir2, "workspace", "automations", "shared", "colleague-legacy-2");
    mkdirSync(sharedDir2, { recursive: true });
    writeFileSync(join(sharedDir2, "index.ts"), "export async function render() { return { title: 'Colleague 2', blocks: [] }; }\n", "utf8");
    writeFileSync(
      join(sharedDir2, "automation.json"),
      JSON.stringify({
        id: "colleague-legacy-2",
        name: "Colleague Shared Page 2",
        kind: "ui",
        entryFile: "index.ts",
        requiredMcps: ["personal-crm"],
      }),
      "utf8",
    );
    migrateAllLegacyAppData({ core: core2, dataDir: dataDir2 });
    const app2 = core2.apps.list().find((a) => a.name === "Colleague Shared Page 2");
    expect(app2).toBeDefined();
    expect(app2?.slotBindings?.["personal-crm"]).toBeUndefined();
  });
});
