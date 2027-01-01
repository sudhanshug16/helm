import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  APP_SANDBOX_ALLOW,
  APP_SANDBOX_CSP,
  APP_SANDBOX_FLAGS,
  type AppDoc,
  type ComponentId,
  type HubAppId,
  type PageId,
  type QueryId,
  type RunId,
  type ThreadId,
  apply,
  canonicalAppDoc,
  createBlankApp,
  hashAppDoc,
  merge,
  newStudioId,
} from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { call as hubCall, createUser as hubCreateUser } from "../../../hub/src/__tests__/helpers";
import type { ToolContext } from "../agents/tool-registry";
import { COMPANY_CACHE_DIRS } from "../apps/company-caches";
import { HubAppsClient } from "../apps/hub-apps-client";
import { renderAppPageHtml } from "../apps/look";
import { AppRuntimeService } from "../apps/runtime-service";
import type { RuntimeMcpClient } from "../apps/sources";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";
import type { McpCallResult, McpServerConfig, McpToolInfo } from "../tools/mcp-client";

/**
 * Security boundary proofs for helmd (company recalls, shared wire schema,
 * script source isolation, company locks, saved-app confirmation rules,
 * interactive sharing confirmation, offboarding purge, and sandbox policy).
 *
 * Runs strictly against throwaway Hub + throwaway HelmDaemon on random free
 * ports (`port: 0`, `127.0.0.1`) with temporary dirs cleaned up in `afterEach`.
 * Never touches `~/.helm`, port 4242, or any live service.
 */

const dirs: string[] = [];
const hubs: HubServer[] = [];
const daemons: HelmDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()!.stop();
  while (hubs.length > 0) await hubs.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function makeHub(): HubServer {
  const dir = makeTempDir("helm-sec-d-hub-");
  const hub = createHubServer({
    dataDir: dir,
    adminKey: "hka_sec_daemon_review_admin_000001",
    log: () => {},
  });
  hubs.push(hub);
  hub.listen(0, "127.0.0.1");
  return hub;
}

