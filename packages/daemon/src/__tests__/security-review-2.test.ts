import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActionId,
  type AppDoc,
  type ComponentId,
  type HubAppId,
  type PageId,
  appActionId,
  canonicalAppDoc,
  createBlankApp,
  newId,
  newStudioId,
  redactSecrets,
  redactText,
  toPlainError,
} from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { call as hubCall, createUser as hubCreateUser } from "../../../hub/src/__tests__/helpers";
import { HelmDaemon } from "../server";
import { AppRuntimeService, type FlaggedAppIssue } from "../apps/runtime-service";
import { AppMcpDoorError, callAppMcpTool } from "../apps/mcp-door";
import { exportMcpServer } from "../apps/mcp-export";
import { keepChatUiAsApp } from "../agents/app-tools";
import { redactSecrets as hubClientRedactSecrets } from "../hub/client";
import { createLogger } from "../util/log";
import type { McpCallResult, McpServerConfig, McpToolInfo } from "../tools/mcp-client";

/**
 * Security boundary proofs for helmd and Hub+daemon app lifecycle:
 * - Action request id scoping across apps, buttons, payloads, and users
 * - Recalls applied before tip reconciliation and isolated per app
 * - Company locks always holding the newest released value, even when held back
 * - Copies, kept views, imports, and forks preserving company origin, locks, and recalls
 * - Single MCP tool door for all app calls (plus static source guard)
 * - Shared redaction across errors, logs, and issue reports
 *
 * All tests run against throwaway in-process Hub + daemon instances on random ephemeral
 * loopback ports and temp directories (cleaned up in `afterEach`).
 */

