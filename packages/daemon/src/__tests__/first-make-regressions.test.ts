import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_SCHEMA_VERSION,
  buildMakeItLivePrompt,
  canonicalAppDoc,
  createBlankApp,
  findLocalOnlyAppFields,
  formatFrozenShareWarning,
  newStudioId,
  normalizeQueryResult,
  prepareAppDocForSharing,
  prettyAppJson,
  readField,
  staticCheckApp,
  type AppDoc,
  type AppId,
  type ChatUi,
  type ChatUiId,
  type ChatUiSourceRef,
  type ComponentId,
  type ItemId,
  type PageId,
  type QueryId,
  type StudioRow,
  type ThreadId,
} from "@helm/protocol";
import { appRepoPath, commitFilesFastImport, ensureHookedBareRepo, inspectAndAssembleAppCommit } from "../../../hub/src/apps-git";
import { createHubServer } from "../../../hub/src/server";
import { HelmDaemon } from "../server";
import { chatUiToAppDoc, keepChatUiAsApp, parseMetricDisplay } from "../agents/app-tools";
import { formatStatHeadline, htmlReadsRuntimeData, verifyColumnMatchesRows } from "../agents/live-proof";
import { buildSharePreviewPageResult, renderAppPageHtml } from "../apps/look";
import { createLaundryMcpServer } from "./fixtures/laundry-mcp";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function sampleOrdersApp(name = "FreshFold Orders Desk"): AppDoc {
  const appId = "app_testorders01" as AppId;
  const home = "pg_home0001" as PageId;
  const qList = "qry_orders01" as QueryId;
  const tbl = "cmp_tbl0001" as ComponentId;
  return canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name,
    description: "Daily intake and delivery queue.",
    revision: 0,
    connections: {
      laundry: { name: "FreshFold Laundry", url: "http://127.0.0.1:9999/mcp", why: "Reads orders" },
    },
    homePageId: home,
    pages: {
      [home]: {
        name: "Orders",
        components: [tbl],
        emptyText: "No orders.",
        errorText: "Could not load orders.",
      },
    },
    components: {
      [tbl]: {
        type: "table",
        title: "Orders",
        query: qList,
        columns: [
          { id: "itm_col0001" as ItemId, field: "order_number", label: "Order" },
          { id: "itm_col0002" as ItemId, field: "status", label: "Status", format: "badge" },
        ],
        emptyText: "No orders.",
        errorText: "Could not load orders.",
      },
    },
    queries: {
      [qList]: {
        kind: "list",
        pageId: home,
        connection: "laundry",
        resource: "orders",
        pageSize: 15,
      },
    },
  });
}

async function startJoinedDaemon(opts: {
  hubUrl: string;
  apiKey: string;
  name: string;
}): Promise<HelmDaemon> {
  const dataDir = makeTempDir(`helm-first-make-${opts.name}-`);
  const daemon = new HelmDaemon({
    config: {
      port: 0,
      dataDir,
      dbPath: ":memory:",
      podName: opts.name,
      enablePlaywright: false,
    },
    env: { HOME: dataDir, HELM_DATA_DIR: dataDir },
    coreOptions: { seedDefaults: true },
  });
  cleanups.push(() => daemon.stop());
  await daemon.hubClient.configure({ url: opts.hubUrl, enabled: true }, opts.apiKey);
  return daemon;
}