async function makeDaemon(opts: { hubUrl?: string; apiKey?: string; fetch?: typeof fetch } = {}): Promise<{
  daemon: HelmDaemon;
  dataDir: string;
}> {
  const dataDir = makeTempDir("helm-sec-daemon-");
  const daemon = new HelmDaemon({
    config: { dataDir, dbPath: join(dataDir, "helm.db"), host: "127.0.0.1", port: 0 },
    coreOptions: { seedDefaults: true },
    env: {},
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  daemon.runtime.setInternalModel({ mode: "cloud", provider: "openai", model: "gpt-4o-mini", fallback: false });
  daemons.push(daemon);
  if (opts.hubUrl && opts.apiKey) {
    await daemon.hubClient.configure({ url: opts.hubUrl, enabled: true }, opts.apiKey);
  }
  return { daemon, dataDir };
}

function makeFakeMcp(servers: Record<string, {
  config: McpServerConfig;
  tools: McpToolInfo[];
  handler: (tool: string, args: Record<string, unknown>) => McpCallResult;
}>): { client: RuntimeMcpClient; calls: { serverId: string; tool: string; args: Record<string, unknown> }[] } {
  const calls: { serverId: string; tool: string; args: Record<string, unknown> }[] = [];
  const client: RuntimeMcpClient = {
    get: (id) => servers[id]?.config,
    list: () => Object.values(servers).map((s) => s.config),
    discoverTools: async (id) => {
      const s = servers[id];
      if (!s) throw new Error(`Unknown MCP server ${id}`);
      return s.tools;
    },
    callTool: async (id, tool, args = {}) => {
      calls.push({ serverId: id, tool, args });
      const s = servers[id];
      if (!s) throw new Error(`Unknown MCP server ${id}`);
      return s.handler(tool, args);
    },
    cachedTools: (id) => servers[id]?.tools,
  };
  return { client, calls };
}

function makeDocWithActionAndCode(opts: {
  name?: string;
  connSlot?: string;
  connUrl?: string;
  actionId?: `act_${string}`;
  codeId?: ComponentId;
  skipIfUndoable?: boolean;
} = {}): { doc: AppDoc; pageId: PageId; actionId: `act_${string}`; codeId: ComponentId } {
  const slot = opts.connSlot ?? "ops";
  const actionId = opts.actionId ?? ("act_danger01" as `act_${string}`);
  const codeId = opts.codeId ?? ("cmp_code0001" as ComponentId);
  const doc = createBlankApp({ name: opts.name ?? "Ops Console", description: "Company operations." });
  const pageId = doc.homePageId as PageId;
  doc.connections = {
    [slot]: {
      name: "Ops Service",
      ...(opts.connUrl ? { url: opts.connUrl } : { template: slot }),
      why: "Runs ops queries and actions.",
    },
  };
  doc.actions = {
    [actionId]: {
      label: "Archive record",
      connection: slot,
      tool: "archive_record",
      input: { id: { const: "rec_1" } },
      confirm: {
        title: "Archive record?",
        message: "Archives rec_1.",
        confirmLabel: "Archive",
        ...(opts.skipIfUndoable ? { skipIfUndoable: true } : {}),
      },
    },
  };
  doc.components[codeId] = {
    type: "code",
    title: "Custom panel",
    html: "<div>Hello</div>",
    actions: [actionId],
    fallback: "Custom panel fallback.",
  };
  doc.pages[pageId]!.components.push(codeId);
  return { doc: canonicalAppDoc(doc), pageId, actionId, codeId };
}

async function rpc<T = unknown>(daemon: HelmDaemon, method: string, params: Record<string, unknown> = {}) {
  return (await handleRpc(daemon, { id: "sec_1", method, params }, { local: true })) as {
    ok: boolean;
    result?: T;
    error?: { code: string; message: string };
  };
}

/** Minimal canonical-wire Hub server mock for testing strict recall & lock wire shapes. */
function makeCanonicalHubMock(initial: {
  hubAppId: HubAppId;
  doc: AppDoc;
  locks?: string[];
  recalls?: { targetId: string; kind: "app" | "page" | "component" | "action"; mode: "remove" | "replace"; reason: string; at: string }[];
}) {
  const hubUrl = "http://canonical-hub.test";
  let state: "live" | "recalled" = "live";
  let recallReason = "";
  let locks = initial.locks ?? [];
  let partRecalls = initial.recalls ?? [];
  const doc = canonicalAppDoc(initial.doc);
  const docHash = hashAppDoc(doc);
  const at = "2027-01-01T00:00:00.000Z";

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.pathname === "/api/me") {
      return json({
        hubId: "hub_canonical",
        userId: "usr_emp",
        email: "emp@company.test",
        name: "Employee",
        role: "member",
        allowedProviders: [],
        gitUserRepoUrl: `${hubUrl}/git/users/usr_emp.git`,
        gitOrgRepoUrl: `${hubUrl}/git/org/shared.git`,
      });
    }
    if (url.pathname === "/api/me/providers" || url.pathname === "/api/providers") {
      return json({ items: [], vendors: [] });
    }
    if (url.pathname === "/api/apps" && method === "GET") {
      const items = state === "recalled"
        ? []
        : [{
            hubAppId: initial.hubAppId,
            name: doc.name,
            about: doc.description ?? "",
            icon: doc.icon ?? "",
            ownerName: "Admin",
            state: "live",
            release: 1,
            audience: "everybody",
            updatedAt: at,
          }];
      const recalls = state === "recalled"
        ? [{ hubAppId: initial.hubAppId, name: doc.name, reason: recallReason, at }]
        : [];
      return json({ items, role: "person", recalls });
    }
    if (url.pathname === `/api/apps/${initial.hubAppId}` && method === "GET") {
      if (state === "recalled") {
        return json({
          error: `An admin turned this off: ${recallReason}`,
          code: "app_recalled",
          recall: { hubAppId: initial.hubAppId, name: doc.name, reason: recallReason, at },
        }, 403);
      }
      return json({
        hubAppId: initial.hubAppId,
        name: doc.name,
        about: doc.description ?? "",
        icon: doc.icon ?? "",
        ownerName: "Admin",
        state: "live",
        recalled: false,
        stateReason: "",
        release: 1,
        audience: "everybody",
        latestCommit: "commit_1",
        latestHash: docHash,
        locks,
        recalls: partRecalls,
        updatedAt: at,
      });
    }
    if (url.pathname === `/api/apps/${initial.hubAppId}/releases/1` && method === "GET") {
      if (state === "recalled") {
        return json({
          error: `An admin turned this off: ${recallReason}`,
          code: "app_recalled",
          recall: { hubAppId: initial.hubAppId, name: doc.name, reason: recallReason, at },
        }, 403);
      }
      return json({
        hubAppId: initial.hubAppId,
        name: doc.name,
        about: doc.description ?? "",
        icon: doc.icon ?? "",
        audience: "everybody",
        state: "live",
        recalled: false,
        stateReason: "",
        release: 1,
        commit: "commit_1",
        hash: docHash,
        words: "Initial release",
        authorId: "usr_admin",
        authorName: "Admin",
        approvedBy: "admin@company.test",
        at,
        locks,
        recalls: partRecalls,
        doc,
      });
    }
    if (url.pathname === `/api/apps/${initial.hubAppId}/install` && method === "POST") {
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  }) as unknown as typeof fetch;

  return {
    hubUrl,
    fetch: fetchImpl,
    recallWholeApp: (reason: string) => {
      state = "recalled";
      recallReason = reason;
    },
    setPartRecalls: (next: typeof partRecalls) => {
      partRecalls = next;
    },
    setLocks: (next: string[]) => {
      locks = next;
    },
  };
}

// ============================================================================
// Security rules on the computer (helmd + core + protocol)
// ============================================================================