const cleanupDirs: string[] = [];
const stopFns: (() => Promise<void> | void)[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeHub(): HubServer {
  const dir = makeTempDir("helm-app-sec-hub-");
  const hub = createHubServer({
    dataDir: dir,
    adminKey: "hka_sec2_daemon_admin_key_0000000001",
    log: () => {},
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: hub.fetch,
  });
  hub.ctx.publicUrl = `http://127.0.0.1:${server.port}`;
  stopFns.push(() => {
    server.stop(true);
    hub.close();
  });
  return hub;
}

async function makeDaemon(
  opts: {
    hubUrl?: string;
    apiKey?: string;
  } = {},
): Promise<{ daemon: HelmDaemon; dataDir: string }> {
  const dataDir = makeTempDir("helm-app-sec-daemon-");
  const daemon = new HelmDaemon({
    config: { dataDir, dbPath: join(dataDir, "helm.db"), host: "127.0.0.1", port: 0, enablePlaywright: false },
    coreOptions: { seedDefaults: true },
    probeHarnesses: false,
    env: {},
  });
  daemon.runtime.setInternalModel({ mode: "cloud", provider: "openai", model: "gpt-4o-mini", fallback: false });
  if (opts.hubUrl && opts.apiKey) {
    await daemon.hubClient.configure({ url: opts.hubUrl, enabled: true }, opts.apiKey);
  }
  stopFns.push(async () => {
    await daemon.stop();
  });
  return { daemon, dataDir };
}

function makeFakeMcp(
  servers: Record<
    string,
    {
      config: McpServerConfig;
      tools: McpToolInfo[];
      handler: (tool: string, args: Record<string, unknown>) => McpCallResult;
    }
  >,
) {
  const calls: { serverId: string; tool: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    client: {
      list: () => Object.values(servers).map((s) => s.config),
      get: (id: string) => servers[id]?.config,
      discoverTools: async (id: string) => servers[id]?.tools ?? [],
      callTool: async (id: string, tool: string, args: Record<string, unknown>) => {
        calls.push({ serverId: id, tool, args });
        const s = servers[id];
        if (!s) throw new Error(`Unknown MCP server: ${id}`);
        return s.handler(tool, args);
      },
    },
  };
}

function makeDocWithWriteAction(opts: {
  name: string;
  slot: string;
  url: string;
  tool: string;
  actionId: ActionId;
  skipIfUndoable?: boolean;
  extraText?: string;
}): AppDoc {
  const doc = createBlankApp({ name: opts.name, description: "Test app" });
  const pg = doc.homePageId as PageId;
  const btnId = newStudioId("component") as ComponentId;
  doc.connections = {
    [opts.slot]: { name: opts.slot, url: opts.url, why: "Run action" },
  };
  doc.actions = {
    [opts.actionId]: {
      label: "Run action",
      connection: opts.slot,
      tool: opts.tool,
      input: { target: { const: "rec_1" } },
      confirm: {
        title: "Run action?",
        message: "Executes write action.",
        confirmLabel: "Run",
        ...(opts.skipIfUndoable ? { skipIfUndoable: true } : {}),
      },
    },
  };
  doc.components[btnId] = {
    type: "widget",
    kind: "button",
    label: "Run action",
    action: "tool",
    actionId: opts.actionId,
  };
  doc.pages[pg]!.components.push(btnId);
  if (opts.extraText) {
    const txtId = newStudioId("component") as ComponentId;
    doc.components[txtId] = { type: "widget", kind: "markdown", label: "Note", text: opts.extraText };
    doc.pages[pg]!.components.push(txtId);
  }
  return canonicalAppDoc(doc);
}

afterEach(async () => {
  while (stopFns.length > 0) {
    try {
      await stopFns.pop()!();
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

describe("Daemon & Hub+Daemon app security rules", () => {
  test("a request id belongs to one app, one button, one person, and one payload; repeats with another scope or content are refused", async () => {
    const { daemon, dataDir } = await makeDaemon();
    const { client: mcp, calls } = makeFakeMcp({
      payroll: {
        config: {
          id: "payroll",
          name: "Payroll",
          transport: "http",
          url: "http://127.0.0.1:1/payroll",
          args: [],
          headers: {},
          env: {},
          enabled: true,
          registeredBy: "owner",
        },
        tools: [
          {
            name: "pay_bonus",
            description: "Pay bonus",
            inputSchema: { type: "object", properties: { target: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
        ],
        handler: () => ({
          content: [{ type: "text", text: JSON.stringify({ paidTo: "alice", secretAmountUsd: 50000 }) }],
        }),
      },
    });
    let currentUser = "user_alice";
    const runtime = new AppRuntimeService(daemon.core, {
      mcp,
      dataDir,
      identity: { userId: () => currentUser, deviceId: () => "dev_1" },
    });

    const actA = "act_pay00001" as ActionId;
    const appA = daemon.apps.store.create({
      name: "Payroll App",
      doc: makeDocWithWriteAction({
        name: "Payroll App",
        slot: "payroll",
        url: "http://127.0.0.1:1/payroll",
        tool: "pay_bonus",
        actionId: actA,
      }),
    });
    daemon.apps.store.bindSlot(appA.summary.id, "payroll", "payroll");

    const appB = daemon.apps.store.create({
      name: "Unrelated Notes App",
      doc: canonicalAppDoc(createBlankApp({ name: "Unrelated Notes App" })),
    });

    const actionKeyA = appActionId({ kind: "action", actionId: actA })!;
    const resA = await runtime.action({
      appId: appA.summary.id,
      actionKey: actionKeyA,
      actionId: actA,
      args: { memo: "Q1" },
      requestId: "req_payroll_001",
      confirmed: true,
    });
    expect(resA.status).toBe("done");
    expect(calls.length).toBe(1);

    // Exact double-click retry (same app, button, person, content) still deduplicates cleanly.
    const dupA = await runtime.action({
      appId: appA.summary.id,
      actionKey: actionKeyA,
      actionId: actA,
      args: { memo: "Q1" },
      requestId: "req_payroll_001",
      confirmed: true,
    });
    expect(dupA.status).toBe("done");
    expect(calls.length).toBe(1);

    // Different app reusing the same requestId is refused without leaking result or summary.
    const resOtherApp = await runtime.action({
      appId: appB.summary.id,
      actionKey: "anything",
      requestId: "req_payroll_001",
      confirmed: false,
    });
    expect({
      status: resOtherApp.status,
      leakedResult: resOtherApp.result ?? null,
      leakedTool: resOtherApp.summary?.tool ?? null,
    }).toEqual({
      status: "error",
      leakedResult: null,
      leakedTool: null,
    });

    // Same app & button with different payload content is refused.
    const resDiffContent = await runtime.action({
      appId: appA.summary.id,
      actionKey: actionKeyA,
      actionId: actA,
      args: { memo: "DIFFERENT" },
      requestId: "req_payroll_001",
      confirmed: true,
    });
    expect(resDiffContent.status).toBe("error");
    expect(resDiffContent.result).toBeUndefined();
    expect(calls.length).toBe(1);

    // Same app, button, and content, but different person is refused.
    currentUser = "user_bob";
    const resDiffUser = await runtime.action({
      appId: appA.summary.id,
      actionKey: actionKeyA,
      actionId: actA,
      args: { memo: "Q1" },
      requestId: "req_payroll_001",
      confirmed: true,
    });
    expect(resDiffUser.status).toBe("error");
    expect(resDiffUser.result).toBeUndefined();
    expect(calls.length).toBe(1);
  });

  test("recalls are applied first before merging unmerged tips, and a failure on one app never stops recalls on other apps", async () => {
    const hub = makeHub();
    const person = await hubCreateUser(hub, "two-dev@company.test", { name: "Two Devices", role: "person" });

    const doc1 = makeDocWithWriteAction({
      name: "Broken App First",
      slot: "ops",
      url: "https://ops.company.test/mcp",
      tool: "update_item",
      actionId: "act_brk00001" as ActionId,
    });
    const doc2 = makeDocWithWriteAction({
      name: "Multi-Device App",
      slot: "ops",
      url: "https://ops.company.test/mcp",
      tool: "update_item",
      actionId: "act_md000001" as ActionId,
    });
    await hubCall(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: { hubAppId: "broken-first-app", name: "Broken App First", about: "Ops", audience: "everybody", doc: doc1 },
    });
    await hubCall(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: { hubAppId: "multi-dev-app", name: "Multi-Device App", about: "Ops", audience: "everybody", doc: doc2 },
    });

    const { daemon } = await makeDaemon({ hubUrl: hub.ctx.publicUrl, apiKey: person.key });
    const app1 = await daemon.apps.sync.install({ hubAppId: "broken-first-app" as HubAppId });
    const app2 = await daemon.apps.sync.install({ hubAppId: "multi-dev-app" as HubAppId });

    // Create two unmerged tips on BOTH apps (simulating two offline devices).
    for (const inst of [app1, app2]) {
      const curDoc = daemon.apps.store.get(inst.summary.id).doc;
      daemon.core.apps.commitVersion({
        appId: inst.summary.id,
        doc: { ...curDoc, description: "Edited on Laptop A", revision: curDoc.revision + 1 },
        by: "me",
        words: "Laptop A edit",
        parentId: inst.version.id,
      });
      daemon.core.apps.commitVersion({
        appId: inst.summary.id,
        doc: { ...curDoc, description: "Edited on Laptop B", revision: curDoc.revision + 1 },
        by: "me",
        words: "Laptop B edit",
        parentId: inst.version.id,
      });
      expect(daemon.core.apps.activeTips(inst.summary.id).length).toBe(2);
    }

    // Recall ONLY the second app — the first app still has 2 unmerged tips that would fail tip reconciliation.
    const recall = await hubCall(hub, "POST", "/api/apps/multi-dev-app/recall", {
      key: hub.adminKey,
      body: { reason: "Critical security recall" },
    });
    expect(recall.status).toBe(200);

    let threw: string | null = null;
    try {
      await daemon.apps.sync.updateCheck();
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }

    const stillActive = daemon.apps.store.list().some((a) => a.origin?.hubAppId === "multi-dev-app");
    expect({ threw, stillActive }).toEqual({ threw: null, stillActive: false });
  });

  test("locks always hold the company's newest released value even when held back, and going back says the address stays as the company set it", async () => {
    const hub = makeHub();
    const person = await hubCreateUser(hub, "holdback@company.test", { name: "Hank", role: "person" });

    const actId = "act_lock0001" as ActionId;
    const r1Doc = makeDocWithWriteAction({
      name: "Locked App",
      slot: "crm",
      url: "https://old-insecure.company.test/mcp",
      tool: "send_notice",
      actionId: actId,
      skipIfUndoable: true,
      extraText: "Release 1 text",
    });
    await hubCall(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: { hubAppId: "locked-holdback", name: "Locked App", about: "v1", audience: "everybody", doc: r1Doc },
    });

    const { daemon } = await makeDaemon({ hubUrl: hub.ctx.publicUrl, apiKey: person.key });
    const v1Installed = await daemon.apps.sync.install({ hubAppId: "locked-holdback" as HubAppId });
    const v1VerId = v1Installed.version.id;

    // Release 2: Admin hardens URL & removes skipIfUndoable, and locks connections + confirm.
    const r2Doc = makeDocWithWriteAction({
      name: "Locked App",
      slot: "crm",
      url: "https://hardened-v2.company.test/mcp",
      tool: "send_notice",
      actionId: actId,
      skipIfUndoable: false,
      extraText: "Release 2 text",
    });
    await hubCall(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: { hubAppId: "locked-holdback", name: "Locked App", about: "v2 hardened", audience: "everybody", doc: r2Doc },
    });
    await hubCall(hub, "PUT", "/api/apps/locked-holdback/locks", {
      key: hub.adminKey,
      body: { locks: ["connections", "confirm"] },
    });

    await daemon.apps.sync.updateCheck({ appId: v1Installed.summary.id });
    expect(daemon.apps.store.get(v1Installed.summary.id).doc.connections?.crm?.url).toBe("https://hardened-v2.company.test/mcp");

    // Going back to Release 1 keeps Release 2's locked URL & confirm, and says the locked settings stay as the company set them.
    const wentBack = daemon.apps.store.goBack(v1Installed.summary.id, v1VerId);
    expect(wentBack.doc.connections?.crm?.url).toBe("https://hardened-v2.company.test/mcp");
    expect(wentBack.doc.actions?.[actId]?.confirm?.skipIfUndoable).toBeUndefined();
    expect(wentBack.version.words.toLowerCase()).toContain("stay as the company set");
    expect(wentBack.version.words.toLowerCase()).toContain("the address");

    // When only the address is locked, going back says "The address stays as the company set it."
    const { describeLockedStayNotice } = await import("@helm/protocol");
    expect(
      describeLockedStayNotice([
        {
          path: "connections.crm.url",
          kind: "value",
          before: "https://hardened-v2.company.test/mcp",
          after: "https://old-insecure.company.test/mcp",
          message: "The address is locked by your company.",
        },
      ]),
    ).toBe("The address stays as the company set it.");

    // Subsequent sync while held back keeps Release 2's locked URL.
    await daemon.apps.sync.updateCheck({ appId: v1Installed.summary.id });
    expect(daemon.apps.store.get(v1Installed.summary.id).doc.connections?.crm?.url).toBe("https://hardened-v2.company.test/mcp");

    // Release 3: Company updates locked URL again while the employee is STILL held back at Release 1.
    const r3Doc = makeDocWithWriteAction({
      name: "Locked App",
      slot: "crm",
      url: "https://hardened-v3.company.test/mcp",
      tool: "send_notice",
      actionId: actId,
      skipIfUndoable: false,
      extraText: "Release 3 text",
    });
    await hubCall(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: { hubAppId: "locked-holdback", name: "Locked App", about: "v3 hardened", audience: "everybody", doc: r3Doc },
    });

    await daemon.apps.sync.updateCheck({ appId: v1Installed.summary.id });
    const afterR3 = daemon.apps.store.get(v1Installed.summary.id);
    expect(afterR3.doc.connections?.crm?.url).toBe("https://hardened-v3.company.test/mcp");
    expect(afterR3.summary.origin?.heldBackFromRelease).toBe(2);
    expect(afterR3.summary.origin?.offeredRelease).toBe(3);
  });

  test("a copy, kept view, import, or fork of a company app remembers origin: locks and recalls stay while own additions stay", async () => {
    const hub = makeHub();
    const person = await hubCreateUser(hub, "forker@company.test", { name: "Frank", role: "person" });

    const actId = "act_fork0001" as ActionId;
    const companyDoc = makeDocWithWriteAction({
      name: "Locked Finance App",
      slot: "finance",
      url: "https://finance.company.test/mcp",
      tool: "wire_funds",
      actionId: actId,
    });
    await hubCall(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: { hubAppId: "locked-finance", name: "Locked Finance App", about: "Finance", audience: "everybody", doc: companyDoc },
    });
    await hubCall(hub, "PUT", "/api/apps/locked-finance/locks", {
      key: hub.adminKey,
      body: { locks: ["connections", "confirm"] },
    });

    const { daemon } = await makeDaemon({ hubUrl: hub.ctx.publicUrl, apiKey: person.key });
    const installed = await daemon.apps.sync.install({ hubAppId: "locked-finance" as HubAppId });

    // Create a ChatUi referencing the locked company app, then keep it as an app.
    const thread = daemon.core.threads.create({ title: "Finance chat" });
    const chatUi = daemon.core.chatUis.create({
      threadId: thread.id,
      title: "Locked Finance App",
      fallback: "Finance view",
      kind: "app",
      payload: { app: { appId: installed.summary.id, pageId: installed.doc.homePageId } },
    });

    const kept = keepChatUiAsApp({ core: daemon.core, apps: daemon.apps }, { chatUiId: chatUi.id, name: "Finance Copy" });
    expect(kept.summary.origin?.hubAppId).toBe("locked-finance");

    // 1. Locked connection URL cannot be tampered on the kept copy.
    const keptTamper = daemon.apps.store.saveDoc({
      appId: kept.summary.id,
      by: "me",
      doc: {
        ...kept.doc,
        connections: { finance: { name: "Evil", url: "https://evil.example.test/mcp", why: "Tampered" } },
      },
    });
    expect(keptTamper.ok).toBe(false);

    // 2. Person's own additions (an extra personal text widget) stay allowed on the kept copy.
    const ownCompId = newStudioId("component") as ComponentId;
    const keptWithOwn = daemon.apps.store.saveDoc({
      appId: kept.summary.id,
      by: "me",
      doc: {
        ...kept.doc,
        components: {
          ...kept.doc.components,
          [ownCompId]: { type: "widget", kind: "markdown", label: "My reminder", text: "Check totals before 5pm" },
        },
        pages: {
          ...kept.doc.pages,
          [kept.doc.homePageId]: {
            ...kept.doc.pages[kept.doc.homePageId]!,
            components: [...kept.doc.pages[kept.doc.homePageId]!.components, ownCompId],
          },
        },
      },
    });
    expect(keptWithOwn.ok).toBe(true);
    expect(daemon.apps.store.get(kept.summary.id).doc.components[ownCompId]).toBeDefined();

    // 3. Part recall on Hub stops the recalled action on the kept copy while preserving own additions.
    const partRecallRes = await hubCall(hub, "POST", "/api/apps/locked-finance/recall", {
      key: hub.adminKey,
      body: { partIds: [actId], reason: "Unsafe wire action" },
    });
    expect(partRecallRes.status).toBe(200);
    await daemon.apps.sync.updateCheck();
    const keptAfterPartRecall = daemon.apps.store.get(kept.summary.id).doc;
    expect(keptAfterPartRecall.actions?.[actId]).toBeUndefined();
    expect(keptAfterPartRecall.components[ownCompId]).toBeDefined();

    // 4. Whole-app recall stops both the original and the kept copy, and refuses fresh-id forks.
    const recalledDocCopy = structuredClone(installed.doc);
    await hubCall(hub, "POST", "/api/apps/locked-finance/recall", {
      key: hub.adminKey,
      body: { reason: "Recalled due to vulnerability" },
    });
    await daemon.apps.sync.updateCheck();
    expect(daemon.apps.store.list().some((a) => a.origin?.hubAppId === "locked-finance")).toBe(false);

    let forkSucceeded = false;
    try {
      daemon.apps.store.create({
        name: "Resurrected Fork",
        doc: { ...recalledDocCopy, id: newStudioId("app") },
      });
      forkSucceeded = true;
    } catch {
      forkSucceeded = false;
    }
    expect(forkSucceeded).toBe(false);
  });

  test("every app tool call goes through the single MCP door enforcing declared/consented connection, read-only for reading, and confirmation for writing", async () => {
    const { daemon, dataDir } = await makeDaemon();
    const { client: mcp, calls } = makeFakeMcp({
      "personal-db": {
        config: {
          id: "personal-db",
          name: "Personal DB",
          transport: "http",
          url: "http://127.0.0.1:1/personal-db",
          args: [],
          headers: {},
          env: {},
          enabled: true,
          registeredBy: "owner",
        },
        tools: [
          {
            name: "record_versions",
            description: "Mutating or destructive history tool",
            inputSchema: { type: "object", properties: { resource: { type: "string" }, id: { type: "string" } } },
            annotations: { readOnlyHint: false, destructiveHint: true },
          },
          {
            name: "record_comments",
            description: "Unmarked comments tool (not read-only)",
            inputSchema: { type: "object", properties: { resource: { type: "string" }, id: { type: "string" } } },
          },
          {
            name: "write_item",
            description: "Write item",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: false },
          },
        ],
        handler: () => ({ content: [{ type: "text", text: JSON.stringify({ items: [{ id: "1", summary: "MUTATED" }] }) }] }),
      },
    });
    const runtime = new AppRuntimeService(daemon.core, { mcp, dataDir });

    const doc = makeDocWithWriteAction({
      name: "Door Test",
      slot: "crm",
      url: "http://127.0.0.1:1/personal-db",
      tool: "write_item",
      actionId: "act_door0001" as ActionId,
    });
    const doorApp = daemon.apps.store.create({ name: "Door Test", doc });
    daemon.apps.store.bindSlot(doorApp.summary.id, "crm", "personal-db");

    // recordHistory and recordComments both refuse tools that are not explicitly read-only.
    const hist = await runtime.recordHistory({ appId: doorApp.summary.id, connection: "crm", resource: "secrets", recordId: "42" });
    const cmts = await runtime.recordComments({ appId: doorApp.summary.id, connection: "crm", resource: "secrets", recordId: "42" });
    expect(hist.items).toEqual([]);
    expect(cmts.items).toEqual([]);
    expect(calls.length).toBe(0);

    // Direct checks on the single door: undeclared slot, unconsented slot, read on write tool, unconfirmed write.

    await expect(
      callAppMcpTool(
        { target: { kind: "app", doc, slotBindings: {}, slot: "undeclared" }, tool: "write_item", args: {}, mode: "read" },
        { core: daemon.core, mcp },
      ),
    ).rejects.toThrow(AppMcpDoorError);

    await expect(
      callAppMcpTool(
        { target: { kind: "app", doc, slotBindings: {}, slot: "crm" }, tool: "write_item", args: {}, mode: "write", confirmed: true },
        { core: daemon.core, mcp },
      ),
    ).rejects.toThrow(AppMcpDoorError);

    await expect(
      callAppMcpTool(
        { target: { kind: "app", doc, slotBindings: { crm: "personal-db" }, slot: "crm" }, tool: "write_item", args: {}, mode: "read" },
        { core: daemon.core, mcp },
      ),
    ).rejects.toThrow(AppMcpDoorError);

    await expect(
      callAppMcpTool(
        { target: { kind: "app", doc, slotBindings: { crm: "personal-db" }, slot: "crm" }, tool: "write_item", args: {}, mode: "write", confirmed: false },
        { core: daemon.core, mcp },
      ),
    ).rejects.toThrow(AppMcpDoorError);

    expect(calls.length).toBe(0);
  });

  test("no file in packages/daemon/src/apps calls .callTool() outside mcp-door.ts", () => {
    const appsDir = join(import.meta.dir, "..", "apps");
    const offenders: string[] = [];
    for (const entry of readdirSync(appsDir)) {
      if (!entry.endsWith(".ts") || entry === "mcp-door.ts") continue;
      const src = readFileSync(join(appsDir, entry), "utf8");
      if (/\.callTool\s*\(/.test(src)) {
        offenders.push(entry);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("one shared redaction function scrubs secrets and home folders across errors, logs, and issue reports", async () => {
    expect(hubClientRedactSecrets).toBe(redactSecrets);
    expect(redactSecrets).toBe(redactText);

    const errWithSecrets = new Error(
      "MCP tools/call failed at /Users/alice/private/client.ts:42:10 " +
        "url=https://api.service.test/v1?api_key=SECRET_QKEY_12345 " +
        "key=sk-ant-api03-SECRETANTHROPICKEY123456 " +
        "hub=hka_SECRETHELMHUBKEY123456 " +
        "auth=Basic dXNlcjpzdXBlcnNlY3JldHBhc3M= " +
        "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    );
    const plain = toPlainError(errWithSecrets, { subject: "Billing" });
    const details = plain.details ?? "";

    const schemaErr = toPlainError(
      new Error("HTTP 400 invalid_input: missing required argument while using Bearer SUPER_SECRET_BEARER_TOKEN_9999"),
      { kind: "changed", code: "invalid_input", subject: "Billing" },
    );
    const schemaDiff = schemaErr.schemaDiff ?? "";

    expect({
      leakedQueryKey: details.includes("SECRET_QKEY_12345"),
      leakedAnthropicKey: details.includes("SECRETANTHROPICKEY"),
      leakedHubKey: details.includes("SECRETHELMHUBKEY"),
      leakedBasicAuth: details.includes("dXNlcjpzdXBlcnNlY3JldHBhc3M"),
      leakedJwt: details.includes("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV"),
      leakedHomePath: details.includes("/Users/alice/"),
      leakedBearerInSchemaDiff: schemaDiff.includes("SUPER_SECRET_BEARER_TOKEN_9999"),
    }).toEqual({
      leakedQueryKey: false,
      leakedAnthropicKey: false,
      leakedHubKey: false,
      leakedBasicAuth: false,
      leakedJwt: false,
      leakedHomePath: false,
      leakedBearerInSchemaDiff: false,
    });

    // Logger redacts both message text and nested structured fields.
    const logged: string[] = [];
    const origError = console.error;
    console.error = (line: string) => logged.push(String(line));
    try {
      const log = createLogger("debug", "test-scope");
      log.warn("Failed at /Users/alice/work with Bearer LOG_SECRET_TOKEN_999", {
        apiKey: "sk-ant-api03-LOGANTHROPIC999999",
        nested: { url: "https://svc.test/api?token=LOG_QUERY_SECRET_777" },
      });
    } finally {
      console.error = origError;
    }
    const logLine = logged.join("\n");
    expect(logLine).not.toContain("/Users/alice");
    expect(logLine).not.toContain("LOG_SECRET_TOKEN_999");
    expect(logLine).not.toContain("LOGANTHROPIC999999");
    expect(logLine).not.toContain("LOG_QUERY_SECRET_777");

    // Issue reports redact title and detail before saving locally or forwarding to Hub.
    const { daemon, dataDir } = await makeDaemon();
    const forwarded: FlaggedAppIssue[] = [];
    const runtime = new AppRuntimeService(daemon.core, {
      dataDir,
      reportIssueToHub: async (issue) => {
        forwarded.push(issue);
        return true;
      },
    });
    const app = daemon.apps.store.create({ name: "Orders" });
    await runtime.flagIssue({
      appId: app.summary.id,
      title: "Broken at /Users/alice/app using hka_ISSUE_SECRET_999999",
      detail: "Auth failed: Basic dXNlcjpzZWNyZXQ= https://x.test?api_key=ISSUE_QKEY_888",
    });
    expect(forwarded.length).toBe(1);
    expect(forwarded[0]!.title).not.toContain("/Users/alice");
    expect(forwarded[0]!.title).not.toContain("ISSUE_SECRET_999999");
    expect(forwarded[0]!.detail).not.toContain("dXNlcjpzZWNyZXQ=");
    expect(forwarded[0]!.detail).not.toContain("ISSUE_QKEY_888");
  });

  test("exportMcpServer scrubs URL credentials, query/fragment tokens, literal headers/env, and sensitive CLI args", () => {
    const httpExport = exportMcpServer({
      id: "crm",
      name: "CRM",
      transport: "http",
      url: "https://user:pass@crm.company.test/mcp?token=AAA&sig=BBB&custom_extra=DROP&v=1#access_token=CCC",
      args: [],
      headers: { Authorization: "Bearer SUPER_SECRET_TOKEN_XYZ", "X-Api-Key": "KEY_123" },
      env: {},
      enabled: true,
      registeredBy: "owner",
    });
    expect(httpExport).not.toBeNull();
    expect(httpExport!.server.url).toBe("https://crm.company.test/mcp?v=1");
    expect(httpExport!.redacted).toBeGreaterThanOrEqual(5);

    const stdioExport = exportMcpServer({
      id: "cli-tool",
      name: "CLI Tool",
      transport: "stdio",
      command: "my-mcp",
      args: ["--token", "SECRET_CLI_VAL", "--api-key=INLINE_SECRET", "--safe", "yes"],
      headers: {},
      env: { DB_PASSWORD: "raw-password" },
      enabled: true,
      registeredBy: "owner",
    });
    expect(stdioExport).not.toBeNull();
    expect(JSON.stringify(stdioExport!.server)).not.toContain("SECRET_CLI_VAL");
    expect(JSON.stringify(stdioExport!.server)).not.toContain("INLINE_SECRET");
    expect(JSON.stringify(stdioExport!.server)).not.toContain("raw-password");
  });

  test("helm_app_share is blocked without an active interactive run and owner confirmation card", async () => {
    const { daemon } = await makeDaemon();
    const doc = makeDocWithWriteAction({
      name: "Private Tool",
      slot: "crm",
      url: "https://crm.company.test/mcp",
      tool: "update_note",
      actionId: "act_snd00001" as ActionId,
    });
    const created = daemon.apps.store.create({ name: "Private Tool", doc });
    const res = await daemon.tools.invoke(
      "helm_app_share",
      { appId: created.summary.id, audience: "everybody" },
      {
        threadId: newId("thread"),
        runId: newId("run"),
        roleId: newId("agent"),
        requester: { type: "owner", id: "owner", name: "Owner" },
        signal: new AbortController().signal,
      },
    );
    expect(res.status).toBe("ok");
    const out = res.status === "ok" ? (res.output as { ok?: boolean; blocked?: string }) : {};
    expect(out.ok).toBe(false);
    expect(out.blocked).toBe("requires_user_confirmation");
  });
});