describe("xd/first-make regressions", () => {
  test("Finding #3: Tell the owner reaches Hub issues, appears in owner's Helm, resolves back to Hub, and reports waiting/no_hub honestly", async () => {
    const hubDir = makeTempDir("helm-hub-issues-");
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {} });
    hub.listen(0);
    const hubUrl = hub.ctx.publicUrl;
    cleanups.push(() => hub.close());

    // Create Owner Dana (editor) and Employee Sam (person) via invite accept
    const createUser = async (name: string, email: string, role: "admin" | "editor" | "person") => {
      const res = await fetch(`${hubUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, email, role }),
      });
      expect(res.status).toBe(201);
      const { user, invite } = (await res.json()) as { user: { id: string; name: string }; invite: { url: string } };
      const acc = await fetch(`${hubUrl}/api/invites/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: invite.url.split("#")[1], deviceName: `${name} Mac` }),
      });
      expect(acc.ok).toBe(true);
      const { apiKey } = (await acc.json()) as { apiKey: { key: string } };
      return { user, apiKey: apiKey.key };
    };

    const dana = await createUser("Dana Ops", "dana@freshfold.test", "editor");
    const sam = await createUser("Sam Rivera", "sam@freshfold.test", "person");

    const podDana = await startJoinedDaemon({ hubUrl, apiKey: dana.apiKey, name: "dana" });
    const podSam = await startJoinedDaemon({ hubUrl, apiKey: sam.apiKey, name: "sam" });

    // Dana creates & shares an app
    const created = podDana.apps.store.create({ name: "FreshFold Orders Desk", description: "Daily queue", doc: sampleOrdersApp() });
    const shared = await podDana.apps.sync.share({
      appId: created.summary.id,
      name: "FreshFold Orders Desk",
      about: "Daily queue",
      audience: "everybody",
    });
    expect(shared.state).toBe("live");

    // Sam installs the shared app and clicks "Tell the owner"
    const installed = await podSam.apps.sync.install({ hubAppId: shared.hubAppId });
    const flagged = await podSam.apps.runtime.flagIssue({
      appId: installed.summary.id,
      title: "Orders: FreshFold Laundry isn't answering",
      detail: "Column address was renamed.",
      componentId: "cmp_tbl0001" as ComponentId,
    });
    expect(flagged.queuedForHub).toBe(true);
    expect(flagged.hubStatus).toBe("sent");

    // 1. Issue exists on Hub for admin
    const hubIssues = hub.ctx.store.listIssues({ limit: 50 });
    expect(hubIssues).toHaveLength(1);
    expect(hubIssues[0]!.automationId).toBe(shared.hubAppId);

    // 2. Owner Dana (non-admin editor who owns the app) sees Sam's issue in her Helm via Hub!
    const danaSeen = await podDana.hubClient.listHubIssues({ status: "open" });
    expect(danaSeen).toHaveLength(1);
    expect(danaSeen[0]!.id).toBe(flagged.issueId);
    expect(danaSeen[0]!.userName).toBe("Sam Rivera");
    expect(danaSeen[0]!.title).toContain("FreshFold Laundry");

    // 3. Dana resolves the issue from her Helm -> Hub marks it resolved!
    const resolved = await podDana.hubClient.updateHubIssueStatus(flagged.issueId, "resolved");
    expect(resolved?.status).toBe("resolved");
    expect(hub.ctx.store.listIssues({ status: "open", limit: 50 })).toHaveLength(0);

    // 4. When Hub is unreachable, flagIssue honestly reports hubStatus: "waiting" and queues locally
    await hub.close();
    const waitingFlag = await podSam.apps.runtime.flagIssue({
      appId: installed.summary.id,
      title: "Offline report test",
      detail: "Hub was down.",
    });
    expect(waitingFlag.queuedForHub).toBe(true);
    expect(waitingFlag.hubStatus).toBe("waiting");
    const unsynced = podSam.core.issues.listUnsynced();
    expect(unsynced.some((i) => i.id === waitingFlag.issueId)).toBe(true);

    // 5. Daemon with NO Hub configured reports hubStatus: "no_hub"
    const soloDir = makeTempDir("helm-solo-");
    const podSolo = new HelmDaemon({
      config: {
        port: 0,
        dataDir: soloDir,
        dbPath: ":memory:",
        podName: "solo",
        enablePlaywright: false,
      },
      env: { HOME: soloDir, HELM_DATA_DIR: soloDir },
      coreOptions: { seedDefaults: true },
    });
    cleanups.push(() => podSolo.stop());
    const soloApp = podSolo.apps.store.create({ name: "Solo App", doc: createBlankApp({ name: "Solo App" }) });
    const soloFlag = await podSolo.apps.runtime.flagIssue({
      appId: soloApp.summary.id,
      title: "Local problem",
    });
    expect(soloFlag.queuedForHub).toBe(false);
    expect(soloFlag.hubStatus).toBe("no_hub");
  });

  test("Finding #7: Locked company app syncs cleanly without writing duplicate history or 'Everything is up to date.' news, and no-op saveDoc/edit write nothing to history", async () => {
    const hubDir = makeTempDir("helm-hub-noop-");
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {} });
    hub.listen(0);
    const hubUrl = hub.ctx.publicUrl;
    cleanups.push(() => hub.close());

    const mkUser = async (name: string, email: string, role: "admin" | "person") => {
      const res = await fetch(`${hubUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, email, role }),
      });
      const { user, invite } = (await res.json()) as { user: { id: string }; invite: { url: string } };
      const acc = await fetch(`${hubUrl}/api/invites/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: invite.url.split("#")[1], deviceName: `${name} Mac` }),
      });
      const { apiKey } = (await acc.json()) as { apiKey: { key: string } };
      return { user, apiKey: apiKey.key };
    };
    const admin = await mkUser("Dana", "dana@noop.test", "admin");
    const emp = await mkUser("Sam", "sam@noop.test", "person");

    const podAdmin = await startJoinedDaemon({ hubUrl, apiKey: admin.apiKey, name: "admin-noop" });
    const podEmp = await startJoinedDaemon({ hubUrl, apiKey: emp.apiKey, name: "emp-noop" });

    // Share app & put it in company setup with locked: ["connections"]
    const created = podAdmin.apps.store.create({ name: "Orders Desk", description: "Daily queue", doc: sampleOrdersApp("Orders Desk") });
    const shared = await podAdmin.apps.sync.share({
      appId: created.summary.id,
      name: "Orders Desk",
      about: "Daily queue",
      audience: "everybody",
    });
    const curSetupRes = await fetch(`${hubUrl}/api/setup`, {
      headers: { authorization: `Bearer ${admin.apiKey}` },
    });
    const curSetup = (await curSetupRes.json()) as { release: number };
    const putSetup = await fetch(`${hubUrl}/api/setup`, {
      method: "PUT",
      headers: { authorization: `Bearer ${admin.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        baseRelease: curSetup.release,
        words: "Initial setup with locked connections",
        confirmRemovals: true,
        items: [
          {
            kind: "app",
            id: shared.hubAppId,
            label: "Orders Desk",
            who: "everybody",
            must: true,
            locked: ["connections"],
            data: { hubAppId: shared.hubAppId, release: shared.release },
          },
        ],
      }),
    });
    expect(putSetup.status).toBe(200);

    // Employee syncs 3 times in a row!
    await podEmp.apps.sync.setupSync({});
    const appsAfter1 = podEmp.apps.store.list();
    expect(appsAfter1).toHaveLength(1);
    const empAppId = appsAfter1[0]!.id;
    expect(appsAfter1[0]!.hasNews).toBe(false);
    expect(appsAfter1[0]!.news).toBeNull();
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);

    await podEmp.apps.sync.setupSync({});
    await podEmp.apps.sync.updateCheck({ appId: empAppId });
    await podEmp.apps.sync.setupSync({});

    const after3 = podEmp.apps.store.get(empAppId);
    expect(after3.summary.hasNews).toBe(false);
    expect(after3.summary.news).toBeNull();
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);

    // No-op saveDoc & no-op edit must also write zero new history versions
    const noopSave = podEmp.apps.store.saveDoc({ appId: empAppId, doc: after3.doc, by: "me", words: "Nothing changed" });
    expect(noopSave.ok).toBe(true);
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);

    const noopEdit = podEmp.apps.store.edit({
      appId: empAppId,
      baseRevision: after3.doc.revision,
      ops: [{ op: "setApp", name: after3.doc.name }],
      by: "me",
      words: "Same name",
    });
    expect(noopEdit.ok).toBe(true);
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);
  });

  test("Finding #16 + Live keep: view from read-only tool becomes LIVE app with same tool/args & $218.50 intact; static view has honest snapshotAt and no 'Kept view' title", async () => {
    const laundry = createLaundryMcpServer({ orderCount: 12 });
    const laundryUrl = laundry.listen();
    cleanups.push(() => laundry.close());

    const dataDir = makeTempDir("helm-keep-live-");
    const daemon = new HelmDaemon({
      config: {
        port: 0,
        dataDir,
        dbPath: ":memory:",
        podName: "keep-live",
        enablePlaywright: false,
      },
      env: { HOME: dataDir, HELM_DATA_DIR: dataDir },
      coreOptions: { seedDefaults: true },
    });
    cleanups.push(() => daemon.stop());

    daemon.mcpClients.register({
      id: "freshfold",
      name: "FreshFold Laundry",
      transport: "http",
      url: laundryUrl,
      enabled: true,
    });
    await daemon.mcpClients.discoverTools("freshfold");

    // 1. Live view: tool call (records_query) followed by helm_show in same thread -> Keep as app stays LIVE!
    const thread = daemon.core.createThread({ title: "Rush check" });
    const ctx = {
      threadId: thread.id,
      requester: { type: "owner" as const, id: "owner", name: "Maya" },
    };

    const mcpRes = await daemon.tools.invoke(
      "mcp_call",
      {
        server: "freshfold",
        tool: "records_query",
        arguments: {
          resource: "orders",
          filters: [{ field: "priority", op: "eq", value: "rush" }],
          pageSize: 10,
        },
      },
      ctx,
    );
    expect(mcpRes.status).toBe("ok");
    const rushRaw = ((mcpRes as { output: { result?: { items?: Record<string, unknown>[] } } }).output.result?.items ?? []);
    expect(rushRaw.length).toBeGreaterThan(0);

    const shown = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Today's Rush Orders",
        fallback: `${rushRaw.length} rush orders totaling $218.50.`,
        kind: "blocks",
        blocks: [
          { type: "header", title: "Today's Rush Orders", subtitle: "Orders flagged rush or past pickup target" },
          {
            type: "metrics",
            items: [
              { label: "Rush orders", value: rushRaw.length },
              { label: "Total value", value: "$218.50" },
              { label: "Zones affected", value: 3 },
            ],
          },
          {
            type: "table",
            columns: [
              { key: "order_number", label: "Order" },
              { key: "status", label: "Status", kind: "badge" },
              { key: "priority", label: "Priority", kind: "badge" },
            ],
            rows: rushRaw.slice(0, 3).map((r) => ({
              order_number: r.order_number,
              status: r.status,
              priority: r.priority,
            })),
          },
        ],
      },
      ctx,
    );
    expect(shown.status).toBe("ok");
    const uiId = /^shown as (ui_[A-Za-z0-9]+)/.exec(String((shown as { output: unknown }).output))?.[1] as ChatUiId;
    expect(uiId).toBeTruthy();

    const kept = keepChatUiAsApp(
      { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
      { chatUiId: uiId },
    );
    expect(kept.isSnapshot).toBe(false);
    // Description comes from header subtitle, NOT "Kept from chat view ..."
    expect(kept.doc.description).toBe("Orders flagged rush or past pickup target");
    // Has a live list query backed by freshfold orders with priority=rush filter + live filtered aggregate for Rush orders!
    const queries = Object.values(kept.doc.queries);
    expect(queries.some((q) =>
      q.kind === "list" &&
      q.connection === "freshfold" &&
      q.resource === "orders" &&
      q.filters?.some((f) => f.field === "priority" && f.op === "eq"),
    )).toBe(true);
    expect(queries.some((q) =>
      q.kind === "aggregate" &&
      !q.via &&
      q.resource === "orders" &&
      q.metrics.includes("count"),
    )).toBe(true);
    // Has a real table component (NOT a frozen code card titled "Kept view")!
    const comps = Object.values(kept.doc.components);
    expect(comps.some((c) => c.type === "table")).toBe(true);
    expect(comps.some((c) => c.type === "code")).toBe(false);
    // Proven Rush orders stat is live (has query, NO snapshotAt); unproven stats carry snapshotAt!
    const rushStat = comps.find((c) => c.type === "widget" && c.kind === "stat" && c.label === "Rush orders");
    expect(rushStat?.type === "widget" && rushStat.kind === "stat" && Boolean(rushStat.query)).toBe(true);
    expect(rushStat?.type === "widget" && rushStat.kind === "stat" && rushStat.snapshotAt).toBeUndefined();
    const moneyStat = comps.find((c) => c.type === "widget" && c.kind === "stat" && c.label === "Total value");
    expect(moneyStat).toMatchObject({ value: 218.5, prefix: "$", decimals: 2 });
    expect(moneyStat?.type === "widget" && moneyStat.kind === "stat" && Boolean(moneyStat.snapshotAt)).toBe(true);
    const zonesStat = comps.find((c) => c.type === "widget" && c.kind === "stat" && c.label === "Zones affected");
    expect(zonesStat?.type === "widget" && zonesStat.kind === "stat" && Boolean(zonesStat.snapshotAt)).toBe(true);

    // Loading the kept app page executes ALL live queries against FreshFold MCP!
    const page = await daemon.apps.runtime.page({ appId: kept.summary.id, pageId: kept.doc.homePageId, fresh: true });
    for (const qid of Object.keys(kept.doc.queries)) {
      expect(page.sources[qid]?.status).toBe("ok");
      expect((page.sources[qid]?.rows?.length ?? 0)).toBeGreaterThan(0);
    }

    // 2. Non-live static view (no tool provenance) -> honest snapshotAt, NO "Kept view" title, $218.50 preserved
    const thread2 = daemon.core.createThread({ title: "Manual table" });
    const staticUi = daemon.core.createChatUi({
      threadId: thread2.id,
      title: "Ad-hoc Budget",
      fallback: "Manual estimate of $218.50.",
      kind: "blocks",
      payload: {
        blocks: [
          { type: "metrics", items: [{ label: "Total value", value: "$218.50" }] },
          {
            type: "table",
            rowIdKey: "item",
            columns: [{ key: "item", label: "Item" }, { key: "cost", label: "Cost" }],
            rows: [{ item: "Detergent", cost: "$218.50" }],
          },
        ],
      },
    });
    const keptStatic = keepChatUiAsApp(
      { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
      { chatUiId: staticUi.id },
    );
    expect(keptStatic.isSnapshot).toBe(true);
    const codePart = Object.values(keptStatic.doc.components).find((c) => c.type === "code");
    expect(codePart?.type).toBe("code");
    if (codePart?.type === "code") {
      expect(codePart.title).toBeUndefined();
      expect(codePart.snapshotAt).toBe(staticUi.createdAt);
      expect(codePart.height).toBeLessThan(180);
    }
    expect(parseMetricDisplay("$218.50")).toEqual({ value: 218.5, prefix: "$", decimals: 2 });
    expect(parseMetricDisplay("98.4%")).toEqual({ value: 98.4, decimals: 1, unit: "%" });
    expect(parseMetricDisplay("All clear")).toEqual({ text: "All clear" });
  });

  test("Strict live proof with fake AI + laundry MCP: count, sum, filtered count, renamed column, colliding field names, equal-by-chance, HTML, and Make it live proof", async () => {
    const laundry = createLaundryMcpServer({ orderCount: 16, driverCount: 8, customerCount: 12 });
    const laundryUrl = laundry.listen();
    cleanups.push(() => laundry.close());

    const dataDir = makeTempDir("helm-live-proof-");
    const daemon = new HelmDaemon({
      config: { port: 0, dataDir, dbPath: ":memory:", podName: "live-proof", enablePlaywright: false },
      env: { HOME: dataDir, HELM_DATA_DIR: dataDir },
      coreOptions: { seedDefaults: true },
    });
    cleanups.push(() => daemon.stop());

    daemon.mcpClients.register({
      id: "freshfold",
      name: "FreshFold Laundry",
      transport: "http",
      url: laundryUrl,
      enabled: true,
    });
    await daemon.mcpClients.discoverTools("freshfold");

    const requester = { type: "owner" as const, id: "owner", name: "Maya" };

    // A. Count + Sum + Renamed columns + Cut list + Equal-by-chance metric (realistic fake-AI turn)
    const tAll = daemon.core.createThread({ title: "All orders audit" });
    const ctxAll = { threadId: tAll.id, requester };
    const allRes = await daemon.tools.invoke(
      "mcp_call",
      { server: "freshfold", tool: "records_query", arguments: { resource: "orders", pageSize: 50 } },
      ctxAll,
    );
    expect(allRes.status).toBe("ok");
    const allRows = ((allRes as { output: { result?: { items?: Record<string, unknown>[] } } }).output.result?.items ?? []);
    expect(allRows).toHaveLength(16);
    const totalBags = allRows.reduce((s, r) => s + Number(r.bags_count ?? 0), 0);

    const shownAll = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Laundry Orders",
        fallback: `16 orders, ${totalBags} total bags.`,
        kind: "blocks",
        blocks: [
          {
            type: "metrics",
            items: [
              { label: "Total orders", value: 16 },
              { label: "Total bags count", value: totalBags },
              // Equal by chance to 16 orders, different meaning -> MUST NOT become live!
              { label: "Zones affected", value: 16 },
              // Extra qualifier "late" not in unfiltered query -> MUST NOT become live!
              { label: "Late orders", value: 16 },
            ],
          },
          {
            type: "table",
            title: "Top Orders",
            columns: [
              { key: "order", label: "Order" },
              { key: "bags", label: "Bags count", kind: "number" },
              { key: "state", label: "Status", kind: "badge" },
            ],
            rows: allRows.slice(0, 4).map((r) => ({
              order: r.order_number,
              bags: r.bags_count,
              state: r.status,
            })),
          },
        ],
      },
      ctxAll,
    );
    expect(shownAll.status).toBe("ok");
    const uiAllId = /^shown as (ui_[A-Za-z0-9]+)/.exec(String((shownAll as { output: unknown }).output))?.[1] as ChatUiId;
    const keptAll = keepChatUiAsApp(
      { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
      { chatUiId: uiAllId },
    );
    expect(staticCheckApp(keptAll.doc).ok).toBe(true);
    expect(keptAll.isSnapshot).toBe(false);

    const liveTbl = Object.values(keptAll.doc.components).find((c) => c.type === "table");
    expect(liveTbl?.type).toBe("table");
    if (liveTbl?.type === "table") {
      expect(liveTbl.columns.map((c) => c.field)).toEqual(["order_number", "bags_count", "status"]);
    }

    const statByLabel = (doc: typeof keptAll.doc, lbl: string) =>
      Object.values(doc.components).find((c) => c.type === "widget" && c.kind === "stat" && c.label === lbl);
    const totalOrdersStat = statByLabel(keptAll.doc, "Total orders");
    const totalBagsStat = statByLabel(keptAll.doc, "Total bags count");
    const zonesStat = statByLabel(keptAll.doc, "Zones affected");
    const lateStat = statByLabel(keptAll.doc, "Late orders");

    expect(totalOrdersStat?.type === "widget" && totalOrdersStat.kind === "stat" && totalOrdersStat.valueField).toBe("count");
    expect(totalOrdersStat?.type === "widget" && totalOrdersStat.kind === "stat" && totalOrdersStat.snapshotAt).toBeUndefined();
    expect(totalBagsStat?.type === "widget" && totalBagsStat.kind === "stat" && totalBagsStat.valueField).toBe("sum:bags_count");
    expect(totalBagsStat?.type === "widget" && totalBagsStat.kind === "stat" && totalBagsStat.snapshotAt).toBeUndefined();
    expect(zonesStat?.type === "widget" && zonesStat.kind === "stat" && zonesStat.query).toBeUndefined();
    expect(zonesStat?.type === "widget" && zonesStat.kind === "stat" && Boolean(zonesStat.snapshotAt)).toBe(true);
    expect(lateStat?.type === "widget" && lateStat.kind === "stat" && lateStat.query).toBeUndefined();
    expect(lateStat?.type === "widget" && lateStat.kind === "stat" && Boolean(lateStat.snapshotAt)).toBe(true);

    // Execute live against laundry MCP and verify exact count & sum!
    const liveAllPage = await daemon.apps.runtime.page({ appId: keptAll.summary.id, pageId: keptAll.doc.homePageId, fresh: true });
    const aggQid = totalOrdersStat?.type === "widget" && totalOrdersStat.kind === "stat" ? totalOrdersStat.query! : undefined;
    expect(aggQid).toBeTruthy();
    expect(liveAllPage.sources[aggQid!]?.status).toBe("ok");
    expect(liveAllPage.sources[aggQid!]?.rows?.[0]?.count).toBe(16);
    expect(liveAllPage.sources[aggQid!]?.rows?.[0]?.["sum:bags_count"]).toBe(totalBags);

    // B. Filtered count + Reordered rows rejected
    const tRush = daemon.core.createThread({ title: "Rush filtered" });
    const ctxRush = { threadId: tRush.id, requester };
    const rushRes = await daemon.tools.invoke(
      "mcp_call",
      {
        server: "freshfold",
        tool: "records_query",
        arguments: { resource: "orders", filters: [{ field: "priority", op: "eq", value: "rush" }], pageSize: 50 },
      },
      ctxRush,
    );
    const rushRows = ((rushRes as { output: { result?: { items?: Record<string, unknown>[] } } }).output.result?.items ?? []);
    expect(rushRows.length).toBeGreaterThan(1);

    const shownReordered = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Rush Orders",
        fallback: `${rushRows.length} rush orders.`,
        kind: "blocks",
        blocks: [
          { type: "metrics", items: [{ label: "Rush orders", value: rushRows.length }] },
          {
            type: "table",
            title: "Reordered Rush",
            columns: [{ key: "order_number", label: "Order" }],
            rows: [...rushRows].reverse().slice(0, 3).map((r) => ({ order_number: r.order_number })),
          },
        ],
      },
      ctxRush,
    );
    const uiReorderedId = /^shown as (ui_[A-Za-z0-9]+)/.exec(String((shownReordered as { output: unknown }).output))?.[1] as ChatUiId;
    const keptReordered = keepChatUiAsApp(
      { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
      { chatUiId: uiReorderedId },
    );
    expect(Object.values(keptReordered.doc.components).some((c) => c.type === "table")).toBe(false);
    expect(Object.values(keptReordered.doc.components).some((c) => c.type === "code" && Boolean(c.snapshotAt))).toBe(true);
    const rushCountStat = statByLabel(keptReordered.doc, "Rush orders");
    expect(rushCountStat?.type === "widget" && rushCountStat.kind === "stat" && rushCountStat.valueField).toBe("count");

    // C. Two tools with the same field name (`total`) + Equal by chance (`5 = 5` under another field name)
    const nowIso = "2026-01-02T03:10:00.000Z";
    const mkUi = (blocks: NonNullable<ChatUi["payload"]["blocks"]>): ChatUi => ({
      id: "ui_test0001" as ChatUiId,
      threadId: tAll.id as ThreadId,
      title: "Ops Check",
      fallback: "Summary",
      kind: "blocks",
      payload: { blocks },
      createdAt: nowIso,
    });

    const twoToolsDifferent = chatUiToAppDoc(
      mkUi([{ type: "metrics", items: [{ label: "Total", value: 5 }] }]),
      {
        sources: [
          { server: "freshfold", tool: "summary_a", recordedAnswer: { total: 5 }, declared: false },
          { server: "freshfold", tool: "summary_b", recordedAnswer: { total: 12 }, declared: false },
        ],
      },
    );
    const pickedQ = Object.values(twoToolsDifferent.doc.queries)[0];
    expect(pickedQ?.kind === "tool" && pickedQ.tool).toBe("summary_a");

    const twoToolsTied = chatUiToAppDoc(
      mkUi([{ type: "metrics", items: [{ label: "Total", value: 5 }] }]),
      {
        sources: [
          { server: "freshfold", tool: "summary_a", recordedAnswer: { total: 5 }, declared: false },
          { server: "freshfold", tool: "summary_b", recordedAnswer: { total: 5 }, declared: false },
        ],
      },
    );
    expect(Object.keys(twoToolsTied.doc.queries)).toHaveLength(0);
    expect(twoToolsTied.isSnapshot).toBe(true);

    const equalByChance = chatUiToAppDoc(
      mkUi([{ type: "metrics", items: [{ label: "Late rush orders", value: 5 }] }]),
      {
        sources: [
          { server: "freshfold", tool: "driver_stats", recordedAnswer: { driver_count: 5 }, declared: false },
        ],
      },
    );
    expect(Object.keys(equalByChance.doc.queries)).toHaveLength(0);
    expect(equalByChance.isSnapshot).toBe(true);

    // D. HTML views (Rule 2): live ONLY when declared AND really reads window.helmApp.initialData
    const makeHtmlUi = (html: string, sources: ChatUiSourceRef[]): ChatUi => ({
      id: "ui_html0001" as ChatUiId,
      threadId: tAll.id as ThreadId,
      title: "Live HTML",
      fallback: "HTML view",
      kind: "html",
      payload: { html, sources },
      createdAt: nowIso,
    });
    const htmlLive = chatUiToAppDoc(
      makeHtmlUi(
        `<div id="out"></div><script>const d = window.helmApp.initialData; document.getElementById('out').textContent = JSON.stringify(d.sources.data);</script>`,
        [{ server: "freshfold", tool: "daily_summary", declared: true, recordedAnswer: { ok: true } }],
      ),
    );
    expect(htmlLive.isSnapshot).toBe(false);
    expect(Object.keys(htmlLive.doc.queries)).toHaveLength(1);

    const htmlHardcoded = chatUiToAppDoc(
      makeHtmlUi(
        `<div><h1>5 rush orders</h1><p>$218.50</p></div>`,
        [{ server: "freshfold", tool: "daily_summary", declared: true, recordedAnswer: { ok: true } }],
      ),
    );
    expect(htmlHardcoded.isSnapshot).toBe(true);
    expect(Object.keys(htmlHardcoded.doc.queries)).toHaveLength(0);

    const htmlUndeclared = chatUiToAppDoc(
      makeHtmlUi(
        `<div id="out"></div><script>document.getElementById('out').textContent = String(window.helmApp.initialData.sources.data);</script>`,
        [{ server: "freshfold", tool: "daily_summary", declared: false, recordedAnswer: { ok: true } }],
      ),
    );
    expect(htmlUndeclared.isSnapshot).toBe(true);
    expect(Object.keys(htmlUndeclared.doc.queries)).toHaveLength(0);
    expect(htmlReadsRuntimeData(`<script>// window.helmApp.initialData\ndocument.body.textContent='5';</script>`)).toBe(false);

    // E. "Make it live" prompt + proof check in `helm_app_change` (Rule 4)
    const tLiveFix = daemon.core.createThread({ title: "Make it live test" });
    const ctxLiveFix = { threadId: tLiveFix.id, requester };
    await daemon.tools.invoke(
      "mcp_call",
      {
        server: "freshfold",
        tool: "records_query",
        arguments: { resource: "orders", filters: [{ field: "priority", op: "eq", value: "rush" }], pageSize: 50 },
      },
      ctxLiveFix,
    );
    const shownMixed = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Dispatch Desk",
        fallback: `Express queue: ${rushRows.length}`,
        kind: "blocks",
        blocks: [
          { type: "metrics", items: [{ label: "Express queue", value: rushRows.length }] },
          {
            type: "table",
            title: "Rush Table",
            columns: [{ key: "order_number", label: "Order" }],
            rows: rushRows.slice(0, 2).map((r) => ({ order_number: r.order_number })),
          },
        ],
      },
      ctxLiveFix,
    );
    const uiMixedId = /^shown as (ui_[A-Za-z0-9]+)/.exec(String((shownMixed as { output: unknown }).output))?.[1] as ChatUiId;
    const keptMixed = keepChatUiAsApp(
      { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
      { chatUiId: uiMixedId },
    );

    const prompt = buildMakeItLivePrompt(keptMixed.doc);
    expect(prompt).toContain("Express queue");
    expect(prompt).toContain("freshfold.records_query");
    expect(prompt).toContain("could not prove it");

    const frozenEntry = Object.entries(keptMixed.doc.components).find(
      ([, c]) => c.type === "widget" && c.kind === "stat" && c.label === "Express queue",
    )!;
    const frozenStatId = frozenEntry[0] as ComponentId;
    const pageId = keptMixed.doc.homePageId;

    // 1. Fake AI wires WRONG source (unfiltered count = 16 instead of rush count = 4) -> REJECTED with "Could not prove it"!
    const wrongQid = newStudioId("query") as QueryId;
    const wrongChange = await daemon.tools.invoke(
      "helm_app_change",
      {
        appId: keptMixed.summary.id,
        ops: [
          {
            op: "upsertQuery",
            queryId: wrongQid,
            query: { kind: "aggregate", pageId, connection: "freshfold", resource: "orders", metrics: ["count"] },
          },
          {
            op: "updateComponent",
            componentId: frozenStatId,
            component: { type: "widget", kind: "stat", label: "Express queue", query: wrongQid, valueField: "count", value: rushRows.length },
          },
        ],
      },
      ctxLiveFix,
    );
    expect(wrongChange.status).toBe("ok");
    const wrongOut = (wrongChange as { output: Record<string, unknown> }).output;
    expect(wrongOut.ok).toBe(false);
    expect(wrongOut.proven).toBe(false);
    expect(String(wrongOut.error)).toMatch(/could not prove it/i);
    const afterWrong = daemon.apps.store.get(keptMixed.summary.id).doc;
    const statAfterWrong = afterWrong.components[frozenStatId];
    expect(statAfterWrong?.type === "widget" && statAfterWrong.kind === "stat" && Boolean(statAfterWrong.snapshotAt)).toBe(true);
    expect(statAfterWrong?.type === "widget" && statAfterWrong.kind === "stat" && statAfterWrong.query).toBeUndefined();

    // 2. Fake AI wires RIGHT source (filtered rush count = rushRows.length) -> PROVEN, snapshotAt cleared, keptFrom cleaned!
    const rightQid = newStudioId("query") as QueryId;
    const rightChange = await daemon.tools.invoke(
      "helm_app_change",
      {
        appId: keptMixed.summary.id,
        ops: [
          {
            op: "upsertQuery",
            queryId: rightQid,
            query: {
              kind: "aggregate",
              pageId,
              connection: "freshfold",
              resource: "orders",
              filters: [{ id: newStudioId("item") as ItemId, field: "priority", op: "eq", value: { const: "rush" } }],
              metrics: ["count"],
            },
          },
          {
            op: "updateComponent",
            componentId: frozenStatId,
            component: { type: "widget", kind: "stat", label: "Express queue", query: rightQid, valueField: "count", value: rushRows.length },
          },
        ],
      },
      ctxLiveFix,
    );
    expect(rightChange.status).toBe("ok");
    const rightOut = (rightChange as { output: Record<string, unknown> }).output;
    expect(rightOut.ok).toBe(true);
    expect((rightOut.liveProof as { proven?: boolean })?.proven).toBe(true);
    const afterRight = daemon.apps.store.get(keptMixed.summary.id).doc;
    const statAfterRight = afterRight.components[frozenStatId];
    expect(statAfterRight?.type === "widget" && statAfterRight.kind === "stat" && statAfterRight.query).toBe(rightQid);
    expect(statAfterRight?.type === "widget" && statAfterRight.kind === "stat" && statAfterRight.snapshotAt).toBeUndefined();
    expect(afterRight.keptFrom).toBeUndefined();
  });

  test("Random property test (300 made-up views): no live part may ever differ from what was seen at the moment of keeping", () => {
    let seed = 20270102;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
    const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

    const resources = ["orders", "customers", "drivers", "routes"] as const;
    const statuses = ["scheduled", "washing", "ready", "delivered", "cancelled"] as const;
    const priorities = ["standard", "rush"] as const;
    const zones = ["north", "south", "east", "west"] as const;
    const fakeLabels = ["Zones affected", "Late rush orders", "SLA breaches", "VIP escalations", "Idle vans"] as const;
    const createdAt = "2026-01-02T03:10:00.000Z";

    let totalLiveTables = 0;
    let totalLiveStats = 0;
    let totalLiveHtml = 0;

    for (let v = 0; v < 300; v++) {
      const resource = pick(resources);
      const rowCount = randInt(0, 8);
      const isFiltered = rand() < 0.5;
      const filterPriority = pick(priorities);
      const isTruncated = rand() < 0.2;
      const hasMore = !isTruncated && rand() < 0.2;

      const recordedRows: StudioRow[] = Array.from({ length: rowCount }, (_, i) => ({
        id: i + 1,
        order_number: `ORD-${1000 + v * 10 + i}`,
        status: pick(statuses),
        priority: isFiltered ? filterPriority : pick(priorities),
        bags: randInt(1, 6),
        amount: Number((randInt(10, 90) + pick([0, 0.25, 0.5, 0.75])).toFixed(2)),
        zone: pick(zones),
      }));

      const recordedTotal = hasMore ? rowCount + randInt(3, 15) : rowCount;
      const listArgs: Record<string, unknown> = {
        resource,
        ...(isFiltered ? { filters: [{ field: "priority", op: "eq", value: filterPriority }] } : {}),
        pageSize: 20,
      };
      const listSource: ChatUiSourceRef = {
        server: "freshfold",
        tool: "records_query",
        arguments: listArgs,
        declared: rand() < 0.3,
        sampleKeys: ["id", "order_number", "status", "priority", "bags", "amount", "zone"],
        recordedAnswer: {
          items: recordedRows,
          ...(hasMore ? { hasMore: true, total: recordedTotal } : { hasMore: false, total: recordedTotal }),
          ...(isTruncated ? { _truncated: true } : {}),
        },
      };

      const summaryValA = randInt(0, 20);
      const summaryValB = rand() < 0.4 ? summaryValA : summaryValA + randInt(1, 9);
      const summarySourceA: ChatUiSourceRef = {
        server: "freshfold",
        tool: "summary_a",
        declared: rand() < 0.2,
        recordedAnswer: {
          active_count: summaryValA,
          total_revenue: Number((randInt(50, 500) + 0.5).toFixed(2)),
          driver_count: rowCount,
        },
      };
      const summarySourceB: ChatUiSourceRef = {
        server: "freshfold",
        tool: "summary_b",
        declared: false,
        recordedAnswer: {
          active_count: summaryValB,
          total_revenue: Number((randInt(50, 500) + 0.25).toFixed(2)),
        },
      };

      const sources: ChatUiSourceRef[] = [listSource];
      if (rand() < 0.7) sources.push(summarySourceA);
      if (rand() < 0.5) sources.push(summarySourceB);

      if (v % 6 === 0) {
        const mode = v % 4;
        const html =
          mode === 0
            ? `<div id="app"></div><script>const s = window.helmApp.initialData.sources; document.getElementById('app').textContent = JSON.stringify(s);</script>`
            : mode === 1
              ? `<div><h1>${rowCount} items</h1><p>$199.00</p></div>`
              : mode === 2
                ? `<div id="app"></div><script>// window.helmApp.initialData\ndocument.getElementById('app').textContent = 'hardcoded';</script>`
                : `<div id="app"></div><script>document.getElementById('app').textContent = window.helmApp.initialData.sources.data;</script>`;
        const htmlSources: ChatUiSourceRef[] =
          mode === 3
            ? [{ ...summarySourceA, declared: false }]
            : [{ ...summarySourceA, declared: mode === 0 || mode === 1 }];
        const ui: ChatUi = {
          id: `ui_rand${String(v).padStart(4, "0")}` as ChatUiId,
          threadId: "thr_rand0001" as ThreadId,
          title: `HTML View ${v}`,
          fallback: "HTML view",
          kind: "html",
          payload: { html, sources: htmlSources },
          createdAt,
        };
        const { doc } = chatUiToAppDoc(ui, { sources: htmlSources });
        expect(staticCheckApp(doc).ok).toBe(true);
        const codePart = Object.values(doc.components).find((c) => c.type === "code");
        expect(codePart?.type).toBe("code");
        if (codePart?.type === "code") {
          const isLive = Object.keys(codePart.sources ?? {}).length > 0;
          if (isLive) {
            totalLiveHtml++;
            expect(mode).toBe(0);
            expect(htmlReadsRuntimeData(codePart.html ?? "")).toBe(true);
            expect(codePart.snapshotAt).toBeUndefined();
          } else {
            expect(codePart.snapshotAt).toBe(createdAt);
          }
        }
        continue;
      }

      const sumBags = recordedRows.reduce((acc, r) => acc + Number(r.bags), 0);
      const sumAmount = Number(recordedRows.reduce((acc, r) => acc + Number(r.amount), 0).toFixed(2));
      const metricItems: { label: string; value: string | number }[] = [
        {
          label: isFiltered ? `${filterPriority} ${resource}` : `Total ${resource}`,
          value: rand() < 0.7 ? recordedTotal : recordedTotal + randInt(1, 5),
        },
        {
          label: isFiltered ? `${filterPriority} bags` : "Total bags",
          value: rand() < 0.7 ? sumBags : sumBags + randInt(1, 4),
        },
        {
          label: isFiltered ? `${filterPriority} amount` : "Total amount",
          value: `$${(rand() < 0.6 ? sumAmount : sumAmount + 12.5).toFixed(2)}`,
        },
        {
          label: "Active count",
          value: rand() < 0.7 ? summaryValA : summaryValA + 3,
        },
        {
          label: pick(fakeLabels),
          value: pick([rowCount, recordedTotal, summaryValA, sumBags]),
        },
      ];

      const tableVariant = v % 6;
      let shownRows: Record<string, unknown>[] = [];
      let shownCols: { key: string; label: string; kind?: "text" | "number" | "badge" | "date" | "mono" }[] = [
        { key: "order_number", label: "Order" },
        { key: "status", label: "Status", kind: "badge" },
        { key: "bags", label: "Bags", kind: "number" },
      ];

      if (tableVariant === 0) {
        shownRows = recordedRows.map((r) => ({ order_number: r.order_number, status: r.status, bags: r.bags }));
      } else if (tableVariant === 1) {
        const cut = Math.max(0, Math.min(rowCount, randInt(1, 4)));
        shownRows = recordedRows.slice(0, cut).map((r) => ({ order_number: r.order_number, status: r.status, bags: r.bags }));
      } else if (tableVariant === 2) {
        shownCols = [
          { key: "order", label: "Order" },
          { key: "state", label: "Status", kind: "badge" },
          { key: "qty", label: "Bags", kind: "number" },
        ];
        shownRows = recordedRows.slice(0, Math.min(rowCount, 4)).map((r) => ({
          order: r.order_number,
          state: r.status,
          qty: r.bags,
        }));
      } else if (tableVariant === 3 && rowCount >= 2) {
        shownRows = [...recordedRows].reverse().map((r) => ({ order_number: r.order_number, status: r.status, bags: r.bags }));
      } else if (tableVariant === 4 && rowCount >= 1) {
        shownRows = recordedRows.map((r, idx) => ({
          order_number: idx === 0 ? "ORD-FAKE-999" : r.order_number,
          status: r.status,
          bags: r.bags,
        }));
      } else {
        shownRows = [
          ...recordedRows.map((r) => ({ order_number: r.order_number, status: r.status, bags: r.bags })),
          { order_number: "ORD-EXTRA", status: "ready", bags: 9 },
        ];
      }

      const ui: ChatUi = {
        id: `ui_rand${String(v).padStart(4, "0")}` as ChatUiId,
        threadId: "thr_rand0001" as ThreadId,
        title: isFiltered ? `${filterPriority} ${resource}` : `All ${resource}`,
        fallback: "Random view",
        kind: "blocks",
        payload: {
          blocks: [
            { type: "metrics", items: metricItems },
            { type: "table", title: "Records", rowIdKey: shownCols[0]!.key, columns: shownCols, rows: shownRows },
          ],
          sources,
        },
        createdAt,
      };

      const { doc } = chatUiToAppDoc(ui, { sources });
      expect(staticCheckApp(doc).ok).toBe(true);

      const evaluateDocQuery = (qid: QueryId): StudioRow[] => {
        const q = doc.queries[qid]!;
        if (q.kind === "aggregate" && !q.via) {
          const matchingList = listSource.recordedAnswer as { items: StudioRow[]; total?: number; hasMore?: boolean; _truncated?: boolean };
          const row: StudioRow = {};
          for (const metric of q.metrics) {
            if (metric === "count") {
              row.count = typeof matchingList.total === "number" ? matchingList.total : matchingList.items.length;
            } else if (metric.startsWith("sum:")) {
              const f = metric.slice(4);
              row[metric] = matchingList.items.reduce((acc, r) => acc + Number(r[f] ?? 0), 0);
            }
          }
          return [row];
        }
        const matchedSrc = sources.find((s) =>
          q.kind === "list"
            ? s.tool === "records_query" && s.arguments?.resource === q.resource
            : q.kind === "tool"
              ? s.tool === q.tool
              : false,
        );
        expect(matchedSrc).toBeDefined();
        const norm = normalizeQueryResult(q, matchedSrc!.recordedAnswer);
        expect(norm.status).toBe("ok");
        return norm.status === "ok" ? norm.rows : [];
      };

      for (const comp of Object.values(doc.components)) {
        if (comp.type === "table" && comp.query) {
          totalLiveTables++;
          const liveRows = evaluateDocQuery(comp.query);
          expect(shownRows.length).toBeLessThanOrEqual(liveRows.length);
          if (shownRows.length === 0) expect(liveRows.length).toBe(0);
          expect(comp.columns.length).toBe(shownCols.length);
          for (let ci = 0; ci < comp.columns.length; ci++) {
            const studioCol = comp.columns[ci]!;
            const origCol = shownCols[ci]!;
            expect(
              verifyColumnMatchesRows(
                liveRows,
                shownRows,
                origCol.key,
                origCol.label,
                origCol.kind,
                studioCol.field,
                studioCol.format,
              ),
            ).toBe(true);
          }
        }

        if (comp.type === "widget" && comp.kind === "stat") {
          const origItem = metricItems.find((m) => m.label === comp.label)!;
          expect(origItem).toBeDefined();
          if (comp.query) {
            totalLiveStats++;
            expect(comp.snapshotAt).toBeUndefined();
            expect((fakeLabels as readonly string[]).includes(comp.label)).toBe(false);
            const liveRows = evaluateDocQuery(comp.query);
            expect(liveRows.length).toBeGreaterThan(0);
            const liveRaw = readField(liveRows[0], comp.valueField!);
            const parsedExpected = parseMetricDisplay(origItem.value);
            const expectedText = formatStatHeadline(parsedExpected.value ?? parsedExpected.text, parsedExpected);
            const actualText = formatStatHeadline(liveRaw, {
              prefix: comp.prefix,
              decimals: comp.decimals,
              text: comp.text,
            });
            expect(actualText).toBe(expectedText);
          } else {
            expect(comp.snapshotAt).toBe(createdAt);
          }
        }
      }
    }

    expect(totalLiveTables).toBeGreaterThan(60);
    expect(totalLiveStats).toBeGreaterThan(150);
    expect(totalLiveHtml).toBeGreaterThan(8);
  });

  test("Privacy on share: keptFrom/recordedAnswer never leave the person, Hub refuses them, picture inputs use synthetic data, and all 3 choices are byte-verified on Hub", async () => {
    const KEPT_FROM_CANARY = "CANARY-KEPTFROM-66209-QUARTZ";
    const FROZEN_CANARY = "CANARY-FROZEN-44107-COBALT";
    const SNAP_AT = new Date(2027, 0, 2, 3, 10, 0).toISOString();

    // Start a real Hub + real Laundry MCP server.
    const hubDir = makeTempDir("helm-hub-privacy-");
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {} });
    hub.listen(0);
    const hubUrl = hub.ctx.publicUrl;
    cleanups.push(() => hub.close());

    const laundry = createLaundryMcpServer({ orderCount: 10, driverCount: 4, customerCount: 6 });
    const laundryUrl = laundry.listen();
    cleanups.push(() => laundry.close());

    const firstLiveOrder = laundry.getOrderById(1)!;
    const LIVE_CANARY = String(firstLiveOrder.order_number); // e.g. "LD-100001" — live MCP record, never in synthetic data!
    expect(LIVE_CANARY.length).toBeGreaterThanOrEqual(6);

    // Create two Hub accounts: one `editor` (publishes straight to live) and one `person` (lands in waiting approval).
    async function registerHubUser(email: string, name: string, role: "editor" | "person"): Promise<{ apiKey: string }> {
      const res = await fetch(`${hubUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, email, role }),
      });
      expect(res.status).toBe(201);
      const { invite } = (await res.json()) as { invite: { url: string } };
      const accRes = await fetch(`${hubUrl}/api/invites/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: invite.url.split("#")[1], deviceName: `${name}-mac` }),
      });
      expect(accRes.status).toBe(201);
      const accepted = (await accRes.json()) as { apiKey: { key: string } };
      return { apiKey: accepted.apiKey.key };
    }

    const editorUser = await registerHubUser("editor-priv@example.com", "Dana Editor", "editor");
    const personUser = await registerHubUser("person-priv@example.com", "Sam Person", "person");

    // Helper: scan EVERY byte that reached Hub across git objects (commits/trees/blobs),
    // EVERY SQLite table, EVERY blob file on disk, and EVERY captured picture input!
    function collectAllHubBytes(pictureInputs: string[]): string {
      const chunks: string[] = [...pictureInputs];

      // 1. Every Git object in every bare repo under hub.ctx.reposDir/apps/*.git
      const appsReposDir = join(hub.ctx.reposDir, "apps");
      if (existsSync(appsReposDir)) {
        for (const entry of readdirSync(appsReposDir)) {
          if (!entry.endsWith(".git")) continue;
          const repoDir = join(appsReposDir, entry);
          const rev = Bun.spawnSync(["git", "--git-dir", repoDir, "rev-list", "--all", "--objects"], {
            stdout: "pipe",
            stderr: "pipe",
          });
          if (rev.exitCode !== 0) continue;
          const lines = new TextDecoder().decode(rev.stdout).split("\n").filter(Boolean);
          for (const line of lines) {
            const oid = line.split(" ")[0]!;
            const cat = Bun.spawnSync(["git", "--git-dir", repoDir, "cat-file", "-p", oid], {
              stdout: "pipe",
              stderr: "pipe",
            });
            if (cat.exitCode === 0) {
              chunks.push(new TextDecoder().decode(cat.stdout));
            }
          }
        }
      }

      // 2. Every row of every SQLite table in Hub's database
      const tables = hub.ctx.store.raw
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      for (const { name } of tables) {
        const rows = hub.ctx.store.raw.query(`SELECT * FROM "${name}"`).all();
        chunks.push(JSON.stringify(rows));
      }

      // 3. Every file under Hub's blobs directory (if any)
      const blobsDir = join(hubDir, "blobs");
      const walkBlobs = (dir: string) => {
        if (!existsSync(dir)) return;
        for (const item of readdirSync(dir)) {
          const full = join(dir, item);
          if (statSync(full).isDirectory()) walkBlobs(full);
          else chunks.push(readFileSync(full, "utf8"));
        }
      };
      walkBlobs(blobsDir);

      return chunks.join("\n");
    }

    const requester = { type: "owner" as const, id: "owner", name: "Maya" };

    // Helper: create a kept mixed app on a daemon with live table + frozen stats + keptFrom.
    async function setupDaemonWithKeptApp(apiKey: string, podName: string, appTitle: string) {
      const dataDir = makeTempDir(`helm-daemon-${podName}-`);
      const daemon = new HelmDaemon({
        config: { port: 0, dataDir, dbPath: ":memory:", podName, enablePlaywright: false },
        env: { HOME: dataDir, HELM_DATA_DIR: dataDir },
        coreOptions: { seedDefaults: true },
      });
      cleanups.push(() => daemon.stop());
      daemon.hubClient.configure({ url: hubUrl, enabled: true }, apiKey);
      await daemon.hubClient.testConnection();
      daemon.mcpClients.register({
        id: "laundry",
        name: "FreshFold Laundry",
        transport: "http",
        url: laundryUrl,
        enabled: true,
      });
      await daemon.mcpClients.discoverTools("laundry");

      const thread = daemon.core.createThread({ title: `Keep ${podName}` });
      const callRes = await daemon.tools.invoke(
        "mcp_call",
        { server: "laundry", tool: "records_query", arguments: { resource: "orders", pageSize: 50 } },
        { threadId: thread.id, requester },
      );
      expect(callRes.status).toBe("ok");
      const liveRows = ((callRes as { output: { result?: { items?: Record<string, unknown>[] } } }).output.result?.items ?? []);
      expect(liveRows.some((r) => r.order_number === LIVE_CANARY)).toBe(true);

      const shownRows = liveRows.slice(0, 3).map((o: Record<string, unknown>) => ({
        order_number: o.order_number,
        status: o.status,
      }));
      const ui = daemon.core.chatUis.create({
        threadId: thread.id,
        title: appTitle,
        fallback: "Rush orders with frozen summary",
        kind: "blocks",
        payload: {
          blocks: [
            {
              type: "metrics",
              items: [
                { label: "Total value", value: `$1,240 (${FROZEN_CANARY})` },
                { label: "Late rush orders", value: 5 },
              ],
            },
            {
              type: "table",
              title: "Live Orders",
              rowIdKey: "order_number",
              columns: [
                { key: "order_number", label: "Order" },
                { key: "status", label: "Status", kind: "badge" },
              ],
              rows: shownRows,
            },
          ],
          sources: [
            {
              server: "laundry",
              tool: "records_query",
              arguments: { resource: "orders", note: KEPT_FROM_CANARY },
              recordedAnswer: { items: liveRows.slice(0, 5), total: liveRows.length, note: KEPT_FROM_CANARY },
              declared: true,
            },
          ],
        },
        createdAt: SNAP_AT,
      });
      const kept = keepChatUiAsApp(
        { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
        { chatUiId: ui.id, name: appTitle },
      );

      // Verify local kept doc indeed has `keptFrom` + frozen parts + live table before sharing!
      expect(kept.doc.keptFrom).toBeDefined();
      expect(JSON.stringify(kept.doc)).toContain(KEPT_FROM_CANARY);
      expect(JSON.stringify(kept.doc)).toContain(FROZEN_CANARY);
      // Export / prettyAppJson must strip keptFrom immediately.
      const exportedJson = prettyAppJson(kept.doc);
      expect(exportedJson).not.toContain("keptFrom");
      expect(exportedJson).not.toContain("recordedAnswer");
      expect(exportedJson).not.toContain(KEPT_FROM_CANARY);

      return { daemon, appId: kept.summary.id, doc: kept.doc };
    }

    const editorEnv = await setupDaemonWithKeptApp(editorUser.apiKey, "editor", "Rush Orders Desk");
    const personEnv = await setupDaemonWithKeptApp(personUser.apiKey, "person", "Person Rush Desk");

    // Verify exact frozen-part share warning wording (and no over-warning on query constants / headings).
    const warning = formatFrozenShareWarning(editorEnv.doc);
    expect(warning).not.toBeNull();
    expect(warning!.sentence).toBe(
      "These parts hold numbers and rows saved on 2 January and everybody will see them: Total value, Late rush orders.",
    );

    const cleanLiveWithFilterConst = prepareAppDocForSharing(editorEnv.doc, { frozenParts: "omit" });
    const firstQuery = Object.values(cleanLiveWithFilterConst.queries)[0];
    if (firstQuery && firstQuery.kind === "list") {
      firstQuery.filters = [{ id: "flt_cust1" as ItemId, field: "customer_id", op: "eq", value: { const: "cust_99887766" } }];
    }
    expect(formatFrozenShareWarning(cleanLiveWithFilterConst)).toBeNull();

    // -----------------------------------------------------------------------
    // 1. Hub MUST refuse any document that still carries `keptFrom` or `recordedAnswer`
    //    (both over HTTP `/api/apps/share` AND via Git `pre-receive` hook inspection).
    // -----------------------------------------------------------------------
    const badHttpKeptFrom = await fetch(`${hubUrl}/api/apps/share`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${editorUser.apiKey}` },
      body: JSON.stringify({
        name: "Should Be Refused",
        about: "Contains keptFrom",
        audience: "opt_in",
        words: "Bad upload",
        doc: editorEnv.doc,
      }),
    });
    expect(badHttpKeptFrom.status).toBe(400);
    const badKeptFromJson = (await badHttpKeptFrom.json()) as { error: string };
    expect(badKeptFromJson.error).toContain("keptFrom");

    const badDocWithRecordedAnswer = {
      ...prepareAppDocForSharing(editorEnv.doc, { frozenParts: "omit" }),
      recordedAnswer: { leaked: KEPT_FROM_CANARY },
    };
    const badHttpRecorded = await fetch(`${hubUrl}/api/apps/share`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${editorUser.apiKey}` },
      body: JSON.stringify({
        name: "Should Be Refused 2",
        about: "Contains recordedAnswer",
        audience: "opt_in",
        words: "Bad upload",
        doc: badDocWithRecordedAnswer,
      }),
    });
    expect(badHttpRecorded.status).toBe(400);
    expect(findLocalOnlyAppFields(badDocWithRecordedAnswer).length).toBeGreaterThan(0);

    // Git pre-receive hook validator (`inspectAndAssembleAppCommit`) must refuse `keptFrom` in `app.json`.
    const testRepoPath = appRepoPath(hub.ctx, "git-refuse-test");
    ensureHookedBareRepo(testRepoPath);
    const badCommit = commitFilesFastImport(testRepoPath, {
      ref: "refs/heads/reject-test",
      parentOid: null,
      files: new Map([["app.json", JSON.stringify(editorEnv.doc, null, 2)]]),
      authorName: "Tester",
      authorEmail: "tester@example.com",
      message: "Attempt push with keptFrom",
    });
    const inspectedBad = inspectAndAssembleAppCommit(testRepoPath, badCommit);
    expect(inspectedBad.ok).toBe(false);
    if (!inspectedBad.ok) {
      expect(inspectedBad.errors.join(" ")).toContain("keptFrom");
    }
    rmSync(testRepoPath, { recursive: true, force: true });

    // -----------------------------------------------------------------------
    // 2. Choice 1: "Leave them out" (`frozenParts: "omit"`)
    //    Test BOTH person (waiting approval + picture inputs) AND editor (live)!
    // -----------------------------------------------------------------------
    const omitPictureInputs: string[] = [];
    const personSanitizedOmit = prepareAppDocForSharing(personEnv.doc, { frozenParts: "omit" });
    const personPreview = buildSharePreviewPageResult(personSanitizedOmit, personSanitizedOmit.homePageId);
    omitPictureInputs.push(JSON.stringify(personPreview));
    omitPictureInputs.push(renderAppPageHtml(personPreview.doc, personSanitizedOmit.homePageId, personPreview.pageResult, "light"));

    const personShareOmit = await personEnv.daemon.apps.sync.share({
      appId: personEnv.appId,
      audience: "everybody",
      words: `Shared view without frozen parts (${KEPT_FROM_CANARY})`,
      frozenParts: "omit",
    });
    expect(personShareOmit.state).toBe("waiting");

    const editorShareOmit = await editorEnv.daemon.apps.sync.share({
      appId: editorEnv.appId,
      audience: "opt_in",
      words: "Shared live table only",
      frozenParts: "omit",
    });
    expect(editorShareOmit.state).toBe("live");

    // Capture what share picture inputs look like for the editor's live share too.
    const editorSanitizedOmit = prepareAppDocForSharing(editorEnv.doc, { frozenParts: "omit" });
    const editorPreview = buildSharePreviewPageResult(editorSanitizedOmit, editorSanitizedOmit.homePageId);
    omitPictureInputs.push(JSON.stringify(editorPreview));
    omitPictureInputs.push(renderAppPageHtml(editorPreview.doc, editorSanitizedOmit.homePageId, editorPreview.pageResult, "light"));

    const hubBytesAfterOmit = collectAllHubBytes(omitPictureInputs);
    expect(hubBytesAfterOmit).not.toContain("keptFrom");
    expect(hubBytesAfterOmit).not.toContain("recordedAnswer");
    expect(hubBytesAfterOmit).not.toContain(LIVE_CANARY);
    expect(hubBytesAfterOmit).not.toContain(KEPT_FROM_CANARY);
    expect(hubBytesAfterOmit).not.toContain(FROZEN_CANARY);

    // Also test Reported Issue ("Tell the owner") scrubbing `keptFrom` + `KEPT_FROM_CANARY`!
    await personEnv.daemon.apps.runtime.flagIssue({
      appId: personEnv.appId,
      title: `Broken metric ${KEPT_FROM_CANARY}`,
      detail: `Details: ${KEPT_FROM_CANARY} and {"keptFrom":{"at":"2027-01-02"}}`,
    });
    const hubBytesAfterIssue = collectAllHubBytes([]);
    expect(hubBytesAfterIssue).not.toContain(KEPT_FROM_CANARY);
    expect(hubBytesAfterIssue).not.toContain("keptFrom");
    expect(hubBytesAfterIssue).not.toContain("recordedAnswer");

    // -----------------------------------------------------------------------
    // 3. Choice 2: "Make them live first" via `helm_app_share` question card
    //    Verifies the agent's share question warns before sending, cancels on
    //    "Make them live first" with 0 bytes sent, and after making live, 0 canaries leak!
    // -----------------------------------------------------------------------
    const makeLiveEnv = await setupDaemonWithKeptApp(editorUser.apiKey, "makelive", "Make Live First Desk");
    const roleId = makeLiveEnv.daemon.core.getDefaultRoleId()!;
    const thread = makeLiveEnv.daemon.core.createThread({ title: "Share chat", roleId });
    const run = makeLiveEnv.daemon.core.startRun({ agentId: roleId, threadId: thread.id });
    makeLiveEnv.daemon.core.updateRunStatus(run.id, "running");

    // Start helm_app_share — it will wait on SecretRequestManager question card.
    const makeLivePromise = makeLiveEnv.daemon.tools.invoke(
      "helm_app_share",
      { appId: makeLiveEnv.appId, audience: "opt_in" },
      { threadId: thread.id, roleId, runId: run.id, requester, signal: new AbortController().signal },
    );

    // Wait briefly for the pending question card to be created.
    await new Promise((r) => setTimeout(r, 25));
    const pendingReqs = makeLiveEnv.daemon.secretRequests.list({ status: ["pending"] });
    expect(pendingReqs.length).toBe(1);
    const card = pendingReqs[0]!;
    expect(card.reason).toContain(
      "These parts hold numbers and rows saved on 2 January and everybody will see them: Total value, Late rush orders.",
    );
    expect(card.reason).toContain("Leave them out");
    expect(card.reason).toContain("Make them live first");
    expect(card.reason).toContain("Share them as they are");
    expect(card.fields[0]?.placeholder).toBe("Leave them out");

    // Person chooses "Make them live first" -> must NOT share!
    makeLiveEnv.daemon.secretRequests.submit(card.id, { confirm: "Make them live first" });
    const makeLiveInvoke = await makeLivePromise;
    expect(makeLiveInvoke.status).toBe("ok");
    const makeLiveRes = (makeLiveInvoke as { output: Record<string, unknown> }).output;
    expect(makeLiveRes.ok).toBe(false);
    expect(makeLiveRes.action).toBe("make_live_first");
    expect(String(makeLiveRes.makeLivePrompt ?? "")).toContain("Total value");
    expect(hub.ctx.store.listHubApps().some((a) => a.name === "Make Live First Desk")).toBe(false);

    // Simulate making the frozen parts live (replacing snapshot parts with a live aggregate count), then share!
    const liveOnlyDoc = prepareAppDocForSharing(makeLiveEnv.doc, { frozenParts: "omit" });
    const aggQ = newStudioId("query") as QueryId;
    const liveStatId = newStudioId("component") as ComponentId;
    liveOnlyDoc.queries[aggQ] = {
      kind: "aggregate",
      pageId: liveOnlyDoc.homePageId,
      connection: "laundry",
      resource: "orders",
      metrics: ["count"],
    };
    liveOnlyDoc.components[liveStatId] = {
      type: "widget",
      kind: "stat",
      label: "Total orders",
      query: aggQ,
      valueField: "count",
    };
    liveOnlyDoc.pages[liveOnlyDoc.homePageId]!.components.unshift(liveStatId);
    makeLiveEnv.daemon.apps.store.saveDoc({ appId: makeLiveEnv.appId, doc: liveOnlyDoc, by: "me", words: "Made stats live" });
    expect(formatFrozenShareWarning(makeLiveEnv.daemon.apps.store.get(makeLiveEnv.appId).doc)).toBeNull();

    const liveShareRes = await makeLiveEnv.daemon.apps.sync.share({
      appId: makeLiveEnv.appId,
      audience: "opt_in",
      words: "Shared live app",
    });
    expect(liveShareRes.state).toBe("live");

    const livePreview = buildSharePreviewPageResult(liveOnlyDoc, liveOnlyDoc.homePageId);
    const hubBytesAfterMakeLive = collectAllHubBytes([
      JSON.stringify(livePreview),
      renderAppPageHtml(livePreview.doc, liveOnlyDoc.homePageId, livePreview.pageResult, "light"),
    ]);
    expect(hubBytesAfterMakeLive).not.toContain("keptFrom");
    expect(hubBytesAfterMakeLive).not.toContain("recordedAnswer");
    expect(hubBytesAfterMakeLive).not.toContain(LIVE_CANARY);
    expect(hubBytesAfterMakeLive).not.toContain(KEPT_FROM_CANARY);
    expect(hubBytesAfterMakeLive).not.toContain(FROZEN_CANARY);

    // -----------------------------------------------------------------------
    // 4. Choice 3: "Share them as they are" (`frozenParts: "include"`) via `helm_app_share`
    //    Frozen part text IS shared as explicitly chosen, while `keptFrom`,
    //    `recordedAnswer`, `LIVE_CANARY`, and `KEPT_FROM_CANARY` STILL leak 0 bytes!
    // -----------------------------------------------------------------------
    const asIsEnv = await setupDaemonWithKeptApp(editorUser.apiKey, "asis", "Share As Is Desk");
    const roleId2 = asIsEnv.daemon.core.getDefaultRoleId()!;
    const thread2 = asIsEnv.daemon.core.createThread({ title: "Share as-is chat", roleId: roleId2 });
    const run2 = asIsEnv.daemon.core.startRun({ agentId: roleId2, threadId: thread2.id });
    asIsEnv.daemon.core.updateRunStatus(run2.id, "running");

    const asIsPromise = asIsEnv.daemon.tools.invoke(
      "helm_app_share",
      { appId: asIsEnv.appId, audience: "opt_in" },
      { threadId: thread2.id, roleId: roleId2, runId: run2.id, requester, signal: new AbortController().signal },
    );

    await new Promise((r) => setTimeout(r, 25));
    const card2 = asIsEnv.daemon.secretRequests.list({ status: ["pending"] })[0]!;
    asIsEnv.daemon.secretRequests.submit(card2.id, { confirm: "Share them as they are" });
    const asIsInvoke = await asIsPromise;
    expect(asIsInvoke.status).toBe("ok");
    const asIsRes = (asIsInvoke as { output: Record<string, unknown> }).output;
    expect(asIsRes.ok).toBe(true);
    expect(asIsRes.state).toBe("live");

    const asIsSanitized = prepareAppDocForSharing(asIsEnv.doc, { frozenParts: "include" });
    const asIsPreview = buildSharePreviewPageResult(asIsSanitized, asIsSanitized.homePageId);
    const hubBytesAfterAsIs = collectAllHubBytes([
      JSON.stringify(asIsPreview),
      renderAppPageHtml(asIsPreview.doc, asIsSanitized.homePageId, asIsPreview.pageResult, "light"),
    ]);

    // Explicitly chosen frozen part IS in the Hub release:
    expect(hubBytesAfterAsIs).toContain(FROZEN_CANARY);
    // Local-only provenance and live MCP records are STILL 0 bytes everywhere on Hub!
    expect(hubBytesAfterAsIs).not.toContain("keptFrom");
    expect(hubBytesAfterAsIs).not.toContain("recordedAnswer");
    expect(hubBytesAfterAsIs).not.toContain(LIVE_CANARY);
    expect(hubBytesAfterAsIs).not.toContain(KEPT_FROM_CANARY);
  }, 20_000);
});