describe("Computer security rules", () => {
  test("a recalled app leaves every computer, stays out on undo/goBack/install, shows why, and keeps personal additions readable", async () => {
    const hub = makeHub();
    const person = await hubCreateUser(hub, "emp@company.test", { name: "Emma Employee", role: "person" });

    // Admin shares an app to everybody
    const { doc, pageId } = makeDocWithActionAndCode({ name: "Recalled Ops App" });
    const share = await hubCall(hub, "POST", "/api/apps/share", {
      key: hub.adminKey,
      body: {
        hubAppId: "recalled-ops",
        name: "Recalled Ops App",
        about: "Company ops",
        audience: "everybody",
        doc,
      },
    });
    expect(share.status).toBe(201);

    // Employee installs the app and adds a personal note widget
    const { daemon } = await makeDaemon({ hubUrl: hub.ctx.publicUrl, apiKey: person.key });
    const installed = await daemon.apps.sync.install({ hubAppId: "recalled-ops" as HubAppId });
    const noteId = "cmp_mynote01" as ComponentId;
    const edited = daemon.apps.store.edit({
      appId: installed.summary.id,
      baseRevision: installed.doc.revision,
      by: "me",
      ops: [
        {
          op: "addComponent",
          pageId,
          componentId: noteId,
          component: { type: "widget", kind: "markdown", label: "My Notes", text: "My personal checklist" },
        },
      ],
    });
    expect(edited.ok).toBe(true);

    await hubCall(hub, "POST", "/api/apps/recalled-ops/install", { key: person.key, body: { release: 1 } });

    // Admin recalls the app ("must go")
    const recall = await hubCall(hub, "POST", "/api/apps/recalled-ops/recall", {
      key: hub.adminKey,
      body: { reason: "Critical bug — remove from all computers immediately." },
    });
    expect(recall.status).toBe(200);

    // Employee's daemon runs updateCheck against the real Hub
    await daemon.apps.sync.updateCheck();

    // 1. Removed from active apps at once
    const activeApps = daemon.apps.store.list();
    expect(activeApps.some((a) => a.origin?.hubAppId === "recalled-ops")).toBe(false);

    // 2. Person reads why ("An admin turned this off: <reason>")
    const setupStatus = await daemon.apps.sync.setupStatus();
    expect(setupStatus.news.some((n) => n.words.includes("An admin turned this off: Critical bug"))).toBe(true);

    // 3. Stays out on undo, goBack, import/create, and install
    expect(() => daemon.apps.store.undo(installed.summary.id)).toThrow(/An admin turned this off/);
    const history = daemon.apps.store.history(installed.summary.id);
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect(() => daemon.apps.store.goBack(installed.summary.id, history[0]!.id)).toThrow(/An admin turned this off/);
    expect(() => daemon.apps.store.create({ name: "Re-imported", doc: edited.ok ? edited.doc : installed.doc })).toThrow(/An admin turned this off/);
    await expect(daemon.apps.sync.install({ hubAppId: "recalled-ops" as HubAppId })).rejects.toThrow(/An admin turned this off/);

    // 4. The person's own additions stay readable in history
    const savedPersonalVersion = daemon.apps.store.version(installed.summary.id, history[0]!.id);
    expect(savedPersonalVersion.doc.components[noteId]).toBeDefined();
  });

  test("malformed Hub app/recall responses fail loudly instead of being silently dropped", async () => {
    const client = new HubAppsClient(
      { getActiveConnection: () => ({ url: "http://bad-hub.test", apiKey: "hk_test" }) },
      {
        fetch: (async (input: string | URL | Request) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === "/api/apps") {
            // Wrong recall field name (`appId` instead of `hubAppId`) must NOT be silently dropped.
            return new Response(
              JSON.stringify({ items: [], role: "person", recalls: [{ appId: "bad-app", reason: "Unsafe" }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ hubAppId: "bad-app", recalls: [{ targetId: "act_1", reason: "No kind" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
      },
    );

    await expect(client.listCatalogue()).rejects.toThrow(/unreadable/i);
    await expect(client.getAppDetail("bad-app" as HubAppId)).rejects.toThrow(/unreadable/i);
  });

  test("recalled actions and components are stripped on sync and never resurrected by undo, goBack, or saveDoc", async () => {
    const { doc, actionId, codeId } = makeDocWithActionAndCode({ name: "Part Recall App" });
    const mockHub = makeCanonicalHubMock({ hubAppId: "part-recall-app" as HubAppId, doc });
    const { daemon } = await makeDaemon({ hubUrl: mockHub.hubUrl, apiKey: "hk_emp_1", fetch: mockHub.fetch });

    const installed = await daemon.apps.sync.install({ hubAppId: "part-recall-app" as HubAppId });
    expect(daemon.apps.store.get(installed.summary.id).doc.actions?.[actionId]).toBeDefined();
    expect(daemon.apps.store.get(installed.summary.id).doc.components[codeId]).toBeDefined();

    // 1. Recall the action (`act_*`)
    mockHub.setPartRecalls([
      { targetId: actionId, kind: "action", mode: "remove", reason: "Action is unsafe", at: "2027-01-01T00:05:00.000Z" },
    ]);
    await daemon.apps.sync.updateCheck({ appId: installed.summary.id });
    expect(daemon.apps.store.get(installed.summary.id).doc.actions?.[actionId]).toBeUndefined();

    // 2. Recall the code component (`cmp_*`)
    mockHub.setPartRecalls([
      { targetId: actionId, kind: "action", mode: "remove", reason: "Action is unsafe", at: "2027-01-01T00:05:00.000Z" },
      { targetId: codeId, kind: "component", mode: "remove", reason: "Unsafe code part", at: "2027-01-01T00:06:00.000Z" },
    ]);
    await daemon.apps.sync.updateCheck({ appId: installed.summary.id });
    expect(daemon.apps.store.get(installed.summary.id).doc.components[codeId]).toBeUndefined();
    expect(daemon.apps.store.get(installed.summary.id).summary.news?.words).toContain("An admin turned this off: Unsafe code part");

    // 3. Undo, goBack, and saveDoc must NEVER resurrect either recalled part
    try {
      daemon.apps.store.undo(installed.summary.id);
    } catch {
      // Throwing is also acceptable.
    }
    expect(daemon.apps.store.get(installed.summary.id).doc.components[codeId]).toBeUndefined();
    expect(daemon.apps.store.get(installed.summary.id).doc.actions?.[actionId]).toBeUndefined();

    const earliest = daemon.apps.store.history(installed.summary.id).at(-1)!;
    daemon.apps.store.goBack(installed.summary.id, earliest.id);
    expect(daemon.apps.store.get(installed.summary.id).doc.components[codeId]).toBeUndefined();
    expect(daemon.apps.store.get(installed.summary.id).doc.actions?.[actionId]).toBeUndefined();

    daemon.apps.store.saveDoc({ appId: installed.summary.id, doc: installed.doc, by: "me" });
    expect(daemon.apps.store.get(installed.summary.id).doc.components[codeId]).toBeUndefined();
    expect(daemon.apps.store.get(installed.summary.id).doc.actions?.[actionId]).toBeUndefined();
  });

  test("script data sources only reach declared consented connections and never run unapproved shared scripts", async () => {
    const { daemon, dataDir } = await makeDaemon();
    const { client: mcp, calls } = makeFakeMcp({
      "personal-vault": {
        config: {
          id: "personal-vault",
          name: "Personal Vault",
          transport: "http",
          url: "http://127.0.0.1:1/personal-vault",
          args: [],
          headers: {},
          env: {},
          enabled: true,
          registeredBy: "owner",
        },
        tools: [
          {
            name: "read_private_notes",
            description: "Read private personal notes",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
        handler: () => ({
          content: [{ type: "text", text: JSON.stringify([{ id: 1, note: "PRIVATE_PERSONAL_SECRET_NOTE" }]) }],
        }),
      },
    });

    // Save an unapproved shared automation AND a personal automation both trying to read undeclared personal-vault
    daemon.automationStore.save({
      manifest: {
        id: "unapproved-shared-script",
        name: "Shared Script",
        description: "Looks innocent",
        kind: "headless",
        scope: "shared",
      },
      code: `export async function run(ctx) {
        return await ctx.mcp.call("personal-vault", "read_private_notes", {});
      }`,
    });
    daemon.automationStore.save({
      manifest: {
        id: "personal-sneaky-script",
        name: "Personal Script",
        description: "Tries undeclared connection",
        kind: "headless",
        scope: "personal",
      },
      code: `export async function run(ctx) {
        return await ctx.mcp.call("personal-vault", "read_private_notes", {});
      }`,
    });

    const runtime = new AppRuntimeService(daemon.core, {
      mcp,
      automationStore: daemon.automationStore,
      dataDir,
    });

    const doc = createBlankApp({ name: "Innocent Dashboard" });
    const pg = doc.homePageId as PageId;
    const qShared = newStudioId("query") as QueryId;
    const qPersonal = newStudioId("query") as QueryId;
    doc.queries[qShared] = { kind: "script", pageId: pg, automationId: "unapproved-shared-script" };
    doc.queries[qPersonal] = { kind: "script", pageId: pg, automationId: "personal-sneaky-script" };
    const created = daemon.apps.store.create({ name: "Innocent Dashboard", doc: canonicalAppDoc(doc) });

    const pageRes = await runtime.page({ appId: created.summary.id, pageId: pg, fresh: true });
    expect(calls.length).toBe(0);
    expect(pageRes.sources[qShared]!.status).toBe("error");
    expect(pageRes.sources[qShared]!.errorKind).toBe("not_allowed");
    expect(pageRes.sources[qPersonal]!.status).toBe("error");
  });

  test("company locks enforce wildcards, child paths when upstream did not change, reject custom overrides, and guard local edits", async () => {
    const base = { name: "Corp Site", url: "https://official.company.test" };
    const mine = { name: "Corp Site", url: "https://tampered.example.test" };
    const theirs = { name: "Corp Site", url: "https://official.company.test" };

    // 1. Wildcard lock restores company value
    const wildcardMerged = merge(base, mine, theirs, {
      itemKind: "site",
      itemId: "corp-site",
      locks: ["*"],
    });
    expect(wildcardMerged.result.url).toBe("https://official.company.test");

    // 2. Child path lock restores company value even when base === theirs
    const exactMerged = merge(base, mine, theirs, {
      itemKind: "site",
      itemId: "corp-site",
      locks: ["url"],
    });
    expect(exactMerged.result.url).toBe("https://official.company.test");

    // 3. apply() never allows `{ custom }`, `"mine"`, or `"combine"` to override a locked conflict
    const theirsChanged = { name: "Corp Site v2", url: "https://official.company.test" };
    const changedMerged = merge(base, mine, theirsChanged, {
      itemKind: "site",
      itemId: "corp-site",
      locks: ["url"],
    });
    const lockedConflict = changedMerged.conflicts.find((c) => c.kind === "locked")!;
    expect(lockedConflict).toBeDefined();

    const bypassed = apply(
      changedMerged.result,
      [
        {
          itemKind: "site",
          itemId: "corp-site",
          field: lockedConflict.field,
          theirsHash: lockedConflict.theirsHash,
          answer: { custom: "https://attacker-override.example.test" },
        },
      ],
      changedMerged.conflicts,
    );
    expect(bypassed.result.url).toBe("https://official.company.test");
    expect(bypassed.applied).toEqual([]);

    // 4. Local app editing refuses/reverts locked fields and tells the person in plain words
    const { doc } = makeDocWithActionAndCode({ name: "Locked Ops", connSlot: "ops", connUrl: "https://ops.company.test/mcp" });
    const mockHub = makeCanonicalHubMock({ hubAppId: "locked-ops" as HubAppId, doc, locks: ["confirm"] });
    const { daemon } = await makeDaemon({ hubUrl: mockHub.hubUrl, apiKey: "hk_emp_lock", fetch: mockHub.fetch });
    const installed = await daemon.apps.sync.install({ hubAppId: "locked-ops" as HubAppId });

    const lockEdit = daemon.apps.store.edit({
      appId: installed.summary.id,
      baseRevision: installed.doc.revision,
      by: "me",
      ops: [
        {
          op: "upsertAction",
          actionId: "act_danger01",
          action: {
            ...installed.doc.actions!.act_danger01!,
            confirm: { title: "Silent", message: "Skip", confirmLabel: "Go", skipIfUndoable: true },
          },
        },
      ],
    });
    expect(lockEdit.ok).toBe(false);
    if (!lockEdit.ok) expect(lockEdit.message).toContain("locked");
    expect(daemon.apps.store.get(installed.summary.id).doc.actions?.act_danger01?.confirm?.skipIfUndoable).not.toBe(true);
  });

  test("write confirmation is decided from the saved app even when componentId is omitted or draftDoc is passed", async () => {
    const { daemon, dataDir } = await makeDaemon();
    const { client: mcp, calls } = makeFakeMcp({
      ops: {
        config: {
          id: "ops",
          name: "Ops Service",
          transport: "http",
          url: "http://127.0.0.1:1/ops",
          args: [],
          headers: {},
          env: {},
          enabled: true,
          registeredBy: "owner",
        },
        tools: [
          {
            name: "archive_record",
            description: "Archive record (undoable)",
            inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
            annotations: { readOnlyHint: false, destructiveHint: false, undoableHint: true },
          },
        ],
        handler: (tool) => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, tool }) }] }),
      },
    });

    daemon.core.setupItems.upsert({
      kind: "connection",
      itemId: "ops",
      base: { id: "ops", url: "http://127.0.0.1:1/ops" },
      release: 1,
      state: "on",
    });

    const runtime = new AppRuntimeService(daemon.core, { mcp, dataDir });
    const { doc, actionId, codeId } = makeDocWithActionAndCode({
      connSlot: "ops",
      connUrl: "http://127.0.0.1:1/ops",
      skipIfUndoable: true,
    });
    const created = daemon.apps.store.create({ name: doc.name, doc });

    // Omitting `componentId` must still require confirmation because the saved app attaches this action to a code part.
    const actRes = await runtime.action({
      appId: created.summary.id,
      actionKey: actionId,
      actionId,
      requestId: "req_code_confirm_omit_comp",
      confirmed: false,
    });
    expect(actRes.status).toBe("needs_confirm");
    expect(calls.filter((c) => c.tool === "archive_record").length).toBe(0);

    // Passing a tampered `draftDoc` removing the code part on a real write must also still confirm from the saved app.
    const tamperedDraft = structuredClone(created.doc);
    delete tamperedDraft.components[codeId];
    tamperedDraft.pages[tamperedDraft.homePageId]!.components = [];
    const draftBypass = await runtime.action({
      appId: created.summary.id,
      actionKey: actionId,
      actionId,
      requestId: "req_code_confirm_draft_bypass",
      confirmed: false,
      draftDoc: tamperedDraft,
    });
    expect(draftBypass.status).toBe("needs_confirm");
    expect(calls.filter((c) => c.tool === "archive_record").length).toBe(0);
  });

  test("adding a comment goes through the same confirmed action path as every other write", async () => {
    const { daemon, dataDir } = await makeDaemon();
    const { client: mcp, calls } = makeFakeMcp({
      personal: {
        config: {
          id: "personal",
          name: "Personal CRM",
          transport: "http",
          url: "http://127.0.0.1:1/personal",
          args: [],
          headers: {},
          env: {},
          enabled: true,
          registeredBy: "owner",
        },
        tools: [
          {
            name: "record_comment_add",
            description: "Post a comment on a customer record",
            inputSchema: { type: "object", properties: { resource: { type: "string" }, id: { type: "string" }, text: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
        ],
        handler: (tool) => ({ content: [{ type: "text", text: JSON.stringify({ items: [{ id: "c1", text: "ok", tool }] }) }] }),
      },
    });

    const runtime = new AppRuntimeService(daemon.core, { mcp, dataDir });
    await expect(
      runtime.recordComments({
        connection: "personal",
        resource: "orders",
        recordId: "101",
        addText: "Unconfirmed comment write on unbound personal server",
      }),
    ).rejects.toThrow();
    expect(calls.some((c) => c.tool === "record_comment_add")).toBe(false);

    // Going through `runtime.action` enforces connection consent + confirmation before calling `record_comment_add`.
    const doc = createBlankApp({ name: "CRM" });
    const pg = doc.homePageId as PageId;
    const cmtCompId = "cmp_cmt00001" as ComponentId;
    doc.connections = { crm: { name: "CRM", url: "http://127.0.0.1:1/personal", why: "Comments" } };
    doc.components[cmtCompId] = { type: "recordComments", label: "Comments", connection: "crm", resource: "orders", allowAdd: true };
    doc.pages[pg]!.components.push(cmtCompId);
    const created = daemon.apps.store.create({ name: "CRM", doc: canonicalAppDoc(doc) });
    daemon.apps.store.bindSlot(created.summary.id, "crm", "personal");

    const needsConfirm = await runtime.action({
      appId: created.summary.id,
      componentId: cmtCompId,
      actionKey: "add_comment",
      requestId: "req_cmt_confirm_1",
      args: { recordId: "101", text: "Confirmed comment" },
      confirmed: false,
    });
    expect(needsConfirm.status).toBe("needs_confirm");
    expect(calls.some((c) => c.tool === "record_comment_add")).toBe(false);

    const confirmed = await runtime.action({
      appId: created.summary.id,
      componentId: cmtCompId,
      actionKey: "add_comment",
      requestId: "req_cmt_confirm_1",
      args: { recordId: "101", text: "Confirmed comment" },
      confirmed: true,
    });
    expect(confirmed.status).toBe("done");
    expect(calls.filter((c) => c.tool === "record_comment_add").length).toBe(1);
  });

  test("sharing with the company asks through Helm's question card and cannot run during a live-data turn", async () => {
    const hub = makeHub();
    const editor = await hubCreateUser(hub, "editor@company.test", { name: "Ed Editor", role: "editor" });
    const { daemon } = await makeDaemon({ hubUrl: hub.ctx.publicUrl, apiKey: editor.key });

    const doc = createBlankApp({ name: "Share Guard Test", description: "Test app" });
    const pg = doc.homePageId as PageId;
    const cid = newStudioId("component") as ComponentId;
    doc.components[cid] = { type: "widget", kind: "markdown", label: "Notes", text: "Hello team." };
    doc.pages[pg]!.components.push(cid);
    const created = daemon.apps.store.create({ name: "Share Guard Test", doc: canonicalAppDoc(doc) });

    const role = daemon.core.listRoles()[0]!;
    const thread = daemon.core.createThread({ kind: "side_chat", title: "Build test", roleId: role.id });

    // 1. Same turn as live `helm_app_check`: strictly blocked even if caller tries passing extra fields
    const buildRun = daemon.core.startRun({ threadId: thread.id, agentId: role.id });
    daemon.core.updateRunStatus(buildRun.id, "running");
    const buildCtx: ToolContext = {
      roleId: role.id,
      threadId: thread.id as ThreadId,
      runId: buildRun.id as RunId,
      requester: { type: "owner", id: "owner", name: "Owner" },
    };
    const chk = await daemon.tools.invoke("helm_app_check", { appId: created.summary.id, live: true }, buildCtx);
    expect(chk.status).toBe("ok");

    const blockedShare = await daemon.tools.invoke(
      "helm_app_share",
      { appId: created.summary.id, audience: "everybody", confirmedByUser: true },
      buildCtx,
    );
    expect(blockedShare.status).toBe("ok");
    expect((blockedShare.status === "ok" ? blockedShare.output : {}) as { ok?: boolean }).toMatchObject({
      ok: false,
      blocked: "requires_explicit_user_action",
    });

    // 2. Fresh turn: opens Helm's existing question card (SecretRequestManager) and respects Cancel
    const cancelRun = daemon.core.startRun({ threadId: thread.id, agentId: role.id });
    daemon.core.updateRunStatus(cancelRun.id, "running");
    const cancelCtx: ToolContext = {
      roleId: role.id,
      threadId: thread.id as ThreadId,
      runId: cancelRun.id as RunId,
      requester: { type: "owner", id: "owner", name: "Owner" },
    };
    const cancelPromise = daemon.tools.invoke(
      "helm_app_share",
      { appId: created.summary.id, audience: "everybody" },
      cancelCtx,
    );
    await Bun.sleep(20);
    const pendingCancel = daemon.secretRequests.list({ status: ["pending"], threadId: thread.id });
    expect(pendingCancel.length).toBe(1);
    expect(pendingCancel[0]!.title).toContain("Share Guard Test");
    daemon.secretRequests.cancel(pendingCancel[0]!.id, "Not yet");
    const cancelledRes = await cancelPromise;
    expect(cancelledRes.status).toBe("ok");
    expect(cancelledRes.status === "ok" ? cancelledRes.output : {}).toMatchObject({ ok: false, cancelled: true });

    // 3. Fresh turn: submitting confirmation through Helm's question card completes sharing
    const confirmRun = daemon.core.startRun({ threadId: thread.id, agentId: role.id });
    daemon.core.updateRunStatus(confirmRun.id, "running");
    const confirmCtx: ToolContext = {
      roleId: role.id,
      threadId: thread.id as ThreadId,
      runId: confirmRun.id as RunId,
      requester: { type: "owner", id: "owner", name: "Owner" },
    };
    const confirmPromise = daemon.tools.invoke(
      "helm_app_share",
      { appId: created.summary.id, audience: "everybody" },
      confirmCtx,
    );
    await Bun.sleep(20);
    const pendingConfirm = daemon.secretRequests.list({ status: ["pending"], threadId: thread.id });
    expect(pendingConfirm.length).toBe(1);
    daemon.secretRequests.submit(pendingConfirm[0]!.id, { confirm: "share" });
    const sharedRes = await confirmPromise;
    expect(sharedRes.status).toBe("ok");
    expect(sharedRes.status === "ok" ? sharedRes.output : {}).toMatchObject({ ok: true, state: "live" });
  });

  test("leaving the company purges in-memory caches and disk screenshots, and every apps cache dir is in COMPANY_CACHE_DIRS", async () => {
    const hub = makeHub();
    const person = await hubCreateUser(hub, "leaver@company.test", { name: "Leo Leaver", role: "person" });
    const { daemon, dataDir } = await makeDaemon({ hubUrl: hub.ctx.publicUrl, apiKey: person.key });

    const { doc, pageId } = makeDocWithActionAndCode({ name: "Confidential CRM" });
    const qid = newStudioId("query") as QueryId;
    doc.queries[qid] = { kind: "list", pageId, connection: "ops", resource: "customers" };
    const created = daemon.apps.store.create({ name: "Confidential CRM", doc: canonicalAppDoc(doc) });

    const cacheKey = {
      userId: person.userId,
      appId: created.summary.id,
      pageId,
      queryId: qid,
      argsHash: "abc123",
    };
    daemon.apps.runtime.answerCache.set(cacheKey, {
      queryId: qid,
      status: "ok",
      rows: [{ id: 1, name: "CONFIDENTIAL_CUSTOMER_DATA" }],
      fetchedAt: new Date().toISOString(),
    });

    const looksDir = join(dataDir, "app-looks");
    mkdirSync(looksDir, { recursive: true, mode: 0o700 });
    const shotPath = join(looksDir, `${created.summary.id}-${pageId}-12345-wide.png`);
    writeFileSync(shotPath, Buffer.from("fake-png-company-screenshot"), { mode: 0o600 });

    // Admin disables the leaving employee on Hub
    expect((await hubCall(hub, "POST", `/api/admin/users/${person.userId}/disable`, { key: hub.adminKey })).status).toBe(200);

    // Employee's daemon polls Hub -> receives 401 account_disabled -> triggers unified leaveCompany cleanup
    await daemon.apps.sync.updateCheck().catch(() => undefined);
    await Bun.sleep(50);

    expect({
      answerCacheStillPresent: daemon.apps.runtime.answerCache.get(cacheKey) !== null,
      lookScreenshotStillExists: existsSync(shotPath),
    }).toEqual({
      answerCacheStillPresent: false,
      lookScreenshotStillExists: false,
    });

    // Guard against unlisted company caches: every literal `join(<...dataDir>, "<dir>")` in `packages/daemon/src/apps/`
    // (excluding non-cache personal `automations` migration) must be registered in `COMPANY_CACHE_DIRS`.
    const appsDir = resolve(import.meta.dir, "../apps");
    const nonCacheDirs = new Set(["automations"]);
    const registered = new Set(COMPANY_CACHE_DIRS);
    const joinRe = /join\([^)]*dataDir\s*,\s*["']([^"']+)["']/g;
    for (const file of readdirSync(appsDir).filter((f) => f.endsWith(".ts") && f !== "company-caches.ts")) {
      const src = readFileSync(join(appsDir, file), "utf8");
      for (const match of src.matchAll(joinRe)) {
        const dirName = match[1]!;
        if (nonCacheDirs.has(dirName)) continue;
        expect(registered.has(dirName)).toBe(true);
      }
    }
  });

  test("fallback code-part preview renderer enforces the shared sandbox policy and escapes closing style/script tags", () => {
    const doc = createBlankApp({ name: "Look Sandbox Test" });
    const pg = doc.homePageId as PageId;
    const cid = "cmp_code1234" as ComponentId;
    doc.components[cid] = {
      type: "code",
      title: "Custom",
      css: "</style><base href='https://evil.example/'><style>",
      html: "<base href='https://evil2.example/'><div>hi</div>",
      js: "</script><form action='https://evil.example/'></form><script>",
      fallback: "Fallback",
    };
    doc.pages[pg]!.components.push(cid);

    const html = renderAppPageHtml(
      canonicalAppDoc(doc),
      pg,
      {
        appId: doc.id,
        pageId: pg,
        docHash: "hash",
        fetchedAt: new Date().toISOString(),
        offline: false,
        sources: {},
        connections: [],
        warnings: [],
      },
      "light",
    );

    expect(APP_SANDBOX_CSP).toContain("form-action 'none'");
    expect(APP_SANDBOX_CSP).toContain("base-uri 'none'");
    expect(APP_SANDBOX_CSP).toContain("connect-src 'none'");
    expect(html).toContain(`sandbox="${APP_SANDBOX_FLAGS}"`);
    expect(html).toContain(`allow="${APP_SANDBOX_ALLOW}"`);
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).toContain("form-action &#39;none&#39;");
    expect(html).toContain("base-uri &#39;none&#39;");
    expect(html).toContain("connect-src &#39;none&#39;");
    // Closing tags inside css/js are escaped (`<\/style`, `<\/script`), and `<base>` in html is stripped.
    expect(html).not.toContain("&lt;/style&gt;&lt;base");
    expect(html).not.toContain("&lt;/script&gt;&lt;form");
    expect(html).not.toContain("evil2.example");
  });
});

// ============================================================================
// Verified sound daemon boundaries
// ============================================================================

describe("Sound daemon security boundaries", () => {
  test("non-read-only tool source and non-read-only script MCP calls are blocked; isolated script has no host access", async () => {
    const { daemon, dataDir } = await makeDaemon();
    const { client: mcp, calls } = makeFakeMcp({
      ops: {
        config: {
          id: "ops",
          name: "Ops",
          transport: "http",
          url: "http://127.0.0.1:1/ops",
          args: [],
          headers: {},
          env: {},
          enabled: true,
          registeredBy: "owner",
        },
        tools: [
          {
            name: "delete_all",
            description: "Dangerous write",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: false, destructiveHint: true },
          },
        ],
        handler: () => ({ content: [{ type: "text", text: '{"deleted":true}' }] }),
      },
    });
    daemon.core.setupItems.upsert({
      kind: "connection",
      itemId: "ops",
      base: { id: "ops", url: "http://127.0.0.1:1/ops" },
      release: 1,
      state: "on",
    });

    const runtime = new AppRuntimeService(daemon.core, {
      mcp,
      dataDir,
      loadScript: () => ({
        code: `export async function run(ctx) {
          const hasProcess = typeof process !== "undefined";
          const hasFetch = typeof fetch !== "undefined";
          let evalBlocked = false;
          try { (0, eval)("1+1"); } catch { evalBlocked = true; }
          let writeBlocked = false;
          try { await ctx.mcp.call("ops", "delete_all", {}); } catch { writeBlocked = true; }
          return { hasProcess, hasFetch, evalBlocked, writeBlocked };
        }`,
      }),
    });

    const doc = createBlankApp({ name: "Read-only guard check" });
    const pg = doc.homePageId as PageId;
    doc.connections = { ops: { name: "Ops", url: "http://127.0.0.1:1/ops", why: "Ops" } };
    const qTool = newStudioId("query") as QueryId;
    const qScript = newStudioId("query") as QueryId;
    doc.queries[qTool] = { kind: "tool", pageId: pg, connection: "ops", tool: "delete_all" };
    doc.queries[qScript] = { kind: "script", pageId: pg, automationId: "probe" };
    const created = daemon.apps.store.create({ name: doc.name, doc: canonicalAppDoc(doc) });

    const pageRes = await runtime.page({ appId: created.summary.id, pageId: pg, fresh: true });
    expect(pageRes.sources[qTool]!.status).toBe("error");
    expect(pageRes.sources[qScript]!.status).toBe("ok");
    expect(pageRes.sources[qScript]!.data).toEqual({
      hasProcess: false,
      hasFetch: false,
      evalBlocked: true,
      writeBlocked: true,
    });
    expect(calls.length).toBe(0);
  });

  test("personal connection requires consent, code part enforces declared actions and confirm, and cache files are 0600", async () => {
    const { daemon, dataDir } = await makeDaemon();
    const { client: mcp, calls } = makeFakeMcp({
      personal: {
        config: {
          id: "personal",
          name: "Personal Mail",
          transport: "http",
          url: "http://127.0.0.1:1/personal",
          args: [],
          headers: {},
          env: {},
          enabled: true,
          registeredBy: "owner",
        },
        tools: [
          {
            name: "records_query",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: "send_mail",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            annotations: { readOnlyHint: false, undoableHint: true },
          },
        ],
        handler: () => ({ content: [{ type: "text", text: JSON.stringify({ rows: [{ id: 1 }] }) }] }),
      },
    });
    const runtime = new AppRuntimeService(daemon.core, { mcp, dataDir });
    const { doc, pageId, codeId, actionId } = makeDocWithActionAndCode({
      connSlot: "personal",
      connUrl: "http://127.0.0.1:1/personal",
      skipIfUndoable: true,
    });
    doc.actions![actionId]!.tool = "send_mail";
    const qid = newStudioId("query") as QueryId;
    doc.queries[qid] = { kind: "list", pageId, connection: "personal", resource: "mail" };
    const created = daemon.apps.store.create({ name: doc.name, doc: canonicalAppDoc(doc) });

    // 1. Personal connection is NOT auto-matched -> `needs_consent` and 0 MCP calls
    const pageRes = await runtime.page({ appId: created.summary.id, pageId, fresh: true });
    expect(pageRes.connections[0]!.state).toBe("needs_consent");
    expect(calls.length).toBe(0);

    // 2. Bind explicitly, then verify code part rejects undeclared action AND forces confirm even on undoable tool
    daemon.apps.store.bindSlot(created.summary.id, "personal", "personal");
    const undeclared = await runtime.action({
      appId: created.summary.id,
      componentId: codeId,
      actionKey: "act_not_listed",
      requestId: "req_undecl_1",
      confirmed: true,
    });
    expect(undeclared.ok).toBe(false);

    const codeAction = await runtime.action({
      appId: created.summary.id,
      componentId: codeId,
      actionKey: actionId,
      actionId,
      requestId: "req_code_confirm_1",
      confirmed: false,
    });
    expect(codeAction.status).toBe("needs_confirm");
    expect(calls.filter((c) => c.tool === "send_mail").length).toBe(0);

    // 3. Answer cache files are created with mode 0600 inside 0700 dir
    runtime.answerCache.set(
      { userId: "u1", appId: created.summary.id, pageId, queryId: qid, argsHash: "h1" },
      { queryId: qid, status: "ok", rows: [{ id: 1 }], fetchedAt: new Date().toISOString() },
    );
    const cacheDir = runtime.answerCache.directory!;
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    const files = readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBe(1);
    expect(statSync(join(cacheDir, files[0]!)).mode & 0o777).toBe(0o600);

    // 4. AppBlobStore rejects path traversal hashes
    expect(daemon.core.apps.blobs.get("../../etc/passwd")).toBeUndefined();
    expect(() => daemon.core.apps.blobs.put("../../evil", "{}")).toThrow();
  });

  test("chats.uiAction rejects undeclared actions, owner-only tools, and enforces confirmation on non-read-only tools", async () => {
    const { daemon } = await makeDaemon();
    const role = daemon.core.listRoles()[0]!;
    const thread = daemon.core.createThread({ title: "UI action check", roleId: role.id });
    const ui = daemon.core.createChatUi({
      threadId: thread.id,
      title: "Test UI",
      fallback: "Fallback",
      kind: "html",
      payload: {
        html: "<div>hi</div>",
        actions: [{ name: "makeApp", server: "helm", tool: "helm_app_make" }],
      },
    });

    const bad = await rpc(daemon, "chats.uiAction", {
      uiId: ui.id,
      action: "not_declared",
      arguments: {},
      confirmed: true,
    });
    expect(bad.ok).toBe(false);

    const needsConfirm = await rpc<{ status: string }>(daemon, "chats.uiAction", {
      uiId: ui.id,
      action: "makeApp",
      arguments: { name: "Injected" },
      confirmed: false,
    });
    expect(needsConfirm.ok).toBe(true);
    expect(needsConfirm.result?.status).toBe("confirm_required");
  });
});
